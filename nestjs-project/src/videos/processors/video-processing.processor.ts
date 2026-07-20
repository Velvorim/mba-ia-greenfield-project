import * as crypto from 'crypto';
import { createWriteStream } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import ffmpeg from 'fluent-ffmpeg';
import { Repository } from 'typeorm';
import { StorageService } from '../../storage/storage.service';
import { VIDEO_PROCESSING_QUEUE } from '../../queue/queue.module';
import { Video, VideoStatus } from '../entities/video.entity';
import { VideoProcessingJobData } from '../videos.service';

interface ProbedMetadata {
  durationSeconds: number;
  width: number;
  height: number;
  codec: string;
  containerFormat: string;
  sizeBytes: string;
}

/** Fraction of the video's duration used as the thumbnail timestamp (TD-06). */
const THUMBNAIL_TIMESTAMP_FRACTION = 0.1;
/** Minimum thumbnail offset in seconds, avoiding an all-black opening frame on very short videos. */
const THUMBNAIL_MIN_OFFSET_SECONDS = 1;

@Injectable()
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    const video = await this.videoRepository.findOneByOrFail({
      id: job.data.videoId,
    });

    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `video-${crypto.randomUUID()}-`),
    );
    const originalPath = path.join(tempDir, 'original');
    const thumbnailFilename = 'thumbnail.jpg';

    try {
      const stream = await this.storageService.getObjectStream(
        video.storage_key,
      );
      await this.saveStreamToFile(stream, originalPath);

      const metadata = await this.probeMetadata(originalPath);
      await this.extractThumbnail(
        originalPath,
        metadata.durationSeconds,
        tempDir,
        thumbnailFilename,
      );

      const thumbnailBuffer = await fs.readFile(
        path.join(tempDir, thumbnailFilename),
      );
      const thumbnailKey = this.storageService.buildThumbnailKey(
        video.channel_id,
        video.id,
      );
      await this.storageService.uploadBuffer(
        thumbnailKey,
        thumbnailBuffer,
        'image/jpeg',
      );

      video.status = VideoStatus.READY;
      video.duration_seconds = metadata.durationSeconds;
      video.width = metadata.width;
      video.height = metadata.height;
      video.codec = metadata.codec;
      video.container_format = metadata.containerFormat;
      video.size_bytes = metadata.sizeBytes;
      video.thumbnail_key = thumbnailKey;
      await this.videoRepository.save(video);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<VideoProcessingJobData> | undefined, err: Error) {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      // Retries remain — BullMQ's backoff (TD-09) will re-run process(); do not touch the video row.
      return;
    }
    this.logger.error(
      `Video ${job.data.videoId} processing failed after ${job.attemptsMade} attempts: ${err.message}`,
    );
    await this.videoRepository.update(
      { id: job.data.videoId },
      { status: VideoStatus.ERROR, processing_error: err.message },
    );
  }

  private saveStreamToFile(
    stream: NodeJS.ReadableStream,
    filePath: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const writeStream = createWriteStream(filePath);
      stream.pipe(writeStream);
      writeStream.on('finish', () => resolve());
      writeStream.on('error', reject);
      stream.on('error', reject);
    });
  }

  private probeMetadata(filePath: string): Promise<ProbedMetadata> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err, data) => {
        if (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const videoStream = data.streams.find((s) => s.codec_type === 'video');
        resolve({
          durationSeconds: parseFloat(String(data.format.duration ?? 0)),
          width: videoStream?.width ?? 0,
          height: videoStream?.height ?? 0,
          codec: videoStream?.codec_name ?? 'unknown',
          containerFormat: data.format.format_name ?? 'unknown',
          sizeBytes: String(data.format.size ?? 0),
        });
      });
    });
  }

  private extractThumbnail(
    filePath: string,
    durationSeconds: number,
    outputFolder: string,
    filename: string,
  ): Promise<void> {
    const offsetSeconds = Math.max(
      durationSeconds * THUMBNAIL_TIMESTAMP_FRACTION,
      THUMBNAIL_MIN_OFFSET_SECONDS,
    );
    return new Promise((resolve, reject) => {
      ffmpeg(filePath)
        .on('end', () => resolve())
        .on('error', (err: Error) => reject(err))
        .screenshots({
          timestamps: [offsetSeconds],
          filename,
          folder: outputFolder,
        });
    });
  }
}
