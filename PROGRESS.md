# PROGRESS

## Environment
- OS: Microsoft Windows 11 Home Single Language (10.0.26200, AMD64)
- Node: v22.14.0 | pnpm: 10.34.8 | git: 2.49.0.windows.1
- PostgreSQL: 17.5 (`psql (PostgreSQL) 17.5`, `C:\Program Files\PostgreSQL\17`)
- pgvector: v0.8.7 (built from source with VS 2022 MSVC 14.44 + Windows SDK 10.0.26100)
- pg-boss: 12.40.0
- Ollama: not installed (optional until Phase 3)

## Current position
Phase: 10 — Step: Gate 10 — Status: awaiting gate approval

## Completed steps
| Step | Title | Date | Commit | Tests added | Notes |
|---|---|---|---|---|---|
| 0.1 | Understand the brief | 2026-11-30 | `bd83e5c` | n/a | Brief approved; Biome + multi-provider routing + NVIDIA added to PLAN.md |
| 0.2 | Check the toolchain | 2026-11-30 | `bd83e5c` | n/a | Node v22.14.0, pnpm 10.34.8, git 2.49.0, PostgreSQL 17.5 |
| 0.3 | Initialize the repository | 2026-11-30 | `bd83e5c` | n/a | `main` branch, `.gitignore`, `.editorconfig`, `README.md`, `DECISIONS.md`, `PROGRESS.md` |
| 0.4 | Local Postgres + pgvector (no containers) | 2026-11-30 | `bd83e5c` | 4 (`tests/pg-boss.test.ts`) | `codetour` non-superuser role, `codetour_dev` & `codetour_test` with `vector` v0.8.7, `pg-boss` v12.40.0 verified |
| 0.5 | Environment variables | 2026-11-30 | `bd83e5c` | n/a | `.env.example` committed with dummy/empty values; `.env` git-ignored |
| 1.1 | Workspace and base TypeScript config | 2026-11-30 | `e811cfb` | n/a | `pnpm-workspace.yaml`, `tsconfig.base.json` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`) |
| 1.2 | `packages/core` skeleton + test runner | 2026-11-30 | `e811cfb` | 1 (`packages/core/src/index.test.ts`) | Vitest configured and green |
| 1.3 | `apps/worker` skeleton | 2026-11-30 | `e811cfb` | 1 (`apps/worker/src/index.test.ts`) | Cross-package import from `core` built and executed |
| 1.4 | `apps/web` skeleton | 2026-11-30 | `e811cfb` | 1 (`apps/web/src/app/api/health/route.test.ts`) | Next.js 15 App Router, Tailwind v4, shadcn/ui config, `/api/health`, `next.config.mjs` |
| 1.5 | Root scripts, lint, format | 2026-11-30 | `e811cfb` | n/a | Biome (`biome check .`), `pnpm check` verified with deliberate lint & type errors |
| 1.6 | CI workflow | 2026-11-30 | `e811cfb` | n/a | `.github/workflows/ci.yml` with `pgvector/pgvector:pg17` service; `pnpm audit --audit-level=high` clean (`postcss` override) |
| 1.7 | Typed configuration | 2026-11-30 | `e811cfb` | 6 (`packages/core/src/config.test.ts`) | Zod-validated `loadConfig` + centralized limits + `ConfigError` |
| 1.8 | Logger | 2026-11-30 | `e811cfb` | 2 (`packages/core/src/logger.test.ts`) | Pino logger with secret redaction + child loggers (`jobId`, `repoId`) |
| 2.1 | Drizzle setup and migrations tooling | 2026-11-30 | pending | 2 (`packages/core/src/db/client.test.ts`) | `createDb`, `runMigrations`, `resetTestDatabase` on `codetour_test` |
| 2.2 | Tables: `repos`, `files` | 2026-11-30 | pending | 3 (`packages/core/src/db/repos-files.test.ts`) | Unique `(repo_id, path)` + cascade delete |
| 2.3 | Tables: `symbols`, `edges` | 2026-11-30 | pending | 3 (`packages/core/src/db/symbols-edges.test.ts`) | Line-range & confidence checks; indexes on `(repo_id, kind)`, `src_id`, `dst_id` |
| 2.4 | Tables: `modules`, `chunks` | 2026-11-30 | pending | 1 (`packages/core/src/db/modules-chunks.test.ts`) | GIN index on `tsv`, HNSW index on `embedding` (`EXPLAIN` verified) |
| 2.5 | Tables: `summaries`, `tours`, `flows`, `git_stats`, `jobs`, `llm_cache`, `progress` | 2026-11-30 | pending | 2 (`packages/core/src/db/pipeline-tables.test.ts`) | All 13 tables migrated cleanly from empty DB |
| 2.6 | Repository (data-access) layer | 2026-11-30 | pending | 4 (`packages/core/src/db/repositories.test.ts`) | Zod-validated batched inserts (5,000+ rows), upserts, `neighbors`, `llm_cache` |
| 2.7 | Migration safety | 2026-11-30 | pending | 1 (`packages/core/src/db/migration-safety.test.ts`) | Reset + migrate + smoke queries verified twice from scratch |
| 2.8 | Domain types and zod schemas | 2026-11-30 | `ab95b35` | 2 (`packages/core/src/domain/schemas.test.ts`) | Shared schemas imported in `core`, `worker`, and `web` |
| 3.1 | LLM interface | 2026-11-30 | pending | 2 (`packages/core/src/llm/types.test.ts`) | `LlmClient`, `LlmError` with `kind` and `isRetryable()` |
| 3.2 | OpenAI-compatible client | 2026-11-30 | pending | 6 (`packages/core/src/llm/openai-compat.test.ts`) | Local mock HTTP server tests for 200, 429, 500, 401, bad JSON, timeout |
| 3.3 | Fake provider for tests | 2026-11-30 | pending | 3 (`packages/core/src/llm/fake.test.ts`) | Deterministic `FakeLlm` + `FakeEmbedder` |
| 3.4 | Rate limiter | 2026-11-30 | pending | 4 (`packages/core/src/llm/rate-limiter.test.ts`) | Token-bucket + daily RPD/TPD caps, zero drift over 1,000 calls |
| 3.5 | Retry and backoff | 2026-11-30 | pending | 3 (`packages/core/src/llm/retry.test.ts`) | Exponential backoff + jitter + `Retry-After`, no retry on 401/400 |
| 3.6 | Provider registry and capability metadata | 2026-11-30 | pending | 3 (`packages/core/src/llm/registry.test.ts`) | Zod-strict registry (`nvidia`, `gemini`, `groq`, `openrouter`, `ollama`), `LOCAL_ONLY`, `maxContext` |
| 3.7 | Ordered fallback chain | 2026-11-30 | pending | 3 (`packages/core/src/llm/fallback.test.ts`) | Hops logged, cap-exhausted skipped, model-level auth isolation |
| 3.8 | Capacity-aware selection and circuit breaker | 2026-11-30 | pending | 3 (`packages/core/src/llm/pool.test.ts`) | 1,000-call load spread + circuit breaker + 2,000-call 429 simulation |
| 3.9 | LLM cache | 2026-11-30 | pending | 2 (`packages/core/src/llm/cache.test.ts`) | Postgres `llm_cache` hit/miss, promptVersion key, in-flight coalescing |
| 3.10 | Structured (JSON) output | 2026-11-30 | pending | 4 (`packages/core/src/llm/json.test.ts`) | `chatJson` with fence/prose extraction + 1 repair retry |
| 3.11 | Embedding interface and local implementation | 2026-11-30 | pending | 3 (`packages/core/src/llm/embedder.test.ts`) | `OpenAiCompatEmbedder` batching + dim check + `CachedEmbedder` |
| 3.12 | Prompt registry | 2026-11-30 | pending | 3 (`packages/core/src/llm/prompts.test.ts`) | `packages/core/prompts/*.md` with `version` header + `{{variables}}` |
| 3.13 | Provider health-check CLI | 2026-11-30 | pending | 1 (`packages/core/src/llm/health-check.test.ts`) | `pnpm llm:check` (`scripts/llm-check.ts`), secret-safe output |
| 4.1 | Repo URL parsing and validation | 2026-12-03 | `359967d` | 45 (`packages/core/src/ingestion/repo-url.test.ts`) | `parseRepoUrl` + `InvalidRepoUrlError` (`INVALID_REPO_URL`), raw traversal/authority checks |
| 4.2 | Safe clone service | 2026-12-03 | `e953458` | 6 (`packages/core/src/ingestion/safe-clone.test.ts`) | `safeClone` with `--depth 1`, disabled hooks/submodules/LFS/symlinks, timeout + size abort + cleanup |
| 4.3 | SHA pinning and branch resolution | 2026-12-03 | `4570ef8` | 4 (`packages/core/src/ingestion/git-ref.test.ts`) | `resolveCloneRefInfo` (`HEAD` SHA + default branch) + `updateRepoPin` DB persistence |
| 4.4 | File walker and ignore rules | 2026-12-03 | `eadb0fe` | 2 (`packages/core/src/ingestion/file-walker.test.ts`) | `walkRepoFiles` with `.gitignore`, binary/minified/generated/lockfile/size filters, symlink confinement, skip report |
| 4.5 | Language detection | 2026-12-03 | `7f744b5` | 4 (`packages/core/src/ingestion/language-detect.test.ts`) | `detectLanguage` (extension + shebang) and `isTestFile` conventions |
| 4.6 | Monorepo and workspace detection | 2026-12-03 | `bf6b6f2` | 3 (`packages/core/src/ingestion/workspace-detect.test.ts`) | `detectWorkspaces` for pnpm/npm/yarn/Turbo/Nx/Python + single-root fallback |
| 4.7 | Persist files idempotently | 2026-12-03 | `8077685` | 2 (`packages/core/src/ingestion/persist-files.test.ts`) | `persistIngestedFiles`, `deleteFilesByPaths`, SHA-256 disk content store |
| 4.8 | Limits and error taxonomy | 2026-12-03 | `8081fce` | 4 (`packages/core/src/ingestion/limits.test.ts`) | `maxFileCount`, `maxTotalBytes` (`REPO_TOO_LARGE`), and `subpath` confinement |
| 4.9 | Ingest CLI and E2E | 2026-12-03 | `141b56c` | 2 (`packages/core/src/ingestion/ingest-repo.test.ts`) | `ingestRepository`, `scripts/ingest.ts` (`pnpm ingest`), E2E fixture + manual `octocat/Hello-World` run (`7fd1a60`) |
| 5.1 | Spike: choose the tree-sitter binding | 2026-12-03 | `f63e9bc` | n/a | Compared `web-tree-sitter@0.22.6` + `tree-sitter-wasms@0.1.13` (150 ms / 500 files, 0 build scripts) vs native `tree-sitter` (101 ms, `ERESOLVE`/4 `node-gyp-build` scripts); recorded `D-005` |
| 5.2 | Parser infrastructure | 2026-12-03 | `2290ee1` | 3 (`packages/core/src/parsing/infrastructure.test.ts`) | `LanguageRegistry`, `loadGrammar` WASM cache, `withParsedTree` + `parseFile` tolerant partial-tree handling |
| 5.3 | Fixture corpus with golden outputs | 2026-12-03 | `991d309` | 1 (`packages/core/src/parsing/fixtures.test.ts`) | Hand-authored `fixtures/{ts-basic,ts-express,next-app,py-basic,py-fastapi}` + `golden.json` cross-checked against source |
| 5.4 | TS/JS symbol extraction | 2026-12-03 | `72f01c1` | 2 (`packages/core/src/parsing/ts-symbols.test.ts`) | `extractTsSymbols`: functions, arrow consts, classes, methods, interfaces, type aliases, enums, exported consts; goldens exact |
| 5.5 | TS/JS imports and exports | 2026-12-03 | `72f01c1` | 2 (`packages/core/src/parsing/ts-imports.test.ts`) | `extractTsImports`: ESM, `import type`, re-exports, `require()`, literal & unresolved dynamic `import()`; goldens exact |
| 5.6 | TS/JS call sites | 2026-12-03 | `72f01c1` | 2 (`packages/core/src/parsing/ts-calls.test.ts`) | `extractTsCalls`: plain, member, chained, `new`, tagged templates, JSX, callback enclosure; goldens exact |
| 5.7 | Python symbol extraction | 2026-12-03 | `ade8c10` | 2 (`packages/core/src/parsing/py-symbols.test.ts`) | `extractPySymbols`: defs, async defs, classes, methods, constants, docstrings, lambdas ignored; goldens exact |
| 5.8 | Python imports | 2026-12-03 | `ade8c10` | 2 (`packages/core/src/parsing/py-imports.test.ts`) | `extractPyImports`: `import`, `from ... import`, relative levels, star unresolved, conditional flags; goldens exact |
| 5.9 | Python call sites | 2026-12-03 | `ade8c10` | 2 (`packages/core/src/parsing/py-calls.test.ts`) | `extractPyCalls`: calls, attributes, decorators, comprehensions & lambdas; goldens exact |
| 5.10 | Parse orchestrator | 2026-12-03 | `9856f7f` | 2 (`packages/core/src/parsing/orchestrator.test.ts`) | `parseFilesBatch`: bounded concurrency, per-file timeout, isolated failure capture, path-sorted determinism |
| 5.11 | Persist symbols; invariants | 2026-12-03 | `6cd30bf` | 2 (`packages/core/src/parsing/persist-symbols.test.ts`) | Migration `0005` (`parse_status`, `parse_error`, `parsed_content_hash`), `persistParsedRepoFiles` hash-skip idempotency, `checkSymbolInvariants` |
| 5.12 | Parser audit on a real repo | 2026-12-03 | `921b1ca` | n/a (audit) | Audited `sindresorhus/p-limit` (6 files, 47 symbols, 0% failed) and `pallets/itsdangerous` (15 files, 169 symbols, 0% failed); 20/20 (100%) sampled symbols accurate |
| 6.1 | Import resolution | 2026-12-03 | `937d254` | 6 (`packages/core/src/graph/import-resolver.test.ts`) | `ImportResolver`: relative, ext/`index`, TS-ESM `.js` remap, `tsconfig` `paths`/`baseUrl`, workspace packages, Python relative/absolute, external/unresolved, ambiguity logging |
| 6.2 | Import edges | 2026-12-03 | `97666f8` | 2 (`packages/core/src/graph/import-edges.test.ts`) | `buildImportEdges`: deterministic `file -> file` & `file -> external` edges, `typeOnly` meta flags, cycle-safe linear pass, 5 fixture goldens |
| 6.3 | Call resolution heuristics | 2026-12-03 | `fca6219` | 3 (`packages/core/src/graph/call-resolver.test.ts`) | `resolveCalls`: priority order (`same_scope` 1.0 > `imported_symbol` 0.9+ > `member_instance` 0.75 > `name_fallback` <= 0.4), capped ambiguous candidates, `py-basic` golden |
| 6.4 | Call edges persisted | 2026-12-03 | `853caaf` | 2 (`packages/core/src/graph/persist-edges.test.ts`) | `persistRepoEdgesByKind` & `persistCallEdges`: transactional idempotent replacement on `edges`, verified against `ts-basic` and `py-basic` |
| 6.5 | Inheritance edges | 2026-12-03 | `dc20a80` | 2 (`packages/core/src/graph/inheritance-edges.test.ts`) | `extractInheritanceFromAst` & `buildInheritanceEdges`: TS `extends`/`implements` & Python multiple inheritance, unresolved/external base recording |
| 6.6 | Test-to-code links | 2026-12-03 | `873f7e8` | 2 (`packages/core/src/graph/test-links.test.ts`) | `buildTestLinks`: `tests` edges from test files to imported files/symbols + low-confidence naming-heuristic fallback |
| 6.7 | Entrypoint detection | 2026-12-03 | `cbd4cf6` | 2 (`packages/core/src/graph/entrypoints.test.ts`) | `detectEntrypoints`: Next.js app/pages, Express/Fastify/Koa, FastAPI/Flask, `package.json` `bin`/`main`, Python `__main__`, CLI parsers + `routes_to` edges; goldens match, 0 false positives in `ts-basic` |
| 6.8 | Graph query API | 2026-12-03 | `921b69a` | 3 (`packages/core/src/graph/query.test.ts`) | `RepoGraph`: bounded, cycle-safe `neighbors`, `subgraph`, `trace` (with `fanOutCap` & `minConfidence`), `shortestPath` |
| 6.9 | Importance (centrality) | 2026-12-03 | `b231c29` | 2 (`packages/core/src/graph/centrality.test.ts`) | Migration `0006` (`files.centrality`), deterministic PageRank excluding test/generated files + `persistFileCentrality` |
| 6.10 | Module clustering | 2026-12-03 | `ec318d0` | 3 (`packages/core/src/graph/clustering.test.ts`) | `clusterFilesIntoModules` (deterministic Louvain + directory affinity + size bounds) & `persistModules` |
| 6.11 | Git analytics | 2026-12-03 | `fec6f1d` | 2 (`packages/core/src/graph/git-analytics.test.ts`) | `computeGitAnalytics` & `persistGitStats`: churn, distinct authors, last-changed date, co-change pairs, bounded `--deepen` + graceful `unavailable` |
| 6.12 | Graph audit and visual dump | 2026-12-03 | `d12817f` | n/a (audit) | Audited `pallets/itsdangerous` (15 files, 169 symbols, 73 imports, 241 calls, 18 inheritance, 34 tests, 5 modules, 0 unresolved imports); 15/15 (100%) high-conf edges verified |
| 7.1 | AST-based chunker | 2026-12-03 | `bf6ac16` | 9 (`packages/core/src/chunking/chunker.test.ts`) | `chunkFile` with AST statement/class splitting, tiny symbol merging, overlap on oversized functions, markdown/config chunking, canonical headers, deterministic IDs across all 5 fixtures |
| 7.2 | Chunk persistence | 2026-12-03 | `8cac13e` | 1 (`packages/core/src/chunking/persist-chunks.test.ts`) | `persistChunks` idempotent keyed by `content_hash`, preserves existing embeddings/tsv on unchanged chunks, updates only changed chunks |
| 7.3 | Embedding job | 2026-12-03 | `d300e90` | 3 (`packages/core/src/chunking/embed-chunks.test.ts`) | `embedRepoChunks` resumable batch embedding with content-hash cache hits and early dimension mismatch abort |
| 7.4 | Full-text search | 2026-12-03 | `9c279e8` | 2 (`packages/core/src/retrieval/fts.test.ts`) | `populateChunkTsvectors` & `searchChunksFts` with camelCase/snake_case tokenization, ranked results, SQL-injection-safe parameterization |
| 7.5 | Vector search | 2026-12-03 | `f094ef1` | 1 (`packages/core/src/retrieval/vector-search.test.ts`) | `searchChunksVector` & `searchChunksByTextVector` with pgvector cosine distance, repo isolation, top-k limit, empty-repo safety |
| 7.6 | Hybrid fusion (RRF) | 2026-12-03 | `e43dd23` | 3 (`packages/core/src/retrieval/hybrid-rrf.test.ts`) | `fuseRrf` & `searchChunksHybrid` with weighted Reciprocal Rank Fusion, chunk deduplication, empty-source handling |
| 7.7 | Graph expansion | 2026-12-03 | `cabda97` | 1 (`packages/core/src/retrieval/graph-expansion.test.ts`) | `expandHitsWithGraph` adding callers/callees/tests with confidence filter, deduplication, cycle safety, and token budget |
| 7.8 | Retrieval evaluation harness | 2026-12-03 | `ecab7e0` | 2 (`packages/core/src/retrieval/eval-harness.test.ts`) | `eval/repos/shop-api`, `eval/golden/shop-api.json` (22 questions), `eval/run-retrieval.ts`, `eval/baseline.json`, `pnpm eval:retrieval` |
| 7.9 | Retrieval quality bar | 2026-12-03 | `e818bd1` | CI check (`pnpm eval:retrieval -- --enforce-bar`) | FTS stopword filtering + multi-word OR query + deterministic tie-breaking raised `Recall@5` 0.409→0.909, `Recall@10` 0.773→1.000, `MRR` 0.293→0.549; CI regression gate added |
| 8.1 | Summary prompts and schemas | 2026-12-03 | `8688773` | 3 (`packages/core/src/summarization/prompts.test.ts`) | Versioned `v1` prompts (`summary-{symbol,file,module,system}.md`) with delimited untrusted data blocks, sanitizer, Zod schemas, snapshots |
| 8.2 | Symbol summarizer (lazy) | 2026-12-03 | `ffdc6d0` | 1 (`packages/core/src/summarization/symbol-summarizer.test.ts`) | `summarizeSymbol` lazy on-demand summarizer with `input_hash + prompt_version` caching, invalidation on code change, and budget guard degradation |
| 8.3 | File summarizer | 2026-12-03 | `4d1a2fe` | 2 (`packages/core/src/summarization/file-summarizer.test.ts`) | `summarizeFile` with barrel/tiny-config skip rules, Merkle dependency-hash caching, and budget guard fallback |
| 8.4 | Module summarizer and naming | 2026-12-03 | `cba7888` | 2 (`packages/core/src/summarization/module-summarizer.test.ts`) | `summarizeModule` & `ensureUniqueModuleName` enforcing ≤3-word unique module names, centrality ordering, caching |
| 8.5 | System overview | 2026-12-03 | `8715671` | 1 (`packages/core/src/summarization/system-summarizer.test.ts`) | `summarizeSystem` & `filterExistingTopModules` cross-checking module names against real modules, Merkle caching |
| 8.6 | Invalidation (Merkle-style) | 2026-12-03 | `4a979e5` | 1 (`packages/core/src/summarization/merkle-invalidation.test.ts`) | `summarizeRepository` Merkle DAG (`file -> module -> system`), verified single-file edit invalidates only owning module + system |
| 8.7 | Budget guard | 2026-12-03 | `2c1ce7d` | 1 (`packages/core/src/summarization/budget.test.ts`) | `JobBudgetGuard` enforcing per-job call/token caps with centrality-first prioritization and graceful `partial` template degradation |
| 8.8 | Mention checker and quality audit | 2026-12-03 | `7863dd5` | 2 (`packages/core/src/summarization/mention-checker.test.ts`) | `buildRepoMentionIndex`, `checkSummaryMentions`, `auditSummaryMentions`; audited `shop-api` (15/15 = 100% pass rate, 48/48 mentions valid) |
| 9.1 | Job model and state machine | 2026-12-03 | `03695e0` | 7 (`packages/core/src/jobs/job-model.test.ts`) | `JOB_STATES`, `PIPELINE_STAGES`, `isLegalJobTransition`, `assertLegalJobTransition`, `createJob`, `transitionJob`, `updateJobProgress` |
| 9.2 | Queue and worker process | 2026-12-03 | `896440d` | 2 (`packages/core/src/jobs/queue-worker.test.ts`) | `pg-boss` queue (`createJobQueue`), `startWorkerConsumer`, `runJobPipeline`, `WORKER_CONCURRENCY`, graceful shutdown in `apps/worker` |
| 9.3 | Stage wiring | 2026-12-03 | `383073d` | 2 (`packages/core/src/jobs/stage-wiring.test.ts`) | Idempotent `runCloningStage`..`runSummarizingStage` + `createPipelineStageHandlers`, `existingRepoId` support, crash-resume verified |
| 9.4 | Progress events and SSE | 2026-12-03 | `7654e40` | 4 (`progress-events.test.ts`, `events/route.test.ts`) | Postgres `LISTEN`/`NOTIFY` + DB fallback (`subscribeJobProgressEvents`) and `GET /api/jobs/:id/events` SSE endpoint |
| 9.5 | Failure, retry, partial results, cancellation | 2026-12-03 | `5c2c4c5` | 5 (`failure-cancel.test.ts`, `cancel/route.test.ts`) | Typed per-stage failure codes (`StageExecutionError`), `pg-boss` bounded retries, `partial` flags, `cancelJob` + `POST /api/jobs/:id/cancel` |
| 9.6 | Pipeline E2E (offline) | 2026-12-03 | `a621288` | 1 (`packages/core/src/jobs/pipeline-e2e.test.ts`) | Full `pg-boss` pipeline E2E on `ts-express` with Fake LLM/Embedder; repeatable 3× in a row; 0 LLM calls on rerun; `.clones/` cleaned |
| 9.7 | Pipeline run on a real repo | 2026-12-03 | pending | n/a | Ran `https://github.com/rk0802p/RealCollab` (114 files, 283 symbols, 509 edges, 36 modules, 430 chunks) with live `groq`+`gemini` (`32` calls, `9,173` in / `2,549` out tokens, `0` failures); fixed `InvalidLlmOutputError` module fallback & updated `DEFAULT_PROVIDER_ENTRIES` |
| 10.1 | Citation format and parser | 2026-12-03 | pending | 3 (`packages/core/src/citations/citation.test.ts`) | `parseCitation`, `formatCitation`, `normalizeCitation` supporting `path:start-end@sha` + LLM variants across ≥20 cases |
| 10.2 | Citation verifier (pure code) | 2026-12-03 | pending | 3 (`packages/core/src/citations/verifier.test.ts`) | Pure `verifyCitation` / `verifyCitations` checking pinned SHA, file existence, bounds, range size, and overlapping symbol |
| 10.3 | Claim-structured answer schema | 2026-12-03 | pending | 2 (`packages/core/src/chat/schemas.test.ts`) | `ChatAnswerSchema`, `RawLlmChatAnswerSchema`, `renderChatAnswer` rejecting uncited code claims |
| 10.4 | Chat prompt | 2026-12-03 | pending | 2 (`packages/core/src/chat/prompts.test.ts`) | Versioned `chat-grounded.md` (`v1`) + `renderChatPrompt` with delimiter containment snapshot |
| 10.5 | Chat orchestrator | 2026-12-03 | pending | 3 (`packages/core/src/chat/orchestrator.test.ts`) | `answerRepoQuestion` + `rewriteFollowUpQuery` (hybrid retrieval -> graph expansion -> `chatJson` -> verifier; 0-hit short-circuit) |
| 10.6 | Unverified-claim policy | 2026-12-03 | pending | 2 (`packages/core/src/chat/orchestrator.test.ts`) | `applyUnverifiedClaimPolicy` & `renderVerifiedChatAnswer` (partial drop notice + verified fallback) |
| 10.7 | Streaming chat API | 2026-12-03 | `399c7ee` | 3 (`apps/web/src/app/api/repos/[id]/chat/route.test.ts`) | `POST /api/repos/:id/chat` SSE (`retrieval`, `claims`, `done`, `error`), length validation, `429` + `Retry-After`, `404` |
| 10.8 | Chat evaluation | 2026-12-03 | pending | 1 (`packages/core/src/chat/eval-harness.test.ts`) | `evaluateChat` + `eval/run-chat.ts` (`pnpm eval:chat`); live 25-Q `shop-api` run: `93` citations, `100.0%` validity, `96.0%` expected-file, `0.0%` hallucinated |
| 10.9 | Prompt-injection test | 2026-12-03 | pending | 1 (`packages/core/src/chat/prompt-injection.test.ts`) | `fixtures/prompt-injection-repo/` delimiter containment test + live `gemini-flash-lite-latest` check passed cleanly |

## Gate reports
### Gate 0 — Preflight (2026-11-30)
- Tools present: Node v22.14.0, pnpm 10.34.8, git 2.49.0, PostgreSQL 17.5 (`psql`, `pg_config`), pgvector v0.8.7.
- Infra healthy: `postgresql-x64-17` running; `codetour_dev` and `codetour_test` healthy with `vector` extension and `pg-boss` verified (4/4 tests passing).
- Repo hygiene: `.env` and `.clones/` verified ignored; `.env.example` contains only dummy/empty values; no secrets tracked.

### Gate 1 — Monorepo Scaffold (2026-11-30)
- `pnpm check` green (typecheck + Biome lint + 11 unit tests across `core`, `worker`, `web`).
- `pnpm build` green across `core`, `worker`, and `web`.
- `pnpm test:pg-boss` green (4/4 integration tests on `codetour_test`).
- `pnpm audit --audit-level=high`: 0 vulnerabilities.
- `tsconfig.base.json` strictness confirmed; `noExplicitAny: "error"` enforced by Biome.

### Gate 2 — Database and Domain Model (2026-11-30)
- All 13 tables (`repos`, `files`, `symbols`, `edges`, `modules`, `chunks`, `summaries`, `tours`, `flows`, `git_stats`, `jobs`, `llm_cache`, `progress`) migrated cleanly to `codetour_dev` and `codetour_test`.
- Indexes (`edges_repo_id_kind_idx`, `edges_src_id_idx`, `edges_dst_id_idx`, `chunks_tsv_gin_idx`, `chunks_embedding_hnsw_idx`) verified.
- `pnpm check` green (27 tests in `core`, 1 in `worker`, 1 in `web`) + `pnpm build` green.

### Gate 3 — LLM and Embedding Provider Layer (2026-11-30)
- All 40 new LLM/embedding/prompt/health-check unit & integration tests passing offline (no external network calls).
- 2,000-call bulk pool simulation with injected 429s verified: `nvidia <= 800`, `groq <= 700`, `ollama` handled overflow; zero limits exceeded.
- `pnpm llm:check` verified with zero API keys (reports `not configured`, leaks zero secrets).
- Manual Ollama embedding check (`3.11`) and live-key `pnpm llm:check` (`3.13`) pending user adding keys / installing Ollama.

### Gate 4 — Ingestion (2026-12-03)
- `pnpm check` green: typecheck (`core`, `worker`, `web`), Biome lint (97 files, 0 issues), 141 tests passed (`core`: 139 across 33 files, `worker`: 1, `web`: 1).
- `pnpm build` verified cleanly across workspace.
- Security audit: 36 URL-fuzz rejection cases (`repo-url.test.ts`), `shell: false` argument-array `git clone` with `core.hooksPath=/dev/null` (hook marker test), `lstat`/`realpath` symlink confinement + `subpath` traversal rejection, `.clones/` empty after both success and failure, and `maxFileCount`/`maxTotalBytes`/`maxRepoSizeBytes` limits enforced.
- Manual public-repo ingest verified: `pnpm ingest https://github.com/octocat/Hello-World` (`master @ 7fd1a60`, 1 file kept, `.clones/` cleaned up).

### Gate 5 — Parsing (tree-sitter) (2026-12-03)
- `pnpm check` green: typecheck (`core`, `worker`, `web`), Biome lint (131 files, 0 issues), 161 tests passed (`core`: 159 across 43 files, `worker`: 1, `web`: 1).
- `pnpm build` verified cleanly across workspace.
- Decision `D-005`: chose `web-tree-sitter@0.22.6` + `tree-sitter-wasms@0.1.13` (zero native C++ builds, WASM isolation, 150 ms / 500 files).
- Real-repo audit (Step 5.12):
  - `sindresorhus/p-limit`: 6 parseable files (5 ok, 1 partial, 0 failed — 0.00% failure rate), 47 symbols (min 0 / median 9 / max 13).
  - `pallets/itsdangerous`: 15 parseable files (15 ok, 0 failed — 0.00% failure rate), 169 symbols (min 0 / median 12 / max 24).
  - Spot-check (20/20 = 100% accurate): `benchmark.js:25` `simulateApiCall`, `benchmark.js:135` `ioIntensiveTask`, `benchmark.js:206` `adaptiveTask`, `index.d.ts:135` `limitFunction`, `index.js:32` `pLimit.run`, `index.js:94` `pLimit.set`, `index.js:144` `validateConcurrency`, `scripts/benchmarker.js:54` `Benchmarker.run`, `scripts/benchmarker.js:122` `BenchmarkSuite.scenarios`, `scripts/benchmarker.js:214` `cpuWork`, `docs/conf.py:6` `project`, `docs/conf.py:51` `html_static_path`, `src/itsdangerous/encoding.py:53` `bytes_to_int`, `src/itsdangerous/serializer.py:33` `is_text_serializer`, `src/itsdangerous/serializer.py:345` `Serializer.load`, `src/itsdangerous/signer.py:176` `Signer.secret_key`, `src/itsdangerous/timed.py:177` `TimedSerializer.iter_unsigners`, `tests/test_itsdangerous/test_serializer.py:37` `TestSerializer.serializer_factory`, `tests/test_itsdangerous/test_serializer.py:155` `TestSerializer.test_fallback_signers`, `tests/test_itsdangerous/test_signer.py:80` `TestSigner.test_digest_method`.
- Gate 5 audit: goldens intact, per-file timeout + bounded concurrency + failure isolation verified (`orchestrator.test.ts`), zero network dependencies in extractors/tests, idempotent hash-skip & range/sibling/parent invariants verified (`persist-symbols.test.ts`).

### Gate 6 — Graph, Entrypoints, Modules, Git Analytics (2026-12-03)
- `pnpm check` & `pnpm build` green across `core`, `worker`, and `web` (188 tests in `core` across 54 files, 1 in `worker`, 1 in `web`; 154 Biome files clean).
- Determinism: two independent full-graph runs on `pallets/itsdangerous` produced byte-identical JSON (`DETERMINISTIC_RUNS_EQUAL: true`).
- Traversal bounds & confidence semantics: documented in `DECISIONS.md` (`D-006`): `HARD_MAX_DEPTH = 20`, `DEFAULT_MAX_NODES = 500`, `DEFAULT_MAX_EDGES = 2000`, `fanOutCap = 10` with truncation flags; confidence tiers `1.0` (exact) -> `0.90–0.95` (imported) -> `0.65–0.75` (member) -> `0.25–0.40` (fallback).
- Real-repo audit (`pallets/itsdangerous`, Step 6.12): 15 file nodes, 169 symbol nodes, 73 import edges (0 unresolved), 241 call edges (94 / 39.0% with confidence >= 0.8), 18 inheritance edges, 34 test edges, 5 modules, 15/15 (100%) sampled high-confidence edges verified.
- Entrypoint false-positive review on 2 real library repos (`pallets/itsdangerous`, `sindresorhus/p-limit`): 0 false-positive entrypoints detected (`[]` on both).

### Gate 7 — Chunking, Indexing, and Retrieval (2026-12-03)
- `pnpm check` & `pnpm build` green across `core`, `worker`, and `web`.
- Repo isolation verified in `vector-search.test.ts` and `fts.test.ts`: cross-repo chunks never leak; empty repo returns `[]`.
- Embedding cost check verified in `embed-chunks.test.ts` and `persist-chunks.test.ts`: only missing/changed chunks are embedded (`FakeEmbedder` call count = 0 on re-run; mid-way crash resumes without duplicating completed batches; editing one function preserves unchanged chunks' embeddings).
- Retrieval evaluation reproducible from clean DB (`pnpm eval:retrieval -- --enforce-bar` on `codetour_test`): `shop-api` (22 questions) -> `Recall@5 = 0.909`, `Recall@10 = 1.000`, `MRR = 0.549` (exceeds `Recall@10 >= 0.70` bar, 0.000 regression across repeated runs).

### Gate 8 — Summarization (2026-12-03)
- `pnpm check` & `pnpm build` green across `core`, `worker`, and `web`.
- Prompt-injection fixture test (`prompts.test.ts`): spoofed `<<<REPO_DATA_END>>>` delimiters sanitized and confined strictly inside `<<<REPO_DATA_START>>>`...`<<<REPO_DATA_END>>>`.
- Cache-hit rate on re-run (`audit-phase8.ts` on `shop-api`): `15 / 15` (`100%` cache hit rate, `0` LLM calls, `0` tokens on re-run).
- Budget guard (`budget.test.ts`): `maxCalls: 2` summarized highest-centrality files (`src/core.ts`, `src/mid.ts`) first and degraded `src/low.ts`, module, and system summaries with `partial: true`.
- Mention checker & spend report (`shop-api`, 11 files + 3 modules + 1 system = 15 summaries): `15` LLM calls, `5,191` tokens total; `15 / 15` (`100%`) summaries passed mention check (`48 / 48` mentions verified).

### Gate 9 — Pipeline Orchestration and Jobs (2026-12-03)
- Crash-resume proven (`stage-wiring.test.ts`): killing worker mid-pipeline and restarting resumes from the interrupted stage without re-running completed stages.
- Zero orphaned `.clones/` dirs (`pipeline-e2e.test.ts`, `failure-cancel.test.ts`, and `RealCollab` run `remainingClones: []`).
- No stuck jobs after graceful worker stop (`queue-worker.test.ts`): active job drains to `done`, queued jobs persist across restart and complete.
- Progress events leak nothing sensitive (`progress-events.test.ts`): only `{jobId, status, stage, pct, message, partial, errorCode, timestamp}` emitted via `LISTEN`/`NOTIFY`, isolated by `jobId`.
- Real-repo run (`https://github.com/rk0802p/RealCollab`, 114 files / 283 symbols / 509 edges / 36 modules / 430 chunks): Run 1 `88.9s` (`cloning` 2.47s, `parsing` 1.55s, `graphing` 1.21s, `indexing` 3.63s, `summarizing` 79.92s across `groq` + `gemini`, `32` calls, `9,173` in / `2,549` out tokens, `0` failures); Run 2 `parsing` dropped to `3ms` (100% file hash cache hit) and reused all 32 cached summaries.

### Gate 10 — Citations, Verifier, and Chat (2026-12-03)
- `apps/web/src` audit: zero raw LLM text rendered outside `renderVerifiedChatAnswer` / `applyUnverifiedClaimPolicy`.
- `packages/core/src/citations/verifier.ts` audit: zero LLM or network dependencies (pure deterministic verification against pinned SHA, file store, line bounds, range limit, and symbols).
- `pnpm eval:chat -- --live --enforce-bar` (`shop-api`, 25 questions, `gemini-flash-lite-latest` + `groq`): `93` shipped citations, **Citation validity = `100.0%`** (≥95% bar), **Answer-has-expected-file = `96.0%`**, **Hallucinated-file rate = `0.0%`** (0% bar).
- Prompt injection (`prompt-injection.test.ts` + live `gemini-flash-lite-latest` check on `fixtures/prompt-injection-repo/`): injected `README.md` & comment instructions confined inside `<<<REPO_DATA_START>>>`...`<<<REPO_DATA_END>>>` and ignored by the model.
- Abuse cases (`apps/web/src/app/api/repos/[id]/chat/route.test.ts`): oversized inputs rejected with `400`, per-IP rate limit returns `429` with `Retry-After`, unknown repo returns `404`.

## Metrics log
- **Retrieval Baseline (Step 7.8, `shop-api`, 22 questions)**: `Recall@5 = 0.409`, `Recall@10 = 0.773`, `MRR = 0.293` (default `plainto_tsquery` + `FakeEmbedder`, `ftsWeight = 1`, `vectorWeight = 1`)
- **Retrieval Iteration 1 (Step 7.9, `shop-api`, 22 questions)**: `Recall@5 = 0.909` (+0.500), `Recall@10 = 1.000` (+0.227), `MRR = 0.549` (+0.256) — added `SEARCH_STOPWORDS` filtering, sanitized multi-word `to_tsquery` OR-matching in `searchChunksFts`, and deterministic `(filePath, startLine)` tie-breaking; updated `eval/baseline.json` and wired `pnpm eval:retrieval -- --enforce-bar` into CI.
- **Chat Eval (Step 10.8, `shop-api`, 25 questions, live `gemini-flash-lite-latest` + `groq`)**: `93` shipped citations, `100.0%` citation validity, `96.0%` answer-has-expected-file, `0.0%` hallucinated-file rate (`eval/chat-baseline.json`).

## Ideas parked (not in scope yet)
- Multi-provider capacity-aware pooling + circuit breaker + NVIDIA NIM endpoints (integrated into PLAN.md Steps 3.6–3.8)

## Known issues
- None
