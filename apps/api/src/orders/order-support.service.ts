import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { addressGap, type AddressEditInput, type AddressInput, type RecipientEditInput } from '@aesculap/shared';
import { Prisma, type Shipment, type User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { ExternalUnavailable } from '../common/external';
import { MAIL_TEMPLATES } from '../common/mail-templates';
import { MailTemplatesService } from '../common/mail-templates.service';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DeliveryService } from '../delivery/delivery.service';
import { paidLetter } from './buyer-letters';
import { journalLine } from './order-journal';
import { addressLine } from './orders.service';
import { RefundsService } from './refunds.service';
import { ShipmentNewsService } from './shipment-news.service';
import { ShippingService, destinationOf, entranceLine, waybillBusy } from './shipping.service';

const FULL = { user: true, shipments: { orderBy: { no: 'asc' } } } satisfies Prisma.OrderInclude;
type Full = Prisma.OrderGetPayload<{ include: typeof FULL }>;
type Carded = Pick<Full, 'id' | 'number' | 'status' | 'total' | 'paidNotifiedAt'> & { user: Pick<User, 'deletedAt'>; refunds: { id: string }[]; shipments: (Shipment & { returns: { id: string }[] })[] };

/** Столько строк журнала помещается в карточку: больше одного заказа не касается почти никогда */
const LOG_LIMIT = 100;
const PAID = 'paid';
const CLOSED = ['cancelled', 'rejected'];
const COLUMN = { name: 'recipientName', phone: 'recipientPhone', email: 'recipientEmail' } as const;
const LABEL = { name: 'имя', phone: 'телефон', email: 'email' } as const;
const CONTACTS = ['name', 'phone', 'email'] as const;
const PLACE = ['street', 'flat', 'entrance', 'floor', 'intercom'] as const;

/** Посылка ещё у поставщика: получателя и адрес можно менять */
const inHand = (s: Shipment) => ['awaiting_payment', 'new', 'confirmed', 'packed'].includes(s.status) && !s.handedOverAt;
/** Адрес, с которым оформили заказ. У первых заказов подробностей нет — город берём из строки адреса */
const addressOf = (s: Shipment) => ({ city: s.address.split(',')[0], ...((s.addressJson ?? {}) as object), type: s.deliveryType, cityCode: s.cityCode, pvzCode: s.pvzCode ?? undefined }) as AddressInput;
/** Адрес вместе с тем, что увидит курьер: в журнале нужно всё, что изменилось */
const addressText = (line: string, a: AddressInput) => [line, a.type === 'courier' && entranceLine(a), a.type === 'courier' && a.comment && `комментарий: ${a.comment}`].filter(Boolean).join(', ');

type Edit = {
  /** Накладные этих посылок меняются вместе с заказом */
  parcels: Shipment[];
  contacts?: Partial<Record<(typeof COLUMN)[keyof typeof COLUMN], string>>;
  place?: { address: string; addressJson: Prisma.InputJsonValue; pvzCode: string | null };
  /** Что изменилось, словами: для покупателя, поставщика и истории — без самих данных */
  fields: string[];
  log: { action: string; entity: string; entityId: string; before: Prisma.InputJsonValue; after: Prisma.InputJsonValue };
};

/** Работа поддержки внутри заказа: правка получателя, письма, заметки, статус из СДЭК и журнал. Деньги и отмены — в AdminOrdersService */
@Injectable()
export class OrderSupportService {
  private readonly logger = new Logger('OrderSupport');

  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: DeliveryService,
    private readonly shipping: ShippingService,
    private readonly refunds: RefundsService,
    private readonly news: ShipmentNewsService,
    private readonly mail: MailTemplatesService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  private async find(number: string): Promise<Full> {
    const o = await this.prisma.order.findUnique({ where: { number }, include: FULL });
    if (!o) throw new NotFoundException({ message: 'Заказ не найден' });
    return o;
  }

