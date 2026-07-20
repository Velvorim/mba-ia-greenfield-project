import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import appConfig from '../config/app.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';

describe('StorageModule', () => {
  it('should compile successfully and bootstrap the bucket against real MinIO', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig],
        }),
        StorageModule,
      ],
    }).compile();

    const app = module.createNestApplication();
    await app.init();

    expect(module).toBeDefined();
    await app.close();
  }, 15000);
});
