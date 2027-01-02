import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Logger, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Req, Res, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { ConsentType, Prisma, User } from '@prisma/client';
import type { Request, Response } from 'express';
import { SHOE_SIZES, canAccess, profileUpdateSchema, type ProfileUpdate } from '@aesculap/shared';
import { z } from 'zod';
import { AuthGuard, CurrentUser } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { ZodPipe } from '../common/zod.pipe';
import { keepingOwner } from '../auth/platform-owner';
import { Area, Roles } from '../auth/roles.guard';
import { SessionService } from '../auth/session.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { uploadLimits } from '../common/upload';
import { CapsuleService } from './capsule.service';
import { PrivacyService } from './privacy.service';
import { ProfileService } from './profile.service';

const consentSchema = z.object({ type: z.enum(['pdn', 'offer', 'photos', 'marketing']), granted: z.boolean() });
const replaceSchema = z.object({ variantId: z.string().uuid() });
const shoeSchema = z.object({ size: z.enum(SHOE_SIZES, { error: 'Выберите размер обуви' }) });
const deleteSchema = z.object({ password: z.string().min(1, 'Введите пароль') });
const variantOf = (v?: string) => Math.min(3, Math.max(1, Math.trunc(Number(v)) || 1));
const blockSchema = z.object({ reason: z.string().trim().min(3, 'Укажите причину').max(500) });

/** Личные данные покупателя: анкета, согласия, фото, капсула (ТЗ §5, §6.5). */
@Controller('me')
@UseGuards(AuthGuard)
export class MeController {
  private readonly logger = new Logger('Capsule');

  constructor(
    private readonly profiles: ProfileService,
    private readonly capsules: CapsuleService,
    private readonly privacy: PrivacyService,
    private readonly limits: RateLimitService,
  ) {}

  @Get('profile')
  profile(@CurrentUser() user: User) {
    return this.profiles.get(user);
  }

  @Put('profile')
  async update(@CurrentUser() user: User, @Body(new ZodPipe(profileUpdateSchema)) body: ProfileUpdate) {
    const res = await this.profiles.update(user, body);
    // Ответы уже сохранены: сбой сборки не должен выглядеть как несохранённая анкета. Капсулу соберёт и её первое открытие
    if (body.complete) await this.capsules.build(user.id).catch((e) => this.logger.error(`Капсула после анкеты не собралась: ${e}`));
    return res;
  }

  @Get('consents')
  consents(@CurrentUser() user: User) {
    return this.profiles.consents(user);
  }

  @Post('consents')
  @HttpCode(200)
  setConsent(@CurrentUser() user: User, @Body(new ZodPipe(consentSchema)) body: { type: ConsentType; granted: boolean }, @Req() req: Request) {
    return this.profiles.setConsent(user, body.type, body.granted, req.ip ?? 'unknown');
  }

  @Post('photos')
  @UseInterceptors(FileInterceptor('file', uploadLimits(10 * 1048576)))
  async photo(@CurrentUser() user: User, @UploadedFile() file: Express.Multer.File | undefined, @Body('angle') angle?: string) {
    if (!file) throw new BadRequestException({ message: 'Выберите фото' });
    await this.limits.hit('profile-photo', user.id, 30, 3600);
    return this.profiles.addPhoto(user, file, angle);
  }

  @Get('photos/:id')
  @Header('Content-Type', 'image/webp')
  @Header('Cache-Control', 'private, no-store')
  async photoFile(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return new StreamableFile(await this.profiles.photoFile(user, id));
  }

  @Delete('photos/:id')
  deletePhoto(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.profiles.deletePhoto(user, id);
  }

  @Get('capsule')
  capsule(@CurrentUser() user: User, @Query('variant') variant?: string) {
    return this.capsules.get(user, variantOf(variant));
  }

  @Post('capsule/rebuild')
  @HttpCode(200)
  async rebuild(@CurrentUser() user: User, @Query('variant') variant?: string) {
    await this.limits.hit('capsule-rebuild', user.id, 60, 3600);
    const { notice } = await this.capsules.build(user.id, { again: true });
    return this.capsules.get(user, variantOf(variant), notice);
  }

