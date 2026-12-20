export type UserRole = 'admin' | 'guest' | string;
export type QuotaResetMode = 'utc_midnight' | 'rolling_24h';

export interface AuthUser {
  id: string;
  username: string;
  role: UserRole;
  dailyTokenLimit?: number | null;
  quotaResetMode?: QuotaResetMode | string;
  allowedModels?: string[];
  createdAt?: number;
}

export interface DashboardStats {
  providersCount: number;
  modelsCount: number;
  keysCount: number;
}

export interface StatusResponse {
  initialized: boolean;
}

export interface AuthSuccessResponse {
  user: AuthUser;
}

export interface MeResponse {
  user: AuthUser;
  stats: DashboardStats;
}

/* Phase 4 — Models Catalog, Monochrome Logos & 4-Source Public Benchmarks (HU-14, HU-14b, HU-14c, HU-15, HU-16) */

export interface ProviderLogoData {
  hasLogo: boolean;
  svg: string | null;
}

export type BenchmarkSourceKey = 'lmarena' | 'artificialwatch' | 'epoch' | 'opencharts';

export interface LmArenaPeerEntry {
  modelId: string;
  fullId?: string | null;
  displayName: string;
  score: number;
  ciLower?: number | null;
  ciUpper?: number | null;
  rank: number;
  isCurrent?: boolean;
}

export interface LmArenaBenchmarkBlock {
  available: boolean;
  score: number | null;
  ciLower: number | null;
  ciUpper: number | null;
  ciPlusMinus?: number | null;
  sessionsOrVotes: number | null;
  category: string;
  medianCostPerTaskUsd: number | null;
  rank: number | null;
  totalRanked: number | null;
  rankingPeers: LmArenaPeerEntry[];
  sourceUrl: string;
  license: string;
  licenseUrl?: string | null;
  attribution?: string | null;
  capturedAt: string | null;
}

export interface ArtificialWatchAxis {
  axisKey: string;
  label: string;
  percentile: number; // 0..100 percentile (NEVER accuracy %)
  index?: number | null;
  sourceBoard: string;
}

export interface ArtificialWatchBenchmarkBlock {
  available: boolean;
  globalIndex: number | null;
  medianPercentile: number | null;
  axes: ArtificialWatchAxis[];
  rankingPeers?: Array<{
    modelId: string;
    fullId?: string | null;
    displayName: string;
    percentile: number;
    index?: number | null;
    rank: number;
    isCurrent?: boolean;
  }>;
  sourceUrl: string;
  license: string;
  licenseUrl?: string | null;
  attribution?: string | null;
  capturedAt: string | null;
}

export interface EpochBenchmarkRun {
  benchmarkId: string;
  benchmarkName: string;
  score: number;
  unit?: string;
  stderr: number | null;
  evaluatedAt: string | null;
  harness: string;
  trainingFlop?: string | null;
  tokensUsed?: number | null;
}

export interface EpochEciSummary {
  model: string;
  displayName: string | null;
  eci: number;
  eciCiLow: number | null;
  eciCiHigh: number | null;
  date: string | null;
  organization: string | null;
}

export interface EpochBenchmarkBlock {
  available: boolean;
  runs: EpochBenchmarkRun[];
  eci?: EpochEciSummary | null;
  sourceUrl: string;
  license: string;
  licenseUrl?: string | null;
  attribution?: string | null;
  capturedAt: string | null;
}

export interface OpenChartsBenchmarkBlock {
  available: boolean;
  compositeIndex: number | null;
  grade: string | null;
  rankRange: string | null;
  rankingPeers?: Array<{
    modelId: string;
    fullId?: string | null;
    displayName: string;
    compositeIndex: number;
    grade?: string | null;
    rankRange?: string | null;
    isCurrent?: boolean;
  }>;
  methodologyUrl: string;
  sourceUrl: string;
  license?: string | null;
  licenseUrl?: string | null;
  attribution?: string | null;
  capturedAt: string | null;
}

export interface ModelBenchmarksData {
  fullId: string;
  canonicalModelId?: string | null;
  lmarena: LmArenaBenchmarkBlock;
  artificialwatch: ArtificialWatchBenchmarkBlock;
  epoch: EpochBenchmarkBlock;
  opencharts: OpenChartsBenchmarkBlock;
}

