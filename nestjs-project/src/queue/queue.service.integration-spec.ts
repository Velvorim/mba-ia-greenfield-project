import * as crypto from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import appConfig from '../config/app.config';
import queueConfig from '../config/queue.config';
import { QueueModule, VIDEO_PROCESSING_QUEUE } from './queue.module';

describe('video-processing queue (integration)', () => {
  let queue: Queue;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, queueConfig],
        }),
        QueueModule,
      ],
    }).compile();

    const app = module.createNestApplication();
    await app.init();

    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 20000);

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('should enqueue a job with the default retry/backoff options', async () => {
    const videoId = crypto.randomUUID();
    const job = await queue.add('process', { videoId });

    expect(job.opts.attempts).toBe(3);
    expect(job.opts.backoff).toEqual({ type: 'exponential', delay: 5000 });

    const waitingJobs = await queue.getJobs(['waiting']);
    const found = waitingJobs.find((j) => j.id === job.id);
    expect(found?.data).toEqual({ videoId });
  }, 15000);
});
