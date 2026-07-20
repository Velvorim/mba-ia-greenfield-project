---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-07-19T15:00:30-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-19T14:59:27-03:00"
issues:
  - id: AMB-1
    status: resolved
    summary: "Which video metadata fields ffprobe extracts is unspecified"
    resolved_by: phase-03-videos/TD-06
  - id: AMB-2
    status: resolved
    summary: "Thumbnail frame timestamp strategy is unspecified"
    resolved_by: phase-03-videos/TD-06
  - id: ICC-1
    status: resolved
    summary: "testing-guide's local-filesystem storage strategy conflicts with TD-02/TD-03 (real MinIO)"
    resolved_by: clarification
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None — no UI scope in this phase (backend-only; `next-frontend/` deferred)._

## Active Suppressions

_None._

## Resolved Issues

- **AMB-1** _(resolved_by phase-03-videos/TD-06)_ — Video metadata field list for `ffprobe` extraction was unspecified. Resolved by pinning the concrete fields (`duration_seconds`, `width`, `height`, `codec`, `container_format`, `size_bytes`) as a Revision on TD-06.
- **AMB-2** _(resolved_by phase-03-videos/TD-06)_ — Thumbnail frame timestamp strategy was unspecified. Resolved by pinning "10% of duration, clamped to a 1s minimum offset" as a Revision on TD-06.
- **ICC-1** _(resolved_by clarification)_ — `testing-guide-nestjs-project`'s `references/external-systems.md` recommended a local-filesystem storage adapter for tests, conflicting with TD-02/TD-03's real-MinIO commitment. Resolved by updating the Object Storage section to use real MinIO via `@aws-sdk/client-s3` against the `storage` Compose service, and the Message Queue section to reflect TD-01's decided BullMQ + Redis (previously "TBD").