  private parcel(o: Full, no: number) {
    const s = o.shipments.find((x) => x.no === no);
    if (!s) throw new NotFoundException({ message: 'Отправление не найдено' });
    return s;
  }

  // ─── правка получателя и адреса ──────────────────────────────────────

  async recipient(number: string, input: RecipientEditInput, admin: User) {
    await this.alone(number, async (o) => {
      const changed = CONTACTS.filter((f) => input[f] !== undefined && input[f] !== o[COLUMN[f]]);
      if (!changed.length) return;
      const parcels = o.shipments.filter(inHand);
      if (!parcels.length && changed.some((f) => f !== 'email')) throw new ConflictException({ message: 'Все посылки уже переданы в СДЭК: имя и телефон теперь можно изменить только там. Здесь меняется только email.' });
      const pick = (from: (f: (typeof CONTACTS)[number]) => string) => Object.fromEntries(changed.map((f) => [f, from(f)]));
      await this.save(o, {
        parcels,
        contacts: Object.fromEntries(changed.map((f) => [COLUMN[f], input[f]])),
        fields: changed.map((f) => LABEL[f]),
        log: { action: 'order.recipient.update', entity: 'order', entityId: o.id, before: pick((f) => o[COLUMN[f]]), after: pick((f) => input[f]!) },
      }, admin);
    });
  }

  async address(number: string, no: number, input: AddressEditInput, admin: User) {
    await this.alone(number, async (o) => {
      const s = this.parcel(o, no);
      if (CLOSED.includes(s.status)) throw new ConflictException({ message: 'Отправление отменено, менять адрес незачем' });
      if (!inHand(s)) throw new ConflictException({ message: 'Посылка уже передана в СДЭК: адрес теперь можно изменить только там' });
      const was = addressOf(s);
      const next: AddressInput = { ...was };
      if (s.deliveryType === 'courier') for (const f of [...PLACE, 'comment'] as const) next[f] = (input[f] ?? was[f]) || undefined;
      else if (input.pvzCode && input.pvzCode !== was.pvzCode) {
        const point = await this.delivery.point(s.cityCode, was.city, input.pvzCode);
        Object.assign(next, { pvzCode: point.code, pvzAddress: point.address });
      }
      const gap = addressGap(next);
      if (gap) throw new BadRequestException({ message: gap.message, errors: { [gap.field]: gap.message } });
      const differs = (f: keyof AddressInput) => (next[f] || '') !== (was[f] || '');
      const fields = [PLACE.some(differs) && 'адрес', differs('pvzCode') && 'пункт выдачи', differs('comment') && 'комментарий курьеру'].filter((x) => x !== false);
      if (!fields.length) return;
      const address = addressLine(next);
      await this.save(o, {
        parcels: [s],
        place: { address, addressJson: next as unknown as Prisma.InputJsonValue, pvzCode: next.pvzCode ?? null },
        fields,
        log: { action: 'order.address.update', entity: 'shipment', entityId: s.id, before: addressText(s.address, was), after: addressText(address, next) },
      }, admin);
    });
  }

  /**
   * Правки одного заказа идут по очереди: пока СДЭК отвечает, вторая увидела бы прежние данные, и в накладной остались
   * бы не те, что в заказе. Пять минут — на случай, если сервер остановится посередине.
   */
  private async alone(number: string, edit: (o: Full) => Promise<void>) {
    const { id } = await this.find(number);
    if ((await this.limits.count(`rl:order.edit:${id}`, 300)).count > 1) throw new ConflictException({ message: 'Этот заказ сейчас меняет другой сотрудник. Повторите через минуту' });
    try {
      const o = await this.find(number);
      if (o.user.deletedAt) throw new BadRequestException({ message: 'Аккаунт покупателя удалён, заказ хранится только для учёта' });
      if (o.status === 'cancelled') throw new ConflictException({ message: 'Заказ отменён, менять в нём нечего' });
      await edit(o);
    } finally {
      await this.limits.reset('order.edit', id);
    }
  }

