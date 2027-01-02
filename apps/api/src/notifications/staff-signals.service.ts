import { BadRequestException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { MODERATION_SLA_HOURS, STAFF_EVENTS, canAccess, plural, type StaffEvent } from '@aesculap/shared';
import type { StaffSignal, User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { JobsService } from '../common/jobs.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { PrismaService } from '../common/prisma.service';
import { StaffMailService, type StaffSignalText } from '../common/staff-mail.service';
import { WAITING } from '../common/waiting';
import { config } from '../config';
import { sentBefore } from '../products/moderation-rules';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const SWEEP_JOB = 'staff.sweep';
const SWEEP_MS = 20 * SEC;
/** Время строке ставят до фиксации, а видна она после: транзакция длится до 5 секунд. Совсем свежие не трогаем, иначе опоздавшая осталась бы позади границы */
const LAG = 10 * SEC;
/** Импорт отправляет товары по одному несколько минут: ждём, пока поток стихнет, но не дольше LONGEST */
const QUIET = 2 * MIN;
const LONGEST = 15 * MIN;
/** Фид с правками приходит каждый час, а карточку могут сохранить десять раз подряд — сводка не чаще раза в час */
const DIGEST_EVERY = HOUR;
/** Поток заявок с разных адресов не должен завалить почту: после BURST писем за час — не чаще раза в BURST_PAUSE */
const BURST = 10;
const BURST_PAUSE = 10 * MIN;
/** Письмо не приняли ни очередь, ни почта — досылаем. Не сразу: совсем свежий сигнал прямо сейчас может рассылать другой процесс */
const RETRY_AFTER = MIN;
const RETRY_FOR = 3 * DAY;
/** Сколько названий помещаем в письмо */
const LIST = 10;

type Range = { gt: Date; lte: Date };
type Found = { first: Date; last: Date };
/** digest — сводкой; find — дёшево проверить, есть ли новое; letter — само письмо, null — пока собирали, всё уже разобрали */
type Source = { digest?: true; find: (at: Range) => Promise<Found | null>; letter: (at: Range, now: Date) => Promise<StaffSignalText | null> };

const between = (...dates: (Date | null)[]): Found | null => {
  const at = dates.filter((d) => d !== null).map(Number);
  return at.length ? { first: new Date(Math.min(...at)), last: new Date(Math.max(...at)) } : null;
};
/** Название и ассортимент вписал кто угодно: ссылка из них стала бы в письме живой, а перевод строки — похож на наш текст */
const plain = (v: string, max = 120) => {
  const s = v.replace(/[a-z][a-z\d+.-]*:\/\//gi, '').replace(/\.(?=\S)/g, '. ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
};
const listOf = (lines: string[], total: number) => [...lines, ...(total > lines.length ? [`и ещё ${total - lines.length}`] : [])].join('\n');
const goods = (n: number) => `${n} ${plural(n, 'товар', 'товара', 'товаров')}`;
const edits = (n: number) => `${n} ${plural(n, 'правка', 'правки', 'правок')}`;
const both = (news: number, revisions: number, joint: string) => [news && goods(news), revisions && edits(revisions)].filter(Boolean).join(joint);

/**
 * Сигналы сотрудникам о новом в их разделах: заявки, реквизиты, вопросы стилисту — сразу, модерация — сводкой.
 *
 * Отдельно о событиях никто не сообщает: строки разделов и есть очередь, у каждой уже записаны статус и время. Раз в 20
 * секунд сравниваем их с границей прошлого сигнала (StaffSignal.until) — поэтому ни новый путь на модерацию, ни падение
 * сразу после записи сигнал не теряют. О возвратах и проблемах заказов сообщает ShipmentNewsService через AlertService.
 */
@Injectable()
export class StaffSignalsService implements OnApplicationBootstrap {
  private readonly logger = new Logger('StaffSignals');

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly mail: MailTemplatesService,
    private readonly staff: StaffMailService,
    private readonly audit: AuditService,
  ) {}

  async onApplicationBootstrap() {
    this.jobs.register(SWEEP_JOB, () => this.sweep(), { lane: 'staff' });
    await this.jobs.repeat(SWEEP_JOB, SWEEP_MS);
  }

  async sweep(now = new Date()) {
    const failed: Error[] = [];
    const attempt = (what: string, run: () => Promise<unknown>) =>
      run().catch((e: Error) => {
        this.logger.error(`${what}: ${e.message}`);
        failed.push(e);
      });
    const unsent = await this.prisma.staffSignal.findMany({ where: { sentAt: null, createdAt: { gt: new Date(now.getTime() - RETRY_FOR), lt: new Date(now.getTime() - RETRY_AFTER) } }, orderBy: { createdAt: 'asc' }, take: 50 });
    for (const s of unsent) await attempt(s.event, () => this.deliver(s));
    for (const [event, source] of Object.entries(this.sources) as [StaffEvent, Source][]) {
      await attempt(event, async () => {
        const s = await this.collect(event, source, now);
        if (s) await this.deliver(s);
      });
    }
    // Один раздел остальным не мешает, но о сбое должны узнать: упавшая задача попадает в чат ошибок
    if (failed.length) throw failed[0];
  }

  /** Новый сигнал, если пора. Граница — время последней строки, вошедшей в письмо */
  private async collect(event: StaffEvent, source: Source, now: Date): Promise<StaffSignal | null> {
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const last = await this.prisma.staffSignal.findFirst({ where: { event }, orderBy: { until: 'desc' } });
    if (last && source.digest && last.createdAt > ago(DIGEST_EVERY)) return null;
    if (last && !source.digest && last.createdAt > ago(BURST_PAUSE) && (await this.prisma.staffSignal.count({ where: { event, createdAt: { gt: ago(HOUR) } } })) >= BURST) return null;
    // Первый запуск: о том, что ждёт давно, не пишем — это видно по счётчикам в меню
    const at = { gt: last?.until ?? ago(DAY), lte: ago(LAG) };
    const found = await source.find(at);
    if (!found || (source.digest && found.last > ago(QUIET) && found.first > ago(LONGEST))) return null;
    const letter = await source.letter({ gt: at.gt, lte: found.last }, now);
    if (!letter) return null;
    // Тот же сигнал уже записал другой процесс — второго письма не будет
    const [created] = await this.prisma.staffSignal.createManyAndReturn({ data: { event, until: found.last, createdAt: now, ...letter }, skipDuplicates: true });
    return created ?? null;
  }

  /** Кому поставили в очередь, отмечаем сразу: сбой на втором получателе не пришлёт первому ещё одно письмо */
  private async deliver(s: StaffSignal) {
    let missed = 0;
    for (const r of await this.staff.recipients(s.event as StaffEvent)) {
      if (s.sentTo.includes(r.id)) continue;
      if (await this.mail.later('staff.signal', r.email, this.staff.signal(s))) await this.prisma.staffSignal.update({ where: { id: s.id }, data: { sentTo: { push: r.id } } });
      else missed++;
    }
    if (!missed) await this.prisma.staffSignal.update({ where: { id: s.id }, data: { sentAt: new Date() } });
  }

  // ─── откуда берутся сигналы ──────────────────────────────────────────

  private readonly sources: Partial<Record<StaffEvent, Source>> = {
    application: {
      find: async (createdAt) => {
        const r = await this.prisma.supplierApplication.aggregate({ where: { ...WAITING.application, createdAt }, _min: { createdAt: true }, _max: { createdAt: true } });
        return between(r._min.createdAt, r._max.createdAt);
      },
      letter: async (createdAt) => {
        const where = { ...WAITING.application, createdAt };
        const [total, rows] = await Promise.all([
          this.prisma.supplierApplication.count({ where }),
          this.prisma.supplierApplication.findMany({ where, orderBy: { createdAt: 'asc' }, take: LIST, select: { id: true, company: true, assortment: true } }),
        ]);
        if (!rows.length) return null;
        if (total === 1) return { title: `Новая заявка поставщика: ${plain(rows[0]!.company)}`, body: `Ассортимент: ${plain(rows[0]!.assortment, 300)}\nКонтакты — в заявке.`, link: `/admin/applications#${rows[0]!.id}` };
        return { title: `Новые заявки поставщиков: ${total}`, body: listOf(rows.map((r) => plain(r.company)), total), link: '/admin/applications' };
      },
    },

    requisites: {
      find: async (createdAt) => {
        const r = await this.prisma.payoutRequest.aggregate({ where: { ...WAITING.requisites, createdAt }, _min: { createdAt: true }, _max: { createdAt: true } });
        return between(r._min.createdAt, r._max.createdAt);
      },
      letter: async (createdAt) => {
        const where = { ...WAITING.requisites, createdAt };
        const [total, first, rows] = await Promise.all([
          this.prisma.payoutRequest.count({ where }),
          this.prisma.payoutRequest.count({ where: { AND: [where, { supplier: { payoutStatus: { not: 'active' } } }] } }),
          this.prisma.payoutRequest.findMany({ where, orderBy: { createdAt: 'asc' }, take: LIST, select: { supplier: { select: { id: true, legalName: true, payoutStatus: true } } } }),
        ]);
        if (!rows.length) return null;
        const line = ({ supplier: s }: (typeof rows)[number]) => `${s.payoutStatus === 'active' ? 'Поставщик меняет реквизиты' : 'Поставщик прислал реквизиты'}: ${plain(s.legalName)}`;
        const check = [
          ...(first ? [`Пока первые реквизиты не проверены, выплат нет${config.storefrontRequirePayouts ? ', а товары скрыты с витрины' : ''}.`] : []),
          ...(first < total ? ['Тому, кто меняет реквизиты, до вашего решения платим на прежний счёт.'] : []),
          'Перед решением позвоните поставщику по телефону, который знали раньше, и убедитесь, что реквизиты прислал он.',
        ].join(' ');
        return total === 1 ? { title: line(rows[0]!), body: check, link: `/admin/suppliers/${rows[0]!.supplier.id}` } : { title: `Реквизиты на проверке: ${total}`, body: `${listOf(rows.map(line), total)}\n\n${check}`, link: '/admin/payouts' };
      },
    },

    stylist: {
      find: async (createdAt) => {
        const r = await this.prisma.stylistRequest.aggregate({ where: { ...WAITING.stylist, createdAt }, _min: { createdAt: true }, _max: { createdAt: true } });
        return between(r._min.createdAt, r._max.createdAt);
      },
      letter: async (createdAt) => {
        const total = await this.prisma.stylistRequest.count({ where: { ...WAITING.stylist, createdAt } });
        return total ? { title: total === 1 ? 'Новый вопрос стилисту' : `Новые вопросы стилисту: ${total}`, body: 'Вопрос и анкета покупателя — в разделе «Консультации стилиста».', link: '/admin/stylist' } : null;
      },
    },

    moderation: {
      digest: true,
      find: async (at) => {
        const [p, r] = await Promise.all([
          this.prisma.product.aggregate({ where: { ...WAITING.product, submittedAt: at }, _min: { submittedAt: true }, _max: { submittedAt: true } }),
          this.prisma.productRevision.aggregate({ where: { ...WAITING.revision, createdAt: at }, _min: { createdAt: true }, _max: { createdAt: true } }),
        ]);
        return between(p._min.submittedAt, p._max.submittedAt, r._min.createdAt, r._max.createdAt);
      },
      letter: async (at, now) => {
        const late = new Date(now.getTime() - MODERATION_SLA_HOURS * HOUR);
        const [products, revisions, ...queue] = await Promise.all([
          this.prisma.product.groupBy({ by: ['supplierId'], where: { ...WAITING.product, submittedAt: at }, _count: { _all: true } }),
          this.prisma.productRevision.findMany({ where: { ...WAITING.revision, createdAt: at }, select: { product: { select: { supplierId: true } } } }),
          this.prisma.product.count({ where: WAITING.product }),
          this.prisma.productRevision.count({ where: WAITING.revision }),
          this.prisma.product.count({ where: { ...WAITING.product, ...sentBefore(late) } }),
          this.prisma.productRevision.count({ where: { ...WAITING.revision, createdAt: { lt: late } } }),
        ]);
        const per = new Map(products.map((p) => [p.supplierId, { news: p._count._all, edits: 0 }]));
        for (const { product } of revisions) {
          const n = per.get(product.supplierId) ?? { news: 0, edits: 0 };
          per.set(product.supplierId, { ...n, edits: n.edits + 1 });
        }
        if (!per.size) return null;
        const top = [...per].sort(([, a], [, b]) => b.news + b.edits - a.news - a.edits).slice(0, LIST);
        const names = new Map((await this.prisma.supplier.findMany({ where: { id: { in: top.map(([id]) => id) } }, select: { id: true, legalName: true } })).map((s) => [s.id, s.legalName]));
        const news = [...per.values()].reduce((s, n) => s + n.news, 0);
        const [waitingNew, waitingEdits, lateNew, lateEdits] = queue as [number, number, number, number];
        return {
          title: `Новое на модерации: ${both(news, revisions.length, ' и ')}`,
          body: `${listOf(top.map(([id, n]) => `${plain(names.get(id) ?? '')}: ${both(n.news, n.edits, ', ')}`), per.size)}\n\nВсего в очереди: ${waitingNew + waitingEdits}, из них дольше ${MODERATION_SLA_HOURS} часов — ${lateNew + lateEdits}.`,
          link: news ? '/admin/moderation' : '/admin/moderation?tab=revisions',
        };
      },
    },

    content: {
      digest: true,
      find: async (submittedAt) => {
        const where = { ...WAITING.content, submittedAt };
        const span = { _min: { submittedAt: true }, _max: { submittedAt: true } } as const;
        const [a, c] = await Promise.all([this.prisma.article.aggregate({ where, ...span }), this.prisma.collection.aggregate({ where, ...span })]);
        return between(a._min.submittedAt, a._max.submittedAt, c._min.submittedAt, c._max.submittedAt);
      },
      letter: async (submittedAt) => {
        const count = async (where: object) => (await this.prisma.article.count({ where })) + (await this.prisma.collection.count({ where }));
        const [fresh, waiting] = [await count({ ...WAITING.content, submittedAt }), await count(WAITING.content)];
        return fresh ? { title: `Новые материалы журнала на модерации: ${fresh}`, body: `Всего в очереди: ${waiting}.`, link: '/admin/content' } : null;
      },
    },

    review: {
      digest: true,
      // Правка отзыва снова отправляет его на модерацию, а отдельного времени отправки нет: очередь раздела тоже идёт по updatedAt
      find: async (updatedAt) => {
        const r = await this.prisma.review.aggregate({ where: { ...WAITING.review, updatedAt }, _min: { updatedAt: true }, _max: { updatedAt: true } });
        return between(r._min.updatedAt, r._max.updatedAt);
      },
      letter: async (updatedAt) => {
        const [fresh, waiting] = await Promise.all([this.prisma.review.count({ where: { ...WAITING.review, updatedAt } }), this.prisma.review.count({ where: WAITING.review })]);
        return fresh ? { title: `Новые отзывы на модерации: ${fresh}`, body: `Всего в очереди: ${waiting}.`, link: '/admin/reviews' } : null;
      },
    },
  };

  // ─── настройки сотрудника ────────────────────────────────────────────

  /** Только события своих разделов: остальные ему и так не приходят */
  async settings(user: User) {
    const st = await this.prisma.staffNotificationSetting.findUnique({ where: { userId: user.id } });
    const events = Object.entries(STAFF_EVENTS).filter(([, e]) => canAccess(user.staffRole, e.area)).map(([id, e]) => ({ id, label: e.label }));
    return { email: user.email, events, mutedEvents: (st?.mutedEvents ?? []).filter((id) => events.some((e) => e.id === id)) };
  }

  async saveSettings(user: User, mutedEvents: StaffEvent[]) {
    if (mutedEvents.some((id) => !canAccess(user.staffRole, STAFF_EVENTS[id].area))) throw new BadRequestException({ message: 'Раздел этого сигнала вам не открыт — обновите страницу' });
    await this.prisma.staffNotificationSetting.upsert({ where: { userId: user.id }, update: { mutedEvents }, create: { userId: user.id, mutedEvents } });
    await this.audit.log(user.id, 'staff.notifications', 'user', user.id, { mutedEvents });
    return this.settings(user);
  }
}
