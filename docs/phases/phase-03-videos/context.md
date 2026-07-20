---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-06-23T15:08:12-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-19T14:59:27-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-06-23T15:08:12-03:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-06-23T15:08:12-03:00"
  docs/phases/phase-02-auth/context.md: "2026-06-23T15:08:12-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-06-23T15:08:12-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição de metadados do vídeo (título/descrição/categoria/thumbnail customizada), visibilidade público/unlisted, painel de gerenciamento, página pública do canal (todos Fase 04); player de vídeo, sugestões, contagem de views (Fase 05); likes/comentários/inscrições (Fase 06); busca/home (Fase 07). `next-frontend/` não é tocado nesta fase.

**Deliverables:** upload de até 10GB funcional (sem travar a API), processamento automático do vídeo (metadados + thumbnail), streaming funcionando (Range/206), URLs únicas geradas, download do vídeo.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — fora do escopo desta fase (nenhuma tela ou wiring de upload no frontend; o próprio brief da fase marca isso explicitamente).

**Sequencing notes:** Depends on Fase 01 (Configuração Base) e Fase 02 (Cadastro, Login e Gerenciamento de Conta — cada usuário já tem um canal 1:1 criado no cadastro; vídeos pertencem a um canal).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | @nestjs/bullmq@^11.x, bullmq@^5.x |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Object Storage Bucket & Key Organization | decided | A (Single bucket, `{channelId}/{videoId}/...` keys) | @aws-sdk/client-s3@^3.x |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Large File Upload Strategy | decided | A (Presigned S3 Multipart Upload) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Upload Completion & Processing Trigger | decided | A (Client-driven completion callback) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Video Worker Execution Model | decided | A (Second NestJS bootstrap, same codebase) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Backend | FFmpeg Invocation Strategy | decided | A (`fluent-ffmpeg` + apt-installed binaries) | fluent-ffmpeg@^2.1.x |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Unique Video URL Strategy | decided | A (UUID primary key as public identifier) | — |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Backend | Video Streaming & Download Strategy | decided | C (Stable API URL → 302 → presigned storage URL) | @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-09 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle & Failure Handling | decided | A (Enum status + queue-managed retries + error column) | — |

_Source files:_

- `phase-03-videos` — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase)

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-03 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-04 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-06, phase-03-videos/TD-09 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05, phase-03-videos/TD-06 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-07 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-08 |
| Download do vídeo pelo usuário | phase-03-videos/TD-08 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** BullMQ + Redis — the official `@nestjs/bullmq` module reuses this project's established `forRootAsync`/DI conventions with the least new ceremony, ships retry/backoff out of the box (needed for TD-09's failure handling), and Redis is the lightest new container of the three options while still matching the architecture diagram's intent of a dedicated queue container.

**Libraries:** `@nestjs/bullmq@^11.x`, `bullmq@^5.x`

### phase-03-videos/TD-02

**Recommendation:** Single bucket, hierarchical key `{channelId}/{videoId}/original.<ext>` and `{channelId}/{videoId}/thumbnail.jpg` — keeps MinIO provisioning trivial (one bucket, created once at container init), and mirrors the actual data ownership (`channel 1:1 video[]`).

**Libraries:** `@aws-sdk/client-s3@^3.x`

### phase-03-videos/TD-03

**Recommendation:** Presigned S3 Multipart Upload — satisfies both stated requirements (non-blocking, resumable) with infrastructure the project already has (S3-compatible storage, no new component). A streaming-proxy-through-API alternative was explicitly rejected: it keeps a long-lived API connection open for the whole transfer, which is exactly the "segurar a API durante o envio" pitfall the assignment calls out.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-04

