import { ConflictException } from '@nestjs/common';
import type { Prisma, PrismaClient, User } from '@prisma/client';

/**
 * Сброс кода входа тому, кто потерял телефон: вход с кодом выключается, все сессии закрываются, в журнал — запись.
 * Пароль не меняется: человек войдёт с ним и, если код его роли обязателен, сразу попадёт на повторную настройку.
 */
export async function dropCode(prisma: PrismaClient, user: Pick<User, 'id' | 'totpEnabledAt'>, log: Omit<Prisma.AuditLogUncheckedCreateInput, 'action'>) {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({ where: { id: user.id, totpEnabledAt: user.totpEnabledAt }, data: { totpEnabledAt: null, totpSecret: null } });
    if (!count) throw new ConflictException({ message: 'Код входа у этого человека только что изменился. Обновите страницу.' });
    // Сначала аккаунт, потом сессии — в том же порядке их занимают обычный запрос (SessionService.resolve) и новый пароль
    const { count: sessionsClosed } = await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.auditLog.create({ data: { ...log, action: 'auth.2fa.reset' } });
    return { sessionsClosed };
  });
}

/** Аварийный сброс с сервера (scripts/reset-2fa.ts) — для владельца площадки, которому больше некому помочь; в журнале — от имени «система» */
export async function resetTwoFactor(prisma: PrismaClient, email: string) {
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user || user.deletedAt) throw new Error(`Пользователь ${email} не найден`);
  const hadTwoFactor = Boolean(user.totpEnabledAt);
  const { sessionsClosed } = await dropCode(prisma, user, { entity: 'user', entityId: user.id, data: { email: user.email, via: 'scripts/reset-2fa.ts', hadTwoFactor } });
  return { userId: user.id, email: user.email, hadTwoFactor, sessionsClosed };
}
