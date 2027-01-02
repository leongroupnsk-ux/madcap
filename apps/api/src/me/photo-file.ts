import type { PrismaClient } from '@prisma/client';
import type { StorageService } from '../common/storage.service';

/**
 * Фото покупателя по его запросу (в выгрузке данных файлов нет). На диске фото зашифрованы, поэтому просто скопировать
 * их с сервера нельзя. Без номера — список, с номером — картинка; её выдача пишется в журнал действий.
 */
export async function buyerPhotos(prisma: PrismaClient, email: string) {
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() }, select: { id: true } });
  if (!user) throw new Error(`Покупатель ${email} не найден`);
  return prisma.profilePhoto.findMany({ where: { profileId: user.id }, orderBy: { createdAt: 'asc' } });
}

export async function photoFile(prisma: PrismaClient, storage: StorageService, email: string, no: number): Promise<Buffer> {
  const photo = (await buyerPhotos(prisma, email))[no - 1];
  if (!photo) throw new Error(`Фото № ${no} у ${email} нет`);
  const file = await storage.read(photo.storageKey);
  await prisma.auditLog.create({ data: { actorId: null, action: 'user.photo.export', entity: 'user', entityId: photo.profileId, data: { photoId: photo.id, via: 'scripts/photo-file.ts' } } });
  return file;
}