/* Phase 6 — Comparator (HU-21) & Playground (HU-22) */

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export type PlaygroundImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export interface PlaygroundImageAttachment {
  type: 'image';
  dataUrl: string;
  mimeType: PlaygroundImageMimeType;
  name?: string | null;
  sizeBytes: number;
}

export type PlaygroundMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface NotebookToolActivity {
  tool: 'buscar_notas' | 'leer_bloc' | 'guardar_nota' | 'editar_nota' | 'borrar_nota';
  status: 'success' | 'error';
  complete?: true;
}
export type NotebookTurn =
  | { status: 'complete' }
  | { status: 'incomplete'; code: string; confirmed: number; rejected: number; skippedCalls: number };

export type NotebookStreamEvent =
  | { activity: NotebookToolActivity }
  | { phase: 'retrying' | 'closing'; code: string };

export interface PlaygroundChatTurn {
  notebookToolActivity?: NotebookToolActivity[];
  notebookTurn?: NotebookTurn;
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoningContent?: string;
  attachments?: PlaygroundImageAttachment[];
  model?: string;
  ttftMs?: number | null;
  tokensPerSec?: number | null;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
  createdAt: number;
}

export interface PlaygroundContextOptions {
  action: 'preview' | 'trim' | 'compact' | 'compact-only' | 'reuse';
  triggerPct?: number;
  targetPct?: number;
  omitTurns?: number;
}

export interface PlaygroundContextResult {
  omittedMessages: number;
  summarizedMessages?: number;
}

export interface PlaygroundChatRequest {
  model: string;
  messages: Array<{
    role: 'system' | 'user' | 'assistant';
    content: string | PlaygroundMessageContentPart[];
    attachments?: PlaygroundImageAttachment[];
  }>;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  systemPrompt?: string;
  useDefaultSystemPrompt?: boolean;
  chatId?: string;
  stream?: boolean;
  context?: PlaygroundContextOptions;
}

export interface PlaygroundChatResponse {
  notebookToolActivity?: NotebookToolActivity[];
  notebookTurn?: NotebookTurn;
  content: string;
  reasoningContent?: string;
  model?: string;
  ttftMs: number | null;
  tokensPerSec: number | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
}

/* HU-43 / HU-43b — Encrypted Per-Account Playground Chat History & Resilient Persistence */

export type PlaygroundMessageRole = 'user' | 'assistant' | 'system';

export interface PlaygroundChatSettings {
  contextPolicy?: { mode: 'off' | 'trim' | 'compact'; triggerPct: number; targetPct: number };
  reasoningEffort?: ReasoningEffort;
  temperature?: number | null;
  maxTokens?: number | null;
  systemPrompt?: string | null;
}

export interface PlaygroundMessageMetrics {
  notebookToolActivity?: NotebookToolActivity[];
  notebookTurn?: NotebookTurn;
  ttftMs?: number | null;
  tokensPerSec?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  reasoningTokens?: number | null;
  error?: string | null;
  errorCode?: string | null;
}

