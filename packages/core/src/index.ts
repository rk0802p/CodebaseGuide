export {
  type ChunkFileInput,
  type ChunkOptions,
  chunkFile,
  type CodeChunk,
  DEFAULT_MAX_CHUNK_CHARS,
  DEFAULT_MIN_CHUNK_CHARS,
  DEFAULT_OVERLAP_LINES,
  DEFAULT_OVERLAP_STATEMENTS,
  deriveChunkId,
  formatChunkHeader,
} from './chunking/chunker.js';
export {
  deriveRepoChunkId,
  type FileChunksInput,
  type PersistChunksOptions,
  type PersistChunksSummary,
  persistChunks,
} from './chunking/persist-chunks.js';
export {
  DEFAULT_EMBED_BATCH_SIZE,
  type EmbedChunksOptions,
  type EmbedChunksSummary,
  embedRepoChunks,
} from './chunking/embed-chunks.js';
export {
  DEFAULT_FTS_LIMIT,
  type FtsSearchHit,
  type FtsSearchOptions,
  type PopulateTsvOptions,
  populateChunkTsvectors,
  searchChunksFts,
  splitCodeIdentifier,
  tokenizeForSearch,
} from './retrieval/fts.js';
export {
  DEFAULT_VECTOR_LIMIT,
  searchChunksByTextVector,
  searchChunksVector,
  type VectorSearchHit,
  type VectorSearchOptions,
  type VectorTextSearchOptions,
} from './retrieval/vector-search.js';
export {
  DEFAULT_FTS_WEIGHT,
  DEFAULT_RRF_K,
  DEFAULT_VECTOR_WEIGHT,
  fuseRrf,
  type HybridSearchHit,
  type HybridSearchOptions,
  type RrfOptions,
  searchChunksHybrid,
} from './retrieval/hybrid-rrf.js';
export {
  DEFAULT_EXPANSION_MAX_ADDED,
  DEFAULT_EXPANSION_MAX_SEEDS,
  DEFAULT_EXPANSION_MIN_CONFIDENCE,
  DEFAULT_EXPANSION_TOKEN_BUDGET,
  defaultEstimateTokens,
  type ExpandedChunk,
  type ExpansionRelation,
  expandHitsWithGraph,
  type GraphExpansionOptions,
  type GraphExpansionResult,
} from './retrieval/graph-expansion.js';
export {
  checkEvalRegression,
  type EvalBaseline,
  EvalBaselineSchema,
  type EvalDataset,
  EvalDatasetSchema,
  type EvalMetrics,
  type EvalQuestion,
  EvalQuestionSchema,
  type EvalQuestionResult,
  type EvalRetrievedHit,
  type EvalRetriever,
  type EvalRunReport,
  evaluateRetrieval,
  formatEvalTable,
} from './retrieval/eval-harness.js';
export {
  REPO_DATA_END_DELIMITER,
  REPO_DATA_START_DELIMITER,
  type RenderedSummaryPrompt,
  renderSummaryPrompt,
  sanitizeRepoTextForPrompt,
} from './summarization/prompts.js';
export {
  type FileSummary,
  FileSummarySchema,
  type ModuleSummary,
  ModuleSummarySchema,
  type SummaryTargetType,
  SummaryTargetTypeSchema,
  type SymbolSummary,
  SymbolSummarySchema,
  type SystemOverview,
  SystemOverviewSchema,
} from './summarization/schemas.js';
export {
  computeSymbolSummaryInputHash,
  type SummarizeSymbolInput,
  type SummarizeSymbolOptions,
  type SummarizeSymbolResult,
  type SummaryBudgetGuard,
  summarizeSymbol,
} from './summarization/symbol-summarizer.js';
export {
  computeFileSummaryInputHash,
  evaluateFileSkipRule,
  type FileDependencyInput,
  type FileSymbolSummaryInput,
  type SummarizeFileInput,
  type SummarizeFileOptions,
  type SummarizeFileResult,
  summarizeFile,
} from './summarization/file-summarizer.js';
export {
  computeModuleSummaryInputHash,
  ensureUniqueModuleName,
  type ModuleMemberFileInput,
  type SummarizeModuleInput,
  type SummarizeModuleOptions,
  type SummarizeModuleResult,
  summarizeModule,
} from './summarization/module-summarizer.js';
export {
  computeSystemOverviewInputHash,
  filterExistingTopModules,
  type SummarizeSystemInput,
  type SummarizeSystemOptions,
  type SummarizeSystemResult,
  type SystemModuleSummaryInput,
  summarizeSystem,
} from './summarization/system-summarizer.js';
export {
  type RepoFileInput,
  type RepoModuleInput,
  type SummarizeRepoInput,
  type SummarizeRepoOptions,
  type SummarizeRepoResult,
  summarizeRepository,
} from './summarization/pipeline.js';
export {
  type JobBudgetConfig,
  JobBudgetGuard,
  type JobBudgetSnapshot,
} from './summarization/budget.js';
export {
  auditSummaryMentions,
  buildRepoMentionIndex,
  checkSummaryMentions,
  isMentionInRepo,
  type MentionAuditReport,
  type MentionCheckResult,
  type RepoMentionCorpus,
  type RepoMentionIndex,
} from './summarization/mention-checker.js';
export {
  assertLegalJobTransition,
  InvalidJobTransitionError,
  isLegalJobTransition,
  isTerminalJobStatus,
  JOB_STATES,
  type JobStage,
  JobStageSchema,
  type JobStatus,
  JobStatusSchema,
  LEGAL_JOB_TRANSITIONS,
  PIPELINE_STAGES,
  STAGE_DEFAULT_PROGRESS,
  TERMINAL_JOB_STATES,
} from './jobs/state-machine.js';
export {
  createJob,
  type CreateJobInput,
  CreateJobInputSchema,
  getJobById,
  JobNotFoundError,
  type JobRecord,
  listJobsByRepo,
  transitionJob,
  type TransitionJobOptions,
  TransitionJobOptionsSchema,
  updateJobProgress,
  type UpdateJobProgressInput,
  UpdateJobProgressInputSchema,
} from './jobs/job-store.js';
export {
  createJobQueue,
  INDEX_REPO_QUEUE,
  type IndexRepoJobPayload,
  IndexRepoJobPayloadSchema,
  type JobQueueClient,
  type JobQueueOptions,
  type JobQueueStopOptions,
} from './jobs/queue.js';
export {
  ACTIVE_EXECUTION_STAGES,
  type ActiveExecutionStage,
  cancelJob,
  type CancelJobOptions,
  type CancelJobResult,
  createStubStageHandlers,
  runJobPipeline,
  type RunJobPipelineOptions,
  STAGE_FAILURE_CODES,
  type StageContext,
  StageExecutionError,
  type StageHandler,
  type StageHandlers,
  startWorkerConsumer,
  type StartWorkerConsumerOptions,
  type StubStageHandlersOptions,
  type WorkerConsumerHandle,
} from './jobs/worker-runner.js';
export {
  createPipelineStageHandlers,
  type GraphingStageSummary,
  type IndexingStageSummary,
  type PipelineRuntimeDeps,
  runCloningStage,
  runGraphingStage,
  runIndexingStage,
  runParsingStage,
  runSummarizingStage,
} from './jobs/pipeline-stages.js';
export {
  emitJobProgressNotification,
  formatSseProgressFrame,
  JOB_PROGRESS_CHANNEL,
  type JobProgressEvent,
  JobProgressEventSchema,
  type JobProgressSubscription,
  jobRecordToProgressEvent,
  type SubscribeJobProgressOptions,
  subscribeJobProgressEvents,
} from './jobs/progress-events.js';
export { type AppConfig, type AppLimits, loadConfig } from './config.js';
export {
  type AppDatabase,
  createDb,
  type DatabaseClient,
  resetTestDatabase,
  runMigrations,
} from './db/client.js';
export {
  createRepo,
  deleteFilesByPaths,
  getFilesByRepo,
  getLlmCache,
  getRepoById,
  INSERT_BATCH_SIZE,
  type InsertEdgeInput,
  InsertEdgeInputSchema,
  type InsertSymbolInput,
  InsertSymbolInputSchema,
  insertEdges,
  insertSymbols,
  type NeighborsQuery,
  NeighborsQuerySchema,
  neighbors,
  type UpsertFileInput,
  UpsertFileInputSchema,
  type UpsertLlmCacheInput,
  UpsertLlmCacheInputSchema,
  type UpsertRepoInput,
  UpsertRepoInputSchema,
  type UpdateRepoPinInput,
  UpdateRepoPinInputSchema,
  updateRepoPin,
  updateRepoStatus,
  upsertFiles,
  upsertLlmCache,
} from './db/repositories.js';
export {
  type CitationParseErrorCode,
  formatCitation,
  InvalidCitationError,
  normalizeCitation,
  normalizeCitationPath,
  parseCitation,
  type ParseCitationOptions,
} from './citations/citation.js';
export {
  buildCitationVerificationCorpus,
  type CitationVerificationCorpus,
  type CitationVerificationFailureCode,
  type CitationVerificationResult,
  DEFAULT_MAX_CITATION_RANGE_LINES,
  type VerifiedFileEntry,
  type VerifiedSymbolEntry,
  type VerifyCitationOptions,
  verifyCitation,
  verifyCitations,
} from './citations/verifier.js';
export {
  type ChatAnswer,
  ChatAnswerSchema,
  type RawLlmChatAnswer,
  RawLlmChatAnswerSchema,
  type RawLlmClaim,
  RawLlmClaimSchema,
  renderChatAnswer,
  type VerifiedChatAnswer,
} from './chat/schemas.js';
export {
  CHAT_GROUNDED_PROMPT_NAME,
  type ChatContextBlock,
  type ChatHistoryTurn,
  formatChatContextBlocks,
  type RenderChatPromptInput,
  type RenderedChatPrompt,
  renderChatPrompt,
} from './chat/prompts.js';
export {
  answerRepoQuestion,
  type AnswerRepoQuestionOptions,
  type AnswerRepoQuestionResult,
  applyUnverifiedClaimPolicy,
  DEFAULT_CHAT_CONTEXT_TOKEN_BUDGET,
  DEFAULT_CHAT_TOP_K,
  renderVerifiedChatAnswer,
  rewriteFollowUpQuery,
} from './chat/orchestrator.js';
export {
  type ChatEvalAsker,
  type ChatEvalDataset,
  ChatEvalDatasetSchema,
  type ChatEvalMetrics,
  type ChatEvalQuestion,
  ChatEvalQuestionSchema,
  type ChatEvalQuestionResult,
  type ChatEvalReport,
  evaluateChat,
  formatChatEvalTable,
} from './chat/eval-harness.js';
export {
  type Citation,
  CitationSchema,
  type Claim,
  ClaimSchema,
  type DomainEdge,
  DomainEdgeSchema,
  type DomainSymbol,
  DomainSymbolSchema,
  type EdgeKind,
  EdgeKindSchema,
  type EdgeNodeType,
  EdgeNodeTypeSchema,
  type ErrorCode,
  ErrorCodeSchema,
  type Flow,
  FlowSchema,
  type FlowStep,
  FlowStepSchema,
  type SymbolKind,
  SymbolKindSchema,
  type TourStep,
  TourStepSchema,
} from './domain/schemas.js';
export { AppError, ConfigError } from './errors.js';
export {
  PathConfinementError,
  type SkipReason,
  type WalkedFile,
  type WalkRepoOptions,
  type WalkReport,
  walkRepoFiles,
} from './ingestion/file-walker.js';
export {
  formatIngestSummary,
  type IngestRepositoryOptions,
  type IngestSummary,
  ingestRepository,
} from './ingestion/ingest-repo.js';
export {
  type CloneRefInfo,
  GitRefResolutionError,
  resolveCloneRefInfo,
} from './ingestion/git-ref.js';
export {
  detectWorkspaces,
  type PackageEcosystem,
  type PackageRoot,
  type WorkspaceDetectionResult,
} from './ingestion/workspace-detect.js';
export {
  type DetectedLanguage,
  detectLanguage,
  isTestFile,
} from './ingestion/language-detect.js';
export {
  ContentStoreError,
  type PersistFilesSummary,
  persistIngestedFiles,
  readFromContentStore,
  writeToContentStore,
} from './ingestion/persist-files.js';
export {
  InvalidRepoUrlError,
  MAX_REPO_URL_LENGTH,
  type ParsedRepoUrl,
  parseRepoUrl,
} from './ingestion/repo-url.js';
export {
  CloneTimeoutError,
  getDirectorySizeBytes,
  RepoNotFoundError,
  RepoPrivateOrMissingError,
  RepoTooLargeError,
  type SafeCloneOptions,
  type SafeCloneResult,
  safeClone,
} from './ingestion/safe-clone.js';
export {
  CachedLlmClient,
  type CachedLlmClientOptions,
  computeLlmCacheKey,
  type LlmCacheKeyInput,
} from './llm/cache.js';
export {
  CachedEmbedder,
  type Embedder,
  EmbeddingError,
  OpenAiCompatEmbedder,
  type OpenAiCompatEmbedderOptions,
} from './llm/embedder.js';
export {
  FakeEmbedder,
  FakeLlm,
  type FakeLlmOptions,
  type FakeLlmScriptedStep,
} from './llm/fake.js';
export {
  AllProvidersFailedError,
  type FallbackChainOptions,
  FallbackLlmChain,
  type FallbackProviderTarget,
} from './llm/fallback.js';
export {
  type CheckProvidersOptions,
  checkProviders,
  formatHealthCheckReport,
  type ProviderCheckStatus,
  type ProviderHealthResult,
} from './llm/health-check.js';
export {
  type ChatJsonResult,
  chatJson,
  extractJsonBlock,
  InvalidLlmOutputError,
} from './llm/json.js';
export {
  OpenAiCompatClient,
  type OpenAiCompatClientOptions,
  parseRetryAfterMs,
} from './llm/openai-compat.js';
export {
  CircuitBreaker,
  type CircuitBreakerOptions,
  type CircuitState,
  PooledLlmRouter,
  type PooledLlmRouterOptions,
  type PooledTarget,
} from './llm/pool.js';
export {
  type Clock,
  DailyCapExceededError,
  ProviderRateLimiter,
  type RateLimitBudget,
  type RateLimitConfig,
  systemClock,
} from './llm/rate-limiter.js';
export {
  loadPrompt,
  PromptError,
  type PromptTemplate,
  parsePromptTemplate,
} from './llm/prompts.js';
export {
  DEFAULT_PROVIDER_ENTRIES,
  estimateRequestTokens,
  type ModelPool,
  ModelPoolSchema,
  type PrivacyClass,
  PrivacyClassSchema,
  type ProviderEntry,
  ProviderEntrySchema,
  ProviderRegistry,
  ProviderRegistrySchema,
} from './llm/registry.js';
export { RetryingLlmClient, type RetryPolicyOptions } from './llm/retry.js';
export {
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
  LlmError,
  type LlmErrorKind,
  type LlmErrorOptions,
  type LlmMessage,
  type LlmRole,
  type LlmUsage,
} from './llm/types.js';
export {
  type CreateLoggerOptions,
  createChildLogger,
  createLogger,
  type Logger,
  type LoggerBindings,
  type LogLevel,
} from './logger.js';

/**
 * Returns the canonical CodeTour service greeting for workspace smoke checks.
 *
 * @param name - Optional component name to include in the greeting.
 * @returns A formatted greeting string.
 */
export function getGreeting(name = 'CodeTour'): string {
  return `Hello from ${name}`;
}