**Recommendation:** Client-driven completion callback — after the client completes the S3 multipart upload, it calls a dedicated API endpoint confirming completion; the API transitions `draft → processing` and enqueues the FFmpeg job in the same request. Simpler and more testable within this phase's scope than storage event notifications; the orphaned-draft edge case (client crash after upload, before callback) is a documented, accepted limitation, not a blocker.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Second NestJS bootstrap (`src/worker.main.ts`) in the same codebase, its own Compose service — reuses every entity, DTO, config module, and domain exception already defined for the API, eliminating API/worker drift. BullMQ's `@Processor`/`WorkerHost` is itself a NestJS provider, so this is the framework's intended integration shape.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** `fluent-ffmpeg` (actively maintained, `.ffprobe()` for metadata + `.screenshots()` for thumbnail extraction) + `ffmpeg`/`ffprobe` installed via `apt-get` in the worker's Dockerfile — matches the existing Dockerfile convention for system tools (`procps`, `curl` in `Dockerfile.dev`) instead of pulling multi-platform prebuilt npm binaries.

**Libraries:** `fluent-ffmpeg@^2.1.x`

**Revisions:**
- 2026-07-19 — Pinned `ffprobe` output fields persisted to `videos`: `duration_seconds`, `width`, `height`, `codec`, `container_format`, `size_bytes`. Rationale: resolved AMB-1.
- 2026-07-19 — Pinned thumbnail timestamp: frame at 10% of duration, clamped to a 1s minimum offset. Rationale: resolved AMB-2.

### phase-03-videos/TD-07

