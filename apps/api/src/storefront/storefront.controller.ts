import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { User } from '@prisma/client';
import type { Request } from 'express';
import { articleSaveSchema, collectionSaveSchema, contentQuerySchema, rejectSchema, type ArticleSaveInput, type CollectionSaveInput, type ContentQuery } from '@aesculap/shared';
import { ProductStatsService } from '../analytics/product-stats.service';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { SessionService } from '../auth/session.service';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { uploadLimits } from '../common/upload';
import { ZodPipe } from '../common/zod.pipe';
import { CurrentSupplier, SupplierAccess, type SupplierContext } from '../suppliers/supplier.guard';
import { CapsuleService } from '../me/capsule.service';
import { isUuid, type CatalogQuery } from './catalog-query';
import { CatalogService, type FitContext } from './catalog.service';
import { ContentService } from './content.service';

/** Публичная витрина: без авторизации (ТЗ §4). */
@Controller()
export class StorefrontController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly content: ContentService,
    private readonly sessions: SessionService,
    private readonly capsules: CapsuleService,
    private readonly prisma: PrismaService,
    private readonly limits: RateLimitService,
    private readonly stats: ProductStatsService,
  ) {}

  /** Если покупатель вошёл и прошёл анкету — витрина отмечает подходящие товары. */
  private async fit(req: Request): Promise<FitContext | null> {
    const s = await this.sessions.resolve(req).catch(() => null);
    if (!s) return null;
    const ctx = await this.capsules.fitContext(s.user.id);
    if (!ctx) return null;
    return { gender: ctx.profile.gender, heightCm: ctx.heightCm, heightRange: ctx.heightRange, specialtyIds: ctx.profile.specialties.map((x) => x.specialtyId), sizeFor: ctx.sizeFor };
  }

  @Get('catalog/home')
  async home(@Req() req: Request) {
    return this.catalog.home(await this.fit(req));
  }

  /** Меню категорий в шапке (ТЗ §8 «Витрина») */
  @Get('catalog/menu')
  menu() {
    return this.catalog.menu();
  }

  @Get('catalog/categories')
  categories() {
    return this.catalog.categories();
  }

  @Get('catalog/products')
  async list(@Query() q: CatalogQuery, @Req() req: Request) {
    if (q.q) await this.searchLimit(req);
    return this.catalog.list(q, await this.fit(req));
  }

  @Get('catalog/products/:slug')
  async product(@Param('slug') slug: string, @Req() req: Request) {
    const p = await this.catalog.product(slug, await this.fit(req));
    // Счётчик просмотров для аналитики поставщика. Страницу запрашивает сервер Next.js — настоящий User-Agent
    // браузера он передаёт в X-Client-UA (lib/server-api.ts); запрос из браузера напрямую — свой User-Agent.
    const ua = (req.headers['x-client-ua'] as string | undefined) ?? req.headers['user-agent'];
    // Раскупленный не считаем: купить его нельзя, и такие просмотры занижали бы конверсию, хотя дело не в карточке
    if (!p.soldOut) void this.stats.viewOnce(p.id, { sid: req.cookies?.sid, ip: req.ip, ua: ua?.slice(0, 400) });
    return p;
  }

  /**
   * Расчёт доставки на странице товара (подгружается браузером после отрисовки). Город:
   * выбранный в карточке (picked=1) → первый сохранённый адрес вошедшего → запомненный в браузере → Москва.
   * Публичный, лимит — 120 запросов за 10 минут с IP; тарифы кэшируются на час.
   */
  @Get('catalog/products/:slug/delivery')
  async delivery(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Query('variantId') variantId?: string,
    @Query('cityCode') cityCode?: string,
    @Query('city') cityName?: string,
    @Query('picked') picked?: string,
  ) {
    await this.limits.hit('pdp-delivery', req.ip ?? 'unknown', 120, 600);
    const code = /^\d{1,7}$/.test(cityCode ?? '') && Number(cityCode) > 0 ? Number(cityCode) : null;
    const name = typeof cityName === 'string' && cityName.trim() ? cityName.trim().slice(0, 60) : null;
    let city: { code: number; name: string; source: 'picked' | 'address' | 'stored' | 'default' } | null = code && name && picked === '1' ? { code, name, source: 'picked' } : null;
    if (!city) {
      const s = await this.sessions.resolve(req).catch(() => null);
      const addr = s && (await this.prisma.address.findFirst({ where: { userId: s.user.id }, orderBy: { createdAt: 'desc' }, select: { cityCode: true, city: true } }));
      if (addr) city = { code: addr.cityCode, name: addr.city, source: 'address' };
    }
    city ??= code && name ? { code, name, source: 'stored' } : { code: 44, name: 'Москва', source: 'default' };
    const vid = typeof variantId === 'string' && isUuid(variantId) ? variantId : undefined;
    return { city, ...(await this.catalog.deliveryEstimate(slug, vid, city.code)) };
  }

  /** Одобренные отзывы товара: сводка и страница списка */
  @Get('catalog/products/:slug/reviews')
  reviews(@Param('slug') slug: string, @Query('page') page?: string) {
    return this.catalog.reviews(slug, page);
  }

  @Get('catalog/suggest')
  async suggest(@Query('q') q: unknown, @Req() req: Request) {
    await this.searchLimit(req);
    return this.catalog.suggest(typeof q === 'string' ? q.slice(0, 100) : '');
  }

  /**
   * Поиск — самый дорогой публичный запрос (словарь опечаток, триграммы). 240 в минуту с адреса: подсказки идут
   * по мере набора, а из одной клиники за общим адресом ищут сразу несколько человек.
   */
  private searchLimit(req: Request) {
    return this.limits.hit('search', req.ip ?? 'unknown', 240, 60);
  }

  @Get('catalog/variants')
  variants(@Query('ids') ids: unknown) {
    return this.catalog.variants(typeof ids === 'string' ? ids.split(',').filter(isUuid) : []);
  }

  @Get('catalog/sitemap')
  sitemap() {
    return this.catalog.sitemap();
  }

  @Get('journal')
  journal() {
    return this.content.journal();
  }

  @Get('journal/articles/:slug')
  article(@Param('slug') slug: string) {
    return this.content.article(slug);
  }

  @Get('journal/collections/:slug')
  collection(@Param('slug') slug: string) {
    return this.content.collection(slug);
  }
}

