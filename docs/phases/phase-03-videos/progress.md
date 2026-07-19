# phase-03-videos — Progress

**Status:** in progress
**SIs:** 2/12 completed

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Compose (storage, queue, worker scaffolding)
- **Status:** completed
- **Tests:** 144/144 unit+integration passing (full suite, no regressions)
- **Observations:** Added `storage` (MinIO), `redis`, and `video-worker` (idle placeholder, wired for real in SI-03.9) services to compose.yaml. `env.validation.integration-spec.ts`'s `requiredEnv` fixture needed `STORAGE_ACCESS_KEY`/`STORAGE_SECRET_KEY` added (now required env vars). Also fixed the same `MAIL_FROM` unquoted-angle-bracket shell-parsing bug in `.env.example` that had already been fixed in `.env` during environment setup. Noted `fluent-ffmpeg@2.1.3` carries an npm `DEPRECATED` flag not caught during research — documented as a TD-06 Revision, decision unchanged (administrative flag, not functional risk).

### SI-03.2 — Video Entity and Migration
- **Status:** completed
- **Tests:** 151/151 unit+integration passing (full suite, no regressions); 7 new (`video.entity.integration-spec.ts`: 6, `videos.module.spec.ts`: 1)
- **Observations:** Added `Channel.videos` inverse `OneToMany` relation (bidirectional relation convention from `nestjs-entities.md`) — this required adding `Video` to every test file's explicit `createTestDataSource([...])` entity array that already included `Channel` (9 files), since TypeORM's metadata builder fails to resolve `Channel#videos` when the target entity isn't registered in that DataSource. Added `videos` cleanup to `cleanAllTables()`, ordered before `channels` (FK). Found and fixed a real bug while doing this: `migrations.integration-spec.ts` ran its `DROP TABLE ... CASCADE` cleanup statements concurrently via `Promise.all`, which deadlocks in Postgres once a FK/CASCADE dependency exists between two of the dropped tables (`videos` → `channels`, introduced by this SI) — sequential `DROP TABLE IF EXISTS ... CASCADE` calls fixed it, and the test now also covers the `videos` table's migration apply/revert.
