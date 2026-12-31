import { COLOR_TYPES, isRareHeight, sizeForSlot, type CapsulePlace, type CapsuleSlotId, type CapsuleWeights, type ColorType } from '@aesculap/shared';

/**
 * Правила подбора капсулы без базы (ТЗ §5.2). Сервис приносит подходящих кандидатов, здесь из них собираются варианты:
 * сначала верх и низ (пара, костюм или платье), затем остальные места, затем укладка в бюджет.
 */

/** Товар в одном цвете: лучшая по росту и цене вещь этого цвета в размере покупателя */
export type Cand = {
  productId: string; variantId: string; slot: CapsuleSlotId; title: string;
  colorId: string; colorName: string; colorHex: string; family: string;
  price: number; size: string; heightRange: string | null;
  specialtyIds: string[]; antibacterial: boolean; washing: number | null;
  /** На сколько сантиметров не по росту (heightGap) */
  gap: number;
  /** На сколько размеров верх покупателя отличается от низа: костюм и платье сядут хуже пары */
  steps: number;
  /** Юбка: занимает место брюк, но в пояснениях названа своим именем */
  skirt?: boolean;
};
export type Pools = Map<CapsuleSlotId, Cand[]>;
export type Kind = 'pair' | 'suit' | 'dress' | 'part';
export type Ask = {
  places: CapsulePlace[]; palette: readonly string[]; specialtyIds: Set<string>; weights: CapsuleWeights;
  /** В копейках; null — без ограничения */
  budget: number | null;
  /** Уже показанные вещи: «Подобрать заново» предпочитает другие, если они почти не хуже */
  seen?: Set<string>;
};
export type Look = { items: Cand[]; /** Места, пустые ради бюджета */ budgetGaps: CapsulePlace[] };
type Body = {
  items: Cand[]; kind: Kind; complete: boolean; off: number; steps: number; price: number; score: number;
  /** Разные цвета, хотя низ в цвет верха есть: берём, только когда одноцветная пара хуже по росту или не по карману */
  spare: boolean;
};

export const MAX_LOOKS = 3;
/** Чем важнее место, тем охотнее ради него берётся вещь попроще. Сравнимо с оценкой вещи (weights) */
const PLACE_VALUE: Record<string, number> = { gown: 8, shoes: 6, headwear: 3, accessory: 1.5 };
const SEEN = 1.5;
const ONE_PIECE = ['suit', 'dress'] as const;
const BODY: readonly string[] = ['top', 'pants', ...ONE_PIECE];
export const isBody = (slot: string) => BODY.includes(slot);
const isOnePiece = (slot: string) => slot === 'suit' || slot === 'dress';
const isNeutral = (c: Cand) => c.family.startsWith('neutral');
const sum = (list: Cand[]) => list.reduce((s, c) => s + c.price, 0);

/** Какие места занимает вещь */
export const covers = (slot: CapsuleSlotId): CapsulePlace[] => (isOnePiece(slot) ? ['top', 'pants'] : [slot as CapsulePlace]);

export function scoreOf(c: Cand, ask: Ask, main: string | null): number {
  const w = ask.weights;
  let s = !c.specialtyIds.length ? w.specialtyNone : c.specialtyIds.some((id) => ask.specialtyIds.has(id)) ? w.specialtyMatch : w.specialtyOther;
  if (c.antibacterial) s += w.antibacterial;
  if ((c.washing ?? 0) >= 60) s += w.washing60;
  if (ask.palette.includes(c.family)) s += w.palette;
  if (c.slot === 'gown' && c.family === 'neutral-light') s += w.gownLight;
  // Костюм всегда одного цвета — это та же заслуга, что у подобранных в цвет топа и брюк
  if (isOnePiece(c.slot) || (main && c.colorId === main && (c.slot === 'top' || c.slot === 'pants'))) s += w.sameColorTopPants;
  if (main && c.colorId === main && (c.slot === 'accessory' || c.slot === 'headwear')) s += w.sameColorAccessory;
  if (c.slot === 'suit') s += w.suit;
  if (c.slot === 'dress') s += w.dress;
  if (ask.seen?.has(c.productId)) s -= SEEN;
  return s;
}

