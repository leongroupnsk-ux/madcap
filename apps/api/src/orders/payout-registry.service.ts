import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { UNDELIVERED_SHIPMENT, formatRub, maskAccount } from '@aesculap/shared';
import type { PayoutRegistry, Prisma, ShipmentStatus, Supplier, User } from '@prisma/client';
import { AlertService } from '../common/alert.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { SettingsService } from '../common/settings.service';
import { checkedView } from './payout-view';
import { partialOpenWhere } from './return-view';

/**
 * Почему поставщику сейчас не платим. Перевод не на тот счёт обратно не вернуть, поэтому без проверенного — никак. Заявка на новый
 * счёт выплат не останавливает: пока её проверяют, платим на прежний
 */
const payHold = (s: Supplier) =>
  s.status === 'blocked' ? 'Поставщик заблокирован — выплата удержана. Чтобы выплатить, переведите его в «Приостановлен»'
  : s.payoutStatus === 'in_review' ? 'Реквизиты на проверке'
  : !s.payoutAccount || !s.payoutBik ? 'Нет банковских реквизитов'
  : null;

/** То же одной строкой — для реестра, который уже собран */
const heldNote = (suppliers: Supplier[]) => suppliers.flatMap((s) => (payHold(s) ? [`${s.legalName}: ${payHold(s)}`] : [])).join('; ') || null;

/** Кому и на какой счёт — строка файла для банка */
type Recipient = { legalName: string; inn: string; bik: string; account: string };
const recipient = (s: Supplier): Recipient => ({ legalName: s.payoutLegalName ?? s.legalName, inn: s.payoutInn ?? s.inn, bik: s.payoutBik ?? '', account: s.payoutAccount ?? '' });
const sentTo = (r: PayoutRegistry) => r.sentTo as Record<string, Recipient> | null;

/**
 * Аварийный режим выплат (ТЗ §8): когда сплит ЮKassa недоступен, оплату принимает платформа,
 * а поставщикам перечисляет сама — реестром платёжных поручений. Строки продаж попадают в реестр
 * после закрытия отправления, возвраты — сразу и уменьшают сумму поставщика. Если у поставщика
 * итог ≤ 0, нет проверенных реквизитов или он заблокирован, его строки ждут следующего реестра.
 */
