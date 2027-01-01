import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { reasonSchema, returnApproveSchema, type ReturnApproveInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { ZodPipe } from '../common/zod.pipe';
import { AdminOrdersService } from './admin-orders.service';
import { ReturnsService } from './returns.service';

/** handedOver — что видел сотрудник: СДЭК мог принять посылку, пока карточка была открыта */
const cancelSchema = reasonSchema.extend({ handedOver: z.boolean().optional() });
const refundSchema = z.object({
  requestId: z.string().uuid('Обновите страницу и повторите'),
  items: z
    .array(z.object({ itemId: z.string().uuid(), qty: z.number().int().min(1).max(99) }))
    .max(100)
    .refine((x) => new Set(x.map((i) => i.itemId)).size === x.length, 'Каждый товар — одной строкой'),
  withDelivery: z.boolean().default(false),
  reason: z.string().trim().min(3, 'Укажите причину').max(500),
});
const resolveSchema = z.object({ returned: z.boolean() });
const returnRefundSchema = z.object({ withDelivery: z.boolean().default(false) });
const dateSchema = z.coerce.date();

@Controller('admin/orders')
@Roles('admin')
@Area('orders')
export class AdminOrdersController {
  constructor(
    private readonly svc: AdminOrdersService,
    private readonly returns: ReturnsService,
  ) {}

  @Get()
  search(@Query('q') q?: string, @Query('status') status?: string, @Query('supplier', new ParseUUIDPipe({ optional: true })) supplier?: string) {
    return this.svc.search({ q, status, supplier });
  }

  /** Сверка с платёжкой за период (по умолчанию — двое суток) */
  @Get('reconcile')
  reconcile(@Query('from') from?: string, @Query('to') to?: string) {
    const end = to ? dateSchema.parse(to) : new Date();
    const start = from ? dateSchema.parse(from) : new Date(end.getTime() - 2 * 86400000);
    return this.svc.reconcile(start, end);
  }

  @Get(':number')
  view(@Param('number') number: string) {
    return this.svc.view(number);
  }

  @Post(':number/shipments/:no/cancel')
  @HttpCode(200)
  cancel(@Param('number') number: string, @Param('no', ParseIntPipe) no: number, @Body(new ZodPipe(cancelSchema)) body: z.infer<typeof cancelSchema>, @CurrentUser() admin: User) {
    return this.svc.cancel(number, no, body, admin);
  }

  @Post(':number/shipments/:no/partial-settled')
  @HttpCode(200)
  partialSettled(@Param('number') number: string, @Param('no', ParseIntPipe) no: number, @CurrentUser() admin: User) {
    return this.svc.partialSettled(number, no, admin);
  }

  @Post(':number/shipments/:no/refund')
  @HttpCode(200)
  refund(@Param('number') number: string, @Param('no', ParseIntPipe) no: number, @Body(new ZodPipe(refundSchema)) body: z.infer<typeof refundSchema>, @CurrentUser() admin: User) {
    return this.svc.refund(number, no, body, admin);
  }

  /** Решение поддержки по заявке на возврат: на любом шаге, пока она открыта */
  @Post(':number/returns/:id/approve')
  @HttpCode(200)
  async approveReturn(@Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(returnApproveSchema)) body: ReturnApproveInput, @CurrentUser() admin: User) {
    await this.returns.approve({ actor: admin }, id, body);
    return this.svc.view(number);
  }

  @Post(':number/returns/:id/reject')
  @HttpCode(200)
  async rejectReturn(@Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reasonSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    await this.returns.reject({ actor: admin }, id, body.reason);
    return this.svc.view(number);
  }

  @Post(':number/returns/:id/refund')
  @HttpCode(200)
  async refundReturn(@Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(returnRefundSchema)) body: { withDelivery: boolean }, @CurrentUser() admin: User) {
    await this.returns.refund({ actor: admin }, id, body.withDelivery);
    return this.svc.view(number);
  }

  @Post(':number/refunds/:id/retry')
  @HttpCode(200)
  retryRefund(@Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.svc.retryRefund(number, id, admin);
  }

  @Post(':number/refunds/:id/resolve')
  @HttpCode(200)
  resolveRefund(@Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(resolveSchema)) body: { returned: boolean }, @CurrentUser() admin: User) {
    return this.svc.resolveRefund(number, id, body.returned, admin);
  }

  @Post(':number/sync-payment')
  @HttpCode(200)
  sync(@Param('number') number: string, @CurrentUser() admin: User) {
    return this.svc.syncPayment(number, admin);
  }
}
