import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProductsModule } from '../products/products.module';
import { SuppliersModule } from '../suppliers/suppliers.module';
import { AdminController } from './admin.controller';
import { BadgesController } from './badges.controller';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { MailTemplatesController } from './mail-templates.controller';
import { QueuesService } from './queues.service';
import { SystemController } from './system.controller';

@Module({
  imports: [AuthModule, SuppliersModule, ProductsModule],
  controllers: [AdminController, SystemController, DashboardController, BadgesController, MailTemplatesController],
  providers: [DashboardService, QueuesService],
})
export class AdminModule {}
