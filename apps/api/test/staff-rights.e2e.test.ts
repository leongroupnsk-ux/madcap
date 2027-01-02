import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { STAFF_ROLES, type StaffRoleId } from '@aesculap/shared';
import * as argon2 from 'argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { ORIGIN, PASSWORD, agent, bootApp, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

const ROLES = Object.keys(STAFF_ROLES) as StaffRoleId[];

/**
 * Кому, кроме владельца площадки, открыт каждый адрес админки. Таблица написана руками и с кодом ничего не берёт:
 * новый адрес без строки здесь или смена роли в коде роняют тест, и права приходится решить осознанно.
 */
const RIGHTS: [StaffRoleId[], string[]][] = [
  // Меню и свои сигналы: каждый получает только относящееся к его роли
  [['moderator', 'editor', 'support', 'stylist'], ['GET admin/badges', 'GET admin/notifications/settings', 'PUT admin/notifications/settings']],
  // Счета и условия поставщиков, сотрудники, журнал, настройки, письма, документы — только владелец
  [[], [
    'POST admin/payouts/:supplierId/activate', 'POST admin/payouts/requests/:id/approve', 'POST admin/payouts/requests/:id/reject', 'POST admin/payouts/requests/:id/reveal',
    'PUT admin/suppliers/:id/requisites', 'PUT admin/suppliers/:id/terms', 'POST admin/suppliers/:id/members/:userId/reset-code',
    'GET admin/system/staff', 'POST admin/system/staff', 'PUT admin/system/staff/:id', 'POST admin/system/staff/:id/revoke', 'POST admin/users/:id/reset-code', 'GET admin/system/audit',
    'GET admin/system/settings', 'PUT admin/system/settings', 'GET admin/system/settings/security', 'PUT admin/system/settings/security', 'GET admin/system/settings/support', 'PUT admin/system/settings/support',
    'GET admin/system/mail-templates', 'GET admin/system/mail-templates/:key', 'PUT admin/system/mail-templates/:key', 'DELETE admin/system/mail-templates/:key',
    'POST admin/system/mail-templates/:key/preview', 'POST admin/system/mail-templates/:key/test',
    'GET admin/legal', 'GET admin/legal/:slug', 'POST admin/legal/:slug',
  ]],
  [['support'], [
    'GET admin/dashboard', 'GET admin/suppliers/:id/impact',
    'GET admin/users', 'GET admin/users/:id/export', 'POST admin/users/:id/block', 'POST admin/users/:id/unblock', 'POST admin/users/:id/delete',
    'GET admin/orders', 'GET admin/orders/reconcile', 'GET admin/orders/:number', 'PUT admin/orders/:number/recipient', 'POST admin/orders/:number/notes', 'POST admin/orders/:number/sync-payment',
    'POST admin/orders/:number/letters/:id/resend', 'POST admin/orders/:number/refunds/:id/retry', 'POST admin/orders/:number/refunds/:id/resolve',
    'POST admin/orders/:number/returns/:id/approve', 'POST admin/orders/:number/returns/:id/reject', 'POST admin/orders/:number/returns/:id/refund',
    'PUT admin/orders/:number/shipments/:no/address', 'POST admin/orders/:number/shipments/:no/cancel', 'POST admin/orders/:number/shipments/:no/refund',
    'POST admin/orders/:number/shipments/:no/refresh', 'POST admin/orders/:number/shipments/:no/partial-settled',
    'GET admin/payouts', 'GET admin/payouts/registry', 'POST admin/payouts/registry', 'PUT admin/payouts/registry/mode', 'GET admin/payouts/registry/:id/csv', 'POST admin/payouts/registry/:id/paid', 'POST admin/payouts/registry/:id/cancel',
    'GET admin/premium', 'GET admin/premium/:id', 'PUT admin/premium/:id', 'GET admin/premium/:id/order-draft', 'POST admin/premium/:id/order', 'POST admin/premium/:id/order/resend', 'POST admin/premium/:id/quote',
    'POST admin/premium/:id/messages', 'POST admin/premium/:id/read', 'POST admin/premium/:id/telegram-link',
  ]],
  // Заблокировать поставщика через /status сервис разрешает только владельцу: см. admin-suppliers.e2e.test.ts
  [['moderator', 'support'], [
    'GET admin/applications', 'POST admin/applications/:id/approve', 'POST admin/applications/:id/reject', 'GET admin/suppliers', 'GET admin/suppliers/:id', 'POST admin/suppliers/:id/status', 'POST admin/suppliers/:id/members/:userId/invite',
  ]],
  [['moderator', 'editor'], [
    'GET admin/moderation', 'GET admin/moderation/products/:id', 'POST admin/moderation/batch', 'POST admin/moderation/products/open-shipments', 'POST admin/moderation/products/takedown',
    'POST admin/moderation/products/:id/approve', 'POST admin/moderation/products/:id/reject', 'POST admin/moderation/revisions/:id/approve', 'POST admin/moderation/revisions/:id/reject',
    'GET admin/content', 'GET admin/content/:kind/:id', 'POST admin/content/:kind/:id/approve', 'POST admin/content/:kind/:id/reject', 'POST admin/content/:kind/:id/takedown',
    'GET admin/reviews', 'POST admin/reviews/:id/approve', 'POST admin/reviews/:id/reject',
    'GET admin/promotions', 'POST admin/promotions', 'PUT admin/promotions/:id', 'GET admin/promotions/applications', 'POST admin/promotions/applications/:id/approve', 'POST admin/promotions/applications/:id/reject',
    'GET admin/promotions/:id/newsletter', 'POST admin/promotions/:id/newsletter',
  ]],
  [['editor'], [
    'GET admin/dictionaries', 'POST admin/dictionaries/categories', 'PUT admin/dictionaries/categories/:id', 'DELETE admin/dictionaries/categories/:id', 'POST admin/dictionaries/colors', 'PUT admin/dictionaries/colors/:id', 'DELETE admin/dictionaries/colors/:id',
    'PUT admin/dictionaries/brands/:id', 'DELETE admin/dictionaries/brands/:id', 'POST admin/dictionaries/brands/:id/merge', 'POST admin/dictionaries/specialties', 'PUT admin/dictionaries/specialties/:id', 'DELETE admin/dictionaries/specialties/:id',
    'POST admin/dictionaries/specialty-groups', 'PUT admin/dictionaries/specialty-groups/:id', 'DELETE admin/dictionaries/specialty-groups/:id',
    'GET admin/storefront', 'PUT admin/storefront', 'GET admin/storefront/products', 'GET admin/search/empty', 'GET admin/capsule/coverage', 'GET admin/capsule/weights', 'PUT admin/capsule/weights', 'POST admin/capsule/try',
    'GET admin/editorial', 'POST admin/editorial/image', 'POST admin/editorial/articles', 'GET admin/editorial/articles/:id', 'PUT admin/editorial/articles/:id', 'POST admin/editorial/collections', 'GET admin/editorial/collections/:id', 'PUT admin/editorial/collections/:id',
    'DELETE admin/editorial/:kind/:id', 'POST admin/editorial/:kind/:id/publish', 'POST admin/editorial/:kind/:id/unpublish',
  ]],
  [['stylist'], ['GET admin/stylist', 'GET admin/stylist/:id', 'GET admin/stylist/:id/photos/:photoId', 'POST admin/stylist/:id/answer']],
];