export interface PlaygroundChatSummary {
  id: string;
  title: string;
  modelFullId: string | null;
  settings?: PlaygroundChatSettings | null;
  inProgress?: boolean;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface PlaygroundChatMessage {
  id: string;
  chatId: string;
  role: PlaygroundMessageRole;
  content: string;
  reasoningContent: string | null;
  attachments?: PlaygroundImageAttachment[];
  modelFullId: string | null;
  metrics: PlaygroundMessageMetrics | null;
  createdAt: number;
}

export interface PlaygroundChatDetail {
  chat: PlaygroundChatSummary;
  settings?: PlaygroundChatSettings | null;
  inProgress?: boolean;
  messages: PlaygroundChatMessage[];
  contextOmittedMessages?: number;
  contextSummary?: { text: string; coveredMessages: number };
}

export interface AppendPlaygroundMessageInput {
  role: PlaygroundMessageRole;
  content: string;
  reasoningContent?: string | null;
  attachments?: PlaygroundImageAttachment[];
  modelFullId?: string | null;
  metrics?: PlaygroundMessageMetrics | null;
}

export interface AppendPlaygroundMessagesResult {
  chat: PlaygroundChatSummary;
  message: PlaygroundChatMessage;
  messages: PlaygroundChatMessage[];
}

/* Phase 8 — Users, Invitations (HU-04, HU-05, HU-44) & Encrypted Backups (HU-25, HU-25b) */

export interface ManagedUserItem {
  id: string;
  username: string;
  role: 'admin' | 'guest' | string;
  dailyTokenLimit: number | null;
  quotaResetMode: QuotaResetMode;
  enforceStrictQuota?: boolean;
  allowedModels: string[];
  usedTokensToday?: number;
  usedTokens?: number;
  requestsCount?: number;
  createdAt?: number;
}

export interface InvitationItem {
  id: string;
  dailyTokenLimit: number;
  quotaResetMode?: QuotaResetMode;
  enforceStrictQuota?: boolean;
  allowedModels: string[];
  expiresAt: number;
  usedAt: number | null;
  usedByUserId?: string | null;
  usedByUsername?: string | null;
  createdAt?: number;
}

export interface CreateInvitationInput {
  dailyTokenLimit: number;
  quotaResetMode: QuotaResetMode;
  enforceStrictQuota?: boolean;
  allowedModels: string[];
  expiresInHours?: number;
}

export interface CreateInvitationResult {
  invitation?: InvitationItem;
  token: string;
  inviteUrl: string;
  expiresAt?: number;
}

export interface BackupExportOptions {
  password: string;
  adminPassword?: string;
  includeProvidersAndConfig: boolean;
  includeProviderKeys: boolean;
  includeUsersAndQuotas: boolean;
  includeNodes: boolean;
}

export interface BackupImportResult {
  ok: boolean;
  message?: string;
  restored?: {
    providers?: number;
    providerKeys?: number;
    users?: number;
    nodes?: number;
  };
}

/* Phase 5 — Quota Hero, Percentile Telemetry, 60d Uptime, Activity & System Logs */

export type ProviderRateLimitKind = 'none' | 'requests' | 'tokens' | 'concurrency';
export type ProviderRateLimitWindow = 'hour' | 'day' | 'week';
export type QuotaConfidence = 'header_exact' | 'configured' | 'inferred';
export type QuotaUnit = 'tokens' | 'requests' | 'none';

export interface ProviderAdaptiveQuota {
  providerId: string;
  providerName: string;
  rateLimitKind: ProviderRateLimitKind | null;
  unit: QuotaUnit;
  usableKeysCount: number;
  supportedWindows: ProviderRateLimitWindow[];
  activeWindow: ProviderRateLimitWindow;
  windowSeconds: number;
  windowLabel: string;
  confidence: QuotaConfidence;
  configuredLimit: number | null;
  inferredLimit: number | null;
  effectiveLimit: number | null;
  usedInWindow: number;
  remainingInWindow: number | null;
  headerRemaining: number | null;
  earliestResetAt: string | null;
  recent429Count7d: number;
  adaptiveAdjusted: boolean;
}

export interface FreeQuotaStatus {
  activeWindow: ProviderRateLimitWindow;
  windowSeconds: number;
  windowLabel: string;
  confidence: QuotaConfidence;
  configuredLimit: number | null;
  effectiveLimit: number | null;
  usedInWindow: number;
  remainingInWindow: number | null;
  quotaPercentageRemaining: number | null;
  adaptiveAdjusted: boolean;
  providers: ProviderAdaptiveQuota[];
}

export type QuotaCalibrationStatus = 'green' | 'red' | 'neutral';
export type QuotaCalibrationGranularity = 'hour' | 'day';
export type QuotaCalibrationRange = '24h' | '7d' | '30d';

export interface QuotaCalibrationSummary {
  totalBuckets: number;
  evaluatedBuckets: number;
  greenCount: number;
  redCount: number;
  neutralCount: number;
  accuracyPct: number | null;
  meanAbsErrorPct: number | null;
}

export interface QuotaCalibrationBucket {
  bucketStart: number;
  bucketStartIso: string;
  label: string;
  unit: QuotaUnit;
  predictedLimit: number | null;
  latestPredictedLimit: number | null;
  confidence: QuotaConfidence;
  usableKeysCount: number;
  actualUsed: number;
  allKeysExhausted: boolean;
  exhaustedAt: string | null;
  exhaustedUsed: number | null;
  deltaPct: number | null;
  status: QuotaCalibrationStatus;
  updatedAt: string;
}

export interface ProviderQuotaCalibration {
  providerId: string;
  providerName: string;
  unit: QuotaUnit;
  activeWindow: ProviderRateLimitWindow;
  summary: QuotaCalibrationSummary;
  buckets: QuotaCalibrationBucket[];
}

export interface QuotaCalibrationReport {
  granularity: QuotaCalibrationGranularity;
  range: QuotaCalibrationRange;
  tolerancePct: number;
  generatedAt: string;
  summary: QuotaCalibrationSummary;
  providers: ProviderQuotaCalibration[];
}

export interface MetricsSummary {
  quotaPercentageRemaining: number | null;
  usedTokensToday: number;
  totalDailyLimit: number | null;
  nextResetAt: string | number | null;
  resetMode: 'utc_midnight' | 'rolling_24h' | string;
  providersCount: number;
  activeModelsCount: number;
  onlineNodesCount: number;
  activeWindow?: ProviderRateLimitWindow;
  windowSeconds?: number;
  windowLabel?: string;
  quotaConfidence?: QuotaConfidence;
  effectiveLimit?: number | null;
  adaptiveAdjusted?: boolean;
  providerQuotas?: ProviderAdaptiveQuota[];
}

export interface PercentileTuple {
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  p99: number;
}

export interface NullablePercentileTuple {
  p50: number | null;
  p75: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}

export interface LatencyBucketPoint extends PercentileTuple {
  timestamp: string | number;
  label?: string;
  count?: number;
  hasData?: boolean;
  rawPercentiles?: NullablePercentileTuple;
}

export interface LatencyMetricsData {
  buckets: LatencyBucketPoint[];
  overall?: PercentileTuple | null;
  overallRaw?: NullablePercentileTuple | null;
}

export interface ModelSpeedEntry {
  id: string;
  modelFullId: string;
  providerId: string;
  sampleCount: number;
  ttftMs: PercentileTuple;
  tokensPerSec: PercentileTuple;
  rawTtftMs?: NullablePercentileTuple;
  rawTokensPerSec?: NullablePercentileTuple;
}

export interface ProviderCacheEntry {
  providerId: string;
  providerName: string;
  cacheHitRate: number;
  cacheHitRateNullable?: number | null;
  cachedTokens: number;
  promptTokens: number;
}

export interface SpeedMetricsData {
  models: ModelSpeedEntry[];
  cacheByProvider: ProviderCacheEntry[];
}

export interface UptimeDayCell {
  date: string;
  uptimePct: number | null;
  totalRequests: number;
  errorRequests?: number;
}

export interface ProviderReliabilityEntry {
  providerId: string;
  providerName: string;
  overallUptimePct: number | null;
  days: UptimeDayCell[];
  toolErrorRate7d: number;
  structuredErrorRate7d: number;
  toolErrorRate7dNullable?: number | null;
  structuredErrorRate7dNullable?: number | null;
  totalRequests7d?: number;
}

export type ActivityRange = 'today' | '7d' | '30d';
export type ActivityGroupBy = 'model' | 'provider' | 'user' | 'apiKey';

export interface ActivitySeriesItem {
  key: string;
  label: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  requestsCount?: number;
}

export interface ActivityMetricsData {
  range: ActivityRange;
  groupBy: ActivityGroupBy;
  totals: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
  items: ActivitySeriesItem[];
}

export type SystemLogLevel = 'info' | 'warn' | 'error';
export type SystemLogCategory =
  | 'failover'
  | 'stream_resume'
  | 'node'
  | 'sync'
  | 'auth'
  | 'backup'
  | 'system';

export interface SystemLogEntry {
  id: number | string;
  level: SystemLogLevel;
  category: SystemLogCategory | string;
  message: string;
  meta?: Record<string, unknown> | null;
  createdAt: number | string;
}

export interface SystemLogsResponse {
  logs: SystemLogEntry[];
  total: number;
}

/* Phase 3 — Exit Nodes */

export type NodeMode = 'tailscale' | 'public_ip';
export type NodeStatus = 'online' | 'unresponsive' | 'offline';

export interface NodeAssignedKeyRef {
  id: string;
  providerId: string;
  providerName: string;
  label: string;
  last4: string;
}

export interface ExitNodeItem {
  id: string;
  name: string;
  mode: NodeMode;
  endpoint: string;
  tlsFingerprint?: string | null;
  commit?: string | null;
  updateAvailable?: boolean | null;
  status: NodeStatus;
  lastSeenAt: number | null;
  lastRotatedAt: number | null;
  createdAt?: number;
  assignedKeysCount?: number;
  assignedKeys?: NodeAssignedKeyRef[];
}

export interface CreateNodeInput {
  name: string;
  mode: NodeMode;
  endpoint: string;
  tlsFingerprint?: string;
}

export interface CreateNodeResult {
  node: ExitNodeItem;
  rawToken: string;
  installCommand: string;
  publicIpWarning?: string | null;
}

export interface RotateNodeTokenResult {
  ok: boolean;
  lastRotatedAt: number;
  graceSeconds?: number;
  rawToken?: string;
}

export type NodeUpdatePhase =
  | 'idle'
  | 'checking'
  | 'pulling'
  | 'installing'
  | 'building'
  | 'restarting'
  | 'error';

export interface NodeUpdateResult {
  ok: boolean;
  upToDate?: boolean;
  message: string;
  restarting: boolean;
  previousCommit?: string | null;
  newCommit?: string | null;
}

export interface NodeUpdateErrorDetails {
  code?: string;
  stage?: string | null;
  hint?: string | null;
  recoveryCommand?: string | null;
  details?: string | null;
}

export interface ExitNodeTestResult {
  ok: boolean;
  status: NodeStatus | string;
  latencyMs: number | null;
  error?: string;
  updatePhase?: NodeUpdatePhase;
  updateMessage?: string | null;
}

/* Phase 2 & Phase 7 — Marketplace & Provider Schemas (HU-06, HU-23) */

export type ProviderPackageType = 'official-json' | 'experimental-adapter';
export type ProviderModelsSource = 'api' | 'static';
export type ProviderCategory = 'aggregator' | 'official-api' | 'experimental-adapter';
export type ProviderKeyStatus = 'active' | 'rate_limited' | 'error' | 'no_node' | 'disabled';
export type ProviderKeyEgressMode = 'none' | 'direct' | 'node';

export type DataRetentionKind = 'zero' | 'transient' | 'retained' | 'variable';
export type ProviderTrainingPolicy = 'never' | 'opt_out' | 'allowed' | 'unknown';

export interface ProviderPrivacyConfig {
  retention: DataRetentionKind;
  training: ProviderTrainingPolicy;
  retentionDays?: number;
  policyUrl?: string;
  note?: string;
}

export interface ProviderKeyTestResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  message: string;
}

