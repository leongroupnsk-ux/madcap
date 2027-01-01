import { RETURN_DAYS, returnMoneyUntil, returnUntil, shipDeadline, shipReminderAt } from '@aesculap/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalUnavailable } from '../src/common/external';
import { CDEK_CODES, CDEK_REASONS, readCdekStatus } from '../src/delivery/cdek-statuses';
import { CdekProvider } from '../src/delivery/cdek.provider';
import type { CreateDeliveryOrder } from '../src/delivery/delivery.provider';
import { courierAddress } from '../src/orders/shipping.service';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('справочник статусов СДЭК', () => {
  // Приложение 1 документации СДЭК, январь 2027: 35 кодов. Список повторён здесь, чтобы потеря любого кода уронила тест
  const EXPECTED: Record<string, string[]> = {
    null: ['ACCEPTED', 'CREATED', 'INVALID', 'REMOVED'],
    handed_over: ['RECEIVED_AT_SHIPMENT_WAREHOUSE'],
    in_transit: [
      'READY_FOR_SHIPMENT_IN_SENDER_CITY', 'RETURNED_TO_SENDER_CITY_WAREHOUSE', 'TAKEN_BY_TRANSPORTER_FROM_SENDER_CITY', 'SENT_TO_TRANSIT_CITY', 'ACCEPTED_IN_TRANSIT_CITY', 'ENTERED_TO_TRANSIT_WAREHOUSE',
      'ACCEPTED_AT_TRANSIT_WAREHOUSE', 'RETURNED_TO_TRANSIT_WAREHOUSE', 'READY_FOR_SHIPMENT_IN_TRANSIT_CITY', 'TAKEN_BY_TRANSPORTER_FROM_TRANSIT_CITY', 'SENT_TO_SENDER_CITY', 'ACCEPTED_IN_SENDER_CITY',
      'SENT_TO_RECIPIENT_CITY', 'ACCEPTED_IN_RECIPIENT_CITY', 'ENTERED_TO_RECIPIENT_CITY_WAREHOUSE', 'ACCEPTED_AT_RECIPIENT_CITY_WAREHOUSE', 'RETURNED_TO_RECIPIENT_CITY_WAREHOUSE', 'TAKEN_BY_COURIER',
      'ENTERED_TO_PICK_UP_POINT', 'IN_CUSTOMS_INTERNATIONAL', 'SHIPPED_TO_DESTINATION', 'PASSED_TO_TRANSIT_CARRIER', 'IN_CUSTOMS_LOCAL', 'CUSTOMS_COMPLETE',
    ],
    ready_for_pickup: ['ACCEPTED_AT_PICK_UP_POINT', 'POSTOMAT_POSTED'],
    delivered: ['DELIVERED', 'POSTOMAT_RECEIVED'],
    returning: ['NOT_DELIVERED', 'POSTOMAT_SEIZED'],
  };

  it('каждый код обработан, лишних и потерянных нет', () => {
    for (const [status, codes] of Object.entries(EXPECTED)) {
      for (const c of codes) expect(readCdekStatus(c), c).toEqual({ status: status === 'null' ? null : status, known: true, reason: null });
    }
    expect([...CDEK_CODES].sort()).toEqual(Object.values(EXPECTED).flat().sort());
    expect(CDEK_CODES).toHaveLength(35);
  });

  it('каждая причина невручения понятна словами; утерянное и утилизированное обратно не ждём', () => {
    const codes = [...Array.from({ length: 27 }, (_, i) => String(i + 1)), '31', '32', '33', '34'];
    expect(Object.keys(CDEK_REASONS).sort()).toEqual([...codes].sort());
    for (const c of codes) {
      expect(readCdekStatus('NOT_DELIVERED', c), c).toEqual({ status: ['26', '27'].includes(c) ? 'lost' : 'returning', known: true, reason: CDEK_REASONS[c] });
      expect(CDEK_REASONS[c]).toMatch(/[а-яё]/);
    }
    expect(readCdekStatus('NOT_DELIVERED', 99).reason).toBe('причина СДЭК № 99');
  });

  it('прежние написания ведут туда же, незнакомый код ничего не меняет', () => {
    expect(readCdekStatus('ACCEPTED_AT_WAREHOUSE_ON_DEMAND').status).toBe('ready_for_pickup');
    expect(readCdekStatus('RECEIVED_AT_SENDER_WAREHOUSE').status).toBe('handed_over');
    expect(readCdekStatus('ISSUED_FOR_DELIVERY').status).toBe('in_transit');
    for (const c of ['НОВЫЙ_КОД', 'constructor', 'toString', '']) expect(readCdekStatus(c), c).toEqual({ status: null, known: false, reason: null });
  });
});

