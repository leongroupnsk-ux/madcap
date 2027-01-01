import { cut } from '@aesculap/shared';
import { BadRequestException, Controller, Get, Module, ParseIntPipe, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { RateLimitService } from '../common/rate-limit.service';
import { config } from '../config';
import { AddressSuggestService } from './address-suggest.service';
import { CdekProvider } from './cdek.provider';
import { DELIVERY_PROVIDER } from './delivery.provider';
import { DeliveryService } from './delivery.service';
import { FakeDeliveryProvider } from './fake.provider';

@Controller('delivery')
class DeliveryController {
  constructor(
    private readonly delivery: DeliveryService,
    private readonly addresses: AddressSuggestService,
    private readonly limits: RateLimitService,
  ) {}

  /**
   * Что включено на сайте: ключ Яндекс Карт для карты ПВЗ (публичный, ограничивается по Referer в кабинете
   * разработчика) и подсказки адреса DaData. Страница оформления берёт это на сервере, браузер отдельно не ходит.
   */
  @Get('config')
  siteConfig() {
    return { mapKey: config.ymapsKey || null, addressSuggest: this.addresses.enabled };
  }

  /** Подсказки адреса курьера (DaData через сервер). Без DADATA_API_KEY — пустой список. */
  @Get('address-suggest')
  async addressSuggest(@Query('q') q: unknown, @Query('city') city: unknown, @Req() req: Request) {
    if (!this.addresses.enabled || typeof q !== 'string') return [];
    await this.limits.hit('addr-suggest', req.ip ?? 'unknown', 60, 60);
    return this.addresses.suggest(q, typeof city === 'string' ? city : undefined);
  }

  /** Каждый новый город — запрос в СДЭК: лимит на адрес, чтобы случайными городами не выжгли квоту API */
  @Get('cities')
  async cities(@Query('q') q: unknown, @Req() req: Request) {
    await this.limits.hit('delivery-cities', req.ip ?? 'unknown', 120, 60);
    return this.delivery.cities(typeof q === 'string' ? cut(q, 60) : '');
  }

  @Get('points')
  async points(@Query('cityCode', ParseIntPipe) cityCode: number, @Req() req: Request) {
    if (cityCode <= 0 || cityCode > 9_999_999) throw new BadRequestException();
    await this.limits.hit('delivery-points', req.ip ?? 'unknown', 60, 60);
    return this.delivery.points(cityCode);
  }
}

@Module({
  controllers: [DeliveryController],
  providers: [DeliveryService, AddressSuggestService, { provide: DELIVERY_PROVIDER, useFactory: () => (config.delivery.driver === 'cdek' ? new CdekProvider() : new FakeDeliveryProvider()) }],
  exports: [DeliveryService],
})
export class DeliveryModule {}
