import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';

import { CurrentUser, HrUser } from '../common/current-user';
import { HrJwtGuard } from '../common/guards/hr-jwt.guard';
import { PermissionGuard, RequirePermission } from '../common/guards/permission.guard';
import {
  CreatePettyCashEcuadorEntryDto,
  FileViewLogDto,
  QueryPettyCashEcuadorAuditDto,
  QueryPettyCashEcuadorEntriesDto,
  UpdatePettyCashEcuadorEntryDto,
  VoidPettyCashEcuadorEntryDto,
} from './dto/petty-cash-ecuador.dto';
import { PettyCashEcuadorAuditAccessGuard } from './petty-cash-ecuador-audit-access.guard';
import { IMPORT_MAX_BYTES, PETTY_CASH_EC_PERMISSION } from './petty-cash-ecuador.constants';
import { buildAuditCtx, PettyCashEcuadorService } from './petty-cash-ecuador.service';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const importUpload = FileInterceptor('file', {
  storage: memoryStorage(),
  limits: { fileSize: IMPORT_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const okExt = /\.xlsx$/i.test(file.originalname || '');
    const okMime = [XLSX_MIME, 'application/octet-stream'].includes(file.mimetype);
    if (!okExt || !okMime) return cb(new BadRequestException('Only .xlsx files are accepted'), false);
    cb(null, true);
  },
});

/**
 * Requiere el permiso 'hr_petty_cash_ecuador' en TODOS los endpoints (los
 * movimientos de caja son información financiera). La bitácora además exige
 * rol hr / management / it.
 */
@Controller('petty-cash-ecuador')
@UseGuards(HrJwtGuard, PermissionGuard)
@RequirePermission(PETTY_CASH_EC_PERMISSION)
export class PettyCashEcuadorController {
  constructor(private readonly service: PettyCashEcuadorService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreatePettyCashEcuadorEntryDto, @CurrentUser() user: HrUser, @Req() req: any) {
    return this.service.create(dto, buildAuditCtx(req, user));
  }

  @Get()
  findAll(@Query() query: QueryPettyCashEcuadorEntriesDto) {
    return this.service.findAll(query);
  }

  // OJO: las rutas estáticas deben ir ANTES de @Get(':id').
  @Get('summary')
  summary() {
    return this.service.summary();
  }

  @Get('export')
  async export(@CurrentUser() user: HrUser, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const buffer = await this.service.exportExcel(buildAuditCtx(req, user));
    const stamp = new Date().toISOString().slice(0, 10);
    res.set({
      'Content-Type': XLSX_MIME,
      'Content-Disposition': `attachment; filename="petty-cash-ecuador-${stamp}.xlsx"`,
    });
    return new StreamableFile(buffer);
  }

  @Get('template')
  async template(@Res({ passthrough: true }) res: Response) {
    const buffer = await this.service.templateExcel();
    res.set({
      'Content-Type': XLSX_MIME,
      'Content-Disposition': 'attachment; filename="petty-cash-ecuador-template.xlsx"',
    });
    return new StreamableFile(buffer);
  }

  @Get('audit')
  @UseGuards(PettyCashEcuadorAuditAccessGuard)
  audit(@Query() query: QueryPettyCashEcuadorAuditDto) {
    return this.service.findAudit(query);
  }

  @Post('import/preview')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(importUpload)
  previewImport(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('File is required (send it as the "file" field)');
    return this.service.previewImport(file);
  }

  @Post('import/commit')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(importUpload)
  commitImport(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: HrUser, @Req() req: any) {
    if (!file) throw new BadRequestException('File is required (send it as the "file" field)');
    return this.service.commitImport(file, buildAuditCtx(req, user));
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(id);
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePettyCashEcuadorEntryDto,
    @CurrentUser() user: HrUser,
    @Req() req: any,
  ) {
    return this.service.update(id, dto, buildAuditCtx(req, user));
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  void(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidPettyCashEcuadorEntryDto,
    @CurrentUser() user: HrUser,
    @Req() req: any,
  ) {
    return this.service.void(id, dto.reason, buildAuditCtx(req, user));
  }

  @Post(':id/files/view-log')
  @HttpCode(HttpStatus.OK)
  logFileView(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FileViewLogDto,
    @CurrentUser() user: HrUser,
    @Req() req: any,
  ) {
    return this.service.logFileView(id, dto.key, buildAuditCtx(req, user));
  }
}