describe('клиент СДЭК', () => {
  let cdek: CdekProvider;
  let f: ReturnType<typeof vi.spyOn<typeof globalThis, 'fetch'>>;
  const sent = (n: number) => ({ method: f.mock.calls[n]![1]!.method, url: String(f.mock.calls[n]![0]).replace(/^.*\/v2/, ''), body: JSON.parse(String(f.mock.calls[n]![1]!.body ?? 'null')) });
  beforeEach(() => {
    cdek = new CdekProvider();
    f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(200, { access_token: 't', expires_in: 3600 }));
  });
  afterEach(() => vi.restoreAllMocks());

  const parcel = { weightG: 1200, lengthCm: 30, widthCm: 25, heightCm: 10, value: 815050 };

  it('расчёт: габариты и страховка уходят в запрос, цена — с НДС и страховкой, срок — в календарных днях', async () => {
    const tariff = (tariff_code: number, total_sum: number) => ({ tariff_code, result: { delivery_sum: 300, total_sum, period_min: 2, period_max: 3, calendar_min: 2, calendar_max: 5 } });
    f.mockResolvedValueOnce(json(200, { tariff_codes: [tariff(137, 612.1), tariff(136, 441.24), tariff(483, 900)] }));
    expect(await cdek.quote(44, 270, parcel)).toEqual([
      { type: 'pvz', tariffCode: 136, price: 44200, periodMin: 2, periodMax: 5 },
      { type: 'courier', tariffCode: 137, price: 61300, periodMin: 2, periodMax: 5 },
    ]);
    expect(sent(1)).toMatchObject({
      method: 'POST',
      url: '/calculator/tariffAndService',
      body: { from_location: { code: 44 }, to_location: { code: 270 }, packages: [{ weight: 1200, length: 30, width: 25, height: 10 }], services: [{ code: 'INSURANCE', parameter: '8151' }] },
    });
  });

  it('расчёт: нет тарифа — не доставляет, ошибка вместо тарифов — не посчитали', async () => {
    f.mockResolvedValueOnce(json(200, { tariff_codes: [{ tariff_code: 136, result: { errors: [{ code: 'x' }] } }, { tariff_code: 483, result: { delivery_sum: 500, period_min: 1, period_max: 2 } }] }));
    expect(await cdek.quote(44, 270, parcel)).toEqual([{ type: 'pvz', tariffCode: 483, price: 50000, periodMin: 1, periodMax: 2 }]);
    f.mockResolvedValueOnce(json(200, { tariff_codes: [] }));
    expect(await cdek.quote(44, 1, parcel)).toEqual([]);
    f.mockResolvedValueOnce(json(200, { errors: [{ code: 'err', message: 'внутренняя ошибка' }] }));
    await expect(cdek.quote(44, 1, parcel)).rejects.toBeInstanceOf(ExternalUnavailable);
  });

  const order: CreateDeliveryOrder = {
    number: '100-1', tariffCode: 137, shipmentPoint: 'MSK65', to: { type: 'courier', cityCode: 270, ...{ address: '' } }, recipient: { name: 'Елена', phone: '+79991234567', email: 'e@example.ru' },
    seller: { name: 'ООО Мед', inn: '7707083893', phone: '+7' }, parcel, items: [{ name: 'Халат, M', sku: 'H-M', price: 407525, qty: 2, weightG: 600 }],
  };

  it('заказ до двери: подъезд, этаж и домофон — в адресе, комментарий покупателя — в комментарии', async () => {
    const door = courierAddress({ street: 'ул. Баумана, 5', flat: '12', entrance: '2', floor: '5', intercom: '45К', comment: 'Позвоните за час' });
    f.mockResolvedValueOnce(json(202, { entity: { uuid: 'u-1' } }));
    expect(await cdek.createOrder({ ...order, to: { ...order.to, address: door.address }, comment: door.comment })).toEqual({ uuid: 'u-1' });
    expect(sent(1)).toMatchObject({
      url: '/orders',
      body: {
        to_location: { code: 270, address: 'ул. Баумана, 5, кв. 12, подъезд 2, этаж 5, домофон 45К' }, comment: 'Позвоните за час', shipment_point: 'MSK65',
        seller: { inn: '7707083893', ownership_form: 137 }, packages: [{ weight: 1200, length: 30, width: 25, height: 10, items: [{ cost: 4075.25, amount: 2, weight: 600 }] }],
      },
    });
  });

  it('заказ до пункта от ИП: точка выдачи вместо адреса, форма собственности ИП', async () => {
    f.mockResolvedValueOnce(json(202, { entity: { uuid: 'u-2' } }));
    await cdek.createOrder({ ...order, tariffCode: 136, to: { type: 'pvz', cityCode: 270, pvzCode: 'NSK7' }, seller: { ...order.seller, inn: '770708389312' } });
    const { body } = sent(1);
    expect(body).toMatchObject({ delivery_point: 'NSK7', seller: { ownership_form: 63 } });
    expect(body).not.toHaveProperty('to_location');
    expect(body).not.toHaveProperty('comment');
  });

  it('длинный адрес: подъезд и домофон не обрезаются, а уходят в комментарий', () => {
    const street = 'у'.repeat(240);
    expect(courierAddress({ street, flat: '1', entrance: '2', intercom: '45', comment: 'Собака' })).toEqual({ address: `${street}, кв. 1`, comment: 'подъезд 2, домофон 45. Собака' });
    expect(courierAddress({ street: 'ул. Мира, 1' })).toEqual({ address: 'ул. Мира, 1', comment: undefined });
  });

  it('удаление: удалён, уже нет, посылка принята, СДЭК думает, СДЭК лежит', async () => {
    const answer = (state: string, code?: string) => json(200, { entity: { uuid: 'u' }, requests: [{ type: 'CREATE', state: 'SUCCESSFUL' }, { type: 'DELETE', state, ...(code ? { errors: [{ code, message: 'нельзя' }] } : {}) }] });
    f.mockResolvedValueOnce(json(202, {})).mockResolvedValueOnce(answer('SUCCESSFUL'));
    expect(await cdek.deleteOrder('u')).toBe('removed');
    expect(sent(1)).toMatchObject({ method: 'DELETE', url: '/orders/u' });

    f.mockResolvedValueOnce(json(400, { requests: [{ state: 'INVALID', errors: [{ code: 'v2_entity_not_found', message: 'Entity is not found' }] }] }));
    expect(await cdek.deleteOrder('u')).toBe('removed');
    f.mockResolvedValueOnce(json(202, {})).mockResolvedValueOnce(answer('INVALID', 'error_validate_order_delete_by_status'));
    expect(await cdek.deleteOrder('u')).toBe('taken');
    f.mockResolvedValueOnce(json(202, {})).mockImplementation(async () => answer('ACCEPTED'));
    expect(await cdek.deleteOrder('u')).toBe('pending');
    f.mockReset().mockResolvedValueOnce(json(503, {}));
    await expect(cdek.deleteOrder('u')).rejects.toBeInstanceOf(ExternalUnavailable);
  }, 15_000);

  it('правка: получатель целиком и новый адрес, пустой комментарий тоже уходит; итог — по своему запросу', async () => {
    const answer = (state: string, more: { id?: string; code?: string; point?: string } = {}) =>
      json(200, { entity: { uuid: 'u', delivery_point: more.point }, requests: [{ request_uuid: 'old', type: 'UPDATE', state: 'SUCCESSFUL' }, { request_uuid: more.id ?? 'r', type: 'UPDATE', state, ...(more.code ? { errors: [{ code: more.code, message: 'нельзя' }] } : {}) }] });
    const accepted = () => json(202, { entity: { uuid: 'u' }, requests: [{ request_uuid: 'r', type: 'UPDATE', state: 'ACCEPTED' }] });
    const door = { to: { type: 'courier' as const, cityCode: 270, address: 'ул. Мира, 1' }, recipient: order.recipient };
    const pvz = { to: { type: 'pvz' as const, cityCode: 270, pvzCode: 'NSK7' }, recipient: order.recipient };

    // Первый ответ — ещё без нашего запроса: прежняя удачная правка за неё не сойдёт
    f.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(answer('SUCCESSFUL', { id: 'чужой' })).mockResolvedValueOnce(answer('SUCCESSFUL'));
    expect(await cdek.updateOrder('u', door)).toEqual({ state: 'updated' });
    expect(f).toHaveBeenCalledTimes(4);
    expect(sent(1)).toEqual({ method: 'PATCH', url: '/orders', body: { uuid: 'u', type: 1, to_location: { code: 270, address: 'ул. Мира, 1' }, comment: '', recipient: { name: 'Елена', email: 'e@example.ru', phones: [{ number: '+79991234567' }] } } });

    f.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(answer('SUCCESSFUL', { point: 'NSK7' }));
    expect(await cdek.updateOrder('u', pvz)).toEqual({ state: 'updated' });
    expect(sent(4).body).toEqual({ uuid: 'u', type: 1, delivery_point: 'NSK7', recipient: expect.any(Object) });
    f.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(answer('SUCCESSFUL', { point: 'NSK9' }));
    expect(await cdek.updateOrder('u', pvz)).toEqual({ state: 'moved', point: 'NSK9' });

    f.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(answer('INVALID', { code: 'v2_invalid_format' }));
    expect(await cdek.updateOrder('u', pvz)).toEqual({ state: 'invalid', reason: 'нельзя' });
    f.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(answer('INVALID', { code: 'v2_update_forbidden' }));
    expect(await cdek.updateOrder('u', pvz)).toEqual({ state: 'taken' });
    f.mockResolvedValueOnce(accepted()).mockImplementation(async () => answer('ACCEPTED'));
    expect(await cdek.updateOrder('u', pvz)).toEqual({ state: 'pending' });
  }, 20_000);

  it('правка, отказ сразу: посылка принята, прошлая правка не закончена, заказа нет, неверные данные; СДЭК лежит', async () => {
    const d = { to: { type: 'pvz' as const, cityCode: 270, pvzCode: 'NSK7' }, recipient: order.recipient };
    for (const [code, expected] of [
      ['v2_update_forbidden', { state: 'taken' }],
      ['v2_similar_request_still_processed', { state: 'pending' }],
      ['v2_entity_not_found', { state: 'gone' }],
      ['v2_field_is_empty', { state: 'invalid', reason: 'phone is empty' }],
    ] as const) {
      f.mockResolvedValueOnce(json(400, { errors: [{ code, message: 'phone is empty' }] }));
      expect(await cdek.updateOrder('u', d), code).toEqual(expected);
    }
    f.mockResolvedValueOnce(json(503, {}));
    await expect(cdek.updateOrder('u', d)).rejects.toBeInstanceOf(ExternalUnavailable);
  });

  it('состояние заказа: отозванный статус не считается, причина, срок хранения и обратный заказ прочитаны', async () => {
    const st = (code: string, date_time: string, more: object = {}) => ({ code, name: code, date_time, ...more });
    f.mockResolvedValueOnce(json(200, {
      entity: { cdek_number: '77', keep_free_until: '2027-02-10T00:00:00+0000', statuses: [st('NOT_DELIVERED', '2027-02-03T10:00:00+0000', { reason_code: '11' }), st('DELIVERED', '2027-02-04T10:00:00+0000', { deleted: true }), st('RECEIVED_AT_SHIPMENT_WAREHOUSE', '2027-02-01T10:00:00+0000')] },
      related_entities: [{ type: 'waybill', uuid: 'w' }, { type: 'return_order', uuid: 'r-1' }],
    }));
    expect(await cdek.getOrder('u')).toMatchObject({
      trackNo: '77', statusCode: 'NOT_DELIVERED', status: 'returning', unknown: false, reason: 'получатель отказался без объяснения', partial: false,
      acceptedAt: new Date('2027-02-01T10:00:00Z'), keepUntil: new Date('2027-02-10T00:00:00Z'), returnUuid: 'r-1',
    });
    f.mockResolvedValueOnce(json(200, { entity: { statuses: [st('DELIVERED', '2027-02-04T10:00:00+0000', { reason_code: '20' })] } }));
    expect(await cdek.getOrder('u')).toMatchObject({ status: 'delivered', partial: true });
    f.mockResolvedValueOnce(json(200, { entity: { statuses: [st('НОВЫЙ', '2027-02-04T10:00:00+0000')] } }));
    expect(await cdek.getOrder('u')).toMatchObject({ statusCode: 'НОВЫЙ', status: null, unknown: true });
    f.mockResolvedValueOnce(json(404, { requests: [{ errors: [{ code: 'v2_entity_not_found', message: 'нет' }] }] }));
    expect(await cdek.getOrder('u')).toMatchObject({ statusCode: 'REMOVED', status: null });
  });
});