export interface ProviderStaticModelDef {
  id: string;
  name: string;
  canonicalModelId?: string;
  contextLength?: number;
  maxOutput?: number;
}

export interface ProviderManifest {
  schemaVersion?: string;
  id: string;
  name: string;
  description?: string;
  category?: ProviderCategory;
  packageType: ProviderPackageType;
  verified?: boolean;
  approved?: boolean;
  publishedAt?: string;
  baseUrl: string;
  auth: {
    type: 'bearer' | 'header' | 'none';
    header: string;
    prefix?: string;
    extraHeaders?: Record<string, string>;
  };
  modelsSource: ProviderModelsSource;
  modelsEndpoint?: string;
  freeRule?: {
    priceZeroPaths?: string[];
    requiredEndpoint?: string;
    idSuffix?: string;
  };
  staticModels?: ProviderStaticModelDef[];
  reviewedAt?: string;
  adapter?: {
    defaultPort: number;
    healthPath?: string;
    accountLabel?: string;
  };
  privacy?: ProviderPrivacyConfig | null;
  rateLimitKind?: ProviderRateLimitKind | null;
  rateLimitWindows?: ProviderRateLimitWindow[];
}

export interface MarketplaceSourceItem {
  id: string;
  name: string;
  url: string;
  isOfficial: boolean;
  enabled: boolean;
  catalogVersion: string | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  createdAt: number;
}