  /** Сначала СДЭК, потом база: если он откажет или промолчит, в заказе останутся прежние данные, а сотрудник прочитает почему */
  private async save(o: Full, e: Edit, admin: User) {
    const mailOnly = e.fields.every((f) => f === LABEL.email);
    const sent: Shipment[] = [];
    try {
      for (const s of e.parcels) {
        if (waybillBusy(s)) throw new ConflictException({ message: `Накладную по отправлению ${s.no} сейчас создают. Повторите через минуту` });
        if (s.cdekUuid) await this.toCdek(s, destinationOf({ ...s, ...e.place } as Shipment, { ...o, ...e.contacts }), sent, mailOnly);
      }
      await this.news.announce(...(await this.toBase(o, e, admin)));
    } catch (err) {
      // Одну накладную СДЭК уже изменил, а дальше не вышло: возвращаем прежние данные, чтобы они не разошлись с заказом
      for (const s of sent) {
        await this.delivery.provider.updateOrder(s.cdekUuid!, destinationOf(s, o)).then(
          (r) => r.state !== 'updated' && this.logger.error(`накладная ${o.number}-${s.no}: прежние данные не вернулись, ${r.state}`),
          (x: Error) => this.logger.error(`накладная ${o.number}-${s.no}: прежние данные не вернулись: ${x.message}`),
        );
      }
      throw err;
    }
  }

  private async toCdek(s: Shipment, to: Parameters<DeliveryService['provider']['updateOrder']>[1], sent: Shipment[], mailOnly: boolean) {
    const r = await this.delivery.provider.updateOrder(s.cdekUuid!, to).catch((e) => {
      throw e instanceof ExternalUnavailable ? new BadGatewayException({ message: 'СДЭК не ответил, поэтому в заказе ничего не изменилось. Сохраните ещё раз через несколько минут' }) : e;
    });
    switch (r.state) {
      case 'updated':
        return void sent.push(s);
      case 'pending':
        throw new ConflictException({ message: 'СДЭК ещё проверяет изменения, в заказе пока прежние данные. Сохраните ещё раз через минуту' });
      case 'invalid':
        throw new BadRequestException({ message: `СДЭК не принял изменения: ${r.reason}` });
      case 'moved': {
        sent.push(s);
        const message = `Пункт ${to.to.pvzCode} не может принять эту посылку, СДЭК предлагает вместо него ${r.point}. Выберите его или другой`;
        throw new BadRequestException({ message, errors: { pvzCode: message } });
      }
      case 'taken':
        // Пусть карточка сразу покажет, что посылка уехала
        await this.shipping.sync(s.id).catch((e: Error) => this.logger.warn(`статус ${s.id}: ${e.message}`));
        // Письма шлём мы сами, поэтому новый email нужен и без СДЭК
        if (mailOnly) return;
        throw new ConflictException({ message: `СДЭК уже принял отправление ${s.no}: данные в нём теперь можно изменить только там. Обновите страницу` });
      case 'gone': {
        // Заказ удалили в кабинете СДЭК: накладная снимается, поставщик оформит новую — уже с новыми данными
        await this.shipping.sync(s.id);
        const now = await this.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
        if (now.cdekUuid === s.cdekUuid) throw new ConflictException({ message: `СДЭК пока не видит накладную отправления ${s.no}. Повторите через две минуты` });
        s.cdekUuid = now.cdekUuid;
      }
    }
  }

