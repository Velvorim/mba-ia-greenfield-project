---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-06-23T15:08:12-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-19T14:59:27-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-06-23T15:08:12-03:00"
  docs/phases/phase-03-videos/context.md: "2026-07-19T15:00:30-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-07-19T15:02:03-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver resumable, non-blocking upload of videos up to 10GB directly to object storage, automatic background processing (metadata extraction + thumbnail generation via FFmpeg) through a BullMQ/Redis queue and a dedicated video worker, and streaming/download delivery via presigned storage redirects — establishing the video pipeline foundation that Fases 04-05 build on.

---

## Step Implementations

### SI-03.1 — Dependencies, Config Namespaces, and Docker Compose (storage, queue, worker scaffolding)

**Description:** Install all Phase 03 production dependencies, create `storage` and `queue` config namespaces following the `registerAs` pattern from Phase 01, extend the Joi validation schema, and add the MinIO, Redis, and video-worker services to Docker Compose.

**Technical actions:**

- Install production dependencies in `nestjs-project`: `@nestjs/bullmq@^11.x`, `bullmq@^5.x`, `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`, `fluent-ffmpeg@^2.1.x`, `@types/fluent-ffmpeg` (dev). Install `ts-node-dev` as a dev dependency for the worker's watch-mode entrypoint (SI-03.9).
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `STORAGE_ENDPOINT` (string, default `'http://storage:9000'`), `STORAGE_REGION` (string, default `'us-east-1'`), `STORAGE_ACCESS_KEY` (string, required), `STORAGE_SECRET_KEY` (string, required), `STORAGE_BUCKET` (string, default `'videos'`)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (string, default `'redis'`), `REDIS_PORT` (number, default `6379`)
- Update `src/config/env.validation.ts` — add `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_BUCKET`, `REDIS_HOST`, `REDIS_PORT` to both the `EnvVars` interface and the Joi schema (access/secret key required, rest with defaults). Update `.env.example` with all new variables
- Add to `nestjs-project/compose.yaml`:
  - `storage` — image `minio/minio`, command `server /data --console-address ":9001"`, ports `9000:9000` (S3 API) and `9001:9001` (console), environment `MINIO_ROOT_USER=${STORAGE_ACCESS_KEY}` / `MINIO_ROOT_PASSWORD=${STORAGE_SECRET_KEY}`, healthcheck `curl -f http://localhost:9000/minio/health/live`
  - `redis` — image `redis:7-alpine`, port `6379:6379`, healthcheck `redis-cli ping`
  - `video-worker` — `build: { context: ., dockerfile: Dockerfile.worker }`, volumes bind-mounting the project (same as `nestjs-api`), `depends_on` `db`/`redis`/`storage` (all `condition: service_healthy`), command wired in SI-03.9
  - `nestjs-api` — add `redis` and `storage` to `depends_on` (`condition: service_healthy`)
