import * as fs from 'fs/promises';
import * as path from 'path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { MailService } from '../src/mail/mail.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';

interface VideoResponseBody {
  error?: string;
  id?: string;
  channelId?: string;
  title?: string;
  status?: string;
  uploadId?: string;
  partSizeBytes?: number;
  totalParts?: number;
  durationSeconds?: number | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: string | null;
  processingError?: string | null;
  createdAt?: string;
}

const FIXTURE_PATH = path.join(__dirname, 'fixtures/sample.mp4');

interface PresignedPartBody {
  partNumber: number;
  url: string;
}

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function captureConfirmationToken(
    email: string,
    password = 'password123',
  ): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as { mailService: MailService }
    ).mailService;
    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce((_e: string, _n: string, t: string) => {
        capturedToken = t;
        return Promise.resolve();
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    return capturedToken;
  }

  async function registerConfirmAndLogin(
    email: string,
    password = 'password123',
  ): Promise<string> {
    const token = await captureConfirmationToken(email, password);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });
    return (res.body as VideoResponseBody & { access_token?: string })
      .access_token!;
  }

  async function createVideoDraft(
    accessToken: string,
    fileSizeBytes = 250 * 1024 * 1024,
  ): Promise<VideoResponseBody> {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ title: 'Draft video', fileSizeBytes, contentType: 'video/mp4' })
      .expect(201);
    return res.body as VideoResponseBody;
  }

  describe('POST /videos', () => {
    it('creates a draft video and initiates a multipart upload for an authenticated user', async () => {
      const accessToken = await registerConfirmAndLogin('uploader@example.com');

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          title: 'My first video',
          fileSizeBytes: 250 * 1024 * 1024,
          contentType: 'video/mp4',
        })
        .expect(201);

      const body = res.body as VideoResponseBody;
      expect(body.id).toBeDefined();
      expect(body.status).toBe('draft');
      expect(body.uploadId).toBeDefined();
      expect(body.partSizeBytes).toBe(100 * 1024 * 1024);
      expect(body.totalParts).toBe(3);
    });

    it('returns 401 without an access token', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send({
          title: 'No auth',
          fileSizeBytes: 1024,
          contentType: 'video/mp4',
        })
        .expect(401);
    });

    it('returns 400 when fileSizeBytes exceeds 10GB', async () => {
      const accessToken = await registerConfirmAndLogin('bigfile@example.com');

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          title: 'Too big',
          fileSizeBytes: 10 * 1024 * 1024 * 1024 + 1,
          contentType: 'video/mp4',
        })
        .expect(400);

      expect((res.body as VideoResponseBody).error).toBe('VALIDATION_ERROR');
    });

    it('returns 400 when contentType is not video/*', async () => {
      const accessToken = await registerConfirmAndLogin(
        'wrongtype@example.com',
      );

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          title: 'Not a video',
          fileSizeBytes: 1024,
          contentType: 'image/png',
        })
        .expect(400);

      expect((res.body as VideoResponseBody).error).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /videos/:id/upload-parts', () => {
    it('returns working presigned URLs for the owner', async () => {
      const accessToken = await registerConfirmAndLogin('parts@example.com');
      const draft = await createVideoDraft(accessToken, 6 * 1024 * 1024);

      const res = await request(app.getHttpServer())
        .post(`/videos/${draft.id}/upload-parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumbers: [1] })
        .expect(201);

      const parts = res.body as PresignedPartBody[];
      expect(parts).toHaveLength(1);
      expect(parts[0].partNumber).toBe(1);

      const putResponse = await fetch(parts[0].url, {
        method: 'PUT',
        body: Buffer.from('a'.repeat(6 * 1024 * 1024)),
      });
      expect(putResponse.status).toBe(200);
    });

    it('returns 403 for a caller who does not own the video', async () => {
      const ownerToken = await registerConfirmAndLogin('owner@example.com');
      const strangerToken = await registerConfirmAndLogin(
        'stranger@example.com',
      );
      const draft = await createVideoDraft(ownerToken);

      const res = await request(app.getHttpServer())
        .post(`/videos/${draft.id}/upload-parts`)
        .set('Authorization', `Bearer ${strangerToken}`)
        .send({ partNumbers: [1] })
        .expect(403);

      expect((res.body as VideoResponseBody).error).toBe(
        'FORBIDDEN_VIDEO_OWNERSHIP',
      );
    });

    it('returns 404 for an unknown video id', async () => {
      const accessToken = await registerConfirmAndLogin('unknown@example.com');

      const res = await request(app.getHttpServer())
        .post('/videos/00000000-0000-0000-0000-000000000000/upload-parts')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumbers: [1] })
        .expect(404);

      expect((res.body as VideoResponseBody).error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('POST /videos/:id/upload-complete', () => {
    async function uploadSinglePartVideo(
      accessToken: string,
    ): Promise<{ videoId: string; eTag: string }> {
      const partBody = Buffer.from('d'.repeat(6 * 1024 * 1024));
      const draft = await createVideoDraft(accessToken, partBody.length);

      const partsRes = await request(app.getHttpServer())
        .post(`/videos/${draft.id}/upload-parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumbers: [1] })
        .expect(201);
      const [part] = partsRes.body as PresignedPartBody[];

      const putResponse = await fetch(part.url, {
        method: 'PUT',
        body: partBody,
      });
      const eTag = putResponse.headers.get('etag')!.replace(/"/g, '');

      return { videoId: draft.id!, eTag };
    }

    it('completes the upload and transitions the video to processing', async () => {
      const accessToken = await registerConfirmAndLogin('complete@example.com');
      const { videoId, eTag } = await uploadSinglePartVideo(accessToken);

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, eTag }] })
        .expect(204);

      const persisted = await videoRepository.findOneBy({ id: videoId });
      expect(persisted!.status).toBe('processing');
    });

    it('returns 409 when completed twice', async () => {
      const accessToken = await registerConfirmAndLogin(
        'doublecomplete@example.com',
      );
      const { videoId, eTag } = await uploadSinglePartVideo(accessToken);

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, eTag }] })
        .expect(204);

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, eTag }] })
        .expect(409);

      expect((res.body as VideoResponseBody).error).toBe(
        'UPLOAD_ALREADY_COMPLETED',
      );
    });

    it('returns 403 for a caller who does not own the video', async () => {
      const ownerToken = await registerConfirmAndLogin(
        'completeowner@example.com',
      );
      const strangerToken = await registerConfirmAndLogin(
        'completestranger@example.com',
      );
      const { videoId, eTag } = await uploadSinglePartVideo(ownerToken);

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-complete`)
        .set('Authorization', `Bearer ${strangerToken}`)
        .send({ parts: [{ partNumber: 1, eTag }] })
        .expect(403);
    });
  });

  describe('GET /videos/:id', () => {
    it('returns 200 with video detail, no Authorization header required', async () => {
      const accessToken = await registerConfirmAndLogin('detail@example.com');
      const draft = await createVideoDraft(accessToken);

      const res = await request(app.getHttpServer())
        .get(`/videos/${draft.id}`)
        .expect(200);

      const body = res.body as VideoResponseBody;
      expect(body.id).toBe(draft.id);
      expect(body.title).toBe('Draft video');
      expect(body.status).toBe('draft');
      expect(body.createdAt).toBeDefined();
    });

    it('returns 404 for an unknown id', async () => {
      const res = await request(app.getHttpServer())
        .get('/videos/00000000-0000-0000-0000-000000000000')
        .expect(404);

      expect((res.body as VideoResponseBody).error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('GET /videos/:id/stream and GET /videos/:id/download', () => {
    it('returns 404 for an unknown id on both endpoints', async () => {
      const unknownId = '00000000-0000-0000-0000-000000000000';

      const streamRes = await request(app.getHttpServer())
        .get(`/videos/${unknownId}/stream`)
        .expect(404);
      expect((streamRes.body as VideoResponseBody).error).toBe(
        'VIDEO_NOT_FOUND',
      );

      const downloadRes = await request(app.getHttpServer())
        .get(`/videos/${unknownId}/download`)
        .expect(404);
      expect((downloadRes.body as VideoResponseBody).error).toBe(
        'VIDEO_NOT_FOUND',
      );
    });

    it('returns 409 for a video that is still processing', async () => {
      const accessToken = await registerConfirmAndLogin('notready@example.com');
      const { videoId, eTag } = await (async () => {
        const partBody = Buffer.from('e'.repeat(6 * 1024 * 1024));
        const draft = await createVideoDraft(accessToken, partBody.length);
        const partsRes = await request(app.getHttpServer())
          .post(`/videos/${draft.id}/upload-parts`)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({ partNumbers: [1] })
          .expect(201);
        const [part] = partsRes.body as PresignedPartBody[];
        const putResponse = await fetch(part.url, {
          method: 'PUT',
          body: partBody,
        });
        return {
          videoId: draft.id!,
          eTag: putResponse.headers.get('etag')!.replace(/"/g, ''),
        };
      })();

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, eTag }] })
        .expect(204);

      const streamRes = await request(app.getHttpServer())
        .get(`/videos/${videoId}/stream`)
        .expect(409);
      expect((streamRes.body as VideoResponseBody).error).toBe(
        'VIDEO_NOT_READY',
      );

      const downloadRes = await request(app.getHttpServer())
        .get(`/videos/${videoId}/download`)
        .expect(409);
      expect((downloadRes.body as VideoResponseBody).error).toBe(
        'VIDEO_NOT_READY',
      );
    });

    it('redirects to working presigned URLs once the real worker finishes processing', async () => {
      const accessToken = await registerConfirmAndLogin(
        'streamready@example.com',
      );
      const fixtureBuffer = await fs.readFile(FIXTURE_PATH);
      const draft = await createVideoDraft(accessToken, fixtureBuffer.length);

      const partsRes = await request(app.getHttpServer())
        .post(`/videos/${draft.id}/upload-parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumbers: [1] })
        .expect(201);
      const [part] = partsRes.body as PresignedPartBody[];
      const putResponse = await fetch(part.url, {
        method: 'PUT',
        body: fixtureBuffer,
      });
      const eTag = putResponse.headers.get('etag')!.replace(/"/g, '');

      await request(app.getHttpServer())
        .post(`/videos/${draft.id}/upload-complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, eTag }] })
        .expect(204);

      let status = 'processing';
      for (let attempt = 0; attempt < 30 && status !== 'ready'; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const pollRes = await request(app.getHttpServer()).get(
          `/videos/${draft.id}`,
        );
        status = (pollRes.body as VideoResponseBody).status!;
      }
      expect(status).toBe('ready');

      const streamRes = await request(app.getHttpServer())
        .get(`/videos/${draft.id}/stream`)
        .redirects(0)
        .expect(302);
      const streamUrl = streamRes.headers.location;
      expect(streamUrl).toContain('X-Amz-Signature');

      const rangeResponse = await fetch(streamUrl, {
        headers: { Range: 'bytes=0-99' },
      });
      expect(rangeResponse.status).toBe(206);

      const downloadRes = await request(app.getHttpServer())
        .get(`/videos/${draft.id}/download`)
        .redirects(0)
        .expect(302);
      const downloadUrl = downloadRes.headers.location;
      expect(downloadUrl).toContain('response-content-disposition=attachment');
    }, 45000);
  });
});
