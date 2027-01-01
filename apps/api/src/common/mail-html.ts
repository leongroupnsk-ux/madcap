/**
 * Письмо с логотипом: тот же текст, что и в простой версии, — шаблоны остаются текстовыми, их правит владелец в админке.
 * Ссылкой становятся адреса нашего сайта и те, что подставили мы сами (оплата, СДЭК, Telegram — список links): в текст
 * попадают имена и сообщения людей, чужой адрес в них не должен выглядеть как часть письма.
 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Адрес без знаков препинания после него. Скобка — часть адреса, только если в нём есть и открывающая */
export const bareUrl = (url: string) => url.replace(url.includes('(') ? /[.,;:!?]+$/ : /[.,;:!?)]+$/, '');

function linked(text: string, origin: string, links: string[]): string {
  return text
    .split(/(https?:\/\/[^\s<>"«»]+)/)
    .map((part, i) => {
      if (i % 2 === 0) return esc(part);
      const url = links.includes(part) ? part : bareUrl(part);
      let to: URL;
      try {
        to = new URL(url);
      } catch {
        return esc(part); // не адрес — остаётся текстом
      }
      return to.origin === origin || links.includes(url) ? `<a href="${esc(to.href)}" style="color:#123D32">${esc(url)}</a>${esc(part.slice(url.length))}` : esc(part);
    })
    .join('');
}

export function mailHtml(text: string, { brand, site, links = [] }: { brand: string; site: string; links?: string[] }): string {
  const origin = new URL(site).origin;
  const body = text
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px">${linked(p, origin, links).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#F7F4ED">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F7F4ED"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#FFFFFF;border-radius:16px">
<tr><td style="padding:20px 16px 0"><a href="${esc(origin)}" style="font:400 22px/34px Georgia,serif;color:#123D32;text-decoration:none"><img src="${esc(origin)}/design/brand/mail.png" width="174" height="50" alt="${esc(brand)}" style="display:block;border:0"></a></td></tr>
<tr><td style="padding:20px 28px 12px;font:400 16px/24px Arial,Helvetica,sans-serif;color:#1F2D28;word-break:break-word">
${body}
</td></tr></table></td></tr></table></body></html>`;
}
