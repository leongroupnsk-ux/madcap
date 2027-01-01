import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { RedisService } from '../common/redis.service';
import { DELIVERY_PROVIDER, type City, type DeliveryProvider, type Parcel, type Point, type Quote } from './delivery.provider';

/** price — в копейках: из цен складывается объявленная ценность */
type ParcelItem = { qty: number; price: number; weightG?: number | null; lengthMm?: number | null; widthMm?: number | null; heightMm?: number | null };

/** Габариты посылки по товарам: вес суммируется, вещи складываются стопкой. */
export function parcelOf(items: ParcelItem[]): Parcel {
  let weightG = 0;
  let lengthCm = 30;
  let widthCm = 25;
  let heightCm = 0;
  let value = 0;
  for (const i of items) {
    weightG += (i.weightG ?? 400) * i.qty;
    lengthCm = Math.max(lengthCm, Math.ceil((i.lengthMm ?? 300) / 10));
    widthCm = Math.max(widthCm, Math.ceil((i.widthMm ?? 250) / 10));
    heightCm += Math.ceil((i.heightMm ?? 50) / 10) * i.qty;
    value += i.price * i.qty;
  }
  return { weightG: Math.max(weightG, 100), lengthCm, widthCm, heightCm: Math.min(Math.max(heightCm, 5), 80), value };
}

/** Тарифы и пункты СДЭК с кэшем в Redis (тарифы — 15 минут, ТЗ §10). */
@Injectable()
export class DeliveryService {
  constructor(
    @Inject(DELIVERY_PROVIDER) readonly provider: DeliveryProvider,
    private readonly redis: RedisService,
  ) {}

  private async cached<T>(key: string, ttlS: number, load: () => Promise<T>): Promise<T> {
    const hit = await this.redis.cacheGet<T>(key);
    if (hit !== undefined) return hit;
    const value = await load();
    await this.redis.cacheSet(key, value, ttlS);
    return value;
  }

  cities(q: string): Promise<City[]> {
    const query = q.trim();
    if (query.length < 2) return Promise.resolve([]);
    return this.cached(`dlv:${this.provider.name}:cities:${query.toLowerCase()}`, 86400, () => this.provider.cities(query));
  }

  points(cityCode: number): Promise<Point[]> {
    return this.cached(`dlv:${this.provider.name}:points:${cityCode}`, 3600, () => this.provider.points(cityCode));
  }

  /** Пункт, который выбрал человек: он должен быть в том городе, по которому посчитан тариф. Адрес берём из СДЭК, а не из запроса */
  async point(cityCode: number, city: string, code: string): Promise<Point> {
    const point = (await this.points(cityCode)).find((p) => p.code === code);
    if (!point) throw new BadRequestException({ message: `Пункт выдачи не найден в городе ${city} — выберите его заново` });
    return point;
  }

  quote(from: number, to: number, parcel: Parcel): Promise<Quote[]> {
    const key = `dlv:${this.provider.name}:quote:${from}:${to}:${parcel.weightG}:${parcel.lengthCm}x${parcel.widthCm}x${parcel.heightCm}:${parcel.value}`;
    return this.cached(key, 900, () => this.provider.quote(from, to, parcel));
  }

  /**
   * Оценка доставки для страницы товара: самый дешёвый тариф до ПВЗ и курьером со сроками (без срока отгрузки).
   * Кэш — час по паре городов, весу и цене (от неё страховой сбор); габариты одной вещи почти не влияют на тариф.
   * Ошибка СДЭК не кэшируется: следующий запрос попробует снова.
   */
  async estimate(from: number, to: number, parcel: Parcel): Promise<{ pvz: Quote | null; courier: Quote | null }> {
    return this.cached(`dlv:${this.provider.name}:estimate:${from}:${to}:${parcel.weightG}:${parcel.value}`, 3600, async () => {
      const quotes = await this.provider.quote(from, to, parcel);
      const cheapest = (type: Quote['type']) => quotes.filter((q) => q.type === type).sort((a, b) => a.price - b.price)[0] ?? null;
      return { pvz: cheapest('pvz'), courier: cheapest('courier') };
    });
  }
}
