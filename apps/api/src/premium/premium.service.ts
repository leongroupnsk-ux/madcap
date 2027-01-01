import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  PREMIUM_BUDGETS, PREMIUM_CONTACTS, PREMIUM_LEAD_STATUSES, PREMIUM_TELEGRAM_LINK_DAYS, colorTypeOf, premiumCompleteSchema, premiumLeadNo, premiumWhatsappUrl, formatRub,
  type PremiumAnswers, type PremiumCapsuleRequest, type PremiumLeadInput, type PremiumLeadStatus, type PremiumLeadUpdate,
} from '@aesculap/shared';
import type { Prisma, User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { StaffMailService } from '../common/staff-mail.service';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { SettingsService } from '../common/settings.service';
import { StorageService } from '../common/storage.service';
import { WAITING } from '../common/waiting';
import { config } from '../config';
import { CapsuleService, slotLabel, type Gap, type Profile } from '../me/capsule.service';
import type { Cand } from '../me/capsule-engine';
import { dressAnswer } from '../me/profile.service';
import { shown } from '../promotions/price';
import type { ImageSet } from '../common/image-keys';
import { openPages } from '../storefront/catalog.service';
import { PHOTOS, photosFor, thumbKey } from '../storefront/media-pick';
import { PremiumMessagesService } from './premium-messages.service';

/** Подпись варианта капсулы под заголовком (кадр .Premium-capsule): что в нём, а не общие слова */
const KIND_NOTE = { pair: 'Топ и брюки одной капсулой.', suit: 'Костюм: верх и низ — одно целое.', dress: 'Платье вместо топа и брюк.', part: '' };
/** Чего не хватило: вещь можно подобрать с менеджером */
const GAP_TEXT: Record<Gap, string> = {
  budget: 'Не вошло в бюджет', color: 'В цвете вашей клиники сейчас нет', height: 'Есть ваш размер, но не ваш рост', shoe_size: 'Укажите размер обуви в анкете — подберём', none: 'В вашем размере сейчас нет',
};
const MAX_ALTERNATIVES = 5;

/** «Тёмно-синий» → «Тёмно-синяя капсула», «Графит» → «Капсула «Графит»». */
export function capsuleTitle(color: string | null): string {
  if (!color) return 'Ваша капсула';
  const lower = color.toLowerCase();
  if (/(ый|ий|ой)$/.test(lower)) return `${color.replace(/(ый|ой)$/, 'ая').replace(/ий$/, 'яя')} капсула`;
  return `Капсула «${color}»`;
}

type ItemView = {
  slot: string; slotLabel: string; productId: string; variantId: string; slug: string; title: string; brand: string;
  color: string; colorHex: string; size: string; heightRange: string | null; notes: string[]; price: number; oldPrice: number | null; image: string | null; imageSet: ImageSet | null;
};

/**
 * Премиальный подбор (/premium): капсула только из товаров премиум-коллекции, считается по ответам анкеты
 * без записи в базу (гость проходит анкету без регистрации). Оплаты онлайн нет — заявка менеджеру.
 */
@Injectable()
export class PremiumService {
  private readonly logger = new Logger('Premium');

  constructor(
    private readonly prisma: PrismaService,
    private readonly capsules: CapsuleService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
    private readonly audit: AuditService,
    private readonly mail: MailTemplatesService,
    private readonly messages: PremiumMessagesService,
    private readonly staff: StaffMailService,
  ) {}

  /** Какие способы связи доступны в форме заявки: Telegram — только с подключённым ботом */
  contactOptions() {
    return { telegram: this.messages.telegramAvailable };
  }

  // ─── ответы анкеты вошедшего покупателя ──────────────────────────────

  async answers(user: User) {
    const row = await this.prisma.premiumAnswers.findUnique({ where: { userId: user.id } });
    return { userId: user.id, answers: (row?.answers ?? {}) as PremiumAnswers, completed: Boolean(row?.completedAt) };
  }

  /** Частичное сохранение — каждый шаг анкеты сразу, как в обычной анкете. */
  async saveAnswers(user: User, patch: PremiumAnswers, complete = false) {
    const cur = await this.answers(user);
    const answers = { ...cur.answers, ...patch };
    if ('dressCode' in patch || 'dressColorIds' in patch) Object.assign(answers, await dressAnswer(this.prisma, answers));
    if (complete) this.requireComplete(answers);
    await this.prisma.premiumAnswers.upsert({
      where: { userId: user.id },
      update: { answers: answers as Prisma.InputJsonValue, ...(complete ? { completedAt: new Date() } : {}) },
      create: { userId: user.id, answers: answers as Prisma.InputJsonValue, completedAt: complete ? new Date() : null },
    });
    return this.answers(user);
  }

  private requireComplete(a: PremiumAnswers) {
    if (!premiumCompleteSchema.safeParse(a).success) throw new BadRequestException({ message: 'Сначала пройдите анкету: пол, рост и размер, место работы и бюджет' });
  }

  // ─── расчёт капсулы ──────────────────────────────────────────────────

  /** Профиль для подбора из ответов анкеты: специальности — все специальности выбранных групп. */
  private async profileOf(a: PremiumAnswers): Promise<Profile> {
    const groupIds = a.specialtyGroupIds ?? [];
    const specs = groupIds.length ? await this.prisma.specialty.findMany({ where: { groupId: { in: groupIds } }, select: { id: true } }) : [];
    const now = new Date();
    return {
      userId: 'premium', gender: a.gender ?? null, name: a.name ?? null, age: a.age ?? null, heightCm: a.heightCm ?? null, weightKg: a.weightKg ?? null,
      sizeTop: a.sizeTop ?? null, sizeBottom: a.sizeBottom ?? null, sizeShoes: a.sizeShoes ?? null, bodyType: null,
      skinTone: a.skinTone ?? null, hair: a.hair ?? null, eyes: a.eyes ?? null, colorType: colorTypeOf(a.skinTone, a.hair),
      ...(await dressAnswer(this.prisma, a)), budgetRange: null, completenessPct: 100, quizStartedAt: now, quizCompletedAt: now, updatedAt: now,
      specialties: specs.map((s) => ({ specialtyId: s.id })),
    };
  }

  /**
   * Капсула по ответам: вариант 1–3 и замены гостя (слот → вариант товара).
   * Замена принимается, только если вещь премиальная, в наличии и подходит по размеру, ростовке и дресс-коду.
   */
  async capsule(req: PremiumCapsuleRequest) {
    const a = req.answers;
    this.requireComplete(a);
    const p = await this.profileOf(a);
    const budgetMax = PREMIUM_BUDGETS.find((b) => b.id === a.budgetRange)?.max ?? null;
    const budget = budgetMax ? budgetMax * 100 : null;
    const chosen = Object.values(req.overrides);
    const r = await this.capsules.computeWith(p, await this.settings.capsuleWeights(), { premium: true, budgetMax }, req.variantNo, chosen);
    const empty = { variantNo: 1, variants: 0, title: 'Ваша капсула', note: '', size: a.sizeTop ?? null, items: [] as (ItemView & { alternatives: ItemView[] })[], gaps: [] as { slot: string; slotLabel: string; reason: Gap; text: string }[], count: 0, total: 0, budget, overBudget: false, explanations: [] as string[] };
    if (!r) return empty;

    const { result, alternatives } = r;
    const ids = [...new Set([...result.items, ...[...alternatives.values()].flat()].map((c) => c.variantId))];
    const rows = await this.prisma.productVariant.findMany({ where: { id: { in: ids } }, include: { color: true, product: { include: { brand: true, media: PHOTOS, category: { select: { slug: true } } } } } });
    const byId = new Map(rows.map((x) => [x.id, x]));
    const view = (c: Cand): ItemView[] => {
      const v = byId.get(c.variantId);
      if (!v) return [];
      const photo = photosFor(v.product.media, v.colorId)[0];
      return [{
        slot: c.slot, slotLabel: slotLabel(c.slot, v.product.category.slug), productId: v.productId, variantId: v.id, slug: v.product.slug, title: v.product.title, brand: v.product.brand.name,
        color: v.color.name, colorHex: v.color.hex, size: v.size, heightRange: v.heightRange, notes: r.notes(c), ...shown(v), image: this.storage.publicUrl(thumbKey(photo)), imageSet: this.storage.cardSet(photo?.storageKey),
      }];
    };
    const items = result.items.flatMap((c) => view(c).map((v) => ({ ...v, alternatives: (alternatives.get(c.slot) ?? []).slice(0, MAX_ALTERNATIVES).flatMap(view) })));
    return {
      variantNo: r.variantNo, variants: r.variants, title: capsuleTitle(result.mainColor?.name ?? null), note: result.kind === 'pair' && result.items.some((c) => c.skirt) ? 'Топ и юбка одной капсулой.' : result.kind ? KIND_NOTE[result.kind] : '', size: a.sizeTop ?? null,
      items, gaps: result.gaps.map((g) => ({ slot: g.slot, slotLabel: slotLabel(g.slot), reason: g.reason, text: GAP_TEXT[g.reason] })),
      count: items.length, total: result.total, budget, overBudget: result.overBudget, explanations: result.explanations,
    };
  }

  // ─── заявка ──────────────────────────────────────────────────────────

  async createLead(input: PremiumLeadInput, ip: string, user: User | null) {
    if (input.contact === 'telegram' && !this.messages.telegramAvailable) {
      throw new BadRequestException({ message: 'Telegram сейчас недоступен — выберите телефон или WhatsApp', errors: { contact: 'Telegram недоступен' } });
    }
    await this.limits.hit('premium-lead', ip, 5, 3600);
    const cap = await this.capsule({ answers: input.answers, variantNo: input.variantNo, overrides: input.overrides });
    if (!cap.items.length) throw new BadRequestException({ message: 'Капсула пуста — заявку оформить нельзя' });
    // Снимок без альтернатив: менеджеру нужен состав, цены и сумма на момент заявки
    const snapshot = {
      variantNo: cap.variantNo, title: cap.title, size: cap.size, total: cap.total, budget: cap.budget,
      items: cap.items.map(({ alternatives: _a, image: _i, ...it }) => it),
    };
    const lead = await this.prisma.premiumLead.create({
      data: {
        userId: user?.id ?? null, name: input.name, phone: input.phone, contact: input.contact, ip,
        capsule: snapshot as unknown as Prisma.InputJsonValue, answers: input.answers as Prisma.InputJsonValue,
      },
    });
    await this.audit.log(user?.id ?? null, 'premium.lead.create', 'premium_lead', lead.id, { items: snapshot.items.length, total: snapshot.total });
    // Telegram: одноразовая ссылка на бота — на экране подтверждения и в письме (если есть аккаунт с email)
    const tg = input.contact === 'telegram' ? await this.messages.issueLink(lead.id) : null;
    if (tg && user && !user.deletedAt) {
      await this.mail.later('premium.lead_telegram', user.email, { name: input.name, 'lead.no': premiumLeadNo(lead.no), telegramUrl: tg.url, days: String(PREMIUM_TELEGRAM_LINK_DAYS) });
    }
    const lines = snapshot.items.map((i) => `• ${i.slotLabel}: ${i.title} (${i.brand}), ${i.color}, ${[i.size, i.heightRange].filter(Boolean).join(' / ')} — ${formatRub(i.price)}${i.notes.length ? ` (${i.notes.join('; ')})` : ''}`);
    await this.staff.send('premium', 'premium.lead_manager', {
      'lead.name': `${input.name} (заявка ${premiumLeadNo(lead.no)})`,
      'lead.phone': input.phone,
      'lead.contact': PREMIUM_CONTACTS[input.contact],
      capsule: `${snapshot.title}, вариант ${snapshot.variantNo}${snapshot.size ? `, размер ${snapshot.size}` : ''}`,
      items: lines.join('\n'),
      total: formatRub(snapshot.total),
      adminUrl: `${config.webOrigin}/admin/premium/${lead.id}`,
    }, { title: `Новая премиум-заявка ${premiumLeadNo(lead.no)}`, body: 'Контакты и состав капсулы — в заявке.', link: `/admin/premium/${lead.id}` });
    return { id: lead.id, no: lead.no, ok: true, telegramUrl: tg?.url ?? null };
  }

  // ─── админка ─────────────────────────────────────────────────────────

  async list(status?: string) {
    // «Ждут ответа» — то же условие, что у счётчика в меню: новые и те, где клиент написал
    const where = status === 'waiting' ? WAITING.lead : status && Object.hasOwn(PREMIUM_LEAD_STATUSES, status) ? { status: status as PremiumLeadStatus } : {};
    const [rows, counts, unreadTotal, waiting] = await Promise.all([
      this.prisma.premiumLead.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 }),
      this.prisma.premiumLead.groupBy({ by: ['status'], _count: true }),
      this.messages.unreadTotal(),
      this.prisma.premiumLead.count({ where: WAITING.lead }),
    ]);
    const unread = await this.messages.unreadByLead(rows.map((l) => l.id));
    return {
      counts: { ...Object.fromEntries(counts.map((c) => [c.status, c._count])), waiting },
      unreadTotal,
      items: rows.map((l) => {
        const cap = l.capsule as { total?: number; items?: unknown[]; title?: string };
        return {
          id: l.id, no: l.no, name: l.name, phone: l.phone, contact: l.contact, status: l.status, title: cap.title ?? '', total: cap.total ?? 0, count: cap.items?.length ?? 0,
          telegramLinked: Boolean(l.telegramChatId), unread: unread.get(l.id) ?? 0, createdAt: l.createdAt,
        };
      }),
    };
  }

  async view(id: string) {
    const l = await this.prisma.premiumLead.findUnique({ where: { id }, include: { user: { select: { email: true } }, order: { select: { number: true, status: true, total: true, paymentStatus: true } } } });
    if (!l) throw new NotFoundException();
    const a = l.answers as PremiumAnswers;
    const dress = a.dressColorIds?.length ? await this.prisma.color.findMany({ where: { id: { in: a.dressColorIds } }, select: { name: true }, orderBy: { name: 'asc' } }) : [];
    const capsule = l.capsule as { items?: { slug?: string }[] };
    const items = capsule.items ?? [];
    const open = await openPages(this.prisma, items.map((i) => i.slug));
    const groups = a.specialtyGroupIds?.length ? await this.prisma.specialtyGroup.findMany({ where: { id: { in: a.specialtyGroupIds } } }) : [];
    return {
      id: l.id, no: l.no, name: l.name, phone: l.phone, contact: l.contact, status: l.status, managerComment: l.managerComment, createdAt: l.createdAt, updatedAt: l.updatedAt,
      telegram: this.messages.telegramInfo(l), whatsappUrl: premiumWhatsappUrl(l.phone, l.name, l.no, config.brandName), messages: await this.messages.thread(l.id),
      userEmail: l.user?.email ?? null, capsule: { ...capsule, items: items.map((i) => ({ ...i, onSite: open.has(i.slug ?? '') })) }, answers: a, dressColors: dress.map((c) => c.name), workplaces: groups.map((g) => g.name),
      order: l.order ? { number: l.order.number, status: l.order.status, total: l.order.total } : null,
      budgetLabel: PREMIUM_BUDGETS.find((b) => b.id === a.budgetRange)?.label ?? null,
    };
  }

  async update(id: string, input: PremiumLeadUpdate, staff: User) {
    const l = await this.prisma.premiumLead.findUnique({ where: { id } });
    if (!l) throw new NotFoundException();
    await this.prisma.premiumLead.update({ where: { id }, data: { status: input.status, managerComment: input.managerComment || null } });
    await this.audit.log(staff.id, 'premium.lead.update', 'premium_lead', id, { from: l.status, to: input.status, comment: Boolean(input.managerComment) });
    return this.view(id);
  }
}
