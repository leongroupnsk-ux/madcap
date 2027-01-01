import type { Prisma, PrismaClient } from '@prisma/client';
import { ACCESS_OPEN } from '../auth/access';
import { retryDeadlock } from '../common/deadlock';
import { IMAGE_WIDTHS, variantKey } from '../common/image-keys';
import type { StockService } from '../common/stock.service';
import type { StorageService } from '../common/storage.service';
import { repriceSales } from '../promotions/price';
import { DEMO_BRANDS, DEMO_EDITORIAL_SLUGS, DEMO_EMAILS, DEMO_PROMOTIONS, DEMO_SUPPLIERS } from './markers';

type Db = PrismaClient | Prisma.TransactionClient;
type Files = { dirs: string[]; keys: string[] };

const INNS = Object.values(DEMO_SUPPLIERS).map((s) => s.inn);
/** Тестовая оплата (fake.provider.ts) или её не было: настоящих денег по заказу нет */
const realMoney = (o: { paymentId: string | null; paymentStatus: string }) => Boolean(o.paymentId && !o.paymentId.startsWith('test-') && o.paymentStatus !== 'canceled');
const withCopies = (key: string) => [key, ...IMAGE_WIDTHS.map((w) => variantKey(key, w))];
const imagesIn = (html: string) => [...html.matchAll(/\/api\/files\/(content\/[\w.-]+)/g)].map((m) => `public/${m[1]}`);

const SIGNS: Prisma.SupplierWhereInput[] = [{ inn: { in: INNS } }, { legalName: { contains: '(демо)' } }, { yookassaAccountId: { startsWith: 'demo-' } }];
/**
 * Демо-поставщик — любые два признака из трёх. Одного мало: выдуманный ИНН может оказаться у настоящей компании, а на стенде
 * могли поменять любой из них. Один признак — строка в «Проверьте сами».
 */
const DEMO_SUPPLIER: Prisma.SupplierWhereInput = { OR: SIGNS.flatMap((a, i) => SIGNS.slice(i + 1).map((b) => ({ AND: [a, b] }))) };

/** Что из демо-данных есть в базе. Ничего не меняет */
export async function scanDemo(db: Db) {
  const suppliers = await db.supplier.findMany({
    where: DEMO_SUPPLIER,
    select: { id: true, inn: true, legalName: true },
  });
  const users = await db.user.findMany({ where: { email: { in: DEMO_EMAILS } }, select: { id: true, email: true, role: true } });
  const supplierIds = suppliers.map((s) => s.id);
  const userIds = users.map((u) => u.id);
  const products = await db.product.findMany({ where: { supplierId: { in: supplierIds } }, select: { id: true } });
  const productIds = products.map((p) => p.id);
  const [variants, articles, collections, promotions, reviews, orders, brands] = await Promise.all([
    db.productVariant.count({ where: { productId: { in: productIds } } }),
    db.article.findMany({ where: { OR: [{ supplierId: { in: supplierIds } }, { supplierId: null, slug: { in: DEMO_EDITORIAL_SLUGS } }] }, select: { id: true, coverKey: true, body: true } }),
    db.collection.findMany({ where: { supplierId: { in: supplierIds } }, select: { id: true, coverKey: true } }),
    // Демо-акцию могли переименовать и пустить в дело: адрес у неё прежний, а название уже своё — такую не трогаем
    db.promotion.findMany({ where: { OR: Object.values(DEMO_PROMOTIONS) }, select: { id: true } }),
    db.review.findMany({ where: { OR: [{ productId: { in: productIds } }, { userId: { in: userIds } }] }, select: { id: true, photos: true } }),
    db.order.findMany({
      where: { OR: [{ userId: { in: userIds } }, { shipments: { some: { supplierId: { in: supplierIds } } } }] },
      select: { id: true, number: true, userId: true, paymentId: true, paymentStatus: true },
      orderBy: { createdAt: 'asc' },
    }),
    // Бренды приходят только вместе с демо-каталогом: нет его — значит, бренд завели сами
    supplierIds.length
      ? db.brand.findMany({ where: { name: { in: DEMO_BRANDS }, products: { none: { supplierId: { notIn: supplierIds } } } }, select: { id: true, sizeChart: true } })
      : Promise.resolve([]),
  ]);
  return { supplierIds, userIds, productIds, suppliers, users, variants, articles, collections, promotions, reviews, orders, brands: brands.filter((b) => !b.sizeChart) };
}
export type DemoScan = Awaited<ReturnType<typeof scanDemo>>;

