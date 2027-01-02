/**
 * Создание/повышение администратора: pnpm --filter @aesculap/api admin:create email@example.ru
 * Пароль печатается один раз; сменить — через «Забыли пароль?».
 */
import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { accessOpen, forgetStranger } from '../src/auth/access';

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !email.includes('@')) {
  console.error('Укажите email: admin:create admin@example.ru');
  process.exit(1);
}

const prisma = new PrismaClient();
(async () => {
  const password = randomBytes(12).toString('base64url');
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    // Пароль остаётся только у того, кто уже работал в админке. Остальным аккаунт мог завести кто угодно, зная адрес: прежние пароль, код входа, сессии и ссылки из писем больше не действуют
    const keep = existing.role === 'admin' && accessOpen(existing);
    const fresh = keep ? {} : { emailVerifiedAt: existing.emailVerifiedAt ?? new Date(), accessPendingAt: null, passwordHash: await argon2.hash(password, { type: argon2.argon2id }), ...forgetStranger() };
    await prisma.user.update({ where: { email }, data: { role: 'admin', ...fresh } });
    console.log(keep ? `${email}: уже администратор, пароль прежний.` : `${email}: теперь администратор. Прежние пароль и код входа больше не действуют, новый временный пароль: ${password}`);
  } else {
    await prisma.user.create({ data: { email, role: 'admin', emailVerifiedAt: new Date(), passwordHash: await argon2.hash(password, { type: argon2.argon2id }) } });
    console.log(`Создан админ ${email}. Временный пароль: ${password}`);
  }
  await prisma.$disconnect();
})();
