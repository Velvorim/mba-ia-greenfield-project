import { Test } from '@nestjs/testing';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  it('should compile with TypeOrmModule.forRootAsync, QueueModule, StorageModule, and VideosModule', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    const app = module.createNestApplication();
    await app.init();

    expect(module).toBeDefined();
    await app.close();
  }, 30000);
});
