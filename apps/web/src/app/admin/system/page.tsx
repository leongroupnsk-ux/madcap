'use client';

import { MONEY_ROLES, STAFF_AREAS, STAFF_ROLES, moneyAreas, platformSettingsSchema, type PlatformSettings, type SecuritySettings, type StaffRoleId, dateTimeRu } from '@aesculap/shared';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ResetCodeModal } from '@/components/admin/ResetCodeModal';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Chip, Field } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';
import { SupportSettings } from './SupportSettings';

/** Данные записи журнала: длинные — по нажатию целиком */
const LogData = ({ text }: { text: string }) =>
  text.length <= 240 ? (
    text
  ) : (
    <details>
      <summary style={{ cursor: 'pointer' }}>{text.slice(0, 200)}…</summary>
      …{text.slice(200)}
    </details>
  );

type Staff = { id: string; email: string; staffRole: StaffRoleId; activated: boolean; lastActiveAt: string; blocked: boolean; twoFactor: boolean; canResetCode: boolean };
type Log = { id: string; at: string; actor: string; action: string; entity: string; entityId: string | null; data: unknown };
type Tab = 'staff' | 'audit' | 'settings';

const roleAreas = (r: StaffRoleId) =>
  r === 'owner'
    ? 'все разделы'
    : Object.values(STAFF_AREAS)
        .filter((a) => (a.roles as readonly string[]).includes(r))
        .map((a) => a.label.toLowerCase())
        .join(', ');
/** Почему с роли нельзя снять обязательный код */
const lockedBecause = (r: StaffRoleId) => (r === 'owner' ? 'всегда: открыты все разделы' : `всегда: работает с деньгами (${moneyAreas(r).map((a) => STAFF_AREAS[a].label.toLowerCase()).join(', ')})`);