export const demoRows = (s: DemoScan): [string, number][] => [
  ['Поставщики', s.suppliers.length],
  ['Демо-администратор', s.users.filter((u) => u.role === 'admin').length],
  ['Сотрудники поставщиков и покупатели', s.users.filter((u) => u.role !== 'admin').length],
  ['Товары', s.productIds.length],
  ['Размеры и цвета товаров', s.variants],
  ['Статьи и подборки', s.articles.length + s.collections.length],
  ['Акции', s.promotions.length],
  ['Отзывы', s.reviews.length],
  ['Заказы', s.orders.length],
  ['Бренды без настоящих товаров', s.brands.length],
];

/** Почему удалять нельзя. Пусто — можно */
export async function demoBlockers(db: Db, s: DemoScan, opts: { withTestOrders: boolean; stand: boolean }): Promise<string[]> {
  const out: string[] = [];
  if (opts.stand) out.push('Это демо-стенд (ALLOW_TEST_PROVIDERS=1): демо-данные здесь нужны. Если стенд становится боевым, сначала уберите эту строку из .env.production и перезапустите API.');
  const owner = await db.user.count({
    where: { role: 'admin', deletedAt: null, blockedAt: null, ...ACCESS_OPEN, totpEnabledAt: { not: null }, email: { notIn: DEMO_EMAILS }, OR: [{ staffRole: null }, { staffRole: 'owner' }] },
  });
  if (!owner) out.push('Нет настоящего владельца с кодом входа: без демо-администратора в админку никто не попадёт. Создайте его (npx tsx scripts/create-admin.ts почта@домен), войдите и включите вход по коду.');
  const paid = s.orders.filter(realMoney);
  if (paid.length) out.push(`Заказы с настоящей оплатой: № ${paid.map((o) => o.number).join(', ')}. Это бухгалтерские документы, удалять их нельзя. Сначала решите с бухгалтером, что делать с этими заказами.`);
  const others = s.orders.filter((o) => !realMoney(o) && !s.userIds.includes(o.userId));
  if (others.length && !opts.withTestOrders) out.push(`Демо-товары есть в заказах других покупателей, оплата тестовая: № ${others.map((o) => o.number).join(', ')}. Чтобы удалить и эти заказы, добавьте --with-test-orders.`);
  return out;
}

/** Что команда не решает сама, но человеку стоит проверить */
export async function demoNotes(db: Db): Promise<string[]> {
  const out: string[] = [];
  const sure = (await db.supplier.findMany({ where: DEMO_SUPPLIER, select: { id: true } })).map((x) => x.id);
  const alike = await db.supplier.findMany({ where: { id: { notIn: sure }, OR: SIGNS }, select: { legalName: true, inn: true, yookassaAccountId: true } });
  for (const x of alike) {
    const sign = INNS.includes(x.inn) ? `ИНН ${x.inn} — из демо-набора` : x.legalName.includes('(демо)') ? 'в названии — «(демо)»' : `ID получателя ЮKassa — ${x.yookassaAccountId}`;
    out.push(`Поставщик «${x.legalName}», ИНН ${x.inn}, похож на демо: ${sign}. Других признаков нет, поэтому не тронут`);
  }
  const staff = await db.user.findMany({ where: { role: 'admin', deletedAt: null, email: { notIn: DEMO_EMAILS } }, select: { email: true, staffRole: true, totpEnabledAt: true }, orderBy: { email: 'asc' } });
  for (const u of staff) out.push(`Сотрудник ${u.email}: ${u.staffRole ?? 'owner'}, код входа ${u.totpEnabledAt ? 'включён' : 'не включён'}`);
  const thin = await db.collection.findMany({ where: { status: 'published' }, select: { title: true, _count: { select: { products: true } } } });
  for (const c of thin) if (c._count.products < 3) out.push(`В опубликованной подборке «${c.title}» товаров: ${c._count.products}`);
  return out;
}

