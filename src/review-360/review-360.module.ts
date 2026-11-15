import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Review360Service } from './review-360.service';
import { Review360Controller } from './review-360.controller';
import { Review360 } from './entities/review-360.entity';

@Module({
  controllers: [Review360Controller],
  providers: [Review360Service],
  imports: [TypeOrmModule.forFeature([Review360])],
})
export class Review360Module {}
