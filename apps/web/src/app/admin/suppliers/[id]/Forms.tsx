'use client';

import { VAT_CODES, VAT_LABEL, supplierRequisitesSchema, supplierTermsSchema, vatLabel } from '@aesculap/shared';
import { useId, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { useForm } from '@/components/auth/useForm';
import { Alert, Button, Checkbox, Field, Modal } from '@/components/ui';
import { api } from '@/lib/api';
import type { Card } from '../types';
import c from './suppliers.module.css';

type Props = { card: Card; onClose: () => void; onDone: (c: Card) => void };

export function TermsModal({ card, onClose, onDone }: Props) {
  const was = card.terms;
  const [pct, setPct] = useState(String(was.commissionBp / 100));
  const [free, setFree] = useState(false);
  const vatId = useId();
  const current = VAT_CODES.includes(was.vatCode);
  const [vat, setVat] = useState(current ? String(was.vatCode) : '');
  const { errors, formError, pending, submit } = useForm(supplierTermsSchema, async (data) => onDone(await api<Card>(`/admin/suppliers/${card.id}/terms`, data, 'PUT')));
  const zero = pct.trim() !== '' && Number(pct.replace(',', '.')) === 0;
  return (
    <Modal eyebrow={card.legalName} title="Комиссия и НДС" onClose={onClose}>
      <form
        noValidate
        className={c.form}
        onSubmit={(e) => {
          e.preventDefault();
          // Пустое поле — не ноль: «0» пишут явно
          void submit({ commissionPct: pct.trim() === '' ? undefined : pct.trim().replace(',', '.'), vatCode: vat, was });
        }}
      >
        {formError && <Alert tone="error">{formError}</Alert>}
        <Field label="Комиссия площадки, %" inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} error={errors.commissionPct} hint="От 0 до 30. В акции действует меньшая из двух комиссий: эта или акционная" />
        {zero && (
          <Checkbox checked={free} onChange={(e) => setFree(e.target.checked)}>
            Да, площадка не берёт комиссию с заказов этого поставщика
          </Checkbox>
        )}
        <div className={c.select}>
          <label htmlFor={vatId}>НДС в чеках</label>
          <select id={vatId} className={s.input} value={vat} onChange={(e) => setVat(e.target.value)} aria-invalid={Boolean(errors.vatCode)} aria-describedby={`${vatId}-note`}>
            {!current && <option value="">Выберите действующую ставку</option>}
            {VAT_CODES.map((v) => (
              <option key={v} value={v}>
                {VAT_LABEL[v]}
              </option>
            ))}
          </select>
          <span id={`${vatId}-note`} className={errors.vatCode || !current ? s.neg : s.muted}>
            {errors.vatCode ?? (current ? 'По этой ставке пробиваются чеки на товары поставщика' : `Сейчас указано «${vatLabel(was.vatCode)}». Уточните у поставщика его ставку.`)}
          </span>
        </div>
        <p className={s.muted} style={{ margin: 0 }}>
          Новые условия действуют для заказов, оформленных после сохранения. В уже оформленных заказах комиссия и НДС не меняются. Поставщику уйдёт письмо.
        </p>
        <div className={s.actions}>
          <Button type="submit" disabled={pending || (zero && !free)}>
            {pending ? 'Сохраняем…' : 'Сохранить'}
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Отмена
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function RequisitesModal({ card, onClose, onDone }: Props) {
  const { errors, formError, pending, submit } = useForm(supplierRequisitesSchema, async (data) => onDone(await api<Card>(`/admin/suppliers/${card.id}/requisites`, data, 'PUT')));
  return (
    <Modal eyebrow={card.legalName} title="Реквизиты и контакты" onClose={onClose}>
      <form
        noValidate
        className={c.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit(Object.fromEntries(new FormData(e.currentTarget)));
        }}
      >
        {formError && <Alert tone="error">{formError}</Alert>}
        <Field label="Юрлицо или ИП" name="legalName" defaultValue={card.legalName} error={errors.legalName} hint="Так продавца видят покупатели: на странице товара, в заказе и в чеке" />
        <Field
          label="ИНН"
          name="inn"
          inputMode="numeric"
          defaultValue={card.inn}
          readOnly={card.innLocked}
          error={errors.inn}
          hint={card.innLocked ? 'У поставщика есть заказы — ИНН изменить нельзя. Другое юрлицо подключается новой заявкой' : undefined}
        />
        <Field label="КПП" name="kpp" inputMode="numeric" defaultValue={card.kpp} error={errors.kpp} hint="Только для организаций. У ИП КПП нет" />
        <Field label="Контактное лицо" name="contactName" defaultValue={card.contact.name} error={errors.contactName} />
        <Field label="Телефон" name="contactPhone" type="tel" defaultValue={card.contact.phone} error={errors.contactPhone} />
        <Field label="Email для связи" name="contactEmail" type="email" defaultValue={card.contact.email} error={errors.contactEmail} hint="Вход в кабинет он не меняет" />
        <p className={s.muted} style={{ margin: 0 }}>
          Банковские реквизиты для выплат поставщик меняет сам, в своём кабинете.
        </p>
        <div className={s.actions}>
          <Button type="submit" disabled={pending}>
            {pending ? 'Сохраняем…' : 'Сохранить'}
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Отмена
          </Button>
        </div>
      </form>
    </Modal>
  );
}