/** Файлы демо-товаров, обложек, отзывов и профилей. Картинку, которую использует настоящая статья, не отдаём на удаление */
async function demoFiles(db: Db, s: DemoScan): Promise<Files> {
  const content = [...new Set([...s.articles, ...s.collections].flatMap((c) => [...(c.coverKey ? [c.coverKey] : []), ...('body' in c ? imagesIn(String(c.body)) : [])]))];
  const keys: string[] = [];
  for (const key of content) {
    const [articles, collections] = await Promise.all([
      db.article.count({ where: { id: { notIn: s.articles.map((a) => a.id) }, OR: [{ coverKey: key }, { body: { contains: key.slice('public/'.length) } }] } }),
      db.collection.count({ where: { id: { notIn: s.collections.map((c) => c.id) }, coverKey: key } }),
    ]);
    if (!articles && !collections) keys.push(key);
  }
  return {
    dirs: [...s.productIds.map((id) => `public/products/${id}`), ...s.supplierIds.map((id) => `private/imports/${id}`), ...s.userIds.map((id) => `private/profiles/${id}`)],
    keys: [...keys, ...s.reviews.flatMap((r) => r.photos)],
  };
}

/**
 * Файлы удалённых демо-данных. Список — в журнале, а не в памяти: если стереть не удалось (диск, остановка на полпути),
 * записей в базе уже нет, и следующий запуск закончит работу по нему.
 */
export async function finishFiles(db: Db, storage: StorageService): Promise<void> {
  for (const row of await db.auditLog.findMany({ where: { action: 'demo.clean' }, select: { data: true } })) {
    const { files } = row.data as unknown as { files: Files };
    for (const d of files.dirs) await storage.removeDir(d);
    // Исходник раньше копий: пока он на месте, сайт по запросу сделал бы копию заново
    for (const k of files.keys) for (const f of withCopies(k)) await storage.remove(f);
  }
}

/** Стёрты ли файлы прошлых запусков */
export async function filesLeft(db: Db, storage: StorageService): Promise<boolean> {
  for (const row of await db.auditLog.findMany({ where: { action: 'demo.clean' }, select: { data: true } })) {
    const { files } = row.data as unknown as { files: Files };
    for (const d of files.dirs) if (await storage.hasDir(d)) return true;
    for (const f of files.keys.flatMap(withCopies)) if (await storage.exists(f)) return true;
  }
  return false;
}

/**
 * Удаляет демо-данные целиком или не удаляет ничего. Порядок задают связи: заказ держит покупателя и поставщика,
 * товар — поставщика и бренд. Файлы — после фиксации: удалённый файл откатом не вернуть.
 */
