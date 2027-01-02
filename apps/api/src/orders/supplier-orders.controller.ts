import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Res, StreamableFile } from '@nestjs/common';
import { payoutRequestSchema, reasonSchema, returnApproveSchema, shipmentRejectSchema, type PayoutRequestInput, type ReturnApproveInput, type ShipmentRejectInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { ZodPipe } from '../common/zod.pipe';
import { CurrentSupplier, SupplierAccess, type SupplierContext } from '../suppliers/supplier.guard';
import { PayoutDetailsService } from './payout-details.service';
import { PayoutRegistryService } from './payout-registry.service';
import { ReturnsService } from './returns.service';
import { SupplierOrdersService } from './supplier-orders.service';
import { MAX_PRINT, SupplierPrintService } from './supplier-print.service';

const modeSchema = z.object({ mode: z.enum(['split', 'registry']), reason: z.string().trim().min(5, 'Опишите причину').max(500) });
const printSchema = z.object({
  ids: z.array(z.string().uuid('Неверный id отправления')).min(1, 'Выберите отправления').max(MAX_PRINT, `Не больше ${MAX_PRINT} отправлений за раз`),
  kind: z.enum(['waybill', 'barcode']).default('waybill'),
});
const accountSchema = z.object({ accountId: z.string().trim().min(3, 'Укажите ID получателя ЮKassa').max(64) });

@Controller('supplier')
export class SupplierOrdersController {
  constructor(
    private readonly svc: SupplierOrdersService,
    private readonly returns: ReturnsService,
    private readonly print: SupplierPrintService,
    private readonly details: PayoutDetailsService,
  ) {}

  /** Массовая печать: накладные или этикетки СДЭК выбранных отправлений одним PDF */
  @Post('orders/print/waybills')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  async printWaybills(@CurrentSupplier() ctx: SupplierContext, @Body(new ZodPipe(printSchema)) body: z.infer<typeof printSchema>, @CurrentUser() user: User, @Res({ passthrough: true }) res: Response) {
    const doc = await this.print.waybills(ctx.supplier, body.ids, body.kind, user);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${doc.name}"`, 'Cache-Control': 'no-store' });
    return new StreamableFile(doc.pdf);
  }

  /** Акт приёма-передачи для курьера СДЭК */
  @Post('orders/print/act')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  async printAct(@CurrentSupplier() ctx: SupplierContext, @Body(new ZodPipe(printSchema)) body: z.infer<typeof printSchema>, @CurrentUser() user: User, @Res({ passthrough: true }) res: Response) {
    const doc = await this.print.act(ctx.supplier, body.ids, user);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${doc.name}"`, 'Cache-Control': 'no-store' });
    return new StreamableFile(doc.pdf);
  }

  @Get('orders')
  @SupplierAccess('owner', 'warehouse')
  list(@CurrentSupplier() ctx: SupplierContext, @Query('status') status?: string, @Query('q') q?: string) {
    return this.svc.list(ctx.supplier, { status, q });
  }

  @Get('orders/counters')
  @SupplierAccess()
  counters(@CurrentSupplier() ctx: SupplierContext) {
    return this.svc.counters(ctx.supplier);
  }

  @Get('orders/:id')
  @SupplierAccess('owner', 'warehouse')
  detail(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.detail(ctx.supplier, id);
  }

  @Post('orders/:id/confirm')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  confirm(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.svc.confirm(ctx.supplier, id, user);
  }

  @Post('orders/:id/pack')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  pack(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.svc.pack(ctx.supplier, id, user);
  }

  @Post('orders/:id/reject')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  reject(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(shipmentRejectSchema)) body: ShipmentRejectInput, @CurrentUser() user: User) {
    return this.svc.reject(ctx.supplier, id, body, user);
  }

  @Post('orders/:id/waybill')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  waybill(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.svc.waybill(ctx.supplier, id, user);
  }

  @Get('orders/:id/documents/:kind')
  @SupplierAccess('owner', 'warehouse')
  async document(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @Param('kind') kind: string, @Res({ passthrough: true }) res: Response) {
    if (kind !== 'waybill' && kind !== 'barcode') throw new BadRequestException();
    const doc = await this.svc.document(ctx.supplier, id, kind);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${doc.name}"` });
    return new StreamableFile(doc.pdf);
  }

  /** Согласие на возврат: как и куда покупателю отправить вещь */
  @Post('returns/:id/approve')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  async approveReturn(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(returnApproveSchema)) body: ReturnApproveInput, @CurrentUser() user: User) {
    return this.svc.detail(ctx.supplier, (await this.returns.approve({ supplierId: ctx.supplier.id, actor: user }, id, body)).id);
  }

  @Post('returns/:id/reject')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  async rejectReturn(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reasonSchema)) body: { reason: string }, @CurrentUser() user: User) {
    return this.svc.detail(ctx.supplier, (await this.returns.reject({ supplierId: ctx.supplier.id, actor: user }, id, body.reason)).id);
  }

  @Post('returns/:id/received')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  async returnReceived(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.svc.detail(ctx.supplier, (await this.returns.received({ supplierId: ctx.supplier.id, actor: user }, id)).id);
  }

  @Post('returns/:id/refund')
  @SupplierAccess('owner', 'warehouse')
  @HttpCode(200)
  async refundReturn(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.svc.detail(ctx.supplier, (await this.returns.refund({ supplierId: ctx.supplier.id, actor: user }, id)).id);
  }

  @Get('payouts')
  @SupplierAccess('owner')
  payouts(@CurrentSupplier() ctx: SupplierContext, @CurrentUser() user: User, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.payouts(ctx.supplier.id, user, { from, to });
  }

  @Get('payouts/report')
  @SupplierAccess('owner')
  async report(@CurrentSupplier() ctx: SupplierContext, @Query('month') month: string, @Res({ passthrough: true }) res: Response) {
    const r = await this.svc.report(ctx.supplier, month ?? '');
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${r.name}"` });
    return r.csv;
  }

  /** Новые реквизиты — заявкой: до проверки платим на прежний счёт */
  @Put('payouts/details')
  @SupplierAccess('owner')
  async requestDetails(@CurrentSupplier() ctx: SupplierContext, @Body(new ZodPipe(payoutRequestSchema)) body: PayoutRequestInput, @CurrentUser() user: User) {
    await this.details.request(ctx.supplier.id, body, user);
    return this.svc.payouts(ctx.supplier.id, user, {});
  }

  @Post('payouts/requests/:id/withdraw')
  @SupplierAccess('owner')
  @HttpCode(200)
  async withdrawDetails(@CurrentSupplier() ctx: SupplierContext, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    await this.details.withdraw(ctx.supplier.id, id, user);
    return this.svc.payouts(ctx.supplier.id, user, {});
  }
}

