import { Injectable } from '@nestjs/common';
import { DEFAULT_CAPSULE_WEIGHTS, DEFAULT_STOREFRONT, codeRoles, supportContacts, type CapsuleWeights, type PlatformSettings, type SecuritySettings, type StorefrontSettings, type SupportContacts, type SupportSettings } from '@aesculap/shared';
import { config } from '../config';
import { PrismaService } from './prisma.service';

const KEY = 'platform';

/**
 * Настройки платформы из админки (ТЗ §8): комиссия по умолчанию и таймауты. Значения из окружения —
 * только стартовые; кэш на 30 секунд, чтобы фоновые задачи не ходили в базу на каждом шаге.
 */
@Injectable()
export class SettingsService {
  private cache: { value: PlatformSettings; until: number } | null = null;
  private securityCache: { value: SecuritySettings; until: number } | null = null;
  private supportCache: { value: SupportContacts | null; until: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  defaults(): PlatformSettings {
    return { defaultCommissionPct: 10, confirmHours: config.orders.confirmHours, payMinutes: config.orders.payMinutes };
  }

  async get(): Promise<PlatformSettings> {
    if (this.cache && this.cache.until > Date.now()) return this.cache.value;
    const row = await this.prisma.platformSetting.findUnique({ where: { key: KEY } });
    const value = { ...this.defaults(), ...((row?.value as Partial<PlatformSettings> | undefined) ?? {}) };
    this.cache = { value, until: Date.now() + 30_000 };
    return value;
  }

  /** Сбросить кэш (после изменения в обход set — например, в тестах) */
  invalidate() {
    this.cache = null;
    this.securityCache = null;
    this.supportCache = null;
  }

  /**
   * Безопасность админки: кому обязателен код входа. Читается на каждом запросе к админке — поэтому кэш на 30 секунд
   * (в процессе, который сохранил настройку, он сбрасывается сразу). Денежные роли в списке всегда, что бы ни было сохранено.
   */
  async security(): Promise<SecuritySettings> {
    if (this.securityCache && this.securityCache.until > Date.now()) return this.securityCache.value;
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'security' } });
    const v = (row?.value as Partial<SecuritySettings> | undefined) ?? {};
    // Пустой список пишут только демо-данные на машине разработки (prisma/demo.ts): там код не спрашиваем ни у кого. На сервере он ничего не отключает
    const off = !config.isProd && Array.isArray(v.require2faRoles) && !v.require2faRoles.length;
    const value: SecuritySettings = { require2faRoles: off ? [] : codeRoles(v.require2faRoles ?? []) };
    this.securityCache = { value, until: Date.now() + 30_000 };
    return value;
  }

  async setSecurity(value: SecuritySettings, actorId: string) {
    await this.prisma.platformSetting.upsert({ where: { key: 'security' }, update: { value, updatedBy: actorId }, create: { key: 'security', value, updatedBy: actorId } });
    this.securityCache = null;
    return this.security();
  }

  /** Контакты поддержки, как их ввёл владелец: пустое поле — действует значение из окружения (config.support) */
  async supportSettings(): Promise<SupportSettings> {
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'support' } });
    return { email: '', phone: '', hours: '', ...(row?.value as Partial<SupportSettings> | undefined) };
  }

  /**
   * Действующие контакты поддержки для сайта и писем; null — не заданы нигде. Не бросает: без базы сайт и экраны
   * ошибок показывают последние известные контакты или контакты из окружения.
   */
  async support(): Promise<SupportContacts | null> {
    if (this.supportCache && this.supportCache.until > Date.now()) return this.supportCache.value;
    try {
      const value = supportContacts(await this.supportSettings(), config.support);
      this.supportCache = { value, until: Date.now() + 30_000 };
      return value;
    } catch {
      return this.supportCache ? this.supportCache.value : supportContacts(config.support);
    }
  }

  async setSupport(value: SupportSettings, actorId: string) {
    await this.prisma.platformSetting.upsert({ where: { key: 'support' }, update: { value, updatedBy: actorId }, create: { key: 'support', value, updatedBy: actorId } });
    this.supportCache = null;
    return this.supportSettings();
  }

  async set(value: PlatformSettings, actorId: string) {
    await this.prisma.platformSetting.upsert({ where: { key: KEY }, update: { value, updatedBy: actorId }, create: { key: KEY, value, updatedBy: actorId } });
    this.cache = null;
    return this.get();
  }

  /** Настройки витрины (ТЗ §8) — отдельный ключ, без кэша процесса: главная и так кэшируется в Redis */
  async storefront(): Promise<StorefrontSettings> {
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'storefront' } });
    const v = (row?.value as Partial<StorefrontSettings> | undefined) ?? {};
    return { ...DEFAULT_STOREFRONT, ...v, hero: { ...DEFAULT_STOREFRONT.hero, ...v.hero }, premium: { ...DEFAULT_STOREFRONT.premium, ...v.premium }, capsuleOfWeek: { ...DEFAULT_STOREFRONT.capsuleOfWeek, ...v.capsuleOfWeek } };
  }

  async setStorefront(value: StorefrontSettings, actorId: string) {
    await this.prisma.platformSetting.upsert({ where: { key: 'storefront' }, update: { value, updatedBy: actorId }, create: { key: 'storefront', value, updatedBy: actorId } });
    return this.storefront();
  }

  /** Веса подбора капсулы (ТЗ §8) */
  async capsuleWeights(): Promise<CapsuleWeights> {
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'capsule' } });
    return { ...DEFAULT_CAPSULE_WEIGHTS, ...((row?.value as Partial<CapsuleWeights> | undefined) ?? {}) };
  }

  async setCapsuleWeights(value: CapsuleWeights, actorId: string) {
    await this.prisma.platformSetting.upsert({ where: { key: 'capsule' }, update: { value, updatedBy: actorId }, create: { key: 'capsule', value, updatedBy: actorId } });
    return this.capsuleWeights();
  }

  /** Режим выплат: split — сплит ЮKassa; registry — аварийный, платформа платит поставщикам реестром (ТЗ §8) */
  async payoutsMode(): Promise<'split' | 'registry'> {
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'payouts' } });
    return (row?.value as { mode?: 'split' | 'registry' } | undefined)?.mode ?? 'split';
  }

  async setPayoutsMode(mode: 'split' | 'registry', reason: string, actorId: string) {
    const value = { mode, reason, since: new Date().toISOString() };
    await this.prisma.platformSetting.upsert({ where: { key: 'payouts' }, update: { value, updatedBy: actorId }, create: { key: 'payouts', value, updatedBy: actorId } });
    return value;
  }
}
