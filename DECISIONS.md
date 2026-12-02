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

## D-005 — Use `web-tree-sitter` (WASM) + `tree-sitter-wasms` for parsing (Step 5.1, 2026-12-03)
Context: Needed a reliable, fast tree-sitter binding for TypeScript, TSX, JavaScript, and Python across Windows, Linux, CI, and Node 22.
Benchmark (500 files: 125 TS, 125 TSX, 125 JS, 125 Python = 59,000 AST nodes on Node v22.14.0, Windows 11):
| Binding | Install Reliability | 500-file Parse | Memory (RSS / Heap) | Grammar Availability |
|---|---|---|---|---|
| `web-tree-sitter@0.22.6` + `tree-sitter-wasms@0.1.13` | Clean (4s, 0 build scripts, 0 peer conflicts) | 150 ms (~0.3 ms/file) | 129 MB / 5 MB | `typescript`, `tsx`, `javascript`, `python` WASMs included |
| `tree-sitter` (native) | Unpinned `ERESOLVE` conflict (`0.25.1` vs `ts@0.23.2`); pinned `0.21.1` requires 4 `node-gyp-build` scripts | 101 ms (~0.2 ms/file) | 49 MB / 8 MB | Separate per-grammar native packages (`0.21.x`) |
Decision: Chose `web-tree-sitter@0.22.6` + `tree-sitter-wasms@0.1.13`. (Note: `web-tree-sitter@0.27.x` has a dylink ABI mismatch with `tree-sitter-wasms@0.1.13`, so `0.22.6` is pinned.)
Consequences: Zero native C++ compilation or `pnpm` build-script approval needed; identical behavior across Windows/macOS/Linux/CI; WASM linear-memory isolation when parsing untrusted repos; explicit `tree.delete()` required after extracting AST data. Only ~49 ms slower over 500 files.
Revisit when: Supporting languages not included in `tree-sitter-wasms` or if multi-million-LOC throughput requires native C++ bindings.

## D-006 — Graph edge confidence semantics and traversal bounds (Gate 6, 2026-12-03)
Context: Graph edges (`imports`, `calls`, `extends`, `implements`, `tests`, `routes_to`) come from both exact static resolution and heuristic fallbacks. Downstream queries (`trace`, flow extraction, RAG expansion) and UI citations must distinguish verified links from guesses.
Decision:
- **Confidence tiers (`[0.0, 1.0]`)**:
  - `1.0`: Exact same-file resolution (`same_scope` calls/inheritance), unambiguous `imports` (relative / `tsconfig` / workspace / Python), direct test-to-file `tests` imports, exact framework/manifest entrypoints (`routes_to`).
  - `0.90–0.95`: Exact `imported_symbol` call/inheritance/test-symbol links (`0.95`), or ambiguous multi-extension import resolution resolved by documented priority (`0.90`, logged).
  - `0.65–0.75`: Simple `member_instance` heuristic (method on a class in same-file or imported scope: `0.75` unique, `0.65` multi-candidate capped).
  - `0.25–0.40` (low confidence): Global `name_fallback` (`0.35` unique, `0.25` multi-candidate capped at `N=5`), test `naming_heuristic` fallback (`0.35` unique, `0.25` multi-candidate capped at `N=3`), inheritance `name_fallback` (`0.40`).
- **Traversal bounds (`RepoGraph`)**:
  - `HARD_MAX_DEPTH = 20` on `subgraph`, `trace`, and `shortestPath`; cycle-safe `visited` sets.
  - `DEFAULT_MAX_NODES = 500`, `DEFAULT_MAX_EDGES = 2000`, and `trace` `fanOutCap` (default `10`, top-K by confidence descending) with explicit `truncated` + `truncatedNodes` flags.
Consequences: High-confidence edges (`>= 0.8`) can be trusted for architectural flows and verification, while low-confidence heuristic edges (`<= 0.4`) remain filterable via `minConfidence` without losing recall.
Revisit when: Type-inference / LSP-backed call resolution is added in a future phase.
