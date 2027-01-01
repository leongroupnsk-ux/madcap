import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminSuppliersController } from './admin-suppliers.controller';
import { AdminSuppliersService } from './admin-suppliers.service';
import { SupplierGuard } from './supplier.guard';
import { SuppliersController } from './suppliers.controller';
import { SuppliersService } from './suppliers.service';

@Module({
  imports: [AuthModule],
  controllers: [SuppliersController, AdminSuppliersController],
  providers: [SuppliersService, AdminSuppliersService, SupplierGuard],
  exports: [SuppliersService, SupplierGuard],
})
export class SuppliersModule {}