- Create `nestjs-project/Dockerfile.worker` — `FROM node:25.6.0-slim`, `RUN apt update && apt install -y procps curl ffmpeg`, `WORKDIR /home/node/app`, `USER node`, `CMD ["tail", "-f", "/dev/null"]` (idle placeholder; SI-03.9 wires the real command in Compose, matching `Dockerfile.dev`'s pattern of a build-time-only image with the run command supplied by Compose)

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` brings up `storage`, `redis`, and `video-worker` alongside the existing `db`/`mailpit`/`nestjs-api`; `docker compose ps` shows all as `running`/`healthy`
- `nestjs-api` still starts without errors with all new environment variables provided
- Starting the application without `STORAGE_ACCESS_KEY` causes a Joi validation error at bootstrap — the app does not start
- MinIO console is reachable at `localhost:9001`; Redis responds to `redis-cli -h localhost ping` with `PONG`

---

### SI-03.2 — Video Entity and Migration

**Description:** Create the `Video` entity belonging to a `Channel` (many-to-one — a channel can have many videos), with a status lifecycle and the metadata columns pinned by `phase-03-videos/TD-06`'s Revisions. Generate the migration.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` with columns: `id` (uuid PK generated), `channel_id` (uuid FK → channels, not null), `title` (varchar(200), not null), `status` (enum `'draft' | 'processing' | 'ready' | 'error'`, not null, default `'draft'`), `storage_key` (varchar, not null), `thumbnail_key` (varchar, nullable), `upload_id` (varchar, nullable — cleared once the multipart upload completes), `duration_seconds` (float, nullable), `width` (int, nullable), `height` (int, nullable), `codec` (varchar, nullable), `container_format` (varchar, nullable), `size_bytes` (bigint, nullable), `processing_error` (text, nullable), `created_at` (CreateDateColumn), `updated_at` (UpdateDateColumn). Define `@ManyToOne(() => Channel)` with `@JoinColumn({ name: 'channel_id' })`
- Create `src/videos/videos.module.ts` — `VideosModule` with `TypeOrmModule.forFeature([Video])` in imports, exports `TypeOrmModule`
- Register `VideosModule` in `AppModule` imports
- Generate migration via `npm run migration:generate -- src/database/migrations/CreateVideos` and review the generated SQL (enum type, FK, indexes)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | `status` defaults to `draft`; enum rejects invalid values; FK to `channels` enforced; nullable metadata columns accept `null`; `title` max length |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with `TypeOrmModule.forFeature([Video])` wiring |

**Dependencies:** None

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with all columns, the status enum, and the FK to `channels`
- Inserting a video without a valid `channel_id` fails with a FK violation
- A newly created video has `status = 'draft'` by default
- Inserting a video with an invalid `status` value is rejected by the enum constraint

---

### SI-03.3 — Storage Module

**Description:** Create a `StorageService` wrapping `@aws-sdk/client-s3` for the presigned-multipart-upload flow (TD-03), the bucket/key layout (TD-02), and presigned GET URLs for streaming/download (TD-08). Ensure the target bucket exists on application bootstrap.

**Technical actions:**

- Create `src/storage/storage.module.ts` — `StorageModule`, `@Global()` (both the API and the worker bootstrap need it without re-importing per-feature-module), provides `StorageService`, provides `S3Client` via `useFactory` (inject `storageConfig.KEY`) constructing `new S3Client({ endpoint: cfg.endpoint, region: cfg.region, forcePathStyle: true, credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey } })`
- Create `src/storage/storage.service.ts` — `StorageService` injecting `S3Client` and `storageConfig`. Implement:
  - `buildVideoKey(channelId: string, videoId: string, extension: string): string` — returns `` `${channelId}/${videoId}/original.${extension}` `` (TD-02)
  - `buildThumbnailKey(channelId: string, videoId: string): string` — returns `` `${channelId}/${videoId}/thumbnail.jpg` ``
  - `createMultipartUpload(key: string, contentType: string): Promise<string>` — `CreateMultipartUploadCommand`, returns `UploadId`
  - `getPresignedPartUrl(key: string, uploadId: string, partNumber: number): Promise<string>` — `getSignedUrl` on `UploadPartCommand`, `expiresIn: 3600`
  - `completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; eTag: string }[]): Promise<void>` — `CompleteMultipartUploadCommand` with `Parts` mapped to `{ ETag, PartNumber }`
  - `getObjectStream(key: string): Promise<Readable>` — `GetObjectCommand`, returns the response `Body` (used by the worker to download the original for FFmpeg processing)
  - `uploadBuffer(key: string, body: Buffer, contentType: string): Promise<void>` — `PutObjectCommand` (used by the worker to upload the generated thumbnail)
  - `getPresignedGetUrl(key: string, opts?: { expiresIn?: number; contentDisposition?: string }): Promise<string>` — `getSignedUrl` on `GetObjectCommand` with optional `ResponseContentDisposition`, default `expiresIn: 300`
  - `onModuleInit()` — `HeadBucketCommand`; on `NotFound`, `CreateBucketCommand` (idempotent bucket bootstrap, avoids a separate init container)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.integration-spec.ts` | Integration | Real MinIO: bucket auto-created on init; full multipart lifecycle (create → upload a part via `fetch(presignedUrl, { method: 'PUT', body })` → complete → `HeadObjectCommand` confirms the object exists); presigned GET URL is fetchable and returns the uploaded bytes; `getObjectStream` reads back uploaded content |
| `src/storage/storage.module.spec.ts` | Unit | Module compiles with `S3Client` factory wiring |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- On application boot, the configured bucket exists in MinIO (created automatically if absent)
- A file uploaded via the full presigned multipart flow (create → per-part PUT → complete) is retrievable from MinIO with matching content
- A presigned GET URL grants read access to an object without AWS/MinIO credentials, and expires after `expiresIn` seconds

---

### SI-03.4 — Queue Module

**Description:** Create a `QueueModule` registering the `video-processing` BullMQ queue against Redis, with the retry/backoff policy decided in `phase-03-videos/TD-09`. Shared by both the API (producer) and the worker bootstrap (consumer, SI-03.9).

**Technical actions:**

- Create `src/queue/queue.module.ts` — `QueueModule`, `@Global()`, `imports: [BullModule.forRootAsync({ inject: [queueConfig.KEY], useFactory: (cfg) => ({ connection: { host: cfg.redisHost, port: cfg.redisPort } }) }), BullModule.registerQueueAsync({ name: 'video-processing', useFactory: () => ({ defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } } }) })]`, `exports: [BullModule]`
- Register `QueueModule` in `AppModule` imports

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/queue/queue.module.spec.ts` | Unit | Module compiles with `BullModule.forRootAsync`/`registerQueueAsync` wiring |
| `src/queue/queue.service.integration-spec.ts` | Integration | A job added to the `video-processing` queue (real Redis) is retrievable via `queue.getJobs(['waiting'])` with the expected `defaultJobOptions` (`attempts: 3`, exponential backoff) |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `QueueModule` compiles and connects to the real `redis` Compose service (not mocked)
- A job enqueued to `video-processing` is visible in the queue with the correct default retry/backoff options

