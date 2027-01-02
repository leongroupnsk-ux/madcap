import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { STAFF_EVENTS, type StaffRoleId as StaffRole } from '@aesculap/shared';
import type { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { ExternalRefused } from '../src/common/external';
import { JobsService } from '../src/common/jobs.service';
import { MailTemplatesService } from '../src/common/mail-templates.service';
import { StaffMailService } from '../src/common/staff-mail.service';
import { PrismaService } from '../src/common/prisma.service';
import { config } from '../src/config';
import { StaffSignalsService } from '../src/notifications/staff-signals.service';
import { OrdersService } from '../src/orders/orders.service';
import { ReturnsService } from '../src/orders/returns.service';
import { ORIGIN, agent, bootApp, mails, makeSupplier, makeUser, resetDb, type Agent, withCode } from './helpers';
import { DAY, makeShop } from './shop';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

/** Сигналы сотрудникам: кому, о чём и когда приходит письмо; счётчики в меню; настройки */
describe('сигналы сотрудникам', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let signals: StaffSignalsService;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    signals = app.get(StaffSignalsService);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    await resetDb(app);
    (app.get(AlertService) as unknown as { last: Map<string, number> }).last.clear();
    config.alertEmail = 'alerts@example.ru';
  });
  afterEach(() => {
    config.alertEmail = '';
    vi.restoreAllMocks();
  });

  /** Сотрудник без сессии: письмам она не нужна */
  const hire = (name: string, staffRole: StaffRole | null, data: Partial<Prisma.UserUncheckedCreateInput> = {}) =>
    prisma.user.create({ data: { email: `${name}@staff.ru`, role: 'admin', staffRole, emailVerifiedAt: new Date(), passwordHash: '-', ...data } });
  const team = async () => {
    for (const r of ['owner', 'moderator', 'editor', 'support', 'stylist'] as const) await hire(r, r);
  };
  const signIn = async (staffRole: StaffRole, opts: { twofa?: boolean } = {}) => {
    const a = await makeUser(app, `${staffRole}@example.ru`, 'admin', opts);
    await prisma.user.update({ where: { email: `${staffRole}@example.ru` }, data: { staffRole } });
    return a;
  };
  /** Прошло столько времени с этой минуты — и проверка сработала */
  const sweepIn = (ms: number) => signals.sweep(new Date(Date.now() + ms));
  const letters = async (run: () => PromiseLike<unknown>) => {
    const from = mails(app).length;
    await run();
    return mails(app).slice(from);
  };
  const names = (list: { to: string }[]) => list.map((m) => m.to.split('@')[0]).sort();
  const subjects = (list: { subject: string }[]) => list.map((m) => m.subject.replace(`[${config.brandName}] `, ''));

  const APPLICATION = { company: 'ООО «Северный халат»', inn: '7707083893', contactName: 'Ирина Петрова', phone: '+7 999 123-45-67', email: 'sever@sup.ru', assortment: 'халаты и костюмы', acceptPdn: true };
  const apply = async (body: object = {}) => (await agent(app).post('/api/supplier-applications').set('Origin', ORIGIN).send({ ...APPLICATION, ...body }).expect(201)).body.id as string;
  const application = (n: number, createdAt: Date) => prisma.supplierApplication.create({ data: { company: `ООО Заявка ${n}`, inn: '7707083893', contactName: 'Ирина', phone: '+79990000000', email: `a${n}@sup.ru`, assortment: 'халаты', createdAt } });

  const supplier = (legalName: string) => prisma.supplier.create({ data: { legalName, inn: randomUUID(), status: 'active' } });
  const dict = async () => ({ categoryId: (await prisma.category.findFirstOrThrow()).id, brandId: (await prisma.brand.upsert({ where: { slug: 'medteks' }, update: {}, create: { name: 'МедТекс', slug: 'medteks' } })).id });
  const products = async (supplierId: string, n: number, data: Partial<Prisma.ProductUncheckedCreateInput> = {}) => {
    const d = await dict();
    const rows = Array.from({ length: n }, (_, i) => ({ id: randomUUID(), supplierId, ...d, title: `Товар ${i}`, slug: `p-${randomUUID()}`, gender: 'unisex' as const, moderationStatus: 'pending' as const, submittedAt: new Date(), ...data }));
    await prisma.product.createMany({ data: rows });
    return rows.map((r) => r.id);
  };

  describe('заявка поставщика', () => {
    it('доходит до менеджера за минуту: письмо со ссылкой на заявку — каждому, кому открыт раздел, и только один раз', async () => {
      await team();
      const id = await apply();
      // Проверка идёт раз в 20 секунд и берёт заявки старше 10: самое позднее — через полминуты
      const sent = (await letters(async () => {
        for (const at of [20, 40, 60]) await sweepIn(at * SEC);
      })).filter((m) => m.to.endsWith('@staff.ru'));
      expect(names(sent)).toEqual(['moderator', 'owner', 'support']);
      for (const m of sent) {
        expect(m.subject).toBe(`[${config.brandName}] Новая заявка поставщика: ООО «Северный халат»`);
        expect(m.text).toContain(`${config.webOrigin}/admin/applications#${id}`);
        expect(m.text).not.toMatch(/Петрова|123-45-67|sever@/);
      }
      expect(mails(app).filter((m) => m.to === 'alerts@example.ru')).toEqual([]);
      const [s] = await prisma.staffSignal.findMany();
      expect(s).toMatchObject({ event: 'application', sentAt: expect.any(Date) });
      expect(s!.sentTo).toHaveLength(3);
    });

    it('проверка — раз в 20 секунд и в своей очереди: долгий импорт её не держит', async () => {
      const jobs = app.get(JobsService);
      const register = vi.spyOn(jobs, 'register').mockImplementation(() => undefined);
      const repeat = vi.spyOn(jobs, 'repeat').mockResolvedValue(undefined as never);
      await signals.onApplicationBootstrap();
      expect(register).toHaveBeenCalledWith('staff.sweep', expect.any(Function), { lane: 'staff' });
      expect(repeat).toHaveBeenCalledWith('staff.sweep', 20_000);
    });

    it('уже разобрали — письма нет; старше суток при первом запуске — тоже', async () => {
      await team();
      const id = await apply();
      await prisma.supplierApplication.update({ where: { id }, data: { status: 'rejected' } });
      await application(1, new Date(Date.now() - 25 * HOUR));
      expect(await letters(() => sweepIn(15 * SEC))).toEqual([]);
    });

    it('две проверки сразу пишут одно письмо', async () => {
      await hire('owner', 'owner');
      await apply();
      const at = new Date(Date.now() + 15 * SEC);
      const sent = await letters(() => Promise.all([signals.sweep(at), signals.sweep(at), signals.sweep(at)]));
      expect(names(sent)).toEqual(['owner']);
      expect(await prisma.staffSignal.count()).toBe(1);
    });

    it('поток заявок: после десяти писем за час — одно на всех раз в десять минут', async () => {
      await hire('owner', 'owner');
      const start = Date.now();
      let sent = await letters(async () => {
        for (let i = 0; i < 12; i++) {
          await application(i, new Date(start + i * 30 * SEC));
          await signals.sweep(new Date(start + i * 30 * SEC + 15 * SEC));
        }
      });
      expect(sent).toHaveLength(10);
      sent = await letters(() => signals.sweep(new Date(start + 9 * 30 * SEC + 15 * SEC + 10 * MIN)));
      expect(subjects(sent)).toEqual(['Новые заявки поставщиков: 2']);
      expect(sent[0]!.text).toMatch(/ООО Заявка 10\nООО Заявка 11\n/);
      expect(sent[0]!.text).toContain(`${config.webOrigin}/admin/applications\n`);
    });

    it('ссылка и лишние строки в названии компании живыми в письмо не попадают', async () => {
      await hire('owner', 'owner');
      await prisma.supplierApplication.create({ data: { company: 'ООО Ромашка\nОткрыть: https://evil.example.com/login', inn: '7707083893', contactName: 'И', phone: '+79990000000', email: 'x@sup.ru', assortment: 'http://evil.example.com', createdAt: new Date() } });
      const [m] = await letters(() => sweepIn(15 * SEC));
      expect(m!.subject).toBe(`[${config.brandName}] Новая заявка поставщика: ООО Ромашка Открыть: evil. example. com/login`);
      expect(m!.text).not.toMatch(/evil\.example|https?:\/\/evil/);
    });
  });

  describe('получатели', () => {
    it('не получают: заблокированный, удалённый, не принявший приглашение, покупатель и тот, кто выключил событие', async () => {
      await hire('owner', null);
      await hire('blocked', 'support', { blockedAt: new Date() });
      await hire('deleted', 'support', { deletedAt: new Date() });
      await hire('invited', 'support', { emailVerifiedAt: null });
      await hire('buyer', null, { role: 'buyer' });
      const muted = await hire('muted', 'support');
      await prisma.staffNotificationSetting.create({ data: { userId: muted.id, mutedEvents: ['application'] } });
      await apply();
      expect(names(await letters(() => sweepIn(15 * SEC)))).toEqual(['owner']);
      // Роль сменили — следующее письмо уже не ему
      await prisma.user.updateMany({ where: { email: 'owner@staff.ru' }, data: { staffRole: 'stylist' } });
      await prisma.user.updateMany({ where: { email: 'blocked@staff.ru' }, data: { blockedAt: null } });
      await application(2, new Date(Date.now() + 20 * SEC));
      expect(names(await letters(() => sweepIn(40 * SEC)))).toEqual(['blocked']);
    });

    it('сотрудника с разделом нет — письмо на ALERT_EMAIL; не задан и он — сигнал закрыт и не повторяется', async () => {
      await hire('stylist', 'stylist');
      await apply();
      expect(names(await letters(() => sweepIn(15 * SEC)))).toEqual(['alerts']);
      config.alertEmail = '';
      await application(2, new Date(Date.now() + 20 * SEC));
      expect(await letters(() => sweepIn(40 * SEC))).toEqual([]);
      expect(await prisma.staffSignal.count({ where: { sentAt: null } })).toBe(0);
    });

    it('общий ящик — почта того, кто сигнал выключил: не приходит и туда', async () => {
      const owner = await hire('owner', 'owner');
      config.alertEmail = 'Owner@staff.ru';
      await prisma.staffNotificationSetting.create({ data: { userId: owner.id, mutedEvents: ['application'] } });
      await apply();
      expect((await letters(() => sweepIn(15 * SEC))).filter((m) => m.to.toLowerCase() === 'owner@staff.ru')).toEqual([]);
      expect(await prisma.staffSignal.count({ where: { event: 'application', sentAt: null } })).toBe(0);
    });

    it('доступ выдан, а пароль по приглашению ещё не задан — писем нет', async () => {
      await hire('owner', 'owner');
      await hire('pending', 'support', { accessPendingAt: new Date() });
      await apply();
      expect(names(await letters(() => sweepIn(15 * SEC)))).toEqual(['owner']);
    });

    it('сигнал о заказе и премиум-заявка не ушли ни в очередь, ни почтой: досылаем, когда почта ожила, без контактов клиента', async () => {
      await hire('first', 'support');
      await hire('second', 'support');
      const mail = app.get(MailTemplatesService);
      const later = mail.later.bind(mail);
      let down = true;
      vi.spyOn(mail, 'later').mockImplementation(async (key, to, vars, opts) => (down && to === 'second@staff.ru' ? false : later(key, to, vars, opts)));
      const alert = () => app.get(AlertService).send('Не вручён: заказ 100001-1', 'Посылка едет обратно.', { event: 'order_problem', link: '/admin/orders/100001' });
      expect(names(await letters(alert))).toEqual(['first']);
      const staff = app.get(StaffMailService);
      const again = { title: 'Новая премиум-заявка № 7', body: 'Контакты и состав капсулы — в заявке.', link: '/admin/premium/7' };
      // Две подряд в одну миллисекунду — тоже две
      expect(names(await letters(() => Promise.all([1, 2].map(() => staff.send('premium', 'premium.lead_message', { 'lead.name': 'Анна', 'lead.no': '№ 7', text: 'Здравствуйте', adminUrl: 'x' }, again)))))).toEqual(['first', 'first']);
      down = false;
      const sent = await letters(() => sweepIn(80 * SEC));
      expect(names(sent)).toEqual(['second', 'second', 'second']);
      expect(subjects(sent).sort()).toEqual(['Не вручён: заказ 100001-1', again.title, again.title]);
      expect(sent.map((m) => m.text).join()).not.toMatch(/Анна|Здравствуйте/);
      expect(await letters(() => sweepIn(3 * MIN))).toEqual([]);
    });

    it('письмо второму не приняли — досылаем только ему', async () => {
      await hire('first', 'support');
      await hire('second', 'support');
      await apply();
      const mail = app.get(MailTemplatesService);
      const later = mail.later.bind(mail);
      let down = true;
      vi.spyOn(mail, 'later').mockImplementation(async (key, to, vars, opts) => (down && to === 'second@staff.ru' ? false : later(key, to, vars, opts)));
      expect(names(await letters(() => sweepIn(15 * SEC)))).toEqual(['first']);
      expect((await prisma.staffSignal.findFirstOrThrow()).sentAt).toBeNull();
      down = false;
      expect(names(await letters(() => sweepIn(80 * SEC)))).toEqual(['second']);
      expect(await letters(() => sweepIn(3 * MIN))).toEqual([]);
    });

    it('сбой в одном разделе остальным не мешает, но задача считается упавшей', async () => {
      await hire('owner', 'owner');
      await apply();
      vi.spyOn(prisma.review, 'aggregate').mockRejectedValue(new Error('сбой') as never);
      const sent = await letters(() => expect(sweepIn(15 * SEC)).rejects.toThrow('сбой'));
      expect(names(sent)).toEqual(['owner']);
    });
  });

  describe('реквизиты и вопросы стилисту', () => {
    const details = { legalName: 'ООО Тест', inn: '7707083893', account: '40702810900000012345', bik: '044525225' };

    it('реквизиты на проверке: письмо с просьбой позвонить поставщику, без счёта, БИК и ИНН; каждая новая заявка — новое письмо', async () => {
      const admin = await makeUser(app, 'admin@example.ru', 'admin');
      const s = await makeSupplier(app, admin, 'a@sup.ru', '7707083893');
      const proof = await withCode(app, 'a@sup.ru');
      await hire('support', 'support');
      await hire('moderator', 'moderator');
      await sweepIn(0);
      const save = async (account: string) => (await s.agent.put('/api/supplier/payouts/details').set('Origin', ORIGIN).send({ ...details, account, ...proof() }).expect(200)).body.request.id as string;
      const id = await save(details.account);
      let sent = (await letters(() => sweepIn(15 * SEC))).filter((m) => /реквизиты/.test(m.subject));
      expect(names(sent)).toEqual(['admin', 'support']);
      expect(subjects(sent)[0]).toBe('Поставщик прислал реквизиты: ООО a@sup. ru');
      expect(sent[0]!.text).toMatch(/выплат нет/);
      await admin.post(`/api/admin/payouts/requests/${id}/approve`).set('Origin', ORIGIN).send({ accountId: 'acc-1' }).expect(200);
      const next = await save('40702810900000054321');
      await prisma.payoutRequest.update({ where: { id: next }, data: { createdAt: new Date(Date.now() + 20 * SEC) } });
      sent = (await letters(() => sweepIn(40 * SEC))).filter((m) => m.to === 'support@staff.ru');
      expect(subjects(sent)).toEqual(['Поставщик меняет реквизиты: ООО a@sup. ru']);
      expect(sent[0]!.text).toMatch(/до вашего решения платим на прежний счёт/);
      expect(sent[0]!.text).toMatch(/позвоните поставщику по телефону, который знали раньше/);
      expect(sent[0]!.text).not.toMatch(/выплат нет|скрыты с витрины/);
      expect(sent[0]!.text).toContain(`${config.webOrigin}/admin/suppliers/${s.supplierId}`);
      for (const secret of [details.account, details.bik, details.inn, '2345', '4321']) expect(sent[0]!.text).not.toContain(secret);
    });

    it('вопрос стилисту получает стилист и владелец, текста вопроса в письме нет', async () => {
      await team();
      const buyer = await prisma.user.create({ data: { email: 'buyer@example.ru', passwordHash: '-' } });
      await prisma.stylistRequest.create({ data: { userId: buyer.id, question: 'Что надеть к моему цветотипу?', sharePhotos: false } });
      const sent = await letters(() => sweepIn(15 * SEC));
      expect(names(sent)).toEqual(['owner', 'stylist']);
      expect(subjects(sent)[0]).toBe('Новый вопрос стилисту');
      expect(sent[0]!.text).not.toMatch(/цветотип|buyer@/);
    });
  });

  describe('модерация — сводкой', () => {
    beforeEach(() => hire('moderator', 'moderator'));

    it('импорт на 300 товаров — одно письмо, когда поток стих; следующее не раньше чем через час', async () => {
      const a = await supplier('ООО Альфа');
      const b = await supplier('ООО Бета');
      await products(a.id, 298);
      const [id] = await products(b.id, 1, { moderationStatus: 'published' });
      await prisma.productRevision.createMany({ data: [{ productId: id!, data: {} }] });
      expect(await letters(() => sweepIn(90 * SEC))).toEqual([]);
      const sent = await letters(() => sweepIn(3 * MIN));
      expect(subjects(sent)).toEqual(['Новое на модерации: 298 товаров и 1 правка']);
      expect(sent[0]!.text).toMatch(/ООО Альфа: 298 товаров\nООО Бета: 1 правка\n\nВсего в очереди: 299, из них дольше 24 часов — 0\./);
      await products(b.id, 2, { submittedAt: new Date(Date.now() + 5 * MIN) });
      expect(await letters(() => sweepIn(50 * MIN))).toEqual([]);
      expect(subjects(await letters(() => sweepIn(64 * MIN)))).toEqual(['Новое на модерации: 2 товара']);
    });

    it('поток не стихает — письмо всё равно уходит через 15 минут', async () => {
      const a = await supplier('ООО Альфа');
      const at = (m: number) => new Date(Date.now() + m * MIN);
      for (let m = 0; m <= 16; m++) await products(a.id, 1, { submittedAt: at(m) });
      expect(await letters(() => sweepIn(14 * MIN + 30 * SEC))).toEqual([]);
      expect(subjects(await letters(() => sweepIn(15 * MIN + 30 * SEC)))).toEqual(['Новое на модерации: 16 товаров']);
    });

    it('одобрили до письма — письма нет; правка снятого с витрины товара не считается; только правки — ссылка сразу на них', async () => {
      const a = await supplier('ООО Альфа');
      const ids = await products(a.id, 2);
      await prisma.product.updateMany({ where: { id: { in: ids } }, data: { moderationStatus: 'published' } });
      const [hidden] = await products(a.id, 1, { moderationStatus: 'rejected' });
      await prisma.productRevision.create({ data: { productId: hidden!, data: {} } });
      expect(await letters(() => sweepIn(3 * MIN))).toEqual([]);
      await prisma.productRevision.create({ data: { productId: ids[0]!, data: {} } });
      const sent = await letters(() => sweepIn(3 * MIN));
      expect(subjects(sent)).toEqual(['Новое на модерации: 1 правка']);
      expect(sent[0]!.text).toContain('/admin/moderation?tab=revisions');
    });

    it('материалы журнала и отзывы — тоже сводкой, без текста отзыва', async () => {
      const a = await supplier('ООО Альфа');
      const [productId] = await products(a.id, 1, { moderationStatus: 'published', submittedAt: new Date(Date.now() - 2 * DAY) });
      await prisma.article.create({ data: { supplierId: a.id, slug: 'x', title: 'Ткани', status: 'pending', submittedAt: new Date() } });
      await prisma.collection.create({ data: { supplierId: a.id, slug: 'y', title: 'Лето', status: 'pending', submittedAt: new Date() } });
      const buyer = await prisma.user.create({ data: { email: 'buyer@example.ru', passwordHash: '-' } });
      await prisma.review.create({ data: { productId: productId!, userId: buyer.id, authorName: 'Мария', rating: 5, fit: 'true_to_size', text: 'Мягкая ткань' } });
      const sent = await letters(() => sweepIn(3 * MIN));
      expect(subjects(sent)).toEqual(['Новые материалы журнала на модерации: 2', 'Новые отзывы на модерации: 1']);
      expect(sent[1]!.text).not.toMatch(/Мария|Мягкая/);
      expect(sent[1]!.text).toContain(`${config.webOrigin}/admin/reviews`);
    });
  });

  it('возвраты: новая заявка, спор и отказ платёжного сервиса — сотрудникам с заказами, без слов покупателя', async () => {
    const shop = await makeShop(app);
    await hire('support', 'support');
    await hire('moderator', 'moderator');
    await hire('muted', 'support').then((u) => prisma.staffNotificationSetting.create({ data: { userId: u.id, mutedEvents: ['return_new'] } }));
    const o = await shop.paid();
    await prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - DAY), handedOverAt: new Date(Date.now() - 4 * DAY) } });
    const secret = 'Звоните Марии, +7 900 000-55-55';
    const post = (who: Agent, path: string, body: object) => who.post(`/api${path}`).set('Origin', ORIGIN).send(body).expect(200);
    const staff = (list: Awaited<ReturnType<typeof letters>>) => list.filter((m) => m.to.endsWith('@staff.ru') || m.to === 'admin@example.ru' || m.to === 'alerts@example.ru');

    let sent = staff(await letters(() => post(shop.buyer, `/orders/${o.number}/shipments/1/return`, { kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: secret })));
    expect(names(sent)).toEqual(['admin', 'support']);
    expect(subjects(sent)[0]).toBe(`Новая заявка на возврат: заказ ${o.number}-1`);
    expect(sent[0]!.text).toContain(`${config.webOrigin}/admin/orders/${o.number}\n`);
    expect(sent[0]!.text).not.toMatch(/Мари|55-55/);

    const { id } = await prisma.returnRequest.findFirstOrThrow();
    await post(shop.supA.agent, `/supplier/returns/${id}/reject`, { reason: 'Есть следы носки' });
    sent = staff(await letters(() => post(shop.buyer, `/orders/${o.number}/returns/${id}/appeal`, { reason: secret })));
    expect(names(sent)).toEqual(['admin', 'muted', 'support']);
    expect(subjects(sent)[0]).toBe(`Возврат по заказу ${o.number}-1 ждёт вашего решения`);
    expect(sent[0]!.text).toMatch(/Покупатель не согласен с отказом — его слова в карточке заказа\.\nНе подошла[^\n]*К возврату/);
    expect(sent[0]!.text).not.toMatch(/Мари|55-55/);

    vi.spyOn(app.get(OrdersService).payments, 'createRefund').mockRejectedValue(new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Недостаточно денег'));
    sent = staff(await letters(() => shop.admin.post(`/api/admin/orders/${o.number}/returns/${id}/refund`).set('Origin', ORIGIN).send({}).expect(502)));
    expect(names(sent)).toEqual(['admin', 'muted', 'support']);
    expect(sent[0]!.text).toMatch(/Деньги покупателю не ушли, его заявка снова открыта/);
    expect(sent[0]!.text).toContain(`${config.webOrigin}/admin/orders/${o.number}\n`);
    expect(sent[0]!.text).not.toMatch(/Мари|55-55/);
  });

  it('кабинет поставщика закрыт: о новой заявке не пишем, через минуту придёт письмо о решении', async () => {
    const shop = await makeShop(app);
    const o = await shop.paid();
    await prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - DAY), handedOverAt: new Date(Date.now() - 4 * DAY) } });
    await prisma.supplier.update({ where: { id: shop.supA.supplierId }, data: { status: 'blocked' } });
    const mine = async (run: () => PromiseLike<unknown>) => subjects((await letters(run)).filter((m) => m.to === 'admin@example.ru'));
    expect(await mine(() => shop.buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200))).toEqual([]);
    expect(await mine(() => app.get(ReturnsService).sweep())).toEqual([`Возврат по заказу ${o.number}-1 ждёт вашего решения`]);
  });

  it('технические сообщения — по-прежнему только на ALERT_EMAIL', async () => {
    await team();
    expect(names(await letters(() => app.get(AlertService).send('Ошибка обработки вебхука', 'подробности')))).toEqual(['alerts']);
  });

  describe('счётчики в меню', () => {
    const KEYS: Record<StaffRole, string[]> = {
      owner: ['orders', 'applications', 'moderation', 'content', 'reviews', 'stylist', 'premium', 'promotions', 'payouts'],
      support: ['orders', 'applications', 'premium', 'payouts'],
      moderator: ['applications', 'moderation', 'content', 'reviews', 'promotions'],
      editor: ['moderation', 'content', 'reviews', 'promotions'],
      stylist: ['stylist'],
    };

    it('каждой роли — только свои разделы; покупателю 403, гостю 401, владельцу без обязательного входа по коду — тоже нет', async () => {
      for (const role of Object.keys(KEYS) as StaffRole[]) {
        const { body } = await (await signIn(role)).get('/api/admin/badges').expect(200);
        expect(Object.keys(body).sort(), role).toEqual([...KEYS[role]].sort());
      }
      expect((await (await makeUser(app, 'buyer@example.ru')).get('/api/admin/badges')).status).toBe(403);
      expect((await agent(app).get('/api/admin/badges')).status).toBe(401);
      const bare = await makeUser(app, 'bare@example.ru', 'admin', { twofa: false });
      expect((await bare.get('/api/admin/badges')).body.code).toBe('twofa_setup_required');
    });

    it('числа — те же, что показывают разделы и главная; после решения fresh=1 отдаёт новое число мимо кэша', async () => {
      const shop = await makeShop(app);
      const { admin } = shop;
      await apply();
      const rejected = await apply({ email: 'other@sup.ru', inn: '7736050003' });
      await prisma.supplierApplication.update({ where: { id: rejected }, data: { status: 'rejected' } });
      await products(shop.supA.supplierId, 3);
      const [live, hidden] = [(await products(shop.supA.supplierId, 1, { moderationStatus: 'published' }))[0]!, (await products(shop.supA.supplierId, 1, { moderationStatus: 'rejected' }))[0]!];
      await prisma.productRevision.createMany({ data: [live, hidden].map((productId) => ({ productId, data: {} })) });
      await prisma.article.create({ data: { supplierId: shop.supA.supplierId, slug: 'x', title: 'Ткани', status: 'pending', submittedAt: new Date() } });
      const buyer = await prisma.user.findUniqueOrThrow({ where: { email: 'buyer@example.ru' } });
      await prisma.review.create({ data: { productId: live, userId: buyer.id, authorName: 'Мария', rating: 5, fit: 'true_to_size', text: 'Мягкая ткань' } });
      await prisma.stylistRequest.create({ data: { userId: buyer.id, question: 'Какой цвет выбрать?', sharePhotos: false } });
      await prisma.payoutRequest.create({ data: { supplierId: shop.supB.supplierId, legalName: 'ООО Б', inn: '7736050003', account: '40702810900000012345', bik: '044525225' } });
      const o = await shop.paid();
      await prisma.shipment.update({ where: { id: o.id }, data: { status: 'lost' } });
      const week = { applyFrom: new Date(), applyTo: new Date(Date.now() + DAY), startsAt: new Date(Date.now() + 2 * DAY), endsAt: new Date(Date.now() + 9 * DAY) };
      await prisma.promotion.create({
        data: { name: 'Неделя хирурга', slug: 'week', badge: 'Неделя', minDiscountPct: 10, commissionBp: 800, ...week, products: { create: [{ productId: live, supplierId: shop.supA.supplierId, discountPct: 10 }] } },
      });

      const badges = async (fresh = '') => (await admin.get(`/api/admin/badges${fresh}`).expect(200)).body;
      const all = await badges('?fresh=1');
      const get = async (path: string) => (await admin.get(`/api/admin/${path}`).expect(200)).body;
      const moderation = await get('moderation');
      expect(all).toMatchObject({
        orders: (await get('orders?status=problem')).length,
        applications: (await get('applications')).filter((a: { status: string }) => a.status === 'new').length,
        moderation: moderation.counts.new + moderation.counts.revisions,
        content: (await get('content')).counts.pending,
        reviews: (await get('reviews')).counts.pending,
        stylist: (await get('stylist')).length,
        promotions: (await get('promotions/applications')).length,
        payouts: (await get('payouts')).filter((s: { request: object | null }) => s.request).length,
      });
      expect(all).toEqual({ orders: 1, applications: 1, moderation: 4, content: 1, reviews: 1, stylist: 1, premium: 0, promotions: 1, payouts: 1 });
      expect((await get('dashboard?refresh=1')).queues).toMatchObject({ problemOrders: 1, applications: 1, moderationProducts: 4, moderationContent: 1, moderationReviews: 1, stylist: 1, payouts: 1, promotions: 1 });

      // Заблокированному выплаты не подключают: он не висит в очереди, а вернут доступ — появится снова
      const payouts = async (status: 'blocked' | 'active') => {
        await prisma.supplier.update({ where: { id: shop.supB.supplierId }, data: { status } });
        return [(await badges('?fresh=1')).payouts, (await get('suppliers?filter=in_review')).items.length];
      };
      expect([await payouts('blocked'), await payouts('active')]).toEqual([[0, 0], [1, 1]]);

      await prisma.supplierApplication.updateMany({ data: { status: 'rejected' } });
      expect((await badges()).applications).toBe(1);
      expect((await badges('?fresh=1')).applications).toBe(0);
      expect((await badges()).applications).toBe(0);
    });
  });

  describe('настройки', () => {
    const PATH = '/api/admin/notifications/settings';
    const put = (who: Agent, mutedEvents: unknown) => who.put(PATH).set('Origin', ORIGIN).send({ mutedEvents });

    it('сотрудник видит и выключает события только своих разделов; выключенное письмо не приходит', async () => {
      const moderator = await signIn('moderator');
      const st = (await moderator.get(PATH).expect(200)).body;
      expect(st).toMatchObject({ email: 'moderator@example.ru', mutedEvents: [] });
      expect(st.events.map((e: { id: string }) => e.id)).toEqual(['application', 'moderation', 'content', 'review']);
      expect(st.events[0].label).toBe(STAFF_EVENTS.application.label);
      expect((await put(moderator, ['application', 'application']).expect(200)).body.mutedEvents).toEqual(['application']);
      await apply();
      expect(names((await letters(() => sweepIn(15 * SEC))))).toEqual(['alerts']);
      expect((await put(moderator, ['requisites'])).status).toBe(400);
      expect((await put(moderator, ['что-то'])).status).toBe(400);
      expect((await moderator.get(PATH)).body.mutedEvents).toEqual(['application']);
      expect(await prisma.auditLog.count({ where: { action: 'staff.notifications' } })).toBe(1);
      expect((await (await makeUser(app, 'buyer@example.ru')).get(PATH)).status).toBe(403);
      expect((await agent(app).get(PATH)).status).toBe(401);
    });

    it('доступ отозвали — настройки стёрты; роль «Стилист» назначается уже работающему сотруднику', async () => {
      const owner = await makeUser(app, 'admin@example.ru', 'admin');
      const u = await hire('support', 'support');
      await prisma.staffNotificationSetting.create({ data: { userId: u.id, mutedEvents: ['application'] } });
      await owner.put(`/api/admin/system/staff/${u.id}`).set('Origin', ORIGIN).send({ staffRole: 'stylist' }).expect(200);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).staffRole).toBe('stylist');
      await owner.post(`/api/admin/system/staff/${u.id}/revoke`).set('Origin', ORIGIN).send({}).expect(200);
      expect(await prisma.staffNotificationSetting.count()).toBe(0);
    });
  });
});
