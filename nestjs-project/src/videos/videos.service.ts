import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import {
  ForbiddenVideoOwnershipException,
  UploadAlreadyCompletedException,
  VideoNotFoundException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import { ChannelsService } from '../channels/channels.service';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.module';
import { StorageService } from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { Video, VideoStatus } from './entities/video.entity';

export interface VideoProcessingJobData {
  videoId: string;
}

export interface PresignedPart {
  partNumber: number;
  url: string;
}

export const UPLOAD_PART_SIZE_BYTES = 100 * 1024 * 1024; // 100MB per part
const PRESIGNED_GET_EXPIRES_SECONDS = 300;

export interface InitiatedUpload {
  video: Video;
  uploadId: string;
  partSizeBytes: number;
  totalParts: number;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoProcessingQueue: Queue<VideoProcessingJobData>,
  ) {}

  async createDraftAndInitiateUpload(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<InitiatedUpload> {
    const channel = await this.channelsService.findByUserId(userId);

    const video = this.videoRepository.create({
      channel_id: channel.id,
      title: dto.title,
      storage_key: '',
    });
    const saved = await this.videoRepository.save(video);

    const extension = dto.contentType.split('/')[1] || 'mp4';
    const storageKey = this.storageService.buildVideoKey(
      channel.id,
      saved.id,
      extension,
    );
    const uploadId = await this.storageService.createMultipartUpload(
      storageKey,
      dto.contentType,
    );

    saved.storage_key = storageKey;
    saved.upload_id = uploadId;
    await this.videoRepository.save(saved);

    const totalParts = Math.ceil(dto.fileSizeBytes / UPLOAD_PART_SIZE_BYTES);

    return {
      video: saved,
      uploadId,
      partSizeBytes: UPLOAD_PART_SIZE_BYTES,
      totalParts,
    };
  }

  async getPresignedPartUrls(
    videoId: string,
    userId: string,
    partNumbers: number[],
  ): Promise<PresignedPart[]> {
    const video = await this.loadOwnedDraftVideo(videoId, userId);

    return Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storageService.getPresignedPartUrl(
          video.storage_key,
          video.upload_id!,
          partNumber,
        ),
      })),
    );
  }

  async completeUpload(
    videoId: string,
    userId: string,
    dto: CompleteUploadDto,
  ): Promise<void> {
    const video = await this.loadOwnedDraftVideo(videoId, userId);

    await this.storageService.completeMultipartUpload(
      video.storage_key,
      video.upload_id!,
      dto.parts,
    );

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    await this.videoRepository.save(video);

    await this.videoProcessingQueue.add('process', { videoId: video.id });
  }

  async findById(id: string): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ id });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  async getStreamUrl(id: string): Promise<string> {
    const video = await this.loadReadyVideo(id);
    return this.storageService.getPresignedGetUrl(video.storage_key, {
      expiresIn: PRESIGNED_GET_EXPIRES_SECONDS,
    });
  }

  async getDownloadUrl(id: string): Promise<string> {
    const video = await this.loadReadyVideo(id);
    const sanitizedTitle = video.title.replace(/[^a-zA-Z0-9-_ ]/g, '').trim();
    return this.storageService.getPresignedGetUrl(video.storage_key, {
      expiresIn: PRESIGNED_GET_EXPIRES_SECONDS,
      contentDisposition: `attachment; filename="${sanitizedTitle}.mp4"`,
    });
  }

  private async loadReadyVideo(id: string): Promise<Video> {
    const video = await this.findById(id);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  /** Loads a video the caller owns, throwing if not found, not owned, or no longer a draft. */
  private async loadOwnedDraftVideo(
    videoId: string,
    userId: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
      relations: ['channel'],
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.channel.user_id !== userId) {
      throw new ForbiddenVideoOwnershipException();
    }
    if (video.status !== VideoStatus.DRAFT) {
      throw new UploadAlreadyCompletedException();
    }
    return video;
  }
}
