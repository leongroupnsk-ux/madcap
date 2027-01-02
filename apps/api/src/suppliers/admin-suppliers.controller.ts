import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import {
  supplierRequisitesSchema, supplierStatusSchema, supplierTermsSchema, type SupplierRequisitesInput, type SupplierStatusInput, type SupplierTermsInput,
} from '@aesculap/shared';
import type { User } from '@prisma/client';
import { CurrentUser } from '../auth/auth.guard';
import { Area, Roles } from '../auth/roles.guard';
import { ZodPipe } from '../common/zod.pipe';
import { AdminSuppliersService } from './admin-suppliers.service';

/** Поставщики в админке (ТЗ §8): список, карточка, условия, реквизиты, приостановка и блокировка. */
@Controller('admin/suppliers')
@Roles('admin')
@Area('suppliers')
export class AdminSuppliersController {
  constructor(private readonly svc: AdminSuppliersService) {}

  @Get()
  list(@Query('q') q?: string, @Query('filter') filter?: string) {
    return this.svc.list({ q, filter });
  }

  @Get(':id')
  card(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() admin: User) {
    return this.svc.card(id, admin);
  }

  /** Кого и что затронет смена статуса — для окна подтверждения */
  @Get(':id/impact')
  @Area('supplierPause')
  impact(@Param('id', ParseUUIDPipe) id: string) {
    return this.svc.impact(id);
  }

  /** Приостановить и возобновить может поддержка, заблокировать и разблокировать — только владелец: это проверяет сервис по телу запроса */
  @Post(':id/status')
  @HttpCode(200)
  status(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(supplierStatusSchema)) body: SupplierStatusInput, @CurrentUser() admin: User) {
    return this.svc.setStatus(id, body, admin);
  }

  @Put(':id/terms')
  @Area('supplierTerms')
  terms(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(supplierTermsSchema)) body: SupplierTermsInput, @CurrentUser() admin: User) {
    return this.svc.setTerms(id, body, admin);
  }

  @Put(':id/requisites')
  @Area('supplierTerms')
  requisites(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(supplierRequisitesSchema)) body: SupplierRequisitesInput, @CurrentUser() admin: User) {
    return this.svc.setRequisites(id, body, admin);
  }

  @Post(':id/members/:userId/invite')
  @HttpCode(200)
  invite(@Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string, @CurrentUser() admin: User) {
    return this.svc.resendInvite(id, userId, admin);
  }

  /** Сотрудник кабинета потерял телефон с кодами */
  @Post(':id/members/:userId/reset-code')
  @HttpCode(200)
  @Area('supplierTerms')
  resetCode(@Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string, @CurrentUser() admin: User) {
    return this.svc.resetCode(id, userId, admin);
  }
}
