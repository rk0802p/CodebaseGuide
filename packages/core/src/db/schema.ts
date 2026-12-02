import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';

const EMBEDDING_DIM = Number(process.env.EXPECTED_EMBEDDING_DIM ?? '768');

const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

export const repos = pgTable('repos', {
  id: uuid('id').defaultRandom().primaryKey(),
  url: text('url').notNull(),
  owner: text('owner').notNull(),
  name: text('name').notNull(),
  defaultBranch: text('default_branch'),
  indexedSha: text('indexed_sha'),
  status: text('status').notNull().default('pending'),
  errorCode: text('error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const files = pgTable(
  'files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    language: text('language').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    lineCount: integer('line_count').notNull(),
    contentHash: text('content_hash').notNull(),
    isTest: boolean('is_test').notNull().default(false),
    isGenerated: boolean('is_generated').notNull().default(false),
    parseStatus: text('parse_status'),
    parseError: text('parse_error'),
    parsedContentHash: text('parsed_content_hash'),
    centrality: doublePrecision('centrality').notNull().default(0),
  },
  (table) => [uniqueIndex('files_repo_id_path_uidx').on(table.repoId, table.path)],
);

export const symbols = pgTable(
  'symbols',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    qualifiedName: text('qualified_name').notNull(),
    kind: text('kind').notNull(),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    signature: text('signature'),
    parentSymbolId: uuid('parent_symbol_id').references((): AnyPgColumn => symbols.id, {
      onDelete: 'cascade',
    }),
    exported: boolean('exported').notNull().default(false),
  },
  (table) => [
    index('symbols_file_id_idx').on(table.fileId),
    check(
      'symbols_line_range_chk',
      sql`${table.startLine} >= 1 AND ${table.startLine} <= ${table.endLine}`,
    ),
  ],
);

export const edges = pgTable(
  'edges',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    srcType: text('src_type').notNull(),
    srcId: text('src_id').notNull(),
    dstType: text('dst_type').notNull(),
    dstId: text('dst_id').notNull(),
    kind: text('kind').notNull(),
    confidence: doublePrecision('confidence').notNull(),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
  },
  (table) => [
    index('edges_repo_id_kind_idx').on(table.repoId, table.kind),
    index('edges_src_id_idx').on(table.srcId),
    index('edges_dst_id_idx').on(table.dstId),
    check('edges_confidence_chk', sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`),
  ],
);

export const modules = pgTable(
  'modules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    summaryId: uuid('summary_id'),
    centrality: doublePrecision('centrality').notNull().default(0),
    memberFileIds: jsonb('member_file_ids').$type<string[]>().notNull().default([]),
  },
  (table) => [index('modules_repo_id_idx').on(table.repoId)],
);

export const chunks = pgTable(
  'chunks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    symbolId: uuid('symbol_id').references(() => symbols.id, { onDelete: 'set null' }),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    text: text('text').notNull(),
    contentHash: text('content_hash').notNull(),
    embedding: vector('embedding', { dimensions: EMBEDDING_DIM }),
    tsv: tsvector('tsv'),
  },
  (table) => [
    index('chunks_repo_id_idx').on(table.repoId),
    index('chunks_content_hash_idx').on(table.contentHash),
    index('chunks_tsv_gin_idx').using('gin', table.tsv),
    index('chunks_embedding_hnsw_idx').using('hnsw', table.embedding.op('vector_cosine_ops')),
    check(
      'chunks_line_range_chk',
      sql`${table.startLine} >= 1 AND ${table.startLine} <= ${table.endLine}`,
    ),
  ],
);

export const summaries = pgTable(
  'summaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    promptVersion: text('prompt_version').notNull(),
    inputHash: text('input_hash').notNull(),
    modelClass: text('model_class').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    content: jsonb('content').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('summaries_target_version_uidx').on(
      table.targetType,
      table.targetId,
      table.promptVersion,
    ),
    index('summaries_repo_id_idx').on(table.repoId),
  ],
);

export const tours = pgTable(
  'tours',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    audience: text('audience').notNull(),
    goal: text('goal').notNull().default(''),
    sha: text('sha').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    verified: boolean('verified').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('tours_repo_audience_goal_sha_uidx').on(
      table.repoId,
      table.audience,
      table.goal,
      table.sha,
    ),
  ],
);

export const flows = pgTable(
  'flows',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    entrypointSymbolId: uuid('entrypoint_symbol_id').references(() => symbols.id, {
      onDelete: 'set null',
    }),
    label: text('label').notNull(),
    sha: text('sha').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    verified: boolean('verified').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('flows_repo_id_idx').on(table.repoId)],
);

export const gitStats = pgTable(
  'git_stats',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    churnCommits: integer('churn_commits').notNull().default(0),
    distinctAuthors: integer('distinct_authors').notNull().default(0),
    lastChangedAt: timestamp('last_changed_at', { withTimezone: true }),
    coChange: jsonb('co_change').$type<Record<string, number>>().notNull().default({}),
  },
  (table) => [uniqueIndex('git_stats_repo_file_uidx').on(table.repoId, table.fileId)],
);

export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('queued'),
    stage: text('stage').notNull().default('queued'),
    progressPct: integer('progress_pct').notNull().default(0),
    message: text('message'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    partial: boolean('partial').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('jobs_repo_id_idx').on(table.repoId),
    check('jobs_progress_pct_chk', sql`${table.progressPct} >= 0 AND ${table.progressPct} <= 100`),
  ],
);

export const llmCache = pgTable('llm_cache', {
  cacheKey: text('cache_key').primaryKey(),
  promptVersion: text('prompt_version').notNull(),
  modelClass: text('model_class').notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  responseText: text('response_text').notNull(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const progress = pgTable(
  'progress',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    tourId: uuid('tour_id')
      .notNull()
      .references(() => tours.id, { onDelete: 'cascade' }),
    completedStopIds: jsonb('completed_stop_ids').$type<string[]>().notNull().default([]),
    currentStopIndex: integer('current_stop_index').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('progress_repo_tour_uidx').on(table.repoId, table.tourId)],
);
