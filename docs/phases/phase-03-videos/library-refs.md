---
libs:
  "@nestjs/bullmq":
    version: "^11.0.4"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-07-19T15:10:00-03:00"
  "bullmq":
    version: "^5.80.9"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-07-19T15:10:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1090.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-07-19T15:10:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1090.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-07-19T15:10:00-03:00"
  "fluent-ffmpeg":
    version: "^2.1.3"
    context7_id: "/fluent-ffmpeg/node-fluent-ffmpeg"
    fetched_at: "2026-07-19T15:10:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-19T14:59:27-03:00"
---

# library-refs — phase-03-videos

Distilled Context7 doc excerpts for the libraries decided in this phase, scoped to the surfaces `plan-build`/`implement` actually need.

## @nestjs/bullmq

_Decided by: phase-03-videos/TD-01._

Registration (API side — producer only needs `BullModule.registerQueueAsync`, not a processor):

```typescript
BullModule.forRootAsync({
  imports: [ConfigModule],
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: { host: cfg.redisHost, port: cfg.redisPort },
  }),
}),
BullModule.registerQueueAsync({
  name: 'video-processing',
  useFactory: () => ({
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    },
  }),
}),
```

Worker side (TD-05's second NestJS bootstrap) — `@Processor` + `WorkerHost`:

```typescript
@Processor('video-processing')
export class VideoProcessingProcessor extends WorkerHost {
  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    // ffprobe + thumbnail + storage upload + status update
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    // only relevant after `attempts` are exhausted — TD-09's `processing_error` write
  }
}
```

Enqueue from a service (`getQueueToken`):

```typescript
constructor(@InjectQueue('video-processing') private readonly queue: Queue) {}

await this.queue.add('process', { videoId: video.id });
```

## bullmq

_Transitive dependency of `@nestjs/bullmq`; used directly for job-options typing and the `Queue`/`Job` types._

Per-job retry/backoff (overridable per `queue.add()` call, defaults set at queue level above — TD-09):

```typescript
await queue.add(
  'process',
  { videoId },
  { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
);
```

## @aws-sdk/client-s3

_Decided by: phase-03-videos/TD-02, TD-03, TD-08._

Multipart upload lifecycle (TD-03) — `CreateMultipartUploadCommand` → per-part `UploadPartCommand` (presigned, see `@aws-sdk/s3-request-presigner` below) → `CompleteMultipartUploadCommand`:

```typescript
const { UploadId } = await s3.send(
  new CreateMultipartUploadCommand({ Bucket: 'videos', Key: `${channelId}/${videoId}/original.mp4` }),
);

// client uploads each part directly to a presigned UploadPartCommand URL, collecting { ETag, PartNumber }

await s3.send(
  new CompleteMultipartUploadCommand({
    Bucket: 'videos',
    Key: `${channelId}/${videoId}/original.mp4`,
    UploadId,
    MultipartUpload: { Parts: completedParts }, // [{ ETag, PartNumber }, ...]
  }),
);
```

`forcePathStyle: true` is required in the `S3Client` constructor for MinIO compatibility (virtual-hosted-style addressing doesn't apply to a local MinIO endpoint).

## @aws-sdk/s3-request-presigner

_Decided by: phase-03-videos/TD-03 (upload part URLs), TD-08 (streaming/download redirect target)._

```typescript
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// TD-03 — presigned URL for one multipart upload part
const uploadPartUrl = await getSignedUrl(
  s3,
  new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }),
  { expiresIn: 3600 },
);

// TD-08 — presigned GET for streaming (Range passthrough is native to S3/MinIO) or download
const streamUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key }), { expiresIn: 300 });
const downloadUrl = await getSignedUrl(
  s3,
  new GetObjectCommand({
    Bucket,
    Key,
    ResponseContentDisposition: `attachment; filename="${title}.mp4"`,
  }),
  { expiresIn: 300 },
);
```

`expiresIn` defaults to 900s if omitted — TD-08's redirect target should use a short TTL (issued fresh on every `GET /videos/:id/stream` request per the TD).

## fluent-ffmpeg

_Decided by: phase-03-videos/TD-06 (Recommendation + Revisions pin the exact fields/timestamp used below)._

Metadata extraction (`ffprobe`) — maps to the `videos` table columns pinned in TD-06's Revisions:

```typescript
ffmpeg.ffprobe(filePath, (err, metadata) => {
  const videoStream = metadata.streams.find((s) => s.codec_type === 'video');
  const fields = {
    duration_seconds: parseFloat(metadata.format.duration),
    width: videoStream.width,
    height: videoStream.height,
    codec: videoStream.codec_name,
    container_format: metadata.format.format_name,
    size_bytes: parseInt(metadata.format.size, 10),
  };
});
```

Thumbnail extraction — pinned timestamp (10% of duration, per TD-06's Revisions):

```typescript
ffmpeg(filePath)
  .on('end', () => {
    /* upload the generated file to storage per TD-02's key layout */
  })
  .screenshots({
    timestamps: ['10%'],
    filename: 'thumbnail.jpg',
    folder: tmpOutputDir,
  });
```

`.screenshots()` (aliases: `.thumbnail()`, `.thumbnails()`) writes to local disk — the worker uploads the generated file to storage (TD-02's key layout) as a separate step; there is no direct ffmpeg→S3 streaming in this library.
