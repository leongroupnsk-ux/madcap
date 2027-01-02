import { BadRequestException } from '@nestjs/common';
import type { Prisma, PrismaClient, User } from '@prisma/client';
import { ACCESS_OPEN } from './access';

/** Владелец площадки, который может войти и работать. Роль не задана — тоже владелец (canAccess) */
const WORKING_OWNER = { role: 'admin', deletedAt: null, blockedAt: null, ...ACCESS_OPEN, OR: [{ staffRole: null }, { staffRole: 'owner' }] } satisfies Prisma.UserWhereInput;

/**
 * Действие, после которого владельцев площадки может стать меньше: смена роли, отзыв доступа, блокировка, удаление. Идут строго
 * по одному: двое, которые в один миг закрывают доступ друг другу, иначе оба прошли бы проверку, и вернуть доступ было бы некому.
 * target — кого это касается; не сотрудника площадки проверка не задерживает.
 */
export function keepingOwner<T>(prisma: PrismaClient, target: Pick<User, 'id' | 'role'>, run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  if (target.role !== 'admin') return run(prisma);
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform-owner'))`;
      if (!(await tx.user.count({ where: { ...WORKING_OWNER, id: { not: target.id } } }))) throw new BadRequestException({ message: 'Должен остаться хотя бы один владелец' });
      return run(tx);
    },
    // Удаление аккаунта идёт своей транзакцией, пока эта держит очередь: пяти секунд по умолчанию ему может не хватить
    { timeout: 30_000 },
  );
}
