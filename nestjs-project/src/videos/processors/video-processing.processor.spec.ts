import { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { StorageService } from '../../storage/storage.service';
import { Video } from '../entities/video.entity';
import { VideoProcessingJobData } from '../videos.service';
import { VideoProcessingProcessor } from './video-processing.processor';

describe('VideoProcessingProcessor', () => {
  let processor: VideoProcessingProcessor;
  let videoRepository: { findOneByOrFail: jest.Mock; update: jest.Mock };
  let storageService: jest.Mocked<Pick<StorageService, 'getObjectStream'>>;

  beforeEach(() => {
    videoRepository = {
      findOneByOrFail: jest.fn(),
      update: jest.fn().mockResolvedValue(undefined),
    };
    storageService = { getObjectStream: jest.fn() };

    processor = new VideoProcessingProcessor(
      videoRepository as unknown as Repository<Video>,
      storageService as unknown as StorageService,
    );
  });

  function makeJob(
    attemptsMade: number,
    attempts: number,
  ): Job<VideoProcessingJobData> {
    return {
      data: { videoId: 'video-1' },
      attemptsMade,
      opts: { attempts },
    } as unknown as Job<VideoProcessingJobData>;
  }

  describe('onFailed', () => {
    it('does not touch the video when retries remain', async () => {
      const job = makeJob(1, 3);

      await processor.onFailed(job, new Error('transient failure'));

      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('marks the video as error only once all attempts are exhausted', async () => {
      const job = makeJob(3, 3);

      await processor.onFailed(job, new Error('ffmpeg exploded'));

      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1' },
        { status: 'error', processing_error: 'ffmpeg exploded' },
      );
    });

    it('does nothing when the job is undefined', async () => {
      await processor.onFailed(undefined, new Error('no job'));

      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('defaults max attempts to 1 when opts.attempts is not set', async () => {
      const job = {
        data: { videoId: 'video-1' },
        attemptsMade: 1,
        opts: {},
      } as unknown as Job<VideoProcessingJobData>;

      await processor.onFailed(job, new Error('single attempt failed'));

      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1' },
        { status: 'error', processing_error: 'single attempt failed' },
      );
    });
  });
});
