import { BadGatewayException, Logger } from '@nestjs/common';
import { cut } from '@aesculap/shared';
import { ExternalRefused, ExternalUnavailable } from '../common/external';
import { config } from '../config';
import { PARTIAL, readCdekStatus } from './cdek-statuses';
import { type City, type CreateDeliveryOrder, type DeliveryDestination, type DeliveryOrderCheck, type DeliveryOrderRemoval, type DeliveryOrderState, type DeliveryOrderUpdate, type DeliveryProvider, type Parcel, type Point, type Quote } from './delivery.provider';

/** Тарифы «Посылка»: склад-склад (до ПВЗ) и склад-дверь (курьер); запасные — «Экспресс». */
const TARIFFS = { pvz: [136, 483], courier: [137, 482] } as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rub = (kop: number) => Math.round(kop) / 100;
/** «2026-12-30T12:45:00+0000»: двоеточие в поясе стандарт требует, а СДЭК не пишет */
const cdekDate = (v: string | undefined) => {
  const d = v ? new Date(v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
/** Заказа с таким номером нет: его удалили или не создавали */
const notFound = (e: unknown) => e instanceof ExternalRefused && (e.httpStatus === 404 || Boolean(e.code?.startsWith('v2_entity_not_found')) || e.code === 'v2_order_not_found');

/** Кому и куда — одинаково в новом заказе и при правке */
const destination = (d: DeliveryDestination) => ({
  ...(d.to.type === 'pvz' ? { delivery_point: d.to.pvzCode } : { to_location: { code: d.to.cityCode, address: d.to.address && cut(d.to.address, 255) } }),
  recipient: { name: d.recipient.name, email: d.recipient.email, phones: [{ number: d.recipient.phone }] },
});

type CdekRequest = { request_uuid?: string; type: string; state: string; errors?: { code?: string; message: string }[] };
type CdekStatus = { code: string; name: string; date_time: string; reason_code?: string; deleted?: boolean };
type CdekOrder = {
  entity?: { uuid?: string; cdek_number?: string; statuses?: CdekStatus[]; keep_free_until?: string; delivery_point?: string };
  requests?: CdekRequest[];
  related_entities?: { type: string; uuid: string }[];
};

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

  private async call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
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
    const first = json?.requests?.[0]?.errors?.[0] ?? json?.errors?.[0];
    const err = first?.message ?? res.statusText;
    this.logger.warn(`${what} → ${res.status}: ${err}`);
    if (res.status >= 500 || res.status === 408 || res.status === 429) throw new ExternalUnavailable('СДЭК не отвечает, попробуйте через несколько минут', `СДЭК ответил ${res.status}: ${err}`);
    throw new ExternalRefused(`СДЭК: ${err}`, res.status, `СДЭК: ${err}`, first?.code ?? null);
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

  /**
   * Цена — total_sum: с НДС и страховым сбором от объявленной ценности. Базовая delivery_sum меньше того, что СДЭК потом
   * выставит, она — на случай, если итога в ответе нет. Срок — в календарных днях: period_* у СДЭК рабочие, а дату доставки покупатель ждёт по календарю.
   */
  async quote(from: number, to: number, parcel: Parcel): Promise<Quote[]> {
    const res = await this.call<{
      tariff_codes?: { tariff_code: number; result?: { total_sum?: number; delivery_sum?: number; period_min: number; period_max: number; calendar_min?: number; calendar_max?: number; errors?: unknown[] } }[];
      errors?: { message: string }[];
    }>('POST', '/calculator/tariffAndService', {
      type: 1,
      from_location: { code: from },
      to_location: { code: to },
      packages: [{ weight: parcel.weightG, length: parcel.lengthCm, width: parcel.widthCm, height: parcel.heightCm }],
      services: [{ code: 'INSURANCE', parameter: String(Math.ceil(parcel.value / 100)) }],
    });
    const list = res.tariff_codes ?? [];
    // Ошибка вместо тарифов — это «не посчитали», а не «не доставляем»
    if (!list.length && res.errors?.length) throw new ExternalUnavailable('СДЭК не рассчитал доставку, попробуйте ещё раз', `СДЭК не рассчитал доставку: ${res.errors[0].message}`);
    const out: Quote[] = [];
    for (const type of ['pvz', 'courier'] as const) {
      for (const code of TARIFFS[type]) {
        const r = list.find((x) => x.tariff_code === code)?.result;
        const price = r?.total_sum || r?.delivery_sum;
        if (!r || !price || r.errors?.length) continue;
        out.push({ type, tariffCode: code, price: Math.ceil(price) * 100, periodMin: r.calendar_min ?? r.period_min, periodMax: r.calendar_max ?? r.period_max });
        break;
      }
    }
    return out;
  }

  async createOrder(o: CreateDeliveryOrder): Promise<{ uuid: string }> {
    const res = await this.call<{ entity?: { uuid: string } }>('POST', '/orders', {
      type: 1,
      number: o.number,
      tariff_code: o.tariffCode,
      shipment_point: o.shipmentPoint,
      ...destination(o),
      ...(o.comment ? { comment: cut(o.comment, 255) } : {}),
      // Форма собственности по справочнику СДЭК: 137 — организация (ИНН 10 цифр), 63 — ИП (12 цифр); переопределяется в .env.
      seller: { name: o.seller.name, inn: o.seller.inn, phone: o.seller.phone, ownership_form: o.seller.inn.length === 12 ? config.delivery.cdekFormIp : config.delivery.cdekFormOrg },
      packages: [
        {
          number: '1',
          weight: o.parcel.weightG,
          length: o.parcel.lengthCm,
          width: o.parcel.widthCm,
          height: o.parcel.heightCm,
          items: o.items.map((i) => ({ name: cut(i.name, 255), ware_key: i.sku.slice(0, 50), payment: { value: 0 }, cost: rub(i.price), weight: i.weightG, amount: i.qty })),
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
      const st = await this.call<CdekOrder>('GET', `/orders/${uuid}`);
      const create = st.requests?.find((r) => r.type === 'CREATE');
      if (create?.state === 'INVALID') return { state: 'invalid', reason: create.errors?.map((e) => e.message).join('; ') || 'ошибка проверки' };
      if (create?.state === 'SUCCESSFUL') return { state: 'ok' };
    }
    return { state: 'pending' };
  }

  /**
   * «Изменение заказа»: получателя СДЭК требует целиком, а что станет с полем, которого в запросе нет, не обещает —
   * поэтому шлём всё, что знаем, и пустой комментарий тоже. Ответ «принят» — ещё не итог: его дочитываем, как при удалении.
   */
  async updateOrder(uuid: string, d: DeliveryDestination): Promise<DeliveryOrderUpdate> {
    try {
      const sent = await this.call<CdekOrder>('PATCH', '/orders', { uuid, type: 1, ...destination(d), ...(d.to.type === 'courier' ? { comment: cut(d.comment ?? '', 255) } : {}) });
      const id = sent.requests?.find((r) => r.type === 'UPDATE')?.request_uuid;
      for (let i = 0; i < 10; i++) {
        await sleep(700);
        const st = await this.call<CdekOrder>('GET', `/orders/${uuid}`);
        const update = st.requests?.filter((r) => r.type === 'UPDATE' && (!id || r.request_uuid === id)).at(-1);
        if (update?.state === 'INVALID') return this.refusedUpdate(update.errors?.[0]?.code ?? null, update.errors?.map((e) => e.message).join('; ') || 'причина не указана');
        if (update?.state !== 'SUCCESSFUL') continue;
        // Пункт закрыт или не берёт такую посылку — СДЭК молча назначает ближайший
        const point = st.entity?.delivery_point;
        return d.to.type === 'pvz' && point && point !== d.to.pvzCode ? { state: 'moved', point } : { state: 'updated' };
      }
      return { state: 'pending' };
    } catch (e) {
      if (notFound(e)) return { state: 'gone' };
      if (e instanceof ExternalRefused && e.httpStatus === 400) return this.refusedUpdate(e.code, e.detail.replace(/^СДЭК: /, ''));
      throw e;
    }
  }

  private refusedUpdate(code: string | null, reason: string): DeliveryOrderUpdate {
    if (code === 'v2_update_forbidden') return { state: 'taken' };
    // Прошлая правка или проверка нового заказа ещё не закончилась
    if (code === 'v2_similar_request_still_processed' || code === 'v2_entity_not_ready') return { state: 'pending' };
    return code === 'v2_entity_invalid' ? { state: 'gone' } : { state: 'invalid', reason };
  }

  /**
   * Удаление в СДЭК идёт после ответа, как и создание, поэтому итог дочитываем. Отказ бывает один: посылку уже приняли.
   */
  async deleteOrder(uuid: string): Promise<DeliveryOrderRemoval> {
    try {
      await this.call('DELETE', `/orders/${uuid}`);
      for (let i = 0; i < 4; i++) {
        await sleep(700);
        const st = await this.call<CdekOrder>('GET', `/orders/${uuid}`);
        if (this.last(st)?.code === 'REMOVED') return 'removed';
        const del = st.requests?.filter((r) => r.type === 'DELETE').at(-1);
        if (del?.state === 'SUCCESSFUL') return 'removed';
        if (del?.state === 'INVALID') return this.refusedRemoval(uuid, del.errors?.[0]?.code ?? null, del.errors?.[0]?.message ?? 'причина не указана');
      }
      return 'pending';
    } catch (e) {
      if (notFound(e)) return 'removed';
      if (e instanceof ExternalRefused && e.httpStatus === 400) return this.refusedRemoval(uuid, e.code, e.detail);
      throw e;
    }
  }

  private refusedRemoval(uuid: string, code: string | null, detail: string): DeliveryOrderRemoval {
    if (code?.startsWith('error_validate_order_delete')) return 'taken';
    this.logger.warn(`удаление заказа ${uuid}: ${detail}`);
    return 'pending';
  }

  /** Последний действующий статус: «вручён» и «не вручён» СДЭК иногда отзывает и помечает deleted */
  private last(o: CdekOrder) {
    return this.statuses(o)[0] as CdekStatus | undefined;
  }

  private statuses(o: CdekOrder) {
    return (o.entity?.statuses ?? []).filter((s) => !s.deleted).sort((a, b) => (cdekDate(b.date_time)?.getTime() ?? 0) - (cdekDate(a.date_time)?.getTime() ?? 0));
  }

  async findOrder(number: string): Promise<string | null> {
    try {
      const st = await this.call<CdekOrder>('GET', `/orders?im_number=${encodeURIComponent(number)}`);
      if (st.requests?.some((r) => r.type === 'CREATE' && r.state === 'INVALID') || this.last(st)?.code === 'REMOVED') return null;
      return st.entity?.uuid ?? null;
    } catch (e) {
      // Заказа с таким номером нет — СДЭК отвечает отказом. Другой отказ (ключи, права) ничего о заказе не говорит
      if (e instanceof ExternalRefused && (e.httpStatus === 400 || e.httpStatus === 404)) return null;
      throw e;
    }
  }

  async getOrder(uuid: string): Promise<DeliveryOrderState> {
    const res = await this.call<CdekOrder>('GET', `/orders/${uuid}`).catch((e) => {
      if (notFound(e)) return null;
      throw e;
    });
    if (!res) return { trackNo: null, statusCode: 'REMOVED', statusName: 'Удалён', status: null };
    const statuses = this.statuses(res);
    const last = statuses[0];
    const now = last ? readCdekStatus(last.code, last.reason_code) : null;
    const accepted = statuses.filter((s) => readCdekStatus(s.code).status).map((s) => cdekDate(s.date_time)).filter((d) => d !== null).at(-1);
    return {
      trackNo: res.entity?.cdek_number ?? null,
      statusCode: last?.code ?? null,
      statusName: last?.name ?? null,
      status: now?.status ?? null,
      unknown: now ? !now.known : false,
      reason: now?.reason ?? null,
      partial: now?.status === 'delivered' && String(last?.reason_code ?? '') === PARTIAL,
      acceptedAt: accepted ?? null,
      keepUntil: cdekDate(res.entity?.keep_free_until),
      returnUuid: res.related_entities?.find((r) => r.type === 'return_order')?.uuid ?? null,
    };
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
