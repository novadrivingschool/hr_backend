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
import { Review360Service } from './review-360.service';
import { CreateReview360Dto } from './dto/create-review-360.dto';
import { UpdateReview360Dto } from './dto/update-review-360.dto';
import { SoftDeleteReview360Dto } from './dto/soft-delete-review-360.dto';

@Controller('reviews-360')
export class Review360Controller {
  constructor(private readonly service: Review360Service) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreateReview360Dto) {
    return this.service.create(dto);
  }

  // Query: page, limit, search (nombre/employee_number), employeeNumber (match exacto)
  @Get()
  @HttpCode(HttpStatus.OK)
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(15), ParseIntPipe) limit: number,
    @Query('search') search?: string,
    @Query('employeeNumber') employeeNumber?: string,
  ) {
    return this.service.findAll(page, limit, { search, employeeNumber });
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(id);
  }

  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateReview360Dto) {
    return this.service.update(id, dto);
  }

  // Soft delete -- ver Review360Service.remove()
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SoftDeleteReview360Dto) {
    return this.service.remove(id, dto);
  }
}
