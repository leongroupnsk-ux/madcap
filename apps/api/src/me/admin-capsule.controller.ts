import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { capsuleTrySchema, capsuleWeightsSchema, type CapsuleTry, type CapsuleWeights } from '@aesculap/shared';
import type { User } from '@prisma/client';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { SettingsService } from '../common/settings.service';
import { ZodPipe } from '../common/zod.pipe';
import { CapsuleCoverageService } from './capsule-coverage.service';
import { CapsuleService, type Profile } from './capsule.service';
import { dressAnswer } from './profile.service';

/** Подбор (ТЗ §8): веса скоринга и пробный прогон анкеты без сохранения. */
@Controller('admin/capsule')
@Roles('admin')
@Area('catalog')
export class AdminCapsuleController {
  constructor(
    private readonly capsule: CapsuleService,
    private readonly coverage: CapsuleCoverageService,
    private readonly settings: SettingsService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('weights')
  weights() {
    return this.settings.capsuleWeights();
  }

  @Put('weights')
  async setWeights(@Body(new ZodPipe(capsuleWeightsSchema)) body: CapsuleWeights, @CurrentUser() admin: User) {
    const r = await this.settings.setCapsuleWeights(body, admin.id);
    await this.audit.log(admin.id, 'capsule.weights', 'setting', 'capsule', body);
    return r;
  }

  /** Каких вещей не хватает каталогу и скольким покупателям */
  @Get('coverage')
  gaps() {
    return this.coverage.report();
  }

  @Post('try')
  @HttpCode(200)
  async try(@Body(new ZodPipe(capsuleTrySchema)) body: CapsuleTry) {
    const started = Date.now();
    const { specialtyIds, weights, dressCode, dressColorIds, ...rest } = body;
    const p = {
      userId: '', name: null, age: null, weightKg: null, bodyType: null, skinTone: null, hair: null, eyes: null,
      completenessPct: 100, quizCompletedAt: new Date(), updatedAt: new Date(),
      sizeBottom: null, sizeShoes: null, colorType: null, budgetRange: null,
      ...rest,
      ...(await dressAnswer(this.prisma, { dressCode, dressColorIds })),
      specialties: specialtyIds.map((specialtyId) => ({ specialtyId })),
    } as Profile;
    const variants = await this.capsule.compute(p, weights ?? (await this.settings.capsuleWeights()));
    const brands = new Map((await this.prisma.product.findMany({ where: { id: { in: variants.flatMap((v) => v.items.map((i) => i.productId)) } }, select: { id: true, brand: { select: { name: true } } } })).map((x) => [x.id, x.brand.name]));
    return {
      ms: Date.now() - started,
      variants: variants.map((v, i) => ({
        variantNo: i + 1, total: v.total, overBudget: v.overBudget, explanations: v.explanations, gaps: v.gaps,
        items: v.items.map((c) => ({ slot: c.slot, title: c.title, brand: brands.get(c.productId) ?? null, color: c.colorName, size: c.size, heightRange: c.heightRange, near: c.gap !== 0, price: c.price, score: Math.round(c.score * 10) / 10 })),
      })),
    };
  }
}
