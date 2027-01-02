import { Module, OnApplicationBootstrap } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { JobsService } from '../common/jobs.service';
import { DeliveryModule } from '../delivery/delivery.module';
import { PaymentsModule } from '../payments/payments.module';
import { AdminOrdersController } from './admin-orders.controller';
import { AdminOrdersService } from './admin-orders.service';
import { CartService } from './cart.service';
import { OrdersController } from './orders.controller';
import { PayoutDetailsService } from './payout-details.service';
import { PayoutRegistryService } from './payout-registry.service';
import { OrderSupportService } from './order-support.service';
import { OrdersService } from './orders.service';
import { RefundsService } from './refunds.service';
import { ReturnsService } from './returns.service';
import { ShipmentNewsService } from './shipment-news.service';
import { ShippingService } from './shipping.service';
import { AdminPayoutsController, SupplierOrdersController } from './supplier-orders.controller';
import { SupplierOrdersService } from './supplier-orders.service';
import { SupplierPrintService } from './supplier-print.service';

@Module({
  imports: [AuthModule, DeliveryModule, PaymentsModule],
  controllers: [OrdersController, SupplierOrdersController, AdminPayoutsController, AdminOrdersController],
  providers: [CartService, RefundsService, ShipmentNewsService, ShippingService, OrdersService, ReturnsService, SupplierOrdersService, AdminOrdersService, OrderSupportService, PayoutDetailsService, PayoutRegistryService, SupplierPrintService],
  exports: [OrdersService, SupplierOrdersService, CartService],
})
export class OrdersModule implements OnApplicationBootstrap {
  constructor(
    private readonly jobs: JobsService,
    private readonly orders: OrdersService,
    private readonly shipping: ShippingService,
    private readonly returns: ReturnsService,
    private readonly news: ShipmentNewsService,
  ) {}

  /**
   * Таймеры (ТЗ §10): раз в минуту — неоплаченные заказы, сроки отгрузки, сроки возвратов и несказанные новости, раз в час —
   * опрос статусов СДЭК. Каждый сам по себе: пока СДЭК не отвечает одному, остальные идут.
   */
  async onApplicationBootstrap() {
    const minutely: Record<string, () => Promise<unknown>> = {
      'orders.sweep': () => this.orders.sweep(),
      'shipping.sweep': () => this.shipping.sweep(),
      'returns.sweep': () => this.returns.sweep(),
      'news.sweep': () => this.news.sweep(),
    };
    for (const [name, run] of Object.entries(minutely)) this.jobs.register(name, async () => void (await run()), { lane: 'orders' });
    this.jobs.register('delivery.poll', async () => void (await this.shipping.pollAll()));
    for (const name of Object.keys(minutely)) await this.jobs.repeat(name, 60_000);
    await this.jobs.repeat('delivery.poll', 3_600_000);
  }
}
