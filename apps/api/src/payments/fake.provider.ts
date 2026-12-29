import { NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ExternalRefused } from '../common/external';
import type { RedisService } from '../common/redis.service';
import { config } from '../config';
import type { CreatePayment, CreateRefund, ListedRefund, PaymentState, PaymentsProvider, RefundState } from './payments.provider';

type StoredRefund = CreateRefund & { id: string; createdAt: string };
type Stored = Omit<PaymentState, 'refunded'> & { description: string; request: CreatePayment; refunds: StoredRefund[] };

const refundId = (key: string) => `test-refund-${key}`;

/**
 * Тестовая платёжка без ЮKassa: платёж хранится в Redis, «оплата» — на нашей странице /pay/test/:id.
 * Повтор с тем же ключом идемпотентности возвращает тот же платёж или возврат, как у ЮKassa.
 */
export class FakePaymentsProvider implements PaymentsProvider {
  readonly name = 'fake' as const;
  constructor(private readonly redis: RedisService) {}

  private key = (id: string) => `fakepay:${id}`;

  private async find(id: string): Promise<Stored | null> {
    const raw = await this.redis.client.get(this.key(id));
    return raw ? (JSON.parse(raw) as Stored) : null;
  }

  async load(id: string): Promise<Stored> {
    const p = await this.find(id);
    if (!p) throw new NotFoundException({ message: 'Платёж не найден' });
    return p;
  }

  private save(p: Stored) {
    return this.redis.client.set(this.key(p.id), JSON.stringify(p), 'EX', 7 * 86400);
  }

  async createPayment(input: CreatePayment) {
    const existing = await this.redis.client.get(`fakepay:idem:${input.idempotenceKey}`);
    const id = existing ?? `test-${randomUUID()}`;
    if (!existing) {
      await this.save({ id, status: 'pending', amount: input.amount, method: null, metadata: input.metadata, description: input.description, request: input, refunds: [] });
      await this.redis.client.set(`fakepay:idem:${input.idempotenceKey}`, id, 'EX', 86400);
    }
    return { id, status: 'pending' as const, confirmationUrl: `${config.webOrigin}/pay/test/${id}` };
  }

  async getPayment(id: string): Promise<PaymentState> {
    const { status, amount, method, metadata, refunds } = await this.load(id);
    return { id, status, amount, method, metadata, refunded: refunds.reduce((s, r) => s + r.amount, 0) };
  }

  /** Действие на тестовой странице оплаты */
  async settle(id: string, result: 'card' | 'sbp' | 'fail') {
    const p = await this.load(id);
    if (p.status !== 'pending') return p;
    p.status = result === 'fail' ? 'canceled' : 'succeeded';
    p.method = result === 'card' ? 'Карта •••• 4242' : result === 'sbp' ? 'СБП' : null;
    await this.save(p);
    return p;
  }

  async createRefund(input: CreateRefund): Promise<RefundState> {
    const p = await this.find(input.paymentId);
    // Тестовые платежи живут 7 дней. Возврат по стёртому считаем прошедшим: денег за ним нет, а заказ должен закрыться
    if (!p) return { id: refundId(input.idempotenceKey), status: 'succeeded' };
    if (!p.refunds.some((r) => r.idempotenceKey === input.idempotenceKey)) {
      const refunded = p.refunds.reduce((s, r) => s + r.amount, 0);
      if (p.status !== 'succeeded' || refunded + input.amount > p.amount) throw new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Возврат больше суммы платежа');
      p.refunds.push({ ...input, id: refundId(input.idempotenceKey), createdAt: new Date().toISOString() });
      await this.save(p);
    }
    return { id: refundId(input.idempotenceKey), status: 'succeeded' };
  }

  async getRefund(id: string): Promise<RefundState> {
    return { id, status: 'succeeded' };
  }

  async listRefunds(paymentId: string): Promise<ListedRefund[]> {
    return ((await this.find(paymentId))?.refunds ?? []).map((r) => ({ id: r.id, status: 'succeeded', amount: r.amount, key: r.idempotenceKey, createdAt: new Date(r.createdAt), accounts: r.sources.map((x) => x.accountId) }));
  }
}
