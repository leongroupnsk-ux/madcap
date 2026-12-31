import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { retryDeadlock } from './deadlock';
import { PrismaService } from './prisma.service';

type Tx = Prisma.TransactionClient;
/** id — позиция заказа: по ней находим вещь, если строка варианта за это время слилась с другой */
type Line = { id?: string; variantId: string | null; qty: number };
export type StockReport = { id: string; stock: number };
/** restocked — вещь снова можно купить; changed — изменилось «в наличии / нет»; held — остаток не принят после отказа */
export type StockChange = { updated: string[]; restocked: string[]; changed: boolean; held: string[] };

const STALE_MS = 72 * 3600_000;
/**
 * Момент, на который верим фиду. Дата в нём бывает застывшей навсегда — это не должно навсегда же остановить остатки,
 * поэтому считаем её не старше трёх суток. Один раз, когда фид прочитан: применить его могут и через неделю.
 */
export const feedMoment = (date: Date) => new Date(Math.max(date.getTime(), Date.now() - STALE_MS));

/** Порядок строк одинаковый у всех: иначе два заказа с теми же вещами ждали бы друг друга вечно */
const sorted = (items: Line[]) => {
  const byId = new Map<string, number>();
  for (const i of items) if (i.variantId && i.qty > 0) byId.set(i.variantId, (byId.get(i.variantId) ?? 0) + i.qty);
  return [...byId].sort(([a], [b]) => (a < b ? -1 : 1));
};

/**
 * Остатки. stock — сколько вещей у поставщика, включая проданные, но ещё не отгруженные; reserved — сколько из них
 * в открытых заказах; available = stock − reserved считает база, и продаётся только он. Поэтому выгрузка поставщика,
 * которая о наших заказах не знает, проданное в продажу не возвращает.
 *
 * Всё, что меняет reserved, — только здесь и только внутри транзакции заказа.
 */
@Injectable()
export class StockService {
  constructor(private readonly prisma: PrismaService) {}

  /** Заказ оформлен: резерв, если вещей хватает. Возвращает вариант, которого не хватило */
  async reserve(tx: Tx, items: Line[]): Promise<string | null> {
    for (const [id, qty] of sorted(items)) {
      const n = await tx.$executeRaw`UPDATE product_variants SET reserved = reserved + ${qty} WHERE id = ${id}::uuid AND stock - reserved >= ${qty}`;
      if (!n) return id;
    }
    return null;
  }

  /** Заказ отменён до приёмки в СДЭК: вещи у поставщика, их снова можно продать */
  async release(tx: Tx, items: Line[]) {
    await this.each(tx, items, (id, qty) => tx.$executeRaw`UPDATE product_variants SET reserved = GREATEST(reserved - ${qty}, 0) WHERE id = ${id}::uuid`);
  }

  /**
   * Позиции прочитали до замка, а импорт в этот миг слил две строки одной вещи (variant-moves.ts): прежней строки нет,
   * и UPDATE молча не меняет ничего. Заказ уже указывает на новую — повторяем по ней, иначе резерв остался бы навсегда.
   */
  private async each(tx: Tx, items: Line[], run: (id: string, qty: number) => Promise<number>) {
    for (const [id, qty] of sorted(items)) {
      if (await run(id, qty)) continue;
      const lines = new Map(items.filter((i) => i.variantId === id && i.id).map((i) => [i.id!, i.qty]));
      const now = await tx.shipmentItem.findMany({ where: { id: { in: [...lines.keys()] } }, select: { id: true, variantId: true } });
      for (const [next, n] of sorted(now.map((x) => ({ variantId: x.variantId, qty: lines.get(x.id)! })))) if (next !== id) await run(next, n);
    }
  }

  /**
   * СДЭК принял посылку: вещей у поставщика стало меньше. Накладная — ещё не отгрузка: коробка может ждать на складе
   * выходные, и всё это время учётная система поставщика считает вещь своей.
   *
   * at — когда принял, а не когда мы об этом узнали: остаток, который поставщик сообщил позже, посылку уже не включает.
   * released — заказ отменили раньше, чем пришла весть о приёмке: резерв уже снят, уменьшается только остаток.
   */
  async ship(tx: Tx, items: Line[], at: Date, opts: { released?: boolean } = {}) {
    await this.each(tx, items, (id, qty) => tx.$executeRaw`
      UPDATE product_variants SET stock = CASE WHEN "stockAt" > ${at} THEN stock ELSE GREATEST(stock - ${qty}, 0) END, reserved = GREATEST(reserved - ${opts.released ? 0 : qty}, 0)
      WHERE id = ${id}::uuid`);
  }

