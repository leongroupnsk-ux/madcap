import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { expect } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { ORIGIN, agent, mails, makeSupplier, makeUser, resetDb } from './helpers';

export const KAZAN = 424;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** Магазин для тестов заказа: два поставщика с товаром, покупатель и поддержка */
export async function makeShop(app: INestApplication) {
  await resetDb(app);
  const prisma = app.get(PrismaService);
  const admin = await makeUser(app, 'admin@example.ru', 'admin');
  const buyer = await makeUser(app, 'buyer@example.ru');
  const supA = await makeSupplier(app, admin, 'a@sup.ru', '7707083893');
  const supB = await makeSupplier(app, admin, 'b@sup.ru', '7736050003');
  await prisma.supplier.updateMany({ data: { payoutStatus: 'active', commissionBp: 1000, shipDays: 2 } });
  for (const [i, s] of [supA, supB].entries()) await prisma.supplier.update({ where: { id: s.supplierId }, data: { yookassaAccountId: `acc-${i}` } });
  const brand = await prisma.brand.create({ data: { name: 'МедТекс', slug: 'medteks' } });
  const cat = await prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } });
  const color = await prisma.color.findFirstOrThrow();
  const product = async (supplierId: string, title: string, price: number) => {
    const p = await prisma.product.create({
      data: {
        supplierId, brandId: brand.id, categoryId: cat.id, title, slug: `p-${randomUUID()}`, gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(),
        variants: { create: [{ sku: `${title}-M`, size: 'M', colorId: color.id, price: price * 100, stock: 9, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 40 }] },
      },
      include: { variants: true },
    });
    return p.variants[0]!.id;
  };
  const va = await product(supA.supplierId, 'Костюм', 4000);
  const vb = await product(supB.supplierId, 'Халат', 3000);

  const courier = { type: 'courier', cityCode: KAZAN, city: 'Казань', street: 'ул. Баумана, 5', flat: '12', entrance: '2', floor: '5', intercom: '45К', comment: 'Позвоните за час' };
  const pvz = { type: 'pvz', cityCode: KAZAN, city: 'Казань', pvzCode: '424-PVZ1', pvzAddress: 'ул. Ленина, 12' };
  /** Оплаченный заказ: костюм ×2 в пункт выдачи и, если нужно, халат от второго поставщика курьером */
  const paid = async (opts: { both?: boolean; delivery?: object } = {}) => {
    const res = await buyer.post('/api/orders').set('Origin', ORIGIN).send({
      lines: [{ variantId: va, qty: 2 }, ...(opts.both ? [{ variantId: vb, qty: 1 }] : [])],
      recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' },
      delivery: { [supA.supplierId]: opts.delivery ?? pvz, ...(opts.both ? { [supB.supplierId]: courier } : {}) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await agent(app).post(`/api/payments/test/${res.body.confirmationUrl.split('/pay/test/')[1]}`).set('Origin', ORIGIN).send({ result: 'card' }).expect(200);
    const number = res.body.number as string;
    const s = await prisma.shipment.findFirstOrThrow({ where: { no: 1, order: { number } }, include: { items: true } });
    return { number, id: s.id, orderId: s.orderId, item: s.items[0]!, deliveryPrice: s.deliveryPrice };
  };
  const step = async (id: string, ...names: string[]) => {
    for (const n of names) await supA.agent.post(`/api/supplier/orders/${id}/${n}`).set('Origin', ORIGIN).send({}).expect(200);
  };
  const load = (id: string) => prisma.shipment.findUniqueOrThrow({ where: { id }, include: { items: true, events: { orderBy: { at: 'asc' } } } });
  /** Темы писем адресату после отметки from */
  const mailsTo = (to: string, from = 0) => mails(app).slice(from).filter((m) => m.to === to);
  const notices = async (supplierId = supA.supplierId) => (await prisma.notification.findMany({ where: { supplierId }, orderBy: { createdAt: 'asc' } })).map((n) => n.title);
  return { prisma, admin, buyer, supA, supB, va, vb, courier, pvz, paid, step, load, mailsTo, notices };
}
export type Shop = Awaited<ReturnType<typeof makeShop>>;
