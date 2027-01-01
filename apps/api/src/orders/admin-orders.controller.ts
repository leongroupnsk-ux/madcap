import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { addressEditSchema, orderNoteSchema, reasonSchema, recipientEditSchema, returnApproveSchema, type AddressEditInput, type RecipientEditInput, type ReturnApproveInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { ZodPipe } from '../common/zod.pipe';
import { AdminOrdersService } from './admin-orders.service';
import { OrderSupportService } from './order-support.service';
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
/** Дату далеко за пределами жизни магазина база может и не принять, а z.coerce.date() пропускает любую */
const dateSchema = z.coerce.date().min(new Date('2020-01-01')).max(new Date('2100-01-01')).optional();
const periodSchema = z.object({ from: dateSchema, to: dateSchema });

@Controller('admin/orders')
@Roles('admin')
@Area('orders')
export class AdminOrdersController {
  constructor(
    private readonly svc: AdminOrdersService,
    private readonly returns: ReturnsService,
    private readonly support: OrderSupportService,
  ) {}

  @Get()
  search(@Query('q') q?: string, @Query('status') status?: string, @Query('supplier', new ParseUUIDPipe({ optional: true })) supplier?: string) {
    return this.svc.search({ q, status, supplier });
  }

  /** Сверка с платёжкой за период (по умолчанию — двое суток) */
  @Get('reconcile')
  reconcile(@Query(new ZodPipe(periodSchema)) { from, to = new Date() }: z.infer<typeof periodSchema>) {
    return this.svc.reconcile(from ?? new Date(to.getTime() - 2 * 86400000), to);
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

  @Put(':number/recipient')
  async recipient(@Param('number') number: string, @Body(new ZodPipe(recipientEditSchema)) body: RecipientEditInput, @CurrentUser() admin: User) {
    await this.support.recipient(number, body, admin);
    return this.svc.view(number);
  }

  @Put(':number/shipments/:no/address')
  async address(@Param('number') number: string, @Param('no', ParseIntPipe) no: number, @Body(new ZodPipe(addressEditSchema)) body: AddressEditInput, @CurrentUser() admin: User) {
    await this.support.address(number, no, body, admin);
    return this.svc.view(number);
  }

  @Post(':number/shipments/:no/refresh')
  @HttpCode(200)
  async refresh(@Param('number') number: string, @Param('no', ParseIntPipe) no: number, @CurrentUser() admin: User) {
    await this.support.refresh(number, no, admin);
    return this.svc.view(number);
  }

  /** id — из списка писем в карточке: событие отправления или «paid» */
  @Post(':number/letters/:id/resend')
  @HttpCode(200)
  async resend(@Param('number') number: string, @Param('id') id: string, @CurrentUser() admin: User) {
    await this.support.resend(number, id, admin);
    return this.svc.view(number);
  }

  @Post(':number/notes')
  @HttpCode(200)
  async note(@Param('number') number: string, @Body(new ZodPipe(orderNoteSchema)) body: { text: string }, @CurrentUser() admin: User) {
    await this.support.note(number, body.text, admin);
    return this.svc.view(number);
  }
}
