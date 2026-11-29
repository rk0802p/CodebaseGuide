# DECISIONS

## D-001 — Replace Docker Compose, BullMQ, and Redis with native PostgreSQL 17 + pgvector + pg-boss (Step 0.4, 2026-11-30)
Context: Docker Desktop is not installed on the development machine, and we want a lightweight, container-free local stack without maintaining Redis alongside Postgres.
Options considered:
- A) Install Docker Desktop and run Postgres + pgvector + Redis via Docker Compose.
- B) Use native Windows PostgreSQL 17.5 + compiled `pgvector` (`v0.8.7`) + `pg-boss` (`v12.40.0`) backed by Postgres.
- C) Use a free managed Postgres provider (Neon/Supabase).
Decision: Chose Option B (native PostgreSQL 17.5 + `pgvector` `v0.8.7` + `pg-boss` `v12.40.0`). Built `pgvector` from source with MSVC + Windows SDK `10.0.26100` against `C:\Program Files\PostgreSQL\17`, created non-superuser role `codetour` owning `codetour_dev` and `codetour_test`, and verified `pg-boss` completion, retries, restart persistence, and graceful shutdown.
Consequences: Single database dependency (Postgres) for storage, vector search (`pgvector`), FTS, and job queueing (`pg-boss`); offline tests work with zero container overhead. Tradeoff: native `pgvector` upgrades require recompiling against Postgres headers; CI uses `pgvector/pgvector:pg17` service; process sandboxing in Phase 14 relies on OS-level low-privilege user and resource limits rather than containers.
Revisit when: Moving to multi-host worker scaling or if a feature requires sub-millisecond Redis data structures.

## D-002 — Progress events via Postgres LISTEN/NOTIFY (Step 9.4, 2026-11-30)
Context: Removing Redis means Step 9.4 cannot use Redis pub/sub for streaming `{stage, pct, message}` progress events to SSE clients.
Options considered:
- A) Postgres `LISTEN`/`NOTIFY` with DB state fallback on connect/reconnect.
- B) Short-interval DB polling (e.g., every 500ms).
Decision: Chose Option A — Postgres `LISTEN`/`NOTIFY` (with an initial DB state read on SSE subscribe/reconnect so late subscribers always receive current state).
Consequences: Real-time push with zero polling load and zero extra infrastructure; payload size is bounded (< 8KB, which easily fits `{stage, pct, message}` JSON).
Revisit when: SSE fan-out grows beyond a single Postgres instance's notification capacity.

## D-003 — Git branching convention: work directly on main (Step 0.3, 2026-11-30)
Context: `PLAN.md` suggested `phase-N-name` branches. The repository owner prefers working directly on `main` (`https://github.com/rk0802p/CodebaseGuide`) with descriptive commits summarizing the actual work done.
Options considered: A) Per-phase feature branches (`phase-N-name`). B) Direct commits on `main`.
Decision: Work directly on `main` with clear, descriptive Conventional Commits after each step/phase.
Consequences: Simpler linear history on `main`.
Revisit when: Multiple contributors work concurrently on the repo.

## D-004 — Use Biome for linting and formatting (Step 1.5, 2026-11-30)
Context: Needed fast, unified lint + format across the monorepo (`pnpm check` runs after every step).
Options considered: A) ESLint + Prettier. B) Biome (`@biomejs/biome`).
Decision: Chose Biome (`biome check .` for lint + format, `tsc --noEmit` for typechecking), with `noExplicitAny: "error"` enforced.
Consequences: Single Rust binary (~sub-second checks) and zero ESLint/Prettier config conflicts. Fallback: if React hooks or JSX accessibility gaps appear later in `apps/web`, add ESLint (`eslint-plugin-react-hooks`, `jsx-a11y`) only in `apps/web` while keeping `core` and `worker` Biome-only.
Revisit when: Phase 12 UI work reveals a rule gap not caught by Biome or Playwright axe checks.
