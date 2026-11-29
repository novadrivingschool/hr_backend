import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  ParseUUIDPipe,
  ParseIntPipe,
  DefaultValuePipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { DisciplinaryRecordService } from './disciplinary-record.service';
import { CreateDisciplinaryRecordDto } from './dto/create-disciplinary-record.dto';
import { UpdateDisciplinaryRecordDto } from './dto/update-disciplinary-record.dto';
import { SoftDeleteDisciplinaryRecordDto } from './dto/soft-delete-disciplinary-record.dto';

@Controller('disciplinary-records')
export class DisciplinaryRecordController {
  constructor(private readonly service: DisciplinaryRecordService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreateDisciplinaryRecordDto) {
    return this.service.create(dto);
  }

  // Query: page, limit, search (nombre/employee_number), employeeNumber (match exacto),
  // documentType, category, acknowledgementStatus, followUpStatus
  @Get()
  @HttpCode(HttpStatus.OK)
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(15), ParseIntPipe) limit: number,
    @Query('search') search?: string,
    @Query('employeeNumber') employeeNumber?: string,
    @Query('documentType') documentType?: string,
    @Query('category') category?: string,
    @Query('acknowledgementStatus') acknowledgementStatus?: string,
    @Query('followUpStatus') followUpStatus?: string,
  ) {
    return this.service.findAll(page, limit, {
      search,
      employeeNumber,
      documentType,
      category,
      acknowledgementStatus,
      followUpStatus,
    });
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(id);
  }

  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDisciplinaryRecordDto) {
    return this.service.update(id, dto);
  }

  // Soft delete -- ver DisciplinaryRecordService.remove()
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SoftDeleteDisciplinaryRecordDto) {
    return this.service.remove(id, dto);
  }
}
