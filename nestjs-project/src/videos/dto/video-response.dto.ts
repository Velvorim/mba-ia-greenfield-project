import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../entities/video.entity';

export class VideoResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  channelId: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ enum: VideoStatus })
  status: VideoStatus;

  @ApiProperty({ required: false, nullable: true, type: Number })
  durationSeconds: number | null;

  @ApiProperty({ required: false, nullable: true, type: Number })
  width: number | null;

  @ApiProperty({ required: false, nullable: true, type: Number })
  height: number | null;

  @ApiProperty({ required: false, nullable: true, type: String })
  sizeBytes: string | null;

  @ApiProperty({ required: false, nullable: true, type: String })
  processingError: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;
}