/** При равных баллах — ближе по росту, а из равно далёких длиннее: лишнее подшивают, недостающее не добавить */
const misfit = (c: Cand) => (c.gap < 0 ? 0.5 - c.gap : c.gap);
/** По росту, затем по оценке и цене; при полном равенстве — по id, чтобы выбор не зависел от порядка строк в базе */
const byFit = (ask: Ask, main: string | null) => {
  const score = new Map<Cand, number>();
  const of = (c: Cand) => score.get(c) ?? (score.set(c, scoreOf(c, ask, main)), score.get(c)!);
  return (a: Cand, b: Cand) => Number(a.gap !== 0) - Number(b.gap !== 0) || of(b) - of(a) || misfit(a) - misfit(b) || a.price - b.price || (a.variantId < b.variantId ? -1 : 1);
};
/** Лучшие и самые дешёвые (вообще и точно по росту) — чтобы было чем уложиться в бюджет */
function shortlist(list: Cand[], order: (a: Cand, b: Cand) => number, n: number): Cand[] {
  const top = [...list].sort(order).slice(0, n);
  const cheap = (from: Cand[]) => from.reduce<Cand | null>((m, c) => (!m || c.price < m.price ? c : m), null);
  return [...new Set([...top, cheap(list), cheap(list.filter((c) => c.gap === 0))])].filter((c): c is Cand => !!c);
}
const groupBy = <T>(list: T[], key: (x: T) => string) => {
  const out = new Map<string, T[]>();
  for (const x of list) (out.get(key(x)) ?? out.set(key(x), []).get(key(x))!).push(x);
  return out;
};

// ─── верх и низ ────────────────────────────────────────────────────────

function body(items: Cand[], ask: Ask, spare = false): Body {
  const one = isOnePiece(items[0].slot);
  const main = items[0].colorId;
  const need = ask.places.filter((p) => p === 'top' || p === 'pants').length;
  return {
    items, spare, kind: one ? (items[0].slot as Kind) : items.length === 2 ? 'pair' : 'part', complete: one || items.length >= need,
    // Костюм не по росту — это сразу и верх, и низ
    off: items.reduce((s, c) => s + (c.gap ? (one ? 2 : 1) : 0), 0), steps: items[0].steps, price: sum(items),
    score: items.reduce((s, c) => s + scoreOf(c, ask, main), 0) / items.length,
  };
}

/** Все разумные пары, костюмы и платья. locks — что уже выбрано: тогда только сочетания с этими вещами */
function bodies(pools: Pools, ask: Ask, locks: Cand[] = []): Body[] {
  const [needTop, needPants] = [ask.places.includes('top'), ask.places.includes('pants')];
  if (!needTop && !needPants) return [];
  const fixed = (slot: CapsuleSlotId) => locks.filter((c) => c.slot === slot);
  const one = locks.find((c) => isOnePiece(c.slot));
  if (one) return [body([one], ask)];
  const halves = locks.some((c) => c.slot === 'top' || c.slot === 'pants');
  const tops = !needTop ? [] : fixed('top').length ? fixed('top') : (pools.get('top') ?? []);
  const pants = !needPants ? [] : fixed('pants').length ? fixed('pants') : (pools.get('pants') ?? []);
  const out: Cand[][] = [];
  const mixed = new Set<Cand[]>();
  if (needTop && needPants) {
    const byColor = groupBy(pants, (c) => c.colorId);
    // Разные цвета уместны, только если низ нейтральный; пёстрая пара — когда другого низа нет вовсе
    const neutral = pants.filter(isNeutral);
    const spare = shortlist(neutral.length ? neutral : pants, byFit(ask, null), 3);
    for (const [color, list] of groupBy(tops, (c) => c.colorId)) {
      const same = byColor.get(color);
      for (const t of shortlist(list, byFit(ask, color), 3)) {
        for (const p of same ? shortlist(same, byFit(ask, color), 3) : spare) out.push([t, p]);
        if (same && neutral.length) for (const p of spare) if (p.colorId !== color) mixed.add(out[out.push([t, p]) - 1]);
      }
    }
    if (!halves) for (const slot of ONE_PIECE) for (const c of pools.get(slot) ?? []) out.push([c]);
  }
  if (!out.length) for (const c of [...tops, ...pants]) out.push([c]);
  return out.map((items) => body(items, ask, mixed.has(items)));
}

