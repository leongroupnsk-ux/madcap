import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { StepUpInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import * as argon2 from 'argon2';
import { RateLimitService } from '../common/rate-limit.service';
import { codeProblem } from './code-check';

/**
 * Действие, от которого зависит, куда уйдут деньги: мало быть вошедшим, нужны ещё пароль и код из приложения. Они приходят
 * вместе с самим действием, поэтому «подтверждённого состояния», которым мог бы воспользоваться кто-то другой, не остаётся.
 */
@Injectable()
export class StepUpService {
  constructor(private readonly limits: RateLimitService) {}

  async check(user: User, { password, code }: StepUpInput): Promise<void> {
    if (!user.totpEnabledAt || !user.totpSecret) {
      throw new ForbiddenException({ message: 'Для этого действия нужен вход с кодом. Включите его в настройках, в блоке «Безопасность».', code: 'twofa_needed' });
    }
    await this.limits.hit('step-up', user.id, 5, 900);
    const known = await argon2.verify(user.passwordHash, password).catch(() => false);
    // Ответ один, что бы из двух ни не подошло
    if (!known || (await codeProblem(this.limits, user, code))) {
      throw new BadRequestException({ message: 'Пароль или код не подошли. Проверьте пароль и введите новый код: он меняется каждые 30 секунд.', code: 'step_up_failed' });
    }
    await this.limits.reset('step-up', user.id);
  }
}