/** Все адреса админки из самого приложения: контроллеры с @Roles('admin') и всё, что лежит под /admin, даже если про @Roles забыли */
function adminRoutes(app: INestApplication) {
  const found: string[] = [];
  for (const { controllers } of app.get(ModulesContainer).values()) {
    for (const { metatype } of controllers.values()) {
      const type = metatype as { prototype: Record<string, object> };
      for (const name of Object.getOwnPropertyNames(type.prototype)) {
        const handler = type.prototype[name]!;
        const method = typeof handler === 'function' ? (Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined) : undefined;
        if (method === undefined) continue;
        const roles = (Reflect.getMetadata('roles', handler) ?? Reflect.getMetadata('roles', type) ?? []) as string[];
        const paths = [Reflect.getMetadata(PATH_METADATA, type)].flat().flatMap((base: string) => [Reflect.getMetadata(PATH_METADATA, handler)].flat().map((p: string) => `${base}/${p}`.split('/').filter(Boolean).join('/')));
        for (const path of paths) if (roles.includes('admin') || path.startsWith('admin')) found.push(`${RequestMethod[method]} ${path}`);
      }
    }
  }
  return found;
}

describe('права сотрудников площадки', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Agent;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const staff = async (staffRole: StaffRoleId, name: string = staffRole) => {
    const a = await makeUser(app, `${name}@staff.ru`, 'admin');
    await prisma.user.update({ where: { email: `${name}@staff.ru` }, data: { staffRole } });
    return a;
  };
  const idOf = async (email: string) => (await prisma.user.findUniqueOrThrow({ where: { email } })).id;

  describe('каждый адрес админки × каждая роль', () => {
    /** Номеров, которых нет, и пустого тела достаточно: отказ по роли приходит раньше проверки данных, а разрешённый запрос ничего не находит */
    const call = (a: Agent, route: string) => {
      const [method, path] = route.split(' ') as [string, string];
      const url = `/api/${path.replace(/:(number|key|slug)\b/g, 'net-takogo').replace(':no', '1').replace(':kind', 'articles').replace(/:\w+/g, () => randomUUID())}`;
      const req = a[method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'](url).set('Origin', ORIGIN);
      return method === 'GET' ? req : req.send({});
    };
    const people = {} as Record<StaffRoleId | 'buyer' | 'supplier' | 'guest', Agent>;
    const ROUTES = RIGHTS.flatMap(([roles, list]) => list.map((route) => ({ route, roles: ['owner', ...roles] as string[] })));

    beforeAll(async () => {
      await resetDb(app);
      for (const r of ROLES) people[r] = await staff(r);
      people.buyer = await makeUser(app, 'buyer@example.ru');
      people.supplier = (await makeSupplier(app, people.owner, 'owner@sup.ru', '7707083893')).agent;
      people.guest = agent(app);
    });

    it('у каждого адреса есть строка в таблице, и все строки — про настоящие адреса', () => {
      expect([...adminRoutes(app)].sort()).toEqual(ROUTES.map((r) => r.route).sort());
    });

    it.each([...ROLES, 'buyer', 'supplier', 'guest'] as const)('%s', async (who) => {
      const wrong: string[] = [];
      for (const { route, roles } of ROUTES) {
        const res = await call(people[who], route);
        const refused = res.status === (who === 'guest' ? 401 : 403);
        const fine = roles.includes(who) ? !refused && res.status !== 401 && res.status < 500 : refused && !res.body.code;
        if (!fine) wrong.push(`${route}: ${res.status} ${res.body.message ?? ''}`);
      }
      expect(wrong).toEqual([]);
    });
  });

  describe('раздел «Пользователи»', () => {
    let support: Agent;
    beforeEach(async () => {
      await resetDb(app);
      owner = await staff('owner');
      support = await staff('support');
    });
    const act = (a: Agent, id: string, action: 'block' | 'unblock' | 'delete') => a.post(`/api/admin/users/${id}/${action}`).set('Origin', ORIGIN).send(action === 'block' ? { reason: 'Жалобы покупателей' } : {});
    const rows = async (a: Agent) => Object.fromEntries(((await a.get('/api/admin/users').expect(200)).body as { email: string; self: boolean; can: object }[]).map((u) => [u.email, u]));
    const ALL = { export: true, block: true, remove: true, resetCode: false };
    const NONE = { export: false, block: false, remove: false, resetCode: false };

    /** Поставщик с владельцем и рядовым сотрудником, покупатель и модератор площадки */
    const company = async () => {
      const sup = await makeSupplier(app, owner, 'owner@sup.ru', '7707083893');
      await makeUser(app, 'sklad@sup.ru');
      await prisma.user.update({ where: { email: 'sklad@sup.ru' }, data: { role: 'supplier_staff', supplierMembers: { create: { supplierId: sup.supplierId, role: 'warehouse' } } } });
      await makeUser(app, 'buyer@example.ru');
      await staff('moderator');
      return sup;
    };

    it('поддержка распоряжается покупателями и рядовыми сотрудниками поставщиков, но не владельцами кабинетов и не сотрудниками площадки', async () => {
      const sup = await company();
      const list = await rows(support);
      expect(Object.fromEntries(Object.entries(list).map(([email, u]) => [email, u.can]))).toEqual({
        'buyer@example.ru': ALL, 'sklad@sup.ru': ALL, 'owner@sup.ru': NONE, 'owner@staff.ru': NONE, 'moderator@staff.ru': NONE, 'support@staff.ru': NONE,
      });
      expect(list['support@staff.ru']!.self).toBe(true);

      for (const email of ['owner@sup.ru', 'owner@staff.ru', 'moderator@staff.ru']) {
        const id = await idOf(email);
        for (const res of [await act(support, id, 'block'), await act(support, id, 'delete'), await support.get(`/api/admin/users/${id}/export`)]) {
          expect([res.status, res.body.message], email).toEqual([403, 'Сотрудников площадки и владельцев кабинетов поставщиков блокирует, выгружает и удаляет только владелец площадки']);
        }
        expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ email, blockedAt: null, deletedAt: null });
      }
      await sup.agent.get('/api/supplier/me').expect(200);
      // Заблокировал владелец площадки — поддержка не вернёт
      const boss = await idOf('owner@sup.ru');
      await act(owner, boss, 'block').expect(200);
      expect((await act(support, boss, 'unblock')).status).toBe(403);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: boss } })).blockedAt).not.toBeNull();
      expect(await prisma.auditLog.count({ where: { action: { startsWith: 'user.' }, actor: { email: 'support@staff.ru' } } })).toBe(0);

      for (const email of ['buyer@example.ru', 'sklad@sup.ru']) {
        const id = await idOf(email);
        await act(support, id, 'block').expect(200);
        // Второй раз — отказ: чужая причина блокировки не затирается
        expect((await act(support, id, 'block')).status).toBe(409);
        await act(support, id, 'unblock').expect(200);
        expect((await act(support, id, 'unblock')).status).toBe(409);
        await support.get(`/api/admin/users/${id}/export`).expect(200);
        await act(support, id, 'delete').expect(200);
      }
    });

    it('владелец площадки распоряжается всеми, кроме себя', async () => {
      await company();
      const list = await rows(owner);
      for (const email of ['buyer@example.ru', 'sklad@sup.ru', 'owner@sup.ru', 'moderator@staff.ru', 'support@staff.ru']) expect(list[email]!.can, email).toEqual({ ...ALL, resetCode: email.endsWith('@staff.ru') });
      expect(list['owner@staff.ru']).toMatchObject({ self: true, can: { export: true, block: false, remove: false, resetCode: false } });
      const me = await idOf('owner@staff.ru');
      expect((await act(owner, me, 'block')).body.message).toBe('Нельзя заблокировать себя');
      expect((await act(owner, me, 'delete')).body.message).toBe('Нельзя удалить себя');

      const boss = await idOf('owner@sup.ru');
      await act(owner, boss, 'block').expect(200);
      await act(owner, boss, 'unblock').expect(200);
      await act(owner, boss, 'delete').expect(200);
      await act(owner, await idOf('moderator@staff.ru'), 'delete').expect(200);
      await act(owner, await idOf('support@staff.ru'), 'block').expect(200);
      expect((await support.get('/api/admin/orders')).status).toBe(401);
      expect((await act(owner, randomUUID(), 'block')).status).toBe(404);
    });

    it('два владельца в один миг закрывают доступ друг другу: один всегда остаётся', async () => {
      const ways = {
        block: (a: Agent, id: string) => act(a, id, 'block'),
        delete: (a: Agent, id: string) => act(a, id, 'delete'),
        revoke: (a: Agent, id: string) => a.post(`/api/admin/system/staff/${id}/revoke`).set('Origin', ORIGIN).send({}),
        demote: (a: Agent, id: string) => a.put(`/api/admin/system/staff/${id}`).set('Origin', ORIGIN).send({ staffRole: 'support' }),
      };
      const pairs = [['block', 'block'], ['block', 'delete'], ['revoke', 'block'], ['delete', 'delete'], ['demote', 'revoke'], ['demote', 'delete']] as const;
      for (const [i, [first, second]] of pairs.entries()) {
        await prisma.user.deleteMany({ where: { role: 'admin' } });
        const [a, b] = [await staff('owner', `a${i}`), await staff('owner', `b${i}`)];
        const [idA, idB] = [await idOf(`a${i}@staff.ru`), await idOf(`b${i}@staff.ru`)];
        const res = await Promise.all([ways[first](a, idB), ways[second](b, idA)]);
        const left = await prisma.user.count({ where: { role: 'admin', staffRole: 'owner', blockedAt: null, deletedAt: null } });
        expect(left, `${first} и ${second}: ${res.map((r) => r.status).join(', ')}`).toBe(1);
        // Второму — понятный отказ: либо «должен остаться владелец», либо его доступ уже закрыт
        expect(res.map((r) => r.status).filter((st) => st === 200), `${first} и ${second}`).toHaveLength(1);
        expect(res.find((r) => r.status !== 200)!.status).toBeLessThan(500);
      }
    });

    it('владелец, который не принял приглашение, не считается: последнего работающего не закрыть', async () => {
      // Приглашённый владелец ещё не задал пароль; работающих двое
      await prisma.user.create({ data: { email: 'new@staff.ru', role: 'admin', staffRole: 'owner', passwordHash: await argon2.hash(PASSWORD) } });
      const second = await staff('owner', 'second');
      const [one, two] = [await idOf('owner@staff.ru'), await idOf('second@staff.ru')];
      const res = await Promise.all([act(owner, two, 'block'), act(second, one, 'block')]);
      expect(res.map((r) => r.status).filter((st) => st === 200)).toHaveLength(1);
    });
  });

  it('счёт, реквизиты и условия поставщика поддержка не меняет', async () => {
    await resetDb(app);
    owner = await staff('owner');
    const support = await staff('support');
    const { supplierId } = await makeSupplier(app, owner, 'owner@sup.ru', '7707083893');
    await prisma.supplier.update({ where: { id: supplierId }, data: { payoutStatus: 'active', yookassaAccountId: 'acc-1', payoutAccount: '40702810900000000001' } });
    const before = await prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } });
    const tries = [
      await support.post(`/api/admin/payouts/${supplierId}/activate`).set('Origin', ORIGIN).send({ accountId: 'acc-2' }),
      await support.put(`/api/admin/suppliers/${supplierId}/requisites`).set('Origin', ORIGIN).send({ legalName: 'ООО Другое', inn: '7736050003', kpp: '', contactName: 'Пётр', contactPhone: '+79990000000', contactEmail: 'p@sup.ru' }),
      await support.put(`/api/admin/suppliers/${supplierId}/terms`).set('Origin', ORIGIN).send({ commissionPct: 0, vatCode: before.vatCode, was: { commissionBp: before.commissionBp, vatCode: before.vatCode } }),
      await support.post(`/api/admin/suppliers/${supplierId}/status`).set('Origin', ORIGIN).send({ from: 'active', to: 'blocked', reason: 'Проверка прав' }),
    ];
    expect(tries.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    expect(await prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } })).toEqual(before);
    expect((await support.get(`/api/admin/suppliers/${supplierId}`).expect(200)).body.can).toMatchObject({ terms: false, pause: true });
  });
});
