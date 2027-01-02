import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Настоящий prisma/demo.ts и настоящая команда очистки — на отдельной пустой базе: справочники и демо-каталог мешали бы
 * остальным тестам. Сравниваем число строк во всех таблицах до и после, поэтому новое в demo.ts, о котором очистка не знает,
 * роняет тест.
 */
const main = new URL(process.env.DATABASE_URL!);
const url = new URL(main);
url.pathname = main.pathname.replace(/_test$/, '_demo_test');
const name = url.pathname.slice(1);
const STORAGE = resolve(__dirname, '../.storage-test/demo-clean');
const ENV = { ...process.env, DATABASE_URL: url.href, STORAGE_LOCAL_DIR: STORAGE, NODE_ENV: 'test', ALLOW_TEST_PROVIDERS: '', DEMO_PASSWORD: '' };

const run = (file: string, args: string[] = [], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) => {
    execFile('npx', [...(file === 'prisma' ? ['prisma'] : ['tsx', file]), ...args], { cwd: resolve(__dirname, '..'), env: { ...ENV, ...env }, maxBuffer: 1e7 }, (e, stdout, stderr) =>
      done({ code: e ? Number(e.code) || 1 : 0, out: stdout + stderr }),
    );
  });
const clean = (...args: string[]) => run('scripts/demo-clean.ts', args);

const admin = new PrismaClient({ datasourceUrl: main.href });
const prisma = new PrismaClient({ datasourceUrl: url.href });