/** Полный комплект → не чужой размер → по карману → по росту → в один цвет → оценка → цена */
const better = (ask: Ask) => (a: Body, b: Body) =>
  Number(b.complete) - Number(a.complete) ||
  Number(a.steps > 1) - Number(b.steps > 1) ||
  Number(over(a, ask)) - Number(over(b, ask)) ||
  a.off - b.off ||
  Number(a.spare) - Number(b.spare);
const over = (b: Body, ask: Ask) => ask.budget !== null && b.price > ask.budget;
const misfits = (b: Body) => b.items.reduce((s, c) => s + misfit(c), 0);
const keyOf = (b: Pick<Body, 'items'>) => b.items.map((c) => `${c.productId}:${c.colorId}`).sort().join('|');
const byWorth = (a: Body, b: Body) => b.score - a.score || misfits(a) - misfits(b) || a.price - b.price || (keyOf(a) < keyOf(b) ? -1 : 1);

/** Насколько вариант повторяет уже выбранные: 0 — другие модели в другом цвете … 3 — отличается одной вещью */
function repeats(b: Body, used: Cand[][]): number {
  const flat = used.flat();
  const sameColor = flat.some((c) => c.colorId === b.items[0].colorId);
  const sameModel = b.items.some((x) => flat.some((c) => c.productId === x.productId));
  return Number(sameModel) + (sameColor ? 2 : 0);
}

function nextBody(all: Body[], ask: Ask, used: Cand[][], last: boolean): Body | null {
  const taken = new Set(used.map((items) => keyOf({ items })));
  const free = all.filter((b) => !taken.has(keyOf(b)));
  if (!free.length) return null;
  const order = better(ask);
  const best = [...free].sort((a, b) => order(a, b) || repeats(a, used) - repeats(b, used) || byWorth(a, b))[0];
  // Три костюма разного цвета — не выбор, если есть и пара: последний вариант отдаём другому виду, когда он не хуже по посадке
  if (last && used.length) {
    const kinds = new Set<string>(used.map((items) => (items.length === 2 ? 'pair' : items[0].slot)));
    const other = kinds.size === 1 ? free.filter((b) => b.complete && b.steps <= 1 && !kinds.has(b.kind)).sort((a, b) => order(a, b) || byWorth(a, b))[0] : undefined;
    if (other && kinds.has(best.kind) && (!over(other, ask) || over(best, ask))) return other;
  }
  return best;
}

// ─── остальные места и бюджет ──────────────────────────────────────────

type ComposeOptions = {
  /** Выбрано раньше: эти вещи не трогаем */
  locks?: Cand[]; body: Body | null; bodyPool?: Body[]; used?: Cand[][];
  /** Какие места заполнить; по умолчанию — все места капсулы */
  fill?: CapsulePlace[];
  /** Места, которые просил заполнить покупатель: остаться пустыми ради бюджета они не могут */
  must?: boolean;
};

