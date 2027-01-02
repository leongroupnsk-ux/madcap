import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { AuditService } from '../src/common/audit.service';
import { RedisService } from '../src/common/redis.service';
import { ORIGIN, PASSWORD, agent, bootApp, makeUser, mails, nextCode, withCode, type Agent } from './helpers';
import { makeShop } from './shop';

/** Смена реквизитов выплат (И4): пароль и код, заявка вместо замены, платим только на проверенный счёт. */
let app: INestApplication;
let t: Awaited<ReturnType<typeof makeShop>>;
let proof: () => { password: string; code: string };
let A: string;

const OLD = { legalName: 'ООО Тест', inn: '7707083893', account: '40702810900000011111', bik: '044525225' };
const NEW = { ...OLD, account: '40702810900000022222' };
const THIRD = { ...OLD, account: '40702810900000033333' };

const call = (a: Agent, method: 'post' | 'put', path: string, body: object = {}) => a[method](`/api${path}`).set('Origin', ORIGIN).send(body);
const save = (details: object, extra: object = proof(), a = t.supA.agent) => call(a, 'put', '/supplier/payouts/details', { ...details, ...extra });
const sent = async (details: object) => (await save(details).expect(200)).body.request.id as string;
const cabinet = async () => (await t.supA.agent.get('/api/supplier/payouts').expect(200)).body;
const withdraw = (id: string, a = t.supA.agent) => call(a, 'post', `/supplier/payouts/requests/${id}/withdraw`);
const approve = (id: string, accountId = 'acc-0', a = t.admin) => call(a, 'post', `/admin/payouts/requests/${id}/approve`, { accountId });
const reject = (id: string, reason = 'Счёт открыт на другую организацию', a = t.admin) => call(a, 'post', `/admin/payouts/requests/${id}/reject`, { reason });
const supplier = () => t.prisma.supplier.findUniqueOrThrow({ where: { id: A } });
const requests = async () => (await t.prisma.payoutRequest.findMany({ where: { supplierId: A }, orderBy: { createdAt: 'asc' } })).map((r) => [r.account.slice(-4), r.status]);
const onSale = async () => (await agent(app).get('/api/catalog/products?q=Костюм').expect(200)).body.items.some((i: { title: string }) => i.title === 'Костюм');
const actions = async () => (await t.prisma.auditLog.findMany({ where: { entityId: A, action: { startsWith: 'supplier.payout' } }, orderBy: { at: 'asc' } })).map((l) => l.action);

/** Поставщик, которому ещё никогда не платили */
const newcomer = () => t.prisma.supplier.update({ where: { id: A }, data: { payoutStatus: 'not_connected', yookassaAccountId: null, payoutLegalName: null, payoutInn: null, payoutAccount: null, payoutBik: null } });
/** Доставленный заказ аварийного режима и собранный по нему реестр */
const registry = async () => {
  await call(t.admin, 'put', '/admin/payouts/registry/mode', { mode: 'registry', reason: 'Сплит недоступен' }).expect(200);
  const o = await t.paid();
  await t.prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date() } });
  return o;
};
const overview = async () => (await t.admin.get('/api/admin/payouts/registry').expect(200)).body;
const formed = async () => (await call(t.admin, 'post', '/admin/payouts/registry').expect(201)).body.registries[0].id as string;
const csv = async (id: string) => (await t.admin.get(`/api/admin/payouts/registry/${id}/csv`).expect(200)).text;

beforeAll(async () => {
  app = await bootApp();
});
afterAll(() => app.close());
beforeEach(async () => {
  t = await makeShop(app);
  A = t.supA.supplierId;
  proof = await withCode(app, 'a@sup.ru');
  await t.prisma.supplier.update({ where: { id: A }, data: { payoutLegalName: OLD.legalName, payoutInn: OLD.inn, payoutAccount: OLD.account, payoutBik: OLD.bik } });
});

