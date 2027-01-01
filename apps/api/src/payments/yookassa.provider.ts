import { Logger } from '@nestjs/common';
import { cut } from '@aesculap/shared';
import { ExternalRefused, ExternalUnavailable } from '../common/external';
import { config } from '../config';
import { kop, money, type CreatePayment, type CreateRefund, type ListedRefund, type PaymentState, type PaymentsProvider, type Receipt, type RefundState, type Transfer } from './payments.provider';

const API = 'https://api.yookassa.ru/v3';

function receiptBody(r: Receipt) {
  return {
    customer: { email: r.customer.email, ...(r.customer.phone ? { phone: r.customer.phone.replace(/^\+/, '') } : {}) },
    items: r.items.map((i) => ({
      description: cut(i.description, 128),
      quantity: i.quantity.toFixed(2),
      amount: money(i.amount),
      vat_code: i.vatCode,
      payment_mode: 'full_payment',
      payment_subject: i.subject,
      ...(i.supplier ? { agent_type: 'agent', supplier: { name: cut(i.supplier.name, 256), inn: i.supplier.inn } } : {}),
    })),
  };
}

const transferBody = (t: Transfer) => ({
  account_id: t.accountId,
  amount: money(t.amount),
  platform_fee_amount: money(t.platformFee),
  ...(t.description ? { description: cut(t.description, 128) } : {}),
});

function methodLabel(pm: any): string | null {
  if (!pm) return null;
  if (pm.type === 'bank_card') return pm.card?.last4 ? `Карта •••• ${pm.card.last4}` : 'Банковская карта';
  if (pm.type === 'sbp') return 'СБП';
  return pm.title ?? pm.type;
}

/**
 * ЮKassa для платформ (сплитование): платёж с transfers, чек «Чеки от ЮKassa» с признаком агента,
 * возвраты с sources. Ключ идемпотентности — в заголовке Idempotence-Key (ТЗ §10).
 */
export class YooKassaProvider implements PaymentsProvider {
  readonly name = 'yookassa' as const;
  private readonly logger = new Logger('YooKassa');

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, idempotenceKey?: string): Promise<T> {
    const { yookassaShopId, yookassaSecret } = config.payments;
    const down = 'Платёжный сервис временно недоступен, попробуйте ещё раз';
    let res: Response;
    let json: any;
    try {
      res = await fetch(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${yookassaShopId}:${yookassaSecret}`).toString('base64')}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(idempotenceKey ? { 'Idempotence-Key': idempotenceKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      json = await res.json();
    } catch (e) {
      // Ответа нет или он оборвался: запрос мог и выполниться
      this.logger.warn(`${method} ${path} → нет ответа: ${(e as Error).message}`);
      const slow = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError';
      throw new ExternalUnavailable(down, slow ? 'ЮKassa не ответила за 20 секунд' : e instanceof SyntaxError ? 'ЮKassa прислала непонятный ответ' : 'нет связи с ЮKassa');
    }
    if (res.ok) return json as T;
    const detail = `ЮKassa ответила ${res.status}: ${json?.description ?? res.statusText}`;
    this.logger.warn(`${method} ${path} → ${detail}`);
    // 4xx — запрос не выполнен. 408, 429 и 5xx — «результат неизвестен», их повторяют с тем же ключом
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new ExternalRefused(down, res.status, detail);
    throw new ExternalUnavailable(down, detail);
  }

  async createPayment(p: CreatePayment) {
    const res = await this.call<any>(
      'POST',
      '/payments',
      {
        amount: money(p.amount),
        capture: true,
        confirmation: { type: 'redirect', return_url: p.returnUrl },
        description: cut(p.description, 128),
        metadata: p.metadata,
        receipt: receiptBody(p.receipt),
        // Аварийный режим: без transfers деньги остаются платформе, поставщикам — реестром
        ...(p.transfers.length ? { transfers: p.transfers.map(transferBody) } : {}),
      },
      p.idempotenceKey,
    );
    return { id: res.id as string, status: res.status, confirmationUrl: res.confirmation?.confirmation_url ?? null };
  }

  async getPayment(id: string): Promise<PaymentState> {
    const res = await this.call<any>('GET', `/payments/${encodeURIComponent(id)}`);
    return {
      id: res.id, status: res.status, amount: kop(res.amount.value), method: methodLabel(res.payment_method), metadata: res.metadata ?? {},
      refunded: res.refunded_amount ? kop(res.refunded_amount.value) : 0,
    };
  }

  async createRefund(r: CreateRefund): Promise<RefundState> {
    const res = await this.call<any>(
      'POST',
      '/refunds',
      {
        payment_id: r.paymentId,
        amount: money(r.amount),
        description: cut(r.description, 250),
        ...(r.sources.length ? { sources: r.sources.map(transferBody) } : {}),
        receipt: receiptBody(r.receipt),
        // По этой метке находим возврат, если ответ не дошёл, а ключ идемпотентности уже истёк
        metadata: { refundKey: r.idempotenceKey },
      },
      r.idempotenceKey,
    );
    return this.refundState(res);
  }

  async getRefund(id: string): Promise<RefundState> {
    return this.refundState(await this.call<any>('GET', `/refunds/${encodeURIComponent(id)}`));
  }

  async listRefunds(paymentId: string): Promise<ListedRefund[]> {
    const out: ListedRefund[] = [];
    let cursor: string | undefined;
    // По 100 на странице; больше десяти страниц возвратов у одного платежа не бывает
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ payment_id: paymentId, limit: '100', ...(cursor ? { cursor } : {}) });
      const res = await this.call<any>('GET', `/refunds?${q}`);
      for (const r of res.items ?? []) out.push({ ...this.refundState(r), amount: kop(r.amount.value), key: r.metadata?.refundKey ?? null, createdAt: new Date(r.created_at), accounts: (r.sources ?? []).map((x: any) => String(x.account_id)) });
      cursor = res.next_cursor;
      if (!cursor) break;
    }
    return out;
  }

  private refundState(r: any): RefundState {
    return { id: r.id, status: r.status, cancelReason: r.cancellation_details?.reason ?? null };
  }
}