  /** Сколько каждой вещи СДЭК принял после этого момента: выгрузка, сделанная раньше, о них не знает */
  async shippedSince(ids: string[], asOf: Date, tx: Tx = this.prisma): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const rows = await tx.$queryRaw<{ id: string; qty: number }[]>`
      SELECT i."variantId"::text AS id, SUM(i.qty)::int AS qty FROM shipment_items i JOIN shipments h ON h.id = i."shipmentId"
      WHERE h."handedOverAt" > ${asOf} AND i."variantId" = ANY(${ids}::uuid[]) GROUP BY 1`;
    return new Map(rows.map((r) => [r.id, r.qty]));
  }

  /**
   * Поставщик отказал «нет в наличии»: остаток был неверным, вещь снимается с продажи. Запоминаем число, которое он
   * сообщил последним: следующая выгрузка из той же учётной системы повторит его, и верить ей нельзя. Сообщил ноль —
   * запоминать нечего: любое число после него — новая поставка.
   */
  async refuse(tx: Tx, items: { id: string; variantId: string | null }[]) {
    const now = new Date();
    await this.each(tx, items.map((i) => ({ id: i.id, variantId: i.variantId, qty: 1 })), (id) => tx.$executeRaw`
      UPDATE product_variants SET stock = 0, "stockAt" = ${now}, "refusedStock" = NULLIF(COALESCE("saidStock", "refusedStock", stock), 0) WHERE id = ${id}::uuid`);
  }

  /**
   * Остаток от поставщика: файл, фид, API или карточка. asOf — на какой момент число верно: из него вычитаются вещи,
   * отгруженные позже, — выгрузка о них не знает. Если после этого момента остаток правили в карточке, прислали по API
   * или отказали по вещи, выгрузка старее и ничего не меняет: ночной фид, который читают каждый час, иначе каждый час
   * стирал бы дневные остатки. trusted — поставщик вписал число сам, глядя на карточку:
   * отказ снят. Но saidStock оно не уменьшает: учётная система о правке не знает и пришлёт прежнее.
   */
  async report(rows: StockReport[], opts: { asOf?: Date; trusted?: boolean; tx?: Tx } = {}): Promise<StockChange> {
    if (!rows.length) return { updated: [], restocked: [], changed: false, held: [] };
    const said = new Map(rows.map((r) => [r.id, r.stock]));
    const ids = [...said.keys()];
    const asOf = opts.asOf ?? new Date();
    const run = async (tx: Tx) => {
      // Сначала строки на замок, потом чтение отгрузок: иначе отгрузка, прошедшая между ними, не вычлась бы.
      // NO KEY — чтобы не ждать корзин и капсул, которые в этот миг ссылаются на те же вещи
      const before = await tx.$queryRaw<{ id: string; stock: number; available: number; refusedStock: number | null; stockAt: Date | null }[]>`
        SELECT id::text, stock, available, "refusedStock", "stockAt" FROM product_variants WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
      const known = opts.trusted ? before : before.filter((v) => !v.stockAt || v.stockAt <= asOf);
      const refused = opts.trusted ? [] : known.filter((v) => v.refusedStock !== null && said.get(v.id)! > 0 && said.get(v.id)! <= v.refusedStock);
      // Число уменьшилось — поставщик провёл отгрузку; если оно потом вырастет, это уже поставка
      for (const v of refused) if (said.get(v.id)! < v.refusedStock!) await tx.productVariant.update({ where: { id: v.id }, data: { refusedStock: said.get(v.id)!, saidStock: said.get(v.id)!, stockAt: asOf } });
      const next = known.filter((v) => !refused.includes(v));
      const shipped = await this.shippedSince(next.map((v) => v.id), asOf, tx);
      // Момент запоминаем и тогда, когда число прежнее, но вещь ждёт отгрузки: по нему ship решит, вычитать ли её.
      // Числу без даты (API, карточка) — всегда: выгрузка, сделанная раньше, не должна его стереть
      const now = await tx.$queryRaw<{ id: string; stock: number; available: number }[]>`
        UPDATE product_variants v SET stock = d.stock, "saidStock" = CASE WHEN ${!!opts.trusted} THEN GREATEST(COALESCE(v."saidStock", v."refusedStock", v.stock), d.said) ELSE d.said END, "refusedStock" = NULL, "stockAt" = ${asOf}
        FROM (SELECT unnest(${next.map((v) => v.id)}::uuid[]) AS id, unnest(${next.map((v) => Math.max(said.get(v.id)! - (shipped.get(v.id) ?? 0), 0))}::int[]) AS stock, unnest(${next.map((v) => said.get(v.id)!)}::int[]) AS said) d
        WHERE v.id = d.id AND (v.stock <> d.stock OR v."saidStock" IS DISTINCT FROM d.said OR v."refusedStock" IS NOT NULL OR v.reserved > 0 OR ${!opts.asOf})
        RETURNING v.id::text, v.stock, v.available`;
      const was = new Map(before.map((v) => [v.id, v]));
      return {
        updated: now.filter((v) => v.stock !== was.get(v.id)?.stock || was.get(v.id)?.refusedStock !== null).map((v) => v.id),
        restocked: now.filter((v) => v.available > 0 && !was.get(v.id)?.available).map((v) => v.id),
        changed: now.some((v) => v.available > 0 !== (was.get(v.id)?.available ?? 0) > 0),
        held: refused.map((v) => v.id),
      };
    };
    return opts.tx ? run(opts.tx) : retryDeadlock(() => this.prisma.$transaction(run));
  }

  /** Позиции, пропавшие из полного фида, — нет в наличии. Кроме тех, чей остаток сообщили позже, чем сделан фид */
  async absent(supplierId: string, present: string[], asOf: Date) {
    await this.prisma.$executeRaw`
      UPDATE product_variants v SET stock = 0, "saidStock" = 0, "refusedStock" = NULL, "stockAt" = ${asOf} FROM products p
      WHERE p.id = v."productId" AND p."supplierId" = ${supplierId}::uuid AND v."fromFeed" AND (v.stock > 0 OR v."refusedStock" IS NOT NULL) AND (v."stockAt" IS NULL OR v."stockAt" <= ${asOf})
        AND NOT EXISTS (SELECT 1 FROM unnest(${present}::text[]) f WHERE f = v.sku)`;
  }
}