describe('приёмка', () => {
  it('реестр не платит на непроверенный счёт: до решения — на прежний, после одобрения — на новый, товары всё время на витрине', async () => {
    await registry();
    expect(await onSale()).toBe(true);
    const id = await sent(NEW);

    expect(await onSale()).toBe(true);
    expect(await supplier()).toMatchObject({ payoutStatus: 'active', payoutAccount: OLD.account, yookassaAccountId: 'acc-0' });
    expect((await overview()).pending.suppliers[0]).toMatchObject({ problem: null, note: 'Реквизиты меняются: пока платим на прежний счёт', details: { account: '•••• 1111' } });
    const reg = await formed();
    const before = await csv(reg);
    expect(before).toContain(OLD.account);
    expect(before).not.toContain(NEW.account);
    expect((await overview()).registries[0]).toMatchObject({ problem: null, notes: ['Реквизиты меняются, пока платим на прежний счёт: ООО a@sup.ru.'] });
    // Новые заказы принимаем как обычно
    await t.paid();

    await approve(id).expect(200);
    expect(await supplier()).toMatchObject({ payoutStatus: 'active', payoutAccount: NEW.account, yookassaAccountId: 'acc-0' });
    expect((await overview()).registries[0].notes).toEqual(['Реквизиты сменились после того, как файл скачали: ООО a@sup.ru. Если платёжки ещё не ушли в банк, скачайте файл заново.']);
    const after = await csv(reg);
    expect(after).toContain(NEW.account);
    expect(after).not.toContain(OLD.account);
    expect((await overview()).registries[0].notes).toEqual([]);
    expect(await onSale()).toBe(true);
  });

  it('отклонили — остаётся прежний счёт, причину видно в кабинете до следующей заявки', async () => {
    await registry();
    const id = await sent(NEW);
    await reject(id).expect(200);
    expect(await supplier()).toMatchObject({ payoutStatus: 'active', payoutAccount: OLD.account });
    expect(await csv(await formed())).toContain(OLD.account);
    expect(await cabinet()).toMatchObject({ payoutStatus: 'active', details: { account: '•••• 1111' }, request: null, rejected: { account: '•••• 2222', reason: 'Счёт открыт на другую организацию' } });
    await sent(THIRD);
    expect(await cabinet()).toMatchObject({ request: { account: '•••• 3333' }, rejected: null });
  });

  it('файл оплаченного реестра показывает счёт, на который заплатили, даже если поставщик его потом сменил', async () => {
    await registry();
    const reg = await formed();
    await csv(reg);
    await call(t.admin, 'post', `/admin/payouts/registry/${reg}/paid`).expect(200);
    await approve(await sent(NEW)).expect(200);
    expect(await csv(reg)).toContain(OLD.account);
    expect((await overview()).registries[0]).toMatchObject({ problem: null, notes: [] });
  });

  it('журнал помнит, на какой счёт был каждый скачанный файл', async () => {
    await registry();
    const reg = await formed();
    await csv(reg);
    await approve(await sent(NEW)).expect(200);
    await csv(reg);
    const log = await t.prisma.auditLog.findMany({ where: { action: 'payouts.registry.export' }, orderBy: { at: 'asc' } });
    const number = (await overview()).registries[0].number;
    expect(log.map((l) => l.data)).toEqual(['•••• 1111', '•••• 2222'].map((account) => ({ number, accounts: { 'ООО Тест, ИНН 7707083893': account } })));
  });
});

