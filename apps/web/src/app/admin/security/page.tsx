import { STAFF_ROLES } from '@aesculap/shared';
import { redirect } from 'next/navigation';
import s from '@/components/admin/admin.module.css';
import { getSessionUserOrFail } from '@/lib/session';
import { AdminSecurity } from './AdminSecurity';
import { StaffNotifications } from './StaffNotifications';

export const metadata = { title: 'Профиль и безопасность' };

/** Профиль сотрудника админки: роль, вход с кодом (обязателен для ролей из настроек безопасности) и письма-сигналы. */
export default async function AdminSecurityPage() {
  const user = await getSessionUserOrFail();
  if (!user) redirect('/login?next=/admin/security');
  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Профиль и безопасность</h1>
          <p className={s.lead}>
            {user.email} · {STAFF_ROLES[user.staffRole ?? 'owner']}
          </p>
        </div>
      </div>
      <AdminSecurity enabled={Boolean(user.totpEnabled)} required={Boolean(user.twofaRequired)} owner={(user.staffRole ?? 'owner') === 'owner'} />
      {/* Пока обязательный код не включён, сервер закрывает и эти настройки */}
      {!user.twofaSetupRequired && <StaffNotifications />}
    </>
  );
}
