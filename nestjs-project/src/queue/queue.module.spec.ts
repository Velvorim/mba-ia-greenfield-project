import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import appConfig from '../config/app.config';
import queueConfig from '../config/queue.config';
import { QueueModule } from './queue.module';

describe('QueueModule', () => {
  it('should compile successfully and connect to real Redis', async () => {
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

    expect(module).toBeDefined();
    await app.close();
  }, 15000);
});
