import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Logger, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { addressSchema, cartLineSchema, cartSchema, checkoutSchema, cut, reasonSchema, returnRequestSchema, returnSentSchema, type AddressInput, type CartLineInput, type CheckoutInput, type ReturnRequestInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import type { Request } from 'express';
import { z } from 'zod';
import { AuthGuard, CurrentUser } from '../auth/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AlertService } from '../common/alert.service';
import { RateLimitService } from '../common/rate-limit.service';
import { ZodPipe, unstorable } from '../common/zod.pipe';
import { config } from '../config';
import { FakePaymentsProvider } from '../payments/fake.provider';
import { CartService } from './cart.service';
import { OrdersService } from './orders.service';
import { RefundsService } from './refunds.service';
import { ReturnsService } from './returns.service';
import { ShippingService } from './shipping.service';
import { fromYooKassa } from './webhook-ip';

const quoteSchema = z.object({ lines: z.array(cartLineSchema).max(100), cityCode: z.number().int().positive() });
const orderSchema = checkoutSchema.and(z.object({ lines: z.array(cartLineSchema).min(1).max(100) }));
/** Уведомление для журнала. Символ, который база не хранит, не повод его потерять: тогда записываем только то, что из него взяли */
const storable = (body: object, short: object) => (unstorable(body) ? short : body);
const testPaySchema = z.object({ result: z.enum(['card', 'sbp', 'fail']) });

@Controller()
export class OrdersController {
  private readonly logger = new Logger('Orders');

  constructor(
    private readonly cart: CartService,
    private readonly orders: OrdersService,
    private readonly shipping: ShippingService,
    private readonly returns: ReturnsService,
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
    private readonly alerts: AlertService,
    private readonly refunds: RefundsService,
  ) {}

  // ─── корзина ─────────────────────────────────────────────────────────

  @Get('cart')
  @UseGuards(AuthGuard)
  getCart(@CurrentUser() user: User) {
    return this.cart.get(user.id);
  }

  @Put('cart')
  @UseGuards(AuthGuard)
  putCart(@CurrentUser() user: User, @Body(new ZodPipe(cartSchema)) body: { lines: CartLineInput[] }) {
    return this.cart.replace(user.id, body.lines);
  }

  @Post('cart/check')
  @HttpCode(200)
  async check(@Body(new ZodPipe(cartSchema)) body: { lines: CartLineInput[] }) {
    // Комиссия поставщика — его условия с площадкой: покупателю её не показываем
    return { items: (await this.cart.check(body.lines)).map(({ commissionBp: _, ...line }) => line) };
  }

  @Post('checkout/quote')
  @HttpCode(200)
  async quote(@Body(new ZodPipe(quoteSchema)) body: { lines: CartLineInput[]; cityCode: number }, @Req() req: Request) {
    // Публичный расчёт ходит в СДЭК: ограничиваем, чтобы случайными городами не выжгли квоту API
    await this.rateLimit.hit('quote', req.ip ?? 'unknown', 60, 600);
    return this.orders.quote(body.lines, body.cityCode);
  }

  // ─── адреса ──────────────────────────────────────────────────────────

  @Get('me/addresses')
  @UseGuards(AuthGuard)
  addresses(@CurrentUser() user: User) {
    return this.prisma.address.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
  }

  @Post('me/addresses')
  @UseGuards(AuthGuard)
  async addAddress(@CurrentUser() user: User, @Body(new ZodPipe(addressSchema)) body: AddressInput) {
    if ((await this.prisma.address.count({ where: { userId: user.id } })) >= 20) throw new BadRequestException({ message: 'Не больше 20 адресов' });
    return this.prisma.address.create({ data: { userId: user.id, ...body } });
  }

  @Delete('me/addresses/:id')
  @UseGuards(AuthGuard)
  async deleteAddress(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    await this.prisma.address.deleteMany({ where: { id, userId: user.id } });
    return { ok: true };
  }

  // ─── заказы ──────────────────────────────────────────────────────────

  @Post('orders')
  @UseGuards(AuthGuard)
  async create(@CurrentUser() user: User, @Body(new ZodPipe(orderSchema)) body: CheckoutInput & { lines: CartLineInput[] }) {
    await this.rateLimit.hit('order', user.id, 10, 600);
    const { number, confirmationUrl } = await this.orders.create(user, body.lines, body);
    return { number, confirmationUrl };
  }

  @Get('orders')
  @UseGuards(AuthGuard)
  list(@CurrentUser() user: User) {
    return this.orders.list(user);
  }

  @Get('orders/:number')
  @UseGuards(AuthGuard)
  view(@CurrentUser() user: User, @Param('number') number: string) {
    return this.orders.view(user, number);
  }

  @Post('orders/:number/cancel')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  cancel(@CurrentUser() user: User, @Param('number') number: string) {
    return this.orders.cancelByBuyer(user, number);
  }

  @Post('orders/:number/pay')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  pay(@CurrentUser() user: User, @Param('number') number: string) {
    return this.orders.retryPayment(user, number);
  }

  @Post('orders/:number/shipments/:no/return')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  requestReturn(
    @CurrentUser() user: User,
    @Param('number') number: string,
    @Param('no', ParseIntPipe) no: number,
    @Body(new ZodPipe(returnRequestSchema)) body: ReturnRequestInput,
  ) {
    return this.returns.request(user, number, no, body);
  }

  @Post('orders/:number/returns/:id/cancel')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  cancelReturn(@CurrentUser() user: User, @Param('number') number: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.returns.cancel(user, number, id);
  }

  /** Покупатель отправил вещь */
  @Post('orders/:number/returns/:id/sent')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  returnSent(@CurrentUser() user: User, @Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(returnSentSchema)) body: { trackNo: string }) {
    return this.returns.sent(user, number, id, body.trackNo);
  }

  /** Не согласен с отказом — решит поддержка */
  @Post('orders/:number/returns/:id/appeal')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  appealReturn(@CurrentUser() user: User, @Param('number') number: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reasonSchema)) body: { reason: string }) {
    return this.returns.appeal(user, number, id, body.reason);
  }

  // ─── уведомления платёжки и СДЭК ─────────────────────────────────────

  /** Вебхук ЮKassa: принимаем только id, статус перечитываем через API. */
  @Post('payments/webhook')
  @HttpCode(200)
  async paymentWebhook(@Req() req: Request, @Body() body: { event?: string; object?: { id?: string; payment_id?: string } }) {
    if (this.orders.payments.name === 'yookassa' && config.isProd && !fromYooKassa(req.ip ?? '')) throw new ForbiddenException();
    // У refund.* нужен id самого возврата: по одному платежу их бывает несколько
    const event = typeof body?.event === 'string' ? body.event : '';
    const id = event.startsWith('refund.') ? body.object?.id : (body?.object?.payment_id ?? body?.object?.id);
    if (typeof id !== 'string' || !event || unstorable([event, id])) throw new BadRequestException();
    await this.prisma.webhookEvent.upsert({
      where: { source_objectId_event: { source: 'yookassa', objectId: id, event } },
      update: {},
      create: { source: 'yookassa', objectId: id, event, payload: storable(body, { event, object: { id } }) },
    });
    if (event.startsWith('payment.')) {
      try {
        await this.orders.handlePayment(id);
      } catch (e) {
        // Алерт на падение вебхука оплаты (ТЗ §11); 500 — ЮKassa повторит уведомление
        await this.alerts.send(`Вебхук ЮKassa не обработан: ${id}`, `${event}\n${(e as Error).stack ?? e}`);
        throw e;
      }
    } else if (event.startsWith('refund.')) await this.refunds.onWebhook(id);
    return { ok: true };
  }

  /**
   * Вебхук СДЭК ORDER_STATUS: статусу из тела не верим, по uuid перечитываем заказ. Ошибкой не отвечаем: после суток
   * неудач СДЭК удаляет подписку совсем. Не вышло сейчас — статус дочитает ежечасный опрос.
   */
  @Post('delivery/cdek-webhook')
  @HttpCode(200)
  async cdekWebhook(@Body() body: { type?: string; uuid?: string; attributes?: { code?: string; related_entities?: { uuid?: string }[] } }) {
    if (body?.type !== 'ORDER_STATUS' || typeof body.uuid !== 'string') return { ok: true };
    // Чужие uuid не пишем в журнал: иначе его можно засорить произвольными событиями
    // У обратного заказа свой uuid, а прямой назван в related_entities
    const related = Array.isArray(body.attributes?.related_entities) ? body.attributes.related_entities.map((r) => r?.uuid) : [];
    const event = typeof body.attributes?.code === 'string' ? cut(body.attributes.code, 80) : 'status';
    try {
      const s = await this.shipping.findByCdek([body.uuid, ...related].filter((x): x is string => typeof x === 'string').slice(0, 10));
      if (!s) return { ok: true };
      await this.prisma.webhookEvent.upsert({
        where: { source_objectId_event: { source: 'cdek', objectId: body.uuid, event } },
        update: {},
        create: { source: 'cdek', objectId: body.uuid, event, payload: storable(body, { uuid: body.uuid, event }) },
      });
      await this.shipping.sync(s.id);
    } catch (e) {
      this.logger.warn(`вебхук СДЭК ${body.uuid} ${event}: ${(e as Error).message}`);
    }
    return { ok: true };
  }

  // ─── тестовая оплата (только PAYMENTS_DRIVER=fake) ───────────────────

  private fake() {
    if (!(this.orders.payments instanceof FakePaymentsProvider)) throw new NotFoundException();
    return this.orders.payments;
  }

  @Get('payments/test/:id')
  async testPayment(@Param('id') id: string) {
    const p = await this.fake().load(id);
    return { id: p.id, status: p.status, amount: p.amount, description: p.description, shop: config.brandName, orderNumber: p.metadata.orderNumber };
  }

  @Post('payments/test/:id')
  @HttpCode(200)
  async settleTest(@Param('id') id: string, @Body(new ZodPipe(testPaySchema)) body: { result: 'card' | 'sbp' | 'fail' }) {
    const p = await this.fake().settle(id, body.result);
    // Имитация вебхука ЮKassa
    await this.orders.handlePayment(id);
    return { status: p.status, orderNumber: p.metadata.orderNumber };
  }
}
