import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Job } from 'bullmq';
import appConfig from '../../config/app.config';
import storageConfig from '../../config/storage.config';
import queueConfig from '../../config/queue.config';
import { QueueModule } from '../../queue/queue.module';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import { User } from '../../users/entities/user.entity';
import { Channel } from '../../channels/entities/channel.entity';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { Video, VideoStatus } from '../entities/video.entity';
import { VideosModule } from '../videos.module';
import { VideoProcessingJobData } from '../videos.service';
import { VideoProcessingProcessor } from './video-processing.processor';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const FIXTURE_PATH = path.join(__dirname, '../../../test/fixtures/sample.mp4');

describe('VideoProcessingProcessor (integration)', () => {
  let dataSource: DataSource;
  let processor: VideoProcessingProcessor;
  let storageService: StorageService;
  let s3Client: S3Client;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        StorageModule,
        QueueModule,
        VideosModule,
      ],
      providers: [VideoProcessingProcessor],
    }).compile();

    const app = module.createNestApplication();
    await app.init();

    dataSource = module.get(DataSource);
    processor = module.get(VideoProcessingProcessor);
    storageService = module.get(StorageService);
    s3Client = module.get(S3Client);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  }, 30000);

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createDraftVideo(): Promise<Video> {
    const user = await userRepository.save(
      userRepository.create({
        email: `processor_${++counter}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Channel ${counter}`,
        nickname: `proc${counter}`,
        user_id: user.id,
      }),
    );
    const storageKey = storageService.buildVideoKey(
      channel.id,
      crypto.randomUUID(),
      'mp4',
    );
    const fixtureBuffer = await fs.readFile(FIXTURE_PATH);
    await storageService.uploadBuffer(storageKey, fixtureBuffer, 'video/mp4');

    return videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        title: 'Real fixture video',
        status: VideoStatus.PROCESSING,
        storage_key: storageKey,
      }),
    );
  }

  function makeJob(
    videoId: string,
    attemptsMade = 1,
    attempts = 3,
  ): Job<VideoProcessingJobData> {
    return {
      data: { videoId },
      attemptsMade,
      opts: { attempts },
    } as unknown as Job<VideoProcessingJobData>;
  }

  it('processes a real mp4 through ffmpeg and marks the video ready with real metadata and thumbnail', async () => {
    const video = await createDraftVideo();

    await processor.process(makeJob(video.id));

    const persisted = await videoRepository.findOneBy({ id: video.id });
    expect(persisted).not.toBeNull();
    expect(persisted!.status).toBe(VideoStatus.READY);
    expect(persisted!.duration_seconds).toBeGreaterThan(0);
    expect(persisted!.width).toBe(320);
    expect(persisted!.height).toBe(240);
    expect(persisted!.codec).toBe('h264');
    expect(persisted!.container_format).toContain('mp4');
    expect(Number(persisted!.size_bytes)).toBeGreaterThan(0);
    expect(persisted!.thumbnail_key).toBe(
      storageService.buildThumbnailKey(video.channel_id, video.id),
    );

    const head = await s3Client.send(
      new HeadObjectCommand({
        Bucket: 'videos',
        Key: persisted!.thumbnail_key!,
      }),
    );
    expect(head.ContentType).toBe('image/jpeg');
    expect(head.ContentLength).toBeGreaterThan(0);
  }, 30000);

  it('marks the video as error when the processing pipeline fails after exhausting retries', async () => {
    const video = await createDraftVideo();
    await videoRepository.update(video.id, { storage_key: 'missing-key' });

    await expect(processor.process(makeJob(video.id))).rejects.toThrow();
    await processor.onFailed(
      makeJob(video.id, 3, 3),
      new Error('object not found'),
    );

    const persisted = await videoRepository.findOneBy({ id: video.id });
    expect(persisted!.status).toBe(VideoStatus.ERROR);
    expect(persisted!.processing_error).toContain('object not found');
  }, 30000);
});
