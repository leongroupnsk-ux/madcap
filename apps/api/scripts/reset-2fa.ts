/**
 * Сброс кода входа, если сотрудник (в том числе владелец) потерял телефон с приложением:
 *   docker compose -f docker-compose.prod.yml --env-file .env.production exec api npx tsx scripts/reset-2fa.ts владелец@домен
 * Выключает вход с кодом, закрывает все сессии пользователя, пишет запись auth.2fa.reset в журнал действий и письмо хозяину аккаунта.
 * После входа с паролем сотрудник, которому код обязателен, сразу попадёт на страницу его повторной настройки.
 */
import { PrismaClient } from '@prisma/client';
import { TWOFA_NEWS } from '../src/auth/auth.service';
import { resetTwoFactor } from '../src/auth/reset-2fa';
import { MailService } from '../src/common/mail.service';
import { MailTemplatesService } from '../src/common/mail-templates.service';
import type { PrismaService } from '../src/common/prisma.service';
import { SettingsService } from '../src/common/settings.service';

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !email.includes('@')) {
  console.error('Укажите email: npx tsx scripts/reset-2fa.ts admin@example.ru');
  process.exit(1);
}

const prisma = new PrismaClient();
const db = prisma as PrismaService;
// Письмо уходит сразу, без очереди: журнал правок шаблонов и очередь ему не нужны
const mail = new MailTemplatesService(db, new MailService(), null as never, null as never, new SettingsService(db));
resetTwoFactor(prisma, email)
  .then(async (r) => {
    console.log(`${r.email}: код входа ${r.hadTwoFactor ? 'сброшен' : 'и так был выключен'}, закрыто сессий: ${r.sessionsClosed}. Запись в журнале: auth.2fa.reset.`);
    if (r.hadTwoFactor) await mail.send('auth.twofa_changed', r.email, TWOFA_NEWS.reset).catch((e: Error) => console.error(`Письмо хозяину аккаунта не ушло: ${e.message}`));
  })
  .catch((e: Error) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
