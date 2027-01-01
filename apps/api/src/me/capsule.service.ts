import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  BUDGETS, CAPSULE_SLOTS, COLOR_TYPES, DEFAULT_PLACES, ONE_SIZE, fitsSize, heightGap, heightLabelsNear, heightRangeOf, isCapsuleSlot, sizeForSlot, sizeLabels,
  type CapsulePlace, type CapsuleSlotId, type CapsuleWeights, type ColorType,
} from '@aesculap/shared';
import { Prisma, type BuyerProfile, type User } from '@prisma/client';
import { retryDeadlock } from '../common/deadlock';
import { PrismaService } from '../common/prisma.service';
import { SettingsService } from '../common/settings.service';
import { StorageService } from '../common/storage.service';
import { effective, shown } from '../promotions/price';
import { openPages, visibleWhere } from '../storefront/catalog.service';
import { PHOTOS, photosFor, thumbKey } from '../storefront/media-pick';
import { covers, isBody, looks, notesOf, put, reasons, refill, scoreOf, type Ask, type Buyer, type Cand, type Kind, type Look, type Pools } from './capsule-engine';

/** Версия правил подбора: капсулы, собранные прежней, пересобираются при открытии */
const ENGINE = 2;
const ALTERNATIVES = 8;
/** Сколько вещей другого вида показать в окне замены: пару вместо костюма и наоборот */
const OTHER_KIND = 3;
/** Юбка занимает место брюк, но предлагать её, как и платье, мужчинам не нужно — даже если поставщик не указал пол */
export const SKIRTS = 'yubki';
const ORDER: CapsuleSlotId[] = ['suit', 'dress', 'top', 'pants', 'gown', 'shoes', 'headwear', 'accessory'];
const BODY_SLOTS = ORDER.filter(isBody);

export type Profile = BuyerProfile & { specialties: { specialtyId: string }[] };
/** Опции расчёта: premium — только товары премиум-коллекции; budgetMax — свой предел бюджета в рублях (премиум-анкета). */
export type ComputeOptions = { premium?: boolean; budgetMax?: number | null };
export type Gap = 'budget' | 'color' | 'height' | 'shoe_size' | 'none';
export type Result = { items: (Cand & { score: number })[]; gaps: { slot: CapsulePlace; reason: Gap }[]; total: number; overBudget: boolean; explanations: string[]; mainColor: { id: string; name: string; hex: string } | null; kind: Kind | null };

const ITEM = { include: { brand: true, media: PHOTOS, category: { select: { slot: true, slug: true } }, specialties: { select: { specialtyId: true } } } } as const;
const WITH_ITEMS = { items: { orderBy: { position: 'asc' }, include: { product: ITEM, variant: { include: { color: true } } } } } as const;
type Saved = Prisma.CapsuleGetPayload<{ include: typeof WITH_ITEMS }>;
type SavedItem = Saved['items'][number];
type Row = {
  id: string; title: string; treatment: string | null; washing: string | null; category: { slot: string | null; slug: string }; specialties: { specialtyId: string }[];
  variant: { id: string; colorId: string; size: string; heightRange: string | null; price: number; salePrice: number | null; color: { name: string; hex: string; colorFamily: string } };
};

/** «до 60° · 600+ циклов» — 60: число циклов к температуре не относится */
const degrees = (washing: string | null) => Number(/(\d{2})\s*(?:°|град)/i.exec(washing ?? '')?.[1] ?? 0) || null;

function candOf(r: Row, slot: CapsuleSlotId, p: Profile): Cand {
  const v = r.variant;
  return {
    productId: r.id, variantId: v.id, slot, title: r.title, colorId: v.colorId, colorName: v.color.name, colorHex: v.color.hex, family: v.color.colorFamily,
    price: effective(v), size: v.size, heightRange: v.heightRange, specialtyIds: r.specialties.map((s) => s.specialtyId),
    antibacterial: /антибакт/i.test(r.treatment ?? ''), washing: degrees(r.washing), gap: heightGap(v.heightRange, p.heightCm), steps: sizeForSlot(p, slot).steps ?? 0,
    skirt: r.category.slug === SKIRTS,
  };
}

/** Анкета на вещь не влияет */
const ANY = 'any';
/** Ответы анкеты, от которых зависит вещь на этом месте: размер обуви не повод оспаривать закреплённый топ */
function pinKey(p: Profile, slot: CapsuleSlotId): string {
  const need = sizeForSlot(p, slot);
  if (slot === 'accessory' || slot === 'headwear') return ANY;
  if (slot === 'shoes') return [p.gender, need.size].join('|');
  return [p.gender, need.size, p.heightCm, ...(isBody(slot) ? [...p.dressColorIds].sort() : [])].join('|');
}
export const slotLabel = (slot: string, category?: string | null) => (category === SKIRTS ? 'Юбка' : (CAPSULE_SLOTS[slot as CapsuleSlotId] ?? slot));

/**
 * Подбор капсулы — правила без ML (ТЗ §5.2): жёсткие фильтры в базе (наличие, размер, ростовка, пол, дресс-код, видимость),
 * сборка вариантов в capsule-engine, хранение и замены.
 */
