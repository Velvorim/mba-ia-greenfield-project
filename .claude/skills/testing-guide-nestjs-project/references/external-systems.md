> Part of the `testing-guide-nestjs-project` skill (see `../SKILL.md`).

# External System Strategies

How each external system is handled in tests. These strategies were confirmed with the team.

---

## PostgreSQL — Real (Docker)

**Strategy:** Real database via the Docker `db` service (already in `compose.yaml`).

**Connection config for tests:**
```typescript
{
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USERNAME ?? 'streamtube',
  password: process.env.DB_PASSWORD ?? 'streamtube',
  database: process.env.DB_DATABASE ?? 'streamtube',
  synchronize: true, // auto-create tables in test setup
}
```

**Test isolation:**
- Use `dataSource.query('DELETE FROM "table_name"')` to clean tables between tests
- Do NOT use `repository.delete({})` — throws `Empty criteria(s) are not allowed`
- Alternative: `repository.clear()` (truncates the table)
- For complex foreign key chains, delete in reverse dependency order or use `TRUNCATE ... CASCADE`
- Use `beforeEach` for cleanup to ensure each test starts with a clean state

**Entity setup:**
- Use `synchronize: true` in test DataSource to auto-create tables from entities
- For integration tests, import only the entities needed by the test — not all entities
- For E2E tests, import `AppModule` which includes all entities via their domain modules

---

## Object Storage — Real (MinIO, Docker)

**Strategy:** Real S3-compatible object storage via the `storage` (MinIO) Docker Compose service — same `@aws-sdk/client-s3` API in dev, test, and prod (S3 in production). No local-filesystem adapter or mocking: `phase-03-videos/TD-02`/`TD-03` commit to S3-compatible storage with no filesystem fallback in the architecture, and per this project's testing policy, external systems reachable via Compose are exercised for real, not simulated.

**Approach:**
- Point `@aws-sdk/client-s3` at the Compose service name (`http://storage:9000`), never `localhost` — same Docker-networking rule as every other service (`db`, `mailpit`)
- Integration tests use a real bucket in the running MinIO instance (created once at container init, per `phase-03-videos/TD-02`'s bucket/key layout)
- Clean up test objects in `afterEach`/`afterAll` via `DeleteObjectCommand`/`DeleteObjectsCommand` — do not leave test fixtures accumulating in the bucket between runs

**Setup pattern:**
```typescript
// In test module setup
{
  provide: 'STORAGE_CONFIG',
  useValue: {
    endpoint: process.env.STORAGE_ENDPOINT ?? 'http://storage:9000',
    region: 'us-east-1',
    forcePathStyle: true, // required for MinIO
    credentials: {
      accessKeyId: process.env.STORAGE_ACCESS_KEY ?? 'streamtube',
      secretAccessKey: process.env.STORAGE_SECRET_KEY ?? 'streamtube123',
    },
  },
}
```

**Integration test:**
```typescript
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

describe('StorageService (integration)', () => {
  const testKey = `test/${crypto.randomUUID()}.txt`;

  afterEach(async () => {
    await s3Client.send(new DeleteObjectCommand({ Bucket: 'videos', Key: testKey }));
  });

  it('should upload and retrieve a file', async () => {
    const buffer = Buffer.from('test content');
    await storageService.upload(buffer, testKey);

    const retrieved = await storageService.get(testKey);
    expect(retrieved.toString()).toBe('test content');
  });
});
```

---

## Message Queue — Real (BullMQ + Redis, Docker)

**Strategy:** Real Redis-backed queue in Docker via `@nestjs/bullmq` — decided in `phase-03-videos/TD-01` (BullMQ + Redis). A `redis` service runs in `compose.yaml` alongside `db` and `mailpit`; the video worker (`phase-03-videos/TD-05`) is a second Compose service consuming the same queue.

**Configure:**
- A `redis` service in `compose.yaml` (image `redis:7` or similar), reached via the Compose service name (`redis`), never `localhost`
- Test isolation: use a dedicated queue name per test suite, or clean the queue between tests (`queue.drain()` / `queue.obliterate()`)
- For publisher tests: assert the job is enqueued with correct data
- For consumer tests: submit a job and assert the processing outcome (real FFmpeg run against a small fixture video + the real `storage` service — not mocked, per this project's "don't simulate what Compose can run for real" policy)

**Setup pattern (BullMQ example):**
```typescript
// In test module
BullModule.forRoot({
  connection: {
    host: process.env.REDIS_HOST ?? 'localhost',
    port: Number(process.env.REDIS_PORT ?? 6379),
  },
}),
BullModule.registerQueue({ name: 'video-processing' }),
```

```typescript
describe('VideoService (integration - queue)', () => {
  it('should enqueue a processing job on upload', async () => {
    await videoService.upload(videoData);

    const queue = module.get<Queue>(getQueueToken('video-processing'));
    const jobs = await queue.getJobs(['waiting']);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data).toEqual(
      expect.objectContaining({ videoId: expect.any(String) }),
    );
  });
});
```

---

## Email — Mailpit (Real SMTP Capture)

**Strategy:** Mailpit — a local SMTP server that captures all emails for inspection via its API. No emails are actually delivered.

**Setup:**
- Add Mailpit to `compose.yaml`:
```yaml
mailpit:
  image: axllent/mailpit
  ports:
    - "1025:1025"   # SMTP
    - "8025:8025"   # Web UI / API
```

**NestJS configuration:**
```typescript
// In mail module or config
{
  transport: {
    host: process.env.SMTP_HOST ?? 'localhost',
    port: Number(process.env.SMTP_PORT ?? 1025),
  },
}
```

**Integration test:**
```typescript
describe('MailService (integration)', () => {
  beforeEach(async () => {
    // Clear all captured emails via Mailpit API
    await fetch('http://localhost:8025/api/v1/messages', { method: 'DELETE' });
  });

  it('should send confirmation email', async () => {
    await mailService.sendConfirmation('user@test.com', 'token-123');

    // Query Mailpit API for captured emails
    const response = await fetch('http://localhost:8025/api/v1/messages');
    const data = await response.json();

    expect(data.messages).toHaveLength(1);
    expect(data.messages[0].To[0].Address).toBe('user@test.com');
    expect(data.messages[0].Subject).toContain('confirm');
  });
});
```

**Key points:**
- Mailpit captures ALL emails — no mocking, no side effects
- Use Mailpit's REST API (`http://localhost:8025/api/v1/messages`) to inspect sent emails
- Clear captured emails in `beforeEach` to ensure test isolation
- Web UI at `http://localhost:8025` for manual debugging
- Tests the full SMTP transport path — if the SMTP config is wrong, the test fails
