import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BUDGETS, COLOR_TYPES, MAX_PROFILE_PHOTOS, bodyTypeOf, colorTypeOf, heightRangeOf, type DressCode, type ProfileUpdate } from '@aesculap/shared';
import type { BuyerProfile, ConsentType, PhotoAngle, User } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service';
import { LegalService } from '../common/legal.service';
import { photoToWebp } from '../common/images';
import { PrismaService } from '../common/prisma.service';
import { StorageService } from '../common/storage.service';

const COMPLETENESS_FIELDS = ['gender', 'name', 'age', 'heightCm', 'weightKg', 'sizeTop', 'sizeBottom', 'sizeShoes', 'colorType', 'budgetRange'] as const;

/**
 * Дресс-код в том виде, в каком его понимает подбор: цвета есть только у ответа «задаёт клиника», а «клиника» без цветов —
 * то же, что «не спрашивали». Иначе верх и низ искались бы в пустом наборе цветов, и капсула осталась бы без одежды.
 */
export async function dressAnswer(prisma: Pick<PrismaService, 'color'>, a: { dressCode?: string | null; dressColorIds?: string[] }) {
  if (a.dressCode !== 'clinic') return { dressCode: a.dressCode ?? null, dressColorIds: [] };
  const known = await prisma.color.findMany({ where: { id: { in: a.dressColorIds ?? [] } }, select: { id: true } });
  return known.length ? { dressCode: 'clinic', dressColorIds: known.map((c) => c.id) } : { dressCode: null, dressColorIds: [] };
}

