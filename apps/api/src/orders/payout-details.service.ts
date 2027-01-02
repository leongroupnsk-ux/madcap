import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { maskAccount, type PayoutDetailsInput, type PayoutRequestInput } from '@aesculap/shared';
import type { PayoutRequest, Prisma, Supplier, User } from '@prisma/client';
import { StepUpService } from '../auth/step-up.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { config } from '../config';
import { NotificationsService } from '../notifications/notifications.service';
import { PENDING_REQUEST, checked, checkedView, reviewView } from './payout-view';

const noSupplier = () => new NotFoundException({ message: 'Поставщик не найден' });
const noRequest = () => new NotFoundException({ message: 'Заявка на реквизиты не найдена' });

const same = (a: PayoutDetailsInput, b: PayoutDetailsInput) => a.legalName === b.legalName && a.inn === b.inn && a.account === b.account && a.bik === b.bik;
/** Для журнала: полного номера счёта в нём нет */
const noted = (r: PayoutRequest) => ({ requestId: r.id, inn: r.inn, bik: r.bik, account: maskAccount(r.account) });

/** Что с деньгами и товарами, пока новые реквизиты не приняты: у того, кому уже платим, не меняется ничего */
const meanwhile = (s: Supplier) => {
  if (s.status === 'blocked') return 'кабинет заблокирован, и выплат нет';
  if (s.payoutStatus !== 'active') return `выплат нет${config.storefrontRequirePayouts ? ', а товары не видны покупателям' : ''}`;
  return s.payoutAccount ? `выплаты идут на прежний счёт ${maskAccount(s.payoutAccount)}, с товарами и заказами ничего не меняется` : 'с выплатами, товарами и заказами ничего не меняется';
};

/**
 * Реквизиты выплат (ТЗ §7.8). Платим только на проверенный счёт — он в Supplier.payout*. Новый поставщик присылает заявкой, и до
 * решения владельца площадки она ни на что не влияет: действующий счёт, витрина и заказы остаются как были.
 *
 * Заявки одного поставщика меняем, заняв его строку: новая заявка, отзыв и решение идут по очереди, и решают всегда по той, которую видели.
 */
