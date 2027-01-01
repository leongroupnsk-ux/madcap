import { describe, expect, it } from 'vitest';
import { mailHtml } from '../src/common/mail-html';
import { MailTemplatesService } from '../src/common/mail-templates.service';
import { config, mailAddress } from '../src/config';

const html = (text: string, links?: string[]) => mailHtml(text, { brand: 'МедКапсула', site: 'https://shop.example', links });

describe('письмо с логотипом', () => {
  it('знак и название — со своего сайта, абзацы и строки сохранены', () => {
    const h = html('Здравствуйте!\n\nЗаказ № 1\nоплачен.');
    expect(h).toContain('src="https://shop.example/design/brand/mail.png"');
    expect(h).toContain('alt="МедКапсула"');
    expect(h).toContain('<p style="margin:0 0 16px">Заказ № 1<br>оплачен.</p>');
  });
  it('ссылкой становится только адрес своего сайта, знаки препинания в неё не входят', () => {
    const h = html('Войдите: https://shop.example/login?next=/a&b=1. Имя: https://evil.example/x и https://shop.example.evil.ru/y');
    expect(h).toContain('<a href="https://shop.example/login?next=/a&amp;b=1" style="color:#123D32">https://shop.example/login?next=/a&amp;b=1</a>.');
    expect(h).not.toContain('href="https://evil.example');
    expect(h).not.toContain('href="https://shop.example.evil.ru');
  });
  it('адрес другого сайта — ссылка, только если его подставили мы', () => {
    const pay = 'https://pay.example/contract?orderId=1&x=2';
    const h = html(`Оплатить: ${pay}\nhttps://pay.example/other`, [pay]);
    expect(h).toContain('<a href="https://pay.example/contract?orderId=1&amp;x=2"');
    expect(h).not.toContain('href="https://pay.example/other');
  });
  it('оплата, СДЭК и адреса из текста шаблона — ссылки, адрес в имени покупателя — нет', async () => {
    const own = 'Клуб: https://club.example/join';
    const service = new MailTemplatesService({ mailTemplate: { findMany: async () => [{ key: 'order.handed_over', subject: 'В пути', text: `{{address}} {{trackUrl}} {{orderUrl}}\n${own}`, updatedAt: new Date() }] } } as never, {} as never, {} as never, {} as never, {} as never);
    const pay = await service.render('order.payment_link', { name: 'Анна https://evil.example/a', 'order.number': '1', 'order.total': '1 ₽', paymentUrl: 'https://pay.example/1', orderUrl: `${config.webOrigin}/account/orders/1` } as never);
    expect(pay.links).toContain('https://pay.example/1');
    expect(pay.links!.join()).not.toContain('evil.example');
    const track = await service.render('order.handed_over', { address: 'https://evil.example/b', trackUrl: 'https://track.example/?n=1', orderUrl: '' } as never);
    const h = mailHtml(track.text, { brand: 'МедКапсула', site: config.webOrigin, links: track.links });
    expect(h).toContain('href="https://track.example/?n=1"');
    expect(h).toContain('href="https://club.example/join"');
    expect(h).not.toContain('href="https://evil.example');
  });
  it('знак препинания после адреса в тексте шаблона в ссылку не входит, в адресе из переменной остаётся', async () => {
    const text = `Каталог: ${config.webOrigin}/catalog, канал https://t.me/medk. Группа (https://vk.com/medk). Статья: https://wiki.example/X_(Y), {{trackUrl}}`;
    const service = new MailTemplatesService({ mailTemplate: { findMany: async () => [{ key: 'order.handed_over', subject: 'В пути', text, updatedAt: new Date() }] } } as never, {} as never, {} as never, {} as never, {} as never);
    const letter = await service.render('order.handed_over', { trackUrl: 'https://track.example/a.' } as never);
    const h = mailHtml(letter.text, { brand: 'МедКапсула', site: config.webOrigin, links: letter.links });
    expect([...h.matchAll(/<p.*?<\/p>/gs)].flatMap(([p]) => [...p.matchAll(/href="([^"]+)"/g)].map((m) => m[1]))).toEqual([
      `${config.webOrigin}/catalog`, 'https://t.me/medk', 'https://vk.com/medk', 'https://wiki.example/X_(Y)', 'https://track.example/a.',
    ]);
  });
  it('из MAIL_FROM берётся только адрес', () => {
    expect(mailAddress('Старое имя <noreply@shop.test>')).toBe('noreply@shop.test');
    expect(mailAddress(' noreply@shop.test ')).toBe('noreply@shop.test');
  });
  it('разметка из чужого текста остаётся текстом', () => {
    const h = html('<img src=x onerror=alert(1)> "кавычки" & https://shop.example/"onclick=1');
    expect(h).not.toContain('<img src=x');
    expect(h).toContain('&lt;img src=x onerror=alert(1)&gt; &quot;кавычки&quot; &amp;');
    expect(h).not.toMatch(/href="[^"]*"onclick/);
  });
});
