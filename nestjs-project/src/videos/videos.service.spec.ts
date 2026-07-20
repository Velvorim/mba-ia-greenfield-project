import {
  ForbiddenVideoOwnershipException,
  UploadAlreadyCompletedException,
  VideoNotFoundException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import { StorageService } from '../storage/storage.service';
import { CreateVideoDto } from './dto/create-video.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { UPLOAD_PART_SIZE_BYTES, VideosService } from './videos.service';

describe('VideosService', () => {
  let videosService: VideosService;
  let videoRepository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    findOneBy: jest.Mock;
  };
  let channelsService: jest.Mocked<Pick<ChannelsService, 'findByUserId'>>;
  let storageService: jest.Mocked<
    Pick<
      StorageService,
      | 'buildVideoKey'
      | 'createMultipartUpload'
      | 'getPresignedPartUrl'
      | 'completeMultipartUpload'
      | 'getPresignedGetUrl'
    >
  >;
  let videoProcessingQueue: { add: jest.Mock };

  const channel = { id: 'chan-1' } as unknown as Channel;

  beforeEach(() => {
    videoRepository = {
      create: jest.fn((data: Partial<Video>) => data as Video),
      save: jest.fn((video: Video) =>
        Promise.resolve({ ...video, id: 'video-1' }),
      ),
      findOne: jest.fn(),
      findOneBy: jest.fn(),
    };
    channelsService = { findByUserId: jest.fn().mockResolvedValue(channel) };
    storageService = {
      buildVideoKey: jest.fn().mockReturnValue('chan-1/video-1/original.mp4'),
      createMultipartUpload: jest.fn().mockResolvedValue('upload-123'),
      getPresignedPartUrl: jest
        .fn()
        .mockImplementation((_key: string, _uploadId: string, part: number) =>
          Promise.resolve(`https://storage.example/part-${part}`),
        ),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      getPresignedGetUrl: jest
        .fn()
        .mockResolvedValue('https://storage.example/get-url'),
    };
    videoProcessingQueue = { add: jest.fn().mockResolvedValue(undefined) };

    videosService = new VideosService(
      videoRepository as any,
      channelsService as unknown as ChannelsService,
      storageService as unknown as StorageService,
      videoProcessingQueue as any,
    );
  });

  function makeOwnedDraftVideo(overrides: Partial<Video> = {}): Video {
    return {
      id: 'video-1',
      channel_id: 'chan-1',
      status: VideoStatus.DRAFT,
      storage_key: 'chan-1/video-1/original.mp4',
      upload_id: 'upload-123',
      channel: { user_id: 'user-1' } as Channel,
      ...overrides,
    } as Video;
  }

  const dto: CreateVideoDto = {
    title: 'My video',
    fileSizeBytes: 250 * 1024 * 1024,
    contentType: 'video/mp4',
  };

  it('resolves the channel from the authenticated user', async () => {
    await videosService.createDraftAndInitiateUpload('user-1', dto);

    expect(channelsService.findByUserId).toHaveBeenCalledWith('user-1');
  });

  it('persists a draft video before initiating the multipart upload', async () => {
    await videosService.createDraftAndInitiateUpload('user-1', dto);

    expect(videoRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ channel_id: 'chan-1', title: 'My video' }),
    );
    expect(videoRepository.save).toHaveBeenCalled();
  });

  it('computes totalParts as an exact multiple of the part size', async () => {
    const exactDto: CreateVideoDto = {
      ...dto,
      fileSizeBytes: UPLOAD_PART_SIZE_BYTES * 3,
    };

    const result = await videosService.createDraftAndInitiateUpload(
      'user-1',
      exactDto,
    );

    expect(result.totalParts).toBe(3);
    expect(result.partSizeBytes).toBe(UPLOAD_PART_SIZE_BYTES);
  });

  it('computes totalParts rounding up for a remainder', async () => {
    const remainderDto: CreateVideoDto = {
      ...dto,
      fileSizeBytes: UPLOAD_PART_SIZE_BYTES * 2 + 1,
    };

    const result = await videosService.createDraftAndInitiateUpload(
      'user-1',
      remainderDto,
    );

    expect(result.totalParts).toBe(3);
  });

  it('returns the initiated upload id from the storage service', async () => {
    const result = await videosService.createDraftAndInitiateUpload(
      'user-1',
      dto,
    );

    expect(result.uploadId).toBe('upload-123');
    expect(storageService.createMultipartUpload).toHaveBeenCalledWith(
      'chan-1/video-1/original.mp4',
      'video/mp4',
    );
  });

  describe('getPresignedPartUrls', () => {
    it('returns one presigned URL per requested part number for the owner', async () => {
      videoRepository.findOne.mockResolvedValue(makeOwnedDraftVideo());

      const result = await videosService.getPresignedPartUrls(
        'video-1',
        'user-1',
        [1, 2, 3],
      );

      expect(result).toEqual([
        { partNumber: 1, url: 'https://storage.example/part-1' },
        { partNumber: 2, url: 'https://storage.example/part-2' },
        { partNumber: 3, url: 'https://storage.example/part-3' },
      ]);
      expect(storageService.getPresignedPartUrl).toHaveBeenCalledWith(
        'chan-1/video-1/original.mp4',
        'upload-123',
        1,
      );
    });

    it('throws VideoNotFoundException when the video does not exist', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        videosService.getPresignedPartUrls('missing', 'user-1', [1]),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws ForbiddenVideoOwnershipException for a non-owner', async () => {
      videoRepository.findOne.mockResolvedValue(makeOwnedDraftVideo());

      await expect(
        videosService.getPresignedPartUrls('video-1', 'someone-else', [1]),
      ).rejects.toThrow(ForbiddenVideoOwnershipException);
    });

    it('throws UploadAlreadyCompletedException when the video is not a draft', async () => {
      videoRepository.findOne.mockResolvedValue(
        makeOwnedDraftVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        videosService.getPresignedPartUrls('video-1', 'user-1', [1]),
      ).rejects.toThrow(UploadAlreadyCompletedException);
    });
  });

  describe('completeUpload', () => {
    const completeDto = { parts: [{ partNumber: 1, eTag: 'abc' }] };

    it('completes the multipart upload, transitions to processing, and enqueues a job', async () => {
      videoRepository.findOne.mockResolvedValue(makeOwnedDraftVideo());

      await videosService.completeUpload('video-1', 'user-1', completeDto);

      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        'chan-1/video-1/original.mp4',
        'upload-123',
        completeDto.parts,
      );
      expect(videoRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: VideoStatus.PROCESSING,
          upload_id: null,
        }),
      );
      expect(videoProcessingQueue.add).toHaveBeenCalledWith('process', {
        videoId: 'video-1',
      });
    });

    it('throws VideoNotFoundException when the video does not exist', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        videosService.completeUpload('missing', 'user-1', completeDto),
      ).rejects.toThrow(VideoNotFoundException);
      expect(videoProcessingQueue.add).not.toHaveBeenCalled();
    });

    it('throws ForbiddenVideoOwnershipException for a non-owner', async () => {
      videoRepository.findOne.mockResolvedValue(makeOwnedDraftVideo());

      await expect(
        videosService.completeUpload('video-1', 'someone-else', completeDto),
      ).rejects.toThrow(ForbiddenVideoOwnershipException);
    });

    it('throws UploadAlreadyCompletedException when called twice', async () => {
      videoRepository.findOne.mockResolvedValue(
        makeOwnedDraftVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        videosService.completeUpload('video-1', 'user-1', completeDto),
      ).rejects.toThrow(UploadAlreadyCompletedException);
      expect(videoProcessingQueue.add).not.toHaveBeenCalled();
    });
  });

  describe('findById', () => {
    it('returns the video when found', async () => {
      videoRepository.findOneBy.mockResolvedValue(makeOwnedDraftVideo());

      const result = await videosService.findById('video-1');

      expect(result.id).toBe('video-1');
    });

    it('throws VideoNotFoundException when the video does not exist', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(videosService.findById('missing')).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });

  describe('getStreamUrl', () => {
    it('returns a presigned URL for a ready video', async () => {
      videoRepository.findOneBy.mockResolvedValue(
        makeOwnedDraftVideo({ status: VideoStatus.READY }),
      );

      const url = await videosService.getStreamUrl('video-1');

      expect(url).toBe('https://storage.example/get-url');
      expect(storageService.getPresignedGetUrl).toHaveBeenCalledWith(
        'chan-1/video-1/original.mp4',
        { expiresIn: 300 },
      );
    });

    it('throws VideoNotReadyException when the video is not ready', async () => {
      videoRepository.findOneBy.mockResolvedValue(
        makeOwnedDraftVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(videosService.getStreamUrl('video-1')).rejects.toThrow(
        VideoNotReadyException,
      );
    });

    it('throws VideoNotFoundException when the video does not exist', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(videosService.getStreamUrl('missing')).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });

  describe('getDownloadUrl', () => {
    it('returns a presigned URL with a content-disposition header for a ready video', async () => {
      videoRepository.findOneBy.mockResolvedValue(
        makeOwnedDraftVideo({ status: VideoStatus.READY, title: 'My Video' }),
      );

      const url = await videosService.getDownloadUrl('video-1');

      expect(url).toBe('https://storage.example/get-url');
      expect(storageService.getPresignedGetUrl).toHaveBeenCalledWith(
        'chan-1/video-1/original.mp4',
        {
          expiresIn: 300,
          contentDisposition: 'attachment; filename="My Video.mp4"',
        },
      );
    });

    it('throws VideoNotReadyException when the video is not ready', async () => {
      videoRepository.findOneBy.mockResolvedValue(
        makeOwnedDraftVideo({ status: VideoStatus.DRAFT }),
      );

      await expect(videosService.getDownloadUrl('video-1')).rejects.toThrow(
        VideoNotReadyException,
      );
    });
  });
});