export function compose(pools: Pools, ask: Ask, o: ComposeOptions): Look {
  const locks = o.locks ?? [];
  const main = o.body?.items[0].colorId ?? null;
  const usedIds = new Set((o.used ?? []).flat().map((c) => c.variantId));
  const extras = (o.fill ?? ask.places).filter((p) => p !== 'top' && p !== 'pants' && !locks.some((c) => c.slot === p));
  const order = byFit(ask, main);
  const lists = extras.map((place) => {
    const pool = pools.get(place) ?? [];
    // Соседняя ростовка — только если точной нет
    const exact = pool.filter((c) => c.gap === 0);
    const list = shortlist(exact.length ? exact : pool, order, 6);
    // В разных вариантах — разные халаты, если другой не хуже и не заметно дороже
    const [first] = list;
    const fresh = first && usedIds.has(first.variantId) ? list.find((c) => !usedIds.has(c.variantId) && c.price <= first.price * 1.15 && scoreOf(c, ask, main) >= scoreOf(first, ask, main) - 1) : undefined;
    return { place, list: fresh ? [fresh, ...list.filter((c) => c !== fresh)] : list };
  });
  const rest = locks.filter((c) => !o.body?.items.includes(c));
  const pick = (b: Body | null, chosen: (Cand | null)[]): Look => ({
    items: [...(b?.items ?? []), ...rest, ...chosen.filter((c): c is Cand => !!c)],
    budgetGaps: lists.filter((l, i) => l.list.length && !chosen[i]).map((l) => l.place),
  });
  const wish = lists.map((l) => l.list[0] ?? null);
  if (ask.budget === null || (o.body?.price ?? 0) + sum(rest) + sum(wish.filter((c): c is Cand => !!c)) <= ask.budget) return pick(o.body, wish);

  // Не помещаемся: перебираем сочетания и берём самое ценное из тех, что по карману. Верх и низ меняем только на
  // такие же по виду, цвету и посадке — иначе вариант перестал бы быть собой
  const budget = ask.budget - sum(rest);
  const same = (b: Body) => b.kind === o.body!.kind && b.items[0].colorId === main && b.off <= o.body!.off && b.complete === o.body!.complete && Number(b.spare) <= Number(o.body!.spare);
  const taken = new Set((o.used ?? []).map((items) => keyOf({ items: items.filter((c) => isBody(c.slot)) })));
  const choices = !o.body ? [null] : (() => {
    const pool = (o.bodyPool ?? []).filter((b) => same(b) && !taken.has(keyOf(b))).sort(byWorth);
    const cheap = [...pool].sort((a, b) => a.price - b.price).slice(0, 2);
    return [...new Set([o.body, ...pool.slice(0, 6), ...cheap])];
  })();
  let best: { value: number; price: number; look: Look } | null = null;
  const walk = (b: Body | null, i: number, chosen: (Cand | null)[], price: number, value: number) => {
    if (price > budget) return;
    if (i === lists.length) {
      if (!best || value > best.value + 1e-9 || (Math.abs(value - best.value) < 1e-9 && price < best.price)) best = { value, price, look: pick(b, chosen) };
      return;
    }
    const { place, list } = lists[i];
    for (const c of list) walk(b, i + 1, [...chosen, c], price + c.price, value + Math.max(0.1, PLACE_VALUE[place] + scoreOf(c, ask, main)));
    if (!o.must || !list.length) walk(b, i + 1, [...chosen, null], price, value);
  };
  for (const b of choices) walk(b, 0, [], b?.price ?? 0, (b?.score ?? 0) * 2);
  if (best) return (best as { look: Look }).look;
  // Даже самое дешёвое дороже бюджета: оставляем верх и низ подешевле, об остальном скажем честно
  const cheapest = choices.reduce((m, b) => (b && (!m || b.price < m.price) ? b : m), choices[0]);
  return pick(cheapest, lists.map((l) => (o.must ? l.list.reduce<Cand | null>((m, c) => (!m || c.price < m.price ? c : m), null) : null)));
}

/**
 * До трёх разных вариантов. pins — закреплённое покупателем по номеру варианта: такой вариант собирается вокруг своих
 * вещей и не исчезает, даже если отличаться ему больше нечем. no — под каким номером вариант просили: вариантов может стать
 * меньше, и номера сдвинутся, а закрепление должно остаться при своих вещах.
 */
