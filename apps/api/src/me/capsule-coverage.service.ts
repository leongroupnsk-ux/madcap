import { Injectable } from '@nestjs/common';
import {
  CAPSULE_SLOTS, DEFAULT_PLACES, HEIGHT_RANGES, ONE_SIZE, SHOE_SIZES, SIZES, fitsSize, heightGap, heightRangeOf, isCapsuleSlot, isNearHeight, sizeForSlot, type CapsulePlace, type CapsuleSlotId,
} from '@aesculap/shared';
import { PrismaService } from '../common/prisma.service';
import { visibleWhere } from '../storefront/catalog.service';
import { isBody } from './capsule-engine';
import { SKIRTS } from './capsule.service';

type Goods = { gender: string; size: string; heightRange: string | null; colorId: string; skirt: boolean; products: Set<string> };
type Buyer = { gender: string; sizeTop: string | null; sizeBottom: string | null; sizeShoes: string | null; heightCm: number | null; colors: string[]; places: Set<CapsulePlace>; count: number };
type Match = 'exact' | 'near' | null;
export type GapReason = 'none' | 'color' | 'height' | 'near';

/** Столбцы таблицы: рост, по которому проверяем вещь, — середина ростовки */
const COLUMNS = [
  { label: 'ниже 158', cm: 155 },
  ...HEIGHT_RANGES.map((label) => ({ label: label as string, cm: Number(label.slice(0, 3)) + 3 })),
  { label: 'выше 188', cm: 191 },
];
const columnOf = (cm: number | null) => (!cm ? null : cm < 158 ? COLUMNS[0].label : cm > 188 ? COLUMNS.at(-1)!.label : heightRangeOf(cm));
const sized = (slot: CapsuleSlotId) => slot !== 'headwear' && slot !== 'accessory';

/**
 * Чего не хватает каталогу (ТЗ §8): сколько покупателей с анкетой останутся без вещи и сколько товаров есть на каждый размер и
 * ростовку. Считается по анкетам и остаткам на сейчас, теми же правилами, что и подбор: завезли вещь — строка исчезла.
 */
@Injectable()
export class CapsuleCoverageService {
  constructor(private readonly prisma: PrismaService) {}

  private async buyers(): Promise<Buyer[]> {
    const [profiles, specialties] = await Promise.all([
      this.prisma.buyerProfile.findMany({
        where: { quizCompletedAt: { not: null }, user: { deletedAt: null } },
        select: { gender: true, sizeTop: true, sizeBottom: true, sizeShoes: true, heightCm: true, dressColorIds: true, specialties: { select: { specialtyId: true } } },
      }),
      this.prisma.specialty.findMany({ select: { id: true, rules: true } }),
    ]);
    const rules = new Map(specialties.map((s) => [s.id, ((s.rules as { slots?: CapsulePlace[] } | null)?.slots ?? []).filter((x) => isCapsuleSlot(x))]));
    const groups = new Map<string, Buyer>();
    for (const p of profiles) {
      if (!p.gender) continue;
      const own = p.specialties.map((s) => rules.get(s.specialtyId) ?? []);
      const places = [...new Set(own.length ? own.flatMap((x) => (x.length ? x : [...DEFAULT_PLACES])) : DEFAULT_PLACES)].sort();
      const colors = [...p.dressColorIds].sort();
      const key = JSON.stringify([p.gender, p.sizeTop, p.sizeBottom, p.sizeShoes, p.heightCm, colors, places]);
      const g = groups.get(key) ?? { gender: p.gender, sizeTop: p.sizeTop, sizeBottom: p.sizeBottom, sizeShoes: p.sizeShoes, heightCm: p.heightCm, colors, places: new Set(places), count: 0 };
      g.count += 1;
      groups.set(key, g);
    }
    return [...groups.values()];
  }

  private async goods(): Promise<Map<CapsuleSlotId, Goods[]>> {
    const rows = await this.prisma.product.findMany({
      where: visibleWhere(),
      select: { id: true, gender: true, category: { select: { slot: true, slug: true } }, variants: { where: { available: { gt: 0 } }, select: { size: true, heightRange: true, colorId: true } } },
    });
    const out = new Map<CapsuleSlotId, Map<string, Goods>>();
    for (const r of rows) {
      const { slot, slug } = r.category;
      if (!isCapsuleSlot(slot)) continue;
      const list = out.get(slot) ?? out.set(slot, new Map()).get(slot)!;
      for (const v of r.variants) {
        const key = [r.gender, v.size, v.heightRange, v.colorId, slug === SKIRTS].join('|');
        const g = list.get(key) ?? { gender: r.gender, size: v.size, heightRange: v.heightRange, colorId: v.colorId, skirt: slug === SKIRTS, products: new Set<string>() };
        g.products.add(r.id);
        list.set(key, g);
      }
    }
    return new Map([...out].map(([slot, m]) => [slot, [...m.values()]]));
  }

