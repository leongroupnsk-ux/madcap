/**
 * Создание/повышение администратора: pnpm --filter @aesculap/api admin:create email@example.ru
 * Пароль печатается один раз; сменить — через «Забыли пароль?».
 */
import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';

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
    // Почту не подтверждали — аккаунт мог завести кто угодно: прежние пароль, код входа и сессии больше не действуют
    const fresh = existing.emailVerifiedAt ? {} : { emailVerifiedAt: new Date(), passwordHash: await argon2.hash(password, { type: argon2.argon2id }), totpSecret: null, totpEnabledAt: null, sessions: { deleteMany: {} } };
    await prisma.user.update({ where: { email }, data: { role: 'admin', ...fresh } });
    console.log(existing.emailVerifiedAt ? `${email}: роль изменена на admin, пароль прежний.` : `${email}: роль изменена на admin. Почта была не подтверждена, поэтому пароль новый, временный: ${password}`);
  } else {
    await prisma.user.create({ data: { email, role: 'admin', emailVerifiedAt: new Date(), passwordHash: await argon2.hash(password, { type: argon2.argon2id }) } });
    console.log(`Создан админ ${email}. Временный пароль: ${password}`);
  }
  await prisma.$disconnect();
})();
