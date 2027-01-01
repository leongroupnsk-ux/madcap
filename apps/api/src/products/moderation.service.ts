import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ModerationBatchInput, TakedownInput } from '@aesculap/shared';
import type { Prisma, ProductMedia, ProductRevision, User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { retryDeadlock } from '../common/deadlock';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService, type NotifyPayload } from '../notifications/notifications.service';
import { repriceSales } from '../promotions/price';
import { MediaService } from './media.service';
import { approvedNotice, rejectedNotice, revisionsApprovedNotice, revisionsRejectedNotice, takenDownNotice } from './moderation-notices';
import { ModerationQueueService } from './moderation-queue.service';
import { CARD, gapTexts, isLive, photosIn, takenDown, versionOf, type Card } from './moderation-rules';
import type { RevisionData } from './products.service';
import { settleMoves } from './variant-moves';

type Tx = Prisma.TransactionClient;
type Files = Pick<ProductMedia, 'type' | 'storageKey' | 'posterKey'>[];
/** Чего не хватает карточке: пачкой такие не одобряем — их надо открыть. loading — фото ещё скачиваются */
type Gate = (p: { photos: number; variants: unknown[]; description: string | null }, card: Card) => string[];
export type BatchResult = { done: number; skipped: { id: string; title: string; reason: string }[] };

/**
 * Решения модератора (ТЗ §8): опубликовать, отклонить, снять с витрины — по одному и пачкой. Каждое решение — своя короткая
 * транзакция под замком товара и со строкой в журнале: два модератора, поставщик и фид не решают одно и то же дважды, а прерванная
 * пачка остаётся сделанной наполовину, но верно. Цены, кэш витрины и уведомления — один раз после всех.
 */