  private async toBase(o: Full, e: Edit, admin: User): Promise<string[]> {
    const at = new Date();
    return this.prisma.$transaction(async (tx) => {
      await this.refunds.lockOrder(tx, o.id);
      await tx.$queryRaw`SELECT id FROM shipments WHERE "orderId" = ${o.id}::uuid ORDER BY id FOR UPDATE`;
      const now = await tx.order.findUniqueOrThrow({ where: { id: o.id }, include: FULL });
      if (now.status === 'cancelled') throw new ConflictException({ message: 'Заказ только что отменили, менять в нём нечего' });
      const parcels = now.shipments.filter((s) => e.parcels.some((x) => x.id === s.id));
      // Накладная появилась, пока мы ждали СДЭК: в ней прежние данные
      const stale = parcels.find((s) => waybillBusy(s) || s.cdekUuid !== e.parcels.find((x) => x.id === s.id)!.cdekUuid);
      if (stale) throw new ConflictException({ message: `Накладная отправления ${stale.no} только что изменилась. Сохраните ещё раз через минуту` });
      const live = parcels.filter((s) => !CLOSED.includes(s.status));
      if (e.place && !live.length) throw new ConflictException({ message: 'Отправление только что отменили, менять адрес незачем' });
      // Почта для чека уже ушла в ЮKassa вместе с платежом: забываем ссылку, и оплата создаст новый — с нынешней почтой
      const again = now.status === 'pending_payment' && e.contacts?.recipientEmail ? { confirmationUrl: null } : {};
      if (e.contacts) await tx.order.update({ where: { id: o.id }, data: { ...e.contacts, ...again } });
      if (e.place) await tx.shipment.update({ where: { id: live[0].id }, data: e.place });
      await this.audit.record(tx, admin.id, e.log.action, e.log.entity, e.log.entityId, { number: o.number, before: e.log.before, after: e.log.after });
      // Все посылки уже уехали, изменился только email — запись остаётся у первой неотменённой
      const told = live.length ? live : now.shipments.filter((s) => !CLOSED.includes(s.status)).slice(0, 1);
      const ids: string[] = [];
      for (const s of told) ids.push((await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: 'recipient_changed', note: e.fields.join(', '), at, bySupport: true } })).id);
      return ids;
    });
  }

  // ─── статус, письма, заметки ─────────────────────────────────────────

  /** То же, что делает ежечасный опрос, но сейчас и по одной посылке */
  async refresh(number: string, no: number, admin: User) {
    const s = this.parcel(await this.find(number), no);
    if (!s.cdekUuid) throw new BadRequestException({ message: 'Накладной СДЭК ещё нет, узнавать статус не у кого' });
    await this.limits.hit('order.refresh', s.id, 6, 60);
    await this.shipping.refresh(s.id);
    const now = await this.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { status: true } });
    await this.audit.log(admin.id, 'order.delivery.sync', 'shipment', s.id, { number, from: s.status, to: now.status });
  }

  /** Отправить покупателю письмо ещё раз — с нынешними данными и на нынешний адрес. Отметок о письме и сообщений поставщику не меняет */
  async resend(number: string, id: string, admin: User) {
    const o = await this.find(number);
    if (o.user.deletedAt) throw new BadRequestException({ message: 'Аккаунт покупателя удалён, писать некому' });
    const letter = (await this.letters(o)).find((l) => l.id === id);
    if (!letter) throw new ConflictException({ message: 'Это письмо уже неактуально: с тех пор в заказе что-то изменилось. Обновите страницу' });
    await this.limits.hit('order.letter', `${o.id}:${id}`, 1, 60);
    await this.limits.hit('order.letters', o.id, 10, 3600);
    await this.audit.log(admin.id, 'order.letter.resend', 'order', o.id, { number, letter: letter.title, to: o.recipientEmail });
    await this.mail.later(letter.key, o.recipientEmail, letter.vars);
  }

  private async letters(o: Pick<Full, 'id' | 'number' | 'status' | 'total' | 'paidNotifiedAt'> & { shipments: Shipment[] }) {
    // «Заказ оплачен» обещает дату доставки: всё вручено или дата прошла — обещать нечего
    const ahead = o.shipments.some((s) => s.eta && s.eta > new Date() && (inHand(s) || ['handed_over', 'in_transit', 'ready_for_pickup'].includes(s.status)));
    const paid = o.status === 'paid' && o.paidNotifiedAt && ahead ? paidLetter(o) : null;
    return [...(paid ? [{ id: PAID, no: null, title: MAIL_TEMPLATES[paid.key].title, at: o.paidNotifiedAt!, ...paid }] : []), ...(await this.news.letters(o.id))];
  }

  async note(number: string, text: string, admin: User) {
    const o = await this.find(number);
    if (o.user.deletedAt) throw new BadRequestException({ message: 'Аккаунт покупателя удалён: заметки о нём больше не храним' });
    await this.prisma.$transaction(async (tx) => {
      await tx.orderNote.create({ data: { orderId: o.id, authorId: admin.id, text } });
      await this.audit.record(tx, admin.id, 'order.note.add', 'order', o.id, { number });
    });
  }

  // ─── карточка ────────────────────────────────────────────────────────

  /** Что сотруднику можно сделать с заказом, заметки, письма и журнал */
  async card(o: Carded) {
    const closed = o.status === 'cancelled' || Boolean(o.user.deletedAt);
    const [notes, letters, log, lead] = await Promise.all([
      this.prisma.orderNote.findMany({ where: { orderId: o.id }, orderBy: { createdAt: 'desc' }, include: { author: { select: { email: true, deletedAt: true } } } }),
      o.user.deletedAt ? [] : this.letters(o),
      this.journal(o),
      o.status === 'pending_payment' ? this.prisma.premiumLead.findUnique({ where: { orderId: o.id }, select: { id: true } }) : null,
    ]);
    return {
      canEditRecipient: !closed && o.shipments.some(inHand),
      canEditEmail: !closed,
      canNote: !o.user.deletedAt,
      editable: closed ? [] : o.shipments.filter(inHand).map((s) => s.no),
      /** Неоплаченный заказ премиум-клиента: ссылку на оплату отправляют из заявки */
      premiumLeadId: lead?.id ?? null,
      notes: notes.map((n) => ({ id: n.id, text: n.text, at: n.createdAt, author: n.author && !n.author.deletedAt ? n.author.email : 'аккаунт удалён' })),
      letters: letters.map((l) => ({ id: l.id, no: l.no, title: l.title, at: l.at })),
      log,
    };
  }

  /** Журнал этого заказа: действия сотрудников и поставщика со всеми его частями */
  private async journal(o: Carded) {
    const no = new Map<string, number>(o.shipments.flatMap((s) => [[s.id, s.no] as const, ...s.returns.map((r) => [r.id, s.no] as const)]));
    const rows = await this.prisma.auditLog.findMany({
      where: {
        OR: [
          { entity: 'order', entityId: o.id },
          { entity: 'shipment', entityId: { in: o.shipments.map((s) => s.id) } },
          { entity: 'return', entityId: { in: o.shipments.flatMap((s) => s.returns.map((r) => r.id)) } },
          { entity: 'refund', entityId: { in: o.refunds.map((r) => r.id) } },
          // Печать — одна запись на пачку отправлений поставщика: ищем её по составу
          ...o.shipments.map((s) => ({ entity: 'supplier', entityId: s.supplierId, action: { startsWith: 'shipment.print_' }, data: { path: ['shipments'], array_contains: [s.id] } })),
          { entity: 'premium_lead', action: { startsWith: 'premium.lead.order' }, data: { path: ['orderNumber'], equals: o.number } },
        ],
      },
      orderBy: { at: 'desc' },
      take: LOG_LIMIT,
      include: { actor: { select: { email: true, deletedAt: true } } },
    });
    const printed = (data: Prisma.JsonValue) => o.shipments.find((s) => (data as { shipments?: string[] } | null)?.shipments?.includes(s.id))?.no;
    return rows.map((r) => ({ id: r.id, ...journalLine(r, no.get(r.entityId ?? '') ?? (r.entity === 'supplier' ? printed(r.data) : undefined) ?? null) }));
  }
}