  async report() {
    const [buyers, goods] = await Promise.all([this.buyers(), this.goods()]);
    const suits = (g: Goods, slot: CapsuleSlotId, gender: string, size: string | null) =>
      (g.gender === 'unisex' || g.gender === gender) && (gender === 'female' || (slot !== 'dress' && !g.skirt)) && (sized(slot) ? fitsSize(g.size, size) : g.size === ONE_SIZE);

    const memo = new Map<string, Match>();
    /** Есть ли вещь на это место. undefined — размер в анкете не указан, искать нечего */
    const find = (b: Buyer, slot: CapsuleSlotId, o: { anyColor?: boolean; anyHeight?: boolean } = {}): Match | undefined => {
      const need = sizeForSlot(b, slot);
      if (need.unknown) return undefined;
      const colors = isBody(slot) && !o.anyColor ? b.colors : [];
      const cm = isBody(slot) || slot === 'gown' ? b.heightCm : null;
      const key = [slot, b.gender, need.size, cm, colors.join(), o.anyHeight].join('|');
      if (memo.has(key)) return memo.get(key);
      let best: Match = null;
      for (const g of goods.get(slot) ?? []) {
        if (!suits(g, slot, b.gender, need.size) || (colors.length && !colors.includes(g.colorId))) continue;
        const gap = heightGap(g.heightRange, cm);
        if (gap === 0 || o.anyHeight) {
          best = 'exact';
          break;
        }
        if (isNearHeight(gap, cm!)) best = 'near';
      }
      memo.set(key, best);
      return best;
    };
    /** Места покупателя, которые каталог не закрывает или закрывает только соседней ростовкой */
    const lacks = (b: Buyer): { slot: CapsulePlace; found: Match; whole?: boolean }[] => {
      const out: { slot: CapsulePlace; found: Match; whole?: boolean }[] = [];
      const halves = (['top', 'pants'] as const).filter((s) => b.places.has(s)).map((slot) => ({ slot, found: find(b, slot) ?? null }));
      const whole = halves.length === 2 ? [find(b, 'suit'), find(b, 'dress')] : [];
      if (!whole.includes('exact') && halves.some((h) => h.found !== 'exact')) {
        const covered = whole.includes('near') || halves.every((h) => h.found);
        // Нет ни верха, ни низа — их закрыл бы и костюм: причину ищем и по нему
        const none = halves.length === 2 && halves.every((h) => !h.found);
        out.push(...halves.filter((h) => h.found !== 'exact').map((h) => ({ slot: h.slot, found: covered ? ('near' as const) : h.found, whole: none })));
      }
      for (const slot of ['gown', 'shoes', 'headwear', 'accessory'] as const) {
        const found = b.places.has(slot) ? find(b, slot) : undefined;
        if (found !== undefined && found !== 'exact') out.push({ slot, found });
      }
      return out;
    };

    const colorNames = new Map((await this.prisma.color.findMany({ select: { id: true, name: true } })).map((c) => [c.id, c.name]));
    const gaps = new Map<string, { slot: CapsulePlace; label: string; gender: string; size: string | null; height: string | null; colors: string[]; reason: GapReason; buyers: number }>();
    const missing = new Map<string, number>();
    const asked = new Map<string, number>();
    const inc = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
    for (const b of buyers) {
      const cell = (slot: CapsuleSlotId) => [slot, b.gender, sizeForSlot(b, slot).size, slot === 'shoes' ? '' : columnOf(b.heightCm)].join('|');
      for (const slot of b.places) inc(asked, cell(slot), b.count);
      if (b.places.has('top') && b.places.has('pants')) inc(asked, cell('suit'), b.count);
      for (const { slot, found, whole } of lacks(b)) {
        const any = (o: { anyColor?: boolean; anyHeight?: boolean }) => (whole ? ([slot, 'suit', 'dress'] as const) : [slot]).some((s) => find(b, s, o));
        const reason: GapReason = found === 'near' ? 'near' : isBody(slot) && b.colors.length && any({ anyColor: true }) ? 'color' : sized(slot) && slot !== 'shoes' && any({ anyHeight: true }) ? 'height' : 'none';
        const height = isBody(slot) || slot === 'gown' ? columnOf(b.heightCm) : null;
        const colors = isBody(slot) ? b.colors.map((id) => colorNames.get(id) ?? '').filter(Boolean) : [];
        const size = sizeForSlot(b, slot).size;
        const key = [slot, b.gender, size, height, colors.join(), reason].join('|');
        const g = gaps.get(key) ?? { slot, label: CAPSULE_SLOTS[slot], gender: b.gender, size, height, colors, reason, buyers: 0 };
        g.buyers += b.count;
        gaps.set(key, g);
        inc(missing, cell(slot), b.count);
      }
    }

    const cell = (slot: CapsuleSlotId, gender: string, size: string, column: { label: string; cm: number } | null) => {
      const products = new Set<string>();
      for (const g of goods.get(slot) ?? []) if (suits(g, slot, gender, size) && (!column || heightGap(g.heightRange, column.cm) === 0)) for (const id of g.products) products.add(id);
      const key = [slot, gender, size, column?.label ?? ''].join('|');
      return { products: products.size, buyers: asked.get(key) ?? 0, missing: missing.get(key) ?? 0 };
    };
    const genders = ['female', 'male'] as const;
    const list = [...gaps.values()].sort((a, b) => b.buyers - a.buyers || a.label.localeCompare(b.label, 'ru'));
    return {
      buyers: buyers.reduce((s, b) => s + b.count, 0),
      withoutShoeSize: buyers.reduce((s, b) => s + (b.places.has('shoes') && !b.sizeShoes ? b.count : 0), 0),
      gapsTotal: list.length,
      gaps: list.slice(0, 200),
      columns: COLUMNS.map((c) => c.label),
      tables: (['top', 'pants', 'suit', 'gown', 'shoes'] as const).flatMap((slot) =>
        genders.map((gender) => ({
          slot, gender,
          rows: (slot === 'shoes' ? SHOE_SIZES : SIZES).map((size) => ({ size: size as string, cells: slot === 'shoes' ? [cell(slot, gender, size, null)] : COLUMNS.map((c) => cell(slot, gender, size, c)) })),
        })),
      ),
    };
  }
}