@Injectable()
export class PayoutDetailsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly stepUp: StepUpService,
  ) {}

  private async lock(tx: Prisma.TransactionClient, supplierId: string): Promise<Supplier> {
    await tx.$queryRaw`SELECT id FROM suppliers WHERE id = ${supplierId}::uuid FOR UPDATE`;
    const s = await tx.supplier.findUnique({ where: { id: supplierId } });
    if (!s) throw noSupplier();
    return s;
  }

  /** Закрыть ожидающую заявку. late — что сказать, если её уже закрыли или сменили новой */
  private async close(tx: Prisma.TransactionClient, where: { id: string; supplierId?: string }, data: { status: 'approved' | 'rejected' | 'withdrawn'; reason?: string }, actor: User, late: (now: PayoutRequest, replaced: boolean) => string) {
    const r = await tx.payoutRequest.findFirst({ where });
    if (!r) throw noRequest();
    const s = await this.lock(tx, r.supplierId);
    const { count } = await tx.payoutRequest.updateMany({ where: { id: r.id, status: 'pending' }, data: { ...data, decidedAt: new Date(), decidedById: actor.id } });
    if (!count) {
      const [now, pending] = [await tx.payoutRequest.findUniqueOrThrow({ where: { id: r.id } }), await tx.payoutRequest.count({ where: { supplierId: r.supplierId, status: 'pending' } })];
      throw new ConflictException({ message: late(now, pending > 0) });
    }
    return { r, s };
  }

  // ─── поставщик ───────────────────────────────────────────────────────

  async request(supplierId: string, input: PayoutRequestInput, actor: User) {
    await this.stepUp.check(actor, input);
    const next: PayoutDetailsInput = { legalName: input.legalName, inn: input.inn, account: input.account, bik: input.bik };
    const { s, replaced } = await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, supplierId);
      const replaced = await tx.payoutRequest.findFirst({ where: { supplierId, status: 'pending' } });
      if (replaced && same(replaced, next)) throw new BadRequestException({ message: 'Ничего не изменилось: эти реквизиты уже на проверке.' });
      if (same(checked(s), next)) throw new BadRequestException({ message: `Ничего не изменилось: эти реквизиты уже действуют.${replaced ? ' Чтобы остаться на них, отзовите заявку.' : ''}` });
      if (replaced) await tx.payoutRequest.update({ where: { id: replaced.id }, data: { status: 'withdrawn', decidedAt: new Date(), decidedById: actor.id } });
      const r = await tx.payoutRequest.create({ data: { supplierId, ...next, createdById: actor.id } });
      if (s.payoutStatus === 'not_connected') await tx.supplier.update({ where: { id: supplierId }, data: { payoutStatus: 'in_review' } });
      await this.audit.record(tx, actor.id, 'supplier.payout_details', 'supplier', supplierId, { ...noted(r), ...(replaced ? { replaced: maskAccount(replaced.account) } : {}) });
      return { s, replaced };
    });
    const account = maskAccount(next.account)!;
    const effects = `${replaced ? `Прежняя заявка, на счёт ${maskAccount(replaced.account)}, отозвана. ` : ''}Пока мы проверяем новые реквизиты, ${meanwhile(s)}.`;
    await this.notifications.tellOwners(
      supplierId,
      'supplier.payout_details_changed',
      { 'supplier.name': s.legalName, account, author: actor.email, effects, link: `${config.webOrigin}/supplier/payouts` },
      {
        title: 'Новые реквизиты выплат на проверке',
        body: `Счёт ${account}, заявка отправлена из аккаунта ${actor.email}. ${effects} Если это сделали не вы, отзовите заявку, смените пароль и напишите в поддержку.`,
        link: '/supplier/payouts',
      },
    );
  }

  /** Пароль не спрашиваем: отзыв только оставляет всё как было */
  async withdraw(supplierId: string, id: string, actor: User) {
    const { r, s } = await this.prisma.$transaction(async (tx) => {
      const done = await this.close(tx, { id, supplierId }, { status: 'withdrawn' }, actor, () => 'Эта заявка уже закрыта: по ней есть решение или её сменила новая.');
      await this.unconnected(tx, done.s);
      await this.audit.record(tx, actor.id, 'supplier.payout_details.withdraw', 'supplier', supplierId, noted(done.r));
      return done;
    });
    await this.tellClosed(s, r, 'Заявка на реквизиты выплат отозвана', `Сейчас ${meanwhile(s)}.`);
  }

  // ─── владелец площадки ───────────────────────────────────────────────

  /** Поставщики с действующим счётом и заявкой; те, по кому ждут решения, — первыми */
  async list() {
    const rows = await this.prisma.supplier.findMany({ include: { payoutRequests: PENDING_REQUEST }, orderBy: [{ payoutStatus: 'asc' }, { legalName: 'asc' }] });
    const items = rows.map((s) => ({
      id: s.id, legalName: s.legalName, inn: s.inn, status: s.status, phone: s.contactPhone, payoutStatus: s.payoutStatus, accountId: s.yookassaAccountId,
      details: checkedView(s), request: reviewView(s),
    }));
    const waiting = (s: (typeof items)[number]) => Boolean(s.request) && s.status !== 'blocked';
    return [...items.filter(waiting), ...items.filter((s) => !waiting(s))];
  }

  private readonly lateDecision = (now: PayoutRequest, replaced: boolean) =>
    now.status !== 'withdrawn' ? 'По этой заявке уже есть решение.' : replaced ? 'Поставщик только что сменил реквизиты. Проверьте новые.' : 'Поставщик только что отозвал эту заявку.';

  /** Новый счёт начинает действовать: с этой минуты на него идут и сплит, и реестр */
  async approve(id: string, accountId: string, admin: User) {
    const { r, s } = await this.prisma.$transaction(async (tx) => {
      const done = await this.close(tx, { id }, { status: 'approved' }, admin, this.lateDecision);
      await tx.supplier.update({
        where: { id: done.s.id },
        data: { payoutLegalName: done.r.legalName, payoutInn: done.r.inn, payoutAccount: done.r.account, payoutBik: done.r.bik, payoutRequestedAt: done.r.createdAt, yookassaAccountId: accountId, payoutStatus: 'active' },
      });
      await this.audit.record(tx, admin.id, 'supplier.payouts.activate', 'supplier', done.s.id, { from: done.s.yookassaAccountId, to: accountId, ...noted(done.r) });
      return done;
    });
    const first = s.payoutStatus !== 'active';
    if (first) await this.audit.applied('supplier.payouts.activate');
    const effects = s.status === 'blocked' ? 'Сейчас кабинет заблокирован. Выплаты начнутся, когда мы откроем доступ.'
      : !first ? 'Теперь выплаты идут на этот счёт. По заказам, которые оплатили раньше, деньги ещё могут прийти на прежний.'
      : `Теперь выплаты идут на этот счёт. ${s.status === 'paused' ? 'Товары появятся на витрине, когда продажи возобновятся.' : 'Опубликованные товары, которые есть в наличии, видны покупателям.'}`;
    await this.tellClosed(s, r, 'Реквизиты выплат проверены', effects);
  }

  async reject(id: string, reason: string, admin: User) {
    const { r, s } = await this.prisma.$transaction(async (tx) => {
      const done = await this.close(tx, { id }, { status: 'rejected', reason }, admin, this.lateDecision);
      await this.unconnected(tx, done.s);
      await this.audit.record(tx, admin.id, 'supplier.payout_details.reject', 'supplier', done.s.id, { ...noted(done.r), reason });
      return done;
    });
    await this.tellClosed(s, r, 'Реквизиты выплат не приняты', `Сейчас ${meanwhile(s)}.${s.status === 'blocked' ? '' : ' Исправленные реквизиты можно отправить в разделе «Выплаты».'}`, reason);
  }

  /** Полный номер счёта — чтобы сверить с документом из банка. Кто смотрел, остаётся в журнале */
  async reveal(id: string, admin: User) {
    const r = await this.prisma.payoutRequest.findFirst({ where: { id, status: 'pending' } });
    if (!r) throw noRequest();
    await this.audit.log(admin.id, 'supplier.payout_details.reveal', 'supplier', r.supplierId, noted(r));
    return { account: r.account };
  }

  /** Подключить выплаты или сменить ID получателя без заявки: магазин в ЮKassa поставщику завели, а реквизитов для реестра он не присылал */
  async activate(supplierId: string, accountId: string, admin: User) {
    const before = await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, supplierId);
      if (await tx.payoutRequest.count({ where: { supplierId, status: 'pending' } })) throw new ConflictException({ message: 'Поставщик прислал реквизиты. Сначала примите решение по его заявке.' });
      await tx.supplier.update({ where: { id: supplierId }, data: { yookassaAccountId: accountId, payoutStatus: 'active' } });
      await this.audit.record(tx, admin.id, 'supplier.payouts.activate', 'supplier', supplierId, { from: s.yookassaAccountId, to: accountId });
      return s;
    });
    if (before.payoutStatus !== 'active') await this.audit.applied('supplier.payouts.activate');
  }

  /** Первую заявку не приняли или отозвали: проверять больше нечего */
  private async unconnected(tx: Prisma.TransactionClient, s: Supplier) {
    await tx.supplier.updateMany({ where: { id: s.id, payoutStatus: 'in_review' }, data: { payoutStatus: 'not_connected' } });
  }

  private tellClosed(s: Supplier, r: PayoutRequest, title: string, effects: string, reason = '') {
    const account = maskAccount(r.account)!;
    const why = reason && `Причина: ${reason}`;
    return this.notifications.tellOwners(
      s.id,
      'supplier.payout_request_closed',
      { title, 'supplier.name': s.legalName, account, reason: why, effects, link: s.status === 'blocked' ? '' : `${config.webOrigin}/supplier/payouts` },
      { title, body: [`Счёт ${account}.`, why && `${why.replace(/[.!?]$/, '')}.`, effects].filter(Boolean).join(' '), link: '/supplier/payouts' },
    );
  }
}