export interface MarketplaceProviderEntry extends ProviderManifest {
  sourceId?: string;
  sourceName?: string;
  isOfficial?: boolean;
  manifestHash?: string;
  manifestVersion?: string;
  installed?: boolean;
  installedHash?: string | null;
  updateAvailable?: boolean;
}

export interface MarketplaceCatalogState {
  manifests: MarketplaceProviderEntry[];
  offline: boolean;
  notice?: string;
  sources?: MarketplaceSourceItem[];
  catalogVersion?: string | null;
  checkedAt?: number | null;
  updatesAvailableCount?: number;
  enabledSourcesCount?: number;
}

export interface MarketplaceUpdateResult {
  ok: boolean;
  updated: string[];
  skipped: string[];
  providers: ProviderSummary[];
}

export interface ProviderKeyItem {
  id: string;
  providerId?: string;
  label: string;
  last4: string;
  nodeId: string | null;
  egressMode: ProviderKeyEgressMode;
  forcedNode?: boolean;
  dailyQuotaLimit?: number | null;
  ratelimitRemaining?: number | null;
  ratelimitResetAt?: number | null;
  status: ProviderKeyStatus;
  lastError?: string | null;
  createdAt?: number;
}

export interface ProviderModelItem {
  manual?: boolean;
  fullId: string;
  providerId: string;
  providerName?: string;
  providerPrivacy?: ProviderPrivacyConfig | null;
  logoSlug?: string;
  modelId: string;
  canonicalModelId?: string | null;
  name: string;
  family?: string | null;
  contextLength?: number | null;
  maxOutput?: number | null;
  modalities?: {
    input: string[];
    output: string[];
  };
  capabilities?: {
    tools: boolean;
    reasoning: boolean;
    structuredOutput: boolean;
  };
  pricing?: {
    prompt?: number;
    completion?: number;
    referencePromptPer1M?: number | null;
    referenceCompletionPer1M?: number | null;
  } | null;
  releaseDate?: string | null;
  upstreamCreatedAt?: number | null;
  isFree?: boolean;
  firstSeenAt?: number;
  active?: boolean;
  available?: boolean;
  disabledByAdmin?: boolean;
  hasCatalogInfo?: boolean;
  isVirtualRoute?: boolean;
  routeId?: string | null;
  routeSlug?: string | null;
  routeName?: string | null;
  routeDescription?: string | null;
  routeNodeCount?: number;
  routeModels?: string[];
}

