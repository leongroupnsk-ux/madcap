import { BadGatewayException, Logger } from '@nestjs/common';
import { ExternalRefused, ExternalUnavailable } from '../common/external';
import { config } from '../config';
import { mapCdekStatus, type City, type CreateDeliveryOrder, type DeliveryOrderCheck, type DeliveryOrderState, type DeliveryProvider, type Parcel, type Point, type Quote } from './delivery.provider';

/** Тарифы «Посылка»: склад-склад (до ПВЗ) и склад-дверь (курьер); запасные — «Экспресс». */
const TARIFFS = { pvz: [136, 483], courier: [137, 482] } as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rub = (kop: number) => Math.round(kop) / 100;

/** СДЭК API v2 (ТЗ §10). Тестовый контур — https://api.edu.cdek.ru/v2. */
export class CdekProvider implements DeliveryProvider {
  readonly name = 'cdek' as const;
  private readonly logger = new Logger('CDEK');
  private token: { value: string; until: number } | null = null;

  private async auth(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const { cdekUrl, cdekClientId, cdekSecret } = config.delivery;
    const body = await this.request<{ access_token: string; expires_in: number }>(`${cdekUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cdekClientId, client_secret: cdekSecret }),
      signal: AbortSignal.timeout(15000),
    });
    this.token = { value: body.access_token, until: Date.now() + (body.expires_in - 60) * 1000 };
    return body.access_token;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const token = await this.auth();
    return this.request<T>(`${config.delivery.cdekUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  }

  private async request<T>(url: string, init: RequestInit): Promise<T> {
    const what = `${init.method} ${url.slice(config.delivery.cdekUrl.length)}`;
    let res: Response;
    let json: any;
    try {
      res = await fetch(url, init);
      const text = await res.text();
      // При сбоях СДЭК отвечает страницей HTML — это тоже «нет ответа»
      json = text ? JSON.parse(text) : {};
    } catch (e) {
      this.logger.warn(`${what} → нет ответа: ${(e as Error).message}`);
      throw new ExternalUnavailable('СДЭК не отвечает, попробуйте через несколько минут', `СДЭК не ответил: ${(e as Error).message}`);
    }
    if (res.ok) return json as T;
    const err = json?.requests?.[0]?.errors?.[0]?.message ?? json?.errors?.[0]?.message ?? res.statusText;
    this.logger.warn(`${what} → ${res.status}: ${err}`);
    if (res.status >= 500 || res.status === 408 || res.status === 429) throw new ExternalUnavailable('СДЭК не отвечает, попробуйте через несколько минут', `СДЭК ответил ${res.status}: ${err}`);
    throw new ExternalRefused(`СДЭК: ${err}`, res.status);
  }

  async cities(query: string): Promise<City[]> {
    // Подсказки по началу названия: «Каза» → Казань, Казацкое…
    const rows = await this.call<{ code: number; full_name: string }[]>('GET', `/location/suggest/cities?country_code=RU&name=${encodeURIComponent(query)}`);
    return rows.slice(0, 10).map((c) => {
      const [city, ...rest] = c.full_name.split(', ');
      return { code: c.code, city, region: rest.filter((x) => x !== 'Россия').join(', ') };
    });
  }

  async points(cityCode: number): Promise<Point[]> {
    const rows = await this.call<any[]>('GET', `/deliverypoints?city_code=${cityCode}&type=PVZ&country_code=RU`);
    return rows
      .filter((p) => p.is_handout !== false)
      .map((p) => ({
        code: p.code,
        name: p.name,
        address: p.location?.address ?? p.location?.address_full ?? '',
        workTime: p.work_time ?? '',
        lat: p.location?.latitude ?? 0,
        lon: p.location?.longitude ?? 0,
        reception: Boolean(p.is_reception),
      }));
  }

  async quote(from: number, to: number, parcel: Parcel): Promise<Quote[]> {
    const res = await this.call<{ tariff_codes?: { tariff_code: number; delivery_sum: number; period_min: number; period_max: number }[] }>('POST', '/calculator/tarifflist', {
      from_location: { code: from },
      to_location: { code: to },
      packages: [{ weight: parcel.weightG, length: parcel.lengthCm, width: parcel.widthCm, height: parcel.heightCm }],
    });
    const list = res.tariff_codes ?? [];
    const out: Quote[] = [];
    for (const type of ['pvz', 'courier'] as const) {
      const t = TARIFFS[type].map((code) => list.find((x) => x.tariff_code === code)).find(Boolean);
      if (t) out.push({ type, tariffCode: t.tariff_code, price: Math.ceil(t.delivery_sum) * 100, periodMin: t.period_min, periodMax: t.period_max });
    }
    return out;
  }

  async createOrder(o: CreateDeliveryOrder): Promise<{ uuid: string }> {
    const res = await this.call<{ entity?: { uuid: string } }>('POST', '/orders', {
      type: 1,
      number: o.number,
      tariff_code: o.tariffCode,
      shipment_point: o.shipmentPoint,
      ...(o.to.type === 'pvz' ? { delivery_point: o.to.pvzCode } : { to_location: { code: o.to.cityCode, address: o.to.address } }),
      recipient: { name: o.recipient.name, email: o.recipient.email, phones: [{ number: o.recipient.phone }] },
      // Форма собственности по справочнику СДЭК: 137 — организация (ИНН 10 цифр), 63 — ИП (12 цифр); переопределяется в .env.
      seller: { name: o.seller.name, inn: o.seller.inn, phone: o.seller.phone, ownership_form: o.seller.inn.length === 12 ? config.delivery.cdekFormIp : config.delivery.cdekFormOrg },
      packages: [
        {
          number: '1',
          weight: o.parcel.weightG,
          length: o.parcel.lengthCm,
          width: o.parcel.widthCm,
          height: o.parcel.heightCm,
          items: o.items.map((i) => ({ name: i.name.slice(0, 255), ware_key: i.sku.slice(0, 50), payment: { value: 0 }, cost: rub(i.price), weight: i.weightG, amount: i.qty })),
        },
      ],
    });
    // Без номера в ответе неизвестно, создан ли заказ: следующая попытка сначала поищет его по нашему номеру
    if (!res.entity?.uuid) throw new ExternalUnavailable('СДЭК не вернул идентификатор заказа, попробуйте через несколько минут');
    return { uuid: res.entity.uuid };
  }

  async checkOrder(uuid: string): Promise<DeliveryOrderCheck> {
    for (let i = 0; i < 10; i++) {
      await sleep(700);
      const st = await this.call<{ requests?: { type: string; state: string; errors?: { message: string }[] }[] }>('GET', `/orders/${uuid}`);
      const create = st.requests?.find((r) => r.type === 'CREATE');
      if (create?.state === 'INVALID') return { state: 'invalid', reason: create.errors?.map((e) => e.message).join('; ') || 'ошибка проверки' };
      if (create?.state === 'SUCCESSFUL') return { state: 'ok' };
    }
    return { state: 'pending' };
  }

  async findOrder(number: string): Promise<string | null> {
    try {
      const st = await this.call<{ entity?: { uuid?: string }; requests?: { type: string; state: string }[] }>('GET', `/orders?im_number=${encodeURIComponent(number)}`);
      if (st.requests?.some((r) => r.type === 'CREATE' && r.state === 'INVALID')) return null;
      return st.entity?.uuid ?? null;
    } catch (e) {
      // Заказа с таким номером нет — СДЭК отвечает отказом. Другой отказ (ключи, права) ничего о заказе не говорит
      if (e instanceof ExternalRefused && (e.httpStatus === 400 || e.httpStatus === 404)) return null;
      throw e;
    }
  }

  async getOrder(uuid: string): Promise<DeliveryOrderState> {
    const res = await this.call<{ entity?: { cdek_number?: string; statuses?: { code: string; name: string; date_time: string }[] } }>('GET', `/orders/${uuid}`);
    const statuses = [...(res.entity?.statuses ?? [])].sort((a, b) => b.date_time.localeCompare(a.date_time));
    const last = statuses[0];
    // «2026-12-30T12:45:00+0000»: двоеточие в поясе стандарт требует, а СДЭК не пишет
    const accepted = statuses.filter((s) => mapCdekStatus(s.code)).map((s) => new Date(s.date_time.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))).filter((d) => !Number.isNaN(d.getTime())).at(-1);
    return { trackNo: res.entity?.cdek_number ?? null, statusCode: last?.code ?? null, statusName: last?.name ?? null, status: last ? mapCdekStatus(last.code) : null, acceptedAt: accepted ?? null };
  }

  async print(uuid: string, kind: 'waybill' | 'barcode'): Promise<Buffer> {
    const path = kind === 'waybill' ? '/print/orders' : '/print/barcodes';
    const created = await this.call<{ entity: { uuid: string } }>('POST', path, { orders: [{ order_uuid: uuid }], copy_count: 1, ...(kind === 'barcode' ? { format: 'A6' } : {}) });
    // Формирование PDF асинхронное: ждём статуса READY до ~15 секунд.
    for (let i = 0; i < 15; i++) {
      const st = await this.call<{ entity: { url?: string; statuses?: { code: string }[] } }>('GET', `${path}/${created.entity.uuid}`);
      if (st.entity.url) {
        const pdf = await fetch(st.entity.url, { headers: { Authorization: `Bearer ${await this.auth()}` }, signal: AbortSignal.timeout(20000) });
        if (!pdf.ok) break;
        return Buffer.from(await pdf.arrayBuffer());
      }
      if (st.entity.statuses?.some((s) => s.code === 'INVALID')) break;
      await sleep(1000);
    }
    throw new BadGatewayException({ message: 'СДЭК не сформировал PDF, попробуйте через минуту' });
  }
}
