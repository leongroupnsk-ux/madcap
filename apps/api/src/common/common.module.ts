import { Global, Module } from '@nestjs/common';
import { AlertService } from './alert.service';
import { SettingsService } from './settings.service';
import { AuditService } from './audit.service';
import { CaptchaService } from './captcha.service';
import { FilesController } from './files.controller';
import { LegalService } from './legal.service';
import { JobsService } from './jobs.service';
import { MailService } from './mail.service';
import { MailTemplatesService } from './mail-templates.service';
import { PrismaService } from './prisma.service';
import { RateLimitService } from './rate-limit.service';
import { RedisService } from './redis.service';
import { StaffMailService } from './staff-mail.service';
import { StockService } from './stock.service';
import { StorageService } from './storage.service';
import { ThumbsService } from './thumbs.service';

const services = [SettingsService, AlertService, PrismaService, RedisService, RateLimitService, MailService, MailTemplatesService, StaffMailService, StorageService, StockService, ThumbsService, AuditService, JobsService, LegalService, CaptchaService];

@Global()
@Module({ controllers: [FilesController], providers: services, exports: services })
export class CommonModule {}