describe('пароль и код', () => {
  it('без кода входа заявку не отправить: отдельный ответ, по которому экран ведёт в настройки', async () => {
    await t.prisma.user.update({ where: { email: 'a@sup.ru' }, data: { totpEnabledAt: null, totpSecret: null } });
    const res = await save(NEW, { password: PASSWORD, code: '123456' });
    expect([res.status, res.body.code]).toEqual([403, 'twofa_needed']);
    expect(res.body.message).toContain('«Безопасность»');
    expect((await cabinet()).codeOn).toBe(false);
    expect(await requests()).toEqual([]);
  });

  it('неверный пароль и неверный код — один и тот же ответ; пустые поля — ошибки у полей; код с пробелом подходит', async () => {
    const wrongPassword = await save(NEW, { ...proof(), password: 'not-my-password' });
    const wrongCode = await save(NEW, { ...proof(), code: '000000' });
    expect([wrongPassword.status, wrongPassword.body.code]).toEqual([400, 'step_up_failed']);
    expect({ ...wrongCode.body, path: 0, timestamp: 0 }).toEqual({ ...wrongPassword.body, path: 0, timestamp: 0 });
    expect((await save(NEW, {})).body.errors).toMatchObject({ password: expect.any(String), code: expect.any(String) });
    expect((await save(NEW, { ...proof(), code: '12' })).body.errors).toEqual({ code: 'Введите 6 цифр из приложения' });
    expect(await requests()).toEqual([]);
    expect(await actions()).toEqual([]);
    const { password, code } = proof();
    await save(NEW, { password, code: `${code.slice(0, 3)} ${code.slice(3)}` }).expect(200);
  });

  it('код принимаем один раз: тот, что ввели при входе или с прошлой заявкой, счёт не меняет', async () => {
    const { password, code } = proof();
    await call(agent(app), 'post', '/auth/login', { email: 'a@sup.ru', password, totp: code }).expect(200);
    const res = await save(NEW, { password, code });
    expect([res.status, res.body.code]).toEqual([400, 'step_up_failed']);
    expect(await requests()).toEqual([]);
    const fresh = proof();
    await save(NEW, fresh).expect(200);
    expect((await save(THIRD, fresh)).status).toBe(400);
    // Неверный пароль код не тратит
    const last = proof();
    expect((await save(THIRD, { ...last, password: 'x' })).status).toBe(400);
    await save(THIRD, last).expect(200);
  });

  it('попытки ограничены: после пяти неверных не подходит и правильный код, а удачная обнуляет счёт', async () => {
    for (let i = 0; i < 4; i++) expect((await save(NEW, { ...proof(), password: 'x' })).status).toBe(400);
    await save(NEW).expect(200);
    for (let i = 0; i < 5; i++) expect((await save(THIRD, { ...proof(), password: 'x' })).status).toBe(400);
    expect((await save(THIRD)).status).toBe(429);
    expect(await requests()).toEqual([['2222', 'pending']]);
    // У другого человека свой счёт попыток
    const proofB = await withCode(app, 'b@sup.ru');
    await save(THIRD, proofB(), t.supB.agent).expect(200);
  });

  it('первые реквизиты — тоже с паролем и кодом: до проверки товаров нет на витрине, реестр не платит, после — всё открывается', async () => {
    await registry();
    await newcomer();
    expect((await save(NEW, { ...proof(), password: 'x' })).status).toBe(400);
    expect(await cabinet()).toMatchObject({ payoutStatus: 'not_connected', request: null });
    const id = await sent(NEW);
    expect(await cabinet()).toMatchObject({ payoutStatus: 'in_review', details: null, request: { account: '•••• 2222', author: 'a@sup.ru' } });
    expect((await overview()).pending.suppliers[0]).toMatchObject({ problem: 'Реквизиты на проверке', note: null, details: null });
    expect((await call(t.admin, 'post', '/admin/payouts/registry')).status).toBe(400);
    expect(await onSale()).toBe(false);

    await approve(id, 'acc-first').expect(200);
    expect(await supplier()).toMatchObject({ payoutStatus: 'active', payoutAccount: NEW.account, yookassaAccountId: 'acc-first' });
    expect(await onSale()).toBe(true);
    expect(await csv(await formed())).toContain(NEW.account);
  });

  it('первую заявку отклонили или отозвали — выплаты снова «не подключены»', async () => {
    await newcomer();
    await reject(await sent(NEW)).expect(200);
    expect(await cabinet()).toMatchObject({ payoutStatus: 'not_connected', request: null, rejected: { account: '•••• 2222' } });
    await withdraw(await sent(NEW)).expect(200);
    expect(await cabinet()).toMatchObject({ payoutStatus: 'not_connected', request: null, rejected: null });
  });
});

