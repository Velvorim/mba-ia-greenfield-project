# phase-03-videos — Progress

**Status:** in progress
**SIs:** 5/12 completed

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Compose (storage, queue, worker scaffolding)
- **Status:** completed
- **Tests:** 144/144 unit+integration passing (full suite, no regressions)
- **Observations:** Added `storage` (MinIO), `redis`, and `video-worker` (idle placeholder, wired for real in SI-03.9) services to compose.yaml. `env.validation.integration-spec.ts`'s `requiredEnv` fixture needed `STORAGE_ACCESS_KEY`/`STORAGE_SECRET_KEY` added (now required env vars). Also fixed the same `MAIL_FROM` unquoted-angle-bracket shell-parsing bug in `.env.example` that had already been fixed in `.env` during environment setup. Noted `fluent-ffmpeg@2.1.3` carries an npm `DEPRECATED` flag not caught during research — documented as a TD-06 Revision, decision unchanged (administrative flag, not functional risk).

### SI-03.2 — Video Entity and Migration
- **Status:** completed
- **Tests:** 151/151 unit+integration passing (full suite, no regressions); 7 new (`video.entity.integration-spec.ts`: 6, `videos.module.spec.ts`: 1)
- **Observations:** Added `Channel.videos` inverse `OneToMany` relation (bidirectional relation convention from `nestjs-entities.md`) — this required adding `Video` to every test file's explicit `createTestDataSource([...])` entity array that already included `Channel` (9 files), since TypeORM's metadata builder fails to resolve `Channel#videos` when the target entity isn't registered in that DataSource. Added `videos` cleanup to `cleanAllTables()`, ordered before `channels` (FK). Found and fixed a real bug while doing this: `migrations.integration-spec.ts` ran its `DROP TABLE ... CASCADE` cleanup statements concurrently via `Promise.all`, which deadlocks in Postgres once a FK/CASCADE dependency exists between two of the dropped tables (`videos` → `channels`, introduced by this SI) — sequential `DROP TABLE IF EXISTS ... CASCADE` calls fixed it, and the test now also covers the `videos` table's migration apply/revert.

### SI-03.3 — Storage Module
- **Status:** completed
- **Tests:** 156/156 unit+integration passing (full suite, no regressions); 5 new (`storage.service.integration-spec.ts`: 4, `storage.module.spec.ts`: 1)
- **Observations:** `StorageModule` is `@Global()` (both API and the future worker bootstrap need `StorageService` without re-importing per feature module). `onModuleInit`'s bucket bootstrap (`HeadBucketCommand` -> `CreateBucketCommand` on `NotFound`) only runs when the Nest application lifecycle actually starts (`app.init()`), not on bare `Test.createTestingModule().compile()` -- both the module test and the service integration test call `createNestApplication()` + `app.init()` explicitly. Verified the full presigned-multipart-upload lifecycle for real against the `storage` (MinIO) Compose service: `CreateMultipartUploadCommand` -> presigned `UploadPartCommand` URL -> real `fetch(url, { method: 'PUT' })` from inside the test -> `CompleteMultipartUploadCommand` -> object readable back via both `HeadObjectCommand` and a presigned `GetObjectCommand` URL.

### SI-03.4 — Queue Module
- **Status:** completed
- **Tests:** 158/158 unit+integration passing (full suite, no regressions); 2 new (`queue.module.spec.ts`: 1, `queue.service.integration-spec.ts`: 1)
- **Observations:** `QueueModule` is `@Global()`, mirroring `StorageModule`. `defaultJobOptions` (attempts: 3, exponential backoff 5000ms, per TD-09) set at `registerQueueAsync` level so every `queue.add()` call inherits them without repeating options at each call site. Confirmed against real Redis: job data and options round-trip correctly through `queue.getJobs(['waiting'])`. BullMQ leaves a Redis connection warm after `app.close()` (`Jest did not exit one second after...` warning) even with `queue.close()` in `afterAll` — cosmetic Jest warning, not a hang or failure; full suite runs clean and exits normally.

### SI-03.5 — Video Domain Exceptions
- **Status:** completed
- **Tests:** 163/163 unit+integration passing (full suite, no regressions); 5 new filter cases
- **Observations:** No changes to `DomainExceptionFilter` itself needed — it already maps any `DomainException` subclass generically via `errorCode`/`httpStatus`, confirmed by the 5 new table-driven test cases passing unmodified.
