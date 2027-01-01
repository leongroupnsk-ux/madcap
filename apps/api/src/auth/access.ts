import type { Prisma, User } from '@prisma/client';

/**
 * Кабинет поставщика и админка открыты: почта подтверждена, а если доступ выдали аккаунту, который уже был, его владелец
 * задал новый пароль по ссылке из письма. То же условием для запроса — ACCESS_OPEN.
 */
export const accessOpen = (u: Pick<User, 'emailVerifiedAt' | 'accessPendingAt'>) => Boolean(u.emailVerifiedAt) && !u.accessPendingAt;
export const ACCESS_OPEN = { emailVerifiedAt: { not: null }, accessPendingAt: null } satisfies Prisma.UserWhereInput;