describe('заявка', () => {
  it('даты совпали с прежней, отклонённой: в кабинете видна та, что ждёт', async () => {
    const createdAt = new Date();
    const pending = { ...NEW, supplierId: A, createdAt };
    const rejected = { ...THIRD, supplierId: A, createdAt, status: 'rejected' as const, decidedAt: createdAt, reason: 'Другая организация' };
    for (const pair of [[pending, rejected], [rejected, pending]]) {
      await t.prisma.payoutRequest.deleteMany();
      for (const data of pair) await t.prisma.payoutRequest.create({ data });
      expect(await cabinet()).toMatchObject({ request: { account: '•••• 2222' }, rejected: null });
    }
  });

  it('ничего не изменилось — заявки и писем нет; новая заявка сменяет прежнюю, отзыв оставляет всё как было', async () => {
    const from = mails(app).length;
    expect((await save(OLD)).body.message).toBe('Ничего не изменилось: эти реквизиты уже действуют.');
    expect(await requests()).toEqual([]);
    const first = await sent(NEW);
    expect((await save(NEW)).body.message).toBe('Ничего не изменилось: эти реквизиты уже на проверке.');
    expect((await save(OLD)).body.message).toBe('Ничего не изменилось: эти реквизиты уже действуют. Чтобы остаться на них, отзовите заявку.');
    const second = await sent(THIRD);
    expect(await requests()).toEqual([['2222', 'withdrawn'], ['3333', 'pending']]);
    expect((await withdraw(first)).status).toBe(409);
    expect((await withdraw(second).expect(200)).body).toMatchObject({ payoutStatus: 'active', request: null, details: { account: '•••• 1111' } });
    expect((await withdraw(second)).status).toBe(409);
    expect(await actions()).toEqual(['supplier.payout_details', 'supplier.payout_details', 'supplier.payout_details.withdraw']);
    expect(t.mailsTo('a@sup.ru', from)).toHaveLength(3);
  });

  it('письма и колокольчик — всем владельцам: отправлена, сменена, проверена, не принята, отозвана; полного номера счёта нет нигде', async () => {
    const owner = await t.prisma.user.create({ data: { email: 'second@sup.ru', passwordHash: '-', role: 'supplier_staff', emailVerifiedAt: new Date() } });
    const manager = await t.prisma.user.create({ data: { email: 'manager@sup.ru', passwordHash: '-', role: 'supplier_staff', emailVerifiedAt: new Date() } });
    await t.prisma.supplierMember.createMany({ data: [{ supplierId: A, userId: owner.id, role: 'owner' }, { supplierId: A, userId: manager.id, role: 'catalog' }] });
    const letter = async (act: () => Promise<unknown>) => {
      const from = mails(app).length;
      await act();
      const [[mine, ...more], others] = [t.mailsTo('a@sup.ru', from), t.mailsTo('second@sup.ru', from)];
      expect(more).toEqual([]);
      expect(others.map((m) => m.text)).toEqual([mine!.text]);
      expect(t.mailsTo('manager@sup.ru', from)).toEqual([]);
      const bell = await t.prisma.notification.findFirstOrThrow({ where: { supplierId: A, userId: owner.id }, orderBy: { createdAt: 'desc' } });
      expect(`${mine!.subject} ${mine!.text} ${bell.title} ${bell.body}`).not.toMatch(/\d{20}/);
      expect(bell.link).toBe('/supplier/payouts');
      return { subject: mine!.subject, text: mine!.text, bell };
    };

    let first = '';
    const asked = await letter(async () => (first = await sent(NEW)));
    expect(asked.subject).toMatch(/^Новые реквизиты выплат «ООО a@sup\.ru» на проверке/);
    expect(asked.text).toContain('Счёт: •••• 2222. Отправитель: a@sup.ru.');
    expect(asked.text).toContain('выплаты идут на прежний счёт •••• 1111, с товарами и заказами ничего не меняется');
    expect(asked.text).toContain('Если это сделали не вы, отзовите заявку');
    expect(asked.text).toContain('/supplier/payouts');
    expect(asked.bell.title).toBe('Новые реквизиты выплат на проверке');
    expect(asked.bell.body).toContain('отзовите заявку, смените пароль');

    let second = '';
    expect((await letter(async () => (second = await sent(THIRD)))).text).toContain('Прежняя заявка, на счёт •••• 2222, отозвана.');
    const no = await letter(() => reject(second, 'Счёт другой организации').expect(200));
    expect(no.subject).toMatch(/^Реквизиты выплат не приняты/);
    expect(no.text).toContain('Причина: Счёт другой организации');
    expect(no.text).toContain('Сейчас выплаты идут на прежний счёт •••• 1111');
    expect(no.bell.body).toBe('Счёт •••• 3333. Причина: Счёт другой организации. Сейчас выплаты идут на прежний счёт •••• 1111, с товарами и заказами ничего не меняется. Исправленные реквизиты можно отправить в разделе «Выплаты».');

    expect((await letter(async () => withdraw(await t.prisma.payoutRequest.create({ data: { ...NEW, supplierId: A } }).then((r) => r.id)).expect(200))).subject).toMatch(/^Заявка на реквизиты выплат отозвана/);

    const again = await t.prisma.payoutRequest.create({ data: { ...NEW, supplierId: A } });
    const yes = await letter(() => approve(again.id).expect(200));
    expect(yes.subject).toMatch(/^Реквизиты выплат проверены/);
    expect(yes.text).toContain('Теперь выплаты идут на этот счёт. По заказам, которые оплатили раньше, деньги ещё могут прийти на прежний.');
    expect(first).not.toBe(second);
  });

  it('первая заявка: письмо честно говорит, что выплат пока нет и товары не видны', async () => {
    await newcomer();
    const from = mails(app).length;
    const id = await sent(NEW);
    expect(t.mailsTo('a@sup.ru', from)[0]!.text).toContain('Пока мы проверяем новые реквизиты, выплат нет, а товары не видны покупателям.');
    await approve(id).expect(200);
    expect(t.mailsTo('a@sup.ru', from)[1]!.text).toContain('Опубликованные товары, которые есть в наличии, видны покупателям.');
  });
});

