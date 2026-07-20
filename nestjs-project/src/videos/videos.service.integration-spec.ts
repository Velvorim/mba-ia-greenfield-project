import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import appConfig from '../config/app.config';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { ChannelsModule } from '../channels/channels.module';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.module';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideoProcessingJobData, VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosService (integration)', () => {
  let dataSource: DataSource;
  let videosService: VideosService;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let s3Client: S3Client;
  let videoProcessingQueue: Queue<VideoProcessingJobData>;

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
        ChannelsModule,
        VideosModule,
      ],
    }).compile();

    const app = module.createNestApplication();
    await app.init();

    dataSource = module.get(DataSource);
    videosService = module.get(VideosService);
    s3Client = module.get(S3Client);
    videoProcessingQueue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  }, 30000);

  afterAll(async () => {
    // See queue.service.integration-spec.ts for why the queue connection
    // itself is not explicitly closed here.
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createUserAndChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const user = await userRepository.save(
      userRepository.create({
        email: `video_svc_${++counter}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Channel ${counter}`,
        nickname: `vidsvc${counter}`,
        user_id: user.id,
      }),
    );
    return { user, channel };
  }

  it('persists a draft video and opens a real multipart upload in MinIO', async () => {
    const { user, channel } = await createUserAndChannel();

    const result = await videosService.createDraftAndInitiateUpload(user.id, {
      title: 'Integration video',
      fileSizeBytes: 250 * 1024 * 1024,
      contentType: 'video/mp4',
    });

    expect(result.video.status).toBe(VideoStatus.DRAFT);
    expect(result.video.channel_id).toBe(channel.id);
    expect(typeof result.uploadId).toBe('string');
    expect(result.totalParts).toBe(3);

    const persisted = await videoRepository.findOneBy({ id: result.video.id });
    expect(persisted).not.toBeNull();
    expect(persisted!.storage_key).toContain(channel.id);
    expect(persisted!.upload_id).toBe(result.uploadId);

    // Verify the multipart upload is real by listing its parts against MinIO directly
    const listResult = await s3Client.send(
      new ListPartsCommand({
        Bucket: 'videos',
        Key: persisted!.storage_key,
        UploadId: result.uploadId,
      }),
    );
    expect(listResult.UploadId).toBe(result.uploadId);
  }, 20000);

  describe('getPresignedPartUrls', () => {
    it('returns working presigned part URLs the owner can PUT bytes to', async () => {
      const { user } = await createUserAndChannel();
      const initiated = await videosService.createDraftAndInitiateUpload(
        user.id,
        {
          title: 'Parts video',
          fileSizeBytes: 6 * 1024 * 1024,
          contentType: 'video/mp4',
        },
      );

      const parts = await videosService.getPresignedPartUrls(
        initiated.video.id,
        user.id,
        [1],
      );

      expect(parts).toHaveLength(1);
      const putResponse = await fetch(parts[0].url, {
        method: 'PUT',
        body: Buffer.from('a'.repeat(6 * 1024 * 1024)),
      });
      expect(putResponse.status).toBe(200);
    }, 20000);

    it('rejects a caller who does not own the video', async () => {
      const owner = await createUserAndChannel();
      const stranger = await createUserAndChannel();
      const initiated = await videosService.createDraftAndInitiateUpload(
        owner.user.id,
        {
          title: 'Owned video',
          fileSizeBytes: 1024,
          contentType: 'video/mp4',
        },
      );

      await expect(
        videosService.getPresignedPartUrls(
          initiated.video.id,
          stranger.user.id,
          [1],
        ),
      ).rejects.toThrow();
    }, 20000);
  });

  describe('completeUpload', () => {
    it('completes a real multipart upload, flips status to processing, and enqueues a real job', async () => {
      const { user } = await createUserAndChannel();
      const partBody = Buffer.from('b'.repeat(6 * 1024 * 1024));
      const initiated = await videosService.createDraftAndInitiateUpload(
        user.id,
        {
          title: 'Complete me',
          fileSizeBytes: partBody.length,
          contentType: 'video/mp4',
        },
      );
      const [{ url }] = await videosService.getPresignedPartUrls(
        initiated.video.id,
        user.id,
        [1],
      );
      const putResponse = await fetch(url, { method: 'PUT', body: partBody });
      const eTag = putResponse.headers.get('etag')!.replace(/"/g, '');

      await videosService.completeUpload(initiated.video.id, user.id, {
        parts: [{ partNumber: 1, eTag }],
      });

      const persisted = await videoRepository.findOneBy({
        id: initiated.video.id,
      });
      expect(persisted!.status).toBe(VideoStatus.PROCESSING);
      expect(persisted!.upload_id).toBeNull();

      const head = await s3Client.send(
        new HeadObjectCommand({
          Bucket: 'videos',
          Key: persisted!.storage_key,
        }),
      );
      expect(head.ContentLength).toBe(partBody.length);

      const waitingJobs = await videoProcessingQueue.getJobs([
        'waiting',
        'active',
      ]);
      expect(
        waitingJobs.some((job) => job.data.videoId === initiated.video.id),
      ).toBe(true);
    }, 30000);

    it('throws UploadAlreadyCompletedException when called a second time', async () => {
      const { user } = await createUserAndChannel();
      const partBody = Buffer.from('c'.repeat(6 * 1024 * 1024));
      const initiated = await videosService.createDraftAndInitiateUpload(
        user.id,
        {
          title: 'Double complete',
          fileSizeBytes: partBody.length,
          contentType: 'video/mp4',
        },
      );
      const [{ url }] = await videosService.getPresignedPartUrls(
        initiated.video.id,
        user.id,
        [1],
      );
      const putResponse = await fetch(url, { method: 'PUT', body: partBody });
      const eTag = putResponse.headers.get('etag')!.replace(/"/g, '');
      const dto = { parts: [{ partNumber: 1, eTag }] };

      await videosService.completeUpload(initiated.video.id, user.id, dto);

      await expect(
        videosService.completeUpload(initiated.video.id, user.id, dto),
      ).rejects.toThrow();
    }, 30000);
  });
});
