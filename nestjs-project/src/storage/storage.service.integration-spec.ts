import * as crypto from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import appConfig from '../config/app.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

describe('StorageService (integration)', () => {
  let storageService: StorageService;
  let s3Client: S3Client;

  beforeAll(async () => {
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

    storageService = module.get(StorageService);
    s3Client = module.get(S3Client);
  }, 20000);

  it('should build video and thumbnail keys per the channel/video layout', () => {
    const key = storageService.buildVideoKey('chan-1', 'vid-1', 'mp4');
    const thumbKey = storageService.buildThumbnailKey('chan-1', 'vid-1');

    expect(key).toBe('chan-1/vid-1/original.mp4');
    expect(thumbKey).toBe('chan-1/vid-1/thumbnail.jpg');
  });

  it('should complete a full presigned multipart upload lifecycle', async () => {
    const key = `test/${crypto.randomUUID()}.bin`;
    const partBody = Buffer.from('a'.repeat(6 * 1024 * 1024)); // 6MB — above S3's minimum part size

    const uploadId = await storageService.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    expect(typeof uploadId).toBe('string');

    const partUrl = await storageService.getPresignedPartUrl(key, uploadId, 1);

    const putResponse = await fetch(partUrl, {
      method: 'PUT',
      body: partBody,
    });
    expect(putResponse.status).toBe(200);
    const eTag = putResponse.headers.get('etag')!.replace(/"/g, '');

    await storageService.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, eTag },
    ]);

    const head = await s3Client.send(
      new HeadObjectCommand({ Bucket: 'videos', Key: key }),
    );
    expect(head.ContentLength).toBe(partBody.length);

    const stream = await storageService.getObjectStream(key);
    const downloaded = await streamToBuffer(stream);
    expect(downloaded.equals(partBody)).toBe(true);
  }, 30000);

  it('should upload a buffer directly and generate a working presigned GET URL', async () => {
    const key = `test/${crypto.randomUUID()}.jpg`;
    const body = Buffer.from('fake-thumbnail-bytes');

    await storageService.uploadBuffer(key, body, 'image/jpeg');

    const url = await storageService.getPresignedGetUrl(key, {
      expiresIn: 60,
    });
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const downloaded = Buffer.from(await response.arrayBuffer());
    expect(downloaded.equals(body)).toBe(true);
  }, 20000);

  it('should include a content-disposition header on the presigned GET URL when requested', async () => {
    const key = `test/${crypto.randomUUID()}.mp4`;
    await storageService.uploadBuffer(key, Buffer.from('x'), 'video/mp4');

    const url = await storageService.getPresignedGetUrl(key, {
      expiresIn: 60,
      contentDisposition: 'attachment; filename="my-video.mp4"',
    });
    const response = await fetch(url);

    expect(response.headers.get('content-disposition')).toContain('attachment');
  }, 20000);
});