describe('решение владельца площадки', () => {
  it('две заявки сразу: ждёт одна, вторая отозвана', async () => {
    const both = await Promise.all([save(NEW), save(THIRD, { password: PASSWORD, code: nextCode((await t.prisma.user.findUniqueOrThrow({ where: { email: 'a@sup.ru' } })).totpSecret!) })]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await requests()).map((r) => r[1]).sort()).toEqual(['pending', 'withdrawn']);
  });

  it('одобряют заявку, а поставщик в ту же секунду присылает новую: одобрить можно только ту, которую видели', async () => {
    for (let i = 0; i < 6; i++) {
      await t.prisma.payoutRequest.deleteMany();
      await t.prisma.supplier.update({ where: { id: A }, data: { payoutAccount: OLD.account } });
      await app.get(RedisService).client.flushdb();
      const id = await sent(NEW);
      const [ok, next] = await Promise.all([approve(id), save(THIRD)]);
      expect(next.status).toBe(200);
      if (ok.status === 200) {
        expect(await requests()).toEqual([['2222', 'approved'], ['3333', 'pending']]);
        expect((await supplier()).payoutAccount).toBe(NEW.account);
      } else {
        expect([ok.status, ok.body.message]).toEqual([409, 'Поставщик только что сменил реквизиты. Проверьте новые.']);
        expect(await requests()).toEqual([['2222', 'withdrawn'], ['3333', 'pending']]);
        expect((await supplier()).payoutAccount).toBe(OLD.account);
      }
    }
  });

  it('одобрить и отклонить сразу — проходит одно решение, письмо тоже одно', async () => {
    const id = await sent(NEW);
    const from = mails(app).length;
    const both = await Promise.all([approve(id), reject(id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.message).toBe('По этой заявке уже есть решение.');
    expect(t.mailsTo('a@sup.ru', from)).toHaveLength(1);
  });

  it('по заменённой и отозванной заявке решить нельзя, неизвестная — 404, причина отказа обязательна, вручную в обход заявки не подключить', async () => {
    const old = await sent(NEW);
    const now = await sent(THIRD);
    for (const act of [approve, (id: string) => reject(id)]) {
      const res = await act(old);
      expect([res.status, res.body.message]).toEqual([409, 'Поставщик только что сменил реквизиты. Проверьте новые.']);
    }
    expect((await reject(now, ' ')).status).toBe(400);
    expect((await approve(now, '')).status).toBe(400);
    expect((await call(t.admin, 'post', `/admin/payouts/${A}/activate`, { accountId: 'acc-x' })).status).toBe(409);
    await withdraw(now).expect(200);
    const late = await approve(now);
    expect([late.status, late.body.message]).toEqual([409, 'Поставщик только что отозвал эту заявку.']);
    expect((await approve(randomUUID())).status).toBe(404);
    expect(await supplier()).toMatchObject({ payoutAccount: OLD.account, yookassaAccountId: 'acc-0' });
    // Заявки нет — ID получателя по-прежнему вносят вручную
    await call(t.admin, 'post', `/admin/payouts/${A}/activate`, { accountId: 'acc-x' }).expect(200);
    expect(await supplier()).toMatchObject({ payoutStatus: 'active', payoutAccount: OLD.account, yookassaAccountId: 'acc-x' });
  });

  it('решение и запись в журнале — вместе: журнал не записался — счёт прежний, заявка ждёт', async () => {
    const id = await sent(NEW);
    const record = vi.spyOn(app.get(AuditService), 'record').mockRejectedValueOnce(new Error('сбой') as never);
    expect((await approve(id)).status).toBe(500);
    record.mockRestore();
    expect(await requests()).toEqual([['2222', 'pending']]);
    expect((await supplier()).payoutAccount).toBe(OLD.account);
  });

  it('полный номер счёта — только по запросу владельца площадки и с записью в журнале; в списках он скрыт', async () => {
    const id = await sent(NEW);
    const list = await t.admin.get('/api/admin/payouts').expect(200);
    expect(list.text).not.toMatch(/\d{20}/);
    expect(list.body[0]).toMatchObject({ id: A, phone: '+79991234567', details: { account: '•••• 1111' }, request: { id, account: '•••• 2222', author: 'a@sup.ru', changed: ['account'] } });
    const res = await call(t.admin, 'post', `/admin/payouts/requests/${id}/reveal`).expect(200);
    expect(res.body).toEqual({ account: NEW.account });
    expect(res.headers['cache-control']).toBe('no-store');
    const entry = await t.prisma.auditLog.findFirstOrThrow({ where: { action: 'supplier.payout_details.reveal' }, include: { actor: true } });
    expect([entry.actor!.email, (entry.data as Prisma.JsonObject).account]).toEqual(['admin@example.ru', '•••• 2222']);
    await withdraw(id).expect(200);
    expect((await call(t.admin, 'post', `/admin/payouts/requests/${id}/reveal`)).status).toBe(404);
    // Последние цифры те же, а счёт другой: проверяющий увидит, что он изменён
    await sent({ ...OLD, account: '40702810800000011111', bik: '044525974' });
    expect((await t.admin.get('/api/admin/payouts')).body[0].request).toMatchObject({ account: '•••• 1111', changed: ['account', 'bik'] });
  });

  it('заявка заблокированного не стоит в очереди, но решить по ней можно; письмо не зовёт в закрытый кабинет и не обещает выплат', async () => {
    const id = await sent(NEW);
    const queue = async () => (await t.admin.get('/api/admin/badges?fresh=1').expect(200)).body.payouts;
    expect(await queue()).toBe(1);
    await t.prisma.supplier.update({ where: { id: A }, data: { status: 'blocked' } });
    expect(await queue()).toBe(0);
    expect((await t.admin.get('/api/admin/suppliers?filter=in_review')).body.items).toEqual([]);
    const from = mails(app).length;
    await approve(id).expect(200);
    const [letter] = t.mailsTo('a@sup.ru', from);
    expect(letter!.text).toContain('Выплаты начнутся, когда мы откроем доступ.');
    expect(letter!.text).not.toContain('/supplier/payouts');
  });

  it('права: заявку шлёт и отзывает только владелец своего кабинета, решает только владелец площадки', async () => {
    const id = await sent(NEW);
    const support = await makeUser(app, 'support@example.ru', 'admin');
    await t.prisma.user.update({ where: { email: 'support@example.ru' }, data: { staffRole: 'support' } });
    for (const a of [support, t.supA.agent, t.buyer]) {
      for (const res of [await approve(id, 'acc-0', a), await reject(id, 'Причина', a), await call(a, 'post', `/admin/payouts/requests/${id}/reveal`)]) expect(res.status).toBe(403);
    }
    expect((await withdraw(id, t.supB.agent)).status).toBe(404);
    expect((await withdraw(id, t.buyer)).status).toBe(403);
    const user = await t.prisma.user.findUniqueOrThrow({ where: { email: 'a@sup.ru' } });
    await t.prisma.supplierMember.updateMany({ where: { userId: user.id }, data: { role: 'catalog' } });
    expect((await save(THIRD)).status).toBe(403);
    expect((await withdraw(id)).status).toBe(403);
    expect(await requests()).toEqual([['2222', 'pending']]);
  });
});
