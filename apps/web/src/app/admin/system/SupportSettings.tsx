'use client';

import { supportPhoneText, supportSettingsSchema, type SupportSettings as Values } from '@aesculap/shared';
import { useEffect, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Field } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';

type Data = { value: Values; defaults: Values };

/** Контакты поддержки: сайт, письма, экраны ошибок. Пустое поле — значение из настроек сервера */
export function SupportSettings() {
  const [data, setData] = useState<Data | null>(null);
  const [form, setForm] = useState<Values>({ email: '', phone: '', hours: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = (d: Data) => {
    setData(d);
    setForm({ ...d.value, phone: supportPhoneText(d.value.phone) });
  };
  const load = () => api<Data>('/admin/system/settings/support').then((d) => (apply(d), setMsg(null))).catch((e) => setMsg({ tone: 'error', text: errorText(e) }));
  useEffect(() => void load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setMsg(null);
    const parsed = supportSettingsSchema.safeParse(form);
    if (!parsed.success) return setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
    setErrors({});
    setBusy(true);
    try {
      apply(await api<Data>('/admin/system/settings/support', parsed.data, 'PUT'));
      setMsg({ tone: 'success', text: 'Контакты сохранены. В письмах они уже новые, на сайте обновятся в течение 5 минут.' });
    } catch (e) {
      if (isApiError(e)) setErrors(e.errors ?? {});
      setMsg({ tone: 'error', text: isApiError(e) ? e.message : 'Нет связи с сервером' });
    } finally {
      setBusy(false);
    }
  };

  const field = (k: keyof Values, label: string, hint?: string) => ({
    label,
    value: form[k],
    error: errors[k],
    hint: data?.defaults[k] ? `Пустое поле — из настроек сервера: ${data.defaults[k]}` : hint,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value }),
  });
  return (
    <section className={s.panel} style={{ marginTop: 16, maxWidth: 560 }}>
      <h2>Контакты поддержки</h2>
      <p className={s.muted}>Показываются в подвале сайта, в заказе, в кабинете поставщика, в письмах и на экранах ошибок. На этот email приходят ответы на письма сайта, поэтому ящик должен кто-то читать.</p>
      {data && !data.value.email && !data.defaults.email && <Alert tone="error">Email поддержки не задан: писать покупателям и поставщикам некуда, а ответы на письма сайта уходят на адрес отправителя.</Alert>}
      {data && (
        <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
          <Field type="email" autoComplete="off" {...field('email', 'Email')} />
          <Field type="tel" autoComplete="off" placeholder="+7 999 123-45-67" {...field('phone', 'Телефон', 'Необязательно')} />
          <Field autoComplete="off" maxLength={80} placeholder="по будням с 10 до 19 мск" {...field('hours', 'Часы работы', 'Необязательно')} />
          <Button disabled={busy} onClick={() => void save()}>
            {busy ? 'Сохраняем…' : 'Сохранить контакты'}
          </Button>
        </div>
      )}
      {msg && (
        <div style={{ marginTop: 12 }}>
          <Alert tone={msg.tone} onRetry={data ? undefined : load}>{msg.text}</Alert>
        </div>
      )}
    </section>
  );
}
