'use client';

import { splitSupportText, supportMailto, supportPhoneText, supportTel, type SupportContacts as Contacts } from '@aesculap/shared/support';
import { createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { api } from '@/lib/api';
import s from './support.module.css';

const Ctx = createContext<Contacts | null>(null);

/**
 * Контакты поддержки для всего сайта. Страница, собранная заранее без API, приходит без них — тогда один раз спрашиваем
 * из браузера. Нигде не заданы — тексты остаются текстами, а подсказки и строка в подвале не показываются.
 */
export function SupportProvider({ initial, children }: { initial: Contacts | null; children: ReactNode }) {
  const [asked, setAsked] = useState<Contacts | null>(null);
  useEffect(() => {
    if (initial) return;
    api<{ support?: Contacts | null }>('/public-config')
      .then((r) => setAsked(r.support ?? null))
      .catch(() => undefined);
  }, [initial]);
  return <Ctx.Provider value={initial ?? asked}>{children}</Ctx.Provider>;
}

/**
 * «поддержку (адрес)» — письмо, а без почты звонок. Адрес на виду: там, где нет почтовой программы, ссылка не сработает,
 * но адрес можно скопировать.
 */
export function SupportLink({ children = 'поддержку', subject }: { children?: string; subject?: string }) {
  const c = useContext(Ctx);
  if (!c) return <>{children}</>;
  return (
    <a href={c.email ? supportMailto(c.email, subject) : supportTel(c.phone!)} className={s.link}>
      {children} ({c.email ?? supportPhoneText(c.phone!)})
    </a>
  );
}

/** Текст, в котором «напишите в поддержку», «через поддержку» и тому подобное становится ссылкой */
export function SupportText({ children, subject }: { children: string; subject?: string }) {
  return (
    <>
      {splitSupportText(children).map((p, i) =>
        p.link ? (
          <SupportLink key={i} subject={subject}>
            {p.text}
          </SupportLink>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

/** Подсказка «…напишите в поддержку» отдельной строкой. Контактов нет — нет и подсказки: звать некуда */
export function SupportHint({ children, subject, className = s.hint, style }: { children: string; subject?: string; className?: string; style?: CSSProperties }) {
  if (!useContext(Ctx)) return null;
  return (
    <p className={className} style={style}>
      <SupportText subject={subject}>{children}</SupportText>
    </p>
  );
}

/** Все контакты сразу: подвал сайта, меню кабинета */
export function SupportContacts({ className }: { className?: string }) {
  const c = useContext(Ctx);
  if (!c) return null;
  const phone = c.phone && supportPhoneText(c.phone);
  return (
    <div className={className}>
      <span>Поддержка:</span>
      {c.email && <a href={supportMailto(c.email)}>{c.email}</a>}
      {phone && (
        <a href={supportTel(phone)} aria-label={`Позвонить в поддержку: ${phone}`}>
          {phone}
        </a>
      )}
      {c.hours && <span>{c.hours}</span>}
    </div>
  );
}