/** Контент поставщика (ТЗ §7.6). */
@Controller('supplier/content')
@SupplierAccess('owner', 'catalog')
export class SupplierContentController {
  constructor(private readonly content: ContentService) {}

  @Get()
  list(@CurrentSupplier() ctx: SupplierContext) {
    return this.content.supplierList(ctx.supplier.id);
  }

  @Post('image')
  @UseInterceptors(FileInterceptor('file', uploadLimits(10 * 1048576)))
  image(@UploadedFile() file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException({ message: 'Выберите файл' });
    return this.content.uploadImage(file);
  }

  @Get('articles/:id')
  getArticle(@Param('id', ParseUUIDPipe) id: string, @CurrentSupplier() ctx: SupplierContext) {
    return this.content.getArticle(ctx.supplier.id, id);
  }

  @Post('articles')
  createArticle(@Body(new ZodPipe(articleSaveSchema)) body: ArticleSaveInput, @CurrentSupplier() ctx: SupplierContext, @CurrentUser() user: User) {
    return this.content.saveArticle(ctx.supplier.id, null, body, user);
  }

  @Put('articles/:id')
  saveArticle(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(articleSaveSchema)) body: ArticleSaveInput, @CurrentSupplier() ctx: SupplierContext, @CurrentUser() user: User) {
    return this.content.saveArticle(ctx.supplier.id, id, body, user);
  }

  @Get('collections/:id')
  getCollection(@Param('id', ParseUUIDPipe) id: string, @CurrentSupplier() ctx: SupplierContext) {
    return this.content.getCollection(ctx.supplier.id, id);
  }

  @Post('collections')
  createCollection(@Body(new ZodPipe(collectionSaveSchema)) body: CollectionSaveInput, @CurrentSupplier() ctx: SupplierContext, @CurrentUser() user: User) {
    return this.content.saveCollection(ctx.supplier.id, null, body, user);
  }

  @Put('collections/:id')
  saveCollection(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(collectionSaveSchema)) body: CollectionSaveInput, @CurrentSupplier() ctx: SupplierContext, @CurrentUser() user: User) {
    return this.content.saveCollection(ctx.supplier.id, id, body, user);
  }

  @Post(':kind/:id/submit')
  @HttpCode(204)
  submit(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @CurrentSupplier() ctx: SupplierContext, @CurrentUser() user: User) {
    return this.content.submit(ctx.supplier, kindOf(kind), id, user);
  }

  @Delete(':kind/:id')
  @HttpCode(204)
  remove(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @CurrentSupplier() ctx: SupplierContext) {
    return this.content.remove(ctx.supplier.id, kindOf(kind), id);
  }
}