export function looks(pools: Pools, ask: Ask, pins: Map<number, Cand[]> = new Map()): (Look & { no: number })[] {
  const all = bodies(pools, ask);
  const out = new Map<number, Look>();
  const bodyOf = (l: Look) => l.items.filter((c) => isBody(c.slot));
  const used = () => [...out.values()].map(bodyOf).filter((b) => b.length);
  const add = (no: number, b: Body | null, pool: Body[], locks: Cand[]) =>
    out.set(no, compose(pools, { ...ask, places: withPins(ask.places, locks) }, { locks, body: b, bodyPool: pool, used: [...out.values()].map((l) => l.items) }));

  // Верху и низу достаётся то, что осталось от бюджета после закреплённых халата, обуви и прочего
  const rest = (locks: Cand[]): Ask => ({ ...ask, budget: ask.budget === null ? null : ask.budget - sum(locks.filter((c) => !isBody(c.slot))) });

  // Сначала варианты, где закреплены верх или низ: остальные должны отличаться от них
  for (const [no, locks] of [...pins].sort((a, b) => a[0] - b[0])) {
    if (!locks.some((c) => isBody(c.slot))) continue;
    const pool = bodies(pools, { ...ask, places: withPins(ask.places, locks) }, locks);
    add(no, nextBody(pool, rest(locks), used(), false) ?? pool[0] ?? null, pool, locks);
  }
  for (let no = 1; no <= MAX_LOOKS; no++) {
    if (out.has(no)) continue;
    const locks = pins.get(no) ?? [];
    const next = nextBody(all, rest(locks), used(), no === MAX_LOOKS);
    if (next || locks.length || !out.size) add(no, next ?? (locks.length ? ([...all].sort((a, b) => better(rest(locks))(a, b) || byWorth(a, b))[0] ?? null) : null), all, locks);
  }
  return [...out].sort((a, b) => a[0] - b[0]).map(([no, l]) => ({ ...l, no }));
}
const withPins = (places: CapsulePlace[], locks: Cand[]) => [...new Set([...places, ...locks.flatMap((c) => covers(c.slot))])];

/**
 * Поставить вещь в капсулу. Костюм и платье встают вместо верха и низа; топ или брюки — вместо костюма, и тогда вторая
 * половина подбирается к ним. Остальные вещи не меняются.
 */
export function put(pools: Pools, ask: Ask, items: Cand[], add: Cand): { items: Cand[]; removed: Cand[]; filled: Cand[] } {
  const removed = items.filter((c) => c.variantId !== add.variantId && covers(c.slot).some((p) => covers(add.slot).includes(p)));
  const kept = [...items.filter((c) => c.variantId !== add.variantId && !removed.includes(c)), add];
  if (!removed.some((c) => isOnePiece(c.slot)) || isOnePiece(add.slot)) return { items: kept, removed, filled: [] };
  const filled = refill(pools, { ...ask, places: withPins(ask.places, removed) }, kept, ['top', 'pants']);
  return { items: [...kept, ...filled], removed, filled };
}

/** Вещи на пустые места places к тому, что уже есть; avoid — закончившийся вариант товара: та же модель в другом цвете подойдёт */
export function refill(pools: Pools, ask: Ask, items: Cand[], places: CapsulePlace[], avoid?: string): Cand[] {
  const rest: Pools = avoid ? new Map([...pools].map(([slot, list]) => [slot, list.filter((c) => c.variantId !== avoid)])) : pools;
  const busy = new Set(items.flatMap((c) => covers(c.slot)));
  const empty = places.filter((p) => !busy.has(p));
  const wantBody = empty.some((p) => p === 'top' || p === 'pants');
  const pool = wantBody ? bodies(rest, ask, items.filter((c) => isBody(c.slot))) : [];
  const order = better({ ...ask, budget: ask.budget === null ? null : ask.budget - sum(items.filter((c) => !isBody(c.slot))) });
  const b = wantBody ? ([...pool].sort((x, y) => order(x, y) || byWorth(x, y))[0] ?? null) : null;
  const current = b ?? (items.some((c) => isBody(c.slot)) ? body(items.filter((c) => isBody(c.slot)), ask) : null);
  const look = compose(rest, ask, { locks: items, body: current, bodyPool: pool, fill: empty, must: true });
  return look.items.filter((c) => !items.includes(c));
}

// ─── что сказать покупателю ────────────────────────────────────────────

export type Buyer = {
  heightCm: number | null; sizeTop: string | null; sizeBottom: string | null; sizeShoes: string | null;
  colorType: string | null; dressColorIds: string[]; specialties: { id: string; name: string }[];
};
const CLOTHES = new Set<string>(['top', 'pants', 'suit', 'dress', 'gown', 'headwear']);
const SHORT: Record<CapsuleSlotId, string> = { top: 'топ', pants: 'брюки', suit: 'костюм', dress: 'платье', gown: 'халат', shoes: 'обувь', headwear: 'головной убор', accessory: 'аксессуар' };
const names = (list: Cand[]) => list.map((c) => (c.skirt ? 'юбка' : SHORT[c.slot])).join(', ');
const lower = (s: string) => s.toLocaleLowerCase('ru');

