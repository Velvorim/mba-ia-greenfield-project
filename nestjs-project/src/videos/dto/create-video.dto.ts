import {
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const TEN_GIGABYTES = 10 * 1024 * 1024 * 1024;

export class CreateVideoDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title: string;

  @IsInt()
  @Min(1)
  @Max(TEN_GIGABYTES)
  fileSizeBytes: number;

  @IsString()
  @Matches(/^video\//)
  contentType: string;
}
