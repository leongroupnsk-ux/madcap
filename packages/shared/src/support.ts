// Контакты поддержки. Без zod: ссылку на поддержку рисует Alert, а он есть на каждой странице (docs/PERF.md).

export type SupportContacts = { email: string | null; phone: string | null; hours: string | null };
type Source = { [K in keyof SupportContacts]?: string | null };

/** Каждое поле — из первого источника, где оно заполнено. Ни почты, ни телефона — контактов нет: null */
export function supportContacts(...sources: Source[]): SupportContacts | null {
  const first = (k: keyof SupportContacts) => sources.map((s) => s[k]?.trim()).find(Boolean) ?? null;
  const c = { email: first('email'), phone: first('phone'), hours: first('hours') };
  return c.email || c.phone ? c : null;
}

/** Контакты из окружения сервера. Своего адреса у поддержки нет — письма читает оператор площадки */
export const supportEnv = (env: Record<string, string | undefined>) => ({
  email: env.SUPPORT_EMAIL?.trim() || env.OPERATOR_EMAIL?.trim() || '',
  phone: env.SUPPORT_PHONE?.trim() ?? '',
  hours: env.SUPPORT_HOURS?.trim() ?? '',
});

/** «8 (999) 123-45-67» и «+7 999 123 45 67» → «+79991234567» */
export const supportPhone = (v: string) => v.replace(/[^\d+]/g, '').replace(/^(?:8|7)(?=\d{10}$)/, '+7');
/** Телефон для глаз. Бесплатный номер привычнее с восьмёрки; чужой формат — как ввели */
export const supportPhoneText = (v: string) => {
  const m = /^\+7(\d{3})(\d{3})(\d{2})(\d{2})$/.exec(supportPhone(v));
  return m ? `${m[1] === '800' ? '8' : '+7'} ${m[1]} ${m[2]}-${m[3]}-${m[4]}` : v;
};

export const supportTel = (phone: string) => `tel:${supportPhone(phone)}`;
/** Тема — чтобы поддержка сразу видела, о каком заказе письмо */
export const supportMailto = (email: string, subject?: string) => `mailto:${email}${subject ? `?subject=${encodeURIComponent(subject)}` : ''}`;

/** Строка для писем и Telegram */
export const supportLine = (c: SupportContacts) => `Поддержка: ${[c.email, c.phone && supportPhoneText(c.phone), c.hours].filter(Boolean).join(' · ')}`;

/**
 * Просьба обратиться в поддержку: «напишите в поддержку», «свяжитесь с поддержкой», «через поддержку». Рядом с ней нужен
 * адрес. «Поддержка уже знает» и «отменено поддержкой» — не просьба. Новые тексты с этим образцом сверяет тест.
 */
export const SUPPORT_PHRASE = /(?:^|[^а-яё])(?:(?:в|через|или)\s+поддержку|с\s+поддержкой)(?![а-яё])/i;

/** Текст по кускам; link — слово, которое станет ссылкой: «поддержку», «поддержкой» */
export function splitSupportText(text: string): { text: string; link: boolean }[] {
  const parts: { text: string; link: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(new RegExp(SUPPORT_PHRASE.source, 'gi'))) {
    const end = m.index + m[0].length;
    const start = end - /\S+$/.exec(m[0])![0].length;
    parts.push({ text: text.slice(at, start), link: false }, { text: text.slice(start, end), link: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), link: false });
  return parts;
}