/** Админка: проверка реквизитов поставщиков и выплаты (ТЗ §8). */
@Controller('admin/payouts')
@Roles('admin')
@Area('payouts')
export class AdminPayoutsController {
  constructor(
    private readonly details: PayoutDetailsService,
    private readonly registry: PayoutRegistryService,
  ) {}

  /** Аварийный режим и реестры ручных выплат (ТЗ §8) */
  @Get('registry')
  overview() {
    return this.registry.overview();
  }

  @Put('registry/mode')
  mode(@Body(new ZodPipe(modeSchema)) body: z.infer<typeof modeSchema>, @CurrentUser() admin: User) {
    return this.registry.setMode(body.mode, body.reason, admin);
  }

  @Post('registry')
  createRegistry(@CurrentUser() admin: User) {
    return this.registry.create(admin);
  }

  @Get('registry/:id/csv')
  async registryCsv(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User, @Res({ passthrough: true }) res: Response) {
    const r = await this.registry.csv(id, admin);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${r.name}"`, 'Cache-Control': 'no-store' });
    return r.csv;
  }

  @Post('registry/:id/paid')
  @HttpCode(200)
  paid(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.registry.markPaid(id, admin);
  }

  @Post('registry/:id/cancel')
  @HttpCode(200)
  cancelRegistry(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.registry.remove(id, admin);
  }

  @Get()
  list() {
    return this.details.list();
  }

  // Куда уходят деньги поставщика, решает только владелец

  @Post('requests/:id/approve')
  @Area('supplierTerms')
  @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(accountSchema)) body: z.infer<typeof accountSchema>, @CurrentUser() admin: User) {
    await this.details.approve(id, body.accountId, admin);
    return { ok: true };
  }

  @Post('requests/:id/reject')
  @Area('supplierTerms')
  @HttpCode(200)
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reasonSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    await this.details.reject(id, body.reason, admin);
    return { ok: true };
  }

  @Post('requests/:id/reveal')
  @Area('supplierTerms')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reveal(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.details.reveal(id, admin);
  }

  @Post(':supplierId/activate')
  @Area('supplierTerms')
  @HttpCode(200)
  async activate(@Param('supplierId', ParseUUIDPipe) id: string, @Body(new ZodPipe(accountSchema)) body: z.infer<typeof accountSchema>, @CurrentUser() admin: User) {
    await this.details.activate(id, body.accountId, admin);
    return { ok: true };
  }
}
