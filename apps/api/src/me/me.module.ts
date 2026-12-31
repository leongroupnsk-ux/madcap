import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ReviewsModule } from '../reviews/reviews.module';
import { AdminCapsuleController } from './admin-capsule.controller';
import { CapsuleCoverageService } from './capsule-coverage.service';
import { CapsuleService } from './capsule.service';
import { AdminUsersController, MeController } from './me.controller';
import { PrivacyService } from './privacy.service';
import { ProfileService } from './profile.service';
import { AdminStylistController, MeStylistController } from './stylist.controller';
import { StylistService } from './stylist.service';

@Module({ imports: [AuthModule, ReviewsModule], controllers: [MeController, AdminUsersController, AdminCapsuleController, MeStylistController, AdminStylistController], providers: [ProfileService, CapsuleService, CapsuleCoverageService, PrivacyService, StylistService], exports: [CapsuleService] })
export class MeModule {}
