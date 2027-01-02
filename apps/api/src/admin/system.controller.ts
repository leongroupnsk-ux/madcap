import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { STAFF_ROLES, platformSettingsSchema, securitySettingsSchema, staffInviteSchema, supportSettingsSchema, type PlatformSettings, type SecuritySettings, type StaffRoleId, type SupportSettings } from '@aesculap/shared';
import type { Prisma, User } from '@prisma/client';
import { accessOpen } from '../auth/access';
import { CurrentUser } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { keepingOwner } from '../auth/platform-owner';
import { Area, Roles } from '../auth/roles.guard';
import { SessionService } from '../auth/session.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { SettingsService } from '../common/settings.service';
import { ZodPipe } from '../common/zod.pipe';
import { config } from '../config';

const roleSchema = staffInviteSchema.pick({ staffRole: true });

/** Сотрудники, журнал действий и настройки платформы (ТЗ §8) — только владелец. */
@Controller('admin/system')
@Roles('admin')
@Area('system')
export class SystemController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  @Get('staff')
  async staff(@CurrentUser() admin: User) {
    const rows = await this.prisma.user.findMany({ where: { role: 'admin', deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return rows.map((u) => ({
      id: u.id, email: u.email, staffRole: u.staffRole ?? 'owner', activated: accessOpen(u), lastActiveAt: u.lastActiveAt, blocked: Boolean(u.blockedAt), twoFactor: Boolean(u.totpEnabledAt),
      canResetCode: Boolean(u.totpEnabledAt) && u.id !== admin.id,
    }));
  }

  @Post('staff')
  async invite(@Body(new ZodPipe(staffInviteSchema)) body: { email: string; staffRole: StaffRoleId }, @CurrentUser() admin: User) {
    const existing = await this.prisma.user.findUnique({ where: { email: body.email }, include: { _count: { select: { supplierMembers: true } } } });
    // Сотрудник поставщика бывает и с ролью покупателя: приглашение закрыло бы ему кабинет до нового пароля
    if (existing && (existing.role !== 'buyer' || existing._count.supplierMembers)) throw new ConflictException({ message: 'Этот email уже у сотрудника или поставщика', errors: { email: 'Уже используется' } });
    if (existing && (await this.prisma.order.count({ where: { userId: existing.id } }))) {
      throw new ConflictException({ message: 'У покупателя с этим email есть заказы — для админки заведите отдельный рабочий email', errors: { email: 'Есть заказы' } });
    }
    const user = await this.prisma.$transaction(async (tx) => {
      const u = await this.auth.accountForAccess(tx, body.email, 'admin');
      return tx.user.update({ where: { id: u.id }, data: { role: 'admin', staffRole: body.staffRole } });
    });
    await this.auth.sendStaffInvite(user, STAFF_ROLES[body.staffRole]);
    await this.audit.log(admin.id, 'staff.invite', 'user', user.id, { email: body.email, staffRole: body.staffRole });
    return this.staff(admin);
  }

  private async other(id: string, admin: User) {
    if (id === admin.id) throw new BadRequestException({ message: 'Свою роль меняет другой владелец' });
    const u = await this.prisma.user.findFirst({ where: { id, role: 'admin', deletedAt: null } });
    if (!u) throw new NotFoundException();
    return u;
  }

  @Put('staff/:id')
  async setRole(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(roleSchema)) body: { staffRole: StaffRoleId }, @CurrentUser() admin: User) {
    const u = await this.other(id, admin);
    const save = (tx: Prisma.TransactionClient) => tx.user.update({ where: { id }, data: { staffRole: body.staffRole } });
    await (body.staffRole === 'owner' ? save(this.prisma) : keepingOwner(this.prisma, u, save));
    await this.audit.log(admin.id, 'staff.role', 'user', id, { from: u.staffRole ?? 'owner', to: body.staffRole });
    return this.staff(admin);
  }

  /** Отзыв доступа: сотрудник становится обычным покупателем, сессии закрываются */
  @Post('staff/:id/revoke')
  @HttpCode(200)
  async revoke(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    const u = await this.other(id, admin);
    await keepingOwner(this.prisma, u, (tx) => tx.user.update({ where: { id }, data: { role: 'buyer', staffRole: null } }));
    // Пригласят снова — выключенные когда-то сигналы не должны молча остаться выключенными
    await this.prisma.staffNotificationSetting.deleteMany({ where: { userId: id } });
    await this.sessions.destroyAllForUser(id);
    await this.audit.log(admin.id, 'staff.revoke', 'user', id, { email: u.email });
    return this.staff(admin);
  }

  /** Сотрудник потерял телефон: код выключается, сессии закрываются. Дальше — вход с паролем и новая настройка кода */
  @Post('staff/:id/reset-code')
  @HttpCode(200)
  async resetCode(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    if (!(await this.prisma.user.count({ where: { id, role: 'admin' } }))) throw new NotFoundException({ message: 'Сотрудник не найден' });
    await this.auth.resetTwofa(id, admin);
    return this.staff(admin);
  }

  /** Журнал действий (ТЗ §8): фильтры по действию, сущности, сотруднику и дате */
  @Get('audit')
  async auditLog(@Query('action') action?: string, @Query('actor') actor?: string, @Query('entityId') entityId?: string, @Query('before') before?: string) {
    const where: Prisma.AuditLogWhereInput = {
      ...(action ? { action: { startsWith: action } } : {}),
      ...(entityId ? { entityId } : {}),
      ...(actor ? { actor: { email: { contains: actor, mode: 'insensitive' } } } : {}),
      ...(before && !Number.isNaN(Date.parse(before)) ? { at: { lt: new Date(before) } } : {}),
    };
    const rows = await this.prisma.auditLog.findMany({ where, include: { actor: { select: { email: true } } }, orderBy: { at: 'desc' }, take: 100 });
    return rows.map((r) => ({ id: r.id, at: r.at, actor: r.actor?.email ?? 'система', action: r.action, entity: r.entity, entityId: r.entityId, data: r.data }));
  }

  @Get('settings')
  getSettings() {
    return this.settings.get();
  }

  @Put('settings')
  async saveSettings(@Body(new ZodPipe(platformSettingsSchema)) body: PlatformSettings, @CurrentUser() admin: User) {
    const before = await this.settings.get();
    const after = await this.settings.set(body, admin.id);
    await this.audit.log(admin.id, 'settings.update', 'platform', undefined, { before, after } as unknown as Prisma.InputJsonValue);
    return after;
  }

  /** Контакты поддержки: сюда приходят ответы покупателей на письма, поэтому меняет их только владелец. defaults — значения из окружения */
  @Get('settings/support')
  async getSupport() {
    return { value: await this.settings.supportSettings(), defaults: config.support };
  }

  @Put('settings/support')
  async saveSupport(@Body(new ZodPipe(supportSettingsSchema)) body: SupportSettings, @CurrentUser() admin: User) {
    const before = await this.settings.supportSettings();
    const after = await this.settings.setSupport(body, admin.id);
    await this.audit.log(admin.id, 'settings.support', 'platform', undefined, { before, after });
    return { value: after, defaults: config.support };
  }

  /** Безопасность: роли, которым обязателен код входа (владельцу и тем, кто работает с деньгами, — всегда) */
  @Get('settings/security')
  getSecurity() {
    return this.settings.security();
  }

  @Put('settings/security')
  async saveSecurity(@Body(new ZodPipe(securitySettingsSchema)) body: SecuritySettings, @CurrentUser() admin: User) {
    const before = await this.settings.security();
    const after = await this.settings.setSecurity(body, admin.id);
    await this.audit.log(admin.id, 'settings.security', 'platform', undefined, { before, after } as unknown as Prisma.InputJsonValue);
    return after;
  }
}
