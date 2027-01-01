import { describe, expect, it } from 'vitest';
import { mailHtml } from '../src/common/mail-html';

const html = (text: string) => mailHtml(text, { brand: 'МедКапсула', site: 'https://shop.example' });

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
  it('разметка из чужого текста остаётся текстом', () => {
    const h = html('<img src=x onerror=alert(1)> "кавычки" & https://shop.example/"onclick=1');
    expect(h).not.toContain('<img src=x');
    expect(h).toContain('&lt;img src=x onerror=alert(1)&gt; &quot;кавычки&quot; &amp;');
    expect(h).not.toMatch(/href="[^"]*"onclick/);
  });
});
