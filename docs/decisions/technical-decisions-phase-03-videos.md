---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-07-19
scope_description: "Object storage usage (buckets/keys), background processing queue, resumable large-file upload strategy, video worker execution model, FFmpeg-based metadata/thumbnail extraction, unique video URL, streaming/download delivery, and video status lifecycle for Fase 03 (Upload e Processamento de Vídeos)."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers video pre-registration, presigned upload issuance, upload-completion handling, the processing queue, the video worker (FFmpeg), streaming/download endpoints, and the videos table.
- `next-frontend/` — out of scope for this phase per the assignment brief ("fora do escopo desta fase"). No open decision in this document.

**Object storage engine is not an open decision.** The project plan and architecture diagram (`docs/diagrams/software-arch.mermaid`) already pin it to S3-compatible storage — MinIO locally in Docker, swappable for AWS S3 in production, both driven by the same `@aws-sdk/client-s3` API. What this document decides is **how** the platform uses that storage (bucket/key layout, presigned upload flow) — see TD-02 — not which storage engine to run.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/diagrams/software-arch.mermaid` draws a `Message Queue` container between the API and the Video Worker with the technology explicitly marked `TBD` — this is the one genuinely open stack decision of the phase. The queue must reliably hand off "process this video" jobs from the API to a separate worker process, survive worker restarts, and support retries for transient FFmpeg failures.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`)
- Redis-backed job queue with first-class NestJS integration (`@nestjs/bullmq@11.0.4`, `bullmq@5.80.9`, matching the installed NestJS 11 major). Producers call `queue.add()`; a `@Processor`/`WorkerHost` class in the worker process consumes jobs. Built-in retries with configurable backoff, job states, and events (`completed`, `failed`, `stalled`).
- **Pros:** Official NestJS module (`BullModule.forRootAsync` / `registerQueueAsync`), so DI, config injection, and testing follow the exact patterns already used for `TypeOrmModule`/`JwtModule` in this codebase. Retries/backoff/dead-letter handling built in — directly covers "what happens on processing failure". Redis is a single lightweight container to add to Compose. Very active maintenance (BullMQ ships weekly).
- **Cons:** Adds Redis as new infrastructure (new Compose service, new failure mode to operate). In-flight jobs are lost if Redis data isn't persisted (mitigated by Redis AOF/RDB persistence, which is a one-line Compose config).

### Option B: RabbitMQ (`@nestjs/microservices` AMQP transport + `amqplib`)
- Full AMQP broker. NestJS's `@nestjs/microservices` (`v11.1.28`) has a built-in RMQ transport (`ClientProxy` + `@MessagePattern`/`@EventPattern`). `amqplib@2.0.1` is the underlying driver.
- **Pros:** Industry-standard broker, protocol-level delivery guarantees (ack/nack, dead-letter exchanges), scales to multi-consumer/multi-exchange topologies if the platform grows more messaging use cases later.
- **Cons:** Heavier operational footprint (management UI, exchange/queue/binding concepts) for a single job type ("process one video"). NestJS's microservices RMQ transport is designed around request/response and event patterns, not job-queue semantics (progress, retries-with-backoff, delayed jobs) — those would have to be hand-rolled on top of raw AMQP. Steeper learning curve than the phase warrants.

### Option C: pg-boss (PostgreSQL-backed queue)
- Job queue implemented entirely on top of PostgreSQL (`pg-boss@12.26.1`, actively maintained major v12), using `SELECT ... FOR UPDATE SKIP LOCKED` polling. No new infrastructure — reuses the `db` Postgres instance already in Compose.
- **Pros:** Zero new containers — video processing jobs live in the same Postgres already running. Transactional enqueue is trivial (insert the video row and enqueue the job in the same DB transaction). Simpler Compose topology.
- **Cons:** Polling-based (not push-based) — adds periodic query load to the same database serving the rest of the API, competing for connections during video processing bursts. No official NestJS integration — DI wiring, config, and testing conventions would be hand-rolled, unlike BullMQ's first-class module. Diverges from the architecture diagram's explicit separate `Message Queue` container.