export async function cleanDemo(prisma: PrismaClient, stock: StockService, opts: { withTestOrders: boolean; stand: boolean }) {
  return retryDeadlock(() =>
    prisma.$transaction(
      async (tx) => {
        // Замки в том же порядке, что при оформлении заказа. Заказ, который оформляют прямо сейчас, либо успеет и попадёт в список, либо не найдёт товара
        const ids = (await tx.supplier.findMany({ where: DEMO_SUPPLIER, select: { id: true } })).map((x) => x.id);
        await tx.$queryRaw`SELECT id FROM suppliers WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT v.id FROM product_variants v JOIN products p ON p.id = v."productId" WHERE p."supplierId" = ANY(${ids}::uuid[]) ORDER BY v.id FOR UPDATE OF v`;
        const s = await scanDemo(tx);
        const blockers = await demoBlockers(tx, s, opts);
        if (blockers.length) return { blockers, notes: [] as string[] };
        const files = await demoFiles(tx, s);
        const notes: string[] = [];
        const orderIds = s.orders.map((o) => o.id);

        // Вещи настоящих поставщиков из тестовых заказов: снять резерв, а уже отгруженное вернуть в остаток может только сам поставщик
        const own = await tx.shipment.findMany({ where: { orderId: { in: orderIds }, supplierId: { notIn: s.supplierIds } }, include: { items: true, supplier: { select: { legalName: true } } } });
        await stock.release(tx, own.filter((x) => !x.handedOverAt && ['awaiting_payment', 'new', 'confirmed', 'packed', 'handed_over'].includes(x.status)).flatMap((x) => x.items));
        for (const x of own) if (x.handedOverAt) for (const i of x.items) notes.push(`Тестовый заказ уменьшил остаток: «${x.supplier.legalName}», артикул ${i.sku}, ${i.qty} шт. — пусть поставщик обновит остаток`);

        // Капсулы настоящих покупателей с демо-вещами соберутся заново при следующем открытии
        await tx.capsule.updateMany({ where: { userId: { notIn: s.userIds }, items: { some: { productId: { in: s.productIds } } } }, data: { engine: 0 } });
        await tx.premiumLead.deleteMany({ where: { userId: { in: s.userIds } } });

        const registries = (await tx.payoutRegistry.findMany({ where: { payouts: { some: { shipment: { orderId: { in: orderIds } } } } }, select: { id: true, number: true, paidAt: true } }));
        await tx.order.deleteMany({ where: { id: { in: orderIds } } });
        for (const r of registries) {
          const left = await tx.payout.aggregate({ where: { registryId: r.id }, _count: true, _sum: { transferred: true } });
          if (!left._count) await tx.payoutRegistry.delete({ where: { id: r.id } });
          else if (r.paidAt) notes.push(`В оплаченном реестре выплат № ${r.number} были тестовые строки: итог реестра оставлен прежним`);
          else await tx.payoutRegistry.update({ where: { id: r.id }, data: { total: left._sum.transferred ?? 0 } });
        }

        await tx.promotion.deleteMany({ where: { id: { in: s.promotions.map((p) => p.id) } } });
        await tx.article.deleteMany({ where: { id: { in: s.articles.map((a) => a.id) } } });
        await tx.product.deleteMany({ where: { id: { in: s.productIds } } });
        // Настоящий товар в демо-акции иначе остался бы с её ценой
        await repriceSales(tx);

        // Настоящие люди, которых пригласили в демо-кабинет: без другого поставщика они снова обычные покупатели
        await tx.user.updateMany({
          where: { role: 'supplier_staff', id: { notIn: s.userIds }, supplierMembers: { some: { supplierId: { in: s.supplierIds } }, every: { supplierId: { in: s.supplierIds } } } },
          data: { role: 'buyer' },
        });
        await tx.notification.deleteMany({ where: { supplierId: { in: s.supplierIds } } });
        await tx.supplier.deleteMany({ where: { id: { in: s.supplierIds } } });

        await tx.restockSubscription.deleteMany({ where: { email: { in: DEMO_EMAILS } } });
        // Журнал остаётся: без почты действия демо-администратора выглядели бы действиями системы
        await tx.$executeRaw`UPDATE audit_log a SET data = COALESCE(a.data, '{}'::jsonb) || jsonb_build_object('actorEmail', u.email) FROM users u WHERE a."actorId" = u.id AND u.id = ANY(${s.userIds}::uuid[])`;
        await tx.user.deleteMany({ where: { id: { in: s.userIds } } });
        await tx.brand.deleteMany({ where: { id: { in: s.brands.map((b) => b.id) } } });
        await cleanSettings(tx, s.productIds);

        const left = demoRows(await scanDemo(tx)).filter(([, n]) => n);
        if (left.length) throw new Error(`Удалилось не всё: ${left.map(([name, n]) => `${name} — ${n}`).join(', ')}. Изменения отменены`);
        await tx.auditLog.create({ data: { action: 'demo.clean', entity: 'platform', data: { removed: Object.fromEntries(demoRows(s)), files } } });
        return { blockers, notes };
      },
      { timeout: 120_000, maxWait: 10_000 },
    ),
  );
}

/** Закреплённые на главной демо-товары и выключенный демо-скриптом обязательный код входа */
async function cleanSettings(tx: Prisma.TransactionClient, productIds: string[]) {
  const rows = await tx.platformSetting.findMany({ where: { key: { in: ['storefront', 'security'] } } });
  for (const r of rows) {
    const v = r.value as { require2faRoles?: string[]; hitsProductIds?: string[]; capsuleOfWeek?: { productIds?: string[] } };
    if (r.key === 'security') {
      if (v.require2faRoles?.length === 0) await tx.platformSetting.delete({ where: { key: r.key } });
      continue;
    }
    const keep = (ids: string[] = []) => ids.filter((id) => !productIds.includes(id));
    await tx.platformSetting.update({
      where: { key: r.key },
      data: { value: { ...v, hitsProductIds: keep(v.hitsProductIds), ...(v.capsuleOfWeek ? { capsuleOfWeek: { ...v.capsuleOfWeek, productIds: keep(v.capsuleOfWeek.productIds) } } : {}) } },
    });
  }
}
