# CodeTour

An interactive codebase onboarding generator. Paste a public GitHub repository URL to produce an interactive architecture map, a guided reading tour, traced key flows, and a verified-citation Q&A chat pinned to a commit SHA.

> See [`AGENT.md`](./AGENT.md) for architecture and rules, and [`PLAN.md`](./PLAN.md) for the step-by-step build plan.

## Database & Migrations (Dev / Test)
- Apply pending migrations to `DATABASE_URL`: `pnpm db:migrate`
- Generate a new migration after editing `packages/core/src/db/schema.ts`: `pnpm db:generate`
- Test DB (`TEST_DATABASE_URL`, `codetour_test`): `resetTestDatabase(testUrl)` drops all user tables in `public` (preserving `pgvector`) and the `drizzle` schema, then re-applies all migrations from scratch.