const counts = async () => {
  const tables = await prisma.$queryRaw<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'audit_log') ORDER BY 1`;
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`))[0]!.n);
  return out;
};
const files = async () => (existsSync(STORAGE) ? (await readdir(STORAGE, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => f.name) : []);
const put = async (key: string) => {
  await mkdir(dirname(join(STORAGE, key)), { recursive: true });
  await writeFile(join(STORAGE, key), 'x');
};

let real: Awaited<ReturnType<typeof seedReal>>;
/** Настоящие владелец, поставщик с товаром демо-бренда и покупатель */
async function seedReal() {
  const owner = await prisma.user.create({ data: { email: 'owner@shop.test', role: 'admin', passwordHash: 'x', emailVerifiedAt: new Date() } });
  const buyer = await prisma.user.create({ data: { email: 'buyer@shop.test', role: 'buyer', passwordHash: 'x' } });
  const supplier = await prisma.supplier.create({ data: { legalName: 'ООО «Настоящий»', inn: '7707083893', status: 'active', payoutStatus: 'active', contactPhone: '+79990000001' } });
  const brand = await prisma.brand.create({ data: { name: 'МедТекс', slug: 'medteks' } });
  const category = await prisma.category.findFirstOrThrow({ where: { slug: 'halaty' } });
  const color = await prisma.color.findFirstOrThrow();
  const product = await prisma.product.create({
    data: {
      supplierId: supplier.id, brandId: brand.id, categoryId: category.id, title: 'Настоящий халат', slug: 'nastoyashchiy', gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(),
      variants: { create: { sku: 'R-1', size: 'M', colorId: color.id, price: 100_000, stock: 9, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 40 } },
    },
    include: { variants: true },
  });
  await put(`public/products/${product.id}/real.webp`);
  return { owner, buyer, supplier, product, variant: product.variants[0]! };
}

let seq = 900_000;
/** Заказ на товары разных поставщиков: по отправлению на вещь */
async function order(userId: string, paymentId: string | null, variantIds: string[], status: 'new' | 'delivered' = 'new') {
  const vs = await prisma.productVariant.findMany({ where: { id: { in: variantIds } }, include: { product: { include: { brand: true } }, color: true } });
  for (const v of vs) await prisma.productVariant.update({ where: { id: v.id }, data: { reserved: { increment: 2 } } });
  const total = vs.reduce((n, v) => n + v.price * 2, 0);
  return prisma.order.create({
    data: {
      number: String(++seq), userId, status: 'paid', paymentStatus: 'succeeded', paymentId, goodsTotal: total, deliveryTotal: 0, total, recipientName: 'Тест', recipientPhone: '+79990000002', recipientEmail: 'buyer@shop.test', expiresAt: new Date(), paidAt: new Date(),
      shipments: {
        create: vs.map((v, i) => ({
          no: i + 1, supplierId: v.product.supplierId, status, deliveryType: 'pvz' as const, tariffCode: 136, cityCode: 44, address: 'Москва', deliveryPrice: 0, periodMin: 1, periodMax: 2, goodsTotal: v.price * 2, commissionBp: 1000, commission: 0,
          items: { create: { variantId: v.id, productSlug: v.product.slug, title: v.product.title, brand: v.product.brand.name, sku: v.sku, size: v.size, color: v.color.name, price: v.price, qty: 2 } },
        })),
      },
    },
  });
}
const demoVariant = () => prisma.productVariant.findFirstOrThrow({ where: { sku: { startsWith: 'DM-' }, stock: { gt: 4 } } });

beforeAll(async () => {
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  await rm(STORAGE, { recursive: true, force: true });
  for (const r of [await run('prisma', ['migrate', 'deploy']), await run('prisma/seed.ts')]) expect(r.code, r.out).toBe(0);
  real = await seedReal();
}, 120_000);

afterAll(async () => {
  await prisma.$disconnect();
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.$disconnect();
  await rm(STORAGE, { recursive: true, force: true });
});

describe('Очистка демо-данных (Е7)', () => {
  it('после очистки нет ни демо-поставщиков, ни отзывов, ни демо-администратора, а настоящее на месте', async () => {
    expect((await clean()).code).toBe(0);
    const before = await counts();
    const filesBefore = await files();
    const demo = await run('prisma/demo.ts');
    expect(demo.code, demo.out).toBe(0);
    expect((await counts()).products).toBe(before.products! + 30);

    // Проверка ничего не удаляет и честно отвечает «есть»
    const withDemo = await counts();
    const check = await clean();
    expect(check.code, check.out).toBe(1);
    expect(check.out).toContain('Ничего не удалено');
    expect(await counts()).toEqual(withDemo);

    // Единственный владелец с кодом входа — демо-администратор: удалять нельзя
    await prisma.user.updateMany({ where: { email: 'demo.admin@example.ru' }, data: { totpEnabledAt: new Date() } });
    const refused = await clean('--yes');
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('Нет настоящего владельца');
    expect(await counts()).toEqual(withDemo);
    await prisma.user.update({ where: { id: real.owner.id }, data: { totpEnabledAt: new Date() } });

    // Связи демо с настоящим: акция, подборка, закреплённые на главной, капсула, корзина, бренд, отзывы
    const demoProduct = (await demoVariant()).productId;
    const promo = await prisma.promotion.findUniqueOrThrow({ where: { slug: 'nedelya-hirurga-demo' } });
    await prisma.promotionProduct.create({ data: { promotionId: promo.id, productId: real.product.id, supplierId: real.supplier.id, discountPct: 20, status: 'approved' } });
    await prisma.productVariant.update({ where: { id: real.variant.id }, data: { salePrice: 80_000, salePromotionId: promo.id } });
    const collection = await prisma.collection.create({ data: { supplierId: real.supplier.id, slug: 'nasha', title: 'Наша подборка', status: 'published', products: { create: [real.product.id, demoProduct].map((productId, position) => ({ productId, position })) } } });
    const body = { hero: { title: 'Свой заголовок' }, hitsProductIds: [demoProduct, real.product.id], capsuleOfWeek: { title: 'Своя', text: '', productIds: [demoProduct] } };
    await prisma.platformSetting.create({ data: { key: 'storefront', value: body } });
    await prisma.capsule.create({ data: { userId: real.buyer.id, variantNo: 1, total: 1, engine: 9, items: { create: { slot: 'gown', productId: demoProduct } } } });
    await prisma.favorite.create({ data: { userId: real.buyer.id, productId: demoProduct } });
    const demoBuyer = await prisma.user.findUniqueOrThrow({ where: { email: 'demo.buyer1@example.ru' } });
    const review = { authorName: 'Имя', rating: 5, fit: 'true_to_size' as const, text: 'Хорошая вещь', status: 'approved' as const };
    await put('public/reviews/r.webp');
    await put('public/reviews/r_w320.v1.webp');
    await prisma.review.create({ data: { ...review, productId: demoProduct, userId: real.buyer.id, photos: ['public/reviews/r.webp'] } });
    await prisma.review.create({ data: { ...review, productId: real.product.id, userId: demoBuyer.id } });
    const own = await prisma.review.create({ data: { ...review, productId: real.product.id, userId: real.buyer.id } });
    const invited = await prisma.user.create({ data: { email: 'manager@shop.test', role: 'supplier_staff', passwordHash: 'x', supplierMembers: { create: { role: 'catalog', supplier: { connect: { inn: '7710000008' } } } } } });
    const demoAdmin = await prisma.user.findUniqueOrThrow({ where: { email: 'demo.admin@example.ru' } });
    const act = await prisma.auditLog.create({ data: { actorId: demoAdmin.id, action: 'settings.update', entity: 'platform' } });

    // В демо-кабинете пробовали сменить реквизиты выплат
    await prisma.supplier.update({ where: { inn: '7710000008' }, data: { payoutRequests: { create: { legalName: 'ООО Тест', inn: '7707083893', account: '40702810900000012345', bik: '044525225' } } } });

    // Заказ демо-покупателя у настоящего поставщика: заказ уходит, резерв возвращается в продажу
    await order(demoBuyer.id, 'test-1', [real.variant.id]);

    const done = await clean('--yes');
    expect(done.code, done.out).toBe(0);
    expect(done.out).toContain('Демо-данных не осталось');
    expect(done.out).toContain('«Наша подборка» товаров: 1');
    expect(await prisma.supplier.count({ where: { legalName: { contains: 'демо' } } })).toBe(0);
    expect(await prisma.user.count({ where: { email: { startsWith: 'demo.' } } })).toBe(0);
    expect((await prisma.review.findMany()).map((r) => r.id)).toEqual([own.id]);

    const v = await prisma.productVariant.findUniqueOrThrow({ where: { id: real.variant.id } });
    expect([v.reserved, v.stock, v.salePrice, v.salePromotionId]).toEqual([0, 9, null, null]);
    expect(await prisma.brand.findMany({ select: { name: true } })).toEqual([{ name: 'МедТекс' }]);
    expect((await prisma.platformSetting.findUniqueOrThrow({ where: { key: 'storefront' } })).value).toEqual({ ...body, hitsProductIds: [real.product.id], capsuleOfWeek: { ...body.capsuleOfWeek, productIds: [] } });
    // Демо-скрипт выключал обязательный код входа: после очистки снова действует правило по умолчанию
    expect(await prisma.platformSetting.findUnique({ where: { key: 'security' } })).toBeNull();
    expect((await prisma.capsule.findFirstOrThrow({ where: { userId: real.buyer.id } })).engine).toBe(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invited.id } })).role).toBe('buyer');
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: act.id } })).data).toEqual({ actorEmail: 'demo.admin@example.ru' });

    // Всё, что создал demo.ts, ушло: остались строки «до» и то, что тест добавил настоящему магазину
    await prisma.collection.delete({ where: { id: collection.id } });
    await prisma.platformSetting.deleteMany();
    await prisma.capsule.deleteMany();
    await prisma.review.deleteMany();
    await prisma.user.delete({ where: { id: invited.id } });
    expect(await counts()).toEqual(before);
    expect((await files()).sort()).toEqual(filesBefore.sort());

    // Повтор: удалять нечего, второй записи в журнале нет
    expect((await clean('--yes')).code).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'demo.clean' } })).toBe(1);
  }, 120_000);

  it('настоящие деньги и чужие тестовые заказы: без решения человека не удаляется ничего', async () => {
    const demo = await run('prisma/demo.ts');
    expect(demo.code, demo.out).toBe(0);
    // На стенде пробовали форму «Реквизиты»: ИНН другой, но название и счёт остались демо
    await prisma.supplier.updateMany({ where: { yookassaAccountId: 'demo-formaplus' }, data: { inn: '7736050003' } });
    const v = await demoVariant();
    const paid = await order(real.buyer.id, '2f0a-real', [v.id]);
    const test = await order(real.buyer.id, 'test-2', [v.id, real.variant.id]);
    const sent = await order(real.buyer.id, 'test-3', [v.id, real.variant.id], 'delivered');
    await prisma.shipment.updateMany({ where: { orderId: sent.id }, data: { handedOverAt: new Date() } });
    await prisma.productVariant.update({ where: { id: real.variant.id }, data: { reserved: 2, stock: 7 } });
    const before = await counts();

    const money = await clean('--yes', '--with-test-orders');
    expect(money.code).toBe(1);
    expect(money.out).toContain(`Заказы с настоящей оплатой: № ${paid.number}`);
    expect(await counts()).toEqual(before);
    await prisma.order.delete({ where: { id: paid.id } });

    const asks = await clean('--yes');
    expect(asks.code).toBe(1);
    expect(asks.out).toContain(`№ ${test.number}, ${sent.number}`);
    expect(await prisma.supplier.count()).toBe(3);

    const stand = await run('scripts/demo-clean.ts', ['--yes', '--with-test-orders'], { ALLOW_TEST_PROVIDERS: '1' });
    expect(stand.code).toBe(1);
    expect(stand.out).toContain('Это демо-стенд');
    expect(await prisma.supplier.count()).toBe(3);

    const done = await clean('--yes', '--with-test-orders');
    expect(done.code, done.out).toBe(0);
    expect(await prisma.supplier.findMany({ select: { legalName: true } })).toEqual([{ legalName: 'ООО «Настоящий»' }]);
    // Один признак — не повод удалять, но человек о нём узнаёт, и после очистки тоже
    await prisma.supplier.updateMany({ data: { yookassaAccountId: 'demo-medteks' } });
    const look = await clean();
    expect(look.code).toBe(0);
    expect(look.out).toContain('Поставщик «ООО «Настоящий»», ИНН 7707083893, похож на демо: ID получателя ЮKassa — demo-medteks');
    await prisma.supplier.updateMany({ data: { yookassaAccountId: null } });
    // Неотгруженное вернулось в продажу, а отгруженное уже списано — об этом сказано человеку
    expect(await prisma.productVariant.findUniqueOrThrow({ where: { id: real.variant.id } })).toMatchObject({ reserved: 0, stock: 7 });
    expect(done.out).toContain('артикул R-1, 2 шт.');
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.user.count({ where: { id: real.buyer.id } })).toBe(1);
  }, 120_000);

  it('файлы не стёрлись с первого раза: следующий запуск доделывает по журналу', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    await put(`public/products/${id}/a.webp`);
    await put('public/content/c_w640.v1.webp');
    await prisma.auditLog.create({ data: { action: 'demo.clean', entity: 'platform', data: { removed: {}, files: { dirs: [`public/products/${id}`], keys: ['public/content/c.webp'] } } } });
    // ops/demo-clean.sh сначала проверяет: на ответ «демо-данных нет» он бы остановился
    const check = await clean();
    expect([check.code, check.out]).toEqual([1, expect.stringContaining('стёр не все файлы')]);
    expect((await clean('--yes')).code).toBe(0);
    expect((await clean()).code).toBe(0);
    expect((await files()).sort()).toEqual(['real.webp']);
  }, 60_000);

  it('на боевом сервере демо-данные не создаются', async () => {
    const r = await run('prisma/demo.ts', [], { NODE_ENV: 'production', DEMO_PASSWORD: 'dlinnyy-parol-stenda' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Это боевой сервер');
    expect(await prisma.supplier.count()).toBe(1);
  }, 60_000);
});