@Injectable()
export class CapsuleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
  ) {}

  private async profile(userId: string): Promise<Profile | null> {
    return this.prisma.buyerProfile.findUnique({ where: { userId }, include: { specialties: true } });
  }

  // ─── кандидаты ───────────────────────────────────────────────────────

  /** Что подходит покупателю на это место. null — искать нечего: размер обуви не указан, платье — мужчине */
  private filter(p: Profile, slot: CapsuleSlotId, o: { premium?: boolean; anyColor?: boolean; anyHeight?: boolean } = {}): { product: Prisma.ProductWhereInput; variant: Prisma.ProductVariantWhereInput } | null {
    const need = sizeForSlot(p, slot);
    if (need.unknown || (slot === 'dress' && p.gender !== 'female')) return null;
    const small = slot === 'headwear' || slot === 'accessory';
    const variant: Prisma.ProductVariantWhereInput = {
      available: { gt: 0 },
      // Обхват головы анкета не спрашивает, поэтому шапочку с размером сами не предлагаем: её добавляют со страницы товара
      ...(small ? { size: ONE_SIZE } : need.size ? { size: { in: sizeLabels(need.size, { oneSize: true }) } } : {}),
      ...(!small && slot !== 'shoes' && !o.anyHeight && p.heightCm ? { OR: [{ heightRange: null }, { heightRange: { in: heightLabelsNear(p.heightCm) } }] } : {}),
      ...(isBody(slot) && p.dressColorIds.length && !o.anyColor ? { colorId: { in: p.dressColorIds } } : {}),
    };
    return {
      variant,
      product: {
        AND: [
          visibleWhere(), { category: { slot, ...(p.gender === 'female' ? {} : { slug: { not: SKIRTS } }) } }, p.gender ? { gender: { in: [p.gender, 'unisex'] } } : {},
          o.premium ? { premium: true } : {}, { variants: { some: variant } },
        ],
      },
    };
  }

  /**
   * Кандидаты по слотам: только подходящие варианты в наличии. Размер и ростовка отбираются в базе, по запросу на слот:
   * раньше выбирались все варианты в наличии и отсеивались здесь — на каталоге в 50 000 вариантов сборка тянула
   * десятки тысяч строк, и при 400 одновременных посетителях API упирался в процессор (docs/LOAD.md).
   */
  async candidates(p: Profile, slots: readonly CapsuleSlotId[], premium = false): Promise<Pools> {
    const pools = await Promise.all(
      slots.map(async (slot): Promise<[CapsuleSlotId, Cand[]]> => {
        const f = this.filter(p, slot, { premium });
        if (!f) return [slot, []];
        const rows = await this.prisma.product.findMany({
          where: f.product,
          select: {
            id: true, title: true, treatment: true, washing: true, category: { select: { slot: true, slug: true } }, specialties: { select: { specialtyId: true } },
            variants: { where: f.variant, select: { id: true, colorId: true, size: true, heightRange: true, price: true, salePrice: true, color: { select: { name: true, hex: true, colorFamily: true } } } },
          },
        });
        const best = new Map<string, Cand>();
        for (const r of rows) {
          for (const variant of r.variants) {
            const c = candOf({ ...r, variant }, slot, p);
            const key = `${c.productId}:${c.colorId}`;
            const cur = best.get(key);
            // Ближе по росту; при равном отличии — длиннее: подшить можно, удлинить нельзя
            const d = cur ? Math.abs(c.gap) - Math.abs(cur.gap) || cur.gap - c.gap || c.price - cur.price || (c.variantId < cur.variantId ? -1 : 1) : -1;
            if (d < 0) best.set(key, c);
          }
        }
        return [slot, [...best.values()]];
      }),
    );
    return new Map(pools);
  }

  /** Есть ли вещь на это место. whole — пусты и верх, и низ: тогда их закроет и костюм, и платье */
  private async exists(p: Profile, place: CapsulePlace, whole: boolean, o: { premium?: boolean; anyColor?: boolean; anyHeight?: boolean } = {}): Promise<boolean> {
    const where = (whole ? ([place, 'suit', 'dress'] as const) : [place]).flatMap((slot) => this.filter(p, slot, o)?.product ?? []);
    return where.length > 0 && (await this.prisma.product.findFirst({ where: { OR: where }, select: { id: true } })) !== null;
  }

  /** Почему места не хватило: снимаем ограничения по одному */
  private async whyEmpty(p: Profile, place: CapsulePlace, whole: boolean, premium?: boolean): Promise<Gap> {
    if (sizeForSlot(p, place).unknown) return 'shoe_size';
    const any = (o: { anyColor?: boolean; anyHeight?: boolean }) => this.exists(p, place, whole, { premium, ...o });
    if (isBody(place) && p.dressColorIds.length && (await any({ anyColor: true }))) return 'color';
    if (p.heightCm && place !== 'shoes' && place !== 'headwear' && place !== 'accessory' && (await any({ anyHeight: true }))) return 'height';
    return 'none';
  }

  private async ask(p: Profile, w: CapsuleWeights, opts: ComputeOptions = {}): Promise<{ ask: Ask; buyer: Buyer; slots: CapsuleSlotId[] }> {
    const specs = await this.prisma.specialty.findMany({ where: { id: { in: p.specialties.map((s) => s.specialtyId) } } });
    // Специальность без своего состава — это обычный состав, а не «ничего не нужно»
    const own = specs.map((s) => ((s.rules as { slots?: CapsulePlace[] } | null)?.slots ?? []).filter((x) => isCapsuleSlot(x)));
    const places = [...new Set(own.length ? own.flatMap((x) => (x.length ? x : [...DEFAULT_PLACES])) : DEFAULT_PLACES)];
    const max = opts.budgetMax !== undefined ? opts.budgetMax : (BUDGETS.find((b) => b.id === p.budgetRange)?.max ?? null);
    return {
      ask: {
        places, palette: p.colorType ? COLOR_TYPES[p.colorType as ColorType].families : [], specialtyIds: new Set(p.specialties.map((s) => s.specialtyId)), weights: w,
        budget: max === null ? null : max * 100,
      },
      buyer: { ...p, specialties: specs.map((s) => ({ id: s.id, name: s.name })) },
      slots: ORDER.filter((slot) => (slot === 'suit' || slot === 'dress' ? places.includes('top') && places.includes('pants') : places.includes(slot as CapsulePlace))),
    };
  }

  private async result(p: Profile, look: Look, ask: Ask, buyer: Buyer, premium?: boolean): Promise<Result> {
    const main = look.items.find((c) => isBody(c.slot)) ?? null;
    const items = look.items.map((c) => ({ ...c, score: scoreOf(c, ask, main?.colorId ?? null) })).sort((a, b) => ORDER.indexOf(a.slot) - ORDER.indexOf(b.slot));
    const busy = new Set(items.flatMap((c) => covers(c.slot)));
    const empty = ask.places.filter((x) => !busy.has(x));
    const gaps = await Promise.all(empty.map(async (slot) => ({ slot, reason: look.budgetGaps.includes(slot) ? ('budget' as const) : await this.whyEmpty(p, slot, isWhole(slot, empty), premium) })));
    const total = items.reduce((s, c) => s + c.price, 0);
    return {
      items, gaps, total, overBudget: ask.budget !== null && total > ask.budget, explanations: reasons(items, buyer, ask.budget),
      mainColor: main ? { id: main.colorId, name: main.colorName, hex: main.colorHex } : null,
      kind: !main ? null : main.slot === 'suit' || main.slot === 'dress' ? main.slot : items.filter((c) => isBody(c.slot)).length === 2 ? 'pair' : 'part',
    };
  }

  /** Расчёт без записи: пробный прогон анкеты из админки (ТЗ §8) и премиум-подбор */
  async compute(p: Profile, w: CapsuleWeights, opts: ComputeOptions = {}): Promise<Result[]> {
    const { ask, buyer, slots } = await this.ask(p, w, opts);
    const pools = await this.candidates(p, slots, opts.premium);
    return Promise.all(looks(pools, ask).map((l) => this.result(p, l, ask, buyer, opts.premium)));
  }

  /** Премиум: замены гостя поверх расчёта. Вещь принимается, только если проходит те же фильтры, что и подбор */
  async computeWith(p: Profile, w: CapsuleWeights, opts: ComputeOptions, variantNo: number, variantIds: string[]) {
    const { ask, buyer, slots } = await this.ask(p, w, opts);
    const pools = await this.candidates(p, slots, opts.premium);
    const all = looks(pools, ask).filter((l) => l.items.length);
    if (!all.length) return null;
    const no = Math.min(variantNo, all.length);
    let look = all[no - 1];
    // Костюм или платье — первыми: топ, выбранный после них, важнее
    const chosen = [...pools.values()].flat().filter((c) => variantIds.includes(c.variantId)).sort((a, b) => ORDER.indexOf(a.slot) - ORDER.indexOf(b.slot));
    for (const c of chosen) look = { ...look, items: put(pools, ask, look.items, c).items };
    const result = await this.result(p, look, ask, buyer, opts.premium);
    const alternatives = new Map(result.items.map((c) => [c.slot, this.others(pools, ask, result.items, c)]));
    return { variantNo: no, variants: all.length, result, alternatives, notes: (c: Cand) => notesOf(c, buyer, fitsSize) };
  }

  /** Чем заменить вещь: такие же по назначению, а для верха и низа — ещё и другой вид комплекта */
  private others(pools: Pools, ask: Ask, items: Cand[], cur: { slot: CapsuleSlotId; productId: string | null }): Cand[] {
    const one = cur.slot === 'suit' || cur.slot === 'dress';
    const main = items.find((c) => isBody(c.slot) && c.slot !== cur.slot)?.colorId ?? items.find((c) => isBody(c.slot))?.colorId ?? null;
    const rank = (slots: CapsuleSlotId[], n: number) => {
      const seen = new Set([cur.productId]);
      return slots
        .flatMap((s) => pools.get(s) ?? [])
        .map((c) => ({ c, score: scoreOf(c, ask, one ? null : main) }))
        .sort((a, b) => Number(a.c.gap !== 0) - Number(b.c.gap !== 0) || b.score - a.score || a.c.price - b.c.price || (a.c.variantId < b.c.variantId ? -1 : 1))
        .filter(({ c }) => !seen.has(c.productId) && seen.add(c.productId))
        .slice(0, n)
        .map((x) => x.c);
    };
    // Топ вместо костюма — только если найдётся и низ: иначе целый комплект стал бы половиной
    if (one) return [...rank(['suit', 'dress'], ALTERNATIVES - OTHER_KIND), ...(pools.get('pants')?.length ? rank(['top'], OTHER_KIND) : [])];
    if (isBody(cur.slot)) return [...rank([cur.slot], ALTERNATIVES - OTHER_KIND), ...rank(['suit', 'dress'], OTHER_KIND)];
    return rank([cur.slot], ALTERNATIVES);
  }

  // ─── сборка и хранение ───────────────────────────────────────────────

  private lock(tx: Prisma.TransactionClient, userId: string) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('capsule'), hashtext(${userId}))`;
  }

  private saved(userId: string, db: Prisma.TransactionClient = this.prisma): Promise<Saved[]> {
    return db.capsule.findMany({ where: { userId }, include: WITH_ITEMS, orderBy: { variantNo: 'asc' } });
  }

  /** Состав капсулы одной строкой: изменился, пока считали, — считаем заново */
  private print(all: Saved[]): string {
    return all.map((c) => `${c.variantNo}@${c.builtAt.getTime()}:${c.items.map((i) => `${i.slot}=${i.variantId}${i.pinned ? '!' : ''}`).join(',')}`).join(';');
  }

  /**
   * Правка капсулы: расчёт идёт без замка (это десяток запросов), а запись — под замком и только если за это время
   * состав и анкета не изменились. Иначе вещь, добавленная со второй вкладки, исчезла бы под свежей сборкой.
   */
  private async change<T>(userId: string, plan: (p: Profile, all: Saved[], again: boolean) => Promise<{ write?: (tx: Prisma.TransactionClient) => Promise<unknown>; value: T }>): Promise<T> {
    for (let i = 1; i <= 5; i++) {
      const p = await this.profile(userId);
      if (!p?.quizCompletedAt) throw new BadRequestException({ message: 'Сначала пройдите анкету' });
      const before = await this.saved(userId);
      const { write, value } = await plan(p, before, i > 1);
      if (!write) return value;
      try {
        const ok = await retryDeadlock(() =>
          this.prisma.$transaction(async (tx) => {
            await this.lock(tx, userId);
            const now = await tx.buyerProfile.findUnique({ where: { userId }, select: { updatedAt: true } });
            if (now?.updatedAt.getTime() !== p.updatedAt.getTime() || this.print(await this.saved(userId, tx)) !== this.print(before)) return false;
            await write(tx);
            return true;
          }),
        );
        if (ok) return value;
      } catch (e) {
        // Вещь, на которую ссылаемся, успели удалить — считаем без неё
        if ((e as { code?: string }).code !== 'P2003') throw e;
      }
    }
    throw new ConflictException({ message: 'Капсула меняется в другой вкладке — повторите через пару секунд' });
  }

  private async write(tx: Prisma.TransactionClient, p: Profile, variantNo: number, r: Pick<Result, 'gaps' | 'total'> & { items: Cand[] }, pinned: Map<string, string>, builtAt: Date, notice: string | null = null) {
    const data = { total: r.total, explanations: [], builtAt, engine: ENGINE, notice };
    const capsule = await tx.capsule.upsert({ where: { userId_variantNo: { userId: p.userId, variantNo } }, update: data, create: { userId: p.userId, variantNo, ...data } });
    await tx.capsuleItem.deleteMany({ where: { capsuleId: capsule.id } });
    const rows = [
      ...r.items.map((c) => ({ slot: c.slot as string, productId: c.productId, variantId: c.variantId, pinned: pinned.has(c.variantId), pinnedFor: pinned.get(c.variantId) ?? null, gap: null as string | null })),
      ...r.gaps.map((g) => ({ slot: g.slot as string, productId: null, variantId: null, pinned: false, pinnedFor: null, gap: g.reason as string | null })),
    ].sort((a, b) => ORDER.indexOf(a.slot as CapsuleSlotId) - ORDER.indexOf(b.slot as CapsuleSlotId));
    await tx.capsuleItem.createMany({ data: rows.map((x, position) => ({ ...x, position, capsuleId: capsule.id })) });
  }

  /** Вещи капсулы, которые можно купить сейчас: id строки → вещь */
  private async live(items: SavedItem[], p: Profile): Promise<Map<string, Cand>> {
    const ids = [...new Set(items.map((i) => i.productId).filter((x): x is string => !!x))];
    const visible = new Set((ids.length ? await this.prisma.product.findMany({ where: { AND: [visibleWhere(), { id: { in: ids } }] }, select: { id: true } }) : []).map((x) => x.id));
    const out = new Map<string, Cand>();
    for (const i of items) {
      // Место вещи — по её разделу сейчас: раздел мог сменить назначение после прошлой сборки
      const slot = i.product?.category.slot;
      if (i.product && i.variant && i.variant.available > 0 && visible.has(i.product.id) && isCapsuleSlot(slot)) out.set(i.id, candOf({ ...i.product, variant: i.variant }, slot, p));
    }
    return out;
  }

  /** Сборка всех вариантов. again — покупатель просит другие вещи: показанные раньше уступают почти таким же */
  async build(userId: string, o: { again?: boolean } = {}): Promise<{ notice: string | null }> {
    const w = await this.settings.capsuleWeights();
    return this.change<{ notice: string | null }>(userId, async (p, before, retry) => {
      // Пока считали, ту же капсулу собрал соседний запрос
      if (retry && !o.again && this.isFresh(p, before[0])) return { value: { notice: null } };
      const builtAt = new Date();
      const { ask, buyer, slots } = await this.ask(p, w);
      const items = before.flatMap((c) => c.items.map((i) => ({ ...i, variantNo: c.variantNo })));
      const pinnedItems = items.filter((i) => i.pinned);
      const live = await this.live(pinnedItems, p);
      const pools = await this.candidates(p, [...new Set([...slots, ...[...live.values()].map((c) => c.slot)])]);
      const pins = new Map<number, Cand[]>();
      const keys = new Map<string, string>();
      const lost: string[] = [];
      for (const i of pinnedItems) {
        const c = live.get(i.id);
        const pool = c ? (pools.get(c.slot) ?? []) : [];
        // Анкета не менялась — выбор покупателя не оспариваем, даже если размер другой. Менялась — ищем ту же вещь в новом размере
        const key = c && pinKey(p, c.slot);
        const keep = c && (key === ANY || i.pinnedFor === key ? c : (pool.find((x) => x.variantId === c.variantId) ?? pool.find((x) => x.productId === c.productId && x.colorId === c.colorId)));
        const list = pins.get(i.variantNo) ?? pins.set(i.variantNo, []).get(i.variantNo)!;
        if (!keep || list.some((x) => covers(x.slot).some((s) => covers(keep.slot).includes(s)))) {
          if (i.product) lost.push(quoted(i.product.title));
          continue;
        }
        list.push(keep);
        keys.set(keep.variantId, pinKey(p, keep.slot));
      }
      if (o.again) ask.seen = new Set(items.filter((i) => !i.pinned && i.productId).map((i) => i.productId!));
      const list = looks(pools, ask, pins);
      const built = await Promise.all(list.map((l) => this.result(p, l, ask, buyer)));
      const old = new Set(items.filter((i) => i.variantId).map((i) => i.variantId));
      const same = built.every((r) => r.items.every((c) => old.has(c.variantId)));
      // Пропажу закреплённого храним вместе с капсулой: собрать её могли при сохранении анкеты или из другого раздела сайта
      const gone = lost.length ? `Закреплённое больше не подходит или закончилось, убрали из капсулы: ${lost.join(', ')}` : null;
      const again = same ? 'Эти вещи по-прежнему подходят вам лучше других. Заменить их можно по одной, а предпочтения — изменить в анкете' : 'Подобрали заново. Закреплённые вещи остались на месте';
      return {
        value: { notice: gone ?? (o.again ? again : null) },
        write: async (tx) => {
          await tx.capsule.deleteMany({ where: { userId, variantNo: { gt: built.length } } });
          for (const [i, r] of built.entries()) {
            const mine = new Set((pins.get(list[i].no) ?? []).map((c) => c.variantId));
            await this.write(tx, p, i + 1, r, new Map([...keys].filter(([id]) => mine.has(id))), builtAt, gone);
          }
        },
      };
    });
  }

  private isFresh = (p: Profile, c: { engine: number; builtAt: Date } | null | undefined) => Boolean(c && c.engine >= ENGINE && c.builtAt >= p.updatedAt);

  /** Капсула пересобирается, если после сборки менялись анкета, правила подбора или раздел вещи (ТЗ §5.3): топ, ставший костюмом, закрывает и низ. false — анкета не пройдена */
  private async fresh(userId: string): Promise<{ notice: string | null } | false> {
    const p = await this.profile(userId);
    if (!p?.quizCompletedAt) return false;
    const all = await this.prisma.capsule.findMany({ where: { userId }, select: { engine: true, builtAt: true, items: { select: { slot: true, product: { select: { category: { select: { slot: true } } } } } } } });
    const moved = all.some((c) => c.items.some((i) => isCapsuleSlot(i.product?.category.slot) && i.product!.category.slot !== i.slot));
    return all.length && !moved && all.every((c) => this.isFresh(p, c)) ? { notice: null } : this.build(userId);
  }

  /** Варианта с таким номером может уже не быть (после дресс-кода их меньше) — берём ближайший */
  private pick(all: Saved[], variantNo: number): Saved {
    const c = all.find((x) => x.variantNo === variantNo) ?? all[Math.min(all.length, variantNo) - 1] ?? all[0];
    if (!c) throw new NotFoundException({ message: 'Капсулы пока нет — откройте её ещё раз' });
    return c;
  }

  // ─── чтение ──────────────────────────────────────────────────────────

  async get(user: Pick<User, 'id'>, variantNo = 1, said: string | null = null) {
    const state = await this.fresh(user.id);
    if (!state) return null;
    const [p, all] = await Promise.all([this.profile(user.id), this.saved(user.id)]);
    const capsule = this.pick(all, variantNo);
    const { ask, buyer } = await this.ask(p!, await this.settings.capsuleWeights());
    const [live, open] = await Promise.all([this.live(capsule.items, p!), openPages(this.prisma, capsule.items.map((i) => i.product?.slug))]);
    const empty: string[] = capsule.items.filter((i) => !i.variantId).flatMap((i) => covers(i.slot as CapsuleSlotId));
    const items = await Promise.all(
      capsule.items.map(async (it) => {
        const c = live.get(it.id);
        const photo = it.product && photosFor(it.product.media, it.variant?.colorId)[0];
        return {
          slot: it.slot, slotLabel: slotLabel(it.slot, it.product?.category.slug), pinned: it.pinned, unavailable: !c,
          notes: c ? notesOf(c, buyer, fitsSize) : [],
          // Пустое место: почему и не появилась ли вещь с тех пор. deleted — вещь была, но её убрали из каталога
          gap: it.variantId ? null : { reason: it.gap ?? 'deleted', appeared: it.gap === 'budget' || it.gap === 'shoe_size' ? false : await this.exists(p!, covers(it.slot as CapsuleSlotId)[0], isWhole(it.slot, empty)) },
          product: it.product && { id: it.product.id, slug: it.product.slug, onSite: open.has(it.product.slug), title: it.product.title, brand: it.product.brand.name, image: this.storage.publicUrl(thumbKey(photo ?? undefined)), imageSet: this.storage.cardSet(photo?.storageKey) },
          variant: it.variant && { id: it.variant.id, size: it.variant.size, heightRange: it.variant.heightRange, color: it.variant.color.name, colorHex: it.variant.color.hex, ...shown(it.variant), stock: it.variant.available },
        };
      }),
    );
    const now = [...live.values()];
    const total = now.reduce((s, c) => s + c.price, 0);
    return {
      variantNo: capsule.variantNo,
      variants: all.map((v) => v.variantNo),
      variantInfo: all.map((v) => {
        const wear = v.items.filter((i) => isBody(i.slot) && i.variant);
        return { no: v.variantNo, color: wear[0]?.variant!.color.name ?? null, hex: wear[0]?.variant!.color.hex ?? null, kind: !wear[0] ? null : wear[0].slot === 'suit' || wear[0].slot === 'dress' ? wear[0].slot : wear.length === 2 ? 'pair' : null };
      }),
      items, count: now.length, total,
      budget: ask.budget, overBudget: ask.budget !== null && total > ask.budget,
      explanations: reasons(now, buyer, ask.budget),
      /** Дресс-код не спрашивали: анкета пройдена до появления вопроса */
      askDressCode: !p!.dressCode,
      notice: said ?? capsule.notice,
      builtAt: capsule.builtAt,
    };
  }

  async alternatives(user: User, variantNo: number, slot: string) {
    if (!isCapsuleSlot(slot) || !(await this.fresh(user.id))) throw new NotFoundException(MOVED);
    const p = (await this.profile(user.id))!;
    const capsule = this.pick(await this.saved(user.id), variantNo);
    const item = capsule.items.find((i) => i.slot === slot);
    if (!item) throw new NotFoundException(MOVED);
    const { ask, buyer } = await this.ask(p, await this.settings.capsuleWeights());
    const pools = await this.candidates(p, isBody(slot) ? BODY_SLOTS : [slot]);
    if (sizeForSlot(p, slot).unknown) throw new BadRequestException({ message: 'Укажите размер обуви в анкете — без него другую пару не подобрать' });
    const live = await this.live(capsule.items, p);
    // Закончился один цвет — та же модель в другом цвете и есть лучшая замена
    const list = this.others(pools, ask, [...live.values()], { slot, productId: live.has(item.id) ? item.productId : null });
    const rows = new Map((await this.prisma.productVariant.findMany({ where: { id: { in: list.map((c) => c.variantId) } }, include: { product: ITEM } })).map((v) => [v.id, v]));
    return list.flatMap((c) => {
      const v = rows.get(c.variantId);
      if (!v) return [];
      const photo = photosFor(v.product.media, c.colorId)[0];
      return [{
        productId: c.productId, variantId: c.variantId, slot: c.slot, title: c.title, brand: v.product.brand.name, slug: v.product.slug,
        image: this.storage.publicUrl(thumbKey(photo)), imageSet: this.storage.cardSet(photo?.storageKey),
        color: c.colorName, colorHex: c.colorHex, size: c.size, heightRange: c.heightRange, price: c.price,
        notes: [...(c.slot === slot ? [] : [instead(slot, c.slot)]), ...notesOf(c, buyer, fitsSize)],
      }];
    });
  }

  // ─── правки покупателя ───────────────────────────────────────────────

  /** Вещи варианта вместе с закончившимися: те остаются на своих местах с пометкой, пока покупатель их не заменит */
  private async parts(capsule: Saved, p: Profile): Promise<{ items: Map<string, Cand>; dead: Set<string> }> {
    const live = await this.live(capsule.items, p);
    const items = new Map<string, Cand>();
    const dead = new Set<string>();
    for (const i of capsule.items) {
      const c = live.get(i.id) ?? (i.product && i.variant && isCapsuleSlot(i.slot) ? candOf({ ...i.product, variant: i.variant }, i.slot, p) : null);
      if (c) items.set(i.id, c);
      if (c && !live.has(i.id)) dead.add(c.variantId);
    }
    return { items, dead };
  }

  /** Состав варианта с новыми вещами: закрепления и причины пустых мест остаются прежними */
  private async save(p: Profile, capsule: Saved, items: Cand[], pin: Cand | null, dead: Set<string>) {
    const pinned = new Map(capsule.items.flatMap((i) => (i.pinned && i.variantId ? [[i.variantId, i.pinnedFor ?? '']] : [])) as [string, string][]);
    if (pin) pinned.set(pin.variantId, pinKey(p, pin.slot));
    const busy = new Set(items.flatMap((c) => covers(c.slot)));
    // Место удалённого из каталога костюма — это верх и низ: своей строкой он столкнулся бы с новым костюмом
    const empty = capsule.items
      .filter((i) => !i.variantId)
      .flatMap((i) => covers(i.slot as CapsuleSlotId).map((slot) => ({ slot, reason: (i.gap === 'shoe_size' && p.sizeShoes ? 'none' : (i.gap ?? 'none')) as Gap })))
      .filter((g, n, all) => !busy.has(g.slot) && all.findIndex((x) => x.slot === g.slot) === n);
    // Половина вместо костюма, к которой пары не нашлось. Без костюма одна половина — это состав для специальности
    const whole = capsule.items.some((i) => i.variantId && (i.slot === 'suit' || i.slot === 'dress'));
    const half = whole && items.filter((c) => c.slot === 'top' || c.slot === 'pants').length === 1 ? (['top', 'pants'] as const).filter((s) => !busy.has(s) && !empty.some((g) => g.slot === s)) : [];
    const gaps = [...empty, ...(await Promise.all(half.map(async (slot) => ({ slot, reason: await this.whyEmpty(p, slot, false) }))))];
    const total = items.reduce((s, c) => s + (dead.has(c.variantId) ? 0 : c.price), 0);
    return async (tx: Prisma.TransactionClient) => {
      await this.write(tx, p, capsule.variantNo, { items, gaps, total }, pinned, capsule.builtAt);
      await this.heard(tx, p.userId);
    };
  }

  /** Покупатель правит капсулу — сообщение о пропаже закреплённого он уже видел */
  private heard(tx: Prisma.TransactionClient, userId: string) {
    return tx.capsule.updateMany({ where: { userId, notice: { not: null } }, data: { notice: null } });
  }

  /** Поставить вещь в капсулу и закрепить её: замена из окна или «Добавить в капсулу» на странице товара. slot — чем заменяют */
  async place(user: Pick<User, 'id'>, variantNo: number, variantId: string, slot?: string) {
    const state = await this.fresh(user.id);
    if (!state) throw new BadRequestException({ message: 'Сначала пройдите анкету' });
    const w = await this.settings.capsuleWeights();
    const done = await this.change(user.id, async (p, all) => {
      const capsule = this.pick(all, variantNo);
      const v = await this.prisma.productVariant.findFirst({ where: { id: variantId, available: { gt: 0 }, product: visibleWhere() }, include: { color: true, product: ITEM } });
      if (!v) throw new BadRequestException({ message: 'Вещь закончилась — выберите другую' });
      const own = v.product.category.slot;
      if (!isCapsuleSlot(own) || (slot && slot !== own && !(isBody(slot) && isBody(own)))) throw new BadRequestException({ message: 'Эту вещь нельзя поставить в капсулу на это место' });
      const c = candOf({ ...v.product, variant: v }, own, p);
      if (isBody(own) && p.dressColorIds.length && !p.dressColorIds.includes(c.colorId)) {
        const colors = await this.prisma.color.findMany({ where: { id: { in: p.dressColorIds } }, orderBy: { name: 'asc' } });
        throw new BadRequestException({ message: `Цвет формы задаёт клиника: ${colors.map((x) => x.name.toLocaleLowerCase('ru')).join(', ')}. Выберите вещь в этом цвете или измените ответ в анкете` });
      }
      const { ask } = await this.ask(p, w);
      const { items, dead } = await this.parts(capsule, p);
      const pools: Pools = isBody(own) ? await this.candidates(p, BODY_SLOTS) : new Map();
      const r = put(pools, ask, [...items.values()], c);
      dead.delete(c.variantId);
      return { value: { variantNo: capsule.variantNo, title: c.title, removed: r.removed, filled: r.filled, notice: slot ? null : capsule.notice }, write: await this.save(p, capsule, r.items, c, dead) };
    });
    const gone = done.removed.map((c) => quoted(c.title)).join(' и ');
    const extra = done.filled.map((c) => quoted(c.title)).join(', ');
    // Со страницы товара: сообщение о пропаже закреплённого покупатель ещё не видел, а правка его сотрёт
    return this.get(user, done.variantNo, said(state.notice ?? done.notice, `${quoted(done.title)} теперь в капсуле${gone ? ` вместо ${gone}` : ''}${extra ? `. К ней подобрали: ${extra}` : ''}`));
  }

  /** «Подобрать замену» закончившейся вещи и «Поставить» на пустое место: остальные вещи не меняются */
  async fill(user: Pick<User, 'id'>, variantNo: number, slot: string) {
    const state = isCapsuleSlot(slot) && (await this.fresh(user.id));
    if (!isCapsuleSlot(slot) || !state) throw new NotFoundException(MOVED);
    const w = await this.settings.capsuleWeights();
    const done = await this.change(user.id, async (p, all) => {
      const capsule = this.pick(all, variantNo);
      const item = capsule.items.find((i) => i.slot === slot);
      if (!item) throw new NotFoundException(MOVED);
      const { ask } = await this.ask(p, w);
      const { items, dead } = await this.parts(capsule, p);
      items.delete(item.id);
      const kept = [...items.values()];
      if (sizeForSlot(p, slot).unknown) {
        // Пару поставили со страницы товара, а размера в анкете нет: место освобождаем — на нём спросят размер
        const bare = { ...capsule, items: capsule.items.map((i) => (i === item ? { ...i, variantId: null, gap: 'shoe_size' } : i)) };
        return { value: { variantNo: capsule.variantNo, titles: [] as string[] }, write: await this.save(p, bare, kept, null, dead) };
      }
      const pools = await this.candidates(p, isBody(slot) ? BODY_SLOTS : [slot]);
      const found = refill(pools, { ...ask, places: [...new Set([...ask.places, ...covers(slot)])] }, kept, covers(slot), item.variantId ?? undefined);
      if (!found.length) throw new BadRequestException({ message: 'Подходящей вещи в вашем размере сейчас нет' });
      return { value: { variantNo: capsule.variantNo, titles: found.map((c) => quoted(c.title)) }, write: await this.save(p, capsule, [...kept, ...found], null, dead) };
    });
    return this.get(user, done.variantNo, said(state.notice, done.titles.length ? `Подобрали: ${done.titles.join(', ')}` : 'Укажите размер обуви — подберём другую пару'));
  }

  /** Открепить: вещь остаётся, но «Подобрать заново» сможет её заменить */
  async unpin(user: Pick<User, 'id'>, variantNo: number, slot: string) {
    await this.change(user.id, async (_p, all) => {
      const capsule = all.find((c) => c.variantNo === variantNo && c.items.some((i) => i.slot === slot && i.pinned));
      if (!capsule) throw new NotFoundException({ message: 'Закреплённой вещи на этом месте нет' });
      return {
        value: null,
        write: async (tx) => {
          await tx.capsuleItem.updateMany({ where: { capsuleId: capsule.id, slot }, data: { pinned: false, pinnedFor: null } });
          await this.heard(tx, user.id);
        },
      };
    });
    return this.get(user, variantNo, 'Вещь откреплена: «Подобрать заново» сможет её заменить');
  }

  /**
   * Размер обуви, указанный прямо в капсуле: пара встаёт на пустое место, остальные вещи не меняются. Обычная правка анкеты
   * пересобрала бы капсулу целиком и вернула вещи, от которых покупатель отказался. saveSize записывает ответ в анкету.
   */
  async shoes(user: Pick<User, 'id'>, variantNo: number, saveSize: () => Promise<unknown>) {
    if (!(await this.fresh(user.id))) throw new BadRequestException({ message: 'Сначала пройдите анкету' });
    const was = answers((await this.profile(user.id))!);
    await saveSize();
    const w = await this.settings.capsuleWeights();
    const titles = await this.change<string[] | null>(user.id, async (p, all) => {
      const waiting = all.filter((c) => c.items.some((i) => i.gap === 'shoe_size'));
      // Успели поменять и другие ответы — капсула соберётся заново при чтении
      if (!waiting.length || answers(p) !== was) return { value: null };
      const { ask } = await this.ask(p, w);
      const pools = await this.candidates(p, ['shoes']);
      const writes: ((tx: Prisma.TransactionClient) => Promise<unknown>)[] = [];
      const names = new Set<string>();
      for (const c of waiting) {
        const { items, dead } = await this.parts(c, p);
        const kept = [...items.values()];
        const found = refill(pools, { ...ask, places: [...new Set([...ask.places, 'shoes' as const])] }, kept, ['shoes']);
        for (const x of found) names.add(quoted(x.title));
        writes.push(await this.save(p, c, [...kept, ...found], null, dead));
      }
      return {
        value: [...names],
        write: async (tx) => {
          for (const write of writes) await write(tx);
          await tx.capsule.updateMany({ where: { userId: user.id }, data: { builtAt: p.updatedAt } });
        },
      };
    });
    return this.get(user, variantNo, !titles ? 'Размер обуви сохранён' : titles.length ? `Подобрали обувь: ${titles.join(', ')}` : 'Размер обуви сохранён, но подходящей пары сейчас нет');
  }

  /** «Подходит вам» на витрине (ТЗ §4.3): пол, наличие в размере профиля и специальность. */
  async fitContext(userId: string) {
    const p = await this.profile(userId);
    if (!p?.quizCompletedAt) return null;
    return { profile: p, heightCm: p.heightCm, heightRange: heightRangeOf(p.heightCm), sizeFor: (slot: string | null) => sizeForSlot(p, slot) };
  }
}

/** Название товара в сообщении: «Костюм «Хирург»» с двойными кавычками не пишем */
const quoted = (title: string) => (title.includes('«') ? title : `«${title}»`);
const instead = (from: CapsuleSlotId, to: CapsuleSlotId) => {
  if (from !== 'suit' && from !== 'dress') return 'Вместо верха и низа';
  const what = from === 'dress' ? 'Вместо платья' : 'Вместо костюма';
  return to === 'top' ? `${what} — топ, низ к нему подберём` : what;
};
const MOVED = { message: 'Капсула изменилась — обновите страницу' };
/** Верх и низ пусты оба: их закроет одна вещь */
const isWhole = (slot: string, empty: string[]) => isBody(slot) && empty.includes('top') && empty.includes('pants');
const said = (...parts: (string | null)[]) => parts.filter(Boolean).join('. ');
/** Ответы анкеты, кроме размера обуви: по ним видно, менялось ли что-то ещё */
const answers = ({ updatedAt: _u, completenessPct: _c, sizeShoes: _s, specialties, ...p }: Profile) => JSON.stringify([p, specialties.map((s) => s.specialtyId).sort()]);