---

### SI-03.5 — Video Domain Exceptions

**Description:** Extend the domain exception catalog established in Phase 02 with video-specific errors, reusing the existing generic `DomainExceptionFilter` (no filter changes needed — it already maps any `DomainException` subclass via its `errorCode`/`httpStatus` fields).

**Technical actions:**

- In `src/common/exceptions/domain.exception.ts`, add: `VideoNotFoundException` (404, `VIDEO_NOT_FOUND`), `ForbiddenVideoOwnershipException` (403, `FORBIDDEN_VIDEO_OWNERSHIP`), `VideoNotReadyException` (409, `VIDEO_NOT_READY`), `UploadAlreadyCompletedException` (409, `UPLOAD_ALREADY_COMPLETED`), `InvalidUploadPartsException` (400, `INVALID_UPLOAD_PARTS`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/common/filters/domain-exception.filter.spec.ts` | Unit | Extend existing table-driven cases with the 5 new video exceptions, confirming the filter maps each to its `{ statusCode, error, message }` shape (no new filter logic — proves the existing generic filter already covers new subclasses) |

**Dependencies:** None

**Acceptance criteria:**

- Throwing any of the 5 new exceptions from a service results in the correct `{ statusCode, error, message }` HTTP response, with no changes to `DomainExceptionFilter` itself

---

### SI-03.6 — POST /videos — Draft Creation + Multipart Upload Initiation

**Description:** Implement the endpoint that pre-registers a video as a draft and initiates an S3 multipart upload in the same request, per `phase-03-videos/TD-04`.

**Technical actions:**

- Create `src/videos/dto/create-video.dto.ts` — `CreateVideoDto` with `@IsString() @MinLength(1) @MaxLength(200)` title (required), `@IsInt() @Min(1) @Max(10_737_418_240)` fileSizeBytes (required — 10GB in bytes), `@IsString() @Matches(/^video\//)` contentType (required)
- Create `src/videos/videos.service.ts` — `VideosService` injecting `Repository<Video>`, `StorageService`, and `ChannelsService`. Implement `createDraftAndInitiateUpload(userId: string, dto: CreateVideoDto): Promise<{ video: Video; uploadId: string; partSizeBytes: number; totalParts: number }>` — resolve the caller's channel via `channelsService.findByUserId(userId)` (add this lookup method to `ChannelsService` if absent), create and save a `Video` row (`status: 'draft'`, `storage_key` from `storageService.buildVideoKey()`), call `storageService.createMultipartUpload()`, persist `upload_id`, compute `partSizeBytes = 100 * 1024 * 1024` (100MB, a constant — well within S3/MinIO's 5GB-per-part ceiling for a 10GB file) and `totalParts = Math.ceil(dto.fileSizeBytes / partSizeBytes)`
- Create `src/videos/videos.controller.ts` — `VideosController`, route prefix `'videos'`. Implement `@Post()` (protected by default — no `@Public()`) calling `videosService.createDraftAndInitiateUpload(user.sub, dto)`, returning 201 with `{ id, status, uploadId, partSizeBytes, totalParts }`. Add `@ApiOperation`/`@ApiResponse`/`@ApiBody` Swagger decorators (per `openapi-docs-nestjs/TD-01`'s convention — auto-introspection alone doesn't cover operation/response docs)
- Register `VideosController` and `VideosService` in `VideosModule`; import `StorageModule` is unnecessary (it's `@Global()`), but import `ChannelsModule` explicitly

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Computes `totalParts` correctly for edge sizes (exact multiple, remainder); resolves channel from user; persists draft with correct `storage_key` |
| `src/videos/videos.service.integration-spec.ts` | Integration | Real DB + real MinIO: draft row persisted with `status: 'draft'`; a real multipart upload is created in MinIO (`upload_id` is a valid `UploadId`) |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos` 201 with `{ id, status: 'draft', uploadId, partSizeBytes, totalParts }` for an authenticated user; 401 without a token; 400 when `fileSizeBytes` exceeds 10GB or `contentType` isn't `video/*` |

**Dependencies:** SI-03.2, SI-03.3, SI-03.5

**Acceptance criteria:**

- `POST /videos` with a valid body and a valid access token returns 201; a `videos` row exists with `status = 'draft'` owned by the caller's channel
- The response's `uploadId` corresponds to a real, open multipart upload in MinIO
- `fileSizeBytes` above 10GB or a non-`video/*` `contentType` is rejected with 400
- The endpoint requires authentication (401 without a token)

---

### SI-03.7 — POST /videos/:id/upload-parts — Presigned Part URLs

**Description:** Implement the endpoint that issues presigned `UploadPart` URLs for a set of part numbers, so the client can upload each part directly to storage.

**Technical actions:**

- Create `src/videos/dto/upload-parts.dto.ts` — `UploadPartsDto` with `@IsArray() @ArrayNotEmpty() @IsInt({ each: true }) @Min(1, { each: true })` partNumbers (required, non-empty array)
- Implement `getPresignedPartUrls(videoId: string, userId: string, partNumbers: number[]): Promise<{ partNumber: number; url: string }[]>` in `VideosService` — load video by id (throw `VideoNotFoundException` if absent), verify `video.channel.user_id === userId` (throw `ForbiddenVideoOwnershipException` otherwise), verify `video.status === 'draft'` (throw `UploadAlreadyCompletedException` otherwise), call `storageService.getPresignedPartUrl()` per requested part number, return the list
- Add `@Post(':id/upload-parts')` to `VideosController` (protected), Swagger-decorated

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Ownership check rejects a different user's request; status check rejects when not `draft` |
| `src/videos/videos.service.integration-spec.ts` | Integration | Returned presigned URLs accept a real `PUT` with part bytes against MinIO |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos/:id/upload-parts` 200 with URLs for the owner; 403 for a different authenticated user; 404 for an unknown id |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- The owner of a draft video receives a working presigned URL per requested part number
- A different authenticated user requesting URLs for someone else's video receives 403
- Requesting part URLs for a video that isn't in `draft` status (already completed) returns 409

---

### SI-03.8 — POST /videos/:id/upload-complete — Complete Multipart Upload + Enqueue Processing

**Description:** Implement the endpoint that finalizes the multipart upload and triggers automatic processing by enqueuing a job, per `phase-03-videos/TD-04`. This is the transition point from `draft` to `processing`.

**Technical actions:**

- Create `src/videos/dto/complete-upload.dto.ts` — `CompleteUploadDto` with `parts: { partNumber: number; eTag: string }[]`, `@IsArray() @ArrayNotEmpty() @ValidateNested({ each: true }) @Type(() => UploadPartResultDto)`; `UploadPartResultDto` has `@IsInt() @Min(1)` partNumber and `@IsString() @IsNotEmpty()` eTag
- Implement `completeUpload(videoId: string, userId: string, dto: CompleteUploadDto): Promise<void>` in `VideosService` — ownership + `status === 'draft'` checks (same as SI-03.7, throwing `UploadAlreadyCompletedException` if not draft), call `storageService.completeMultipartUpload()`, update the video row (`status: 'processing'`, `upload_id: null`), enqueue a job on the `video-processing` queue with `{ videoId }` via `@InjectQueue('video-processing') private readonly queue: Queue`
- Add `@Post(':id/upload-complete')` to `VideosController` (protected), Swagger-decorated

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Enqueues with correct `{ videoId }` payload; sets `status: 'processing'`; rejects when not owner or not draft |
| `src/videos/videos.service.integration-spec.ts` | Integration | Real MinIO: multipart upload actually completes (object exists at `storage_key` afterward); real Redis: job appears in the `video-processing` queue with matching `videoId` |
| `test/videos.e2e-spec.ts` | E2E | Full upload flow: `POST /videos` → `POST /videos/:id/upload-parts` → real `PUT` of each part to the returned URLs → `POST /videos/:id/upload-complete` → 204 and video status becomes `processing` |

**Dependencies:** SI-03.7, SI-03.4

**Acceptance criteria:**

- Completing the upload with valid `{ partNumber, eTag }` pairs finalizes the object in storage and flips the video to `status: 'processing'`
- A processing job for the video is enqueued in the same request
- Calling `upload-complete` a second time on the same video returns 409 `UPLOAD_ALREADY_COMPLETED`

---

### SI-03.9 — Video Worker Bootstrap

**Description:** Create the second NestJS application entrypoint (`phase-03-videos/TD-05`) that runs as its own Compose service, consuming the `video-processing` queue.

**Technical actions:**

- Create `src/worker.module.ts` — `WorkerModule` importing `ConfigModule.forRoot({ isGlobal: true, load: [...] })` (same config factories as `AppModule`), `TypeOrmModule.forRootAsync` (same `databaseConfig` factory — no duplication, per the inherited convention), `QueueModule`, `StorageModule`, `TypeOrmModule.forFeature([Video])`, providing `VideoProcessingProcessor` (SI-03.10)
- Create `src/worker.main.ts` — `NestFactory.createApplicationContext(WorkerModule)`; no HTTP listener. Log a startup message; handle `SIGTERM`/`SIGINT` for graceful shutdown (`app.close()`)
- Add npm scripts to `package.json`: `"start:worker": "ts-node -r tsconfig-paths/register src/worker.main.ts"`, `"start:worker:dev": "ts-node-dev -r tsconfig-paths/register --respawn src/worker.main.ts"`, `"start:worker:prod": "node dist/worker.main.js"`
- Update `nestjs-project/compose.yaml`'s `video-worker` service: `command: npm run start:worker:dev` (replacing SI-03.1's idle placeholder) — unlike `nestjs-api` (idle container, manually exec'd per this project's convention), the worker runs continuously by default so the queue is actually consumed during automated test runs, per the assignment's "infra real, exercitada pelos testes" requirement

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker.module.spec.ts` | Unit | `WorkerModule` compiles with `TypeOrmModule.forRootAsync`, `QueueModule`, `StorageModule` wiring |

**Dependencies:** SI-03.4, SI-03.3, SI-03.2

**Acceptance criteria:**

- `docker compose up -d` starts `video-worker` running continuously (not idle) — `docker compose logs video-worker` shows a startup message, and the process stays up (not `tail -f /dev/null`)
- The worker connects to the same Postgres database, Redis, and MinIO as the API, using Compose service names (never `localhost`)

---

### SI-03.10 — Video Processing Processor (FFmpeg metadata + thumbnail)

**Description:** Implement the BullMQ processor that consumes `video-processing` jobs: downloads the original from storage, extracts metadata and a thumbnail via `fluent-ffmpeg` (per `phase-03-videos/TD-06`'s pinned fields/timestamp), uploads the thumbnail, and updates the video's status.

**Technical actions:**

- Generate `test/fixtures/sample.mp4` — a small (~2s, few-hundred-KB) synthetic video via `ffmpeg -f lavfi -i testsrc=duration=2:size=320x240:rate=10 -f lavfi -i sine=duration=2 -shortest test/fixtures/sample.mp4`, run once inside the `video-worker` container (which has `ffmpeg` installed per SI-03.1) and commit the resulting file to the repo — used by SI-03.10's and SI-03.12's integration/E2E tests
- Create `src/videos/processors/video-processing.processor.ts` — `@Processor('video-processing') export class VideoProcessingProcessor extends WorkerHost`. `async process(job: Job<{ videoId: string }>): Promise<void>`:
  1. Load the video (throw if not found — surfaces as a job failure, retried per TD-09)
  2. `storageService.getObjectStream(video.storage_key)` → pipe to a temp file (`os.tmpdir()`)
  3. `ffmpeg.ffprobe(tempFilePath, ...)` → extract `duration_seconds` (`format.duration`), `width`/`height`/`codec` (first video stream), `container_format` (`format.format_name`), `size_bytes` (`format.size`) — the exact field list pinned in `phase-03-videos/TD-06`'s Revisions
  4. `ffmpeg(tempFilePath).screenshots({ timestamps: ['10%'], filename: 'thumbnail.jpg', folder: tmpOutputDir })`, clamping to a 1s minimum offset when `duration_seconds < 10` (so `10%` of a very short video doesn't round to `0`)
  5. `storageService.uploadBuffer(storageService.buildThumbnailKey(...), thumbnailBuffer, 'image/jpeg')`
  6. Update the video row: `status: 'ready'`, all extracted metadata fields, `thumbnail_key`
  7. Clean up temp files in a `finally` block
- Add `@OnWorkerEvent('failed') onFailed(job: Job, err: Error)` — when `job.attemptsMade >= (job.opts.attempts ?? 1)` (retries exhausted per TD-09's `attempts: 3` default), update the video row: `status: 'error'`, `processing_error: err.message`. Do not swallow the error otherwise — let BullMQ's built-in backoff retry

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processors/video-processing.processor.spec.ts` | Unit | Branch logic with mocked `StorageService`/repository boundary: happy path calls in correct order; `onFailed` only updates the video to `error` when attempts are exhausted, not on intermediate retries |
| `src/videos/processors/video-processing.processor.integration-spec.ts` | Integration | Real `ffmpeg` + real MinIO + real DB: process a video pointing at the real `sample.mp4` fixture (uploaded to MinIO first); asserts the video row ends with `status: 'ready'`, correct `duration_seconds`/`width`/`height`/`codec`, and a real thumbnail object exists in MinIO at `thumbnail_key` |

**Dependencies:** SI-03.9, SI-03.3

**Acceptance criteria:**

- A `video-processing` job for a video whose original file is a real MP4 in MinIO results in `status: 'ready'`, populated metadata columns, and a `thumbnail.jpg` object in MinIO
- A job that fails (e.g., corrupt/non-video file) retries per the queue's backoff policy (TD-09) and, only after all attempts are exhausted, flips the video to `status: 'error'` with `processing_error` populated
- The thumbnail is extracted at 10% of the video's duration (or the 1s-minimum clamp for very short videos)

---

### SI-03.11 — GET /videos/:id — Video Detail

**Description:** Implement the read endpoint used to check upload/processing status and retrieve video metadata. Public — no visibility model exists yet (Fase 04 scope); any video is readable by ID.

**Technical actions:**

- Implement `findById(id: string): Promise<Video>` in `VideosService` — throw `VideoNotFoundException` if not found
- Create `src/videos/dto/video-response.dto.ts` — `VideoResponseDto` projecting `id`, `channelId`, `title`, `status`, `durationSeconds`, `width`, `height`, `sizeBytes`, `processingError` (only meaningful when `status: 'error'`), `createdAt`
- Add `@Public() @Get(':id')` to `VideosController`, Swagger-decorated

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `findById` throws `VideoNotFoundException` for an unknown id |
| `test/videos.e2e-spec.ts` | E2E | `GET /videos/:id` 200 with video detail, no `Authorization` header required; 404 for an unknown id |

**Dependencies:** SI-03.2, SI-03.5

**Acceptance criteria:**

- `GET /videos/:id` returns 200 with the video's current status and metadata for any valid id, without authentication
- `GET /videos/:id` for a non-existent id returns 404 with `VIDEO_NOT_FOUND`

---

### SI-03.12 — GET /videos/:id/stream and GET /videos/:id/download — Presigned Redirects

**Description:** Implement the streaming and download endpoints per `phase-03-videos/TD-08` — a stable API URL that 302-redirects to a freshly presigned storage GET URL, letting MinIO/S3 handle `Range`/`206 Partial Content` natively.

**Technical actions:**

- Implement `getStreamUrl(id: string): Promise<string>` in `VideosService` — load video, throw `VideoNotFoundException` if absent, throw `VideoNotReadyException` if `status !== 'ready'`, return `storageService.getPresignedGetUrl(video.storage_key, { expiresIn: 300 })`
- Implement `getDownloadUrl(id: string): Promise<string>` — same checks, `storageService.getPresignedGetUrl(video.storage_key, { expiresIn: 300, contentDisposition: `attachment; filename="${sanitizedTitle}.mp4"` })`
- Add `@Public() @Get(':id/stream')` and `@Public() @Get(':id/download')` to `VideosController` — both use `@Redirect()` with a dynamic return `{ url, statusCode: 302 }`, Swagger-decorated (`@ApiResponse({ status: 302 })`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Throws `VideoNotReadyException` when status isn't `ready`; download URL includes the content-disposition option, stream URL doesn't |
| `test/videos.e2e-spec.ts` | E2E | Full pipeline: upload → wait for the real worker to flip status to `ready` (poll `GET /videos/:id`) → `GET /videos/:id/stream` returns 302 to a MinIO URL that itself responds to a `Range` request with `206`; `GET /videos/:id/download` returns 302 to a URL with `response-content-disposition=attachment...`; both return 409 for a video still `processing`; 404 for unknown id |

**Dependencies:** SI-03.10, SI-03.3, SI-03.11

**Acceptance criteria:**

- `GET /videos/:id/stream` for a `ready` video redirects (302) to a presigned MinIO URL; requesting that URL with a `Range` header returns `206 Partial Content` with the requested byte range
- `GET /videos/:id/download` for a `ready` video redirects to a presigned URL that forces a file download (`Content-Disposition: attachment`)
- Both endpoints return 409 `VIDEO_NOT_READY` for a video still in `draft`/`processing`/`error`, and 404 for an unknown id
- Neither endpoint requires authentication

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | |
| channel_id | uuid | FK → channels.id, not null | Owning channel |
| title | varchar(200) | not null | |
| status | enum | not null, default `'draft'`, values: `'draft'`, `'processing'`, `'ready'`, `'error'` | PostgreSQL enum type |
| storage_key | varchar | not null | Object key of the original file (TD-02: `{channelId}/{videoId}/original.<ext>`) |
| thumbnail_key | varchar | nullable | Set by the worker after processing (TD-02: `{channelId}/{videoId}/thumbnail.jpg`) |
| upload_id | varchar | nullable | S3 multipart `UploadId`; cleared once the upload completes |
| duration_seconds | float | nullable | Set by the worker (TD-06) |
| width | int | nullable | Set by the worker (TD-06) |
| height | int | nullable | Set by the worker (TD-06) |
| codec | varchar | nullable | Set by the worker (TD-06) |
| container_format | varchar | nullable | Set by the worker (TD-06) |
| size_bytes | bigint | nullable | Set by the worker (TD-06) |
| processing_error | text | nullable | Set only when `status = 'error'` after retries are exhausted (TD-09) |
| created_at | timestamp | not null, auto-generated | |
| updated_at | timestamp | not null, auto-generated | |

**Relations:** Video → Channel (many-to-one)
**Indexes:** `(channel_id)` — FK

---

### API Contracts

#### POST /videos (SI-03.6)

**Request headers:**
- Authorization: Bearer `<access_token>`
- Content-Type: application/json

**Request body:**
- title: string, required — 1-200 characters
- fileSizeBytes: integer, required — 1 to 10,737,418,240 (10GB)
- contentType: string, required — must match `video/*`

**Response 201:**
- id: string (uuid)
- status: `"draft"`
- uploadId: string
- partSizeBytes: number
- totalParts: number

**Error responses:**
- 400 validation error: invalid body, `fileSizeBytes` over 10GB, or non-`video/*` `contentType`
- 401: missing/invalid access token

---

#### POST /videos/:id/upload-parts (SI-03.7)

**Request headers:**
- Authorization: Bearer `<access_token>`

**Request body:**
- partNumbers: integer[], required — non-empty

**Response 200:**
- Array of `{ partNumber: number, url: string }`

**Error responses:**
- 401: missing/invalid access token
- 403 FORBIDDEN_VIDEO_OWNERSHIP: caller doesn't own the video's channel
- 404 VIDEO_NOT_FOUND
- 409 UPLOAD_ALREADY_COMPLETED: video isn't in `draft` status

---

#### POST /videos/:id/upload-complete (SI-03.8)

**Request headers:**
- Authorization: Bearer `<access_token>`

**Request body:**
- parts: `{ partNumber: number, eTag: string }[]`, required — non-empty

**Response 204:** No content.

**Error responses:**
- 401, 403 FORBIDDEN_VIDEO_OWNERSHIP, 404 VIDEO_NOT_FOUND, 409 UPLOAD_ALREADY_COMPLETED — same semantics as upload-parts
- 400 INVALID_UPLOAD_PARTS: parts array fails validation or doesn't match the storage-side part list

---

#### GET /videos/:id (SI-03.11)

**Response 200:**
- id, channelId: string (uuid)
- title: string
- status: `"draft" | "processing" | "ready" | "error"`
- durationSeconds, width, height, sizeBytes: number | null
- processingError: string | null
- createdAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND

---

#### GET /videos/:id/stream (SI-03.12)

**Response 302:** Redirect to a presigned storage GET URL (5-minute expiry). The target URL natively supports `Range` requests, returning `206 Partial Content`.

**Error responses:**
- 404 VIDEO_NOT_FOUND
- 409 VIDEO_NOT_READY: video status isn't `ready`

---

#### GET /videos/:id/download (SI-03.12)

**Response 302:** Redirect to a presigned storage GET URL (5-minute expiry) with `response-content-disposition=attachment`.

**Error responses:**
- 404 VIDEO_NOT_FOUND
- 409 VIDEO_NOT_READY: video status isn't `ready`

---

### Authorization Matrix

| Endpoint | Public | Authenticated | Notes |
|----------|--------|----------------|-------|
| POST /videos | | ✓ | Video's channel is derived from the caller |
| POST /videos/:id/upload-parts | | ✓ | Ownership check: caller's channel must own the video |
| POST /videos/:id/upload-complete | | ✓ | Ownership check |
| GET /videos/:id | ✓ | | No visibility model yet (Fase 04) — any id is readable |
| GET /videos/:id/stream | ✓ | | 409 if not `ready` |
| GET /videos/:id/download | ✓ | | 409 if not `ready` |

---

### Error Catalog

Extends the `{ statusCode, error, message }` format established in `phase-02-auth/TD-07`.

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| VIDEO_NOT_FOUND | 404 | Video not found | Any video endpoint referencing an unknown `id` |
| FORBIDDEN_VIDEO_OWNERSHIP | 403 | You do not own this video | Upload-parts/upload-complete called by a user whose channel doesn't own the video |
| VIDEO_NOT_READY | 409 | Video is not ready for streaming or download | `GET /videos/:id/stream` or `/download` when `status !== 'ready'` |
| UPLOAD_ALREADY_COMPLETED | 409 | Upload has already been completed for this video | `upload-parts` or `upload-complete` called when `status !== 'draft'` |
| INVALID_UPLOAD_PARTS | 400 | Invalid upload parts | `upload-complete` with a malformed or empty `parts` array |

---

### Events/Messages — `video-processing` Queue

**Technology:** BullMQ + Redis (`phase-03-videos/TD-01`).

**Job name:** `process`

**Payload:**
```
{ videoId: string (uuid) }
```

**Producer:** `VideosService.completeUpload` (SI-03.8) — enqueues immediately after `CompleteMultipartUploadCommand` succeeds and the video row flips to `status: 'processing'`.

**Consumer:** `VideoProcessingProcessor` (SI-03.10), running in the `video-worker` Compose service (SI-03.9).

**Retry policy (`phase-03-videos/TD-09`):** `attempts: 3`, `backoff: { type: 'exponential', delay: 5000 }` — set as `defaultJobOptions` on the queue (SI-03.4), applies to every job unless overridden per-call.

**On success:** Video row updated — `status: 'ready'`, `duration_seconds`, `width`, `height`, `codec`, `container_format`, `size_bytes`, `thumbnail_key` populated.

**On final failure (all retries exhausted):** `VideoProcessingProcessor`'s `@OnWorkerEvent('failed')` handler updates the video row — `status: 'error'`, `processing_error` set to the last error's message. Intermediate (non-final) failures do NOT touch the video row — BullMQ's backoff retries transparently.

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.3
│   └── SI-03.6
├── SI-03.4
│   └── SI-03.6
└── SI-03.9 (also depends on SI-03.2, SI-03.3, SI-03.4)

SI-03.2 (no deps)
├── SI-03.6
├── SI-03.9
└── SI-03.11

SI-03.5 (no deps)
├── SI-03.6
└── SI-03.11

SI-03.6
└── SI-03.7
    └── SI-03.8
        └── (enqueues job consumed by) SI-03.10

SI-03.9
└── SI-03.10

SI-03.10 + SI-03.3 + SI-03.11
└── SI-03.12
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.3, SI-03.4, SI-03.5 (parallel) → SI-03.6 → SI-03.7 → SI-03.8 → SI-03.9 → SI-03.10 → SI-03.11 → SI-03.12

(SI-03.9 only needs SI-03.2/03.3/03.4 and can run in parallel with SI-03.6/03.7/03.8 once those three land; SI-03.11 only needs SI-03.2/03.5 and can also run earlier in parallel. The linearized order above is the simplest safe sequential path.)

## Deliverables

- [ ] Object storage (MinIO) and message queue (Redis + BullMQ) running as real Docker Compose services, alongside a continuously-running video-worker service
- [ ] `videos` table (migration) linked to `channels`, with a `draft → processing → ready | error` status lifecycle
- [ ] Upload of files up to 10GB via presigned S3 multipart upload — the API never holds the byte stream, satisfying "sem travar o sistema"
- [ ] Video pre-registered as `draft` the moment the upload is initiated (`POST /videos`)
- [ ] Upload completion (`POST /videos/:id/upload-complete`) automatically enqueues background processing
- [ ] Video worker automatically extracts duration + metadata (width, height, codec, container format, size) via `ffprobe`
- [ ] Video worker automatically generates a thumbnail (10% of duration) via `ffmpeg` and stores it in object storage
- [ ] Every video has a unique, non-conflicting public URL (its UUID primary key)
- [ ] Streaming via `GET /videos/:id/stream` — 302 redirect to a presigned storage URL supporting `Range`/`206 Partial Content`, no full download required
- [ ] Download via `GET /videos/:id/download` — same redirect mechanism with `Content-Disposition: attachment`
- [ ] Processing failures retry automatically (3 attempts, exponential backoff) and land the video in `status: 'error'` with a recorded error message only after retries are exhausted
- [ ] All new endpoints authorization-correct: upload endpoints require the caller to own the video's channel; read/stream/download endpoints are public (no visibility model until Fase 04)
- [ ] Swagger documentation for every new endpoint (`openapi-docs-nestjs/TD-01`..`TD-03` conventions)
- [ ] Baseline lint fix from Fase 01/02 code carried forward — zero pre-existing debt entering this phase
- [ ] All SI tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation check passes (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`docker compose exec nestjs-api npm run lint`)
- [ ] Project builds successfully (`docker compose exec nestjs-api npm run build`)