  @Get('capsule/:variantNo/:slot/alternatives')
  alternatives(@CurrentUser() user: User, @Param('variantNo', ParseIntPipe) variantNo: number, @Param('slot') slot: string) {
    return this.capsules.alternatives(user, variantNo, slot);
  }

  @Put('capsule/:variantNo/:slot')
  replace(@CurrentUser() user: User, @Param('variantNo', ParseIntPipe) variantNo: number, @Param('slot') slot: string, @Body(new ZodPipe(replaceSchema)) body: { variantId: string }) {
    return this.capsules.place(user, variantNo, body.variantId, slot);
  }

  /** «Добавить в капсулу» на странице товара: место вещи определяет её раздел */
  @Post('capsule/:variantNo/items')
  @HttpCode(200)
  place(@CurrentUser() user: User, @Param('variantNo', ParseIntPipe) variantNo: number, @Body(new ZodPipe(replaceSchema)) body: { variantId: string }) {
    return this.capsules.place(user, variantNo, body.variantId);
  }

  /** Размер обуви со страницы капсулы: сохраняется в анкету, пара встаёт на пустое место */
  @Post('capsule/:variantNo/shoe-size')
  @HttpCode(200)
  shoes(@CurrentUser() user: User, @Param('variantNo', ParseIntPipe) variantNo: number, @Body(new ZodPipe(shoeSchema)) body: { size: (typeof SHOE_SIZES)[number] }) {
    return this.capsules.shoes(user, variantNo, () => this.profiles.update(user, { sizeShoes: body.size }));
  }

  @Post('capsule/:variantNo/:slot/fill')
  @HttpCode(200)
  fill(@CurrentUser() user: User, @Param('variantNo', ParseIntPipe) variantNo: number, @Param('slot') slot: string) {
    return this.capsules.fill(user, variantNo, slot);
  }

  @Post('capsule/:variantNo/:slot/unpin')
  @HttpCode(200)
  unpin(@CurrentUser() user: User, @Param('variantNo', ParseIntPipe) variantNo: number, @Param('slot') slot: string) {
    return this.capsules.unpin(user, variantNo, slot);
  }

  /** Выгрузка своих данных (ст. 14 152-ФЗ) */
  @Get('export')
  async export(@CurrentUser() user: User, @Res({ passthrough: true }) res: Response) {
    res.set({ 'Content-Disposition': `attachment; filename="moi-dannye-${new Date().toISOString().slice(0, 10)}.json"` });
    return this.privacy.export(user.id);
  }

  /** Удаление аккаунта с подтверждением паролем */
  @Post('delete')
  @HttpCode(200)
  async remove(@CurrentUser() user: User, @Body(new ZodPipe(deleteSchema)) body: { password: string }, @Res({ passthrough: true }) res: Response) {
    // Проверка пароля — тяжёлый расчёт, а с чужой сессией здесь можно было бы подбирать пароль
    await this.limits.hit('account-delete', user.id, 5, 900);
    const r = await this.privacy.deleteAccount(user, { password: body.password });
    res.clearCookie('sid', { path: '/' });
    return r;
  }
}

/**
 * Кого в «Пользователях» вправе трогать сотрудник. Владелец площадки — всех, остальные — покупателей и рядовых сотрудников поставщиков:
 * сотрудники площадки и владельцы кабинетов отвечают за деньги, и закрыть им доступ может только владелец площадки.
 */
const within = (admin: User): Prisma.UserWhereInput => ({
  deletedAt: null,
  ...(canAccess(admin.staffRole, 'system') ? {} : { NOT: { OR: [{ role: 'admin' }, { supplierMembers: { some: { role: 'owner' } } }] } }),
});

