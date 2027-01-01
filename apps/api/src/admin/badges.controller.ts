import { Controller, Get, Query } from '@nestjs/common';
import type { User } from '@prisma/client';
import { CurrentUser } from '../auth/auth.guard';
import { Roles } from '../auth/roles.guard';
import { QueuesService } from './queues.service';

/** Счётчики в меню. Раздела (@Area) здесь нет намеренно: меню есть у каждого сотрудника, а чужие счётчики не отдаёт сервис */
@Controller('admin/badges')
@Roles('admin')
export class BadgesController {
  constructor(private readonly queues: QueuesService) {}

  @Get()
  get(@CurrentUser() user: User, @Query('fresh') fresh?: string) {
    return this.queues.badges(user, fresh === '1');
  }
}
