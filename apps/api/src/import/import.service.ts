import { NotificationsService } from '../notifications/notifications.service';
import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { MAX_PHOTOS, MIN_PHOTOS, PACK_FIELDS, SUPPLIER_WORKS, cut, normalizeHeight, normalizeSize, plural, sizeExample, toKopecks, type ImportMappingInput } from '@aesculap/shared';
import { Prisma, type ImportJob, type ImportStatus, type ProductVariant, type Supplier, type User } from '@prisma/client';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AuditService } from '../common/audit.service';
import { JobsService, type JobRun } from '../common/jobs.service';
import { MailService } from '../common/mail.service';
import { RateLimitService } from '../common/rate-limit.service';
import { StockService, feedMoment, type StockReport } from '../common/stock.service';
import { repriceSales } from '../promotions/price';
import { PrismaService } from '../common/prisma.service';
import { shortId, slugify } from '../common/slug';
import { StorageService } from '../common/storage.service';
import { config } from '../config';
import { retryDeadlock } from '../common/deadlock';
import { MediaService } from '../products/media.service';
import { hideEmpty, mergeVariants, moveVariant, reopenEmpty, settleMoves } from '../products/variant-moves';
import { RestockService } from '../favorites/restock.service';
import { pickText, type RevisionData } from '../products/products.service';
import { fetchRemote, RemoteFetchError } from '../products/remote-fetch';
import { lower, sizeMappingKey, sizeOfKey } from './match';
import { MAX_ROWS, ParseError, type Parsed } from './parse';
import { parseInWorker } from './parse-worker';
import { knownBy, relink, replaced, type CatalogProduct, type KnownVariant, type Relink } from './relink';
import { explain, fieldLabel, summarize, validateRows, type Dictionaries, type Issue, type Payload, type ProductGroup, type ReportRow, type SummaryLine, type Unknown } from './validate';

/** 10 000 предложений с описаниями — до 15 МБ */
const MAX_FEED_MB = 20;
const RUNNING: ImportStatus[] = ['queued', 'checking', 'applying'];
/** Самый большой импорт занимает минуты; шаг длится дольше двух часов — значит, его прервали */
const STUCK_MS = 2 * 3_600_000;
/** Задачи импорта в очереди уже нет, а сам он «идёт»: две минуты — запас на постановку в очередь */
const LOST_MS = 2 * 60_000;
/** Фото качается с чужого сервера: сбой там — ещё четыре попытки, через 1, 2, 4 и 8 минут */
const PHOTO_ATTEMPTS = 5;
const PHOTO_BACKOFF_MS = 60_000;
const MAX_ERRORS = 200;
const MAX_PHOTO_ERRORS = 500;
/** Отчёт по строкам храним у стольких последних импортов каждого вида */
const KEEP_REPORTS = 20;
/** Пропала такая доля вещей — фид выгрузился не целиком. На паре вещей доля ничего не значит */
const MISSING_SHARE = 0.3;
const MISSING_MIN = 3;
/** Тяжёлые столбцы — до десятка мегабайт на импорт: нужны только при записи и в отчёте, а экран опрашивает список раз в 2 секунды */
const HEAVY = { payload: true, report: true } as const;
/** Почему фид ждёт решения поставщика: в нём нет многих товаров или под прежними SKU другие */
type HoldKind = 'missing' | 'replaced';
/** Раздел верхнего уровня: в справочнике два уровня категорий */
const rootOf = (categories: { id: string; parentId: string | null }[]) => {
  const parent = new Map(categories.map((c) => [c.id, c.parentId]));
  return (id: string) => parent.get(id) ?? id;
};
type LightJob = Omit<ImportJob, keyof typeof HEAVY>;
type Report = { rows: ReportRow[]; issues: Issue[] };
/** Проверка, каким фидам пора синхронизироваться, — раз в 10 минут; частота фида — 1, 6 или 24 ч (не чаще раза в час) */
const FEED_TICK_MS = 10 * 60_000;
const HOUR_MS = 3600_000;
export const FEED_EVERY_HOURS = [1, 6, 24] as const;
/** Ошибок подряд до автоматической паузы фида */
export const FEED_MAX_FAILURES = 3;

const WITH_VARIANTS = { specialties: true, media: true, variants: true } satisfies Prisma.ProductInclude;
type KnownProduct = Prisma.ProductGetPayload<{ include: typeof WITH_VARIANTS }>;
/** Карточка проверена и на витрине (или скрыта самим поставщиком): изменения — только через модератора */
const live = (p: Pick<KnownProduct, 'moderationStatus'>) => ['published', 'hidden'].includes(p.moderationStatus);

@Injectable()
export class ImportService implements OnModuleInit {
  private readonly logger = new Logger('Import');