export interface ProviderSummary {
  id: string;
  name: string;
  packageType?: ProviderPackageType;
  modelsSource?: ProviderModelsSource;
  category?: ProviderCategory;
  verified?: boolean;
  publishedAt?: string | null;
  baseUrl?: string;
  adapterUrl?: string | null;
  sourceId?: string | null;
  manifestHash?: string | null;
  enabled?: boolean;
  reviewedAt?: string | null;
  privacy?: ProviderPrivacyConfig | null;
  rateLimitKind?: ProviderRateLimitKind | null;
  rateLimitWindows?: ProviderRateLimitWindow[];
  lastModelsSyncAt?: number | null;
  createdAt?: number;
  manifest?: ProviderManifest;
  keys?: ProviderKeyItem[];
  models?: ProviderModelItem[];
  keysCount?: number;
  modelsCount?: number;
}

export interface ProvidersResponse {
  providers: ProviderSummary[];
}

export interface AddProviderKeyInput {
  label: string;
  secret: string;
  dailyQuotaLimit?: number;
  nodeId?: string | null;
  egressMode?: ProviderKeyEgressMode;
  confirmForce?: boolean;
  status?: 'active' | 'disabled' | 'no_node';
  enabled?: boolean;
}

export interface SetKeyEgressInput {
  egressMode: ProviderKeyEgressMode;
  nodeId?: string | null;
  confirmForce?: boolean;
}

export interface ModelSyncDiff {
  addedCount: number;
  retiredCount: number;
  totalModels: number;
  models?: ProviderModelItem[];
  syncedAt?: number;
}

/* Phase 1 — Internal API Keys (HU-03b) */

export interface InternalApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt?: number | null;
  usedTokens?: number;
  requestsCount?: number;
}

export interface KeysListResponse {
  keys: InternalApiKey[];
}

export interface CreateKeyResponse {
  key: InternalApiKey;
  rawKey: string;
}