describe('сроки отгрузки и возврата', () => {
  const iso = (d: Date) => d.toISOString();

  it('отгрузка: последний день — целиком по Москве, напоминание — в 9 утра', () => {
    const by = shipDeadline('2027-02-01T09:00:00Z', 2);
    expect(iso(by)).toBe('2027-02-03T20:59:59.000Z');
    expect(iso(shipReminderAt(by))).toBe('2027-02-03T05:59:59.000Z');
    // 23:30 по Москве 1 февраля — ещё 1 февраля, 00:30 — уже 2-е
    expect(iso(shipDeadline('2027-02-01T20:30:00Z', 1))).toBe('2027-02-02T20:59:59.000Z');
    expect(iso(shipDeadline('2027-02-01T21:30:00Z', 1))).toBe('2027-02-03T20:59:59.000Z');
    expect(iso(shipDeadline('2027-02-01T09:00:00Z', 0))).toBe('2027-02-01T20:59:59.000Z');
  });

  it('возврат: 7 дней после дня вручения, выходной и праздник сдвигают срок вперёд, брак — два года', () => {
    expect(RETURN_DAYS).toBe(7);
    // Вручено в четверг 4 февраля → четверг 11-го
    expect(iso(returnUntil('2027-02-04T08:00:00Z', 'fit'))).toBe('2027-02-11T20:59:59.000Z');
    // Вручено в субботу 6-го → суббота 13-го → понедельник 15-го
    expect(iso(returnUntil('2027-02-06T08:00:00Z', 'fit'))).toBe('2027-02-15T20:59:59.000Z');
    // Последний день — суббота 20 февраля; 22-е перенесено, 23-е праздник → среда 24-го
    expect(iso(returnUntil('2027-02-13T08:00:00Z', 'fit'))).toBe('2027-02-24T20:59:59.000Z');
    // 25 декабря + 7 = 1 января → первый рабочий день после каникул
    expect(iso(returnUntil('2027-12-25T08:00:00Z', 'fit'))).toBe('2028-01-10T20:59:59.000Z');
    // Два календарных года, а не 730 дней: между ними 29 февраля 2028-го
    expect(iso(returnUntil('2027-02-04T08:00:00Z', 'defect'))).toBe('2029-02-05T20:59:59.000Z');
    expect(iso(returnUntil('2027-03-05T08:00:00Z', 'wrong'))).toBe('2029-03-05T20:59:59.000Z');
  });

  it('деньги — не позже десятого дня со дня заявки, на выходные срок не сдвигается', () => {
    expect(iso(returnMoneyUntil('2027-02-03T22:00:00Z'))).toBe('2027-02-14T20:59:59.000Z');
  });
});
