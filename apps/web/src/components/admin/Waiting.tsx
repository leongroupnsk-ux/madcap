import { MODERATION_SLA_HOURS } from '@aesculap/shared';
import s from './admin.module.css';

/** Сколько ждёт решения модератора; дольше срока — красным */
export function Waiting({ since }: { since: string }) {
  const hours = Math.floor((Date.now() - new Date(since).getTime()) / 3_600_000);
  return <span className={hours >= MODERATION_SLA_HOURS ? s.neg : undefined}>{hours < 1 ? 'меньше часа' : hours < 72 ? `${hours} ч` : `${Math.floor(hours / 24)} дн.`}</span>;
}