  /** Шаги импортов, которые идут сейчас: «check:<id>», «apply:<id>» */
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jobs: JobsService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly notifications: NotificationsService,
    private readonly restock: RestockService,
    private readonly limits: RateLimitService,
    private readonly stock: StockService,
  ) {}

  async onModuleInit() {
    this.jobs.register('import:check', (d: { jobId: string }, run: JobRun) => this.alone(`check:${d.jobId}`, () => this.check(d.jobId, run.resumed)));
    this.jobs.register('import:apply', (d: { jobId: string; claimed?: boolean }, run: JobRun) => this.alone(`apply:${d.jobId}`, () => this.apply(d.jobId, run.resumed || d.claimed)));
    this.jobs.register('import:photo', (d: { jobId: string; productId: string; url: string; index?: number }, run: JobRun) => this.fetchPhoto(d, run.last), { lane: 'photos' });
    // Имя задачи прежнее: планировщик в Redis обновится с «раз в 6 ч» на «раз в 10 мин»
    this.jobs.register('yml:sync-all', async () => {
      await this.closeInterrupted();
      await this.closeLost();
      await this.syncDueFeeds();
    });
    await this.jobs.repeat('yml:sync-all', FEED_TICK_MS);
  }

  // ─── запуск ──────────────────────────────────────────────────────────

  /**
   * Долгий обрыв связи с Redis — и очередь считает задачу брошенной и отдаёт её второй раз, хотя первая ещё пишет
   * товары. Вторая уходит: сервер API один, и всё, что идёт, видно здесь. Шаги различаются: запись может начаться
   * раньше, чем поставившая её проверка завершится.
   */
  private async alone(step: string, run: () => Promise<void>) {
    if (this.running.has(step)) return;
    this.running.add(step);
    try {
      await run();
    } finally {
      this.running.delete(step);
    }
  }

  /**
   * Перезапуск сервера посреди импорта продолжает его с того же шага (очередь отдаёт прерванную задачу снова). Если не
   * вышло и это, импорт остался бы «идущим» навсегда: через два часа закрываем его, и поставщик может начать заново.
   */
  async closeInterrupted(now = new Date(), supplierId?: string) {
    const old = new Date(now.getTime() - STUCK_MS);
    const r = await this.prisma.importJob.updateMany({
      where: {
        ...(supplierId ? { supplierId } : {}),
        status: { in: RUNNING },
        OR: [{ stepAt: { lt: old } }, { stepAt: null, createdAt: { lt: old } }],
      },
      data: { status: 'failed', failReason: 'Импорт прерван. Запустите его ещё раз.' },
    });
    if (r.count) this.logger.warn(`Прерванных импортов закрыто: ${r.count}`);
  }

  /**
   * Задачи импорта в очереди больше нет: очистили Redis, или она сама роняла сервер и исчерпала попытки. Продолжать его
   * некому, поэтому не ждём двух часов — иначе всё это время стоял бы и фид.
   */
  async closeLost(now = new Date(), supplierId?: string) {
    const old = new Date(now.getTime() - LOST_MS);
    const rows = await this.prisma.importJob.findMany({
      where: { ...(supplierId ? { supplierId } : {}), status: { in: RUNNING }, OR: [{ stepAt: { lt: old } }, { stepAt: null, createdAt: { lt: old } }] },
      select: { id: true, stepAt: true, status: true },
    });
    if (!rows.length) return;
    const queued = await Promise.all([this.jobs.unfinished('import:check'), this.jobs.unfinished('import:apply')]);
    if (queued.some((q) => q === null)) return;
    const alive = new Set(queued.flat().map((d) => (d as { jobId: string }).jobId));
    for (const r of rows) {
      if (alive.has(r.id) || this.running.has(`check:${r.id}`) || this.running.has(`apply:${r.id}`)) continue;
      // Прежний шаг — в условии: пока смотрели очередь, импорт мог перейти к следующему
      const u = await this.prisma.importJob.updateMany({ where: { id: r.id, status: r.status, stepAt: r.stepAt }, data: { status: 'failed', failReason: 'Импорт прерван. Запустите его ещё раз.' } });
      if (u.count) this.logger.warn(`Импорт ${r.id} прерван: его задачи нет в очереди`);
    }
  }

  /** Очередь недоступна — импорт не начнётся: сразу говорим об этом, а не оставляем его «в очереди» */
  private async start(name: 'import:check' | 'import:apply', jobId: string) {
    try {
      // Проверка, не сумевшая даже начаться (перезапускалась база), повторяется 7 минут: иначе импорт остался бы «в очереди»
      await (name === 'import:check' ? this.jobs.enqueue(name, { jobId }, { attempts: 5, backoffMs: 30_000 }) : this.jobs.enqueue(name, { jobId, claimed: true }, { attempts: 1 }));
    } catch (e) {
      if (this.jobs.inline) throw e;
      this.logger.error(`${name} ${jobId}: ${(e as Error).message}`);
      if (name === 'import:apply') await this.prisma.importJob.updateMany({ where: { id: jobId, status: 'applying' }, data: { status: 'checked' } });
      else await this.prisma.importJob.updateMany({ where: { id: jobId, status: 'queued' }, data: { status: 'failed', failReason: 'Сервис импорта временно недоступен. Повторите через несколько минут.' } });
      throw new ServiceUnavailableException({ message: 'Сервис импорта временно недоступен. Повторите через несколько минут.' });
    }
  }

  async uploadFile(supplier: Supplier, file: { originalname: string; buffer: Buffer }, actor: User) {
    const ext = file.originalname.toLowerCase().split('.').pop();
    if (ext !== 'xlsx' && ext !== 'csv') throw new BadRequestException({ message: 'Нужен файл XLSX или CSV по шаблону' });
    const job = await this.prisma.importJob.create({ data: { supplierId: supplier.id, source: 'file', fileName: cut(file.originalname, 200) } });
    const fileKey = `private/imports/${supplier.id}/${job.id}.${ext}`;
    await this.storage.put(fileKey, file.buffer);
    await this.prisma.importJob.update({ where: { id: job.id }, data: { fileKey } });
    await this.audit.log(actor.id, 'import.upload', 'import_job', job.id, { fileName: job.fileName });
    await this.start('import:check', job.id);
    return this.view(await this.prisma.importJob.findUniqueOrThrow({ where: { id: job.id }, omit: HEAVY }));
  }

  async setFeed(supplier: Supplier, url: string | null, actor: User) {
    await this.prisma.supplier.update({ where: { id: supplier.id }, data: { ymlFeedUrl: url } });
    // Новая ссылка — счётчик ошибок и пауза сбрасываются, частота остаётся
    await this.prisma.supplierFeedSchedule.upsert({
      where: { supplierId: supplier.id },
      create: { supplierId: supplier.id },
      update: { failures: 0, pausedAt: null, pauseReason: null },
    });
    await this.audit.log(actor.id, 'import.feed', 'supplier', supplier.id, { url });
    return url ? this.syncFeed(supplier.id) : null;
  }

  /** Синк фида: проверка и автоприменение (ручного шага нет — ТЗ §7.4). */
  async syncFeed(supplierId: string, now = new Date()) {
    const supplier = await this.prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } });
    if (!supplier.ymlFeedUrl) throw new BadRequestException({ message: 'Ссылка на фид не указана' });
    // Перезапуск сервера посреди синка оставлял импорт «идущим» навсегда, и фид больше не обновлялся
    await this.closeInterrupted(now, supplierId);
    await this.closeLost(now, supplierId);
    const running = await this.prisma.importJob.findFirst({ where: { supplierId, source: 'yml', status: { in: RUNNING } }, omit: HEAVY });
    if (running) return this.view(running);
    await this.forgetOld(supplierId);
    const job = await this.prisma.importJob.create({ data: { supplierId, source: 'yml', feedUrl: supplier.ymlFeedUrl, fileName: 'YML-фид', autoApply: true } });
    await this.start('import:check', job.id);
    // Только после постановки: иначе минутный сбой очереди отложил бы фид на весь срок, до суток
    await this.prisma.supplierFeedSchedule.upsert({ where: { supplierId }, create: { supplierId, lastRunAt: now }, update: { lastRunAt: now } });
    return this.view(await this.prisma.importJob.findUniqueOrThrow({ where: { id: job.id }, omit: HEAVY }));
  }

  /** Приостановленный фид заменяет новый, и применить старый уже нельзя; отчёты хранятся у последних импортов */
  private async forgetOld(supplierId: string) {
    await this.prisma.importJob.updateMany({ where: { supplierId, source: 'yml', status: 'checked' }, data: { payload: Prisma.DbNull } });
    await this.prisma.$executeRaw`
      UPDATE import_jobs j SET report = NULL WHERE j."supplierId" = ${supplierId}::uuid AND j.report IS NOT NULL
        AND (SELECT COUNT(*) FROM import_jobs n WHERE n."supplierId" = j."supplierId" AND n.source = j.source AND n."createdAt" > j."createdAt") >= ${KEEP_REPORTS}`;
  }

  /** «Синхронизировать» из кабинета: не чаще 10 раз в час, работает и на паузе */
  async syncFeedManual(supplierId: string) {
    await this.limits.hit('feed-sync', supplierId, 10, 3600);
    return this.syncFeed(supplierId);
  }

  /**
   * Задача по расписанию: фиды работающих и приостановленных поставщиков (к возобновлению продаж остатки должны быть свежими)
   * без паузы самого фида, у которых с прошлого запуска прошло everyHours (с запасом 5 минут на шаг планировщика). Возвращает id поставщиков, чей синк запущен.
   */
  async syncDueFeeds(now = new Date()) {
    const suppliers = await this.prisma.supplier.findMany({
      where: { status: { in: [...SUPPLIER_WORKS] }, ymlFeedUrl: { not: null }, OR: [{ feedSchedule: null }, { feedSchedule: { pausedAt: null } }] },
      select: { id: true, feedSchedule: true },
    });
    const started: string[] = [];
    for (const s of suppliers) {
      const every = Math.max(1, s.feedSchedule?.everyHours ?? 6) * HOUR_MS;
      const last = s.feedSchedule?.lastRunAt?.getTime();
      if (last && now.getTime() - last < every - 5 * 60_000) continue;
      try {
        await this.syncFeed(s.id, now);
        started.push(s.id);
      } catch (e) {
        this.logger.error(`Фид ${s.id}: ${(e as Error).message}`);
      }
    }
    return started;
  }

  async feedState(supplierId: string) {
    const [supplier, sch, last] = await Promise.all([
      this.prisma.supplier.findUniqueOrThrow({ where: { id: supplierId }, select: { ymlFeedUrl: true } }),
      this.prisma.supplierFeedSchedule.findUnique({ where: { supplierId } }),
      this.prisma.importJob.findFirst({ where: { supplierId, source: 'yml' }, orderBy: { createdAt: 'desc' }, omit: HEAVY }),
    ]);
    const everyHours = sch?.everyHours ?? 6;
    const paused = Boolean(sch?.pausedAt);
    return {
      url: supplier.ymlFeedUrl,
      everyHours,
      paused,
      pauseReason: (sch?.pauseReason as 'manual' | 'errors' | null) ?? null,
      pausedAt: sch?.pausedAt ?? null,
      failures: sch?.failures ?? 0,
      lastRunAt: sch?.lastRunAt ?? null,
      nextRunAt: supplier.ymlFeedUrl && !paused ? new Date(Math.max(Date.now(), (sch?.lastRunAt?.getTime() ?? Date.now()) + everyHours * HOUR_MS)) : null,
      lastJob: last ? this.view(last) : null,
    };
  }

  /** Частота и пауза фида. Включение после паузы сбрасывает счётчик ошибок. */
  async setFeedSchedule(supplier: Supplier, input: { everyHours: number; paused: boolean }, actor: User) {
    if (!(FEED_EVERY_HOURS as readonly number[]).includes(input.everyHours)) throw new BadRequestException({ message: 'Частота — каждый 1, 6 или 24 часа' });
    const cur = await this.prisma.supplierFeedSchedule.findUnique({ where: { supplierId: supplier.id } });
    const pause = input.paused ? { pausedAt: cur?.pausedAt ?? new Date(), pauseReason: cur?.pausedAt ? cur.pauseReason : 'manual' } : { pausedAt: null, pauseReason: null, failures: 0 };
    await this.prisma.supplierFeedSchedule.upsert({
      where: { supplierId: supplier.id },
      create: { supplierId: supplier.id, everyHours: input.everyHours, ...pause },
      update: { everyHours: input.everyHours, ...pause },
    });
    await this.audit.log(actor.id, 'import.feed_schedule', 'supplier', supplier.id, { everyHours: input.everyHours, paused: input.paused });
    return this.feedState(supplier.id);
  }

  /** Ошибка синка: уведомление в колокольчик; после FEED_MAX_FAILURES подряд — автоматическая пауза */
  private async feedFailed(supplierId: string, reason: string) {
    const sch = await this.prisma.supplierFeedSchedule.upsert({
      where: { supplierId },
      create: { supplierId, failures: 1 },
      update: { failures: { increment: 1 } },
    });
    if (sch.failures >= FEED_MAX_FAILURES && !sch.pausedAt) {
      await this.prisma.supplierFeedSchedule.update({ where: { supplierId }, data: { pausedAt: new Date(), pauseReason: 'errors' } });
      await this.notifyOwners(
        supplierId,
        'Синхронизация фида приостановлена',
        `${sch.failures} ошибки подряд, последняя: ${reason}. Проверьте ссылку и включите синк в разделе «Импорт».`,
      );
      return;
    }
    await this.notifyOwners(supplierId, 'Синхронизация фида не удалась', `Причина: ${reason}`);
  }

  async requestApply(supplier: Supplier, jobId: string, actor: User) {
    const job = await this.getJob(supplier.id, jobId);
    if (job.status !== 'checked') throw new BadRequestException({ message: 'Импорт ещё не проверен или уже применён' });
    if (job.totalRows - job.errorRows - job.skippedRows === 0) throw new BadRequestException({ message: 'Нет строк без ошибок' });
    // Приостановленный фид: пока поставщик думал, мог прийти новый
    if (job.source === 'yml' && (await this.prisma.importJob.count({ where: { supplierId: supplier.id, source: 'yml', createdAt: { gt: job.createdAt } } }))) {
      throw new BadRequestException({ message: 'Есть более новая выгрузка фида — смотрите её' });
    }
    // Сразу «идёт запись»: иначе экран увидел бы прежнее «проверен» и не стал ждать итога
    const taken = await this.prisma.importJob.updateMany({ where: { id: jobId, status: 'checked' }, data: { status: 'applying', stepAt: new Date() } });
    if (!taken.count) throw new BadRequestException({ message: 'Импорт ещё не проверен или уже применён' });
    await this.audit.log(actor.id, 'import.apply', 'import_job', jobId, job.holdReason ? { held: job.holdReason } : undefined);
    await this.start('import:apply', jobId);
    return this.view(await this.getJob(supplier.id, jobId));
  }

  // ─── проверка (dry-run) ──────────────────────────────────────────────

  async check(jobId: string, resumed = false) {
    const job = await this.prisma.importJob.findUniqueOrThrow({ where: { id: jobId } });
    // Прервались между проверкой и записью — остаётся поставить запись в очередь
    if (resumed && job.status === 'checked' && job.autoApply && !job.holdReason && job.totalRows > job.errorRows + job.skippedRows) return this.queueApply(jobId);
    // Импорт уже закрыт как прерванный (syncFeed), пока задача ждала очереди: вместо него идёт новый
    const taken = await this.prisma.importJob.updateMany({ where: { id: jobId, status: { in: ['queued', 'checking'] } }, data: { status: 'checking', stepAt: new Date() } });
    if (!taken.count) return;
    try {
      const askedAt = new Date();
      const { rows, dataAt } = await this.readRows(job);
      if (rows.length > MAX_ROWS) throw new ParseError(`В файле ${rows.length} строк — больше ${MAX_ROWS}. Разбейте на части.`);
      const yml = job.source === 'yml';
      const asOf = yml ? feedMoment(dataAt ?? askedAt) : (dataAt ?? job.dataAt ?? job.createdAt);
      const catalog = await this.catalog(job.supplierId);
      const d = await this.dictionaries(job.supplierId, catalog, yml, asOf);
      const v = validateRows(rows, d);
      const root = rootOf(d.categories);
      const link = relink(yml, v.payload, catalog, root);
      explain(v, link);
      const validRows = rows.length - v.errorRows - v.skipped;
      const cards = new Set([...catalog.map((x) => x.externalId), ...link.renamed.map((x) => x.externalId)]);
      const moved = new Set(link.moved.map((m) => m.sku));
      const newRows = v.payload.groups.filter((g) => !cards.has(g.externalId)).reduce((s, g) => s + g.variants.filter((x) => !moved.has(x.sku)).length, 0);
      const missing = yml && validRows > 0 ? await this.incomplete(job.supplierId, v.payload.present, v.report) : null;
      const others = yml && !missing ? await this.unconfirmed(replaced(link, v.payload.groups, catalog, root)) : [];
      const hold: { kind: HoldKind; reason: string } | null = missing
        ? { kind: 'missing', reason: missing }
        : others.length
          ? { kind: 'replaced', reason: `Под прежними SKU в фиде теперь другие товары: ${others.slice(0, 3).map((x) => `«${x.was}» → «${x.now}»`).join(', ')}${others.length > 3 ? ` и ещё ${others.length - 3}` : ''}.` }
          : null;
      const report: Report = { rows: v.report, issues: v.issues };
      await this.prisma.importJob.update({
        where: { id: jobId },
        data: {
          status: 'checked',
          checkedAt: new Date(),
          totalRows: rows.length,
          errorRows: v.errorRows,
          warningRows: v.warningRows,
          skippedRows: v.skipped,
          newProducts: newRows,
          updates: validRows - newRows,
          errors: [...v.issues.filter((i) => i.level === 'error'), ...v.issues.filter((i) => i.level === 'warning')].slice(0, MAX_ERRORS) as unknown as Prisma.InputJsonValue,
          summary: v.summary as unknown as Prisma.InputJsonValue,
          unknown: v.unknown as unknown as Prisma.InputJsonValue,
          report: report as unknown as Prisma.InputJsonValue,
          payload: v.payload as unknown as Prisma.InputJsonValue,
          photoErrors: [],
          holdReason: hold?.reason ?? null,
          holdKind: hold?.kind ?? null,
          dataAt: asOf,
        },
      });
      if (job.autoApply && validRows === 0) throw new ParseError(rows.length ? 'в фиде нет ни одной строки без ошибок' : 'в фиде нет товаров');
      if (hold) await this.feedHeld(job, hold);
      else if (job.autoApply) await this.queueApply(jobId);
    } catch (e) {
      const message = e instanceof ParseError || e instanceof RemoteFetchError ? e.message : 'Внутренняя ошибка при чтении файла';
      if (!(e instanceof ParseError || e instanceof RemoteFetchError)) this.logger.error(`check ${jobId}: ${(e as Error).stack}`);
      await this.prisma.importJob.update({ where: { id: jobId }, data: { status: 'failed', failReason: message } });
      if (job.source === 'yml') await this.feedFailed(job.supplierId, message);
    }
  }

  /** Подмену, которую поставщик уже подтвердил, помнит правка карточки: ждёт модератора или отклонена (applyGroup) */
  private async unconfirmed(list: ReturnType<typeof replaced>) {
    if (!list.length) return list;
    const revisions = await this.prisma.productRevision.findMany({ where: { productId: { in: list.map((x) => x.id) }, status: { in: ['pending', 'rejected'] } }, select: { productId: true, data: true } });
    return list.filter((x) => !revisions.some((r) => {
      const said = r.data as unknown as RevisionData;
      return r.productId === x.id && said.title === x.now && said.categoryId === x.categoryId;
    }));
  }

  /**
   * Фид выгрузился не целиком? Чего в нём нет, то снимается с продажи, и обрезанный файл обнулил бы весь каталог.
   * Вещи из категорий, которые поставщик решил не загружать, пропавшими не считаем.
   */
  private async incomplete(supplierId: string, present: string[], report: ReportRow[]): Promise<string | null> {
    const known = new Set([...present, ...report.filter((r) => r[4] === 'skipped').map((r) => r[2])]);
    const inStock = await this.prisma.productVariant.findMany({ where: { product: { supplierId }, fromFeed: true, stock: { gt: 0 } }, select: { sku: true, productId: true } });
    const missing = inStock.filter((v) => !known.has(v.sku));
    const products = new Set(inStock.map((v) => v.productId));
    const left = new Set(inStock.filter((v) => known.has(v.sku)).map((v) => v.productId));
    const share = Math.max(missing.length / inStock.length, (products.size - left.size) / products.size);
    if (missing.length < MISSING_MIN || !(share > MISSING_SHARE)) return null;
    return `В фиде нет ${missing.length} из ${inStock.length} ${plural(inStock.length, 'вещи', 'вещей', 'вещей')}, которые сейчас в наличии. Похоже, он выгрузился не целиком.`;
  }

  /** О том же самом при следующем синке не напоминаем: фид проверяется до раза в час */
  private async feedHeld(job: ImportJob, hold: { kind: HoldKind; reason: string }) {
    const prev = await this.prisma.importJob.findFirst({ where: { supplierId: job.supplierId, source: 'yml', createdAt: { lt: job.createdAt } }, orderBy: { createdAt: 'desc' }, select: { holdKind: true, status: true } });
    if (prev?.holdKind === hold.kind && prev.status === 'checked') return;
    if (hold.kind === 'missing') await this.notifyOwners(job.supplierId, 'Фид неполный, товары не изменились', `${hold.reason} Цены и остатки на сайте прежние. Проверьте выгрузку: полный фид загрузится сам. Если товаров действительно стало меньше, примените его в разделе «Импорт».`);
    else await this.notifyOwners(job.supplierId, 'Фид на паузе: под прежними SKU другие товары', `${hold.reason} Цены и остатки на сайте прежние: иначе в старых карточках продавались бы новые вещи. Если товары те же, примените фид в разделе «Импорт». Если другие — задайте им в выгрузке новые SKU.`);
  }

  private queueApply(jobId: string) {
    return this.jobs.enqueue('import:apply', { jobId }, { attempts: 1, patient: true });
  }

  private async readRows(job: ImportJob): Promise<Parsed> {
    if (job.source === 'yml') {
      const { data } = await fetchRemote(job.feedUrl!, MAX_FEED_MB * 1048576, /xml|text\/plain|octet-stream/, 60_000).catch((e: Error) => {
        throw new RemoteFetchError(`не удалось скачать фид: ${e.message}`);
      });
      return parseInWorker('yml', data);
    }
    const buffer = await readFile(this.storage.localPath(job.fileKey!));
    return parseInWorker(job.fileKey!.endsWith('.csv') ? 'csv' : 'xlsx', buffer);
  }

  /** Карточки и вещи поставщика: по ним импорт узнаёт, что уже есть */
  private async catalog(supplierId: string) {
    const rows = await this.prisma.product.findMany({
      where: { supplierId },
      select: {
        id: true, externalId: true, title: true, moderationStatus: true, manualOverride: true, autoHidden: true, category: { select: { id: true, parentId: true } },
        variants: { select: { id: true, sku: true, price: true, stock: true, stockAt: true, refusedStock: true, fromFeed: true, movedToId: true } },
      },
    });
    return rows.map(({ category, moderationStatus, ...p }) => ({ ...p, status: moderationStatus, root: category.parentId ?? category.id }) satisfies CatalogProduct & { variants: KnownVariant[] });
  }

  private async dictionaries(supplierId: string, catalog: Awaited<ReturnType<ImportService['catalog']>>, yml: boolean, asOf: Date): Promise<Dictionaries> {
    const [categories, colors, specialties, brands, mappings, supplier] = await Promise.all([
      this.prisma.category.findMany(),
      this.prisma.color.findMany(),
      this.prisma.specialty.findMany(),
      this.prisma.brand.findMany({ select: { name: true, sizeChart: true } }),
      this.prisma.supplierMapping.findMany({ where: { supplierId } }),
      this.prisma.supplier.findUniqueOrThrow({ where: { id: supplierId }, select: { legalName: true } }),
    ]);
    return {
      categories, colors, specialties, brands, mappings,
      supplierName: supplier.legalName,
      known: knownBy(yml, catalog, rootOf(categories), asOf),
    };
  }

  // ─── применение ──────────────────────────────────────────────────────

  /** resumed — запись уже начата: её прервал перезапуск или поставщик нажал «Применить». Товары пишутся по внешнему коду, повтор их не удваивает. */
  async apply(jobId: string, resumed = false) {
    const job = await this.prisma.importJob.findUniqueOrThrow({ where: { id: jobId } });
    const taken = await this.prisma.importJob.updateMany({ where: { id: jobId, status: resumed ? { in: ['checked', 'applying'] } : 'checked' }, data: { status: 'applying', stepAt: new Date() } });
    if (!taken.count) return;
    const p = job.payload as unknown as Payload | null;
    const source = job.source === 'yml' ? 'yml' : 'file';
    try {
      // Проверен прежней версией сайта или заменён новым фидом
      if (!p?.models) throw new ParseError('Данные проверки устарели. Загрузите файл ещё раз.');
      const brandIds = new Map<string, string>();
      const stocks: StockReport[] = [];
      const categories = await this.prisma.category.findMany({ select: { id: true, parentId: true } });
      const link = relink(source === 'yml', p, await this.catalog(job.supplierId), rootOf(categories));
      const moved = new Map<string, Relink['moved']>();
      for (const m of link.moved) moved.set(m.externalId, [...(moved.get(m.externalId) ?? []), m]);
      for (const { product, externalId } of link.renamed) await this.rename(product.id, externalId, source, p.groups.find((g) => g.externalId === externalId)!.photos.length);
      for (let i = 0; i < p.groups.length; i += 100) {
        const part = p.groups.slice(i, i + 100);
        const known = await this.prisma.product.findMany({ where: { supplierId: job.supplierId, externalId: { in: part.map((g) => g.externalId) } }, include: WITH_VARIANTS });
        const byId = new Map(known.map((x) => [x.externalId, x]));
        for (const g of part) {
          const brandId = brandIds.get(lower(g.brand)) ?? (await this.ensureBrand(g.brand));
          brandIds.set(lower(g.brand), brandId);
          stocks.push(...(await this.applyGroup(job, g, brandId, source, byId.get(g.externalId), moved.get(g.externalId) ?? [])));
        }
      }
      stocks.push(...link.stocks);
      // По всем карточкам, а не только по этому переезду: прошлая запись могла прерваться на полпути
      await hideEmpty(this.prisma, { supplierId: job.supplierId });
      await this.prisma.product.updateMany({ where: { supplierId: job.supplierId, moderationStatus: 'pending', variants: { none: {} } }, data: { moderationStatus: 'draft' } });
      // Остатки верны на момент выгрузки: отгруженное после неё вычитается, а заказы лежат в резерве и так
      for (let i = 0; i < stocks.length; i += 500) await this.stock.report(stocks.slice(i, i + 500), { asOf: job.dataAt ?? job.createdAt });
      if (job.source === 'yml' && p.groups.length) await this.stock.absent(job.supplierId, p.present, job.dataAt ?? job.createdAt);
      // Синк обновляет цену поставщика; акционная цена пересчитывается от неё, а не перетирается (ТЗ §7.7).
      await repriceSales(this.prisma);
      await this.prisma.importJob.update({ where: { id: jobId }, data: { status: 'applied', appliedAt: new Date(), payload: Prisma.DbNull } });
      if (job.source === 'yml') await this.prisma.supplierFeedSchedule.updateMany({ where: { supplierId: job.supplierId }, data: { failures: 0 } });
      // Импорт или синк фида пополнил остатки — письма подписчикам «Сообщить о поступлении»
      await this.restock.check({ supplierId: job.supplierId }).catch((e: Error) => this.logger.warn(`restock ${jobId}: ${e.message}`));
      // Фид синкается до раза в час — об успешном синке без ошибок в строках не уведомляем
      if (job.source !== 'yml' || (job.errorRows > 0 && (await this.newErrors(job)))) {
        await this.notifyOwners(
          job.supplierId,
          job.source === 'yml' ? 'Фид синхронизирован, есть строки с ошибками' : 'Импорт применён',
          `Строк: ${job.totalRows}; новые товары: ${job.newProducts} строк; обновления: ${job.updates}; с ошибками: ${job.errorRows}. Что исправить — в разделе «Импорт».`,
        );
      }
    } catch (e) {
      this.logger.error(`apply ${jobId}: ${(e as Error).stack}`);
      await this.prisma.importJob.update({ where: { id: jobId }, data: { status: 'failed', failReason: e instanceof ParseError ? e.message : 'Ошибка при записи товаров. Повторите импорт.' } });
      if (job.source === 'yml') await this.feedFailed(job.supplierId, 'ошибка при записи товаров');
    }
  }

  /**
   * Карточка та же, артикул модели новый. Что поставщик написал сам, фид не переписывает — только цены и остатки. Но
   * начатый и брошенный черновик, без описания и фото, заполняем из фида и отправляем на модерацию, как новую карточку:
   * иначе модель застряла бы в нём.
   */
  private async rename(id: string, externalId: string, source: 'file' | 'yml', photos: number) {
    const was = await this.prisma.product.findUniqueOrThrow({ where: { id }, select: { source: true, moderationStatus: true, description: true, manualOverride: true, _count: { select: { media: true } } } });
    const hand = was.source === 'manual';
    const abandoned = hand && was.moderationStatus === 'draft' && !was.description?.trim() && !was._count.media;
    await this.prisma.product.update({
      where: { id },
      data: { externalId, ...(abandoned ? { source, manualOverride: false, ...(photos >= MIN_PHOTOS ? { moderationStatus: 'pending', submittedAt: new Date() } : {}) } : { manualOverride: was.manualOverride || hand }) },
    });
  }

  /** Те же ошибки в том же фиде каждый час — не новость */
  private async newErrors(job: ImportJob) {
    const prev = await this.prisma.importJob.findFirst({ where: { supplierId: job.supplierId, source: 'yml', status: 'applied', createdAt: { lt: job.createdAt } }, orderBy: { createdAt: 'desc' }, select: { summary: true } });
    const known = new Set(((prev?.summary ?? []) as unknown as SummaryLine[]).filter((l) => l.level === 'error').map((l) => l.message));
    return (job.summary as unknown as SummaryLine[]).some((l) => l.level === 'error' && !known.has(l.message));
  }

  private async ensureBrand(name: string) {
    const found = await this.prisma.brand.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
    return found?.id ?? (await this.prisma.brand.create({ data: { name, slug: `${slugify(name) || 'brand'}-${shortId()}` } })).id;
  }

  /** Товар, варианты и цены; возвращает остатки вещей, которые уже были, — они применяются отдельно */
  private async applyGroup(job: ImportJob, g: ProductGroup, brandId: string, source: 'file' | 'yml', known: KnownProduct | undefined, moved: Relink['moved']): Promise<StockReport[]> {
    const text = { title: g.title, brandId, categoryId: g.categoryId, gender: g.gender, fabric: g.fabric || null, treatment: g.treatment || null, washing: g.washing || null, description: g.description || null };
    let product = known;

    if (!product) {
      // Новый товар: на модерацию, если есть минимум фото; иначе черновик (ТЗ §7.4).
      const created = await this.prisma.product.create({
        data: {
          supplierId: job.supplierId,
          externalId: g.externalId,
          slug: `${slugify(g.title) || 'tovar'}-${shortId()}`,
          ...text,
          source,
          moderationStatus: g.photos.length >= MIN_PHOTOS ? 'pending' : 'draft',
          submittedAt: g.photos.length >= MIN_PHOTOS ? new Date() : null,
          specialties: { create: g.specialtyIds.map((specialtyId) => ({ specialtyId })) },
        },
      });
      product = { ...created, specialties: [], media: [], variants: [] };
    } else if (!product.manualOverride) {
      const { id } = product;
      const specs = [...g.specialtyIds].sort().join();
      const compare = (p: KnownProduct) => {
        const current = pickText(p);
        // Премиум-коллекцию отмечают в кабинете, в фиде её нет: синк не должен её снимать
        const next = { ...pickText(text as KnownProduct), premium: current.premium };
        const specChanged = p.specialties.map((s) => s.specialtyId).sort().join() !== specs;
        return { next, specChanged, changed: specChanged || (Object.keys(current) as (keyof typeof current)[]).some((k) => (current[k] ?? '') !== (next[k] ?? '')) };
      };
      if (compare(product).changed) {
        // Под замком строки и по свежим данным: пока шла запись, карточку мог опубликовать модератор или исправить сам поставщик
        const fresh = await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM products WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
          const p = await tx.product.findUnique({ where: { id }, include: WITH_VARIANTS });
          if (!p || p.manualOverride) return p;
          const { next, specChanged, changed } = compare(p);
          if (!changed) return p;
          if (!live(p)) {
            await tx.product.update({ where: { id }, data: text });
            if (specChanged) {
              await tx.productSpecialty.deleteMany({ where: { productId: id } });
              await tx.productSpecialty.createMany({ data: g.specialtyIds.map((specialtyId) => ({ productId: id, specialtyId })) });
            }
            return p;
          }
          const approved = p.media.filter((m) => m.approved).sort((a, b) => a.position - b.position);
          const data: RevisionData = { ...next, specialtyIds: g.specialtyIds, media: { order: approved.map((m) => m.id), mainId: approved.find((m) => m.isMain)?.id ?? null, removed: [] } };
          // Та же правка уже ждёт модератора или отклонена: каждый синк ставил бы её в очередь заново
          const last = await tx.productRevision.findFirst({ where: { productId: id, status: { in: ['pending', 'rejected'] } }, orderBy: { createdAt: 'desc' } });
          const said = last?.data as unknown as RevisionData | undefined;
          const same = said && (Object.keys(next) as (keyof typeof next)[]).every((k) => (said[k] ?? '') === (next[k] ?? '')) && [...said.specialtyIds].sort().join() === specs;
          if (!same) {
            await tx.productRevision.deleteMany({ where: { productId: id, status: { in: ['pending', 'rejected'] } } });
            await tx.productRevision.create({ data: { productId: id, data: data as unknown as Prisma.InputJsonValue } });
          }
          return p;
        }));
        product = fresh ?? product;
      }
    }

    // Вещи, которые были в другой карточке: переезжают сами или, пока эта не на витрине, продаются там
    const waiting: string[] = [];
    for (const { variant, from, now } of moved) {
      if (!now) waiting.push(variant.id);
      else {
        const { id } = product;
        const { sku } = variant;
        const { v, status, wait } = await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
          // Под замком обеих карточек и по свежим строкам: пока шла запись, публикация могла сама перенести или слить эту вещь
          const cards = await tx.$queryRaw<{ id: string; status: string }[]>`SELECT id::text, "moderationStatus"::text AS status FROM products WHERE id IN (${from.id}::uuid, ${id}::uuid) ORDER BY id FOR NO KEY UPDATE`;
          // Заказ и отгрузка запирают только вещи: дождёмся их и прочтём то, что они записали
          await tx.$queryRaw`SELECT id FROM product_variants WHERE "productId" IN (${from.id}::uuid, ${id}::uuid) AND sku = ${sku} ORDER BY id FOR UPDATE`;
          const rows = await tx.productVariant.findMany({ where: { productId: { in: [from.id, id] }, sku } });
          const [there, here] = [from.id, id].map((card) => ({ row: rows.find((r) => r.productId === card), status: cards.find((c) => c.id === card)?.status ?? '' }));
          // Вещь уже здесь, или её удалили либо назвали иначе — тогда строка файла о новой вещи
          if (!there.row) return { v: here.row };
          // Прежнюю карточку успели опубликовать, а эта ещё не на витрине: вещь продаётся там и ждёт
          if (there.status === 'published' && !['published', 'hidden'].includes(here.status)) return { v: here.row, wait: there.row.id };
          const back = await reopenEmpty(tx, id);
          const sold = (there.status === 'published') === (here.status === 'published') ? undefined : there.status === 'published' ? there.row.id : here.row?.id;
          return { status: back ? ('published' as const) : undefined, v: await (here.row ? mergeVariants(tx, there.row.id, here.row.id, sold) : moveVariant(tx, there.row.id, id)) };
        }));
        if (wait) waiting.push(wait);
        if (status) product.moderationStatus = status;
        product.variants = [...product.variants.filter((x) => x.sku !== sku && x.id !== v?.id), ...(v ? [v] : [])];
      }
    }
    const elsewhere = waiting.length ? await this.prisma.productVariant.findMany({ where: { id: { in: waiting } } }) : [];

    // Цены и варианты — всегда сразу
    const stocks: StockReport[] = [];
    const added: Prisma.ProductVariantCreateManyInput[] = [];
    const edits: { id: string; data: Prisma.ProductVariantUncheckedUpdateInput }[] = [];
    // Фид приходит раз в час, и почти всё в нём прежнее: не пишем то, что не изменилось
    const edit = <T extends Partial<ProductVariant>>(was: ProductVariant, data: T) => {
      if ((Object.keys(data) as (keyof ProductVariant)[]).some((k) => was[k] !== data[k])) edits.push({ id: was.id, data });
    };
    for (const v of g.variants) {
      const price = { price: toKopecks(v.price), oldPrice: v.oldPrice ? toKopecks(v.oldPrice) : null };
      const data = { size: v.size, heightRange: v.heightRange, supplierSize: v.supplierSize, colorId: v.colorId, ...price };
      const was = product.variants.find((x) => x.sku === v.sku);
      if (was) {
        // Вес и габариты, вписанные в карточке, обычными для категории не заменяем
        edit(was, { ...data, fromFeed: was.fromFeed || source === 'yml', movedToId: null, ...Object.fromEntries(PACK_FIELDS.map((f) => [f, v.pack[f] ?? was[f] ?? v.packDefault[f]])) });
        stocks.push({ id: was.id, stock: v.stock });
      } else added.push({ ...data, ...v.packDefault, ...v.pack, sku: v.sku, stock: v.stock, saidStock: v.stock, stockAt: job.dataAt, fromFeed: source === 'yml', productId: product.id });
      for (const x of elsewhere.filter((e) => e.sku === v.sku)) {
        // Модератор мог опубликовать карточку, пока шла запись, и вещь уже в ней
        edit(x, { ...price, fromFeed: x.fromFeed || source === 'yml', movedToId: x.productId === product.id ? null : product.id });
        stocks.push({ id: x.id, stock: v.stock });
      }
    }
    // Порядок — как у резерва заказа: иначе покупатель двух вещей этой модели и синк ждали бы друг друга
    edits.sort((x, y) => (x.id < y.id ? -1 : 1));
    if (edits.length) await retryDeadlock(() => this.prisma.$transaction(edits.map((e) => this.prisma.productVariant.updateMany({ where: { id: e.id }, data: e.data }))));
    if (added.length) {
      const id = product.id;
      const back = await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
        const reopened = await reopenEmpty(tx, id);
        await tx.productVariant.createMany({ data: added });
        return reopened;
      }));
      if (back) product.moderationStatus = 'published';
    }

    // Карточку опубликовали, пока вещи в неё записывались: публикация их не перенесла, и одна вещь продавалась бы в двух карточках
    if (waiting.length) {
      const { id } = product;
      await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${id}::uuid OR id IN (SELECT "productId" FROM product_variants WHERE id = ANY(${waiting}::uuid[])) ORDER BY id FOR NO KEY UPDATE`;
        if (!(await tx.product.count({ where: { id, moderationStatus: { in: ['published', 'hidden'] } } }))) return;
        await tx.productVariant.updateMany({ where: { id: { in: waiting }, productId: { not: id } }, data: { movedToId: id } });
        await settleMoves(tx, id);
      }));
    }

    // Фото: для товаров не на витрине и без ручных правок; качаются в фоне.
    const canTouchMedia = !product.manualOverride && !live(product);
    if (canTouchMedia) {
      const have = new Set(product.media.map((m) => m.sourceUrl));
      for (const [index, url] of g.photos.slice(0, MAX_PHOTOS).entries()) {
        if (!have.has(url)) await this.jobs.enqueue('import:photo', { jobId: job.id, productId: product.id, url, index }, { attempts: PHOTO_ATTEMPTS, backoffMs: PHOTO_BACKOFF_MS, patient: true, once: `photo:${product.id}:${createHash('sha1').update(url).digest('hex')}` });
      }
    }
    return stocks;
  }

  private async fetchPhoto(d: { jobId: string; productId: string; url: string; index?: number }, last: boolean) {
    try {
      await this.media.addPhotoFromUrl(d.productId, d.url, d.index);
    } catch (e) {
      // Чужой сервер не ответил или декодер HEIC занят — попробуем позже; в отчёт пишем, когда попытки кончились
      const transient = e instanceof RemoteFetchError ? e.transient : e instanceof HttpException && e.getStatus() === HttpStatus.TOO_MANY_REQUESTS;
      // Сломалось у нас (декодер, хранилище, база): тоже пробуем ещё, а в конце — тревога. P2003 — товар тем временем удалили
      const ours = !(e instanceof RemoteFetchError) && !(e instanceof HttpException) && (e as { code?: string }).code !== 'P2003';
      if ((transient || ours) && !last) throw e;
      const message = e instanceof RemoteFetchError ? e.message : e instanceof HttpException ? String((e.getResponse() as { message?: string }).message) : 'не удалось обработать';
      const entry = JSON.stringify([{ row: 0, field: 'photos', message: `${d.url} — ${message}`, level: 'warning' }]);
      await this.prisma.$executeRaw`UPDATE import_jobs SET "photoErrors" = "photoErrors" || ${entry}::jsonb WHERE id = ${d.jobId}::uuid AND jsonb_array_length("photoErrors") < ${MAX_PHOTO_ERRORS}`;
      if (ours) throw e;
    }
  }

  // ─── чтение ──────────────────────────────────────────────────────────

  /** Файлы и синки — поровну: фид раз в час вытеснил бы загруженные файлы из истории за сутки */
  async list(supplierId: string) {
    const last = (source: 'file' | 'yml') => this.prisma.importJob.findMany({ where: { supplierId, source }, orderBy: { createdAt: 'desc' }, take: KEEP_REPORTS, omit: HEAVY });
    const jobs = (await Promise.all([last('file'), last('yml')])).flat().sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return jobs.map((j) => this.view(j));
  }

  private async getJob(supplierId: string, id: string): Promise<LightJob> {
    const job = await this.prisma.importJob.findFirst({ where: { id, supplierId }, omit: HEAVY });
    if (!job) throw new NotFoundException();
    return job;
  }

  async get(supplierId: string, id: string) {
    return this.view(await this.getJob(supplierId, id), true);
  }

  /** Отчёт для Excel: всё, что не загружено или загружено с замечанием; all — все строки файла */
  async reportCsv(supplierId: string, id: string, all: boolean) {
    const job = await this.prisma.importJob.findFirst({ where: { id, supplierId }, omit: { payload: true } });
    if (!job) throw new NotFoundException();
    const report = job.report as unknown as Report | null;
    const photos = job.photoErrors as unknown as Issue[];
    // Значения пришли из чужого файла: «=…» Excel выполнил бы как формулу
    const esc = (v: unknown) => `"${String(v ?? '').replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
    const line = (cells: unknown[]) => cells.map(esc).join(';');
    const STATE: Record<ReportRow[4], string> = { ok: 'Загружена', warning: 'Загружена, есть замечание', error: 'Не загружена', skipped: 'Пропущена: категория не загружается' };
    const byRow = new Map<number, Issue[]>();
    for (const i of report?.issues ?? (job.errors as unknown as Issue[])) byRow.set(i.row, [...(byRow.get(i.row) ?? []), i]);
    const rows: ReportRow[] = report?.rows ?? [...byRow.keys()].map((n) => [n, '', '', '', 'error']);
    const lines = rows
      .filter((r) => all || r[4] === 'error' || r[4] === 'warning')
      .flatMap((r) => {
        const own = byRow.get(r[0]) ?? [];
        return own.length ? own.map((i) => line([...r.slice(0, 4), STATE[r[4]], fieldLabel(i.field), i.message])) : [line([...r.slice(0, 4), STATE[r[4]], '', ''])];
      });
    return '\ufeff' + ['Строка;Артикул модели;SKU;Название;Итог;Поле;Что не так', ...lines, ...photos.map((p) => line(['', '', '', '', 'Фото не загружено', fieldLabel('photos'), p.message]))].join('\r\n');
  }

  view(j: LightJob, full = false) {
    const photos = j.photoErrors as unknown as Issue[];
    const errors = [...(j.errors as unknown as Issue[]), ...photos];
    const summary = [...(j.summary as unknown as SummaryLine[]), ...summarize(photos.map((p) => ({ ...p, message: p.message.split(' — ').at(-1)! }))).map((l) => ({ ...l, rows: [] as number[], message: `фото не загрузилось: ${l.message}` }))];
    return {
      id: j.id,
      source: j.source,
      fileName: j.fileName,
      status: j.status,
      totalRows: j.totalRows,
      newProducts: j.newProducts,
      updates: j.updates,
      errorRows: j.errorRows,
      warningRows: j.warningRows,
      skippedRows: j.skippedRows,
      photoErrors: photos.length,
      failReason: j.failReason,
      holdReason: j.holdReason,
      holdKind: j.holdKind as HoldKind | null,
      createdAt: j.createdAt,
      checkedAt: j.checkedAt,
      appliedAt: j.appliedAt,
      errors: (full ? errors : errors.slice(0, 3)).map((e) => ({ ...e, label: fieldLabel(e.field) })),
      ...(full ? { summary: summary.map((l) => ({ ...l, label: fieldLabel(l.field) })), unknown: j.unknown as unknown as Unknown[] } : {}),
    };
  }

  // ─── соответствие значений поставщика справочникам ───────────────────

  async mappings(supplierId: string) {
    const rows = await this.prisma.supplierMapping.findMany({ where: { supplierId }, orderBy: [{ kind: 'asc' }, { label: 'asc' }], include: { category: { select: { name: true } }, color: { select: { name: true, hex: true } } } });
    return rows.map((m) => ({ id: m.id, kind: m.kind, of: m.kind === 'size' ? sizeOfKey(m.key) : null, key: m.key, label: m.label, skip: m.skip, categoryId: m.categoryId, colorId: m.colorId, value: m.value, target: m.skip ? null : (m.category?.name ?? m.color?.name ?? m.value ?? 'без ростовки'), hex: m.color?.hex ?? null }));
  }

  /** Сохранить соответствия и сразу проверить строки заново: файл — тот же, фид — свежий */
  async saveMappings(supplier: Supplier, items: ImportMappingInput[], jobId: string | null, actor: User) {
    const data = items.map((m) => {
      const bad = (message: string) => new BadRequestException({ message: `«${m.label || 'не указано'}»: ${message}` });
      const of = m.kind === 'size' ? (m.of ?? null) : null;
      const base = { kind: m.kind, key: sizeMappingKey(m.label, of), label: m.label.trim(), categoryId: null as string | null, colorId: null as string | null, value: null as string | null, skip: false };
      if (m.kind === 'category') {
        if (!m.skip && !m.categoryId) throw bad('выберите категорию');
        return { ...base, skip: Boolean(m.skip), categoryId: m.skip ? null : m.categoryId! };
      }
      if (m.kind === 'color') {
        if (!m.colorId) throw bad('выберите цвет');
        return { ...base, colorId: m.colorId };
      }
      if (m.kind === 'height') {
        const value = normalizeHeight(m.value);
        if (value === undefined) throw bad('выберите ростовку');
        return { ...base, value };
      }
      const opts = { shoes: of === 'shoes', accessory: of === 'accessory', kids: of === 'kids' };
      const size = normalizeSize(m.value ?? '', opts);
      if (!size) throw bad(`размера «${m.value ?? ''}» нет в справочнике. ${sizeExample(opts)}`);
      return { ...base, value: size.size };
    });
    const [categories, colors] = await Promise.all([
      this.prisma.category.count({ where: { id: { in: data.flatMap((d) => d.categoryId ?? []) } } }),
      this.prisma.color.count({ where: { id: { in: data.flatMap((d) => d.colorId ?? []) } } }),
    ]);
    if (categories !== new Set(data.flatMap((d) => d.categoryId ?? [])).size || colors !== new Set(data.flatMap((d) => d.colorId ?? [])).size) throw new BadRequestException({ message: 'Справочник изменился — обновите страницу' });
    await this.prisma.$transaction(
      data.map((d) => this.prisma.supplierMapping.upsert({ where: { supplierId_kind_key: { supplierId: supplier.id, kind: d.kind, key: d.key } }, update: d, create: { ...d, supplierId: supplier.id } })),
    );
    await this.audit.log(actor.id, 'import.mapping', 'supplier', supplier.id, { count: data.length });
    return { mappings: await this.mappings(supplier.id), job: jobId ? await this.recheck(supplier, jobId) : null };
  }

  async deleteMapping(supplierId: string, id: string) {
    await this.prisma.supplierMapping.deleteMany({ where: { id, supplierId } });
    return this.mappings(supplierId);
  }

  private async recheck(supplier: Supplier, jobId: string) {
    const job = await this.getJob(supplier.id, jobId);
    if (job.source === 'yml') return supplier.ymlFeedUrl ? this.syncFeed(supplier.id) : this.view(job, true);
    // Уже записанный файл проверяем новым импортом: история остаётся как была
    const again = await this.prisma.importJob.updateMany({ where: { id: job.id, status: 'checked' }, data: { status: 'queued', stepAt: new Date() } });
    const id = again.count ? job.id : (await this.prisma.importJob.create({ data: { supplierId: supplier.id, source: 'file', fileName: job.fileName, fileKey: job.fileKey, dataAt: job.dataAt } })).id;
    await this.start('import:check', id);
    return this.view(await this.getJob(supplier.id, id), true);
  }

  private notifyOwners(supplierId: string, subject: string, text: string) {
    return this.notifications.notify(supplierId, 'import_report', { title: subject, body: text, link: '/supplier/import' });
  }
}