/** «Почему мы рекомендуем»: только то, что верно для вещей, которые в капсуле сейчас */
export function reasons(items: Cand[], p: Buyer, budget: number | null): string[] {
  const out: string[] = [];
  const wear = items.filter((c) => isBody(c.slot));
  const cloth = items.filter((c) => CLOTHES.has(c.slot));
  const gown = items.find((c) => c.slot === 'gown');
  const one = wear.find((c) => isOnePiece(c.slot));
  const skirt = wear.some((c) => c.skirt);
  // Есть только верх или только низ — так и говорим
  const what = one || wear.length === 2 ? 'Верх и низ' : wear[0]?.slot === 'top' ? 'Топ' : skirt ? 'Юбка' : 'Брюки';
  const withGown = gown ? `, халат — ${lower(gown.colorName)}` : '';
  if (one) out.push(`${one.slot === 'suit' ? 'Костюм' : 'Платье'} закрывает и верх, и низ: ${lower(one.colorName)}${withGown}`);
  else if (wear.length === 2 && wear[0].colorId === wear[1].colorId) out.push(`Топ и ${skirt ? 'юбка' : 'брюки'} — в одном цвете: ${lower(wear[0].colorName)}${withGown}`);
  if (p.dressColorIds.length && wear.length && wear.every((c) => p.dressColorIds.includes(c.colorId))) out.push(`${what} — в цвете, который задаёт клиника`);
  const type = p.colorType ? COLOR_TYPES[p.colorType as ColorType] : null;
  const inPalette = (c: Cand) => (type!.families as readonly string[]).includes(c.family);
  if (type && wear.length && wear.every(inPalette)) {
    out.push(cloth.every(inPalette) ? `Палитра соответствует вашему цветотипу: ${type.label}` : `${what} — из палитры вашего цветотипа: ${type.label}`);
  }
  const anti = cloth.filter((c) => c.antibacterial);
  const hot = cloth.filter((c) => (c.washing ?? 0) >= 60);
  if (anti.length) out.push(anti.length === cloth.length ? 'Ткань с антибактериальной обработкой' : `С антибактериальной обработкой: ${names(anti)}`);
  if (hot.length) out.push(hot.length === cloth.length ? 'Всю одежду можно стирать при 60°' : `Можно стирать при 60°: ${names(hot)}`);
  const mine = items.filter((c) => p.specialties.some((s) => c.specialtyIds.includes(s.id)));
  if (mine.length) {
    const specs = p.specialties.filter((s) => mine.some((c) => c.specialtyIds.includes(s.id)));
    out.push(`Для специальности ${specs.map((s) => `«${s.name}»`).join(', ')}: ${names(mine)}`);
  }
  if (budget !== null && items.length) {
    const rub = (budget / 100).toLocaleString('ru-RU');
    out.push(sum(items) > budget ? `Не уложились в бюджет до ${rub} ₽ — замените вещи или измените бюджет` : `В бюджете до ${rub} ₽`);
  }
  return out;
}

/** Чем вещь отличается от анкеты: соседняя ростовка, другой размер */
export function notesOf(c: Pick<Cand, 'slot' | 'size' | 'heightRange' | 'gap'>, p: Buyer, fits: (size: string, wanted: string | null) => boolean): string[] {
  const out: string[] = [];
  if (c.gap > 0) out.push(`Соседняя ростовка: длиннее на ${c.gap} см, можно подшить`);
  if (c.gap < 0) out.push(`Соседняя ростовка: короче на ${-c.gap} см`);
  if (!c.heightRange && isRareHeight(p.heightCm) && (c.slot === 'pants' || isOnePiece(c.slot))) out.push('Ростовка не указана — уточните длину');
  const need = sizeForSlot(p, c.slot);
  if (need.size && !fits(c.size, need.size)) out.push(`Размер ${c.size}, а по анкете — ${need.size}`);
  else if (need.larger) out.push(`Размер взят по большему: верх ${p.sizeTop}, низ ${p.sizeBottom}`);
  return out;
}