/** Сотрудники, журнал действий и настройки платформы (ТЗ §8) — раздел владельца. */
export default function AdminSystemPage() {
  const [tab, setTab] = useState<Tab>('staff');
  const [staff, setStaff] = useState<Staff[] | null>(null);
  const [invite, setInvite] = useState<{ email: string; staffRole: StaffRoleId }>({ email: '', staffRole: 'support' });
  const [log, setLog] = useState<Log[] | null>(null);
  const [filter, setFilter] = useState({ action: '', actor: '' });
  const [settings, setSettings] = useState<Record<keyof PlatformSettings, string> | null>(null);
  const [security, setSecurity] = useState<StaffRoleId[] | null>(null);
  // С демо-данными на машине разработки код не спрашивают ни у кого (список пуст) — тогда предупреждаем
  const [codeOff, setCodeOff] = useState(false);
  const [reset, setReset] = useState<Staff | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  /** Не загрузилось: страница — для всех вкладок, журнал — только для своей */
  const [failed, setFailed] = useState<{ page?: string; log?: string }>({});

  const run = async <T,>(fn: () => Promise<T>, ok?: string) => {
    setMsg(null);
    setErrors({});
    try {
      const r = await fn();
      if (ok) setMsg({ tone: 'success', text: ok });
      return r;
    } catch (e) {
      if (isApiError(e)) {
        setErrors(e.errors ?? {});
        setMsg({ tone: 'error', text: e.message });
      } else setMsg({ tone: 'error', text: 'Нет связи с сервером' });
      return null;
    }
  };

  const load = useCallback(
    () =>
      Promise.all([api<Staff[]>('/admin/system/staff'), api<SecuritySettings>('/admin/system/settings/security'), api<PlatformSettings>('/admin/system/settings')]).then(
        ([people, sec, v]) => {
          setStaff(people);
          setCodeOff(!sec.require2faRoles.length);
          setSecurity([...new Set([...MONEY_ROLES, ...sec.require2faRoles])]);
          setSettings({ defaultCommissionPct: String(v.defaultCommissionPct), confirmHours: String(v.confirmHours), payMinutes: String(v.payMinutes) });
          setFailed((f) => ({ ...f, page: undefined }));
        },
        (e) => setFailed((f) => ({ ...f, page: errorText(e) })),
      ),
    [],
  );
  useEffect(() => void load(), [load]);
  const loadLog = useCallback(
    () =>
      api<Log[]>(`/admin/system/audit?action=${encodeURIComponent(filter.action)}&actor=${encodeURIComponent(filter.actor)}`).then(
        (rows) => {
          setLog(rows);
          setFailed((f) => ({ ...f, log: undefined }));
        },
        (e) => {
          setLog(null);
          setFailed((f) => ({ ...f, log: errorText(e) }));
        },
      ),
    [filter],
  );
  useEffect(() => {
    if (tab !== 'audit') return;
    const t = setTimeout(() => void loadLog(), 300);
    return () => clearTimeout(t);
  }, [tab, loadLog]);

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Сотрудники и настройки</h1>
        </div>
        <Link href="/admin/system/mail-templates" className={s.link}>
          Шаблоны писем →
        </Link>
      </div>
      <div className={s.chips}>
        {(
          [
            ['staff', 'Сотрудники'],
            ['audit', 'Журнал действий'],
            ['settings', 'Настройки платформы'],
          ] as const
        ).map(([id, l]) => (
          <Chip key={id} active={tab === id} onClick={() => setTab(id)}>
            {l}
          </Chip>
        ))}
      </div>
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {tab !== 'audit' && failed.page && <Alert tone="error" onRetry={load}>{failed.page}</Alert>}
      {tab === 'audit' && failed.log && <Alert tone="error" onRetry={loadLog}>{failed.log}</Alert>}

      {tab === 'staff' && (
        <>
          <section className={s.panel} style={{ marginTop: 12 }}>
            <h2>Пригласить</h2>
            <div className={s.filters} style={{ alignItems: 'flex-end' }}>
              <div style={{ flex: '1 1 240px' }}>
                <Field label="Рабочий email" value={invite.email} error={errors.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} />
              </div>
              <select className={s.input} value={invite.staffRole} onChange={(e) => setInvite({ ...invite, staffRole: e.target.value as StaffRoleId })} aria-label="Роль">
                {Object.entries(STAFF_ROLES).map(([id, l]) => (
                  <option key={id} value={id}>
                    {l}
                  </option>
                ))}
              </select>
              <Button
                onClick={async () => {
                  const r = await run(() => api<Staff[]>('/admin/system/staff', invite), `Приглашение отправлено на ${invite.email}`);
                  if (r) {
                    setStaff(r);
                    setInvite({ ...invite, email: '' });
                  }
                }}
              >
                Пригласить
              </Button>
            </div>
            <p className={s.muted}>
              Доступ роли «{STAFF_ROLES[invite.staffRole]}»: {roleAreas(invite.staffRole)}.
              {security?.includes(invite.staffRole) && !codeOff && ' После первого входа понадобится включить код из приложения на телефоне: без него разделы закрыты.'}
            </p>
          </section>
          <section className={s.tableCard} style={{ marginTop: 16 }}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th scope="col">Сотрудник</th>
                  <th scope="col">Роль</th>
                  <th scope="col">Последняя активность</th>
                  <th scope="col" aria-label="Действия" />
                </tr>
              </thead>
              <tbody>
                {staff?.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <b>{u.email}</b>
                      <div className={s.muted}>
                        {u.activated ? 'пароль задан' : 'приглашение не принято'}
                        {u.activated && (u.twoFactor ? ' · код входа включён' : ' · код входа не включён')}
                        {u.blocked && ' · заблокирован'}
                      </div>
                    </td>
                    <td>
                      <select
                        className={s.input}
                        value={u.staffRole}
                        onChange={async (e) => {
                          const r = await run(() => api<Staff[]>(`/admin/system/staff/${u.id}`, { staffRole: e.target.value }, 'PUT'), 'Роль изменена');
                          if (r) setStaff(r);
                        }}
                        aria-label={`Роль ${u.email}`}
                      >
                        {Object.entries(STAFF_ROLES).map(([id, l]) => (
                          <option key={id} value={id}>
                            {l}
                          </option>
                        ))}
                      </select>
                      <div className={s.muted} style={{ marginTop: 4 }}>
                        {roleAreas(u.staffRole)}
                      </div>
                    </td>
                    <td className={s.muted}>{dateTimeRu(u.lastActiveAt)}</td>
                    <td>
                      <div className={s.actions}>
                        {u.canResetCode && (
                          <Button variant="ghost" aria-label={`Сбросить код входа: ${u.email}`} onClick={() => setReset(u)}>
                            Сбросить код входа
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          onClick={async () => {
                            if (!confirm(`Отозвать доступ ${u.email}?`)) return;
                            const r = await run(() => api<Staff[]>(`/admin/system/staff/${u.id}/revoke`, {}), 'Доступ отозван');
                            if (r) setStaff(r);
                          }}
                        >
                          Отозвать доступ
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}

      {tab === 'audit' && (
        <>
          <div className={s.filters} style={{ marginTop: 12 }}>
            <input className={s.input} placeholder="Действие: order., staff., moderation." value={filter.action} onChange={(e) => setFilter({ ...filter, action: e.target.value })} aria-label="Действие" />
            <input className={s.input} placeholder="Email сотрудника" value={filter.actor} onChange={(e) => setFilter({ ...filter, actor: e.target.value })} aria-label="Сотрудник" />
          </div>
          <section className={s.tableCard}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th scope="col">Когда</th>
                  <th scope="col">Кто</th>
                  <th scope="col">Действие</th>
                  <th scope="col">Объект</th>
                  <th scope="col">Данные</th>
                </tr>
              </thead>
              <tbody>
                {log?.map((r) => (
                  <tr key={r.id}>
                    <td className={s.muted} style={{ whiteSpace: 'nowrap' }}>
                      {dateTimeRu(r.at, { dateStyle: 'short', timeStyle: 'medium' })}
                    </td>
                    <td>{r.actor}</td>
                    <td>
                      <code>{r.action}</code>
                    </td>
                    <td className={s.muted}>
                      {r.entity}
                      {r.entityId && <div style={{ fontSize: 11 }}>{r.entityId.slice(0, 8)}…</div>}
                    </td>
                    <td className={s.muted} style={{ maxWidth: 360, wordBreak: 'break-word', fontSize: 12 }}>
                      {r.data ? <LogData text={JSON.stringify(r.data)} /> : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {log?.length === 0 && <p className={s.empty}>Записей не найдено.</p>}
          </section>
        </>
      )}

      {tab === 'settings' && settings && (
        <section className={s.panel} style={{ marginTop: 12, maxWidth: 560 }}>
          <div style={{ display: 'grid', gap: 12 }}>
            <Field label="Комиссия для новых поставщиков, %" type="number" step="0.5" value={settings.defaultCommissionPct} error={errors.defaultCommissionPct} onChange={(e) => setSettings({ ...settings, defaultCommissionPct: e.target.value })} hint="Применяется при одобрении заявки; у действующих поставщиков её меняют в карточке поставщика" />
            <Field label="Срок подтверждения заказа поставщиком, ч" type="number" value={settings.confirmHours} error={errors.confirmHours} onChange={(e) => setSettings({ ...settings, confirmHours: e.target.value })} hint="После — отмена отправления с возвратом денег; напоминание приходит через 24 ч" />
            <Field label="Срок оплаты заказа и резерв товара, мин" type="number" value={settings.payMinutes} error={errors.payMinutes} onChange={(e) => setSettings({ ...settings, payMinutes: e.target.value })} />
            <Button
              onClick={async () => {
                const parsed = platformSettingsSchema.safeParse(settings);
                if (!parsed.success) return setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
                await run(() => api('/admin/system/settings', parsed.data, 'PUT'), 'Настройки сохранены');
              }}
            >
              Сохранить
            </Button>
          </div>
        </section>
      )}

      {tab === 'settings' && <SupportSettings />}

      {tab === 'settings' && security && staff && (
        <section className={s.panel} style={{ marginTop: 16, maxWidth: 560 }}>
          <h2>Безопасность</h2>
          <p className={s.muted}>
            Отмеченные роли входят только с кодом из приложения на телефоне. Пока сотрудник его не включил, ему открыта лишь страница настройки. Ещё не включили:{' '}
            {staff.filter((u) => !u.twoFactor && security.includes(u.staffRole)).map((u) => u.email).join(', ') || 'таких нет'}.
          </p>
          {codeOff && <Alert tone="error">Сейчас код не спрашиваем ни у кого: это демо-данные на машине разработки. После «Сохранить» он станет обязательным для отмеченных ролей.</Alert>}
          <div style={{ display: 'grid', gap: 8, margin: '12px 0' }}>
            {Object.entries(STAFF_ROLES).map(([id, label]) => (
              <label key={id} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                <input
                  type="checkbox"
                  checked={security.includes(id as StaffRoleId)}
                  disabled={MONEY_ROLES.includes(id as StaffRoleId)}
                  onChange={(e) => setSecurity(e.target.checked ? [...security, id as StaffRoleId] : security.filter((r) => r !== id))}
                />
                <span>
                  {label}
                  {MONEY_ROLES.includes(id as StaffRoleId) && <span className={s.muted}> — {lockedBecause(id as StaffRoleId)}</span>}
                </span>
              </label>
            ))}
          </div>
          {errors.require2faRoles && <Alert tone="error">{errors.require2faRoles}</Alert>}
          <Button
            onClick={async () => {
              const r = await run(() => api<SecuritySettings>('/admin/system/settings/security', { require2faRoles: security }, 'PUT'), 'Настройки безопасности сохранены');
              if (r) {
                setSecurity(r.require2faRoles);
                setCodeOff(false);
              }
            }}
          >
            Сохранить
          </Button>
        </section>
      )}
      {reset && (
        <ResetCodeModal
          path={`/admin/users/${reset.id}/reset-code`}
          email={reset.email}
          onClose={() => setReset(null)}
          onDone={() => {
            setStaff((was) => was?.map((u) => (u.id === reset.id ? { ...u, twoFactor: false, canResetCode: false } : u)) ?? null);
            setReset(null);
            setErrors({});
            setMsg({ tone: 'success', text: `Код входа сброшен: ${reset.email}` });
          }}
        />
      )}
    </>
  );
}
