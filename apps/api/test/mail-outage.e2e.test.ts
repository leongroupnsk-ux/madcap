import type { INestApplication } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ExternalUnavailable } from '../src/common/external';
import { JobsService } from '../src/common/jobs.service';
import { MailService, type Mail } from '../src/common/mail.service';
import { OrdersService } from '../src/orders/orders.service';
import { ShipmentNewsService } from '../src/orders/shipment-news.service';
import { ORIGIN, bootApp } from './helpers';
import { makeShop, type Shop } from './shop';

/** Настоящая очередь, а не мгновенное выполнение: письма переживают сбой почты */
describe('почта не работает 10 минут', () => {
  let app: INestApplication;
  let shop: Shop;
  let queue: Queue;
  const arrived: Mail[] = [];
  let down = false;

  beforeAll(async () => {
    process.env.JOBS_INLINE = '0';
    app = await bootApp().finally(() => (process.env.JOBS_INLINE = '1'));
    queue = (app.get(JobsService) as unknown as { queues: Map<string, Queue> }).queues.get('mail')!;
    const mail = app.get(MailService);
    vi.spyOn(mail, 'send').mockImplementation(async (m) => {
      if (down) throw new ExternalUnavailable('Почта не отвечает', 'connect ETIMEDOUT');
      arrived.push(m);
      mail.sent.push(m);
    });
    // Поставщиков заводят письмом-приглашением: пока магазин готовится, письма доставляем сразу
    const jobs = app.get(JobsService);
    const direct = vi.spyOn(jobs, 'enqueue').mockImplementation(async (name, data) => {
      if (name === 'mail.send') await mail.send(data as Mail);
    });
    shop = await makeShop(app);
    direct.mockRestore();
    arrived.length = 0;
  });
  afterAll(async () => {
    await queue.obliterate({ force: true });
    await app.close();
  });

  const waiting = () => queue.getJobs(['delayed', 'waiting', 'active', 'prioritized']) as Promise<Job<Mail>[]>;
  /** Все письма получили отказ и ждут следующей попытки */
  const refused = (n: number, attempts: number) =>
    vi.waitFor(async () => {
      const jobs = await queue.getJobs(['delayed']);
      expect(jobs.map((j) => j.attemptsMade)).toEqual(Array(n).fill(attempts));
      return jobs as Job<Mail>[];
    }, { timeout: 10_000 });

  it('оплата принята, поставщик уведомлён, письма дошли по одному разу', async () => {
    down = true;
    const o = await shop.paid();
    expect((await shop.load(o.id)).status).toBe('new');
    expect(await shop.notices()).toEqual([`Новый заказ № ${o.number}-1`]);
    // Поставщик работает с заказом, пока почта лежит, покупатель тут же передумал
    await shop.step(o.id, 'confirm');
    await shop.buyer.post(`/api/orders/${o.number}/cancel`).set('Origin', ORIGIN).expect(200);
    expect(await shop.prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'succeeded' });
    // Покупателю: оплачен, отменён; поставщику: новый заказ, отмена
    const n = 4;
    let jobs = await refused(n, 1);

    // Время до каждой следующей попытки складываем: до пятой пройдёт больше 10 минут, а попытки ещё останутся
    let minutes = 0;
    for (let attempt = 1; minutes < 10; attempt++) {
      minutes += jobs[0]!.delay / 60_000;
      expect(attempt).toBeLessThan(jobs[0]!.opts.attempts!);
      if (minutes >= 10) down = false;
      await Promise.all(jobs.map((j) => j.promote()));
      if (down) jobs = await refused(n, attempt + 1);
    }
    await vi.waitFor(async () => expect(await waiting()).toEqual([]), { timeout: 10_000 });
    const subjects = arrived.map((m) => `${m.to}: ${m.subject}`).sort();
    expect(subjects).toEqual([
      expect.stringMatching(/^a@sup\.ru: .*Заказ № \d+-1 отменён/),
      expect.stringMatching(/^a@sup\.ru: .*Новый заказ/),
      expect.stringMatching(/^buyer@example\.ru: .*№ \d+ оплачен/),
      expect.stringMatching(/^buyer@example\.ru: .*отменено/),
    ]);

    // Повторные проверки ничего не досылают
    const later = new Date(Date.now() + 10 * 60_000);
    await app.get(OrdersService).sweep(later);
    await app.get(ShipmentNewsService).sweep(later);
    expect(await waiting()).toEqual([]);
    expect(arrived).toHaveLength(n);
  }, 60_000);
});