**Recommendation:** **Option A (BullMQ + Redis)** — the official `@nestjs/bullmq` module reuses this project's established `forRootAsync`/DI conventions with the least new ceremony, ships retry/backoff out of the box (needed for TD-09's failure handling), and Redis is the lightest new container of the three options while still matching the architecture diagram's intent of a dedicated queue container.

**Decision:** A (BullMQ + Redis)

---

## TD-02: Object Storage Bucket & Key Organization

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The storage engine itself (S3-compatible, MinIO locally) is fixed by the project plan. What remains open is how videos and thumbnails are organized into buckets/keys, since this shapes the presigned-upload flow (TD-03), the streaming/download URLs (TD-08), and any future per-channel bulk operations (Fase 04's channel management).

**Options:**

### Option A: Single bucket, hierarchical key `{channelId}/{videoId}/original.<ext>` and `{channelId}/{videoId}/thumbnail.jpg`
- One `videos` bucket in MinIO/S3; every object key is prefixed by the owning channel, then the video, then the asset name.
- **Pros:** One bucket to provision in Compose/MinIO init. Channel-prefixed keys give a natural boundary for future bulk operations (e.g., deleting/exporting a channel's videos) without a DB join. Matches the DB relationship (video belongs to channel) directly in the storage layout.
- **Cons:** Coupling channel ID into the key means a (hypothetical, unplanned) channel-transfer feature would require an object copy/move, not just a DB update.

### Option B: Two buckets (`videos`, `thumbnails`), flat key `{videoId}.<ext>` in each
- Separate buckets per asset type, keyed only by video ID.
- **Pros:** Per-asset-type bucket policies (e.g., different cache/lifecycle rules for thumbnails vs. originals) are simpler to configure since they don't share a bucket.
- **Cons:** Two buckets to provision instead of one. No channel grouping — a channel-wide operation requires a DB query to enumerate video IDs first either way, so Option A's grouping benefit is lost without gaining anything here.

### Option C: Single bucket, flat key `{videoId}/original.<ext>` and `{videoId}/thumbnail.jpg` (no channel prefix)
- Same as Option A but drops the channel segment.
- **Pros:** Simplest possible key scheme; video ID alone is already globally unique (UUID).
- **Cons:** Loses the channel-grouping benefit of Option A for no real simplification (the video ID segment is still required either way).

**Recommendation:** **Option A** — a single bucket keeps MinIO provisioning trivial (one bucket, created once at container init), and the channel-prefixed key mirrors the actual data ownership (`channel 1:1 video[]`) without adding real cost over Option C.

**Decision:** A (Single bucket, `{channelId}/{videoId}/...` keys)

---

## TD-03: Large File Upload Strategy (up to 10GB, non-blocking, resumable)

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** `docs/project-plan.md` §4 explicitly calls out that the 10GB upload "precisa ser feito de forma que não trave o sistema **e permita retomar em caso de falha de conexão**" — both non-blocking *and* resumable. This also constrains TD-01: whichever mechanism is chosen here determines what the API actually does when an upload begins (issue a URL vs. accept a stream). Depends on TD-02 (bucket/key layout) for where presigned URLs point.

**Options:**

### Option A: Presigned S3 Multipart Upload (client-orchestrated)
- The client splits the file into parts (e.g., 100–200MB each — S3/MinIO's multipart API allows parts up to 5GB, well within a 10GB file split into a handful of parts). For each part, the client asks the API for a presigned `UploadPart` URL (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, both `v3.1090.0`) and PUTs the bytes directly to storage. On the last part, the client calls the API to complete the multipart upload (`CompleteMultipartUpload`). The API's own request/response cycle for each of these calls is milliseconds — it never touches the video bytes.
- **Pros:** API process never holds the byte stream open — directly satisfies "não travar o sistema". Resumable at part granularity: a dropped connection only requires re-uploading the failed part(s), not the whole file. This is the same mechanism S3-based video platforms use in practice. `@aws-sdk/lib-storage`'s `Upload` helper (also `v3.1090.0`) can even manage part orchestration client-side if a Node-based uploader is used instead of a browser.
- **Cons:** More moving parts than a single PUT — the API needs endpoints for initiate/get-part-urls/complete, and the client needs multipart-aware upload logic (out of scope for this phase's frontend work, but the contract must anticipate it).

### Option B: tus resumable protocol (byte-level resumability)
- Implement the [tus](https://tus.io/) protocol via a `tusd` sidecar (or a Node tus-server) configured with an S3 storage backend. Uploads resume from the exact byte offset after a disconnect, not just the last completed part.
- **Pros:** Finer-grained resumability than S3 multipart (byte offset vs. part boundary). Well-specified open protocol with mature client libraries (`tus-js-client`).
- **Cons:** Adds a new infrastructure component (`tusd` or equivalent) beyond what the architecture diagram anticipates. Requires an extra hop/sync step to land the file in the project's actual `videos` bucket in the chosen key layout (TD-02) after tus completes the upload. Higher operational surface for a resumability improvement (byte vs. part granularity) that is unlikely to matter in practice for a course-scoped project.

### Option C: Streaming proxy through the API (multipart/form-data piped to storage)
- The client `POST`s the file as `multipart/form-data`; the API streams the incoming request body directly to storage (e.g., via `@aws-sdk/lib-storage`'s `Upload`) without buffering it fully in memory.
- **Pros:** Simplest client-side implementation — a single HTTP POST, no presigned-URL choreography.
- **Cons:** **Disqualifying for this phase's explicit requirement.** Even though the bytes aren't buffered in memory, the full 10GB transfer still occupies one long-lived API connection/worker thread for its entire duration — this is exactly the "segurar a API durante o envio" the assignment calls out as the wrong path. No resumability: a dropped connection mid-transfer restarts the whole 10GB upload.

**Recommendation:** **Option A (Presigned S3 Multipart Upload)** — satisfies both stated requirements (non-blocking, resumable) with infrastructure the project already has (S3-compatible storage, no new component), at a complexity cost that is justified by the requirement, unlike Option C's simplicity which fails the requirement outright.

**Decision:** A (Presigned S3 Multipart Upload)

---

## TD-04: Upload Completion & Processing Trigger

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The assignment requires the video row to be pre-created as a draft **when the upload starts** (before any bytes arrive) and processing to begin automatically **when the upload finishes**. Since TD-03 moves the actual byte transfer out of the API's hands (direct-to-storage), the API needs an explicit signal for "upload finished" to flip status and enqueue the processing job (TD-01).

**Options:**

### Option A: Client-driven completion callback
- After the client completes the S3 multipart upload (TD-03's last step), it calls a dedicated API endpoint (e.g., `POST /videos/:id/complete-upload`) confirming completion. The API transitions the video from `draft` to `processing` and enqueues the FFmpeg job in the same request.
- **Pros:** No new infrastructure. Simple, synchronous, easy to test end-to-end in this phase's e2e suite (call start → upload parts directly to MinIO in the test → call complete → assert job enqueued). Matches the draft→processing transition the assignment describes as a direct consequence of an API call.
- **Cons:** Trusts the client to make the callback — a client that crashes after finishing the byte transfer but before calling back leaves the video stuck in `draft` with an orphaned object in storage. Acceptable for this phase's scope (a reconciliation/sweep job is a reasonable future-phase concern, not a Fase 03 deliverable) but worth naming explicitly.

### Option B: Storage event notifications (MinIO bucket notifications)
- Configure MinIO to emit a bucket notification (webhook or AMQP/Redis target) when the final multipart object is created, and have the API (or worker) react to that event instead of a client callback.
- **Pros:** Decoupled from client behavior — completion is detected even if the client disconnects immediately after the last byte is sent.
- **Cons:** Adds MinIO-specific configuration (notification targets) that either requires the same queue infra (circular dependency on TD-01's choice) or a dedicated webhook receiver — meaningfully more infrastructure for a gap (client crash after upload, before callback) that Option A already accepts as a known, documented limitation.

**Recommendation:** **Option A (Client-driven completion callback)** — matches the phase's scope and testability needs; the orphaned-draft edge case is a documented limitation, not a blocker, and doesn't justify the added MinIO event-notification wiring this early.

**Decision:** A (Client-driven completion callback)

---

## TD-05: Video Worker Execution Model

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The architecture diagram draws the Video Worker as a separate container from the API. What's open is whether that container runs a second bootstrap of the same NestJS codebase (sharing entities, config, domain exceptions) or a fully standalone script. Depends on TD-01 (the worker is a queue consumer, so its shape follows the chosen queue client).

**Options:**

### Option A: Second NestJS application bootstrap in the same codebase (`src/worker.main.ts`)
- A second entrypoint (`NestFactory.createApplicationContext`) in `nestjs-project/`, wiring only the modules the worker needs (TypeORM, the Videos module's processor, config) — no HTTP server. Runs as its own Compose service (`node dist/worker.main.js`) built from the same image as the API.
- **Pros:** Reuses every entity, DTO, config module, and domain exception already defined for the API — no duplication, no drift between what the API writes to the DB and what the worker reads/writes. Follows this project's established layered-architecture rules (`nestjs-layer-separation.md`) and DI conventions directly. `@Processor`/`WorkerHost` (TD-01, Option A) is itself a NestJS provider, so this is BullMQ's intended integration shape.
- **Cons:** The worker container ships the full Nest DI container even though it only needs a slice of it — slightly heavier boot than a minimal script (negligible for a background worker that isn't latency-sensitive).

### Option B: Standalone lightweight Node.js worker (own minimal script, no Nest)
- A separate small Node.js process with its own minimal dependency set (queue client, `pg`, FFmpeg wrapper) that talks to the same Postgres database via hand-written SQL or a lightweight query builder, independent of the NestJS module tree.
- **Pros:** Minimal footprint, fast boot, no Nest DI overhead.
- **Cons:** Duplicates entity/column definitions (or hand-writes raw SQL) instead of reusing the TypeORM entities already defined in `src/videos/entities/`, creating a real drift risk between API and worker over time. Discards this project's established patterns (repository access via TypeORM, domain exceptions, config validation) for no benefit proportional to the cost, directly conflicting with the project's "reuse patterns, don't reinvent" principle for this phase.

**Recommendation:** **Option A (second NestJS bootstrap, same codebase)** — reusing the Videos entity, repository, and config directly eliminates an entire class of API/worker drift bugs, and BullMQ's `@Processor` pattern is designed for exactly this shape.

**Decision:** A (Second NestJS bootstrap, same codebase)

---

## TD-06: FFmpeg Invocation Strategy (metadata + thumbnail extraction)

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The worker (TD-05) needs to run `ffprobe` (duration/metadata) and `ffmpeg` (thumbnail frame extraction) against the uploaded video. This decision is about how Node code invokes those binaries, and how the binaries themselves get into the worker's Docker image. Depends on TD-05 (this code lives inside the worker process).

**Options:**

### Option A: `fluent-ffmpeg` wrapper + apt-installed `ffmpeg`/`ffprobe` binaries
- `fluent-ffmpeg@2.1.3` (actively published — last release May 2025) provides a fluent API over the CLI: `.ffprobe()` for metadata, `.screenshots()` for frame/thumbnail extraction, `.output()` for transcoding if ever needed. The worker's Dockerfile installs `ffmpeg` via `apt-get`, the same pattern already used for `procps`/`curl` in `Dockerfile.dev`.
- **Pros:** Readable, well-documented API for the two specific operations needed (probe + screenshot) instead of hand-parsing CLI output. `apt-get install ffmpeg` matches this project's existing Dockerfile convention exactly — no new binary-management strategy to introduce. No platform-binary compatibility concerns since apt installs the binary for the container's actual OS/arch.
- **Cons:** One more npm dependency, and `fluent-ffmpeg`'s API sits on top of shelling out to the CLI either way — it's a convenience layer, not a native binding.

### Option B: Direct `child_process` invocation of `ffmpeg`/`ffprobe` (no wrapper library)
- Spawn `ffprobe -print_format json -show_format -show_streams <file>` and `ffmpeg -i <file> -ss <t> -frames:v 1 <thumb>` directly via Node's `child_process`, parsing stdout JSON for metadata.
- **Pros:** Zero additional npm dependency; full transparency into exact CLI flags used.
- **Cons:** Hand-rolled process spawning, argument escaping, and stdout parsing for functionality `fluent-ffmpeg` already provides cleanly — more code to write and test for the same two operations, with no compensating benefit here.

### Option C: `ffmpeg-static`/`ffprobe-static` prebuilt npm binaries + `fluent-ffmpeg`
- Same as Option A but binaries come from `ffmpeg-static@5.3.0`/`ffprobe-static@3.1.0` (prebuilt platform binaries bundled via npm) instead of `apt-get`.
- **Pros:** No `apt-get install` step in the Dockerfile; binaries pinned by npm lockfile alongside other dependencies.
- **Cons:** Adds ~80MB of prebuilt binaries to `node_modules`, one per supported platform, most of which is dead weight in a Docker image that only ever runs on one platform. Diverges from this project's existing "install system tools via apt in the Dockerfile" convention (already used for `curl`, `procps`) for no real gain over Option A.

**Recommendation:** **Option A (`fluent-ffmpeg` + apt-installed binaries)** — matches the existing Dockerfile convention for system tools, keeps the image lean (one platform-correct binary via apt instead of a multi-platform npm bundle), and `fluent-ffmpeg`'s probe/screenshot API is a direct fit for the two operations this phase needs.

**Decision:** A (`fluent-ffmpeg` + apt-installed binaries)

**Libraries:** `fluent-ffmpeg@^2.1.x`

**Revisions:**
- 2026-07-19 — Pinned the concrete `ffprobe` output fields persisted to the `videos` table: `duration_seconds` (float), `width`/`height` (px, from the first video stream), `codec` (video stream codec name), `container_format` (from `format.format_name`), `size_bytes` (from `format.size`). Rationale: `plan-validate` AMB-1 — the phase's capability wording named "duração e metadados" without pinning which metadata fields actually get stored, blocking `plan-build`'s Data Model.
- 2026-07-19 — Pinned the thumbnail extraction timestamp: a frame at 10% of the video's duration (`fluent-ffmpeg`'s `.screenshots({ timestamps: ['10%'] })`), clamped to a 1-second minimum offset for very short videos (avoids grabbing a black/blank opening frame at `t=0`). Rationale: `plan-validate` AMB-2 — "a partir de um frame do vídeo" didn't specify which frame; a fixed-percentage offset is deterministic, needs no extra heuristics (e.g., scene detection), and avoids the common all-black first-frame problem.
- 2026-07-19 — Noted at `npm install` time: `fluent-ffmpeg@2.1.3` carries an npm registry `DEPRECATED!! Package no longer supported` flag not surfaced by the research-stage version/date check (which only inspected `time.modified`, not the deprecation flag). Decision unchanged — kept Option A. Rationale: the flag is administrative (no maintainer activity), not functional; the library is a thin, stable wrapper over two `ffmpeg`/`ffprobe` CLI operations with no network surface or parsing of untrusted input beyond what the CLI itself already handles, so continued use carries negligible risk. Re-evaluate only if a concrete bug surfaces that the wrapper can't accommodate.

---

## TD-07: Unique Video URL Strategy

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a URL that never collides with another video's. The project already generates UUID primary keys for every entity (`users`, `channels`) via Postgres's `uuid_generate_v4()`, established in the Fase 01/02 migrations.

**Options:**

### Option A: Use the video's UUID primary key directly as the public identifier
- Public routes are `/videos/{uuid}`, `/videos/{uuid}/stream`, `/videos/{uuid}/download`, where `{uuid}` is the same `id` column already generated for every row.
- **Pros:** Zero additional code — uniqueness is already guaranteed by the PK's `uuid_generate_v4()` default, with zero collision-handling logic needed (unlike `channels.nickname`, which needed the retry-with-suffix logic in `ChannelsService`). Perfectly consistent with how every other entity in the project exposes its identity.
- **Cons:** UUIDs are long (36 chars) and not human-memorable in a URL, compared to short video-sharing slugs (e.g., YouTube's 11-char IDs).

### Option B: Separate short slug (e.g., `nanoid`/base62) generated at creation
- Add a `slug` column generated at video creation, used in public URLs instead of the raw UUID PK.
- **Pros:** Shorter, friendlier URLs.
- **Cons:** Reintroduces the exact collision-retry complexity `ChannelsService.createChannel` already had to solve for nicknames (SAVEPOINT-per-attempt pattern from `typeorm-queries.md`) — for a cosmetic benefit the assignment doesn't ask for ("URL única", not "URL curta"). Adds a column and generation logic with no functional requirement driving it.

**Recommendation:** **Option A (UUID primary key as the public identifier)** — the assignment's requirement is uniqueness, which the existing PK already guarantees with zero new code; Option B trades that simplicity for a cosmetic property nothing in the brief asks for.

**Decision:** A (UUID primary key as the public identifier)

---

## TD-08: Video Streaming & Download Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** `docs/diagrams/software-arch.mermaid` draws `Rel(frontend, storage, "Streams", "HTTPS")` — the architecture already anticipates the browser talking to storage directly for playback, not proxying bytes through the API. Depends on TD-02 (bucket/key layout) and TD-07 (the stable per-video URL the API exposes).

**Options:**

### Option A: API proxy/pipe (API streams bytes from storage to client)
- `GET /videos/:id/stream` on the API reads the object from storage and pipes it to the client, forwarding `Range` request headers to storage and relaying storage's `206 Partial Content` response back.
- **Pros:** Storage credentials and bucket layout never leave the API. Per-request authorization checks (e.g., future unlisted-video access rules) are trivial to add at the proxy point.
- **Cons:** Every second of every video playback now consumes API process bandwidth/connections for the file's entire duration — contradicts the architecture diagram's explicit direct frontend↔storage relationship, and reintroduces the same "API holds a long-lived transfer" shape TD-03 rejected for uploads, just on the download side.

### Option B: Presigned GET URL returned directly to the client
- `GET /videos/:id/stream` (and `/download`) responds with a short-lived presigned S3 GET URL; the client's `<video>` element or download link points straight at it. S3/MinIO natively serves `Range` requests and `206 Partial Content` without any custom code.
- **Pros:** Matches the architecture diagram exactly. Zero bandwidth cost to the API. Range/206 handling is storage-native — nothing to implement. Simplest of the three options.
- **Cons:** The returned URL is itself bearer-token-like (anyone with the URL can access it until it expires) — acceptable given `MAX(unlisted, público)` visibility model already implies link-based access is a first-class concept in this platform (per Fase 04's "unlisted" videos), but means authorization is enforced once at issuance, not per byte-range.

### Option C: Stable API URL that 302-redirects to a freshly presigned storage URL
- `GET /videos/:id/stream` always resolves (matching TD-07's one URL per video), but the API responds with a `302` to a newly presigned, short-lived storage GET URL on every request.
- **Pros:** Combines TD-07's "one canonical URL per video" with TD-08 Option B's storage-native Range/206 handling and zero API bandwidth cost — the client/player never needs to know the presigned URL changes between requests.
- **Cons:** Slightly more moving parts than Option B (redirect + presign on every request instead of one presign call). A minority of HTTP clients handle `Range` + `302` combinations inconsistently, though modern browsers' native `<video>` elements handle this correctly.

**Recommendation:** **Option C (stable API URL redirecting to presigned storage URL)** — gives the frontend one canonical link per video (matching TD-07) while still delegating the actual byte transfer to storage per the architecture diagram, and the redirect adds negligible latency compared to the bandwidth savings on the API tier. Download reuses the same mechanism with `response-content-disposition=attachment` on the presigned URL instead of inline playback.

**Decision:** C (Stable API URL → 302 → presigned storage URL)

---

## TD-09: Video Status Lifecycle & Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The video's persisted state must move draft → processing → ready, or to an error state if FFmpeg processing fails. Depends on TD-01 (the chosen queue's retry/backoff capability directly shapes how failure is detected and handled).

**Options:**

### Option A: Enum status column + queue-managed retries + error message column
- A `status` enum (`draft | processing | ready | error`) on the `videos` table, following the same pattern as `VerificationTokenType` from Fase 02. BullMQ's per-job `attempts` + exponential `backoff` (TD-01) retries transient FFmpeg failures automatically; only after attempts are exhausted does the worker set `status = error` with a `processing_error` text column recording the failure reason.
- **Pros:** Directly reuses this project's established enum-column pattern. Retry/backoff is configuration, not custom code, since it's built into the chosen queue. Minimal schema — one status column, one error-message column.
- **Cons:** No historical record of *how many* attempts were made or *when* each transition happened — only the current state is visible.

### Option B: Status column + separate status-history audit table
- Same enum column as Option A, plus a `video_status_events` table logging every transition with a timestamp.
- **Pros:** Full observability into the processing timeline (useful for debugging slow/flaky processing).
- **Cons:** Extra table and write on every transition for observability the assignment doesn't ask for; nothing in the Fase 03 deliverables requires a history view (that's a natural Fase 04 admin-panel enhancement, not a Fase 03 requirement).

### Option C: Formal state machine library (e.g., `xstate`)
- Model draft/processing/ready/error as a formal state machine with `xstate`, validating transitions programmatically.
- **Pros:** Prevents illegal transitions by construction; useful for genuinely complex state graphs.
- **Cons:** This is a 4-state linear-ish flow (with one failure branch) — a new dependency and a new modeling paradigm for a state graph simple enough that a service method with an `if` on the current status already prevents illegal transitions, per this project's existing services (e.g., `AuthService`'s token-state checks in `confirm`/`resetPassword` do this without a state machine library).

**Recommendation:** **Option A (enum + queue-managed retries + error column)** — reuses the exact enum-column pattern already established for `verification_tokens.type`, and BullMQ's built-in retry/backoff (TD-01) means "what happens on processing failure" is mostly configuration, not new code.

**Decision:** A (Enum status + queue-managed retries + error column)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message Queue Technology | BullMQ + Redis | A (BullMQ + Redis) |
| TD-02 | Backend | Object Storage Bucket & Key Organization | Single bucket, `{channelId}/{videoId}/...` keys | A (Single bucket, hierarchical keys) |
| TD-03 | Backend | Large File Upload Strategy | Presigned S3 Multipart Upload | A (Presigned S3 Multipart Upload) |
| TD-04 | Backend | Upload Completion & Processing Trigger | Client-driven completion callback | A (Client-driven completion callback) |
| TD-05 | Backend | Video Worker Execution Model | Second NestJS bootstrap (same codebase) | A (Second NestJS bootstrap) |
| TD-06 | Backend | FFmpeg Invocation Strategy | `fluent-ffmpeg` + apt-installed binaries | A (`fluent-ffmpeg` + apt-installed binaries) |
| TD-07 | Backend | Unique Video URL Strategy | UUID primary key as public identifier | A (UUID primary key) |
| TD-08 | Backend | Video Streaming & Download Strategy | Stable API URL → 302 → presigned storage URL | C (302 redirect to presigned URL) |
| TD-09 | Backend | Video Status Lifecycle & Failure Handling | Enum status + queue-managed retries | A (Enum status + queue-managed retries) |
