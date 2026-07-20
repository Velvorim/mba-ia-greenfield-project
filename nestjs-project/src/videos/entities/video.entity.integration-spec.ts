import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const user = await userRepository.save(
      userRepository.create({
        email: `video_user_${++counter}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${counter}`,
        nickname: `videochan${counter}`,
        user_id: user.id,
      }),
    );
  }

  it('should default status to draft', async () => {
    const channel = await createChannel();
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        title: 'My video',
        storage_key: `${channel.id}/some-id/original.mp4`,
      }),
    );

    expect(video.status).toBe(VideoStatus.DRAFT);
  });

  it('should reject an invalid status value', async () => {
    const channel = await createChannel();
    const invalidVideo = {
      channel_id: channel.id,
      title: 'Invalid',
      storage_key: 'k',
      status: 'not-a-real-status',
    } as unknown as Video;

    await expect(videoRepository.save(invalidVideo)).rejects.toThrow();
  });

  it('should enforce the FK to channels', async () => {
    await expect(
      videoRepository.save(
        videoRepository.create({
          channel_id: '00000000-0000-0000-0000-000000000000',
          title: 'Orphan',
          storage_key: 'k',
        }),
      ),
    ).rejects.toThrow();
  });

  it('should allow null metadata columns and populate them later', async () => {
    const channel = await createChannel();
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        title: 'Pending metadata',
        storage_key: 'k',
      }),
    );

    expect(video.duration_seconds).toBeNull();
    expect(video.width).toBeNull();
    expect(video.height).toBeNull();
    expect(video.thumbnail_key).toBeNull();
    expect(video.processing_error).toBeNull();

    video.status = VideoStatus.READY;
    video.duration_seconds = 12.5;
    video.width = 1920;
    video.height = 1080;
    video.codec = 'h264';
    video.container_format = 'mov,mp4,m4a,3gp,3g2,mj2';
    video.size_bytes = '1048576';
    video.thumbnail_key = `${channel.id}/${video.id}/thumbnail.jpg`;
    const saved = await videoRepository.save(video);

    expect(saved.status).toBe(VideoStatus.READY);
    expect(saved.duration_seconds).toBe(12.5);
    expect(saved.size_bytes).toBe('1048576');
  });

  it('should load the related channel via the ManyToOne relation', async () => {
    const channel = await createChannel();
    await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        title: 'Relation test',
        storage_key: 'k',
      }),
    );

    const found = await videoRepository.findOne({
      where: { title: 'Relation test' },
      relations: ['channel'],
    });

    expect(found?.channel.id).toBe(channel.id);
  });

  it('should allow multiple videos per channel', async () => {
    const channel = await createChannel();
    await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        title: 'First',
        storage_key: 'k1',
      }),
    );
    await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        title: 'Second',
        storage_key: 'k2',
      }),
    );

    const videos = await videoRepository.find({
      where: { channel_id: channel.id },
    });
    expect(videos).toHaveLength(2);
  });
});