@Injectable()
export class ModerationService {
  private readonly logger = new Logger('Moderation');

  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly queue: ModerationQueueService,
  ) {}

  // ─── по одному ───────────────────────────────────────────────────────

  async approveProduct(id: string, admin: User, version?: string) {
    await this.productsApproved([await this.publish(id, admin, version)]);
  }

  async rejectProduct(id: string, reason: string, admin: User) {
    await this.productsRejected([await this.refuse(id, reason, admin)], reason);
  }

  async approveRevision(id: string, admin: User) {
    await this.revisionsApproved([await this.publishRevision(id, admin)]);
  }

  async rejectRevision(id: string, reason: string, admin: User) {
    await this.revisionsRejected([await this.refuseRevision(id, reason, admin)], reason);
  }

  // ─── пачкой ──────────────────────────────────────────────────────────

  async batch({ kind, decision, items, reason }: ModerationBatchInput, admin: User): Promise<BatchResult> {
    const approve = decision === 'approve';
    if (kind === 'revision') {
      const rows = await this.prisma.productRevision.findMany({ where: { id: { in: items.map((i) => i.id) } }, select: { id: true, product: { select: { title: true } } } });
      const gate: Gate = (p) => gapTexts(p);
      const { cards, result } = await this.each(items, rows.map((r) => ({ id: r.id, title: r.product.title })), ({ id }) => (approve ? this.publishRevision(id, admin, gate) : this.refuseRevision(id, reason, admin)));
      await (approve ? this.revisionsApproved(cards) : this.revisionsRejected(cards, reason));
      return result;
    }
    const rows = await this.prisma.product.findMany({ where: { id: { in: items.map((i) => i.id) } }, select: { id: true, title: true, source: true } });
    const loading = approve ? await this.queue.photosLoading(rows) : new Set<string>();
    const gate: Gate = (p, card) => (loading || card.source === 'manual' ? gapTexts(p, loading?.has(card.id)) : ['Не удалось узнать, загрузились ли фото, — попробуйте через минуту']);
    const { cards, result } = await this.each(items, rows, ({ id, version }) => (approve ? this.publish(id, admin, version, gate) : this.refuse(id, reason, admin, version)));
    await (approve ? this.productsApproved(cards) : this.productsRejected(cards, reason));
    return result;
  }

  /** Снять с витрины опубликованное. Заказы не трогаем: их решает поддержка, а поставщик знает, что их надо отгрузить */
  async takedown({ ids, reason }: TakedownInput, admin: User): Promise<BatchResult> {
    const rows = await this.prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } });
    const { cards, result } = await this.each(ids.map((id) => ({ id })), rows, ({ id }) => this.unpublish(id, reason, admin));
    if (!cards.length) return result;
    await this.audit.applied('moderation.product.takedown');
    const open = await this.queue.openShipments(cards.map((c) => c.id));
    await this.tell(cards, (own) => takenDownNotice(own, reason, open.get(own[0]!.supplierId) ?? 0));
    return result;
  }

  /** Товары по очереди: отказ по одному не мешает остальным. Одна общая транзакция держала бы резервы покупателей, пока не кончится вся пачка */
  private async each<T extends { id: string }>(items: T[], known: { id: string; title: string }[], act: (item: T) => Promise<Card>) {
    const titles = new Map(known.map((k) => [k.id, k.title]));
    const cards: Card[] = [];
    const skipped: BatchResult['skipped'] = [];
    for (const item of items) {
      try {
        cards.push(await act(item));
      } catch (e) {
        const said = e instanceof HttpException ? (e.getResponse() as { message?: string }).message : undefined;
        if (!said) this.logger.error(`${item.id}: ${(e as Error).stack}`);
        skipped.push({ id: item.id, title: titles.get(item.id) ?? 'Товар не найден', reason: said ?? 'Не получилось — попробуйте ещё раз' });
      }
    }
    return { cards, result: { done: cards.length, skipped } };
  }

  // ─── одно решение — одна транзакция ──────────────────────────────────

  /**
   * Товар под замком: решения модераторов, правки поставщика (products.service.ts save) и загрузка фото из фида идут по очереди.
   * Карточку читаем после замка — до него она могла измениться.
   */
  private act<T>(productId: string, fn: (tx: Tx, card: Card) => Promise<T>): Promise<T> {
    return retryDeadlock(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId}::uuid FOR NO KEY UPDATE`;
        const card = await tx.product.findUnique({ where: { id: productId }, include: CARD });
        if (!card) throw new NotFoundException({ message: 'Товар не найден' });
        return fn(tx, card);
      }),
    );
  }

  private waiting(card: Card, version?: string) {
    if (card.moderationStatus !== 'pending') throw new BadRequestException({ message: 'Товар не ждёт модерации — возможно, его уже рассмотрели' });
    if (version !== undefined && version !== versionOf(card)) throw new ConflictException({ message: 'Карточка изменилась — посмотрите ещё раз' });
  }

  private complete(problems: string[]) {
    if (problems.length) throw new BadRequestException({ message: problems.join(', ') });
  }

  private publish(id: string, admin: User, version?: string, gate?: Gate) {
    return this.act(id, async (tx, card) => {
      this.waiting(card, version);
      this.complete(gate?.({ photos: photosIn(card.media), variants: card.variants, description: card.description }, card) ?? []);
      await tx.product.update({ where: { id }, data: { moderationStatus: 'published', publishedAt: card.publishedAt ?? new Date(), rejectReason: null } });
      await tx.productMedia.updateMany({ where: { productId: id }, data: { approved: true } });
      // Карточка одобрена целиком. Правка, которую поставщик успел сохранить в момент снятия с витрины, ожила бы поверх неё
      await tx.productRevision.deleteMany({ where: { productId: id, status: { in: ['pending', 'rejected'] } } });
      await settleMoves(tx, id);
      await this.audit.record(tx, admin.id, 'moderation.product.approve', 'product', id);
      return card;
    });
  }

  private refuse(id: string, reason: string, admin: User, version?: string) {
    return this.act(id, async (tx, card) => {
      this.waiting(card, version);
      await tx.product.update({ where: { id }, data: { moderationStatus: 'rejected', rejectReason: reason } });
      await this.audit.record(tx, admin.id, 'moderation.product.reject', 'product', id, { reason });
      return card;
    });
  }

  private async unpublish(id: string, reason: string, admin: User) {
    const { card, files } = await this.act(id, async (tx, card) => {
      if (!isLive(card)) throw new BadRequestException({ message: takenDown(card) ? 'Товар уже снят с витрины' : 'Товара нет на витрине' });
      // autoHidden: иначе фид вернул бы на витрину карточку, которая опустела до снятия
      await tx.product.update({ where: { id }, data: { moderationStatus: 'rejected', rejectReason: reason, autoHidden: false, publishedAt: card.publishedAt ?? new Date() } });
      // Теперь карточка правится целиком, и ждавшая правка ложится в неё: поставщик не теряет написанное
      const rev = await tx.productRevision.findFirst({ where: { productId: id, status: 'pending' }, orderBy: { createdAt: 'desc' } });
      const files = rev ? await this.applyRevision(tx, card, rev, false) : [];
      await tx.productRevision.deleteMany({ where: { productId: id, status: { in: ['pending', 'rejected'] } } });
      await this.audit.record(tx, admin.id, 'moderation.product.takedown', 'product', id, { reason, from: card.moderationStatus });
      return { card, files };
    });
    await this.dropFiles(files);
    return card;
  }

  /** Товар и правка под общим замком: пока ждали его, поставщик мог сохранить другую правку, а модератор — снять товар */
  private async withRevision<T>(id: string, fn: (tx: Tx, card: Card, rev: ProductRevision) => Promise<T>): Promise<T> {
    const gone = () => new BadRequestException({ message: 'Правка не ждёт модерации — возможно, её уже рассмотрели или поставщик её изменил' });
    const found = await this.prisma.productRevision.findUnique({ where: { id }, select: { productId: true } });
    if (!found) throw gone();
    return this.act(found.productId, async (tx, card) => {
      const rev = await tx.productRevision.findUnique({ where: { id } });
      if (rev?.status !== 'pending' || !isLive(card)) throw gone();
      return fn(tx, card, rev);
    });
  }

  private async publishRevision(id: string, admin: User, gate?: Gate) {
    const { card, files } = await this.withRevision(id, async (tx, card, rev) => {
      const data = rev.data as unknown as RevisionData;
      this.complete(gate?.({ photos: photosIn(card.media.filter((m) => data.media.order.includes(m.id))), variants: card.variants, description: data.description }, card) ?? []);
      const files = await this.applyRevision(tx, card, rev, true);
      await tx.productRevision.update({ where: { id }, data: { status: 'approved', reviewedAt: new Date() } });
      await this.audit.record(tx, admin.id, 'moderation.revision.approve', 'product', card.id, { revisionId: id });
      return { card: { ...card, title: data.title }, files };
    });
    await this.dropFiles(files);
    return card;
  }

  private async refuseRevision(id: string, reason: string, admin: User) {
    const { card, files } = await this.withRevision(id, async (tx, card) => {
      await tx.productRevision.update({ where: { id }, data: { status: 'rejected', rejectReason: reason, reviewedAt: new Date() } });
      // Новые файлы из отклонённой правки на витрину не попадут — удаляем
      const files = await this.deleteMedia(tx, { productId: card.id, approved: false });
      await this.audit.record(tx, admin.id, 'moderation.revision.reject', 'product', card.id, { revisionId: id, reason });
      return { card, files };
    });
    await this.dropFiles(files);
    return card;
  }

  /**
   * Правка становится карточкой. approve — её одобрили: новые фото сразу видны на витрине. Иначе товар снимают с витрины, и то, чего
   * в справочнике больше нет, снятию не мешает — остаётся прежнее. Ответ — файлы убранных фото, удалить после записи.
   */
  private async applyRevision(tx: Tx, card: Card, rev: ProductRevision, approve: boolean): Promise<Files> {
    const data = rev.data as unknown as RevisionData;
    const id = card.id;
    const brand = await tx.brand.count({ where: { id: data.brandId } });
    const category = await tx.category.count({ where: { id: data.categoryId } });
    if (approve && !(brand && category)) throw new BadRequestException({ message: `${brand ? 'Категории' : 'Бренда'} из правки больше нет в справочнике — отклоните её, чтобы поставщик выбрал заново` });
    const specialties = await tx.specialty.findMany({ where: { id: { in: data.specialtyIds } }, select: { id: true } });
    await tx.product.update({
      where: { id },
      data: {
        title: data.title,
        ...(brand ? { brandId: data.brandId } : {}),
        ...(category ? { categoryId: data.categoryId } : {}),
        gender: data.gender,
        fabric: data.fabric || null,
        treatment: data.treatment || null,
        washing: data.washing || null,
        description: data.description || null,
        // Ревизии до появления флага его не содержат — тогда флаг не меняем
        ...(typeof data.premium === 'boolean' ? { premium: data.premium } : {}),
      },
    });
    await tx.productSpecialty.deleteMany({ where: { productId: id } });
    await tx.productSpecialty.createMany({ data: specialties.map((s) => ({ productId: id, specialtyId: s.id })) });
    await tx.$executeRaw`
      UPDATE product_media m SET position = o.n - 1, "isMain" = (m.id IS NOT DISTINCT FROM ${data.media.mainId}::uuid), approved = m.approved OR ${approve}
      FROM unnest(${data.media.order}::uuid[]) WITH ORDINALITY AS o(id, n) WHERE m.id = o.id AND m."productId" = ${id}::uuid`;
    return this.deleteMedia(tx, { productId: id, id: { in: data.media.removed } });
  }

  private async deleteMedia(tx: Tx, where: Prisma.ProductMediaWhereInput): Promise<Files> {
    const rows = await tx.productMedia.findMany({ where });
    if (rows.length) await tx.productMedia.deleteMany({ where: { id: { in: rows.map((m) => m.id) } } });
    return rows;
  }

  /** Решение уже записано: неудалённый файл — лишнее место на диске, а не повод сообщить модератору об ошибке */
  private async dropFiles(files: Files) {
    await this.media.deleteFilesOf(files).catch((e: Error) => this.logger.warn(`файлы фото не удалены: ${e.message}`));
  }

  // ─── после решений: один раз на всю пачку ────────────────────────────

  private async productsApproved(cards: Card[]) {
    if (!cards.length) return;
    // Вещи могли перейти из карточки, у которой своя акция. Не вышло — цены всё равно пересчитываются раз в минуту
    await repriceSales(this.prisma).catch((e: Error) => this.logger.warn(`акционные цены: ${e.message}`));
    await this.audit.applied('moderation.product.approve');
    await this.tell(cards, approvedNotice);
  }

  private async productsRejected(cards: Card[], reason: string) {
    await this.tell(cards, (own) => rejectedNotice(own, reason));
  }

  private async revisionsApproved(cards: Card[]) {
    if (cards.length) await this.audit.applied('moderation.revision.approve');
    await this.tell(cards, revisionsApprovedNotice);
  }

  private async revisionsRejected(cards: Card[], reason: string) {
    await this.tell(cards, (own) => revisionsRejectedNotice(own, reason));
  }

  /** Итоги модерации — в центр уведомлений, на почту и в Telegram по настройкам (ТЗ §7.9): одно уведомление на поставщика */
  private async tell(cards: Card[], notice: (own: Card[]) => NotifyPayload) {
    for (const supplierId of new Set(cards.map((c) => c.supplierId))) await this.notifications.notify(supplierId, 'moderation', notice(cards.filter((c) => c.supplierId === supplierId)));
  }
}
