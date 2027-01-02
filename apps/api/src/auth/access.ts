import type { Prisma, User } from '@prisma/client';

/**
 * Кабинет поставщика и админка открыты: почта подтверждена, а если доступ выдали аккаунту, который уже был, его владелец
 * задал новый пароль по ссылке из письма. То же условием для запроса — ACCESS_OPEN.
 */
export const accessOpen = (u: Pick<User, 'emailVerifiedAt' | 'accessPendingAt'>) => Boolean(u.emailVerifiedAt) && !u.accessPendingAt;
export const ACCESS_OPEN = { emailVerifiedAt: { not: null }, accessPendingAt: null } satisfies Prisma.UserWhereInput;

/** Прежние входы и неиспользованные ссылки из писем: с новым паролем они больше не действуют */
export const closeLogins = () =>
  ({ sessions: { deleteMany: {} }, tokens: { updateMany: { where: { usedAt: null }, data: { usedAt: new Date() } } } }) satisfies Prisma.UserUpdateInput;

/**
 * То же, когда до нового пароля аккаунтом мог пользоваться не владелец почты: чужой код входа его не остановит, а уведомления
 * кабинета не уйдут в чужой Telegram.
 */
export const forgetStranger = () => ({ ...closeLogins(), totpSecret: null, totpEnabledAt: null, notificationSettings: { deleteMany: {} } }) satisfies Prisma.UserUpdateInput;
