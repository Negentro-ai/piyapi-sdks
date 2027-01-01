/**
 * PiyAPI Memory SDK
 *
 * Official TypeScript SDK for the PiyAPI Memory API
 *
 * @packageDocumentation
 */

// Main client
export { PiyAPIClient } from './client';

// The SDK's version (also sent as X-PiyAPI-Client: piyapi-sdk-ts/<version>)
export { VERSION } from './version';

// Types
export type {
  // Configuration
  PiyAPIClientConfig,
  CallOptions,

  // Memory types
  Memory,
  CreateMemoryInput,
  UpdateMemoryInput,
  RecordRef,
  RecordRefFilter,
  ReplaceOutcome,
  ReplacesTarget,
  RecordDirectory,
  RecordDirectoryEntry,
  ListRecordRefsOptions,
  ListMemoriesOptions,
  PaginatedMemories,
  BatchCreateResult,
  BatchDeleteResult,
  MemoryStatus,
  RestoreMemoryResult,

  // Conversation ingest
  IngestMessage,
  ConversationIngestInput,
  ConversationIngestResponse,
  ConversationIngestResult,
  IngestedWindow,
  IngestWindowError,

  // Search types
  SemanticSearchOptions,
  HybridSearchOptions,
  SearchResult,
  HybridSearchResult,
  SemanticSearchResponse,
  SearchTextBudget,
  HybridSearchResponse,
  FuzzySearchResult,
  FuzzySearchResponse,

  // Deduplication types
  DuplicateGroup,
  DeduplicateResult,

  // Browse / Navigation types (PHASE-0-GAP4)
  ProjectInfo,
  TopicInfo,
  TopicTunnel,

  // Usage types
  CurrentUsage,
  CostBreakdown,
  UsageProjections,
  UsageTrend,
  OverageRisk,
  UsageDashboard,

  // Error types
  APIErrorResponse,
  APIErrorCode,

  // Cost estimation types
  PlanType,
  PlanPricing,
  CostEstimationParams,
  CostEstimationResult,
  CostEstimationBreakdown,

  // Smart Context types
  ContextSession,
  RetrieveContextOptions,
  AskOptions,
  AskResponse,
  AskHistoryTurn,
  AbstainReason,
  AbstainSignal,
  LeanRelevance,
  MemoryWithRelevance,
  DeltaMetadata,
  ContextRetrievalResponse,
  ContextHeader,
  ConversationMode,
  RetrieveConversationOptions,
  ConversationMemory,
  ConversationRetrievalResponse,

  // Graph types
  GraphNode,
  GraphEdge,
  GraphOptions,
  GraphResponse,
  MemoryRelationships,
  GraphStats,

  // Version & Rollback types
  MemoryVersion,
  VersionHistory,
  GetVersionsOptions,
  VersionDetail,
  RollbackResult,
  RelatedMemoriesOptions,
  RelatedMemoriesResponse,
} from './types';

// Per-namespace profiles: adds getProfile, refreshProfile, getProfileBuckets, setProfileBuckets to PiyAPIClient
export type {
  NamespaceProfile,
  ProfileBucket,
  ProfileBuckets,
  ProfileLine,
  ProfileRefreshResult,
} from './profiles';
import './profiles';

// Namespace settings (policy, retention, extraction instructions): adds getNamespaceSettings, updateNamespaceSettings
export type {
  ExcludableCategory,
  NamespacePolicyMode,
  NamespaceSettingField,
  NamespaceIndexStatus,
  NamespaceSettings,
  NamespaceSettingsUpdate,
  NamespaceSettingValues,
  UnitIndexStatus,
} from './namespaceSettings';
import './namespaceSettings';

// Skills (propose from a session, revise, approve, export): adds proposeSkills, createSkill, listSkillSessions,
// getSkillSession, listRepeatedWork, listSkills, getSkill, updateSkill, reviseSkill, approveSkill, rejectSkill, archiveSkill, deleteSkill, exportSkills to PiyAPIClient
export type {
  ApproveSkillOptions,
  CreatedSkill,
  CreateSkillInput,
  ListSkillsOptions,
  ProposeSkillsInput,
  ProposeSkillsResult,
  RanCommand,
  Skill,
  SkillChange,
  SkillEdit,
  SkillExport,
  SkillFailure,
  SkillFile,
  SkillInput,
  SkillPage,
  SkillRequestOptions,
  SkillRun,
  SkillSession,
  SkillSessionPiece,
  RepeatedWork,
  SkillStatus,
  SkillWriteOptions,
} from './skills';
import './skills';

// Working with skills (tests, tasks to hand over, suggestions, outcomes): see skillWork.ts for the methods it adds
export type {
  NewSkillTask,
  NewSkillTest,
  SkillDetail,
  SkillOutcome,
  SkillOutcomes,
  SkillSuggestion,
  SkillsEffect,
  SkillTaskGroup,
  SkillTask,
  SkillTaskResult,
  SkillTest,
  SkillTestReport,
  SkillTestRun,
  SkillTestStanding,
  SkillTry,
  SuggestSkillInput,
  SuggestedSkill,
} from './skillWork';
import './skillWork';

// End-user memory controls: short-lived tokens (server) and the end user's client (browser)
export * from './endUser';

// Agent loop: act-or-explain
export {
  ACT_OR_EXPLAIN_NUDGE,
  READ_ONLY_TOOL_PREFIXES,
  actOrExplain,
  asksToConfirmFirst,
  isIrreversibleRequest,
  isReadOnlyTool,
} from './agentLoop';
export type { ActOrExplainInput } from './agentLoop';

