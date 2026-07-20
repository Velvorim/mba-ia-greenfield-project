import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Redirect,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { UploadPartsDto } from './dto/upload-parts.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import {
  InitiatedUpload,
  PresignedPart,
  VideosService,
} from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Create a video draft and initiate upload',
    description:
      "Pre-registers the video as a draft owned by the caller's channel and opens a presigned S3 multipart upload.",
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created and multipart upload initiated',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string', example: 'draft' },
        uploadId: { type: 'string' },
        partSizeBytes: { type: 'number' },
        totalParts: { type: 'number' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDto,
  ): Promise<{
    id: string;
    status: string;
    uploadId: string;
    partSizeBytes: number;
    totalParts: number;
  }> {
    const result: InitiatedUpload =
      await this.videosService.createDraftAndInitiateUpload(user.sub, dto);
    return {
      id: result.video.id,
      status: result.video.status,
      uploadId: result.uploadId,
      partSizeBytes: result.partSizeBytes,
      totalParts: result.totalParts,
    };
  }

  @Post(':id/upload-parts')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get presigned upload URLs for multipart upload parts',
    description:
      'Issues one presigned PUT URL per requested part number, for direct upload to storage.',
  })
  @ApiResponse({
    status: 201,
    description: 'Presigned URLs issued',
    schema: {
      type: 'array',
      items: {
        properties: {
          partNumber: { type: 'number' },
          url: { type: 'string' },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload already completed for this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getUploadParts(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UploadPartsDto,
  ): Promise<PresignedPart[]> {
    return this.videosService.getPresignedPartUrls(
      id,
      user.sub,
      dto.partNumbers,
    );
  }

  @Post(':id/upload-complete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete the multipart upload',
    description:
      'Finalizes the multipart upload in storage, transitions the video to processing, and enqueues background processing.',
  })
  @ApiResponse({
    status: 204,
    description: 'Upload completed, processing enqueued',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload already completed for this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<void> {
    return this.videosService.completeUpload(id, user.sub, dto);
  }

  @Public()
  @Get(':id')
  @ApiOperation({
    summary: 'Get video detail',
    description:
      'Returns the current status and metadata of a video. Public — readable by anyone with the id.',
  })
  @ApiResponse({
    status: 200,
    description: 'Video detail',
    type: VideoResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async findOne(@Param('id') id: string): Promise<VideoResponseDto> {
    const video = await this.videosService.findById(id);
    return {
      id: video.id,
      channelId: video.channel_id,
      title: video.title,
      status: video.status,
      durationSeconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      sizeBytes: video.size_bytes,
      processingError: video.processing_error,
      createdAt: video.created_at,
    };
  }

  @Public()
  @Get(':id/stream')
  @Redirect()
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Redirects to a freshly presigned storage URL that supports Range requests for streaming playback.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to a presigned storage GET URL',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready for streaming',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async stream(
    @Param('id') id: string,
  ): Promise<{ url: string; statusCode: number }> {
    const url = await this.videosService.getStreamUrl(id);
    return { url, statusCode: HttpStatus.FOUND };
  }

  @Public()
  @Get(':id/download')
  @Redirect()
  @ApiOperation({
    summary: 'Download a video',
    description:
      'Redirects to a freshly presigned storage URL that forces a file download.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to a presigned storage GET URL',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready for download',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async download(
    @Param('id') id: string,
  ): Promise<{ url: string; statusCode: number }> {
    const url = await this.videosService.getDownloadUrl(id);
    return { url, statusCode: HttpStatus.FOUND };
  }
}
