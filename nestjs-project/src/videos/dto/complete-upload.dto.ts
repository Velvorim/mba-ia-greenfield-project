import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsString,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class UploadPartResultDto {
  @IsInt()
  @Min(1)
  partNumber: number;

  @IsString()
  @MinLength(1)
  eTag: string;
}

export class CompleteUploadDto {
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => UploadPartResultDto)
  parts: UploadPartResultDto[];
}
