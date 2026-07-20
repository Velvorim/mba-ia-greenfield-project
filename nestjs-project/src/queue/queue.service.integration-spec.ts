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
    // Do not close the queue/connection here: @nestjs/bullmq shares its Redis
    // connection across TestingModule instances within the same --runInBand
    // process, so closing it here breaks later test files that reuse it.
    // Jest's own process teardown reaps the connection at the end of the run.
    await queue.drain(true);
  });

  it('should enqueue a job with the default retry/backoff options', async () => {
    const videoId = crypto.randomUUID();
    const job = await queue.add('process', { videoId });

    // Assert on the job returned by `add()` itself rather than re-fetching it
    // by state (e.g. `getJobs(['waiting'])`): a real worker may be consuming
    // this queue concurrently (the `video-worker` Compose service), so the
    // job can already be active/completed/failed by the time this runs.
    expect(job.data).toEqual({ videoId });
    expect(job.opts.attempts).toBe(3);
    expect(job.opts.backoff).toEqual({ type: 'exponential', delay: 5000 });
  }, 15000);
});