/** Пользователи в админке (ТЗ §8): поиск, блокировка, выгрузка и удаление ПДн по запросу. */
@Controller('admin/users')
@Roles('admin')
@Area('users')
export class AdminUsersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly privacy: PrivacyService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  async list(@CurrentUser() admin: User, @Query('q') q = '') {
    const term = String(q).trim();
    const rows = await this.prisma.user.findMany({
      where: { deletedAt: null, ...(term ? { OR: [{ email: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] } : {}) },
      include: { _count: { select: { orders: true } }, supplierMembers: { include: { supplier: { select: { id: true, legalName: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const mine = new Set((await this.prisma.user.findMany({ where: { id: { in: rows.map((u) => u.id) }, ...within(admin) }, select: { id: true } })).map((u) => u.id));
    return rows.map((u) => ({
      id: u.id, email: u.email, phone: u.phone, role: u.role, createdAt: u.createdAt, lastActiveAt: u.lastActiveAt, orders: u._count.orders,
      blockedAt: u.blockedAt, blockReason: u.blockReason, suppliers: u.supplierMembers.map((m) => m.supplier),
      self: u.id === admin.id, can: { export: mine.has(u.id), block: mine.has(u.id) && u.id !== admin.id, remove: mine.has(u.id) && u.id !== admin.id, resetCode: Boolean(u.totpEnabledAt) && u.id !== admin.id && canAccess(admin.staffRole, 'system') },
    }));
  }

  private async user(id: string, admin: User) {
    const u = await this.prisma.user.findFirst({ where: { id, deletedAt: null } });
    if (!u) throw new NotFoundException({ message: 'Пользователь не найден' });
    if (!(await this.prisma.user.count({ where: { id, ...within(admin) } }))) {
      throw new ForbiddenException({ message: 'Сотрудников площадки и владельцев кабинетов поставщиков блокирует, выгружает и удаляет только владелец площадки' });
    }
    return u;
  }

  @Post(':id/block')
  @HttpCode(200)
  async block(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(blockSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    const u = await this.user(id, admin);
    if (u.id === admin.id) throw new BadRequestException({ message: 'Нельзя заблокировать себя' });
    const { count } = await keepingOwner(this.prisma, u, (tx) => tx.user.updateMany({ where: { id, blockedAt: null, ...within(admin) }, data: { blockedAt: new Date(), blockReason: body.reason } }));
    if (!count) throw new ConflictException({ message: 'Пользователь уже заблокирован. Обновите страницу.' });
    await this.sessions.destroyAllForUser(id);
    await this.audit.log(admin.id, 'user.block', 'user', id, { reason: body.reason });
    return { ok: true };
  }

  @Post(':id/unblock')
  @HttpCode(200)
  async unblock(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    await this.user(id, admin);
    const { count } = await this.prisma.user.updateMany({ where: { id, blockedAt: { not: null }, ...within(admin) }, data: { blockedAt: null, blockReason: null } });
    if (!count) throw new ConflictException({ message: 'Пользователь уже разблокирован. Обновите страницу.' });
    await this.audit.log(admin.id, 'user.unblock', 'user', id);
    return { ok: true };
  }

  /**
   * Потерян телефон: код выключается, сессии закрываются, дальше — вход с паролем. Кому угодно, а не только сотрудникам: у того,
   * кто раньше работал на площадке или у поставщика, код остаётся, и без телефона он не войдёт и за своими заказами.
   */
  @Post(':id/reset-code')
  @Area('system')
  @HttpCode(200)
  async resetCode(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    await this.auth.resetTwofa(id, admin);
    return { ok: true };
  }

  @Get(':id/export')
  async export(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User, @Res({ passthrough: true }) res: Response) {
    await this.user(id, admin);
    await this.audit.log(admin.id, 'user.export', 'user', id);
    res.set({ 'Content-Disposition': `attachment; filename="pdn-${id}.json"` });
    return this.privacy.export(id);
  }

  @Post(':id/delete')
  @HttpCode(200)
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    const u = await this.user(id, admin);
    if (u.id === admin.id) throw new BadRequestException({ message: 'Нельзя удалить себя' });
    return keepingOwner(this.prisma, u, () => this.privacy.deleteAccount(u, { byAdmin: admin }));
  }
}
