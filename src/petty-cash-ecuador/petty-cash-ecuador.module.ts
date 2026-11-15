import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { PettyCashEcuadorAuditLog } from './entities/petty-cash-ecuador-audit-log.entity';
import { PettyCashEcuadorEntry } from './entities/petty-cash-ecuador-entry.entity';
import { PettyCashEcuadorAuditAccessGuard } from './petty-cash-ecuador-audit-access.guard';
import { PettyCashEcuadorController } from './petty-cash-ecuador.controller';
import { PettyCashEcuadorService } from './petty-cash-ecuador.service';

@Module({
  imports: [TypeOrmModule.forFeature([PettyCashEcuadorEntry, PettyCashEcuadorAuditLog])],
  controllers: [PettyCashEcuadorController],
  providers: [PettyCashEcuadorService, PettyCashEcuadorAuditAccessGuard],
})
export class PettyCashEcuadorModule {}
