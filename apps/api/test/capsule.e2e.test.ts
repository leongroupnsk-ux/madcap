import type { INestApplication } from '@nestjs/common';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { ORIGIN, agent, bootApp, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

describe('анкета, фото и капсула', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let buyer: Agent;
  let supplierId: string;
  let spec: { id: string };
  let otherSpec: { id: string };

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  let admin: Agent;
  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    ({ supplierId } = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893'));
    await prisma.supplier.update({ where: { id: supplierId }, data: { payoutStatus: 'active' } });
    for (const [slug, name, slot] of [['topy', 'Топы', 'top'], ['bryuki', 'Брюки', 'pants'], ['obuv', 'Обувь', 'shoes'], ['golovnye-ubory', 'Головные уборы', 'headwear'], ['aksessuary', 'Аксессуары', 'accessory'], ['kostyumy', 'Костюмы', 'suit'], ['halaty', 'Халаты', 'gown'], ['platya-sarafany', 'Платья / Сарафаны', 'dress'], ['yubki', 'Юбки', 'pants'], ['zhilety', 'Жилеты', null]] as const) {
      await prisma.category.upsert({ where: { slug }, update: { slot }, create: { slug, name, slot } });
    }
    await prisma.color.upsert({ where: { name: 'Лаванда' }, update: {}, create: { name: 'Лаванда', hex: '#A99BD4', colorFamily: 'purple' } });
    await prisma.color.upsert({ where: { name: 'Терракота' }, update: {}, create: { name: 'Терракота', hex: '#C8553D', colorFamily: 'warm' } });
    // Справочники resetDb не чистит: состав капсулы, который меняет один из тестов, достался бы остальным
    const first = await prisma.specialty.findFirstOrThrow({ orderBy: { name: 'asc' } });
    spec = await prisma.specialty.update({ where: { id: first.id }, data: { rules: {} } });
    otherSpec = await prisma.specialty.create({ data: { name: 'Педиатр', slug: `ped-${Date.now()}`, groupId: (await prisma.specialtyGroup.findFirstOrThrow()).id } });
    buyer = await makeUser(app, 'buyer@example.ru');
  });
  afterAll(async () => {
    await app.close();
  });

  let n = 0;
  async function product(title: string, category: string, color: string, price: number, opts: { sizes?: string[]; height?: string | null; gender?: 'female' | 'male' | 'unisex'; specs?: string[]; stock?: number; treatment?: string } = {}) {
    const brand = await prisma.brand.upsert({ where: { name: 'МедТекс' }, update: {}, create: { name: 'МедТекс', slug: 'medteks' } });
    const cat = await prisma.category.findUniqueOrThrow({ where: { slug: category } });
    const c = await prisma.color.findUniqueOrThrow({ where: { name: color } });
    n += 1;
    return prisma.product.create({
      data: {
        supplierId, brandId: brand.id, categoryId: cat.id, title, slug: `p-${n}-${Date.now()}`, gender: opts.gender ?? 'unisex', moderationStatus: 'published', publishedAt: new Date(),
        treatment: opts.treatment ?? 'Антибактериальная', washing: 'до 60°',
        specialties: { create: (opts.specs ?? []).map((specialtyId) => ({ specialtyId })) },
        variants: { create: (opts.sizes ?? ['M']).map((size, i) => ({ sku: `S${n}-${i}`, size, heightRange: opts.height === undefined ? '170–176' : opts.height, colorId: c.id, price: price * 100, stock: opts.stock ?? 5 })) },
      },
    });
  }

  const fillQuiz = (a: Agent, extra: Record<string, unknown> = {}) =>
    a.put('/api/me/profile').set('Origin', ORIGIN).send({ gender: 'female', name: 'Елена', age: 31, heightCm: 172, weightKg: 60, sizeTop: 'M', sizeBottom: 'L', sizeShoes: '39', skinTone: 'cold', hair: 'light', eyes: 'light', specialtyIds: [spec.id], budgetRange: '10_15', ...extra });

  it('анкета сохраняется по шагам; цветотип, тип фигуры, заполненность; «создать профиль» проверяет обязательное', async () => {
    let res = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ gender: 'female', name: 'Елена', age: 31 });
    expect(res.body).toMatchObject({ gender: 'female', quizCompleted: false });
    const early = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ complete: true });
    expect(early.status).toBe(400);
    expect(early.body.message).toMatch(/рост и размер.*специальность.*бюджет/);
    res = await fillQuiz(buyer);
    expect(res.body).toMatchObject({ colorType: 'summer', colorTypeLabel: 'Лето', bodyType: 'Треугольник', heightRange: '170–176', budgetLabel: '10 000–15 000 ₽' });
    expect(res.body.completenessPct).toBe(92);
    expect((await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ age: 12 })).status).toBe(400);
    expect((await agent(app).get('/api/me/profile')).status).toBe(401);
    // Одну из специальностей убрали из справочника, пока ответ ждал в браузере: остальные сохраняются
    const gone = '7b1f6d0e-0000-4000-8000-000000000000';
    res = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ specialtyIds: [gone, otherSpec.id] });
    expect([res.status, res.body.specialtyIds]).toEqual([200, [otherSpec.id]]);
    res = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ specialtyIds: [gone] });
    expect([res.status, res.body.errors]).toEqual([400, { specialtyIds: 'Неизвестная специальность' }]);
  });

  it('фото: только с согласием, приватны, без EXIF; отзыв согласия удаляет все фото', async () => {
    const img = await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#88aa99' } }).withExif({ IFD0: { Make: 'SecretPhone', Copyright: 'GPS 55.75,37.61' } }).jpeg().toBuffer();
    expect((await sharp(img).metadata()).exif).toBeTruthy();
    const noConsent = await buyer.post('/api/me/photos').set('Origin', ORIGIN).attach('file', img, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(noConsent.status).toBe(403);
    await buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted: true });
    const up = await buyer.post('/api/me/photos').set('Origin', ORIGIN).field('angle', 'front').attach('file', img, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const photo = up.body.photos[0];
    const file = await buyer.get(photo.url).buffer(true).parse((r, cb) => { const ch: Buffer[] = []; r.on('data', (c: Buffer) => ch.push(c)); r.on('end', () => cb(null, Buffer.concat(ch))); });
    expect(file.status).toBe(200);
    expect((await sharp(file.body).metadata()).exif).toBeUndefined();

    const stranger = await makeUser(app, 'other@example.ru');
    expect((await stranger.get(photo.url)).status).toBe(404);
    expect((await agent(app).get(photo.url)).status).toBe(401);
    const key = (await prisma.profilePhoto.findFirstOrThrow()).storageKey;
    expect(key.startsWith('private/')).toBe(true);
    expect((await agent(app).get(`/api/files/${key.replace(/^private\//, '')}`)).status).toBe(404);

    await buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted: false });
    expect(await prisma.profilePhoto.count()).toBe(0);
    expect((await buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'pdn', granted: false })).status).toBe(400);
  });

  it('капсула: размер и ростовка профиля, пол, бюджет, 3 варианта по цвету, объяснения', async () => {
    // Подходящие (M, L, 39; 170–176)
    await product('Топ белый', 'topy', 'Белый', 2500, { specs: [spec.id] });
    await product('Топ лаванда', 'topy', 'Лаванда', 2900, { specs: [spec.id] });
    await product('Топ бирюза', 'topy', 'Бирюзовый', 2700);
    await product('Брюки белые', 'bryuki', 'Белый', 2300, { sizes: ['L'] });
    await product('Брюки лаванда', 'bryuki', 'Лаванда', 2600, { sizes: ['L'] });
    await product('Брюки бирюза', 'bryuki', 'Бирюзовый', 2400, { sizes: ['L'] });
    await product('Халат классика', 'halaty', 'Белый', 3500);
    await product('Халат дорогой', 'halaty', 'Белый', 9000, { specs: [spec.id] });
    await product('Сабо', 'obuv', 'Белый', 3990, { sizes: ['39'], height: null });
    await product('Бейдж', 'aksessuary', 'Лаванда', 490, { sizes: ['единый'], height: null });
    // Неподходящие: не тот размер, не та ростовка, мужское, нет в наличии
    await product('Топ XL', 'topy', 'Лаванда', 1000, { sizes: ['XL'] });
    await product('Топ высокий рост', 'topy', 'Лаванда', 1000, { height: '182–188' });
    await product('Топ мужской', 'topy', 'Лаванда', 1000, { gender: 'male' });
    await product('Топ закончился', 'topy', 'Лаванда', 1000, { stock: 0 });

    await fillQuiz(buyer, { complete: true });
    const cap = (await buyer.get('/api/me/capsule')).body;
    expect(cap.variants).toEqual([1, 2, 3]);
    const titles = cap.items.map((i: { product: { title: string } | null }) => i.product?.title);
    expect(titles).toHaveLength(5);
    expect(titles).not.toContain('Топ XL');
    expect(titles).not.toContain('Топ высокий рост');
    expect(titles).not.toContain('Топ мужской');
    expect(titles).not.toContain('Топ закончился');
    expect(titles).not.toContain('Халат дорогой'); // не влезает в 15 000
    expect(cap.total).toBeLessThanOrEqual(1_500_000);
    const top = cap.items.find((i: { slot: string }) => i.slot === 'top');
    const pants = cap.items.find((i: { slot: string }) => i.slot === 'pants');
    expect(top.variant.color).toBe(pants.variant.color);
    expect(pants.variant.size).toBe('L');
    expect(cap.explanations.join(' | ')).toMatch(/в одном цвете.*Лето.*антибактериальной.*60°.*В бюджете до 15\s000/u);

    const colorsByVariant = await Promise.all([1, 2, 3].map(async (v) => (await buyer.get(`/api/me/capsule?variant=${v}`)).body.items.find((i: { slot: string }) => i.slot === 'top').variant.color));
    expect(new Set(colorsByVariant).size).toBe(3);
  });

  it('замена вещи закрепляется и переживает пересборку; бюджет «без ограничений» берёт лучшее', async () => {
    await product('Топ белый', 'topy', 'Белый', 2500);
    await product('Топ лаванда', 'topy', 'Лаванда', 2900);
    await product('Брюки лаванда', 'bryuki', 'Лаванда', 2600, { sizes: ['L'] });
    await product('Халат классика', 'halaty', 'Белый', 3500);
    await product('Халат дорогой', 'halaty', 'Белый', 9000, { specs: [spec.id] });
    await fillQuiz(buyer, { complete: true, budgetRange: 'gt25' });
    let cap = (await buyer.get('/api/me/capsule')).body;
    expect(cap.items.find((i: { slot: string }) => i.slot === 'gown').product.title).toBe('Халат дорогой');
    expect(cap.items.find((i: { slot: string }) => i.slot === 'shoes')).toMatchObject({ product: null, gap: { reason: 'none', appeared: false } });

    const alts = (await buyer.get('/api/me/capsule/1/gown/alternatives')).body;
    expect(alts.map((a: { title: string }) => a.title)).toEqual(['Халат классика']);
    cap = (await buyer.put('/api/me/capsule/1/gown').set('Origin', ORIGIN).send({ variantId: alts[0].variantId })).body;
    expect(cap.items.find((i: { slot: string }) => i.slot === 'gown')).toMatchObject({ pinned: true, product: { title: 'Халат классика' } });

    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ hair: 'dark' });
    cap = (await buyer.get('/api/me/capsule')).body;
    expect(cap.items.find((i: { slot: string }) => i.slot === 'gown').product.title).toBe('Халат классика');

    const stranger = (await prisma.productVariant.findFirstOrThrow({ where: { product: { title: 'Топ белый' } } })).id;
    expect((await buyer.put('/api/me/capsule/1/gown').set('Origin', ORIGIN).send({ variantId: stranger })).status).toBe(400);
  });

  it('витрина: «Подходит вам» и рекомендованный размер только для покупателя с анкетой', async () => {
    const fit = await product('Топ мой', 'topy', 'Белый', 2500, { sizes: ['M', 'L'], specs: [spec.id] });
    await product('Топ чужой размер', 'topy', 'Белый', 2500, { sizes: ['XS'] });
    await product('Топ чужая специальность', 'topy', 'Белый', 2500, { specs: [otherSpec.id] });
    const guest = (await agent(app).get('/api/catalog/products')).body.items;
    expect(guest.every((i: { fits: boolean }) => !i.fits)).toBe(true);
    await fillQuiz(buyer, { complete: true });
    const mine = (await buyer.get('/api/catalog/products')).body.items;
    expect(mine.filter((i: { fits: boolean }) => i.fits).map((i: { title: string }) => i.title)).toEqual(['Топ мой']);
    const page = (await buyer.get(`/api/catalog/products/${fit.slug}`)).body;
    expect(page).toMatchObject({ fits: true, recommended: { size: 'M', heightRange: '170–176', heightCm: 172 } });
    expect((await buyer.get('/api/auth/me')).body.user.hasCapsule).toBe(true);
  });

  it('админка «Подбор»: веса меняют выбор, пробный прогон без записи в базу', async () => {
    await product('Топ для специальности', 'topy', 'Терракота', 2500, { specs: [spec.id], treatment: '' });
    await product('Топ по палитре', 'topy', 'Лаванда', 2500, { specs: [otherSpec.id] });
    await product('Брюки', 'bryuki', 'Белый', 2300, { sizes: ['L'] });
    const quiz = { gender: 'female', heightCm: 172, sizeTop: 'M', sizeBottom: 'L', colorType: 'summer', budgetRange: 'gt25', specialtyIds: [spec.id] };
    const topOf = (r: { body: { variants: { items: { slot: string; title: string | null }[] }[] } }) => r.body.variants[0].items.find((i) => i.slot === 'top')!.title;

    const def = await admin.post('/api/admin/capsule/try').set('Origin', ORIGIN).send(quiz).expect(200);
    expect(topOf(def)).toBe('Топ для специальности');
    expect(def.body.ms).toBeLessThan(2000);
    // Вес палитры выше специальности — побеждает цвет
    const w = (await admin.get('/api/admin/capsule/weights')).body;
    expect(w.specialtyMatch).toBe(3);
    const heavy = { ...w, palette: 8, specialtyOther: 0 };
    expect(topOf(await admin.post('/api/admin/capsule/try').set('Origin', ORIGIN).send({ ...quiz, weights: heavy }).expect(200))).toBe('Топ по палитре');
    expect(await prisma.capsule.count()).toBe(0);

    // Сохранённые веса применяются к сборке покупателя
    expect((await admin.put('/api/admin/capsule/weights').set('Origin', ORIGIN).send({ ...w, palette: 20 })).status).toBe(400);
    await admin.put('/api/admin/capsule/weights').set('Origin', ORIGIN).send(heavy).expect(200);
    await fillQuiz(buyer, { complete: true });
    const cap = (await buyer.get('/api/me/capsule')).body;
    expect(cap.items.find((i: { slot: string }) => i.slot === 'top').product.title).toBe('Топ по палитре');
    expect((await buyer.get('/api/admin/capsule/weights')).status).toBe(403);
  });

  // ─── пакет Д ─────────────────────────────────────────────────────────

  type Item = { slot: string; pinned: boolean; unavailable: boolean; notes: string[]; gap: { reason: string; appeared: boolean } | null; product: { title: string } | null; variant: { id: string; color: string; size: string; heightRange: string | null; price: number } | null };
  type Cap = { variantNo: number; variants: number[]; items: Item[]; count: number; total: number; explanations: string[]; notice: string | null; askDressCode: boolean; variantInfo: { no: number; color: string; kind: string | null }[] };
  const cap = async (no = 1) => (await buyer.get(`/api/me/capsule?variant=${no}`).expect(200)).body as Cap;
  const at = (c: Cap, slot: string) => c.items.find((i) => i.slot === slot);
  const names = (c: Cap) => c.items.filter((i) => i.product).map((i) => i.product!.title);
  const post = (url: string, body: object = {}) => buyer.post(`/api/me/capsule${url}`).set('Origin', ORIGIN).send(body);
  const variantOf = async (title: string) => (await prisma.productVariant.findFirstOrThrow({ where: { product: { title } } })).id;
  const color = async (name: string) => (await prisma.color.findUniqueOrThrow({ where: { name } })).id;

  it('дресс-код «белый»: верх и низ только белые; без подходящего цвета место пусто и названа причина', async () => {
    await product('Топ белый', 'topy', 'Белый', 2500);
    await product('Топ лаванда', 'topy', 'Лаванда', 1000, { specs: [spec.id] });
    await product('Костюм белый', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await product('Костюм лаванда', 'kostyumy', 'Лаванда', 2000, { sizes: ['L'], specs: [spec.id] });
    await product('Брюки лаванда', 'bryuki', 'Лаванда', 1000, { sizes: ['L'] });
    await product('Халат терракота', 'halaty', 'Терракота', 3000);
    const white = await color('Белый');
    await fillQuiz(buyer, { complete: true, dressCode: 'clinic', dressColorIds: [white] });
    const all = await Promise.all([1, 2, 3].map(cap));
    for (const c of all) for (const i of c.items.filter((x) => ['top', 'pants', 'suit', 'dress'].includes(x.slot) && x.variant)) expect(i.variant!.color).toBe('Белый');
    expect(names(all[0])).toEqual(['Костюм белый', 'Халат терракота']);
    expect(all[0].explanations.join()).toMatch(/в цвете, который задаёт клиника/);
    expect(all[0].askDressCode).toBe(false);
    // Чужой цвет не поставить и руками — с объяснением
    const no = await buyer.post('/api/me/capsule/1/items').set('Origin', ORIGIN).send({ variantId: await variantOf('Костюм лаванда') });
    expect(no.status).toBe(400);
    expect(no.body.message).toMatch(/задаёт клиника: белый/);

    await prisma.product.updateMany({ where: { title: 'Костюм белый' }, data: { moderationStatus: 'hidden' } });
    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ hair: 'dark' });
    const c = await cap();
    expect(names(c)).toEqual(['Топ белый', 'Халат терракота']);
    expect(at(c, 'pants')).toMatchObject({ product: null, gap: { reason: 'color' } });
    // Цвет, который задала клиника, нельзя удалить из справочника: место опустело бы навсегда
    await prisma.color.upsert({ where: { name: 'Клинический' }, update: {}, create: { name: 'Клинический', hex: '#123456', colorFamily: 'blue' } });
    await fillQuiz(buyer, { dressCode: 'clinic', dressColorIds: [await color('Клинический')] });
    expect((await admin.delete(`/api/admin/dictionaries/colors/${await color('Клинический')}`).set('Origin', ORIGIN)).status).toBe(409);
  });

  it('«цвет задаёт клиника» без цвета — то же, что не спрашивали; «свободно» стирает цвета', async () => {
    const white = await color('Белый');
    let r = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ dressCode: 'clinic', dressColorIds: [] });
    expect(r.body).toMatchObject({ dressCode: null, dressColorIds: [] });
    r = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ dressCode: 'clinic', dressColorIds: [white, '00000000-0000-4000-8000-000000000000'] });
    expect(r.body).toMatchObject({ dressCode: 'clinic', dressColorIds: [white], dressColors: [{ name: 'Белый' }] });
    r = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ dressCode: 'free' });
    expect(r.body).toMatchObject({ dressCode: 'free', dressColorIds: [] });
    expect((await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ dressCode: 'белый' })).status).toBe(400);
  });

  it('каталог только из костюмов и халатов даёт капсулу; мужчине платья и юбки не предлагаем; жилет — не верх', async () => {
    await product('Костюм', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await product('Халат', 'halaty', 'Белый', 3000);
    await fillQuiz(buyer, { complete: true });
    let c = await cap();
    expect(names(c)).toEqual(['Костюм', 'Халат']);
    expect(c.items.some((i) => i.slot === 'top' || i.slot === 'pants')).toBe(false);
    // Верх M, низ L: костюм один, поэтому по большему — и об этом сказано
    expect(at(c, 'suit')!.notes).toEqual(['Размер взят по большему: верх M, низ L']);

    await prisma.product.deleteMany({ where: { title: 'Костюм' } });
    await product('Платье', 'platya-sarafany', 'Белый', 1000, { sizes: ['L'], specs: [spec.id] });
    await product('Юбка', 'yubki', 'Белый', 1000, { sizes: ['L'], specs: [spec.id] });
    await product('Жилет', 'zhilety', 'Белый', 1000, { specs: [spec.id] });
    await fillQuiz(buyer, { gender: 'male' });
    c = await cap();
    expect(names(c)).toEqual(['Халат']);
    expect([at(c, 'top')!.gap!.reason, at(c, 'pants')!.gap!.reason]).toEqual(['none', 'none']);
    await fillQuiz(buyer, { gender: 'female' });
    expect(names(await cap())).toEqual(['Платье', 'Халат']);
  });

  it('рост 167 при сетке 158–164 и 170–176: места не пустые и помечены; рост 170 — это и 170–176', async () => {
    await product('Топ короткий', 'topy', 'Белый', 2000, { height: '158–164' });
    await product('Топ длинный', 'topy', 'Белый', 2000, { height: '170–176' });
    await product('Брюки', 'bryuki', 'Белый', 2000, { sizes: ['L'], height: '158–164' });
    await product('Халат высокий', 'halaty', 'Белый', 2000, { height: '182–188' });
    await fillQuiz(buyer, { complete: true, heightCm: 167 });
    let c = await cap();
    expect(at(c, 'top')).toMatchObject({ product: { title: 'Топ длинный' }, notes: ['Соседняя ростовка: длиннее на 3 см, можно подшить'] });
    expect(at(c, 'pants')).toMatchObject({ product: { title: 'Брюки' }, notes: ['Соседняя ростовка: короче на 3 см'] });
    expect(at(c, 'gown')).toMatchObject({ product: null, gap: { reason: 'height' } });
    await fillQuiz(buyer, { heightCm: 170 });
    c = await cap();
    expect(at(c, 'top')).toMatchObject({ product: { title: 'Топ длинный' }, notes: [] });
  });

  it('без размера обуви обувь не подставляется и не «подходит»; размер добавили — появилась', async () => {
    const shoes = await product('Сабо', 'obuv', 'Белый', 3000, { sizes: ['36', '39'], height: null });
    await product('Топ', 'topy', 'Белый', 2000);
    await fillQuiz(buyer, { complete: true, sizeShoes: null });
    expect(at(await cap(), 'shoes')).toMatchObject({ product: null, gap: { reason: 'shoe_size', appeared: false } });
    expect((await buyer.get(`/api/catalog/products/${shoes.slug}`)).body).toMatchObject({ fits: false, recommended: { size: null } });
    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ sizeShoes: '39' });
    expect(at(await cap(), 'shoes')!.variant!.size).toBe('39');
    expect((await buyer.get(`/api/catalog/products/${shoes.slug}`)).body.fits).toBe(true);
  });

  it('шапочка и бейдж — разные места; шапочка нужна не всем, с размером сама не подставляется', async () => {
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Бейдж', 'aksessuary', 'Белый', 300, { sizes: ['единый'], height: null });
    await product('Колпак', 'golovnye-ubory', 'Белый', 400, { sizes: ['56–58'], height: null });
    await fillQuiz(buyer, { complete: true });
    expect(at(await cap(), 'headwear')).toBeUndefined();
    await prisma.specialty.update({ where: { id: spec.id }, data: { rules: { slots: ['top', 'pants', 'headwear', 'accessory'] } } });
    await post('/rebuild').expect(200);
    let c = await cap();
    expect(at(c, 'headwear')).toMatchObject({ product: null, gap: { reason: 'none' } });
    expect(at(c, 'accessory')!.product!.title).toBe('Бейдж');
    // Руками — можно, и бейдж остаётся на месте
    c = (await post('/1/items', { variantId: await variantOf('Колпак') }).expect(200)).body;
    expect([at(c, 'headwear')!.product!.title, at(c, 'accessory')!.product!.title]).toEqual(['Колпак', 'Бейдж']);
    await prisma.specialty.update({ where: { id: spec.id }, data: { rules: {} } });
  });

  it('«Добавить в капсулу»: костюм встаёт вместо топа и брюк, сумма пересчитана; топ — вместо костюма, брюки подобраны', async () => {
    await product('Топ', 'topy', 'Белый', 2000, { specs: [spec.id] });
    await product('Брюки', 'bryuki', 'Белый', 2500, { sizes: ['L'], specs: [spec.id] });
    await product('Костюм', 'kostyumy', 'Терракота', 4000, { sizes: ['XL'] });
    await fillQuiz(buyer, { complete: true });
    // Капсулу ещё не открывали: кнопка на странице товара срабатывает и первой
    await prisma.capsule.deleteMany();
    let c = (await post('/1/items', { variantId: await variantOf('Костюм') }).expect(200)).body as Cap;
    expect(names(c)).toEqual(['Костюм']);
    expect(c.total).toBe(400_000);
    expect(c.notice).toBe('«Костюм» теперь в капсуле вместо «Топ» и «Брюки»');
    expect(at(c, 'suit')).toMatchObject({ pinned: true, notes: ['Размер XL, а по анкете — L'] });
    expect(names(await cap())).toEqual(['Костюм']);
    c = (await post('/1/items', { variantId: await variantOf('Топ') }).expect(200)).body;
    expect(names(c)).toEqual(['Топ', 'Брюки']);
    expect(c.total).toBe(450_000);
    expect(c.notice).toMatch(/К ней подобрали: «Брюки»/);
    // Замены верха — топы и другой вид комплекта
    const alts = (await buyer.get('/api/me/capsule/1/top/alternatives').expect(200)).body as { title: string; notes: string[] }[];
    expect(alts.map((a) => a.title)).toEqual([]);
    await product('Костюм L', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    expect((await buyer.get('/api/me/capsule/1/top/alternatives')).body).toMatchObject([{ title: 'Костюм L', slot: 'suit', notes: ['Вместо верха и низа', 'Размер взят по большему: верх M, низ L'] }]);
    expect((await post('/1/items', { variantId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    expect((await agent(app).post('/api/me/capsule/1/items').set('Origin', ORIGIN).send({ variantId: await variantOf('Топ') })).status).toBe(401);
  });

  it('«Подобрать заново», открепление, замена закончившейся вещи; появившаяся вещь видна на пустом месте', async () => {
    await product('Халат А', 'halaty', 'Белый', 3000);
    await product('Халат Б', 'halaty', 'Белый', 3000);
    await product('Топ', 'topy', 'Белый', 2000);
    await fillQuiz(buyer, { complete: true });
    const first = at(await cap(), 'gown')!.product!.title;
    let c = (await post('/rebuild').expect(200)).body as Cap;
    const second = at(c, 'gown')!.product!.title;
    expect(second).not.toBe(first);
    expect(c.notice).toMatch(/Подобрали заново/);

    // Закреплённая вещь пересборку переживает, откреплённая — нет
    await buyer.put('/api/me/capsule/1/gown').set('Origin', ORIGIN).send({ variantId: await variantOf(first) }).expect(200);
    c = (await post('/rebuild').expect(200)).body;
    expect(at(c, 'gown')).toMatchObject({ pinned: true, product: { title: first } });
    expect(c.notice).toMatch(/по-прежнему подходят вам лучше других/);
    c = (await post('/1/gown/unpin').expect(200)).body;
    expect(at(c, 'gown')).toMatchObject({ pinned: false, product: { title: first } });
    expect((await post('/1/gown/unpin')).status).toBe(404);
    c = (await post('/rebuild').expect(200)).body;
    expect(at(c, 'gown')!.product!.title).toBe(second);

    // Закончилась — помечена, в сумму не входит, заменяется одной кнопкой
    await prisma.productVariant.update({ where: { id: await variantOf(second) }, data: { stock: 0 } });
    c = await cap();
    expect(at(c, 'gown')!.unavailable).toBe(true);
    expect(c.total).toBe(200_000);
    c = (await post('/1/gown/fill').expect(200)).body;
    expect(at(c, 'gown')).toMatchObject({ unavailable: false, pinned: false, product: { title: first } });
    expect(c.total).toBe(500_000);

    // Снятый с витрины товар — тоже «закончился», хотя остаток у него есть
    await prisma.product.updateMany({ where: { title: first }, data: { moderationStatus: 'hidden' } });
    expect(at(await cap(), 'gown')!.unavailable).toBe(true);
    expect((await post('/1/gown/fill')).body.message).toMatch(/сейчас нет/);

    expect(at(await cap(), 'pants')).toMatchObject({ product: null, gap: { reason: 'none', appeared: false } });
    await product('Брюки', 'bryuki', 'Белый', 2500, { sizes: ['L'] });
    expect(at(await cap(), 'pants')!.gap).toEqual({ reason: 'none', appeared: true });
    c = (await post('/1/pants/fill').expect(200)).body;
    expect(at(c, 'pants')!.product!.title).toBe('Брюки');
  });

  it('закрепление спорит только со своим ответом анкеты: размер обуви его не снимает, новый размер переносит вещь', async () => {
    await product('Топ А', 'topy', 'Белый', 2000, { sizes: ['M', 'L', 'XL'] });
    await product('Топ Б', 'topy', 'Лаванда', 2500, { specs: [spec.id] });
    await product('Топ В', 'topy', 'Белый', 2500, { sizes: ['M'] });
    await fillQuiz(buyer, { complete: true });
    const size = async (s: string) => (await prisma.productVariant.findFirstOrThrow({ where: { size: s, product: { title: 'Топ А' } } })).id;
    await post('/1/items', { variantId: await size('XL') }).expect(200);
    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ sizeShoes: '40' });
    expect(at(await cap(), 'top')).toMatchObject({ pinned: true, variant: { size: 'XL' } });
    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ sizeTop: 'L' });
    expect(at(await cap(), 'top')).toMatchObject({ pinned: true, product: { title: 'Топ А' }, variant: { size: 'L' } });
    // Нового размера у вещи нет — подбираем другую и говорим об этом
    await post('/1/items', { variantId: await variantOf('Топ В') }).expect(200);
    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ sizeTop: 'XL' });
    const c = await cap();
    expect(at(c, 'top')).toMatchObject({ pinned: false, product: { title: 'Топ А' } });
    expect(c.notice).toMatch(/«Топ В»/);
  });

  it('одновременные сборки и правки не теряют выбор и не падают; капсула прежней версии пересобирается', async () => {
    for (const c of ['Белый', 'Лаванда']) await product(`Топ ${c}`, 'topy', c, 2000);
    await product('Халат А', 'halaty', 'Белый', 3000);
    await product('Халат Б', 'halaty', 'Белый', 3000);
    await fillQuiz(buyer, { complete: true });
    const alt = ['Халат А', 'Халат Б'].find((t) => t !== undefined)!;
    const id = await variantOf(alt);
    await prisma.capsule.updateMany({ data: { engine: 1 } });
    const res = await Promise.all([buyer.get('/api/me/capsule'), buyer.get('/api/me/capsule'), post('/1/items', { variantId: id }), buyer.get('/api/me/capsule?variant=2')]);
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(at(await cap(), 'gown')).toMatchObject({ pinned: true, product: { title: alt } });
    expect(new Set((await prisma.capsule.findMany()).map((c) => c.engine))).toEqual(new Set([2]));
    // Варианта с таким номером нет — ближайший, а не ошибка
    expect((await cap(3)).variantNo).toBe(2);
  });

  it('вариантов стало меньше — закрепление остаётся при своей вещи, а о пропаже закреплённого сказано и после анкеты', async () => {
    for (const x of ['Белый', 'Лаванда']) await product(`Костюм ${x}`, 'kostyumy', x, 4000, { sizes: ['L'] });
    await fillQuiz(buyer, { complete: true });
    const [one, two] = [names(await cap(1))[0], names(await cap(2))[0]];
    await post('/2/items', { variantId: await variantOf(two) }).expect(200);
    await prisma.product.updateMany({ where: { title: one }, data: { moderationStatus: 'hidden' } });
    let c = (await post('/rebuild').expect(200)).body as Cap;
    expect([c.variants, names(c), at(c, 'suit')!.pinned]).toEqual([[1], [two], true]);
    await prisma.product.updateMany({ where: { title: one }, data: { moderationStatus: 'published' } });
    c = (await post('/rebuild').expect(200)).body;
    expect(at(c, 'suit')).toMatchObject({ pinned: true, product: { title: two } });

    // Анкету прошли заново, и капсулу собрал не её экран: сообщение ждёт, пока покупатель не возьмётся за капсулу
    await fillQuiz(buyer, { complete: true, sizeBottom: 'XL' }).expect(200);
    const said = `Закреплённое больше не подходит или закончилось, убрали из капсулы: «${two}»`;
    expect((await cap()).notice).toBe(said);
    c = await cap();
    expect([c.notice, at(c, 'top')!.gap, at(c, 'pants')!.gap]).toEqual([said, { reason: 'none', appeared: false }, { reason: 'none', appeared: false }]);
    // Пустые верх и низ закроет костюм: он и появился, и встаёт одной кнопкой
    await product('Костюм XL', 'kostyumy', 'Белый', 4000, { sizes: ['XL'] });
    expect(at(await cap(), 'top')!.gap).toEqual({ reason: 'none', appeared: true });
    c = (await post('/1/top/fill').expect(200)).body;
    expect([names(c), c.notice]).toEqual([['Костюм XL'], 'Подобрали: «Костюм XL»']);
    expect((await cap()).notice).toBeNull();
  });

  it('пустые верх и низ: причина — цвет, если костюм есть, но в другом цвете', async () => {
    await product('Костюм', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await fillQuiz(buyer, { complete: true, dressCode: 'clinic', dressColorIds: [await color('Лаванда')] });
    let c = await cap();
    expect([at(c, 'top')!.gap!.reason, at(c, 'pants')!.gap!.reason]).toEqual(['color', 'color']);
    // Нашёлся только верх: о цвете низа и о паре не говорим
    await product('Топ', 'topy', 'Лаванда', 2000);
    await product('Топ 2', 'topy', 'Лаванда', 2100);
    await post('/rebuild').expect(200);
    c = await cap();
    expect(c.explanations).toContain('Топ — в цвете, который задаёт клиника');
    expect(c.explanations.join()).not.toMatch(/Верх и низ/);
    expect(c.variantInfo.map((v) => v.kind)).toEqual([null, null]);
  });

  it('закончился один цвет — предлагается та же модель в другом; сообщения называют вещь верно', async () => {
    const crocs = await product('Сабо', 'obuv', 'Белый', 3000, { sizes: ['39'], height: null });
    await prisma.productVariant.create({ data: { productId: crocs.id, sku: 'CROCS-2', size: '39', colorId: await color('Лаванда'), price: 300_000, stock: 5 } });
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Юбка миди', 'yubki', 'Белый', 2000, { sizes: ['L'] });
    await product('Платье', 'platya-sarafany', 'Белый', 9000, { sizes: ['L'] });
    await fillQuiz(buyer, { complete: true });
    let c = await cap();
    expect(c.explanations).toContain('Топ и юбка — в одном цвете: белый');
    const was = at(c, 'shoes')!.variant!.id;
    await prisma.productVariant.update({ where: { id: was }, data: { stock: 0 } });
    expect((await buyer.get('/api/me/capsule/1/shoes/alternatives')).body).toMatchObject([{ title: 'Сабо' }]);
    c = (await post('/1/shoes/fill').expect(200)).body;
    expect(at(c, 'shoes')).toMatchObject({ unavailable: false, product: { title: 'Сабо' } });
    expect(at(c, 'shoes')!.variant!.id).not.toBe(was);
    await post('/1/items', { variantId: await variantOf('Платье') }).expect(200);
    expect((await buyer.get('/api/me/capsule/1/dress/alternatives')).body.map((a: { notes: string[] }) => a.notes[0])).toEqual(['Вместо платья — топ, низ к нему подберём']);
    const moved = await buyer.get('/api/me/capsule/1/suit/alternatives');
    expect([moved.status, moved.body.message]).toEqual([404, 'Капсула изменилась — обновите страницу']);
    expect((await post('/99999999999/dress/unpin')).status).toBe(404);
  });

  it('размер обуви прямо в капсуле: пара встаёт на место, остальное не меняется', async () => {
    await product('Сабо', 'obuv', 'Белый', 3000, { sizes: ['39'], height: null });
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Топ лаванда', 'topy', 'Лаванда', 2000);
    await product('Халат А', 'halaty', 'Белый', 3000);
    await product('Халат Б', 'halaty', 'Белый', 3000);
    await fillQuiz(buyer, { complete: true, sizeShoes: null });
    await cap();
    const again = (await post('/rebuild').expect(200)).body as Cap;
    expect((await post('/1/shoe-size', { size: '12' })).status).toBe(400);
    const c = (await post('/1/shoe-size', { size: '39' }).expect(200)).body as Cap;
    expect(c.notice).toBe('Подобрали обувь: «Сабо»');
    expect(names(c).filter((x) => x !== 'Сабо')).toEqual(names(again));
    expect(names(c)).toContain('Сабо');
    expect(names(await cap())).toEqual(names(c));
    expect(names(await cap(2))).toContain('Сабо');
    expect((await buyer.get('/api/me/profile')).body.sizeShoes).toBe('39');
    // Подходящей пары нет — размер всё равно сохранён, и просить его снова незачем
    await prisma.product.updateMany({ where: { title: 'Сабо' }, data: { moderationStatus: 'hidden' } });
    await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ sizeShoes: null });
    expect(at(await cap(), 'shoes')!.gap!.reason).toBe('shoe_size');
    const none = (await post('/1/shoe-size', { size: '39' }).expect(200)).body as Cap;
    expect([none.notice, at(none, 'shoes')!.gap]).toEqual(['Размер обуви сохранён, но подходящей пары сейчас нет', { reason: 'none', appeared: false }]);
  });

  it('место раздела сменили в справочнике — капсула с его вещами пересобирается, а не ломается', async () => {
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Бейдж', 'aksessuary', 'Белый', 300, { sizes: ['единый'], height: null });
    await product('Колпак', 'golovnye-ubory', 'Белый', 400, { sizes: ['56–58'], height: null });
    await fillQuiz(buyer, { complete: true });
    await cap();
    await post('/1/items', { variantId: await variantOf('Колпак') }).expect(200);
    const cat = await prisma.category.findUniqueOrThrow({ where: { slug: 'golovnye-ubory' } });
    await admin.put(`/api/admin/dictionaries/categories/${cat.id}`).set('Origin', ORIGIN).send({ name: cat.name, slot: 'accessory', position: cat.position, parentId: null }).expect(200);
    const c = (await post('/1/items', { variantId: await variantOf('Топ') }).expect(200)).body as Cap;
    expect(names(c)).toEqual(['Топ', 'Колпак']);
    expect(at(c, 'accessory')).toMatchObject({ pinned: true });
    await prisma.category.update({ where: { id: cat.id }, data: { slot: 'headwear' } });
  });

  it('костюм убрали из каталога: на его место встаёт другой костюм или пара, лишней карточки не остаётся', async () => {
    const rows = async () => (await cap()).items.map((i) => i.slot);
    await product('Костюм', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await fillQuiz(buyer, { complete: true, sizeShoes: null });
    expect(names(await cap())).toEqual(['Костюм']);
    const places = (await rows()).length;
    await product('Костюм 2', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await prisma.productVariant.delete({ where: { id: await variantOf('Костюм') } });
    expect(at(await cap(), 'suit')!.gap).toEqual({ reason: 'deleted', appeared: true });
    let c = (await post('/1/suit/fill').expect(200)).body as Cap;
    expect([names(c), c.items.length]).toEqual([['Костюм 2'], places]);
    // «Добавить в капсулу» со страницы другого костюма
    await product('Костюм 3', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await prisma.productVariant.delete({ where: { id: await variantOf('Костюм 2') } });
    c = (await post('/1/items', { variantId: await variantOf('Костюм 3') }).expect(200)).body;
    expect([names(c), c.items.length]).toEqual([['Костюм 3'], places]);
    // Костюмов больше нет, есть пара
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Брюки', 'bryuki', 'Белый', 2000, { sizes: ['L'] });
    await prisma.productVariant.delete({ where: { id: await variantOf('Костюм 3') } });
    expect(at(await cap(), 'suit')!.gap!.appeared).toBe(true);
    c = (await post('/1/suit/fill').expect(200)).body;
    expect(names(c)).toEqual(['Топ', 'Брюки']);
    expect(at(c, 'suit')).toBeUndefined();
  });

  it('модератор исправил раздел товара — капсула с ним собирается заново', async () => {
    await product('Топ', 'topy', 'Белый', 2000, { sizes: ['M', 'L'] });
    await product('Брюки', 'bryuki', 'Белый', 2500, { sizes: ['L'] });
    await product('Бейдж', 'aksessuary', 'Белый', 300, { sizes: ['единый'], height: null });
    await fillQuiz(buyer, { complete: true });
    expect(names(await cap())).toEqual(['Топ', 'Брюки', 'Бейдж']);
    const suits = await prisma.category.findUniqueOrThrow({ where: { slug: 'kostyumy' } });
    await prisma.product.updateMany({ where: { title: 'Топ' }, data: { categoryId: suits.id } });
    const c = await cap();
    expect([names(c), at(c, 'suit')!.product!.title]).toEqual([['Топ', 'Бейдж'], 'Топ']);
    expect(names((await post('/1/items', { variantId: await variantOf('Бейдж') }).expect(200)).body)).toEqual(['Топ', 'Бейдж']);
  });

  it('топ вместо костюма предлагаем, только если к нему есть низ', async () => {
    await product('Костюм', 'kostyumy', 'Белый', 4000, { sizes: ['L'] });
    await product('Костюм 2', 'kostyumy', 'Белый', 5000, { sizes: ['L'] });
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Брюки', 'bryuki', 'Лаванда', 2000, { sizes: ['L'] });
    await fillQuiz(buyer, { complete: true, dressCode: 'clinic', dressColorIds: [await color('Белый')] });
    const [suit, other] = names(await cap())[0] === 'Костюм' ? ['Костюм', 'Костюм 2'] : ['Костюм 2', 'Костюм'];
    const alts = async () => (await buyer.get('/api/me/capsule/1/suit/alternatives').expect(200)).body.map((a: { title: string }) => a.title);
    expect([names(await cap()), await alts()]).toEqual([[suit], [other]]);
    await product('Брюки белые', 'bryuki', 'Белый', 2000, { sizes: ['L'] });
    expect(await alts()).toEqual([other, 'Топ']);
  });

  it('пара со страницы товара без размера в анкете: вместо отказа просим размер', async () => {
    await product('Сабо', 'obuv', 'Белый', 3000, { sizes: ['39'], height: null });
    await product('Кроксы', 'obuv', 'Белый', 3000, { sizes: ['39'], height: null });
    await product('Халат', 'halaty', 'Белый', 3000);
    await fillQuiz(buyer, { complete: true, sizeShoes: null });
    let c = (await post('/1/items', { variantId: await variantOf('Сабо') }).expect(200)).body as Cap;
    expect(names(c)).toEqual(['Халат', 'Сабо']);
    const alts = await buyer.get('/api/me/capsule/1/shoes/alternatives');
    expect([alts.status, alts.body.message]).toEqual([400, 'Укажите размер обуви в анкете — без него другую пару не подобрать']);
    await prisma.productVariant.updateMany({ where: { product: { title: 'Сабо' } }, data: { stock: 0 } });
    c = (await post('/1/shoes/fill').expect(200)).body;
    expect([names(c), at(c, 'shoes')!.gap, c.notice]).toEqual([['Халат'], { reason: 'shoe_size', appeared: false }, 'Укажите размер обуви — подберём другую пару']);
    c = (await post('/1/shoe-size', { size: '39' }).expect(200)).body;
    expect(names(c)).toEqual(['Халат', 'Кроксы']);
  });

  it('о пропаже закреплённого скажет и страница товара, если капсулу ещё не открывали', async () => {
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Бейдж', 'aksessuary', 'Белый', 300, { sizes: ['единый'], height: null });
    await fillQuiz(buyer, { complete: true });
    await post('/1/items', { variantId: await variantOf('Топ') }).expect(200);
    await fillQuiz(buyer, { complete: true, sizeTop: 'XL' }).expect(200);
    const c = (await post('/1/items', { variantId: await variantOf('Бейдж') }).expect(200)).body as Cap;
    expect(c.notice).toBe('Закреплённое больше не подходит или закончилось, убрали из капсулы: «Топ». «Бейдж» теперь в капсуле');
    expect((await cap()).notice).toBeNull();
  });

  it('специальности нужен только верх: правка капсулы не добавляет место для брюк', async () => {
    await prisma.specialty.update({ where: { id: spec.id }, data: { rules: { slots: ['top', 'accessory'] } } });
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Брюки', 'bryuki', 'Белый', 2000, { sizes: ['L'] });
    await product('Бейдж', 'aksessuary', 'Белый', 300, { sizes: ['единый'], height: null });
    await fillQuiz(buyer, { complete: true });
    expect((await cap()).items.map((i) => i.slot)).toEqual(['top', 'accessory']);
    const c = (await post('/1/items', { variantId: await variantOf('Бейдж') }).expect(200)).body as Cap;
    expect(c.items.map((i) => i.slot)).toEqual(['top', 'accessory']);
  });

  it('открепление одновременно с правкой другой вещи не теряется', async () => {
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Халат А', 'halaty', 'Белый', 3000);
    await product('Халат Б', 'halaty', 'Белый', 3000);
    await fillQuiz(buyer, { complete: true });
    const [top, a, b] = [await variantOf('Топ'), await variantOf('Халат А'), await variantOf('Халат Б')];
    for (let i = 0; i < 6; i++) {
      await post('/1/items', { variantId: top }).expect(200);
      const [un] = await Promise.all([post('/1/top/unpin'), post('/1/items', { variantId: i % 2 ? a : b })]);
      expect(un.status).toBe(200);
      const c = await cap();
      expect([at(c, 'top')!.pinned, at(c, 'gown')!.pinned]).toEqual([false, true]);
    }
  });

  it('чего не хватает каталогу: сколько покупателей без вещи; завезли — строка исчезла', async () => {
    await product('Топ', 'topy', 'Белый', 2000);
    await product('Костюм XL', 'kostyumy', 'Белый', 2000, { sizes: ['XL'] });
    await product('Халат', 'halaty', 'Белый', 2000, { height: '164–170' });
    await fillQuiz(buyer, { complete: true, sizeShoes: null });
    const other = await makeUser(app, 'second@example.ru');
    await fillQuiz(other, { complete: true, dressCode: 'clinic', dressColorIds: [await color('Лаванда')] });
    type Gap = { slot: string; reason: string; buyers: number; size: string; height: string; colors: string[] };
    const report = async () => (await admin.get('/api/admin/capsule/coverage').expect(200)).body as { buyers: number; withoutShoeSize: number; gaps: Gap[]; tables: { slot: string; gender: string; rows: { size: string; cells: { products: number; buyers: number; missing: number }[] }[] }[]; columns: string[] };
    let r = await report();
    expect(r).toMatchObject({ buyers: 2, withoutShoeSize: 1 });
    const gap = (slot: string, reason: string) => r.gaps.filter((g) => g.slot === slot && g.reason === reason);
    expect(gap('pants', 'none')).toMatchObject([{ buyers: 1, size: 'L', height: '170–176', colors: [] }, { buyers: 1, colors: ['Лаванда'] }]);
    expect(gap('top', 'color')).toMatchObject([{ buyers: 1, size: 'M', colors: ['Лаванда'] }]);
    expect(gap('gown', 'near')).toMatchObject([{ buyers: 2 }]);
    expect(gap('shoes', 'none')).toMatchObject([{ buyers: 1, size: '39' }]);
    const cell = (slot: string, size: string, col: string) => r.tables.find((t) => t.slot === slot && t.gender === 'female')!.rows.find((x) => x.size === size)!.cells[r.columns.indexOf(col)];
    expect(cell('pants', 'L', '170–176')).toEqual({ products: 0, buyers: 2, missing: 2 });
    expect(cell('top', 'M', '170–176')).toEqual({ products: 1, buyers: 2, missing: 1 });
    // Причину пустых верха и низа ищем и среди костюмов
    await product('Белый костюм L', 'kostyumy', 'Белый', 2000, { sizes: ['L'] });
    r = await report();
    expect(gap('pants', 'none')).toEqual([]);
    expect(gap('pants', 'color')).toMatchObject([{ buyers: 1, colors: ['Лаванда'] }]);
    // Костюм нужного размера закрывает и верх, и низ
    await product('Костюм L', 'kostyumy', 'Лаванда', 2000, { sizes: ['L'] });
    r = await report();
    expect([...gap('pants', 'none'), ...gap('pants', 'color'), ...gap('top', 'color')]).toEqual([]);
    expect((await buyer.get('/api/admin/capsule/coverage')).status).toBe(403);
  });
});