**Recommendation:** Use the video's UUID primary key directly as the public identifier (`/videos/{uuid}`, `/videos/{uuid}/stream`, `/videos/{uuid}/download`) — uniqueness is already guaranteed by the PK's `uuid_generate_v4()` default, zero new collision-handling code needed (unlike `channels.nickname`'s retry logic).

**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** Stable API URL that 302-redirects to a freshly presigned storage GET URL — combines "one canonical URL per video" (TD-07) with S3/MinIO's native `Range`/`206 Partial Content` handling and zero API bandwidth cost, matching `docs/diagrams/software-arch.mermaid`'s explicit `Rel(frontend, storage, "Streams", "HTTPS")`. Download reuses the same mechanism with `response-content-disposition=attachment`.

**Libraries:** `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-09

**Recommendation:** Enum `status` column (`draft | processing | ready | error`) + BullMQ's built-in `attempts`/`backoff` (TD-01) for transient-failure retries, plus a `processing_error` text column recorded only after retries are exhausted — reuses the exact enum-column pattern already established for `verification_tokens.type` in Fase 02.

**Libraries:** —

## Inherited Decisions Detail

### openapi-docs-nestjs/TD-01

**Recommendation:** `@nestjs/swagger` + CLI plugin (`classValidatorShim: true`) — the only option that preserves the `class-validator`/`class-transformer` stack from `phase-02-auth/TD-06` without a re-platform. Operations, per-status response schemas, and error contracts (aligned with `phase-02-auth/TD-07`) still require explicit decorators (`@ApiOperation`, `@ApiResponse`, `@ApiBody`, `@ApiParam`, `@ApiQuery`) — auto-introspection alone is not enough.

**Libraries:** `@nestjs/swagger`

### openapi-docs-nestjs/TD-02

**Recommendation:** Runtime Swagger UI (`/api/docs`) **and** a static `openapi.json` export — the marginal cost over UI-only is a small npm script, and the artifact is the eventual FE↔BE contract point once `next-frontend` integrates it.

**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** Swagger UI enabled only outside `production` (env-flag gated) — aligns with the defensive posture already established by `phase-02-auth/TD-08` (rate limiting); the committed `openapi.json` covers legitimate external consumption without exposing `/api/docs` publicly.

**Libraries:** —

### phase-02-auth/TD-07

**Recommendation:** Custom Domain Exception Filter (`{ statusCode, error, message }`) — machine-readable domain error codes the frontend can switch on. New video domain exceptions (e.g., `VideoNotFoundException`, `UploadNotCompletedException`) extend the same base and are mapped by the same global `DomainExceptionFilter` — no new filter needed.

**Libraries:** —

### phase-02-auth/TD-06

**Recommendation:** `class-validator` + `class-transformer` — every new DTO in this phase (`CreateVideoDto`, `CompleteUploadDto`, etc.) follows the same decorator-based validation already used by `RegisterDto`/`LoginDto`, validated by the same global `ValidationPipe`.

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`; a new `storage.config.ts` / `queue.config.ts` follow the same shape. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts` (now typed via `Joi.object<EnvVars>`), passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })` — new storage/queue env keys must be added to both the `EnvVars` interface and the schema. _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`. _(from phase 01)_
- Database connection parameters are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and `data-source.ts`; the worker's second bootstrap (TD-05) reuses the same factory. _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options including `autoLoadEntities: true`, `synchronize: false`. _(from phase 01)_
- A global `JwtAuthGuard` is registered as `APP_GUARD` in `AuthModule` — **every endpoint is protected by default.** Anonymous-accessible endpoints (e.g., public video streaming/watching — required by this phase and by `docs/project-plan.md`'s "acesso anônimo") must opt out explicitly with the `@Public()` decorator (`SetMetadata(IS_PUBLIC_KEY, true)`), not by omitting the guard. `ThrottlerGuard` is also registered globally via `APP_GUARD`. _(from phase 02)_
- Domain errors are thrown as custom `Error` subclasses from services — never NestJS `HttpException`s. Global `DomainExceptionFilter` + `ValidationExceptionFilter` (registered in `main.ts` via `app.useGlobalFilters(...)`) map them to the `{ statusCode, error, message }` envelope. Video-specific exceptions extend the same base class in `common/exceptions/domain.exception.ts`. _(from phase 02)_
- Global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` is applied in `main.ts` — `Test.createTestingModule()` does NOT execute `main.ts`, so E2E tests must reproduce this manually in `beforeAll` (already the pattern in `test/auth.e2e-spec.ts`). _(from phase 02)_
- Retry-on-collision / transactional multi-step writes use the `dataSource.transaction(...)` + per-attempt `SAVEPOINT` pattern established in `ChannelsService.createChannel` (`typeorm-queries.md`) — relevant if any Fase 03 write needs the same shape (not currently anticipated, since TD-07 avoids collision-prone identifiers). _(from phase 02)_
- `null` in a TypeORM `where` clause is silently dropped, not translated to `IS NULL` — always use the `IsNull()` helper (`typeorm-queries.md`); relevant for querying videos by unset fields (e.g., `processing_error: IsNull()`). _(from phase 02)_
- Migrations are generated via TypeORM CLI, never hand-written except for data migrations; test `DataSource`s import migration classes directly and pass entity classes explicitly (`typeorm-migrations.md`). _(from phase 02, reinforced during the Fase 03 baseline-lint fix on `migrations.integration-spec.ts`)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| Edição de metadados do vídeo, visibilidade, painel de gerenciamento, página pública do canal | deferred | Fase 04 owns video/channel management; this phase only creates the draft row and processes the uploaded file. | — |
| Player de vídeo, sugestões, contagem de views | deferred | Fase 05 owns video playback UI; this phase exposes the streaming/download API surface only, no frontend. | — |
| Likes, comentários, inscrições | deferred | Fase 06. | — |

## Testing Requirements

Refer to the `testing-guide-nestjs-project` Skill for layer requirements per artifact type in `nestjs-project/` (entities → integration; services with branching+DB → unit+integration; services with a side-effect dependency like storage/queue → integration against the real system; modules with configured imports → unit compilation test; controllers/DTOs → E2E only). The guide's `references/external-systems.md` covers this phase's two new external systems, updated (via `/plan-resolve`, resolving ICC-1) to match the TD decisions:

- **Message Queue** section now documents the decided TD-01 (BullMQ + Redis) — a `redis` Compose service, `@nestjs/bullmq` setup pattern, publisher/consumer test patterns.
- **Object Storage** section now documents real MinIO via `@aws-sdk/client-s3` against the `storage` Compose service — no local-filesystem adapter, per TD-02/TD-03 and this project's "don't simulate what Compose can run for real" testing policy.

New artifact type this phase introduces that the existing checklist doesn't cover: **queue processors/workers** (`@Processor`/`WorkerHost` classes, TD-01/TD-05). Treat as "Service with side-effect dep" for layering purposes — unit test the processor's branching logic with a mocked FFmpeg/storage boundary, integration test the real FFmpeg invocation (TD-06) against a small fixture video file and the real `storage` service, per the project's "don't mock what you can run for real via Compose" rule.
