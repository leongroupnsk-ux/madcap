import { Controller, Get, Header } from '@nestjs/common';
import { SettingsService } from '../common/settings.service';
import { config } from '../config';

/** Публичные настройки сайта, которые не секретны и нужны браузеру (сайт берёт их на сервере и кэширует на 5 минут). */
@Controller('public-config')
export class PublicConfigController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  async get() {
    return { metrikaId: config.metrikaId, support: await this.settings.support() };
  }
}