export type ActiveTab =
  | 'overview'
  | 'models'
  | 'compare'
  | 'playground'
  | 'metrics'
  | 'keys'
  | 'providers'
  | 'nodes'
  | 'users'
  | 'logs'
  | 'backups';

/* System Update Status (HU-41 Capa 1) */

export type SystemUpdatePhase = 'idle' | 'pulling' | 'building' | 'restarting' | 'error';

export interface SystemUpdateStatus {
  currentVersion: string;
  currentCommit: string | null;
  latestCommit: string | null;
  latestCommitMessage: string | null;
  latestCommitUrl: string | null;
  latestPublishedAt: string | null;
  updateAvailable: boolean;
  canAutoUpdate: boolean;
  runtimeMode: 'docker' | 'native';
  checkedAt: number;
  updatePhase?: SystemUpdatePhase;
  updatePhaseMessage?: string | null;
  dockerImageReady?: boolean | null;
  dockerImageBuilding?: boolean;
  error?: string | null;
}

/* Conditional Routing Flows — Virtual `route/<slug>` Models (Issue #129) */

export type RoutingEdgeCondition =
  | 'on_rate_limit'
  | 'on_modality_unsupported'
  | 'on_other_error'
  | 'on_any_error';

export type RoutingErrorCategory =
  | 'rate_limit'
  | 'modality_not_supported'
  | 'other_error';

export type RoutingFlowSimulationOutcome = 'ok' | RoutingErrorCategory;

export interface RoutingFlowNode {
  id: string;
  modelFullId: string;
  label?: string | null;
  position: {
    x: number;
    y: number;
  };
}

export interface RoutingFlowEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  condition: RoutingEdgeCondition;
  priority: number;
}

export interface RoutingFlowGraph {
  nodes: RoutingFlowNode[];
  edges: RoutingFlowEdge[];
}

export interface RoutingFlow {
  id: string;
  slug: string;
  virtualModelId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  entryNodeId: string;
  graph: RoutingFlowGraph;
  maxHops: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateRoutingFlowInput {
  slug: string;
  name: string;
  description?: string | null;
  enabled?: boolean;
  entryNodeId: string;
  graph: RoutingFlowGraph;
  maxHops?: number;
}

export type UpdateRoutingFlowInput = Partial<CreateRoutingFlowInput>;

export interface RoutingFlowSimulationStep {
  hop: number;
  nodeId: string;
  modelFullId: string;
  result: RoutingFlowSimulationOutcome;
  matchedEdgeId: string | null;
  matchedCondition: RoutingEdgeCondition | null;
  nextNodeId: string | null;
}

export interface RoutingFlowSimulationResult {
  routeId: string;
  slug: string;
  virtualModelId: string;
  outcome: 'resolved' | 'failed';
  resolvedNodeId: string | null;
  resolvedModelFullId: string | null;
  hops: number;
  maxHops: number;
  steps: RoutingFlowSimulationStep[];
}

export type RouteStatsRange = 'today' | '24h' | '7d' | '30d';

export interface RouteUsageStats {
  totals: { totalTokens: number };
  nodes: Array<{
    nodeId: string | null;
    modelFullId: string;
    totalTokens: number;
    tokenSharePct: number | null;
    usageRecords: number;
    errorRecords: number;
    avgTtftMs: number | null;
    avgTokensPerSec: number | null;
  }>;
}

export interface RouteExecutionPage {
  summary: {
    requests: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    quotaRejected: number;
    withFallback: number;
  };
  executions: Array<{
    id: string;
    createdAt: number;
    durationMs: number;
    outcome: 'ok' | 'error' | 'cancelled' | 'quota_rejected';
    resolvedModelFullId: string | null;
    steps: Array<{
      nodeId: string;
      modelFullId: string;
      status: number;
      errorCategory: string | null;
      matchedCondition?: string;
    }>;
  }>;
  nextBefore: number | null;
}

export interface RetentionPolicy {
  usageDays: number | null;
  systemDays: number | null;
}

export interface RetentionPreview {
  policy: RetentionPolicy;
  previewedAt: number;
  usageBefore: number | null;
  systemBefore: number | null;
  usageRows: number;
  systemRows: number;
}
