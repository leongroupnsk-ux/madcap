import { BadRequestException, Body, ConflictException, Controller, Get, Header, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Res, StreamableFile } from '@nestjs/common';
import { payoutDetailsSchema, reasonSchema, returnApproveSchema, shipmentRejectSchema, type PayoutDetailsInput, type ReturnApproveInput, type ShipmentRejectInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { ZodPipe } from '../common/zod.pipe';
import { CurrentSupplier, SupplierAccess, type SupplierContext } from '../suppliers/supplier.guard';
import { PayoutRegistryService } from './payout-registry.service';
import { ReturnsService } from './returns.service';
import { SupplierOrdersService } from './supplier-orders.service';
import { MAX_PRINT, SupplierPrintService } from './supplier-print.service';

const modeSchema = z.object({ mode: z.enum(['split', 'registry']), reason: z.string().trim().min(5, 'Опишите причину').max(500) });
const printSchema = z.object({
  ids: z.array(z.string().uuid('Неверный id отправления')).min(1, 'Выберите отправления').max(MAX_PRINT, `Не больше ${MAX_PRINT} отправлений за раз`),
  kind: z.enum(['waybill', 'barcode']).default('waybill'),
});
/** requestedAt — когда поставщик прислал реквизиты, которые видел сотрудник: сменил их после этого — проверять нужно заново */
const activateSchema = z.object({ accountId: z.string().trim().min(3, 'Укажите ID получателя ЮKassa').max(64), requestedAt: z.coerce.date().nullish() });

@Controller('supplier')
export class SupplierOrdersController {
  constructor(
    private readonly svc: SupplierOrdersService,
    private readonly returns: ReturnsService,
    private readonly print: SupplierPrintService,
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
  payouts(@CurrentSupplier() ctx: SupplierContext, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.payouts(ctx.supplier, { from, to });
  }

  @Get('payouts/report')
  @SupplierAccess('owner')
  async report(@CurrentSupplier() ctx: SupplierContext, @Query('month') month: string, @Res({ passthrough: true }) res: Response) {
    const r = await this.svc.report(ctx.supplier, month ?? '');
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${r.name}"` });
    return r.csv;
  }

  @Put('payouts/details')
  @SupplierAccess('owner')
  details(@CurrentSupplier() ctx: SupplierContext, @Body(new ZodPipe(payoutDetailsSchema)) body: PayoutDetailsInput, @CurrentUser() user: User) {
    return this.svc.setDetails(ctx.supplier, body, user);
  }
}

/** Админка: подключение выплат после онбординга в ЮKassa (ТЗ §8). */
@Controller('admin/payouts')
@Roles('admin')
@Area('payouts')
export class AdminPayoutsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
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
  async list() {
    const rows = await this.prisma.supplier.findMany({ where: { status: 'active' }, orderBy: [{ payoutStatus: 'asc' }, { legalName: 'asc' }] });
    return rows.map((s) => ({
      id: s.id, legalName: s.legalName, inn: s.inn, payoutStatus: s.payoutStatus, accountId: s.yookassaAccountId,
      details: s.payoutLegalName ? { legalName: s.payoutLegalName, inn: s.payoutInn, bik: s.payoutBik, account: s.payoutAccount ? `•••• ${s.payoutAccount.slice(-4)}` : null } : null,
      requestedAt: s.payoutRequestedAt,
    }));
  }

  /** Куда уходят деньги поставщика, решает только владелец */
  @Post(':supplierId/activate')
  @Area('supplierTerms')
  @HttpCode(200)
  async activate(@Param('supplierId', ParseUUIDPipe) id: string, @Body(new ZodPipe(activateSchema)) body: z.infer<typeof activateSchema>, @CurrentUser() admin: User) {
    const before = await this.prisma.supplier.findUnique({ where: { id }, select: { yookassaAccountId: true } });
    if (!before) throw new NotFoundException({ message: 'Поставщик не найден' });
    await this.prisma.$transaction(async (tx) => {
      const u = await tx.supplier.updateMany({ where: { id, ...(body.requestedAt === undefined ? {} : { payoutRequestedAt: body.requestedAt }) }, data: { yookassaAccountId: body.accountId, payoutStatus: 'active' } });
      if (!u.count) throw new ConflictException({ message: 'Поставщик только что сменил реквизиты. Обновите страницу и проверьте новые.' });
      await this.audit.record(tx, admin.id, 'supplier.payouts.activate', 'supplier', id, { from: before.yookassaAccountId, to: body.accountId });
    });
    await this.audit.applied('supplier.payouts.activate');
    return { id, payoutStatus: 'active' as const };
  }
}
