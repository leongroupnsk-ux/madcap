import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import type { User } from '@prisma/client';
import { approveSchema, moderationBatchSchema, moderationQuerySchema, productIdsSchema, rejectSchema, takedownSchema, type ModerationBatchInput, type ModerationQuery, type TakedownInput } from '@aesculap/shared';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { ZodPipe } from '../common/zod.pipe';
import { ModerationQueueService } from '../products/moderation-queue.service';
import { ModerationService } from '../products/moderation.service';
import { SuppliersService } from '../suppliers/suppliers.service';

/** Админка MVP (ТЗ §8): заявки поставщиков и очередь модерации. */
@Controller('admin')
@Roles('admin')
export class AdminController {
  constructor(
    private readonly suppliers: SuppliersService,
    private readonly moderation: ModerationService,
    private readonly moderationQueue: ModerationQueueService,
  ) {}

  @Area('suppliers')
  @Get('applications')
  applications(@Query('status') status?: 'new' | 'approved' | 'rejected') {
    return this.suppliers.listApplications(status);
  }

  @Area('suppliers')
  @Post('applications/:id/approve')
  @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    const supplier = await this.suppliers.approve(id, admin);
    return { supplierId: supplier.id };
  }

  @Area('suppliers')
  @Post('applications/:id/reject')
  @HttpCode(204)
  reject(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(rejectSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    return this.suppliers.reject(id, body.reason, admin);
  }

  @Area('moderation')
  @Get('moderation')
  queue(@Query(new ZodPipe(moderationQuerySchema)) query: ModerationQuery) {
    return this.moderationQueue.list(query);
  }

  /** Несколько новых товаров или правок сразу; решённое и пропущенное — в ответе */
  @Area('moderation')
  @Post('moderation/batch')
  @HttpCode(200)
  moderationBatch(@Body(new ZodPipe(moderationBatchSchema)) body: ModerationBatchInput, @CurrentUser() admin: User) {
    return this.moderation.batch(body, admin);
  }

  @Area('moderation')
  @Post('moderation/products/takedown')
  @HttpCode(200)
  takedown(@Body(new ZodPipe(takedownSchema)) body: TakedownInput, @CurrentUser() admin: User) {
    return this.moderation.takedown(body, admin);
  }

  /** Сколько отправлений с этими товарами ещё не уехало — модератор видит это до снятия с витрины */
  @Area('moderation')
  @Post('moderation/products/open-shipments')
  @HttpCode(200)
  async openShipments(@Body(new ZodPipe(productIdsSchema)) body: { ids: string[] }) {
    return { count: [...(await this.moderationQueue.openShipments(body.ids)).values()].reduce((a, b) => a + b, 0) };
  }

  @Area('moderation')
  @Get('moderation/products/:id')
  details(@Param('id', ParseUUIDPipe) id: string) {
    return this.moderationQueue.details(id);
  }

  @Area('moderation')
  @Post('moderation/products/:id/approve')
  @HttpCode(204)
  approveProduct(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(approveSchema)) body: { version?: string }, @CurrentUser() admin: User) {
    return this.moderation.approveProduct(id, admin, body.version);
  }

  @Area('moderation')
  @Post('moderation/products/:id/reject')
  @HttpCode(204)
  rejectProduct(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(rejectSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    return this.moderation.rejectProduct(id, body.reason, admin);
  }

  @Area('moderation')
  @Post('moderation/revisions/:id/approve')
  @HttpCode(204)
  approveRevision(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.moderation.approveRevision(id, admin);
  }

  @Area('moderation')
  @Post('moderation/revisions/:id/reject')
  @HttpCode(204)
  rejectRevision(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(rejectSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    return this.moderation.rejectRevision(id, body.reason, admin);
  }
}