/** Журнал редакции площадки (ТЗ §8: «статьи редакции»): те же материалы, автор — площадка, публикация без модерации */
@Controller('admin/editorial')
@Roles('admin')
@Area('editorial')
export class AdminEditorialController {
  constructor(private readonly content: ContentService) {}

  @Get()
  list() {
    return this.content.supplierList(null);
  }

  @Post('image')
  @UseInterceptors(FileInterceptor('file', uploadLimits(10 * 1048576)))
  image(@UploadedFile() file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException({ message: 'Выберите файл' });
    return this.content.uploadImage(file);
  }

  @Get('articles/:id')
  getArticle(@Param('id', ParseUUIDPipe) id: string) {
    return this.content.getArticle(null, id);
  }

  @Post('articles')
  createArticle(@Body(new ZodPipe(articleSaveSchema)) body: ArticleSaveInput, @CurrentUser() user: User) {
    return this.content.saveArticle(null, null, body, user);
  }

  @Put('articles/:id')
  saveArticle(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(articleSaveSchema)) body: ArticleSaveInput, @CurrentUser() user: User) {
    return this.content.saveArticle(null, id, body, user);
  }

  @Get('collections/:id')
  getCollection(@Param('id', ParseUUIDPipe) id: string) {
    return this.content.getCollection(null, id);
  }

  @Post('collections')
  createCollection(@Body(new ZodPipe(collectionSaveSchema)) body: CollectionSaveInput, @CurrentUser() user: User) {
    return this.content.saveCollection(null, null, body, user);
  }

  @Put('collections/:id')
  saveCollection(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(collectionSaveSchema)) body: CollectionSaveInput, @CurrentUser() user: User) {
    return this.content.saveCollection(null, id, body, user);
  }

  @Post(':kind/:id/publish')
  @HttpCode(200)
  publish(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.content.publishEditorial(kindOf(kind), id, true, user);
  }

  @Post(':kind/:id/unpublish')
  @HttpCode(200)
  unpublish(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return this.content.publishEditorial(kindOf(kind), id, false, user);
  }

  @Delete(':kind/:id')
  @HttpCode(204)
  remove(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.content.remove(null, kindOf(kind), id);
  }
}

@Controller('admin/content')
@Roles('admin')
@Area('moderation')
export class AdminContentController {
  constructor(private readonly content: ContentService) {}

  @Get()
  queue(@Query(new ZodPipe(contentQuerySchema)) query: ContentQuery) {
    return this.content.queue(query);
  }

  @Get(':kind/:id')
  preview(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.content.adminPreview(kindOf(kind), id);
  }

  @Post(':kind/:id/approve')
  @HttpCode(204)
  approve(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.content.decide(kindOf(kind), id, true, null, admin);
  }

  @Post(':kind/:id/reject')
  @HttpCode(204)
  reject(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(rejectSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    return this.content.decide(kindOf(kind), id, false, body.reason, admin);
  }

  @Post(':kind/:id/takedown')
  @HttpCode(204)
  takedown(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(rejectSchema)) body: { reason: string }, @CurrentUser() admin: User) {
    return this.content.takedown(kindOf(kind), id, body.reason, admin);
  }
}

function kindOf(kind: string): 'article' | 'collection' {
  if (kind === 'articles' || kind === 'article') return 'article';
  if (kind === 'collections' || kind === 'collection') return 'collection';
  throw new BadRequestException({ message: 'Неизвестный тип материала' });
}