@Injectable()
export class ProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly legal: LegalService,
  ) {}

  private async ensure(userId: string) {
    const include = { specialties: true, photos: true } as const;
    const found = await this.prisma.buyerProfile.findUnique({ where: { userId }, include });
    if (found) return found;
    // Сразу после регистрации страница кабинета спрашивает профиль несколькими запросами. С include Prisma выполняет
    // upsert как чтение и вставку, поэтому параллельный запрос получал ошибку уникальности и ответ 500
    await this.prisma.buyerProfile.createMany({ data: [{ userId }], skipDuplicates: true });
    return this.prisma.buyerProfile.findUniqueOrThrow({ where: { userId }, include });
  }

  async get(user: User) {
    const p = await this.ensure(user.id);
    const colors = p.dressColorIds.length ? await this.prisma.color.findMany({ where: { id: { in: p.dressColorIds } }, select: { id: true, name: true, hex: true }, orderBy: { name: 'asc' } }) : [];
    return this.view(p, p.specialties.map((s) => s.specialtyId), p.photos, colors);
  }

  private view(p: BuyerProfile, specialtyIds: string[], photos: { id: string; angle: PhotoAngle | null }[], dressColors: { id: string; name: string; hex: string }[]) {
    const ct = p.colorType as keyof typeof COLOR_TYPES | null;
    return {
      id: p.userId, gender: p.gender, name: p.name, age: p.age, heightCm: p.heightCm, weightKg: p.weightKg,
      sizeTop: p.sizeTop, sizeBottom: p.sizeBottom, sizeShoes: p.sizeShoes, heightRange: heightRangeOf(p.heightCm),
      skinTone: p.skinTone, hair: p.hair, eyes: p.eyes, colorType: ct, colorTypeLabel: ct ? COLOR_TYPES[ct].label : null,
      bodyType: p.bodyType, specialtyIds, budgetRange: p.budgetRange, budgetLabel: BUDGETS.find((b) => b.id === p.budgetRange)?.label ?? null,
      dressCode: p.dressCode as DressCode | null, dressColorIds: p.dressColorIds, dressColors, completenessPct: p.completenessPct, quizCompleted: Boolean(p.quizCompletedAt),
      photos: photos.map((ph) => ({ id: ph.id, angle: ph.angle, url: `/api/me/photos/${ph.id}` })),
    };
  }

  /** Частичное обновление: каждый шаг анкеты сохраняется сразу (ТЗ §5.1). */
  async update(user: User, input: ProfileUpdate) {
    const current = await this.ensure(user.id);
    const { specialtyIds: asked, complete, ...fields } = input;
    if ('dressCode' in fields || 'dressColorIds' in fields) Object.assign(fields, await dressAnswer(this.prisma, { ...current, ...fields }));
    const merged = { ...current, ...fields } as BuyerProfile;
    // Специальность могли убрать из справочника, пока ответ ждал в браузере: её не видно на экране, и снять её нельзя
    const specialtyIds = asked && (await this.prisma.specialty.findMany({ where: { id: { in: asked } }, select: { id: true } })).map((s) => s.id);
    if (asked?.length && !specialtyIds?.length) throw new BadRequestException({ message: 'Неизвестная специальность', errors: { specialtyIds: 'Неизвестная специальность' } });
    const specCount = specialtyIds ? specialtyIds.length : current.specialties.length;
    const colorType = colorTypeOf(merged.skinTone, merged.hair);
    const bodyType = bodyTypeOf(merged.sizeTop, merged.sizeBottom);
    const filled = COMPLETENESS_FIELDS.filter((k) => (k === 'colorType' ? colorType : merged[k]) != null).length + (specCount ? 1 : 0) + (current.photos.length ? 1 : 0);
    const completenessPct = Math.round((filled / (COMPLETENESS_FIELDS.length + 2)) * 100);

    if (complete) {
      const missing: string[] = [];
      if (!merged.gender) missing.push('пол');
      if (!merged.heightCm || !merged.sizeTop) missing.push('рост и размер');
      if (!specCount) missing.push('специальность');
      if (!merged.budgetRange) missing.push('бюджет');
      if (missing.length) throw new BadRequestException({ message: `Заполните: ${missing.join(', ')}` });
    }

    await this.prisma.$transaction([
      this.prisma.buyerProfile.update({
        where: { userId: user.id },
        data: {
          ...fields, colorType, bodyType, completenessPct,
          // Начало анкеты (воронка на дашборде платформы): первый сохранённый ответ, а не открытие профиля
          ...(!current.quizStartedAt && (Object.keys(fields).length || specialtyIds?.length || complete) ? { quizStartedAt: new Date() } : {}),
          ...(complete ? { quizCompletedAt: current.quizCompletedAt ?? new Date() } : {}),
        },
      }),
      ...(specialtyIds
        ? [
            this.prisma.profileSpecialty.deleteMany({ where: { profileId: user.id } }),
            this.prisma.profileSpecialty.createMany({ data: specialtyIds.map((specialtyId) => ({ profileId: user.id, specialtyId })) }),
          ]
        : []),
    ]);
    return this.get(user);
  }

  // ─── согласия ────────────────────────────────────────────────────────

  async consents(user: User) {
    const rows = await this.prisma.consent.findMany({ where: { userId: user.id, revokedAt: null } });
    return Object.fromEntries((['pdn', 'offer', 'photos', 'marketing'] as ConsentType[]).map((t) => [t, rows.some((r) => r.type === t)]));
  }

  /** Отзыв согласия на фото удаляет все фото (ТЗ §6.5, §11). */
  async setConsent(user: User, type: ConsentType, granted: boolean, ip: string) {
    if (type === 'pdn' || type === 'offer') {
      if (!granted) throw new BadRequestException({ message: 'Отзыв согласия на обработку ПДн — это удаление аккаунта. Удалить его можно в профиле: «Удалить аккаунт».' });
    }
    const active = await this.prisma.consent.findFirst({ where: { userId: user.id, type, revokedAt: null } });
    if (granted && !active) await this.prisma.consent.create({ data: { userId: user.id, type, version: await this.legal.consentVersion(type), ip } });
    if (!granted && active) {
      await this.prisma.consent.updateMany({ where: { userId: user.id, type, revokedAt: null }, data: { revokedAt: new Date() } });
      if (type === 'photos') await this.deleteAllPhotos(user);
    }
    await this.audit.log(user.id, granted ? 'consent.grant' : 'consent.revoke', 'user', user.id, { type });
    return this.consents(user);
  }

  // ─── фото (приватные) ────────────────────────────────────────────────

  async addPhoto(user: User, file: { buffer: Buffer }, angle?: string) {
    // Блокировки держат до записи тех, кто мог бы её обогнать: отзыв согласия ждёт и удалит фото уже вместе с этим, соседняя загрузка увидит его в счёте
    const check = async (db: Pick<PrismaService, '$queryRaw' | 'profilePhoto'>) => {
      await db.$queryRaw`SELECT 1 FROM buyer_profiles WHERE "userId" = ${user.id}::uuid FOR NO KEY UPDATE`;
      const consents = await db.$queryRaw<unknown[]>`SELECT 1 FROM consents WHERE "userId" = ${user.id}::uuid AND type = 'photos' AND "revokedAt" IS NULL FOR SHARE`;
      if (!consents.length) throw new ForbiddenException({ message: 'Сначала дайте согласие на обработку и хранение фото' });
      if ((await db.profilePhoto.count({ where: { profileId: user.id } })) >= MAX_PROFILE_PHOTOS) throw new BadRequestException({ message: `Не больше ${MAX_PROFILE_PHOTOS} фото` });
    };
    await this.ensure(user.id);
    await check(this.prisma);
    if (file.buffer.length > 10 * 1048576) throw new BadRequestException({ message: 'Фото больше 10 МБ' });
    const data = await photoToWebp(file.buffer, 'Файл не похож на фото');
    const id = randomUUID();
    const key = `private/profiles/${user.id}/${id}.webp`;
    await this.storage.put(key, data);
    const validAngle = ['front', 'side', 'back', 'three_quarter'].includes(angle ?? '') ? (angle as PhotoAngle) : null;
    try {
      // HEIC ждёт очереди декодера, и за это время могли отозвать согласие, удалить аккаунт или занять последнее место
      await this.prisma.$transaction(async (tx) => {
        await check(tx);
        await tx.profilePhoto.create({ data: { id, profileId: user.id, storageKey: key, angle: validAngle } });
      });
    } catch (e) {
      await this.storage.remove(key);
      throw e;
    }
    return this.update(user, {});
  }

  /** Фото видит только владелец (ТЗ §11). */
  async photoFile(user: User, id: string): Promise<Buffer> {
    const photo = await this.prisma.profilePhoto.findFirst({ where: { id, profileId: user.id } });
    if (!photo) throw new NotFoundException();
    return this.storage.readOr404(photo.storageKey);
  }

  async deletePhoto(user: User, id: string) {
    const photo = await this.prisma.profilePhoto.findFirst({ where: { id, profileId: user.id } });
    if (!photo) throw new NotFoundException();
    await this.prisma.profilePhoto.delete({ where: { id } });
    await this.storage.remove(photo.storageKey);
    return this.update(user, {});
  }

  private async deleteAllPhotos(user: User) {
    const photos = await this.prisma.profilePhoto.findMany({ where: { profileId: user.id } });
    await this.prisma.profilePhoto.deleteMany({ where: { profileId: user.id } });
    for (const p of photos) await this.storage.remove(p.storageKey);
  }
}