@Injectable()
export class PayoutRegistryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly alerts: AlertService,
  ) {}

  /**
   * Отправление закрыто: деньги поставщику уже не вернутся покупателю без отдельного возврата. Невручённое закрывается,
   * когда за все его вещи деньги возвращены: до решения поддержки платить за него поставщику нельзя. Пока платёжка
   * возврат не приняла, строки «возврат» в выплатах ещё нет. Вручённое частично ждёт того же.
   */
  private get closed(): Prisma.ShipmentWhereInput {
    return {
      OR: [
        { status: { in: ['cancelled', 'rejected'] } },
        { status: 'delivered', NOT: [partialOpenWhere(this.prisma), { events: { some: { status: 'delivered_partial' } }, refunds: { some: { status: 'pending' } } }] },
        { status: { in: UNDELIVERED_SHIPMENT as ShipmentStatus[] }, items: { none: { returnedQty: { lt: this.prisma.shipmentItem.fields.qty } } }, refunds: { none: { status: 'pending' } } },
      ],
    };
  }

  private get due(): Prisma.PayoutWhereInput {
    return { manual: true, registryId: null, OR: [{ kind: 'refund' }, { shipment: this.closed }] };
  }

  /** Строки к выплате, сгруппированные по поставщику */
  async pending() {
    const rows = await this.prisma.payout.findMany({ where: this.due, include: { supplier: true }, orderBy: { createdAt: 'asc' } });
    const waiting = await this.prisma.payout.aggregate({ where: { manual: true, registryId: null, kind: 'sale', shipment: { NOT: this.closed } }, _sum: { transferred: true }, _count: true });
    const by = new Map<string, { supplier: (typeof rows)[number]['supplier']; ids: string[]; amount: number }>();
    for (const r of rows) {
      const g = by.get(r.supplierId) ?? { supplier: r.supplier, ids: [], amount: 0 };
      g.ids.push(r.id);
      g.amount += r.transferred;
      by.set(r.supplierId, g);
    }
    const suppliers = [...by.values()].map((g) => {
      const problem = g.amount <= 0 ? 'Итог не положительный — зачтётся в следующих продажах' : payHold(g.supplier);
      return {
        supplierId: g.supplier.id, legalName: g.supplier.legalName, inn: g.supplier.inn, rows: g.ids.length, amount: g.amount, problem, ids: g.ids,
        details: checkedView(g.supplier),
      };
    });
    return { suppliers, waiting: { rows: waiting._count, amount: waiting._sum.transferred ?? 0 } };
  }

  async overview() {
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'payouts' } });
    const mode = (row?.value as { mode?: string; reason?: string; since?: string } | undefined) ?? {};
    const registries = await this.prisma.payoutRegistry.findMany({ orderBy: { number: 'desc' }, take: 30, include: { _count: { select: { payouts: true } } } });
    const p = await this.pending();
    // Реестр собрали раньше, чем поставщика заблокировали или он сменил счёт
    const unpaid = await this.prisma.payout.findMany({ where: { registry: { paidAt: null } }, distinct: ['registryId', 'supplierId'], select: { registryId: true, supplier: true } });
    const changing = new Set((await this.prisma.payoutRequest.findMany({ where: { status: 'pending', supplier: { payoutAccount: { not: null } } }, select: { supplierId: true } })).map((r) => r.supplierId));
    return {
      mode: { mode: mode.mode ?? 'split', reason: mode.reason ?? null, since: mode.since ?? null },
      pending: { ...p, suppliers: p.suppliers.map(({ ids: _ids, ...s }) => ({ ...s, note: !s.problem && changing.has(s.supplierId) ? 'Реквизиты меняются: пока платим на прежний счёт' : null })) },
      registries: registries.map((r) => {
        const suppliers = unpaid.filter((x) => x.registryId === r.id).map((x) => x.supplier);
        const names = (is: (s: Supplier) => unknown) => suppliers.filter(is).map((s) => s.legalName).join(', ');
        const moved = names((s) => {
          const [was, now] = [sentTo(r)?.[s.id], recipient(s)];
          return was && (Object.keys(now) as (keyof Recipient)[]).some((k) => was[k] !== now[k]);
        });
        const waits = names((s) => changing.has(s.id));
        return {
          id: r.id, number: r.number, total: r.total, rows: r._count.payouts, createdAt: r.createdAt, paidAt: r.paidAt, problem: heldNote(suppliers),
          notes: [
            ...(moved ? [`Реквизиты сменились после того, как файл скачали: ${moved}. Если платёжки ещё не ушли в банк, скачайте файл заново.`] : []),
            ...(waits ? [`Реквизиты меняются, пока платим на прежний счёт: ${waits}.`] : []),
          ],
        };
      }),
    };
  }

  async setMode(mode: 'split' | 'registry', reason: string, admin: User) {
    const cur = await this.settings.payoutsMode();
    if (cur === mode) throw new BadRequestException({ message: mode === 'registry' ? 'Аварийный режим уже включён' : 'Сплит уже включён' });
    await this.settings.setPayoutsMode(mode, reason, admin.id);
    await this.audit.log(admin.id, `payouts.mode.${mode}`, 'setting', 'payouts', { reason });
    await this.alerts.send(
      mode === 'registry' ? 'Включён аварийный режим выплат' : 'Выплаты снова через сплит',
      `${admin.email}: ${reason}\n${mode === 'registry' ? 'Новые заказы оплачиваются без сплита, поставщикам — реестром из админки.' : 'Новые заказы — со сплитом ЮKassa. Заказы аварийного режима по-прежнему выплачиваются реестром.'}`,
    );
    return this.overview();
  }

  /** Сформировать реестр: только поставщики с положительным итогом и реквизитами */
  async create(admin: User) {
    const { suppliers } = await this.pending();
    const ok = suppliers.filter((s) => !s.problem);
    if (!ok.length) throw new BadRequestException({ message: 'Нечего включать в реестр' });
    const ids = ok.flatMap((s) => s.ids);
    const total = ok.reduce((sum, s) => sum + s.amount, 0);
    const reg = await this.prisma.$transaction(async (tx) => {
      const r = await tx.payoutRegistry.create({ data: { total, createdBy: admin.id } });
      // Условие registryId: null — защита от двойного включения строки при параллельном формировании
      const u = await tx.payout.updateMany({ where: { id: { in: ids }, registryId: null }, data: { registryId: r.id } });
      if (u.count !== ids.length) throw new BadRequestException({ message: 'Строки изменились, сформируйте реестр заново' });
      return r;
    });
    await this.audit.log(admin.id, 'payouts.registry.create', 'payout_registry', reg.id, { number: reg.number, total, suppliers: ok.length });
    return this.overview();
  }

  private async registry(id: string) {
    const r = await this.prisma.payoutRegistry.findUnique({ where: { id }, include: { payouts: { include: { supplier: true, shipment: { include: { order: true } } }, orderBy: { createdAt: 'asc' } } } });
    if (!r) throw new NotFoundException();
    return r;
  }

  /**
   * CSV для загрузки платёжных поручений в банк (разделитель «;», UTF-8 с BOM). Счёт — проверенный на минуту скачивания; у
   * оплаченного реестра — тот, что был в последнем файле: деньги ушли на него, что бы поставщик ни сменил потом
   */
  async csv(id: string, admin: User) {
    const r = await this.registry(id);
    const by = new Map<string, { s: (typeof r.payouts)[number]['supplier']; amount: number; shipments: string[] }>();
    for (const p of r.payouts) {
      const g = by.get(p.supplierId) ?? { s: p.supplier, amount: 0, shipments: [] };
      g.amount += p.transferred;
      g.shipments.push(`${p.shipment.order.number}-${p.shipment.no}`);
      by.set(p.supplierId, g);
    }
    const held = r.paidAt ? null : heldNote([...by.values()].map((g) => g.s));
    if (held) throw new ConflictException({ message: `${held}. Если платёжки ещё не ушли в банк, отмените реестр и сформируйте заново: остальные поставщики войдут в новый.` });
    const rub = (k: number) => (k / 100).toFixed(2).replace('.', ',');
    const cell = (v: string) => (/[;"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const to = Object.fromEntries([...by].map(([id, g]) => [id, (r.paidAt && sentTo(r)?.[id]) || recipient(g.s)]));
    const lines = [
      'N;Получатель;ИНН;БИК;Счёт;Сумма;Назначение платежа',
      ...[...by].map(([id, g], i) =>
        [String(i + 1), to[id]!.legalName, to[id]!.inn, to[id]!.bik, to[id]!.account, rub(g.amount), `Перечисление по агентскому договору, реестр ${r.number}, отправления ${[...new Set(g.shipments)].join(', ')}. Без НДС`]
          .map(cell)
          .join(';'),
      ),
    ];
    await this.prisma.payoutRegistry.updateMany({ where: { id, paidAt: null }, data: { sentTo: to } });
    // Выгрузка содержит полные номера счетов — фиксируем, кто скачал и на какие счета был файл: между двумя файлами счёт могли сменить
    const accounts = Object.fromEntries(Object.values(to).map((x) => [`${x.legalName}, ИНН ${x.inn}`, maskAccount(x.account)]));
    await this.audit.log(admin.id, 'payouts.registry.export', 'payout_registry', r.id, { number: r.number, accounts });
    return { csv: `﻿${lines.join('\r\n')}\r\n`, name: `reestr-vyplat-${r.number}.csv` };
  }

  async markPaid(id: string, admin: User) {
    const r = await this.registry(id);
    if (r.paidAt) throw new BadRequestException({ message: 'Реестр уже отмечен оплаченным' });
    await this.prisma.payoutRegistry.update({ where: { id }, data: { paidAt: new Date(), paidBy: admin.id } });
    await this.audit.log(admin.id, 'payouts.registry.paid', 'payout_registry', id, { number: r.number, total: r.total });
    return this.overview();
  }

  /** Отменить неоплаченный реестр — строки вернутся в очередь */
  async remove(id: string, admin: User) {
    const r = await this.registry(id);
    if (r.paidAt) throw new BadRequestException({ message: 'Оплаченный реестр отменить нельзя' });
    await this.prisma.$transaction([this.prisma.payout.updateMany({ where: { registryId: id }, data: { registryId: null } }), this.prisma.payoutRegistry.delete({ where: { id } })]);
    await this.audit.log(admin.id, 'payouts.registry.cancel', 'payout_registry', id, { number: r.number, total: r.total, sum: formatRub(r.total) });
    return this.overview();
  }
}