// Searches first: your model writes the searches, before it sees any memory
export { parseSearches, searchesPrompt, writeSearches } from './searchesFirst';
export { applyPicks, pickNotes, pickPrompt } from './pickNotes';
export type { PickableResult } from './pickNotes';
export { noteLabel, noteList } from './noteLabel';
export type { DatedResult } from './noteLabel';

// Search again: your model reads what ask found and may search a few more times before it answers
export {
  SEARCH_AGAIN_INSTRUCTIONS,
  searchAgain,
  searchMemoryFunction,
  searchMemoryTool,
} from './searchAgain';
export type { SearchAgainClient, SearchAgainOptions, SearchAgainReader } from './searchAgain';

// Constants
export { PLAN_PRICING } from './types';
export { recordRefsOf, refFilterOf, refsAnyOf } from './refFilter';
export { SDK_LIMITS } from './limits';

// Errors
export {
  PiyAPIError,
  AuthenticationError,
  ValidationError,
  NotFoundError,
  PermissionError,
  ConflictError,
  DuplicateContentError,
  StorageLimitError,
  RateLimitError,
  ServiceUnavailableError,
  ServiceBusyError,
  TimeoutError,
  NetworkError,
  RequestAbortedError,
} from './errors';

// Error types
export type { UsageInfo, ActionableErrorInfo } from './errors';

// Anthropic memory tool backend (memory_20250818) over /api/v1/memory-files
export { PiyAPIMemoryTool, MemoryToolError, memoryTool } from './memoryTool';
export type {
  PiyAPIMemoryToolOptions,
  MemoryToolCommand,
  MemoryFile,
  MemoryFileSnippet,
  MemoryFileSearchResult,
  MemoryFileBatchResult,
} from './memoryTool';

// Memory as a folder for agents: ls / cat / grep (semantic) / echo > over /api/v1/memory-files, no real shell
export {
  MemoryShell,
  MemoryShellNotFound,
  memoryShell,
  memoryShellTool,
  memoryShellFunction,
  memoryFilesBackend,
} from './memoryShell';
export type { MemoryShellBackend, MemoryShellOptions, MemoryShellResult } from './memoryShell';

// Memory import, forget and erase: adds importMemories, forgetMemories, confirmForget, findToForget, forgetChosen,
// eraseMemories to PiyAPIClient
export type {
  ImportOptions,
  ImportItemResult,
  ImportCounts,
  ImportReport,
  ForgetFilters,
  ForgetPreview,
  ForgetResult,
  EraseTarget,
  EraseResult,
  ForgetPage,
  ForgetPageItem,
  ForgetNotice,
  ForgetChoice,
  ForgetChosenResult,
  FindToForgetOptions,
} from './portability';
import './portability';

// Document upload (multipart, with optional namespace and metadata): adds uploadDocument to PiyAPIClient
export type {
  DocumentReplacesResult,
  DocumentUploadResult,
  UploadDocumentOptions,
} from './documents';
import './documents';

// Media and transcripts: adds client.media (upload, addImage, get, list, transcript, playback, playbackFor,
// renameSpeaker, correctSegment, forgetSpeaker, aliases, deleteAlias, delete, waitFor) and client.transcripts (add,
// start, append, finish) to PiyAPIClient
export type {
  AddImageOptions,
  AddImageResult,
  AskSourceMedia,
  CitationMedia,
  ForgetSpeakerResult,
  ReadWaitingResult,
  LiveTranscriptResult,
  LiveTranscriptStart,
  MediaAsset,
  MediaChapter,
  MediaCitation,
  MediaKind,
  MediaList,
  MediaListOptions,
  MediaNameAlias,
  MediaPicture,
  MediaPlayback,
  MediaScreen,
  MediaSetting,
  MediaSpeaker,
  MediaStatus,
  MediaTranscript,
  MediaUploadOptions,
  MediaUploadResult,
  MediaUploadTicket,
  TranscriptFileReport,
  TranscriptRequest,
  TranscriptResult,
  TranscriptSegment,
} from './media';
export {
  MediaOperations,
  MediaUploadError,
  TranscriptOperations,
  mediaContentType,
  mediaKindOf,
} from './media';
import './media';

// Streamed answers (POST /api/v1/ask/stream, Server-Sent Events): adds askStream and streamAnswer to PiyAPIClient
export type {
  AskStreamOptions,
  AskStreamResult,
  AskStreamEvent,
  AskStreamStatusEvent,
  AskStreamTokenEvent,
  AskStreamDoneEvent,
  AskStreamOtherEvent,
  StreamAnswerOptions,
} from './askStream';
export { AskStreamError } from './askStream';
export { NO_MODEL_ANSWER_REASONS, degradedReasons, noModelAnswer } from './degraded';
import './askStream';

// Check before acting (POST /api/v1/check): adds check to PiyAPIClient
export type {
  CheckConflict,
  CheckGrade,
  CheckOptions,
  CheckRelated,
  CheckResponse,
  CheckWriterType,
} from './check';
import './check';

// Webhooks your server receives: check the signature and read the event
export type {
  WebhookEvent,
  WebhookEventData,
  WebhookEventType,
  WebhookMemory,
  WebhookQuota,
} from './webhooks';
export { WebhookSignatureError, readWebhook } from './webhooks';
