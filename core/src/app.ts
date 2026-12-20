import { loadNotebook, NotebookError, saveNotebook } from './playground-notebook.js';
import { getRetentionPolicy, parseRetentionPolicy, previewRetention, setRetentionPolicy } from './retention.js';
import { getContextSummary } from './playground-context-summary.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  BackupValidationError,
  exportEncryptedBackup,
  importEncryptedBackup,
  packBifrostEnvelope,
  unpackBifrostEnvelopeRaw,
} from './backup.js';
import {
  deriveFallbackInitial,
  getProviderLogo,
  loadModelsDevSnapshot,
  normalizeLogoSlug,
  readCachedModelsDevSnapshot,
  resolveAndSyncModelBenchmarks,
} from './catalog/index.js';
import { readExternalCache } from './catalog/cache.js';
import { MIN_VALID_MODEL_TIMESTAMP_SEC } from './catalog/models-dev.js';
import {
  DUMMY_SCRYPT_HASH,
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  decryptSecret,
  encryptSecret,
  generateInternalApiKey,
  generateSessionToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from './crypto.js';
import {
  LEGACY_OFFICIAL_MARKETPLACE_SOURCE_URL,
  OFFICIAL_MARKETPLACE_SOURCE_ID,
  OFFICIAL_MARKETPLACE_SOURCE_NAME,
  OFFICIAL_MARKETPLACE_SOURCE_URL,
  redactSecretsInText,
  writeSystemLog,
} from './db.js';
import {
  type ActivityGroupBy,
  type ActivityRange,
  type MetricsRange,
  type QuotaCalibrationGranularity,
  type QuotaCalibrationRange,
  type SystemLogCategory,
  type SystemLogLevel,
  computeAdaptiveFreeQuotas,
  computePercentiles,
  getLatencyMetrics,
  getProviderErrorRates7d,
  getQuotaCalibrationReport,
  getSpeedAndCacheMetrics,
  getSummaryMetrics,
  getTokenActivity,
  getRouteUsage,
  getRouteExecutions,
  getUptime60Days,
  querySystemLogs,
  round2,
  scrubSecretsFromText,
} from './metrics/index.js';
import {
  addMarketplaceSource,
  computeManifestHash,
  deleteMarketplaceSource,
  fetchAndMergeMarketplaceCatalog,
  isKnownUnapprovedMarketplaceId,
  listMarketplaceSources,
  LOCAL_URL_PROVIDER_SOURCE_ID,
  readCachedOrBundledMarketplaceCatalog,
  stripMarketplaceWrapperFields,
  updateMarketplaceSource,
  validateMarketplaceSourceUrlSync,
  validateProviderTargetUrl,
} from './marketplace.js';
import {
  ModelSyncHttpError,
  formatModelRow,
  runModelsAutoSyncTick,
  syncProviderModels,
} from './models-sync.js';
import { handlePlaygroundChat } from './playground.js';
import {
  PlaygroundHistoryError,
  appendPlaygroundMessages,
  assertPlaygroundChatOwned,
  clearPlaygroundChats,
  createPlaygroundChat,
  deletePlaygroundChat,
  getPlaygroundChatDetail,
  listPlaygroundChats,
  updatePlaygroundChat,
} from './playground-history.js';
import {
  NodeOperationError,
  PUBLIC_IP_WARNING_MESSAGE,
  type UpstreamTlsOptions,
  buildNodeInstallCommand,
  fetchViaExitNode,
  generateNodeToken,
  normalizeHexFingerprint,
  parseNodeEndpoint,
  rotateNodeToken,
  runNodesHealthTick,
  testNodeConnectivity,
  triggerNodeUpdate,
  validateNodeEndpoint,
} from './nodes.js';
import {
  DrainingRegistry,
  checkUserDailyQuotaUtc,
  executeChatCompletions,
  executeEmbeddings,
  executeRoutedChatCompletions,
  parseRateLimitHeaders,
} from './router.js';
import {
  RoutingFlowValidationError,
  buildVirtualRouteModelCatalogEntry,
  createRoutingFlow,
  deleteRoutingFlow,
  extractVirtualRouteSlug,
  formatVirtualRouteModelId,
  getEnabledRoutingFlowBySlug,
  getRoutingFlowByIdOrSlug,
  isVirtualRouteModelId,
  listRoutingFlows,
  simulateRoutingFlow,
  updateRoutingFlow,
} from './routing-flows.js';
import {
  type ProviderManifest,
  buildProviderAuthHeaders,
  isSafeRelativeEndpointPath,
  isValidHttpUri,
  loadSeedManifests,
  validateProviderManifest,
} from './schema.js';
import {
  type DnsLookupFn,
  UpstreamSsrfError,
  assertSafeUpstreamUrlSync,
  safeFetch,
  validateSafeUpstreamUrl,
} from './ssrf.js';
import { allowLocalOfficialUpstreams } from './url-security.js';
import {
  SystemUpdateError,
  type SystemUpdateStatus,
  UPDATE_CHECK_CACHE_KEY,
  checkSystemUpdate,
  detectCurrentCommit,
  detectCurrentVersion,
  isCommitUpToDate,
  triggerSystemUpdate,
} from './update-checker.js';
import {
  UserHttpError,
  acceptInvitation,
  createInvitation,
  deleteInvitation,
  deleteManagedUser,
  listInvitations,
  listUsers,
  updateManagedUser,
} from './users-invitations.js';

export {
  runNodesHealthTick,
  runModelsAutoSyncTick,
  computePercentiles,
  exportEncryptedBackup,
  importEncryptedBackup,
  packBifrostEnvelope,
  unpackBifrostEnvelopeRaw,
};

const SESSION_COOKIE_NAME = 'bifrost_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_AUTH_RATE_LIMIT_MAX_ATTEMPTS = 10;
const DEFAULT_AUTH_RATE_LIMIT_MAX_ENTRIES = 10_000;
const DEFAULT_API_BODY_LIMIT_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_V1_BODY_LIMIT_BYTES = 16 * 1024 * 1024; // 16 MiB
const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAFE_HOST_AUTHORITY_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::[0-9]{1,5})?$/;

const DEFAULT_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

export interface AuthRateLimitOptions {
  /** Set to false to disable auth rate limiting (defaults to true). */
  enabled?: boolean;
  /** Sliding window duration in milliseconds (default: 15 minutes). */
  windowMs?: number;
  /** Max failed login attempts per IP and per username within windowMs (default: 10). */
  loginMaxAttempts?: number;
  /** Max setup attempts per IP within windowMs (default: 10). */
  setupMaxAttempts?: number;
  /** Max failed invitation-accept attempts per IP and per token within windowMs (default: 10). */
  inviteAcceptMaxAttempts?: number;
  /** Max tracked buckets before pruning oldest entries (default: 10000). */
  maxEntries?: number;
}

export interface AuthUser {
  id: string;
  username: string;
  role: 'admin' | 'guest';
  dailyTokenLimit: number | null;
  quotaResetMode: 'utc_midnight' | 'rolling_24h';
  createdAt: number;
}

type AppEnv = {
  Variables: {
    user: AuthUser;
    sessionId: string;
    apiKeyId: string;
  };
};

export interface CreateAppOptions {
  db: DatabaseSync;
  masterKey: Buffer;
  panelDistDir?: string;
  schemasDir?: string;
  marketplaceUrl?: string;
  allowLocalhostUpstreamsForTests?: boolean;
  allowLoopbackNodes?: boolean;
  dnsLookup?: DnsLookupFn;
  fetchImpl?: typeof fetch;
  upstreamTls?: UpstreamTlsOptions;
  nodeUpdateTimeoutMs?: number;
  maxBackupUncompressedBytes?: number;
  apiBodyLimitBytes?: number;
  v1BodyLimitBytes?: number;
  trustProxy?: boolean;
  cookieSecure?: boolean;
  authRateLimit?: AuthRateLimitOptions;
  now?: () => number;
}

function parseEnvBoolean(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function firstForwardedValue(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const first = headerValue.split(',')[0]?.trim() ?? '';
  return first.length > 0 ? first : null;
}

function sanitizeAuthorityHost(rawHost: string | undefined, proto: 'http' | 'https'): string | null {
  const candidate = firstForwardedValue(rawHost);
  if (!candidate || candidate.length > 255 || !SAFE_HOST_AUTHORITY_RE.test(candidate)) {
    return null;
  }
  try {
    const parsed = new URL(`${proto}://${candidate}`);
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
}

/**
 * Determines whether the incoming request arrived over HTTPS, honoring
 * `X-Forwarded-Proto` only when `trustProxy` is enabled.
 */
export function isHttpsRequest(c: Context<AppEnv>, trustProxy: boolean): boolean {
  try {
    if (new URL(c.req.url).protocol === 'https:') {
      return true;
    }
  } catch {
    // Ignore URL parse error and fall through to forwarded header check
  }

  if (trustProxy) {
    const forwardedProto = firstForwardedValue(c.req.header('x-forwarded-proto'));
    if (forwardedProto?.toLowerCase() === 'https') {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the effective public origin (`scheme://host[:port]`) for the request,
 * honoring sanitized `X-Forwarded-Proto` / `X-Forwarded-Host` when `trustProxy` is enabled.
 */
export function resolveEffectiveOrigin(c: Context<AppEnv>, trustProxy: boolean): string | null {
  const proto: 'http' | 'https' = isHttpsRequest(c, trustProxy) ? 'https' : 'http';

  let host: string | null = null;
  if (trustProxy) {
    host = sanitizeAuthorityHost(c.req.header('x-forwarded-host'), proto);
  }
  if (!host) {
    host = sanitizeAuthorityHost(c.req.header('host'), proto);
  }
  if (!host) {
    try {
      const parsed = new URL(c.req.url);
      host = sanitizeAuthorityHost(parsed.host, proto);
    } catch {
      host = null;
    }
  }

  if (!host) {
    return null;
  }

  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return null;
  }
}

function resolveEffectiveClientIp(c: Context<AppEnv>, trustProxy: boolean): string {
  if (trustProxy) {
    const forwardedFor = firstForwardedValue(c.req.header('x-forwarded-for'));
    if (forwardedFor && forwardedFor.length <= 128) {
      return forwardedFor;
    }
    const realIp = firstForwardedValue(c.req.header('x-real-ip'));
    if (realIp && realIp.length <= 128) {
      return realIp;
    }
  }

  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
    ?.incoming;
  const socketIp = incoming?.socket?.remoteAddress?.trim();
  if (socketIp) {
    return socketIp;
  }

  return 'direct';
}

class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private ops = 0;

  constructor(
    private readonly windowMs: number,
    private readonly maxEntries: number,
    private readonly getNowMs: () => number,
  ) {}

  private pruneBucket(key: string, cutoffMs: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) {
      return [];
    }
    let firstValid = 0;
    while (firstValid < existing.length && existing[firstValid]! <= cutoffMs) {
      firstValid += 1;
    }
    if (firstValid === 0) {
      return existing;
    }
    const remaining = existing.slice(firstValid);
    if (remaining.length === 0) {
      this.buckets.delete(key);
    } else {
      this.buckets.set(key, remaining);
    }
    return remaining;
  }

  private sweepIfNeeded(nowMs: number): void {
    this.ops += 1;
    if (this.ops % 256 !== 0 && this.buckets.size <= this.maxEntries) {
      return;
    }
    const cutoffMs = nowMs - this.windowMs;
    for (const [key, timestamps] of this.buckets.entries()) {
      const remaining = timestamps.filter((ts) => ts > cutoffMs);
      if (remaining.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, remaining);
      }
    }
    while (this.buckets.size > this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  check(key: string, maxAttempts: number): { allowed: boolean; retryAfterSec: number } {
    const nowMs = this.getNowMs();
    const cutoffMs = nowMs - this.windowMs;
    const recent = this.pruneBucket(key, cutoffMs);
    if (recent.length >= maxAttempts) {
      const oldestInWindow = recent[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldestInWindow + this.windowMs - nowMs);
      return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  record(key: string): void {
    const nowMs = this.getNowMs();
    const cutoffMs = nowMs - this.windowMs;
    const recent = this.pruneBucket(key, cutoffMs);
    recent.push(nowMs);
    this.buckets.delete(key);
    this.buckets.set(key, recent);
    this.sweepIfNeeded(nowMs);
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function openAiError(
  message: string,
  type: string,
  code: string,
  param: string | null = null,
  extra?: Record<string, unknown>,
) {
  return {
    error: {
      message,
      type,
      param,
      code,
      ...(extra ?? {}),
    },
    ...(extra ?? {}),
  };
}

function mapUserRow(row: Record<string, unknown>): AuthUser {
  return {
    id: String(row.id),
    username: String(row.username),
    role: row.role === 'admin' ? 'admin' : 'guest',
    dailyTokenLimit:
      row.daily_token_limit === null || row.daily_token_limit === undefined
        ? null
        : Number(row.daily_token_limit),
    quotaResetMode: row.quota_reset_mode === 'rolling_24h' ? 'rolling_24h' : 'utc_midnight',
    createdAt: Number(row.created_at),
  };
}

type ProviderKeyEgressMode = 'none' | 'direct' | 'node';

function resolveProviderKeyEgressMode(
  nodeId: string | null,
  status: string,
): ProviderKeyEgressMode {
  if (status === 'disabled') {
    return 'none';
  }
  if (nodeId === null) {
    return status === 'no_node' ? 'none' : 'direct';
  }
  return 'node';
}

function formatProviderKeyRow(row: Record<string, unknown>) {
  const nodeId =
    row.node_id === null || row.node_id === undefined || String(row.node_id).length === 0
      ? null
      : String(row.node_id);
  const status = String(row.status);
  return {
    id: String(row.id),
    providerId: String(row.provider_id),
    label: String(row.label),
    last4: String(row.last4),
    nodeId,
    egressMode: resolveProviderKeyEgressMode(nodeId, status),
    forcedNode: Number(row.forced_node ?? 0) === 1,
    dailyQuotaLimit:
      row.daily_quota_limit === null || row.daily_quota_limit === undefined
        ? null
        : Number(row.daily_quota_limit),
    ratelimitRemaining:
      row.ratelimit_remaining === null || row.ratelimit_remaining === undefined
        ? null
        : Number(row.ratelimit_remaining),
    ratelimitResetAt:
      row.ratelimit_reset_at === null || row.ratelimit_reset_at === undefined
        ? null
        : Number(row.ratelimit_reset_at),
    status,
    lastError:
      row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    createdAt: Number(row.created_at),
  };
}

function formatProviderSummaryRow(
  row: Record<string, unknown>,
  keysCount: number,
  modelsCount: number,
  isAdmin: boolean,
) {
  let manifest: ProviderManifest | undefined;
  try {
    manifest = JSON.parse(String(row.schema_json)) as ProviderManifest;
  } catch {
    manifest = undefined;
  }

  if (!isAdmin) {
    return {
      id: String(row.id),
      name: String(row.name),
      packageType: String(row.package_type),
      modelsSource: String(row.models_source),
      enabled: Number(row.enabled) === 1,
      privacy: manifest?.privacy ?? null,
      rateLimitKind: manifest?.rateLimitKind ?? null,
      rateLimitWindows: manifest?.rateLimitWindows ?? [],
      modelsCount,
    };
  }

  return {
    id: String(row.id),
    name: String(row.name),
    packageType: String(row.package_type),
    modelsSource: String(row.models_source),
    category: manifest?.category,
    verified: Boolean(manifest?.verified ?? false),
    baseUrl: manifest?.baseUrl,
    adapterUrl:
      row.adapter_url === null || row.adapter_url === undefined ? null : String(row.adapter_url),
    sourceId:
      row.source_id === null || row.source_id === undefined ? null : String(row.source_id),
    manifestHash:
      row.manifest_hash === null || row.manifest_hash === undefined
        ? null
        : String(row.manifest_hash),
    enabled: Number(row.enabled) === 1,
    reviewedAt: manifest?.reviewedAt ?? null,
    privacy: manifest?.privacy ?? null,
    rateLimitKind: manifest?.rateLimitKind ?? null,
    rateLimitWindows: manifest?.rateLimitWindows ?? [],
    lastModelsSyncAt:
      row.last_models_sync_at === null || row.last_models_sync_at === undefined
        ? null
        : Number(row.last_models_sync_at),
    createdAt: Number(row.created_at),
    manifest,
    keysCount,
    modelsCount,
  };
}

export function createApp(options: CreateAppOptions): Hono<AppEnv> {
  const { db, masterKey } = options;
  if (masterKey.length !== 32) {
    throw new Error('createApp requires a 32-byte masterKey Buffer.');
  }
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const defaultPanelDistDir = path.resolve(import.meta.dirname, '../../panel/dist');
  const resolvedPanelDistDir = path.resolve(options.panelDistDir ?? defaultPanelDistDir);
  const resolvedSchemasDir = path.resolve(
    options.schemasDir ?? path.resolve(import.meta.dirname, '../../schemas'),
  );
  const allowLocalhostUpstreamsForTests = Boolean(options.allowLocalhostUpstreamsForTests);
  const effectiveAllowLocalhostUpstreams =
    options.allowLocalhostUpstreamsForTests !== undefined
      ? Boolean(options.allowLocalhostUpstreamsForTests)
      : allowLocalOfficialUpstreams();
  const allowLoopbackNodes = options.allowLoopbackNodes;
  const dnsLookup = options.dnsLookup;
  const rawExplicitMarketplaceUrl =
    (options.marketplaceUrl ?? process.env.BIFROST_MARKETPLACE_URL)?.trim() || undefined;
  const explicitMarketplaceUrl =
    rawExplicitMarketplaceUrl === LEGACY_OFFICIAL_MARKETPLACE_SOURCE_URL
      ? OFFICIAL_MARKETPLACE_SOURCE_URL
      : rawExplicitMarketplaceUrl;

  const registry = new DrainingRegistry();
  const app = new Hono<AppEnv>();

  const nowSeconds = () => Math.floor(now() / 1000);
  const isTrustProxy = (): boolean =>
    options.trustProxy !== undefined
      ? options.trustProxy
      : parseEnvBoolean(process.env.BIFROST_TRUST_PROXY);
  const isCookieSecure = (): boolean =>
    options.cookieSecure !== undefined
      ? options.cookieSecure
      : parseEnvBoolean(process.env.BIFROST_COOKIE_SECURE);
  const shouldUseSecureCookie = (c: Context<AppEnv>): boolean =>
    isCookieSecure() || isHttpsRequest(c, isTrustProxy());

  const rateLimitEnabled = options.authRateLimit?.enabled !== false;
  const authRateLimitWindowMs = Math.max(
    1_000,
    options.authRateLimit?.windowMs ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  );
  const loginMaxAttempts = Math.max(
    1,
    options.authRateLimit?.loginMaxAttempts ?? DEFAULT_AUTH_RATE_LIMIT_MAX_ATTEMPTS,
  );
  const setupMaxAttempts = Math.max(
    1,
    options.authRateLimit?.setupMaxAttempts ?? DEFAULT_AUTH_RATE_LIMIT_MAX_ATTEMPTS,
  );
  const inviteAcceptMaxAttempts = Math.max(
    1,
    options.authRateLimit?.inviteAcceptMaxAttempts ?? DEFAULT_AUTH_RATE_LIMIT_MAX_ATTEMPTS,
  );
  const authRateLimiter = new SlidingWindowRateLimiter(
    authRateLimitWindowMs,
    Math.max(100, options.authRateLimit?.maxEntries ?? DEFAULT_AUTH_RATE_LIMIT_MAX_ENTRIES),
    now,
  );

  const applySecurityHeaders = (c: Context<AppEnv>, res: Response): Response => {
    const desiredHeaders: Array<[string, string]> = [
      ['X-Frame-Options', 'DENY'],
      ['X-Content-Type-Options', 'nosniff'],
      ['Referrer-Policy', 'strict-origin-when-cross-origin'],
      ['Permissions-Policy', 'camera=(), microphone=(), geolocation=()'],
      ['Content-Security-Policy', DEFAULT_CONTENT_SECURITY_POLICY],
    ];
    if (isHttpsRequest(c, isTrustProxy())) {
      desiredHeaders.push(['Strict-Transport-Security', 'max-age=31536000; includeSubDomains']);
    }

    try {
      for (const [name, value] of desiredHeaders) {
        if (!res.headers.has(name)) {
          res.headers.set(name, value);
        }
      }
      return res;
    } catch {
      // Fallback for Responses with immutable headers (e.g. proxied upstream Responses)
      const clonedHeaders = new Headers(res.headers);
      for (const [name, value] of desiredHeaders) {
        if (!clonedHeaders.has(name)) {
          clonedHeaders.set(name, value);
        }
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: clonedHeaders,
      });
    }
  };

  // --- Global Error Handler with Secret Redaction (SEC-16) ---

  app.onError((err, c) => {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const rawStack = err instanceof Error && err.stack ? err.stack : undefined;
    const redactedMessage = redactSecretsInText(rawMessage);
    const redactedStack = rawStack ? redactSecretsInText(rawStack) : undefined;

    try {
      writeSystemLog(
        db,
        'error',
        'system',
        `Unhandled request error on ${c.req.method} ${c.req.path}: ${redactedMessage}`,
        {
          method: c.req.method,
          path: c.req.path,
          errorName: err instanceof Error ? err.name : 'Error',
          ...(redactedStack ? { stack: redactedStack.slice(0, 2000) } : {}),
        },
        nowSeconds(),
      );
    } catch {
      // Never allow SQLite logging failure to crash or leak inside error handling
    }

    const res = c.json({ error: 'Internal server error.' }, 500);
    return applySecurityHeaders(c, res);
  });

  // --- Global HTTP Security Headers Middleware (SEC-05) ---

  app.use('*', async (c, next) => {
    await next();
    c.res = applySecurityHeaders(c, c.res);
  });

  // --- Request Body Size Limits (SEC-04 / DEEP-13) ---

  const apiBodyLimitBytes = Math.max(
    1024,
    options.apiBodyLimitBytes ?? DEFAULT_API_BODY_LIMIT_BYTES,
  );
  const backupBodyLimitBytes =
    Math.ceil((options.maxBackupUncompressedBytes ?? 50 * 1024 * 1024) * 1.4) + 256 * 1024;
  const v1BodyLimitBytes = Math.max(
    1024,
    options.v1BodyLimitBytes ?? DEFAULT_V1_BODY_LIMIT_BYTES,
  );

  const generalApiBodyLimit = bodyLimit({
    maxSize: apiBodyLimitBytes,
    onError: (c) => c.json({ error: 'Request payload too large.' }, 413),
  });
  const backupImportBodyLimit = bodyLimit({
    maxSize: backupBodyLimitBytes,
    onError: (c) => c.json({ error: 'Backup payload exceeds maximum allowed size.' }, 413),
  });
  const v1ApiBodyLimit = bodyLimit({
    maxSize: v1BodyLimitBytes,
    onError: (c) =>
      c.json(
        openAiError(
          'Request payload too large.',
          'invalid_request_error',
          'payload_too_large',
        ),
        413,
      ),
  });
  const playgroundMessagesBodyLimit = bodyLimit({
    maxSize: v1BodyLimitBytes,
    onError: (c) => c.json({ error: 'Request payload too large.' }, 413),
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/backup/import') {
      return backupImportBodyLimit(c, next);
    }
    if (c.req.method.toUpperCase() === 'POST') {
      if (c.req.path === '/api/playground/chat') {
        return v1ApiBodyLimit(c, next);
      }
      if (/^\/api\/playground\/chats\/[^/]+\/messages$/.test(c.req.path)) {
        return playgroundMessagesBodyLimit(c, next);
      }
    }
    return generalApiBodyLimit(c, next);
  });

  app.use('/v1/*', v1ApiBodyLimit);

  // --- CSRF Protection for Cookie-Authenticated Mutating /api/* Requests (SEC-05) ---

  app.use('/api/*', async (c, next) => {
    if (!MUTATING_HTTP_METHODS.has(c.req.method.toUpperCase())) {
      return next();
    }

    const hasSessionCookie = Boolean(getCookie(c, SESSION_COOKIE_NAME));
    const authHeader = (c.req.header('authorization') ?? '').trim();
    const hasBearerAuth = /^Bearer\s+\S+/i.test(authHeader);

    if (!hasSessionCookie || hasBearerAuth) {
      return next();
    }

    const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return c.json({ error: 'Cross-site request blocked by CSRF protection.' }, 403);
    }

    const originHeader = c.req.header('origin')?.trim();
    if (originHeader) {
      let parsedOrigin: URL | null = null;
      try {
        const parsed = new URL(originHeader);
        if (parsed.origin !== 'null') {
          parsedOrigin = parsed;
        }
      } catch {
        parsedOrigin = null;
      }

      const effectiveOrigin = resolveEffectiveOrigin(c, isTrustProxy());
      let parsedEffective: URL | null = null;
      if (effectiveOrigin) {
        try {
          parsedEffective = new URL(effectiveOrigin);
        } catch {
          parsedEffective = null;
        }
      }

      const exactMatch =
        parsedOrigin !== null &&
        parsedEffective !== null &&
        parsedOrigin.origin === parsedEffective.origin;

      // Behind a TLS-terminating reverse proxy when BIFROST_TRUST_PROXY is still false,
      // allow browser-verified same-origin HTTPS requests whose host matches the sanitized Host header.
      // Fetch Metadata `Sec-Fetch-Site: same-origin` is a forbidden header that requires an identical
      // (scheme, host, port) tuple and cannot be forged across origins or schemes (http -> https is `same-site`).
      const tlsTerminatedSameOriginProxyMatch =
        !isTrustProxy() &&
        secFetchSite === 'same-origin' &&
        parsedOrigin !== null &&
        parsedEffective !== null &&
        parsedOrigin.protocol === 'https:' &&
        parsedEffective.protocol === 'http:' &&
        parsedOrigin.host === parsedEffective.host;

      if (!exactMatch && !tlsTerminatedSameOriginProxyMatch) {
        return c.json({ error: 'Cross-origin request blocked by CSRF protection.' }, 403);
      }
    }

    return next();
  });

  // Backward compatibility: if marketplaceUrl is explicitly passed (e.g., tests or env override),
  // validate it against SSRF rules before configuring and enabling the official source.
  if (explicitMarketplaceUrl) {
    const mpValidation = validateMarketplaceSourceUrlSync(explicitMarketplaceUrl, {
      allowLocalhostForTests: effectiveAllowLocalhostUpstreams,
    });
    if (!mpValidation.ok) {
      throw new UpstreamSsrfError(
        `Invalid BIFROST_MARKETPLACE_URL: ${mpValidation.error}`,
      );
    }
    const validatedMarketplaceUrl = mpValidation.url;

    const conflictingSource = db
      .prepare(`SELECT id FROM marketplace_sources WHERE url = ? AND id != ?`)
      .get(validatedMarketplaceUrl, OFFICIAL_MARKETPLACE_SOURCE_ID) as
      | { id: string }
      | undefined;

    if (conflictingSource) {
      db.prepare(`UPDATE marketplace_sources SET enabled = 1 WHERE id = ?`).run(
        conflictingSource.id,
      );
    } else {
      db.prepare(
        `INSERT INTO marketplace_sources (
           id, name, url, is_official, enabled, catalog_version, last_checked_at, last_error, created_at
         ) VALUES (?, ?, ?, 1, 1, NULL, NULL, NULL, ?)
         ON CONFLICT(id) DO UPDATE SET
           url = excluded.url,
           enabled = 1`,
      ).run(
        OFFICIAL_MARKETPLACE_SOURCE_ID,
        OFFICIAL_MARKETPLACE_SOURCE_NAME,
        validatedMarketplaceUrl,
        nowSeconds(),
      );
    }
  }

  const isAdminInitialized = (): boolean => {
    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`)
      .get() as { count: number | bigint } | undefined;
    return Number(row?.count ?? 0) > 0;
  };

  // --- Public health & setup status routes ---

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      version: detectCurrentVersion(),
      buildCommit: detectCurrentCommit(),
    });
  });

  app.get('/api/status', (c) => {
    return c.json({ initialized: isAdminInitialized() });
  });

  // --- Initial Admin Setup (HU-03) ---

  app.post('/api/setup', async (c) => {
    const clientIp = resolveEffectiveClientIp(c, isTrustProxy());
    const setupIpKey = `setup:ip:${clientIp}`;
    if (rateLimitEnabled) {
      const rl = authRateLimiter.check(setupIpKey, setupMaxAttempts);
      if (!rl.allowed) {
        return c.json(
          { error: 'Too many setup attempts. Please try again later.' },
          429,
          { 'Retry-After': String(rl.retryAfterSec) },
        );
      }
      authRateLimiter.record(setupIpKey);
    }

    if (isAdminInitialized()) {
      return c.json({ error: 'Initial setup has already been completed.' }, 409);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (username.length < 3 || username.length > MAX_USERNAME_LENGTH) {
      return c.json(
        { error: `Username must be between 3 and ${MAX_USERNAME_LENGTH} characters.` },
        400,
      );
    }
    if (password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      return c.json(
        { error: `Password must be between 8 and ${MAX_PASSWORD_LENGTH} characters.` },
        400,
      );
    }

    const passwordHash = await hashPassword(password);
    const createdAt = nowSeconds();
    const userId = randomUUID();
    const sessionId = randomUUID();
    const { token, tokenHash } = generateSessionToken();
    const expiresAt = createdAt + SESSION_TTL_SECONDS;

    db.exec('BEGIN IMMEDIATE');
    try {
      if (isAdminInitialized()) {
        db.exec('ROLLBACK');
        return c.json({ error: 'Initial setup has already been completed.' }, 409);
      }

      db.prepare(
        `INSERT INTO users (id, username, password_hash, role, daily_token_limit, quota_reset_mode, created_at)
         VALUES (?, ?, ?, 'admin', NULL, 'utc_midnight', ?)`,
      ).run(userId, username, passwordHash, createdAt);

      db.prepare(
        `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(sessionId, userId, tokenHash, expiresAt, createdAt);

      writeSystemLog(
        db,
        'info',
        'auth',
        `Initial admin account "${username}" created`,
        { userId, username },
        createdAt,
      );

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    setCookie(c, SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: shouldUseSecureCookie(c),
      path: '/',
      maxAge: SESSION_TTL_SECONDS,
    });

    return c.json(
      {
        user: {
          id: userId,
          username,
          role: 'admin' as const,
        },
      },
      201,
    );
  });

  // --- Panel Session Authentication ---

  app.post('/api/auth/login', async (c) => {
    const clientIp = resolveEffectiveClientIp(c, isTrustProxy());
    const loginIpKey = `login:ip:${clientIp}`;
    if (rateLimitEnabled) {
      const ipCheck = authRateLimiter.check(loginIpKey, loginMaxAttempts);
      if (!ipCheck.allowed) {
        return c.json(
          { error: 'Too many failed login attempts. Please try again later.' },
          429,
          { 'Retry-After': String(ipCheck.retryAfterSec) },
        );
      }
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      if (rateLimitEnabled) {
        authRateLimiter.record(loginIpKey);
      }
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !password) {
      return c.json({ error: 'Username and password are required.' }, 400);
    }
    if (username.length > MAX_USERNAME_LENGTH) {
      return c.json(
        { error: `Username must be at most ${MAX_USERNAME_LENGTH} characters.` },
        400,
      );
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      return c.json(
        { error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.` },
        400,
      );
    }

    const loginUserKey = `login:user:${username.toLowerCase()}`;
    if (rateLimitEnabled) {
      const userCheck = authRateLimiter.check(loginUserKey, loginMaxAttempts);
      if (!userCheck.allowed) {
        return c.json(
          { error: 'Too many failed login attempts. Please try again later.' },
          429,
          { 'Retry-After': String(userCheck.retryAfterSec) },
        );
      }
    }

    const row = db
      .prepare(`SELECT * FROM users WHERE username = ?`)
      .get(username) as Record<string, unknown> | undefined;

    // Equalize scrypt verification timing for existing and non-existing usernames (SEC-15)
    const targetHash = row ? String(row.password_hash) : DUMMY_SCRYPT_HASH;
    const passwordMatches = await verifyPassword(password, targetHash);

    const nowSec = nowSeconds();
    if (!row || !passwordMatches) {
      if (rateLimitEnabled) {
        authRateLimiter.record(loginIpKey);
        authRateLimiter.record(loginUserKey);
      }
      writeSystemLog(
        db,
        'warn',
        'auth',
        `Failed login attempt for username "${username}"`,
        { username },
        nowSec,
      );
      return c.json({ error: 'Invalid username or password.' }, 401);
    }

    if (rateLimitEnabled) {
      authRateLimiter.clear(loginUserKey);
    }

    const user = mapUserRow(row);
    const sessionId = randomUUID();
    const { token, tokenHash } = generateSessionToken();
    const expiresAt = nowSec + SESSION_TTL_SECONDS;

    db.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(sessionId, user.id, tokenHash, expiresAt, nowSec);

    writeSystemLog(
      db,
      'info',
      'auth',
      `User "${user.username}" logged in`,
      { userId: user.id, username: user.username },
      nowSec,
    );

    setCookie(c, SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: shouldUseSecureCookie(c),
      path: '/',
      maxAge: SESSION_TTL_SECONDS,
    });

    return c.json({
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        dailyTokenLimit: user.dailyTokenLimit,
        quotaResetMode: user.quotaResetMode,
      },
    });
  });

  app.post('/api/auth/logout', (c) => {
    const rawToken = getCookie(c, SESSION_COOKIE_NAME);
    const nowSec = nowSeconds();

    if (rawToken) {
      const tokenHash = sha256Hex(rawToken);
      const sessionRow = db
        .prepare(`SELECT id, user_id FROM sessions WHERE token_hash = ?`)
        .get(tokenHash) as { id: string; user_id: string } | undefined;

      if (sessionRow) {
        db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionRow.id);
        writeSystemLog(
          db,
          'info',
          'auth',
          'User logged out',
          { userId: sessionRow.user_id },
          nowSec,
        );
      }
    }

    deleteCookie(c, SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: shouldUseSecureCookie(c),
    });

    return c.json({ ok: true });
  });

  // --- Session Middleware for protected /api/* routes ---

  app.use('/api/*', async (c, next) => {
    const pathname = c.req.path;
    if (
      pathname === '/api/health' ||
      pathname === '/api/status' ||
      pathname === '/api/setup' ||
      pathname === '/api/auth/login' ||
      pathname === '/api/auth/logout' ||
      (c.req.method === 'POST' && /^\/api\/invitations\/[^/]+\/accept$/.test(pathname))
    ) {
      return next();
    }

    const rawToken = getCookie(c, SESSION_COOKIE_NAME);
    if (!rawToken) {
      return c.json({ error: 'Authentication required.' }, 401);
    }

    const tokenHash = sha256Hex(rawToken);
    const nowSec = nowSeconds();

    const row = db
      .prepare(
        `SELECT s.id AS session_id, s.expires_at,
                u.id, u.username, u.role, u.daily_token_limit, u.quota_reset_mode, u.created_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as Record<string, unknown> | undefined;

    if (!row) {
      return c.json({ error: 'Authentication required.' }, 401);
    }

    if (Number(row.expires_at) <= nowSec) {
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(String(row.session_id));
      return c.json({ error: 'Session expired.' }, 401);
    }

    c.set('user', mapUserRow(row));
    c.set('sessionId', String(row.session_id));
    return next();
  });

  const isProviderOrAllKeysDraining = (providerId: string): boolean => {
    if (registry.isProviderDraining(providerId)) {
      return true;
    }
    const keyRows = db
      .prepare(`SELECT id FROM provider_keys WHERE provider_id = ?`)
      .all(providerId) as Array<{ id: string }>;
    if (keyRows.length > 0 && keyRows.every((k) => registry.isKeyDraining(k.id))) {
      return true;
    }
    return false;
  };

  const isGuestModelAllowed = (
    userId: string,
    modelFullId: string,
    providerId?: string,
  ): boolean => {
    const inferredProv =
      providerId ??
      (modelFullId.includes('/') ? modelFullId.slice(0, modelFullId.indexOf('/')) : '');
    const providerWildcard = inferredProv ? `${inferredProv}/*` : '';
    const accessRow = db
      .prepare(
        `SELECT 1 AS allowed
         FROM user_model_access
         WHERE user_id = ?
           AND (model_full_id = ? OR model_full_id = '*' OR (? != '' AND model_full_id = ?))
         LIMIT 1`,
      )
      .get(userId, modelFullId, providerWildcard, providerWildcard) as
      | { allowed: number }
      | undefined;
    return Boolean(accessRow);
  };

  app.get('/api/auth/me', (c) => {
    const user = c.get('user');

    const allProviderRows = db
      .prepare(`SELECT id FROM providers`)
      .all() as Array<{ id: string }>;
    const providersCount = allProviderRows.filter(
      (p) => !registry.isProviderDraining(p.id),
    ).length;

    const modelRows =
      user.role === 'admin'
        ? (db
            .prepare(
              `SELECT m.full_id, m.provider_id
               FROM models m
               JOIN providers p ON p.id = m.provider_id
               WHERE m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1`,
            )
            .all() as Array<{ full_id: string; provider_id: string }>)
        : (db
            .prepare(
              `SELECT DISTINCT m.full_id, m.provider_id
               FROM models m
               JOIN providers p ON p.id = m.provider_id
               JOIN user_model_access uma
                 ON uma.user_id = ?
                AND (uma.model_full_id = m.full_id OR uma.model_full_id = '*' OR uma.model_full_id = m.provider_id || '/*')
               WHERE m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1`,
            )
            .all(user.id) as Array<{ full_id: string; provider_id: string }>);

    const modelsCount = modelRows.filter(
      (m) => !isProviderOrAllKeysDraining(m.provider_id),
    ).length;

    const nowSec = nowSeconds();
    const keysRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM internal_api_keys
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(user.id, nowSec) as { count: number | bigint } | undefined;

    return c.json({
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        dailyTokenLimit: user.dailyTokenLimit,
        quotaResetMode: user.quotaResetMode,
      },
      stats: {
        providersCount,
        modelsCount,
        keysCount: Number(keysRow?.count ?? 0),
      },
    });
  });

  // --- System Update Status (HU-41 Capa 1) ---

  app.get('/api/system/update-status', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const forceRefresh = c.req.query('refresh') === '1';
    const status = await checkSystemUpdate({
      db,
      fetchImpl,
      forceRefresh,
      nowMs: now(),
    });
    return c.json(status);
  });

  app.post('/api/system/update', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    try {
      const result = await triggerSystemUpdate({ db, fetchImpl });
      writeSystemLog(
        db,
        'info',
        'system',
        result.upToDate
          ? `Core auto-update skipped: already on latest version (${result.mode})`
          : `Triggered Core auto-update (${result.mode})`,
        { mode: result.mode, upToDate: Boolean(result.upToDate), triggeredBy: user.username },
        nowSeconds(),
      );
      return c.json(result, result.upToDate ? 200 : 202);
    } catch (err) {
      if (err instanceof SystemUpdateError) {
        writeSystemLog(
          db,
          'warn',
          'system',
          `Core auto-update rejected/failed: ${err.message}`,
          { status: err.status, triggeredBy: user.username },
          nowSeconds(),
        );
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  // --- Marketplace & Provider Installation (HU-06, HU-23, HU-24, HU-42) ---

  const loadCachedOrSeedCatalog = () =>
    readCachedOrBundledMarketplaceCatalog(db, resolvedSchemasDir);

  app.get('/api/marketplace', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const nowSec = nowSeconds();
    const refreshParam = c.req.query('refresh');
    const forceRefresh = refreshParam === '1' || refreshParam === 'true';

    const catalog = await fetchAndMergeMarketplaceCatalog(db, {
      fetchImpl,
      allowLocalhost: effectiveAllowLocalhostUpstreams,
      dnsLookup,
      forceRefresh,
      nowSec,
      bundledDir: resolvedSchemasDir,
    });

    return c.json(catalog);
  });

  app.get('/api/marketplace/sources', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }
    return c.json({ sources: listMarketplaceSources(db) });
  });

  app.post('/api/marketplace/sources', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const nowSec = nowSeconds();
    const result = await addMarketplaceSource(
      db,
      {
        name: typeof body.name === 'string' ? body.name : '',
        url: typeof body.url === 'string' ? body.url : '',
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      },
      nowSec,
      { allowLocalhostForTests: allowLocalhostUpstreamsForTests, dnsLookup },
    );

    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }

    writeSystemLog(
      db,
      'info',
      'system',
      `Marketplace source "${result.source.name}" added (${result.source.url})`,
      {
        sourceId: result.source.id,
        url: result.source.url,
        enabled: result.source.enabled,
        actor: user.username,
      },
      nowSec,
    );

    return c.json({ source: result.source }, 201);
  });

  app.patch('/api/marketplace/sources/:id', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const id = c.req.param('id');
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const result = updateMarketplaceSource(db, id, {
      ...(body.name !== undefined ? { name: body.name as string } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
    });

    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }

    writeSystemLog(
      db,
      'info',
      'system',
      `Marketplace source "${result.source.name}" (${result.source.id}) updated (enabled=${result.source.enabled})`,
      {
        sourceId: result.source.id,
        enabled: result.source.enabled,
        actor: user.username,
      },
      nowSeconds(),
    );

    return c.json({ source: result.source }, 200);
  });

  app.delete('/api/marketplace/sources/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const id = c.req.param('id');
    const result = deleteMarketplaceSource(db, id);
    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }

    writeSystemLog(
      db,
      'info',
      'system',
      `Marketplace source "${id}" deleted`,
      { sourceId: id, actor: user.username },
      nowSeconds(),
    );

    return c.json({ ok: true, id: result.id }, 200);
  });

  const handleInstallProvider = async (
    body: Record<string, unknown>,
    allowCatalogIdLookup: boolean,
  ) => {
    let candidateManifest: unknown;
    let resolvedSourceId: string | null =
      typeof body.sourceId === 'string' && body.sourceId.trim().length > 0
        ? body.sourceId.trim()
        : null;
    const rawAdapterUrl =
      typeof body.adapterUrl === 'string' && body.adapterUrl.trim().length > 0
        ? body.adapterUrl.trim()
        : undefined;

    if (body.approved === false) {
      return {
        status: 403 as const,
        payload: { error: 'Unapproved marketplace packages cannot be installed.' },
      };
    }

    if (body.manifest && typeof body.manifest === 'object' && !Array.isArray(body.manifest)) {
      const rawM = body.manifest as Record<string, unknown>;
      if (rawM.approved === false) {
        return {
          status: 403 as const,
          payload: { error: 'Unapproved marketplace packages cannot be installed.' },
        };
      }
      if (allowCatalogIdLookup && typeof rawM.id === 'string' && isKnownUnapprovedMarketplaceId(db, rawM.id)) {
        return {
          status: 403 as const,
          payload: { error: `Provider "${rawM.id}" is not approved in the marketplace catalog.` },
        };
      }
      if (!resolvedSourceId && typeof rawM.sourceId === 'string' && rawM.sourceId.trim().length > 0) {
        resolvedSourceId = rawM.sourceId.trim();
      }
      candidateManifest = allowCatalogIdLookup ? stripMarketplaceWrapperFields(rawM) : rawM;
    } else if (
      allowCatalogIdLookup &&
      typeof (body.id ?? body.providerId) === 'string' &&
      !('schemaVersion' in body) &&
      !('baseUrl' in body)
    ) {
      const targetId = String(body.id ?? body.providerId).trim();
      if (isKnownUnapprovedMarketplaceId(db, targetId)) {
        return {
          status: 403 as const,
          payload: { error: `Provider "${targetId}" is not approved in the marketplace catalog.` },
        };
      }
      const catalog = loadCachedOrSeedCatalog();
      const found = catalog.find((m) => m.id === targetId);
      if (!found) {
        return {
          status: 404 as const,
          payload: { error: `Provider "${targetId}" was not found in the approved marketplace catalog.` },
        };
      }
      if (!resolvedSourceId && typeof found.sourceId === 'string' && found.sourceId.trim().length > 0) {
        resolvedSourceId = found.sourceId.trim();
      }
      candidateManifest = stripMarketplaceWrapperFields(found as unknown as Record<string, unknown>);
    } else {
      candidateManifest = allowCatalogIdLookup ? stripMarketplaceWrapperFields(body) : body;
    }

    const validation = validateProviderManifest(candidateManifest, resolvedSchemasDir);
    if (!validation.valid || !validation.manifest) {
      return {
        status: 400 as const,
        payload: {
          error: `Invalid provider manifest: ${validation.errors.join('; ')}`,
          details: validation.errors,
        },
      };
    }

    const manifest = validation.manifest;
    const manifestHash = computeManifestHash(manifest);
    let adapterUrl: string | null = null;
    if (manifest.packageType === 'experimental-adapter') {
      const targetAdapterUrl = rawAdapterUrl ?? manifest.baseUrl;
      const adapterCheck = validateProviderTargetUrl(
        targetAdapterUrl,
        'experimental-adapter',
        'adapterUrl',
      );
      if (!adapterCheck.valid || !adapterCheck.normalizedUrl) {
        return {
          status: 400 as const,
          payload: { error: adapterCheck.error ?? 'Invalid adapterUrl.' },
        };
      }
      adapterUrl = adapterCheck.normalizedUrl;
    } else if (rawAdapterUrl !== undefined) {
      return {
        status: 400 as const,
        payload: { error: 'adapterUrl is only allowed for experimental-adapter packages.' },
      };
    }

    const existing = db
      .prepare(`SELECT id FROM providers WHERE id = ?`)
      .get(manifest.id) as { id: string } | undefined;

    if (existing) {
      if (registry.isProviderDraining(manifest.id)) {
        return {
          status: 409 as const,
          payload: { error: 'Provider is currently being removed; retry shortly.' },
        };
      }
      return {
        status: 409 as const,
        payload: { error: `Provider "${manifest.id}" is already installed.` },
      };
    }

    let adapterHealth: { reachable: boolean; status: number | null } | undefined;
    if (
      manifest.packageType === 'experimental-adapter' &&
      adapterUrl &&
      body.checkAdapterHealth === true &&
      manifest.adapter?.healthPath
    ) {
      try {
        if (!isSafeRelativeEndpointPath(manifest.adapter.healthPath)) {
          throw new UpstreamSsrfError('Invalid adapter healthPath: expected a strict relative path.');
        }
        const parsedAdapter = new URL(adapterUrl);
        const healthUrlObj = new URL(manifest.adapter.healthPath, parsedAdapter.origin);
        if (healthUrlObj.origin !== parsedAdapter.origin) {
          throw new UpstreamSsrfError('Adapter healthPath cannot change origin from adapterUrl.');
        }
        const hRes = await safeFetch(
          healthUrlObj.href,
          { method: 'GET', redirect: 'error' },
          {
            mode: 'experimental-adapter',
            allowLocalhost: effectiveAllowLocalhostUpstreams,
            fetchImpl,
            dnsLookup,
            upstreamTls: options.upstreamTls,
          },
        );
        adapterHealth = { reachable: hRes.ok, status: hRes.status };
      } catch {
        adapterHealth = { reachable: false, status: null };
      }
    }

    const createdAt = nowSeconds();
    db.prepare(
      `INSERT INTO providers (
         id, name, package_type, models_source, schema_json,
         adapter_url, source_id, manifest_hash, enabled, last_models_sync_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
    ).run(
      manifest.id,
      manifest.name,
      manifest.packageType,
      manifest.modelsSource,
      JSON.stringify(manifest),
      adapterUrl,
      resolvedSourceId,
      manifestHash,
      createdAt,
    );

    writeSystemLog(
      db,
      'info',
      'system',
      `Provider "${manifest.name}" (${manifest.id}) installed (${manifest.packageType})`,
      {
        providerId: manifest.id,
        packageType: manifest.packageType,
        modelsSource: manifest.modelsSource,
        sourceId: resolvedSourceId,
        manifestHash,
        ...(adapterUrl ? { adapterUrl } : {}),
      },
      createdAt,
    );

    const insertedRow = db
      .prepare(`SELECT * FROM providers WHERE id = ?`)
      .get(manifest.id) as Record<string, unknown>;

    return {
      status: 201 as const,
      payload: {
        provider: formatProviderSummaryRow(insertedRow, 0, 0, true),
        ...(adapterHealth ? { adapterHealth } : {}),
      },
    };
  };

  app.post('/api/marketplace/install', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const result = await handleInstallProvider(body, true);
    return c.json(result.payload, result.status);
  });

  app.post('/api/marketplace/update-installed', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let body: Record<string, unknown> = {};
    const rawBody = await c.req.text();
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        } else {
          return c.json({ error: 'Invalid JSON request body.' }, 400);
        }
      } catch {
        return c.json({ error: 'Invalid JSON request body.' }, 400);
      }
    }

    const requestedProviderId =
      typeof body.providerId === 'string' && body.providerId.trim().length > 0
        ? body.providerId.trim()
        : undefined;
    const confirmSensitiveChange = body.confirmSensitiveChange === true;

    const nowSec = nowSeconds();
    const catalog = await fetchAndMergeMarketplaceCatalog(db, {
      fetchImpl,
      allowLocalhost: effectiveAllowLocalhostUpstreams,
      dnsLookup,
      forceRefresh: true,
      nowSec,
      bundledDir: resolvedSchemasDir,
    });

    const catalogById = new Map(catalog.manifests.map((m) => [m.id, m]));
    const updated: string[] = [];
    const skipped: string[] = [];

    let targetRows: Array<{ id: string; schema_json: string; source_id: string | null }>;
    if (requestedProviderId) {
      const row = db
        .prepare(`SELECT id, schema_json, source_id FROM providers WHERE id = ?`)
        .get(requestedProviderId) as
        | { id: string; schema_json: string; source_id: string | null }
        | undefined;
      if (!row) {
        return c.json({ error: `Installed provider "${requestedProviderId}" not found.` }, 404);
      }
      targetRows = [row];
    } else {
      targetRows = db
        .prepare(`SELECT id, schema_json, source_id FROM providers ORDER BY created_at ASC`)
        .all() as Array<{ id: string; schema_json: string; source_id: string | null }>;
    }

    const extractOrigin = (rawUrl: string | undefined): string => {
      if (typeof rawUrl !== 'string') return '';
      try {
        return new URL(rawUrl).origin;
      } catch {
        return rawUrl.trim();
      }
    };

    const normalizeAuthPrefix = (auth: ProviderManifest['auth'] | undefined): string => {
      if (!auth) return '';
      if (auth.prefix !== undefined) return auth.prefix;
      return auth.type === 'bearer' ? 'Bearer ' : '';
    };

    const normalizeExtraHeaders = (
      extra: Record<string, string> | undefined,
    ): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!extra || typeof extra !== 'object') return out;
      const entries = Object.entries(extra)
        .map(([k, v]) => [k.trim().toLowerCase(), String(v)] as const)
        .sort(([a], [b]) => a.localeCompare(b));
      for (const [k, v] of entries) {
        out[k] = v;
      }
      return out;
    };

    const pendingUpdates: Array<{
      id: string;
      nextManifest: ProviderManifest;
      nextSourceId: string;
      nextHash: string;
    }> = [];
    const sensitiveChanges: Array<{
      providerId: string;
      field: string;
      previous: unknown;
      next: unknown;
    }> = [];

    for (const row of targetRows) {
      const entry = catalogById.get(row.id);
      if (row.source_id === LOCAL_URL_PROVIDER_SOURCE_ID || !entry || !entry.updateAvailable) {
        skipped.push(row.id);
        continue;
      }

      const cleanCandidate = stripMarketplaceWrapperFields(
        entry as unknown as Record<string, unknown>,
      );
      const validation = validateProviderManifest(cleanCandidate, resolvedSchemasDir);
      if (!validation.valid || !validation.manifest) {
        skipped.push(row.id);
        continue;
      }

      const nextManifest = validation.manifest;
      const nextHash = computeManifestHash(nextManifest);

      const keysCount = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS count FROM provider_keys WHERE provider_id = ?`)
            .get(row.id) as { count: number | bigint }
        ).count,
      );

      if (keysCount >= 1 && !confirmSensitiveChange) {
        let prevManifest: ProviderManifest | null = null;
        try {
          prevManifest = JSON.parse(row.schema_json) as ProviderManifest;
        } catch {
          prevManifest = null;
        }

        if (prevManifest) {
          const prevOrigin = extractOrigin(prevManifest.baseUrl);
          const nextOrigin = extractOrigin(nextManifest.baseUrl);
          if (prevOrigin !== nextOrigin) {
            sensitiveChanges.push({
              providerId: row.id,
              field: 'baseUrl',
              previous: prevOrigin,
              next: nextOrigin,
            });
          }

          const prevHeader = (prevManifest.auth?.header ?? '').trim().toLowerCase();
          const nextHeader = (nextManifest.auth?.header ?? '').trim().toLowerCase();
          if (prevHeader !== nextHeader) {
            sensitiveChanges.push({
              providerId: row.id,
              field: 'auth.header',
              previous: prevManifest.auth?.header ?? '',
              next: nextManifest.auth?.header ?? '',
            });
          }

          const prevPrefix = normalizeAuthPrefix(prevManifest.auth);
          const nextPrefix = normalizeAuthPrefix(nextManifest.auth);
          if (prevPrefix !== nextPrefix || prevManifest.auth?.type !== nextManifest.auth?.type) {
            sensitiveChanges.push({
              providerId: row.id,
              field: 'auth.prefix',
              previous: prevPrefix,
              next: nextPrefix,
            });
          }

          const prevExtra = normalizeExtraHeaders(prevManifest.auth?.extraHeaders);
          const nextExtra = normalizeExtraHeaders(nextManifest.auth?.extraHeaders);
          if (JSON.stringify(prevExtra) !== JSON.stringify(nextExtra)) {
            sensitiveChanges.push({
              providerId: row.id,
              field: 'auth.extraHeaders',
              previous: prevExtra,
              next: nextExtra,
            });
          }
        }

        const prevSourceId = row.source_id ?? null;
        const nextSourceId = entry.sourceId ?? null;
        if (prevSourceId !== nextSourceId) {
          sensitiveChanges.push({
            providerId: row.id,
            field: 'sourceId',
            previous: prevSourceId,
            next: nextSourceId,
          });
        }
      }

      pendingUpdates.push({
        id: row.id,
        nextManifest,
        nextSourceId: entry.sourceId,
        nextHash,
      });
    }

    if (sensitiveChanges.length > 0 && !confirmSensitiveChange) {
      return c.json(
        {
          code: 'MANIFEST_SENSITIVE_CHANGE',
          requiresConfirmation: true,
          changes: sensitiveChanges,
          message:
            'Manifest update modifies sensitive destination, authentication, or source fields for a provider with registered API keys. Re-submit with confirmSensitiveChange: true to apply.',
        },
        409,
      );
    }

    const updateStmt = db.prepare(
      `UPDATE providers
       SET name = ?, package_type = ?, models_source = ?, schema_json = ?, source_id = ?, manifest_hash = ?
       WHERE id = ?`,
    );

    for (const item of pendingUpdates) {
      // In-place update ONLY on `providers` — NEVER touches `provider_keys`, `models`, or `usage_logs`.
      updateStmt.run(
        item.nextManifest.name,
        item.nextManifest.packageType,
        item.nextManifest.modelsSource,
        JSON.stringify(item.nextManifest),
        item.nextSourceId,
        item.nextHash,
        item.id,
      );
      updated.push(item.id);
    }

    writeSystemLog(
      db,
      'info',
      'system',
      `Marketplace in-place update completed (updated=${updated.length}, skipped=${skipped.length})`,
      {
        requestedProviderId: requestedProviderId ?? null,
        updated,
        skipped,
        actor: user.username,
      },
      nowSec,
    );

    const providerRows = db
      .prepare(`SELECT * FROM providers ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;

    const providers = providerRows.map((r) => {
      const pid = String(r.id);
      const keysCount = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS count FROM provider_keys WHERE provider_id = ?`)
            .get(pid) as { count: number | bigint }
        ).count,
      );
      const modelsCount = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS count FROM models WHERE provider_id = ? AND active = 1`)
            .get(pid) as { count: number | bigint }
        ).count,
      );
      return formatProviderSummaryRow(r, keysCount, modelsCount, true);
    });

    return c.json({
      ok: true,
      updated,
      skipped,
      providers,
    });
  });

  app.post('/api/providers/local-url', async (c) => {
    if (c.get('user').role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: 'Invalid provider details.' }, 400);
    }
    const { id, name, baseUrl } = raw as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || id === 'route' ||
        typeof name !== 'string' || !name.trim() || name.trim().length > 100 ||
        typeof baseUrl !== 'string' || baseUrl.length > 2048) {
      return c.json({ error: 'Expected a valid provider ID, name and base URL.' }, 400);
    }
    const destination = await validateSafeUpstreamUrl(baseUrl.trim(), {
      mode: 'official-json',
      allowLocalhost: allowLocalhostUpstreamsForTests,
      dnsLookup,
    });
    if (!destination.allowed || !destination.normalizedUrl) {
      return c.json({ error: 'Provider base URL rejected by upstream safety checks.' }, 400);
    }
    const parsed = new URL(destination.normalizedUrl);
    if (parsed.search || parsed.hash) {
      return c.json({ error: 'Provider base URL cannot include a query string or fragment.' }, 400);
    }
    const result = await handleInstallProvider({
      sourceId: LOCAL_URL_PROVIDER_SOURCE_ID,
      manifest: {
        schemaVersion: '1.0',
        id,
        name: name.trim(),
        baseUrl: parsed.href.replace(/\/+$/, ''),
        packageType: 'official-json',
        category: 'official-api',
        auth: { type: 'bearer', header: 'Authorization' },
        modelsSource: 'api',
        modelsEndpoint: '/models',
        freeRule: { priceZeroPaths: ['pricing.prompt', 'pricing.completion'] },
      },
    }, false);
    return c.json(result.payload, result.status);
  });

  app.post('/api/providers', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const result = await handleInstallProvider(body, false);
    return c.json(result.payload, result.status);
  });

  // --- Installed Providers List & Graceful Deletion (HU-02, HU-06, HU-10) ---

  app.get('/api/providers', (c) => {
    const user = c.get('user');
    const isAdmin = user.role === 'admin';

    const rows = db
      .prepare(`SELECT * FROM providers ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;

    const visibleProviders = rows.filter((r) => !registry.isProviderDraining(String(r.id)));

    const providers = visibleProviders.map((r) => {
      const providerId = String(r.id);
      const keyIdRows = db
        .prepare(`SELECT id FROM provider_keys WHERE provider_id = ?`)
        .all(providerId) as Array<{ id: string }>;
      const keysCount = keyIdRows.filter((k) => !registry.isKeyDraining(k.id)).length;

      const modelsRow = db
        .prepare(`SELECT COUNT(*) AS count FROM models WHERE provider_id = ? AND active = 1`)
        .get(providerId) as { count: number | bigint } | undefined;
      const modelsCount = Number(modelsRow?.count ?? 0);

      return formatProviderSummaryRow(r, keysCount, modelsCount, isAdmin);
    });

    return c.json({ providers });
  });

  app.delete('/api/providers/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    if (registry.isProviderDraining(providerId)) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const existing = db
      .prepare(`SELECT id, name FROM providers WHERE id = ?`)
      .get(providerId) as { id: string; name: string } | undefined;

    if (!existing) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const keyRows = db
      .prepare(`SELECT id FROM provider_keys WHERE provider_id = ?`)
      .all(providerId) as Array<{ id: string }>;
    const keyIds = keyRows.map((k) => k.id);

    // Prevent any new request from matching this provider immediately
    db.prepare(`UPDATE providers SET enabled = 0 WHERE id = ?`).run(providerId);

    const { draining } = registry.drainAndRemoveProvider(providerId, keyIds, () => {
      db.prepare(`DELETE FROM providers WHERE id = ?`).run(providerId);
    });

    writeSystemLog(
      db,
      'info',
      'system',
      `Provider "${existing.name}" (${providerId}) removed${draining ? ' (draining in-flight requests)' : ''}`,
      { providerId, draining },
      nowSeconds(),
    );

    return c.json({ ok: true, draining });
  });

  // --- Encrypted Provider Keys Vault & Graceful Key Removal (HU-07, HU-10) ---

  app.get('/api/providers/:id/keys', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    if (registry.isProviderDraining(providerId)) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const prov = db
      .prepare(`SELECT id FROM providers WHERE id = ?`)
      .get(providerId) as { id: string } | undefined;
    if (!prov) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const rows = db
      .prepare(
        `SELECT id, provider_id, label, last4, node_id, forced_node,
                daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                status, last_error, created_at
         FROM provider_keys
         WHERE provider_id = ?
         ORDER BY created_at ASC`,
      )
      .all(providerId) as Array<Record<string, unknown>>;

    const keys = rows
      .filter((r) => !registry.isKeyDraining(String(r.id)))
      .map(formatProviderKeyRow);

    return c.json({ keys });
  });

  app.post('/api/providers/:id/keys', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    if (registry.isProviderDraining(providerId)) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const prov = db
      .prepare(`SELECT id, name FROM providers WHERE id = ?`)
      .get(providerId) as { id: string; name: string } | undefined;
    if (!prov) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const label = typeof body.label === 'string' ? body.label.trim() : '';
    const rawSecret = typeof body.secret === 'string' ? body.secret.trim() : '';

    if (!label || label.length > 100) {
      return c.json({ error: 'Key label must be between 1 and 100 characters.' }, 400);
    }
    if (rawSecret.length < 4) {
      return c.json({ error: 'API key secret must be at least 4 characters.' }, 400);
    }

    let dailyQuotaLimit: number | null = null;
    if (body.dailyQuotaLimit !== undefined && body.dailyQuotaLimit !== null) {
      const parsedLimit = Number(body.dailyQuotaLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        return c.json({ error: 'dailyQuotaLimit must be a positive integer.' }, 400);
      }
      dailyQuotaLimit = parsedLimit;
    }

    const getNodeAssignedKeys = (targetNodeId: string, excludeKeyId?: string) => {
      const rows = db
        .prepare(
          `SELECT pk.id, pk.provider_id, p.name AS provider_name, pk.label, pk.last4
           FROM provider_keys pk
           JOIN providers p ON p.id = pk.provider_id
           WHERE pk.node_id = ?
           ORDER BY pk.created_at ASC`,
        )
        .all(targetNodeId) as Array<Record<string, unknown>>;

      return rows
        .filter((r) => {
          const id = String(r.id);
          if (excludeKeyId && id === excludeKeyId) return false;
          return !registry.isKeyDraining(id) && !registry.isProviderDraining(String(r.provider_id));
        })
        .map((r) => ({
          id: String(r.id),
          providerId: String(r.provider_id),
          providerName: String(r.provider_name),
          label: String(r.label),
          last4: String(r.last4),
        }));
    };

    if (
      body.status !== undefined &&
      body.status !== 'active' &&
      body.status !== 'disabled' &&
      body.status !== 'no_node'
    ) {
      return c.json({ error: 'status must be "active", "disabled", or "no_node".' }, 400);
    }
    if (
      body.egressMode !== undefined &&
      body.egressMode !== 'none' &&
      body.egressMode !== 'direct' &&
      body.egressMode !== 'node'
    ) {
      return c.json({ error: 'egressMode must be "none", "direct", or "node".' }, 400);
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ error: 'enabled must be a boolean.' }, 400);
    }

    const requestedEgressMode = body.egressMode as ProviderKeyEgressMode | undefined;
    const requestedDisabled =
      body.status === 'disabled' ||
      (body.status !== 'active' && body.status !== 'no_node' && body.enabled === false);

    let assignedNodeId: string | null = null;
    let forcedNode = 0;
    let initialKeyStatus: 'active' | 'disabled' | 'no_node' = requestedDisabled
      ? 'disabled'
      : 'active';
    let initialLastError: string | null = null;

    if (
      requestedEgressMode === 'none' ||
      (requestedEgressMode === undefined && body.status === 'no_node')
    ) {
      // Explicit "Sin nodo": never auto-assign an online node; persist blocked no_node state
      assignedNodeId = null;
      forcedNode = 0;
      initialKeyStatus = 'no_node';
      initialLastError = null;
    } else if (requestedEgressMode === 'direct') {
      // Explicit "Máquina principal": never auto-assign an external node
      assignedNodeId = null;
      forcedNode = 0;
      initialKeyStatus = requestedDisabled ? 'disabled' : 'active';
      initialLastError = null;
    } else if (requestedEgressMode === 'node') {
      if (typeof body.nodeId !== 'string' || !body.nodeId.trim()) {
        return c.json({ error: 'nodeId is required when egressMode is "node".' }, 400);
      }
      const targetNodeId = body.nodeId.trim();
      const nodeRow = db
        .prepare(`SELECT id, name, status FROM nodes WHERE id = ?`)
        .get(targetNodeId) as { id: string; name: string; status: string } | undefined;
      if (!nodeRow) {
        return c.json({ error: `Node "${targetNodeId}" not found.` }, 400);
      }

      const sameProviderKeys = getNodeAssignedKeys(targetNodeId).filter(
        (k) => k.providerId === providerId,
      );
      const confirmForce = body.confirmForce === true || body.forcedNode === true;
      if (sameProviderKeys.length > 0 && !confirmForce) {
        const collisionMsg = `Node "${nodeRow.name}" already holds ${sameProviderKeys.length} key(s) for provider "${prov.name}". Sharing the same exit IP increases ban risk.`;
        return c.json(
          {
            message: collisionMsg,
            code: 'NODE_PROVIDER_COLLISION',
            requiresConfirmation: true,
            existingKeys: sameProviderKeys,
            error: {
              message: collisionMsg,
              code: 'NODE_PROVIDER_COLLISION',
              requiresConfirmation: true,
              existingKeys: sameProviderKeys,
            },
          },
          409,
        );
      }

      assignedNodeId = targetNodeId;
      forcedNode = sameProviderKeys.length > 0 ? 1 : 0;
      if (requestedDisabled) {
        initialKeyStatus = 'disabled';
        initialLastError = null;
      } else if (nodeRow.status === 'online') {
        initialKeyStatus = 'active';
        initialLastError = null;
      } else {
        initialKeyStatus = 'no_node';
        initialLastError = `Assigned exit node "${nodeRow.name}" is ${nodeRow.status}`;
      }
    } else if (typeof body.nodeId === 'string' && body.nodeId.trim().length > 0) {
      const targetNodeId = body.nodeId.trim();
      const nodeRow = db
        .prepare(`SELECT id, name, status FROM nodes WHERE id = ?`)
        .get(targetNodeId) as { id: string; name: string; status: string } | undefined;
      if (!nodeRow) {
        return c.json({ error: `Node "${targetNodeId}" not found.` }, 400);
      }

      const sameProviderKeys = getNodeAssignedKeys(targetNodeId).filter(
        (k) => k.providerId === providerId,
      );
      const confirmForce = body.confirmForce === true || body.forcedNode === true;
      if (sameProviderKeys.length > 0 && !confirmForce) {
        const collisionMsg = `Node "${nodeRow.name}" already holds ${sameProviderKeys.length} key(s) for provider "${prov.name}". Sharing the same exit IP increases ban risk.`;
        return c.json(
          {
            message: collisionMsg,
            code: 'NODE_PROVIDER_COLLISION',
            requiresConfirmation: true,
            existingKeys: sameProviderKeys,
            error: {
              message: collisionMsg,
              code: 'NODE_PROVIDER_COLLISION',
              requiresConfirmation: true,
              existingKeys: sameProviderKeys,
            },
          },
          409,
        );
      }

      assignedNodeId = targetNodeId;
      forcedNode = sameProviderKeys.length > 0 ? 1 : 0;
      if (nodeRow.status !== 'online' && !requestedDisabled) {
        initialKeyStatus = 'no_node';
        initialLastError = `Assigned exit node "${nodeRow.name}" is ${nodeRow.status}`;
      }
    } else {
      // HU-08 (legacy callers without egressMode / status: 'no_node'):
      // Auto-assign to online node with fewest keys for this specific provider
      const onlineNodes = db
        .prepare(`SELECT id, created_at FROM nodes WHERE status = 'online' ORDER BY created_at ASC`)
        .all() as Array<{ id: string; created_at: number }>;

      if (onlineNodes.length > 0) {
        const scored = onlineNodes.map((n) => {
          const assigned = getNodeAssignedKeys(n.id);
          const provKeys = assigned.filter((k) => k.providerId === providerId).length;
          return {
            id: n.id,
            provKeys,
            totalKeys: assigned.length,
            createdAt: Number(n.created_at),
          };
        });
        scored.sort(
          (a, b) =>
            a.provKeys - b.provKeys ||
            a.totalKeys - b.totalKeys ||
            a.createdAt - b.createdAt,
        );
        assignedNodeId = scored[0]!.id;
      }
    }

    const keyId = randomUUID();
    const last4 = rawSecret.slice(-4);
    const encryptedSecret = encryptSecret(rawSecret, masterKey);
    const createdAt = nowSeconds();

    db.prepare(
      `INSERT INTO provider_keys (
         id, provider_id, label, encrypted_secret, last4,
         node_id, forced_node, daily_quota_limit,
         ratelimit_remaining, ratelimit_reset_at,
         status, last_error, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      keyId,
      providerId,
      label,
      encryptedSecret,
      last4,
      assignedNodeId,
      forcedNode,
      dailyQuotaLimit,
      initialKeyStatus,
      initialLastError,
      createdAt,
    );

    if (forcedNode === 1 && assignedNodeId) {
      writeSystemLog(
        db,
        'warn',
        'node',
        `Key "${label}" (…${last4}) forcibly assigned to node "${assignedNodeId}" sharing IP with existing "${providerId}" key(s)`,
        { providerId, keyId, last4, nodeId: assignedNodeId, forcedNode: true },
        createdAt,
      );
    } else {
      writeSystemLog(
        db,
        'info',
        'system',
        `Key "${label}" (…${last4}) registered on provider "${providerId}"`,
        { providerId, keyId, last4, nodeId: assignedNodeId },
        createdAt,
      );
    }

    const inserted = db
      .prepare(
        `SELECT id, provider_id, label, last4, node_id, forced_node,
                daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                status, last_error, created_at
         FROM provider_keys
         WHERE id = ?`,
      )
      .get(keyId) as Record<string, unknown>;

    return c.json({ key: formatProviderKeyRow(inserted) }, 201);
  });

  // --- Key-to-Node Assignment & Same-Provider Collision Confirmation (HU-08, HU-11d) ---

  app.patch('/api/providers/:id/keys/:keyId/node', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    const keyId = c.req.param('keyId');

    if (registry.isProviderDraining(providerId) || registry.isKeyDraining(keyId)) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    const prov = db
      .prepare(`SELECT id, name FROM providers WHERE id = ?`)
      .get(providerId) as { id: string; name: string } | undefined;
    if (!prov) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const existingKey = db
      .prepare(
        `SELECT id, provider_id, label, last4, node_id, forced_node, status, last_error
         FROM provider_keys
         WHERE id = ? AND provider_id = ?`,
      )
      .get(keyId, providerId) as
      | {
          id: string;
          provider_id: string;
          label: string;
          last4: string;
          node_id: string | null;
          forced_node: number;
          status: string;
          last_error: string | null;
        }
      | undefined;

    if (!existingKey) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    if (
      body.egressMode !== undefined &&
      body.egressMode !== 'none' &&
      body.egressMode !== 'direct' &&
      body.egressMode !== 'node'
    ) {
      return c.json({ error: 'egressMode must be "none", "direct", or "node".' }, 400);
    }

    const requestedEgressMode = body.egressMode as ProviderKeyEgressMode | undefined;
    const rawNodeId = body.nodeId;
    const confirmForce = body.confirmForce === true;
    const nowSec = nowSeconds();

    if (requestedEgressMode === 'none') {
      db.prepare(
        `UPDATE provider_keys
         SET node_id = NULL, forced_node = 0, status = 'no_node', last_error = NULL
         WHERE id = ? AND provider_id = ?`,
      ).run(keyId, providerId);

      writeSystemLog(
        db,
        'info',
        'node',
        `Key "${existingKey.label}" (…${existingKey.last4}) set to no-node mode (outbound traffic blocked)`,
        { providerId, keyId, previousNodeId: existingKey.node_id, egressMode: 'none' },
        nowSec,
      );

      const updated = db
        .prepare(
          `SELECT id, provider_id, label, last4, node_id, forced_node,
                  daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                  status, last_error, created_at
           FROM provider_keys
           WHERE id = ?`,
        )
        .get(keyId) as Record<string, unknown>;

      return c.json({ key: formatProviderKeyRow(updated) });
    }

    if (requestedEgressMode === 'direct') {
      db.prepare(
        `UPDATE provider_keys
         SET node_id = NULL, forced_node = 0, status = 'active', last_error = NULL
         WHERE id = ? AND provider_id = ?`,
      ).run(keyId, providerId);

      writeSystemLog(
        db,
        'info',
        'node',
        `Key "${existingKey.label}" (…${existingKey.last4}) assigned to direct server egress`,
        { providerId, keyId, previousNodeId: existingKey.node_id, egressMode: 'direct' },
        nowSec,
      );

      const updated = db
        .prepare(
          `SELECT id, provider_id, label, last4, node_id, forced_node,
                  daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                  status, last_error, created_at
           FROM provider_keys
           WHERE id = ?`,
        )
        .get(keyId) as Record<string, unknown>;

      return c.json({ key: formatProviderKeyRow(updated) });
    }

    if (requestedEgressMode === undefined && (rawNodeId === null || rawNodeId === '')) {
      const nextStatus = existingKey.status === 'no_node' ? 'active' : existingKey.status;
      const nextLastError = existingKey.status === 'no_node' ? null : existingKey.last_error;

      db.prepare(
        `UPDATE provider_keys
         SET node_id = NULL, forced_node = 0, status = ?, last_error = ?
         WHERE id = ? AND provider_id = ?`,
      ).run(nextStatus, nextLastError, keyId, providerId);

      writeSystemLog(
        db,
        'info',
        'node',
        `Key "${existingKey.label}" (…${existingKey.last4}) unassigned from exit node (direct server egress)`,
        { providerId, keyId, previousNodeId: existingKey.node_id },
        nowSec,
      );

      const updated = db
        .prepare(
          `SELECT id, provider_id, label, last4, node_id, forced_node,
                  daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                  status, last_error, created_at
           FROM provider_keys
           WHERE id = ?`,
        )
        .get(keyId) as Record<string, unknown>;

      return c.json({ key: formatProviderKeyRow(updated) });
    }

    if (typeof rawNodeId !== 'string' || !rawNodeId.trim()) {
      return c.json(
        {
          error:
            requestedEgressMode === 'node'
              ? 'nodeId is required when egressMode is "node".'
              : 'nodeId must be a valid node ID string or null.',
        },
        400,
      );
    }

    const targetNodeId = rawNodeId.trim();
    const targetNode = db
      .prepare(`SELECT id, name, status FROM nodes WHERE id = ?`)
      .get(targetNodeId) as { id: string; name: string; status: string } | undefined;

    if (!targetNode) {
      return c.json({ error: `Node "${targetNodeId}" not found.` }, 404);
    }

    const siblingRows = db
      .prepare(
        `SELECT id, label, last4
         FROM provider_keys
         WHERE node_id = ? AND provider_id = ? AND id != ?
         ORDER BY created_at ASC`,
      )
      .all(targetNodeId, providerId, keyId) as Array<{
      id: string;
      label: string;
      last4: string;
    }>;

    const activeSiblings = siblingRows
      .filter((s) => !registry.isKeyDraining(s.id))
      .map((s) => ({
        id: s.id,
        providerId,
        providerName: prov.name,
        label: s.label,
        last4: s.last4,
      }));

    if (activeSiblings.length > 0 && !confirmForce) {
      const collisionMessage = `Node "${targetNode.name}" already holds ${activeSiblings.length} key(s) for provider "${prov.name}". Sharing the same exit IP increases ban risk.`;
      return c.json(
        {
          message: collisionMessage,
          code: 'NODE_PROVIDER_COLLISION',
          requiresConfirmation: true,
          existingKeys: activeSiblings,
          error: {
            message: collisionMessage,
            code: 'NODE_PROVIDER_COLLISION',
            requiresConfirmation: true,
            existingKeys: activeSiblings,
          },
        },
        409,
      );
    }

    const forcedFlag = activeSiblings.length > 0 ? 1 : 0;
    let nextStatus = existingKey.status;
    let nextLastError = existingKey.last_error;

    if (requestedEgressMode === 'node') {
      if (targetNode.status === 'online') {
        nextStatus = 'active';
        nextLastError = null;
      } else {
        nextStatus = 'no_node';
        nextLastError = `Assigned exit node "${targetNode.name}" is ${targetNode.status}`;
      }
    } else if (existingKey.status === 'disabled') {
      nextStatus = 'disabled';
    } else if (targetNode.status !== 'online') {
      nextStatus = 'no_node';
      nextLastError = `Assigned exit node "${targetNode.name}" is ${targetNode.status}`;
    } else if (existingKey.status === 'no_node') {
      nextStatus = 'active';
      nextLastError = null;
    }

    db.prepare(
      `UPDATE provider_keys
       SET node_id = ?, forced_node = ?, status = ?, last_error = ?
       WHERE id = ? AND provider_id = ?`,
    ).run(targetNodeId, forcedFlag, nextStatus, nextLastError, keyId, providerId);

    if (forcedFlag === 1) {
      writeSystemLog(
        db,
        'warn',
        'node',
        `Admin confirmed same-provider IP collision: key "${existingKey.label}" (…${existingKey.last4}) assigned to node "${targetNode.name}" alongside ${activeSiblings.length} existing "${prov.name}" key(s)`,
        {
          providerId,
          keyId,
          nodeId: targetNodeId,
          forcedNode: true,
          collidingKeyIds: activeSiblings.map((k) => k.id),
        },
        nowSec,
      );
    } else {
      writeSystemLog(
        db,
        'info',
        'node',
        `Key "${existingKey.label}" (…${existingKey.last4}) assigned to exit node "${targetNode.name}"`,
        { providerId, keyId, nodeId: targetNodeId, forcedNode: false },
        nowSec,
      );
    }

    const updated = db
      .prepare(
        `SELECT id, provider_id, label, last4, node_id, forced_node,
                daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                status, last_error, created_at
         FROM provider_keys
         WHERE id = ?`,
      )
      .get(keyId) as Record<string, unknown>;

    return c.json({ key: formatProviderKeyRow(updated) });
  });

  app.patch('/api/providers/:id/keys/:keyId/toggle', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    const keyId = c.req.param('keyId');

    if (registry.isProviderDraining(providerId) || registry.isKeyDraining(keyId)) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    const existingKey = db
      .prepare(
        `SELECT id, provider_id, label, last4, node_id, status
         FROM provider_keys
         WHERE id = ? AND provider_id = ?`,
      )
      .get(keyId, providerId) as
      | {
          id: string;
          provider_id: string;
          label: string;
          last4: string;
          node_id: string | null;
          status: string;
        }
      | undefined;

    if (!existingKey) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    if (typeof body.enabled !== 'boolean') {
      return c.json({ error: 'Field "enabled" must be a boolean.' }, 400);
    }

    const nowSec = nowSeconds();
    let nextStatus: 'active' | 'disabled' | 'no_node' = body.enabled ? 'active' : 'disabled';
    let nextLastError: string | null = null;

    if (body.enabled && existingKey.node_id) {
      const nodeRow = db
        .prepare(`SELECT name, status FROM nodes WHERE id = ?`)
        .get(existingKey.node_id) as { name: string; status: string } | undefined;
      if (!nodeRow || nodeRow.status !== 'online') {
        nextStatus = 'no_node';
        nextLastError = nodeRow
          ? `Assigned exit node "${nodeRow.name}" is ${nodeRow.status}`
          : 'Assigned exit node not found';
      }
    }

    db.prepare(
      `UPDATE provider_keys
       SET status = ?, last_error = ?
       WHERE id = ? AND provider_id = ?`,
    ).run(nextStatus, nextLastError, keyId, providerId);

    writeSystemLog(
      db,
      'info',
      'system',
      `Key "${existingKey.label}" (…${existingKey.last4}) ${body.enabled ? 'enabled' : 'disabled'} (status=${nextStatus})`,
      { providerId, keyId, enabled: body.enabled, status: nextStatus },
      nowSec,
    );

    const updated = db
      .prepare(
        `SELECT id, provider_id, label, last4, node_id, forced_node,
                daily_quota_limit, ratelimit_remaining, ratelimit_reset_at,
                status, last_error, created_at
         FROM provider_keys
         WHERE id = ?`,
      )
      .get(keyId) as Record<string, unknown>;

    return c.json({ key: formatProviderKeyRow(updated) });
  });

  app.post('/api/providers/:id/keys/:keyId/test', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    const keyId = c.req.param('keyId');

    if (registry.isProviderDraining(providerId) || registry.isKeyDraining(keyId)) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    const provRow = db
      .prepare(`SELECT id, name, package_type, schema_json, adapter_url FROM providers WHERE id = ?`)
      .get(providerId) as
      | {
          id: string;
          name: string;
          package_type: string;
          schema_json: string;
          adapter_url: string | null;
        }
      | undefined;

    if (!provRow) {
      return c.json({ error: `Provider "${providerId}" not found.` }, 404);
    }

    const keyRow = db
      .prepare(
        `SELECT pk.id, pk.label, pk.encrypted_secret, pk.last4, pk.node_id, pk.status,
                n.name AS node_name, n.mode AS node_mode, n.endpoint AS node_endpoint,
                n.encrypted_token AS node_encrypted_token, n.tls_fingerprint AS node_tls_fingerprint,
                n.status AS node_status
         FROM provider_keys pk
         LEFT JOIN nodes n ON n.id = pk.node_id
         WHERE pk.id = ? AND pk.provider_id = ?`,
      )
      .get(keyId, providerId) as Record<string, unknown> | undefined;

    if (!keyRow) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    const currentKeyStatus = String(keyRow.status ?? 'active');
    const assignedNodeId =
      typeof keyRow.node_id === 'string' && keyRow.node_id.length > 0 ? keyRow.node_id : null;

    if (currentKeyStatus === 'no_node') {
      if (!assignedNodeId) {
        return c.json({
          ok: false,
          httpStatus: null,
          latencyMs: 0,
          status: currentKeyStatus,
          message: 'Key has no assigned exit node (status: no_node) and will not route directly.',
        });
      }
      const nodeName = String(keyRow.node_name ?? assignedNodeId);
      const nodeStatus = keyRow.node_status ? String(keyRow.node_status) : 'offline';
      return c.json({
        ok: false,
        httpStatus: null,
        latencyMs: 0,
        status: currentKeyStatus,
        message: `Assigned exit node "${nodeName}" is ${nodeStatus} (status: no_node); outbound key test is blocked.`,
      });
    }

    if (assignedNodeId && keyRow.node_status !== 'online') {
      const nodeName = String(keyRow.node_name ?? assignedNodeId);
      const nodeStatus = keyRow.node_status ? String(keyRow.node_status) : 'offline';
      return c.json({
        ok: false,
        httpStatus: null,
        latencyMs: 0,
        status: currentKeyStatus,
        message: `Assigned exit node "${nodeName}" is ${nodeStatus}; outbound key test is blocked until the node is online.`,
      });
    }

    let manifest: ProviderManifest;
    try {
      manifest = JSON.parse(provRow.schema_json) as ProviderManifest;
    } catch {
      return c.json({
        ok: false,
        httpStatus: null,
        latencyMs: 0,
        status: currentKeyStatus,
        message: 'Provider manifest schema is invalid.',
      });
    }

    const upstreamMode =
      provRow.package_type === 'experimental-adapter'
        ? ('experimental-adapter' as const)
        : ('official-json' as const);
    const effectiveBaseUrl =
      provRow.package_type === 'experimental-adapter' &&
      typeof provRow.adapter_url === 'string' &&
      provRow.adapter_url.length > 0
        ? provRow.adapter_url
        : manifest.baseUrl;
    const modelsPath =
      typeof manifest.modelsEndpoint === 'string' && manifest.modelsEndpoint.trim().length > 0
        ? manifest.modelsEndpoint.trim()
        : '/models';
    if (!isSafeRelativeEndpointPath(modelsPath)) {
      return c.json(
        {
          ok: false,
          httpStatus: null,
          latencyMs: 0,
          status: currentKeyStatus,
          message: 'Manifest modelsEndpoint must be a strict relative path starting with "/".',
        },
        400,
      );
    }
    let targetUrl: string;
    try {
      const baseParsed = new URL(effectiveBaseUrl);
      const targetParsed = new URL(`${effectiveBaseUrl.replace(/\/+$/, '')}${modelsPath}`);
      if (targetParsed.origin !== baseParsed.origin) {
        return c.json(
          {
            ok: false,
            httpStatus: null,
            latencyMs: 0,
            status: currentKeyStatus,
            message: 'Manifest modelsEndpoint cannot change origin from baseUrl.',
          },
          400,
        );
      }
      targetUrl = assertSafeUpstreamUrlSync(targetParsed.href, {
        mode: upstreamMode,
        allowLocalhost: effectiveAllowLocalhostUpstreams,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          httpStatus: null,
          latencyMs: 0,
          status: currentKeyStatus,
          message:
            err instanceof Error ? err.message : 'Upstream test URL blocked by SSRF policy.',
        },
        400,
      );
    }

    let rawSecret: string;
    try {
      rawSecret = decryptSecret(keyRow.encrypted_secret as Uint8Array, masterKey);
    } catch {
      return c.json({
        ok: false,
        httpStatus: null,
        latencyMs: 0,
        status: currentKeyStatus,
        message: 'Failed to decrypt provider key.',
      });
    }

    const headers = buildProviderAuthHeaders(manifest.auth, rawSecret);
    const startMs = now();

    try {
      let res: Response;
      if (keyRow.node_id) {
        if (!keyRow.node_encrypted_token || !keyRow.node_endpoint) {
          return c.json({
            ok: false,
            httpStatus: null,
            latencyMs: 0,
            status: currentKeyStatus,
            message: `Assigned exit node "${String(keyRow.node_id)}" is missing tunnel credentials.`,
          });
        }
        const nodeRawToken = decryptSecret(keyRow.node_encrypted_token as Uint8Array, masterKey);
        res = await fetchViaExitNode(
          targetUrl,
          {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(8000),
          },
          {
            id: String(keyRow.node_id),
            name: String(keyRow.node_name ?? keyRow.node_id),
            mode: keyRow.node_mode === 'public_ip' ? 'public_ip' : 'tailscale',
            endpoint: String(keyRow.node_endpoint),
            rawToken: nodeRawToken,
            tlsFingerprint:
              keyRow.node_tls_fingerprint === null || keyRow.node_tls_fingerprint === undefined
                ? null
                : String(keyRow.node_tls_fingerprint),
          },
          options.upstreamTls,
        );
      } else {
        res = await safeFetch(
          targetUrl,
          {
            method: 'GET',
            headers,
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
          },
          {
            mode: upstreamMode,
            allowLocalhost: effectiveAllowLocalhostUpstreams,
            fetchImpl,
            dnsLookup,
            upstreamTls: options.upstreamTls,
          },
        );
      }

      const latencyMs = Math.max(0, now() - startMs);
      if (res.ok) {
        // HU-29: Clear last_error on success; recover error/rate_limited -> active, but NEVER auto-activate disabled keys
        const nextStatus =
          currentKeyStatus === 'error' || currentKeyStatus === 'rate_limited'
            ? 'active'
            : currentKeyStatus;
        db.prepare(`UPDATE provider_keys SET status = ?, last_error = NULL WHERE id = ?`).run(
          nextStatus,
          keyId,
        );
        return c.json({
          ok: true,
          httpStatus: res.status,
          latencyMs,
          status: nextStatus,
          message: 'Provider key verified successfully.',
        });
      }

      const rawText = await res.text().catch(() => '');
      const safeSnippet = redactSecretsInText(rawText, [rawSecret]).slice(0, 160);
      const errorMessage = safeSnippet
        ? `Upstream returned HTTP ${res.status}: ${safeSnippet}`
        : `Upstream returned HTTP ${res.status}.`;

      let nextStatus = currentKeyStatus;
      if (currentKeyStatus === 'active') {
        if (res.status === 401 || res.status === 403) {
          nextStatus = 'error';
        } else if (res.status === 429 || res.status >= 500) {
          nextStatus = 'rate_limited';
        }
      }

      const failNowSec = nowSeconds();
      if (nextStatus === 'rate_limited') {
        const parsedRl = parseRateLimitHeaders(res.headers, failNowSec, manifest.rateLimitKind);
        const resetAt = parsedRl.resetAt ?? failNowSec + 60;
        db.prepare(
          `UPDATE provider_keys
           SET status = ?, last_error = ?, ratelimit_remaining = 0, ratelimit_reset_at = ?
           WHERE id = ?`,
        ).run(nextStatus, errorMessage, resetAt, keyId);
      } else {
        db.prepare(`UPDATE provider_keys SET status = ?, last_error = ? WHERE id = ?`).run(
          nextStatus,
          errorMessage,
          keyId,
        );
      }

      return c.json({
        ok: false,
        httpStatus: res.status,
        latencyMs,
        status: nextStatus,
        message: errorMessage,
      });
    } catch (err) {
      const latencyMs = Math.max(0, now() - startMs);
      const rawErr = err instanceof Error ? err.message : 'Upstream key test failed.';
      const safeMsg = redactSecretsInText(rawErr, [rawSecret]);
      const nextStatus = currentKeyStatus === 'active' ? 'rate_limited' : currentKeyStatus;

      const failNowSec = nowSeconds();
      if (nextStatus === 'rate_limited') {
        const resetAt = failNowSec + 60;
        db.prepare(
          `UPDATE provider_keys
           SET status = ?, last_error = ?, ratelimit_remaining = 0, ratelimit_reset_at = ?
           WHERE id = ?`,
        ).run(nextStatus, safeMsg, resetAt, keyId);
      } else {
        db.prepare(`UPDATE provider_keys SET status = ?, last_error = ? WHERE id = ?`).run(
          nextStatus,
          safeMsg,
          keyId,
        );
      }

      return c.json({
        ok: false,
        httpStatus: null,
        latencyMs,
        status: nextStatus,
        message: safeMsg,
      });
    }
  });

  app.delete('/api/providers/:id/keys/:keyId', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const providerId = c.req.param('id');
    const keyId = c.req.param('keyId');

    if (registry.isKeyDraining(keyId)) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    const existing = db
      .prepare(`SELECT id, label, last4 FROM provider_keys WHERE id = ? AND provider_id = ?`)
      .get(keyId, providerId) as { id: string; label: string; last4: string } | undefined;

    if (!existing) {
      return c.json({ error: 'Provider key not found.' }, 404);
    }

    const { draining } = registry.drainAndRemoveKey(keyId, () => {
      db.prepare(`DELETE FROM provider_keys WHERE id = ? AND provider_id = ?`).run(
        keyId,
        providerId,
      );
    });

    writeSystemLog(
      db,
      'info',
      'system',
      `Key "${existing.label}" (…${existing.last4}) removed from provider "${providerId}"${draining ? ' (draining in-flight requests)' : ''}`,
      { providerId, keyId, last4: existing.last4, draining },
      nowSeconds(),
    );

    return c.json({ ok: true, draining });
  });

  // --- Detect & Reload Provider Models (HU-06b, HU-06c) ---

  const handleModelSync = async (providerId: string) => {
    return syncProviderModels({
      db,
      masterKey,
      providerId,
      drainingKeys: registry.getDrainingKeys(),
      drainingProviders: registry.getDrainingProviders(),
      fetchImpl,
      allowLocalhost: effectiveAllowLocalhostUpstreams,
      dnsLookup,
      upstreamTls: options.upstreamTls,
      nowSec: nowSeconds(),
    });
  };

  app.on(['POST', 'DELETE'], '/api/providers/:id/manual-models', async (c) => {
    if (c.get('user').role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }
    const providerId = c.req.param('id');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }
    const modelId = body && typeof body === 'object' && 'modelId' in body
      ? body.modelId
      : null;
    if (typeof modelId !== 'string' || modelId.length < 1 || modelId.length > 256 ||
        /[\s\u0000-\u001f\u007f]/u.test(modelId) || /^https?:/i.test(modelId)) {
      return c.json({ error: 'Expected an exact model ID of 1 to 256 characters.' }, 400);
    }
    if (registry.isProviderDraining(providerId)) {
      return c.json({ error: 'Provider is being removed.' }, 409);
    }
    const provider = db.prepare('SELECT models_source FROM providers WHERE id = ?').get(providerId);
    if (!provider) return c.json({ error: 'Provider not found.' }, 404);
    const fullId = `${providerId}/${modelId}`;
    if (c.req.method === 'DELETE') {
      const result = db.prepare(`
        UPDATE models
        SET manual = 0,
            active = CASE WHEN detected = 1 THEN active ELSE 0 END,
            is_free = CASE WHEN detected = 1 THEN is_free ELSE 0 END
        WHERE provider_id = ? AND full_id = ? AND manual = 1
      `).run(providerId, fullId);
      if (!result.changes) return c.json({ error: 'Manual model not found.' }, 404);
      return c.json({ ok: true, fullId });
    }
    if (provider.models_source !== 'api') {
      return c.json({ error: 'Manual additions require an API-detected provider.' }, 409);
    }
    if (db.prepare(
      'SELECT 1 FROM provider_model_rejections WHERE provider_id = ? AND model_id = ?',
    ).get(providerId, modelId) || db.prepare(
      'SELECT 1 FROM models WHERE full_id = ? AND detected = -1',
    ).get(fullId)) {
      return c.json({ error: 'The provider reported this model as ineligible for its free rules.' }, 409);
    }
    db.prepare(`
      INSERT INTO models (
        full_id, provider_id, model_id, name, first_seen_at, modalities_json,
        capabilities_json, manual, detected
      ) VALUES (?, ?, ?, ?, ?, '{"input":["text"],"output":["text"]}', '{}', 1, 0)
      ON CONFLICT(full_id) DO UPDATE SET manual = 1, active = 1, is_free = 1
    `).run(fullId, providerId, modelId, modelId, nowSeconds());
    return c.json({ ok: true, fullId });
  });

  app.post('/api/providers/:id/detect-models', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    try {
      const diff = await handleModelSync(c.req.param('id'));
      return c.json(diff);
    } catch (err) {
      if (err instanceof ModelSyncHttpError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/providers/:id/reload-models', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    try {
      const diff = await handleModelSync(c.req.param('id'));
      return c.json(diff);
    } catch (err) {
      if (err instanceof ModelSyncHttpError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  // --- Monochrome Sanitized Provider Logos & Catalog Explorer (HU-14, HU-14b, HU-14c, HU-15) ---

  const isKnownLogoSlug = (normalizedSlug: string): boolean => {
    // 1. Installed providers in SQLite
    const providerRows = db
      .prepare(`SELECT id FROM providers`)
      .all() as Array<{ id: string }>;
    for (const row of providerRows) {
      if (normalizeLogoSlug(row.id) === normalizedSlug) {
        return true;
      }
    }

    // 2. Vendor prefixes of installed models (e.g. "deepseek/deepseek-r1" -> "deepseek")
    const modelRows = db
      .prepare(`SELECT model_id, canonical_model_id FROM models WHERE active = 1`)
      .all() as Array<{ model_id: string; canonical_model_id: string | null }>;
    for (const row of modelRows) {
      for (const candidate of [row.model_id, row.canonical_model_id]) {
        if (!candidate) continue;
        const slashIdx = candidate.indexOf('/');
        if (slashIdx > 0) {
          const vendor = normalizeLogoSlug(candidate.slice(0, slashIdx));
          if (vendor === normalizedSlug) {
            return true;
          }
        }
      }
    }

    // 3. Cached or bundled marketplace catalog providers
    const catalog = loadCachedOrSeedCatalog();
    for (const entry of catalog) {
      if (normalizeLogoSlug(entry.id) === normalizedSlug) {
        return true;
      }
    }

    // 4. Cached models.dev snapshot provider keys & canonical vendor prefixes
    const snapshot = readCachedModelsDevSnapshot(db);
    for (const key of Object.keys(snapshot.api)) {
      if (normalizeLogoSlug(key) === normalizedSlug) {
        return true;
      }
    }
    for (const canonicalId of Object.keys(snapshot.canonical)) {
      const slashIdx = canonicalId.indexOf('/');
      if (slashIdx > 0 && normalizeLogoSlug(canonicalId.slice(0, slashIdx)) === normalizedSlug) {
        return true;
      }
    }

    return false;
  };

  app.get('/api/logos/:slug', async (c) => {
    const user = c.get('user');
    const rawSlug = c.req.param('slug') ?? '';
    const cleanedSlug = rawSlug.trim().replace(/\.svg$/i, '');
    const normalizedSlug = normalizeLogoSlug(cleanedSlug);
    const providerRow = normalizedSlug
      ? (db
          .prepare(`SELECT name FROM providers WHERE id = ? OR id = ?`)
          .get(cleanedSlug, normalizedSlug) as { name: string } | undefined)
      : undefined;

    const allowRemoteFetch = normalizedSlug !== null && isKnownLogoSlug(normalizedSlug);

    const result = await getProviderLogo(db, cleanedSlug, {
      displayName: providerRow?.name ?? cleanedSlug,
      fetchFn: fetchImpl,
      nowSec: nowSeconds(),
      forceRefresh: allowRemoteFetch && user.role === 'admin' && c.req.query('refresh') === '1',
      allowRemoteFetch,
    });

    const accept = (c.req.header('accept') ?? '').toLowerCase();
    const wantsRawSvg =
      c.req.query('format') === 'svg' ||
      (accept.includes('image/svg+xml') && !accept.includes('application/json'));

    if (wantsRawSvg) {
      if (result.hasLogo) {
        return c.body(result.svg, 200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        });
      }
      return c.json(
        {
          hasLogo: false,
          slug: result.slug,
          svg: null,
          initial: result.initial,
        },
        404,
      );
    }

    if (result.hasLogo) {
      return c.json({
        hasLogo: true,
        slug: result.slug,
        svg: result.svg,
        initial: deriveFallbackInitial(providerRow?.name ?? cleanedSlug),
      });
    }

    return c.json({
      hasLogo: false,
      slug: result.slug,
      svg: null,
      initial: result.initial,
    });
  });

  app.get('/api/models', (c) => {
    const user = c.get('user');
    const providerFilter = c.req.query('provider')?.trim().toLowerCase() ?? '';
    const modalityFilter = c.req.query('modality')?.trim().toLowerCase() ?? '';
    const capabilityFilter = c.req.query('capability')?.trim().toLowerCase() ?? '';
    const searchQuery = c.req.query('q')?.trim().toLowerCase() ?? '';

    const rows =
      user.role === 'admin'
        ? (db
            .prepare(
              `SELECT m.*, p.name AS provider_name, p.schema_json AS provider_schema_json
               FROM models m
               JOIN providers p ON p.id = m.provider_id
               WHERE m.active = 1 AND p.enabled = 1
               ORDER BY m.full_id ASC`,
            )
            .all() as Array<Record<string, unknown>>)
        : (db
            .prepare(
              `SELECT DISTINCT m.*, p.name AS provider_name, p.schema_json AS provider_schema_json
               FROM models m
               JOIN providers p ON p.id = m.provider_id
               JOIN user_model_access uma
                 ON uma.user_id = ?
                AND (uma.model_full_id = m.full_id OR uma.model_full_id = '*' OR uma.model_full_id = m.provider_id || '/*')
               WHERE m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1
               ORDER BY m.full_id ASC`,
            )
            .all(user.id) as Array<Record<string, unknown>>);

    const snapshot = readCachedModelsDevSnapshot(db);
    const hasCachedModelsDev =
      Object.keys(snapshot.api).length > 0 || Object.keys(snapshot.canonical).length > 0;

    let models = rows
      .filter((r) => !isProviderOrAllKeysDraining(String(r.provider_id)))
      .map((r) =>
        hasCachedModelsDev
          ? formatModelRow(r, {
              providerName: String(r.provider_name ?? ''),
              modelsDevSnapshot: snapshot,
            })
          : formatModelRow(r),
      );

    const enabledRoutes = listRoutingFlows(db, { enabledOnly: true }).filter((flow) =>
      user.role === 'admin'
        ? true
        : isGuestModelAllowed(user.id, flow.virtualModelId, 'route'),
    );
    const virtualRouteEntries = enabledRoutes.map((flow) =>
      buildVirtualRouteModelCatalogEntry(db, flow, {
        isProviderOrAllKeysDraining,
        modelsDevSnapshot: hasCachedModelsDev ? snapshot : undefined,
      }),
    );
    models = [...models, ...virtualRouteEntries];

    if (providerFilter) {
      models = models.filter((m) => m.providerId.toLowerCase() === providerFilter);
    }

    if (modalityFilter) {
      models = models.filter(
        (m) =>
          m.modalities.input.some((mod) => mod.toLowerCase() === modalityFilter) ||
          m.modalities.output.some((mod) => mod.toLowerCase() === modalityFilter),
      );
    }

    if (capabilityFilter) {
      const reqCaps = capabilityFilter
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      models = models.filter((m) =>
        reqCaps.every((cap) => {
          if (cap === 'tools' || cap === 'tool_call') return m.capabilities.tools;
          if (cap === 'reasoning') return m.capabilities.reasoning;
          if (
            cap === 'structuredoutput' ||
            cap === 'structured_output' ||
            cap === 'structured'
          ) {
            return m.capabilities.structuredOutput;
          }
          return false;
        }),
      );
    }

    if (searchQuery) {
      models = models.filter((m) => {
        const haystack = [
          m.fullId,
          m.name,
          m.modelId,
          m.canonicalModelId ?? '',
          m.providerId,
          m.providerName ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(searchQuery);
      });
    }

    return c.json({ models });
  });

  const handleSetModelVisibility = async (
    c: Context<AppEnv>,
    fullIdOverride?: string,
  ) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const rawFullId = fullIdOverride ?? (typeof body.fullId === 'string' ? body.fullId : '');
    const fullId = rawFullId.trim();
    if (!fullId) {
      return c.json({ error: 'Field "fullId" is required.' }, 400);
    }

    let disabled: boolean;
    if (typeof body.disabled === 'boolean') {
      disabled = body.disabled;
    } else if (typeof body.disabledByAdmin === 'boolean') {
      disabled = body.disabledByAdmin;
    } else if (typeof body.visible === 'boolean') {
      disabled = !body.visible;
    } else {
      return c.json({ error: 'Field "disabled" must be a boolean.' }, 400);
    }

    const existing = db
      .prepare(
        `SELECT m.*, p.name AS provider_name, p.schema_json AS provider_schema_json
         FROM models m
         JOIN providers p ON p.id = m.provider_id
         WHERE m.full_id = ?`,
      )
      .get(fullId) as Record<string, unknown> | undefined;

    if (!existing) {
      return c.json({ error: `Model "${fullId}" not found.` }, 404);
    }

    const disabledFlag = disabled ? 1 : 0;
    db.prepare(`UPDATE models SET disabled_by_admin = ? WHERE full_id = ?`).run(
      disabledFlag,
      fullId,
    );

    writeSystemLog(
      db,
      'info',
      'system',
      `Admin ${disabled ? 'disabled' : 'enabled'} model "${fullId}"`,
      { adminUserId: user.id, fullId, disabledByAdmin: disabled },
      nowSeconds(),
    );

    const updatedRow = db
      .prepare(
        `SELECT m.*, p.name AS provider_name, p.schema_json AS provider_schema_json
         FROM models m
         JOIN providers p ON p.id = m.provider_id
         WHERE m.full_id = ?`,
      )
      .get(fullId) as Record<string, unknown>;

    const snapshot = readCachedModelsDevSnapshot(db);
    const hasCachedModelsDev =
      Object.keys(snapshot.api).length > 0 || Object.keys(snapshot.canonical).length > 0;
    const formatted = hasCachedModelsDev
      ? formatModelRow(updatedRow, {
          providerName: String(updatedRow.provider_name ?? ''),
          modelsDevSnapshot: snapshot,
        })
      : formatModelRow(updatedRow, {
          providerName: String(updatedRow.provider_name ?? ''),
        });

    return c.json({
      ok: true,
      fullId: formatted.fullId,
      disabledByAdmin: formatted.disabledByAdmin,
      model: formatted,
    });
  };

  app.post('/api/models/visibility', (c) => handleSetModelVisibility(c));

  app.patch('/api/models/:id/visibility', (c) => {
    let decodedId = c.req.param('id') ?? '';
    try {
      decodedId = decodeURIComponent(decodedId);
    } catch {
      return c.json({ error: 'Invalid model identifier encoding.' }, 400);
    }
    return handleSetModelVisibility(c, decodedId);
  });

  app.get('/api/models/*', async (c) => {
    const user = c.get('user');
    let rawPathname: string;
    try {
      rawPathname = new URL(c.req.url).pathname;
    } catch {
      rawPathname = c.req.path;
    }

    const prefix = '/api/models/';
    if (!rawPathname.startsWith(prefix)) {
      return c.json({ error: 'Not Found' }, 404);
    }

    let suffix = rawPathname.slice(prefix.length);
    let isBenchmarks = false;
    if (suffix.endsWith('/benchmarks')) {
      isBenchmarks = true;
      suffix = suffix.slice(0, -'/benchmarks'.length);
    }

    let decodedFullId: string;
    try {
      decodedFullId = decodeURIComponent(suffix).replace(/^\/+|\/+$/g, '');
    } catch {
      return c.json({ error: 'Invalid model identifier encoding.' }, 400);
    }

    if (!decodedFullId) {
      return c.json({ error: 'Model identifier is required.' }, 400);
    }

    if (isVirtualRouteModelId(decodedFullId)) {
      const routeSlug = extractVirtualRouteSlug(decodedFullId);
      const canonicalVirtualId = routeSlug
        ? formatVirtualRouteModelId(routeSlug)
        : decodedFullId;

      if (user.role === 'guest' && !isGuestModelAllowed(user.id, canonicalVirtualId, 'route')) {
        return c.json(
          { error: `You do not have access to model "${canonicalVirtualId}".` },
          403,
        );
      }

      const routeFlow = routeSlug ? getEnabledRoutingFlowBySlug(db, routeSlug) : null;
      if (!routeFlow) {
        return c.json({ error: `Model "${decodedFullId}" not found.` }, 404);
      }

      if (isBenchmarks) {
        return c.json(
          { error: `Benchmarks are not available for virtual routing flow "${canonicalVirtualId}".` },
          404,
        );
      }

      const snapshot = readCachedModelsDevSnapshot(db);
      const hasCachedModelsDev =
        Object.keys(snapshot.api).length > 0 || Object.keys(snapshot.canonical).length > 0;
      const entry = buildVirtualRouteModelCatalogEntry(db, routeFlow, {
        isProviderOrAllKeysDraining,
        modelsDevSnapshot: hasCachedModelsDev ? snapshot : undefined,
      });

      return c.json({
        model: entry,
        ...entry,
      });
    }

    const modelRow = db
      .prepare(
        `SELECT m.*, p.name AS provider_name, p.schema_json AS provider_schema_json
         FROM models m
         JOIN providers p ON p.id = m.provider_id
         WHERE m.full_id = ? AND m.active = 1 AND p.enabled = 1`,
      )
      .get(decodedFullId) as Record<string, unknown> | undefined;

    if (
      !modelRow ||
      isProviderOrAllKeysDraining(String(modelRow.provider_id)) ||
      (user.role !== 'admin' && Number(modelRow.disabled_by_admin ?? 0) === 1)
    ) {
      return c.json({ error: `Model "${decodedFullId}" not found.` }, 404);
    }

    if (
      user.role === 'guest' &&
      !isGuestModelAllowed(user.id, String(modelRow.full_id), String(modelRow.provider_id))
    ) {
      return c.json(
        { error: `You do not have access to model "${decodedFullId}".` },
        403,
      );
    }

    let snapshot = readCachedModelsDevSnapshot(db);
    if (
      Object.keys(snapshot.api).length === 0 &&
      Object.keys(snapshot.canonical).length === 0
    ) {
      snapshot = await loadModelsDevSnapshot(db, {
        fetchFn: fetchImpl,
        nowSec: nowSeconds(),
      });
    }

    const formatted = formatModelRow(modelRow, {
      providerName: String(modelRow.provider_name ?? ''),
      modelsDevSnapshot: snapshot,
    });

    if (!isBenchmarks) {
      return c.json({
        model: formatted,
        ...formatted,
      });
    }

    const benchmarks = await resolveAndSyncModelBenchmarks(
      db,
      {
        fullId: formatted.fullId,
        canonicalModelId: formatted.canonicalModelId,
        modelId: formatted.modelId,
        name: formatted.name,
      },
      {
        fetchFn: fetchImpl,
        nowSec: nowSeconds(),
        forceRefresh: user.role === 'admin' && c.req.query('refresh') === '1',
      },
    );

    return c.json(benchmarks);
  });

  // --- Internal API Keys sk-bf-... (HU-03b) ---

  app.get('/api/keys', (c) => {
    const user = c.get('user');
    const rows = db
      .prepare(
        `SELECT k.id, k.name, k.key_prefix, k.created_at, k.last_used_at, k.expires_at,
                COALESCE(SUM(u.prompt_tokens + u.completion_tokens + u.reasoning_tokens), 0) AS used_tokens,
                COUNT(u.id) AS requests_count
         FROM internal_api_keys k
         LEFT JOIN usage_logs u ON u.internal_api_key_id = k.id
         WHERE k.user_id = ? AND k.revoked_at IS NULL
         GROUP BY k.id
         ORDER BY k.created_at DESC`,
      )
      .all(user.id) as Array<Record<string, unknown>>;

    const keys = rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      keyPrefix: String(r.key_prefix),
      createdAt: Number(r.created_at),
      lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
      expiresAt: r.expires_at === null || r.expires_at === undefined ? null : Number(r.expires_at),
      usedTokens: Number(r.used_tokens ?? 0),
      requestsCount: Number(r.requests_count ?? 0),
    }));

    return c.json({ keys });
  });

  app.post('/api/keys', async (c) => {
    const user = c.get('user');

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 100) {
      return c.json({ error: 'Key name must be between 1 and 100 characters.' }, 400);
    }

    const id = randomUUID();
    const createdAt = nowSeconds();
    let expiresAt: number | null = null;

    if (body.expiresAt !== undefined && body.expiresAt !== null) {
      const parsed = Number(body.expiresAt);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= createdAt) {
        return c.json({ error: 'expiresAt must be a future Unix timestamp in seconds.' }, 400);
      }
      expiresAt = parsed;
    } else if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
      const days = Number(body.expiresInDays);
      if (!Number.isFinite(days) || days <= 0 || days > 3650) {
        return c.json({ error: 'expiresInDays must be a positive number <= 3650.' }, 400);
      }
      expiresAt = createdAt + Math.round(days * 86400);
    }

    const { rawKey, keyPrefix, keyHash } = generateInternalApiKey();

    db.prepare(
      `INSERT INTO internal_api_keys (id, user_id, name, key_prefix, key_hash, last_used_at, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
    ).run(id, user.id, name, keyPrefix, keyHash, expiresAt, createdAt);

    writeSystemLog(
      db,
      'info',
      'auth',
      `Internal API key "${name}" (${keyPrefix}...) created`,
      { userId: user.id, keyId: id, keyPrefix, expiresAt },
      createdAt,
    );

    return c.json(
      {
        key: {
          id,
          name,
          keyPrefix,
          createdAt,
          lastUsedAt: null,
          expiresAt,
          usedTokens: 0,
          requestsCount: 0,
        },
        rawKey,
      },
      201,
    );
  });

  app.delete('/api/keys/:id', (c) => {
    const user = c.get('user');
    const keyId = c.req.param('id');
    const revokedAt = nowSeconds();

    const result = db
      .prepare(
        `UPDATE internal_api_keys
         SET revoked_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(revokedAt, keyId, user.id);

    if (result.changes === 0) {
      return c.json({ error: 'API key not found.' }, 404);
    }

    writeSystemLog(
      db,
      'info',
      'auth',
      `Internal API key revoked`,
      { userId: user.id, keyId },
      revokedAt,
    );

    return c.json({ ok: true });
  });

  // --- Exit Nodes Management (HU-11, HU-11b, HU-11c, HU-13) ---

  const listNodeAssignedKeys = (nodeId: string) => {
    const rows = db
      .prepare(
        `SELECT pk.id, pk.provider_id, p.name AS provider_name, pk.label, pk.last4
         FROM provider_keys pk
         JOIN providers p ON p.id = pk.provider_id
         WHERE pk.node_id = ?
         ORDER BY pk.created_at ASC`,
      )
      .all(nodeId) as Array<Record<string, unknown>>;

    return rows
      .filter(
        (r) =>
          !registry.isKeyDraining(String(r.id)) &&
          !registry.isProviderDraining(String(r.provider_id)),
      )
      .map((r) => ({
        id: String(r.id),
        providerId: String(r.provider_id),
        providerName: String(r.provider_name),
        label: String(r.label),
        last4: String(r.last4),
      }));
  };

  const formatNodeItem = (row: Record<string, unknown>, latestCommit: string | null = null) => {
    const nodeId = String(row.id);
    const assignedKeys = listNodeAssignedKeys(nodeId);
    const commit =
      row.last_commit === null || row.last_commit === undefined
        ? null
        : String(row.last_commit);
    const updateAvailable: boolean | null =
      commit && latestCommit ? !isCommitUpToDate(commit, latestCommit) : null;
    return {
      id: nodeId,
      name: String(row.name),
      mode: row.mode === 'public_ip' ? ('public_ip' as const) : ('tailscale' as const),
      endpoint: String(row.endpoint),
      tlsFingerprint:
        row.tls_fingerprint === null || row.tls_fingerprint === undefined
          ? null
          : String(row.tls_fingerprint),
      commit,
      updateAvailable,
      status:
        row.status === 'online' || row.status === 'unresponsive'
          ? (String(row.status) as 'online' | 'unresponsive')
          : ('offline' as const),
      lastSeenAt:
        row.last_seen_at === null || row.last_seen_at === undefined
          ? null
          : Number(row.last_seen_at),
      lastRotatedAt:
        row.last_rotated_at === null || row.last_rotated_at === undefined
          ? null
          : Number(row.last_rotated_at),
      createdAt: Number(row.created_at),
      assignedKeysCount: assignedKeys.length,
      assignedKeys,
      affectedKeys: assignedKeys,
    };
  };

  app.get('/api/nodes', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let latestCommit: string | null = null;
    try {
      const cached = readExternalCache<SystemUpdateStatus>(db, UPDATE_CHECK_CACHE_KEY);
      latestCommit = cached?.data?.latestCommit ?? null;
    } catch {
      latestCommit = null;
    }

    const rows = db
      .prepare(
        `SELECT id, name, mode, endpoint, tls_fingerprint, last_commit,
                last_seen_at, last_rotated_at, status, created_at
         FROM nodes
         ORDER BY created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    return c.json({ nodes: rows.map((row) => formatNodeItem(row, latestCommit)) });
  });

  app.post('/api/nodes', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const mode = body.mode;
    const rawEndpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';

    if (!name || name.length > 100) {
      return c.json({ error: 'Node name must be between 1 and 100 characters.' }, 400);
    }
    if (mode !== 'tailscale' && mode !== 'public_ip') {
      return c.json({ error: 'Node mode must be "tailscale" or "public_ip".' }, 400);
    }

    const endpointCheck = validateNodeEndpoint(rawEndpoint, mode, { allowLoopbackNodes });
    if (!endpointCheck.valid) {
      return c.json(
        {
          error: endpointCheck.error,
        },
        400,
      );
    }
    const parsedEndpoint = endpointCheck.parsed;

    let tlsFingerprint: string | null = null;
    if (typeof body.tlsFingerprint === 'string' && body.tlsFingerprint.trim().length > 0) {
      const normFp = normalizeHexFingerprint(body.tlsFingerprint);
      if (!/^[0-9A-F]{64}$/.test(normFp)) {
        return c.json(
          { error: 'tlsFingerprint must be a valid 64-character SHA-256 hex digest.' },
          400,
        );
      }
      tlsFingerprint = normFp;
    }

    const existingEndpoint = db
      .prepare(`SELECT id, name FROM nodes WHERE endpoint = ?`)
      .get(parsedEndpoint.normalized) as { id: string; name: string } | undefined;
    if (existingEndpoint) {
      return c.json(
        {
          error: `An exit node ("${existingEndpoint.name}") is already registered for endpoint "${parsedEndpoint.normalized}".`,
        },
        409,
      );
    }

    const nodeId = randomUUID();
    const createdAt = nowSeconds();
    const { rawToken, tokenHash } = generateNodeToken();
    const encryptedToken = encryptSecret(rawToken, masterKey);

    db.prepare(
      `INSERT INTO nodes (
         id, name, mode, endpoint, token_hash, encrypted_token,
         prev_token_hash, prev_token_expires_at, tls_fingerprint,
         last_seen_at, last_rotated_at, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, 'offline', ?)`,
    ).run(
      nodeId,
      name,
      mode,
      parsedEndpoint.normalized,
      tokenHash,
      encryptedToken,
      tlsFingerprint,
      createdAt,
      createdAt,
    );

    const serverOrigin = resolveEffectiveOrigin(c, isTrustProxy()) ?? undefined;

    let installCommand: string;
    try {
      installCommand = buildNodeInstallCommand({
        mode,
        endpoint: parsedEndpoint.normalized,
        rawToken,
        serverOrigin,
      });
    } catch {
      installCommand = buildNodeInstallCommand({
        mode,
        endpoint: parsedEndpoint.normalized,
        rawToken,
      });
    }
    const publicIpWarning = mode === 'public_ip' ? PUBLIC_IP_WARNING_MESSAGE : null;

    writeSystemLog(
      db,
      mode === 'public_ip' ? 'warn' : 'info',
      'node',
      `Exit node "${name}" (${parsedEndpoint.normalized}) registered in ${mode} mode`,
      {
        nodeId,
        name,
        mode,
        endpoint: parsedEndpoint.normalized,
        hasPinnedTlsFingerprint: tlsFingerprint !== null,
      },
      createdAt,
    );

    const insertedRow = db
      .prepare(
        `SELECT id, name, mode, endpoint, tls_fingerprint, last_commit,
                last_seen_at, last_rotated_at, status, created_at
         FROM nodes
         WHERE id = ?`,
      )
      .get(nodeId) as Record<string, unknown>;

    return c.json(
      {
        node: formatNodeItem(insertedRow),
        rawToken,
        installCommand,
        publicIpWarning,
      },
      201,
    );
  });

  app.post('/api/nodes/:id/rotate', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const nodeId = c.req.param('id');
    try {
      const result = await rotateNodeToken({
        db,
        masterKey,
        nodeId,
        nowSec: nowSeconds(),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof NodeOperationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/nodes/:id/test', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const nodeId = c.req.param('id');
    try {
      const result = await testNodeConnectivity({
        db,
        masterKey,
        nodeId,
        now,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof NodeOperationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/nodes/:id/update', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const nodeId = c.req.param('id');
    try {
      const updateOptions =
        options.nodeUpdateTimeoutMs !== undefined
          ? { timeoutMs: options.nodeUpdateTimeoutMs }
          : undefined;
      const result = await triggerNodeUpdate(db, masterKey, nodeId, updateOptions);
      writeSystemLog(
        db,
        'info',
        'node',
        result.upToDate
          ? `Auto-update skipped for node "${nodeId}": already on latest version`
          : `Triggered auto-update for node "${nodeId}"`,
        {
          nodeId,
          upToDate: Boolean(result.upToDate),
          previousCommit: result.previousCommit ?? null,
          newCommit: result.newCommit ?? null,
          triggeredBy: user.username,
        },
        nowSeconds(),
      );
      return c.json({
        ok: result.ok,
        upToDate: Boolean(result.upToDate),
        restarting: result.restarting,
        message: result.message,
        previousCommit: result.previousCommit ?? null,
        newCommit: result.newCommit ?? null,
      });
    } catch (err) {
      if (err instanceof NodeOperationError) {
        writeSystemLog(
          db,
          'error',
          'node',
          `Auto-update failed for node "${nodeId}": ${err.message}`,
          {
            nodeId,
            status: err.status,
            ...(err.code ? { code: err.code } : {}),
            ...(err.stage ? { stage: err.stage } : {}),
            triggeredBy: user.username,
          },
          nowSeconds(),
        );
        return c.json(
          {
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.stage ? { stage: err.stage } : {}),
            ...(err.hint ? { hint: err.hint } : {}),
            ...(err.recoveryCommand ? { recoveryCommand: err.recoveryCommand } : {}),
            ...(err.details ? { details: err.details } : {}),
          },
          err.status,
        );
      }
      throw err;
    }
  });

  app.delete('/api/nodes/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin privileges required.' }, 403);
    }

    const nodeId = c.req.param('id');
    const existingNode = db
      .prepare(`SELECT id, name, endpoint FROM nodes WHERE id = ?`)
      .get(nodeId) as { id: string; name: string; endpoint: string } | undefined;

    if (!existingNode) {
      return c.json({ error: `Node "${nodeId}" not found.` }, 404);
    }

    const affectedKeys = listNodeAssignedKeys(nodeId);
    const nowSec = nowSeconds();

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE provider_keys
         SET node_id = NULL,
             forced_node = 0,
             status = 'no_node',
             last_error = 'Assigned exit node was removed'
         WHERE node_id = ?`,
      ).run(nodeId);

      db.prepare(`DELETE FROM nodes WHERE id = ?`).run(nodeId);

      writeSystemLog(
        db,
        affectedKeys.length > 0 ? 'warn' : 'info',
        'node',
        `Exit node "${existingNode.name}" (${existingNode.endpoint}) removed${affectedKeys.length > 0 ? `; ${affectedKeys.length} key(s) marked as no_node` : ''}`,
        {
          nodeId,
          affectedKeysCount: affectedKeys.length,
          affectedKeyIds: affectedKeys.map((k) => k.id),
        },
        nowSec,
      );

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return c.json({
      ok: true,
      affectedKeysCount: affectedKeys.length,
      affectedKeys,
    });
  });

  // --- Phase 5: Telemetry, Quota Summary, Percentiles, Uptime & Audit Logs (HU-17..HU-20c) ---

  const VALID_METRICS_RANGES = new Set<string>(['today', '24h', '7d', '30d']);
  const VALID_ACTIVITY_GROUP_BY = new Set<string>(['model', 'provider', 'user', 'apiKey']);
  const VALID_LOG_LEVELS = new Set<string>(['info', 'warn', 'error']);
  const VALID_LOG_CATEGORIES = new Set<string>([
    'failover',
    'stream_resume',
    'node',
    'sync',
    'auth',
    'backup',
    'system',
  ]);

  app.get('/api/metrics/summary', (c) => {
    const user = c.get('user');
    const summary = getSummaryMetrics(db, {
      nowSec: nowSeconds(),
      userId: user.id,
      role: user.role,
    });
    const totalDailyLimit = summary.quotaToday.configuredDailyLimit;
    const quotaPercentageRemaining =
      summary.quotaToday.quotaPercentageRemaining !== undefined
        ? summary.quotaToday.quotaPercentageRemaining
        : totalDailyLimit !== null && totalDailyLimit > 0
          ? round2(
              Math.max(
                0,
                Math.min(
                  100,
                  ((totalDailyLimit - summary.quotaToday.usedTokensToday) / totalDailyLimit) * 100,
                ),
              ),
            )
          : null;

    return c.json({
      ...summary,
      totalDailyLimit,
      usedTokensToday: summary.quotaToday.usedTokensToday,
      remainingTokensToday: summary.quotaToday.remainingTokensToday,
      quotaPercentageRemaining,
      nextResetAt: summary.quotaToday.nextResetAt,
      resetMode: summary.quotaToday.quotaResetMode,
      activeWindow: summary.quotaToday.activeWindow ?? 'day',
      windowSeconds: summary.quotaToday.windowSeconds ?? 86400,
      windowLabel: summary.quotaToday.windowLabel ?? '24h',
      quotaConfidence: summary.quotaToday.confidence ?? 'inferred',
      effectiveLimit: summary.quotaToday.effectiveLimit ?? totalDailyLimit,
      adaptiveAdjusted: Boolean(summary.quotaToday.adaptiveAdjusted),
    });
  });

  app.get('/api/metrics/free-quota', (c) => {
    const user = c.get('user');
    const nowSec = nowSeconds();
    if (user.role === 'guest') {
      const summary = getSummaryMetrics(db, {
        nowSec,
        userId: user.id,
        role: user.role,
      });
      const limit = summary.quotaToday.configuredDailyLimit;
      const used = summary.quotaToday.usedTokensToday;
      const remaining = summary.quotaToday.remainingTokensToday;
      const pct =
        limit !== null && limit > 0 && remaining !== null
          ? round2(Math.max(0, Math.min(100, (remaining / limit) * 100)))
          : null;
      return c.json({
        activeWindow: 'day',
        windowSeconds: 86400,
        windowLabel: '24h',
        confidence: 'configured',
        configuredLimit: limit,
        effectiveLimit: limit,
        usedInWindow: used,
        remainingInWindow: remaining,
        quotaPercentageRemaining: pct,
        adaptiveAdjusted: false,
        providers: [],
      });
    }

    const adaptive = computeAdaptiveFreeQuotas(db, nowSec);
    return c.json(adaptive);
  });

  const VALID_CALIBRATION_GRANULARITIES = new Set<string>(['hour', 'day']);
  const VALID_CALIBRATION_RANGES = new Set<string>(['24h', '7d', '30d']);

  app.get('/api/admin/quota-calibration', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    const rawGranularity = (c.req.query('granularity') ?? 'day').trim();
    if (!VALID_CALIBRATION_GRANULARITIES.has(rawGranularity)) {
      return c.json(
        { error: 'Invalid granularity parameter. Expected one of: hour, day.' },
        400,
      );
    }
    const granularity = rawGranularity as QuotaCalibrationGranularity;

    const defaultRange: QuotaCalibrationRange = granularity === 'hour' ? '24h' : '7d';
    const rawRange = (c.req.query('range') ?? defaultRange).trim();
    if (!VALID_CALIBRATION_RANGES.has(rawRange)) {
      return c.json(
        { error: 'Invalid range parameter. Expected one of: 24h, 7d, 30d.' },
        400,
      );
    }
    const range = rawRange as QuotaCalibrationRange;

    const providerId = (c.req.query('providerId') ?? c.req.query('provider') ?? '').trim();

    const report = getQuotaCalibrationReport(db, {
      nowSec: nowSeconds(),
      providerId: providerId || undefined,
      granularity,
      range,
    });

    return c.json(report);
  });

  app.get('/api/metrics/latency', (c) => {
    const user = c.get('user');
    const rawRange = (c.req.query('range') ?? '24h').trim();
    if (!VALID_METRICS_RANGES.has(rawRange)) {
      return c.json(
        { error: 'Invalid range parameter. Expected one of: today, 24h, 7d, 30d.' },
        400,
      );
    }

    const providerId = (c.req.query('providerId') ?? c.req.query('provider') ?? '').trim();
    const modelFullId = (c.req.query('modelFullId') ?? c.req.query('model') ?? '').trim();

    const result = getLatencyMetrics(db, {
      nowSec: nowSeconds(),
      range: rawRange as MetricsRange,
      providerId: providerId || undefined,
      modelFullId: modelFullId || undefined,
      userId: user.role === 'guest' ? user.id : undefined,
    });

    return c.json(result);
  });

  app.get('/api/metrics/speed', (c) => {
    const user = c.get('user');
    const rawRange = (c.req.query('range') ?? '7d').trim();
    if (!VALID_METRICS_RANGES.has(rawRange)) {
      return c.json(
        { error: 'Invalid range parameter. Expected one of: today, 24h, 7d, 30d.' },
        400,
      );
    }

    const result = getSpeedAndCacheMetrics(db, {
      nowSec: nowSeconds(),
      range: rawRange as MetricsRange,
    });

    if (user.role === 'guest') {
      const filteredModels = result.models.filter((m) =>
        isGuestModelAllowed(user.id, m.modelFullId),
      );
      const allowedProviders = new Set(filteredModels.map((m) => m.providerId));
      const filteredProviders = result.providers.filter((p) =>
        allowedProviders.has(p.providerId),
      );
      return c.json({
        range: result.range,
        models: filteredModels,
        providers: filteredProviders,
        cacheByProvider: filteredProviders,
      });
    }

    return c.json(result);
  });

  app.get('/api/metrics/uptime', (c) => {
    const nowSec = nowSeconds();
    const uptime60d = getUptime60Days(db, { nowSec });
    const errRates7d = getProviderErrorRates7d(db, { nowSec });
    const errByProvider = new Map(errRates7d.providers.map((item) => [item.providerId, item]));

    const providers = uptime60d.providers.map((prov) => {
      const err = errByProvider.get(prov.providerId);
      const totalRequests7d = err?.totalRequests ?? 0;
      const toolErrors = err?.toolErrors ?? 0;
      const structuredErrors = err?.structuredErrors ?? 0;
      const toolErrorRate = err?.toolErrorRate ?? null;
      const structuredErrorRate = err?.structuredErrorRate ?? null;

      return {
        ...prov,
        totalRequests7d,
        toolErrors,
        structuredErrors,
        toolErrorRate,
        structuredErrorRate,
        toolErrorRate7d: toolErrorRate,
        structuredErrorRate7d: structuredErrorRate,
      };
    });

    return c.json({
      windowDays: uptime60d.windowDays,
      fromDate: uptime60d.fromDate,
      toDate: uptime60d.toDate,
      providers,
      errorRates7d: errRates7d,
    });
  });

  app.get('/api/metrics/activity', (c) => {
    const user = c.get('user');
    const rawRange = (c.req.query('range') ?? '7d').trim();
    if (!VALID_METRICS_RANGES.has(rawRange)) {
      return c.json(
        { error: 'Invalid range parameter. Expected one of: today, 24h, 7d, 30d.' },
        400,
      );
    }

    const rawGroupBy = (c.req.query('groupBy') ?? 'model').trim();
    if (!VALID_ACTIVITY_GROUP_BY.has(rawGroupBy)) {
      return c.json(
        { error: 'Invalid groupBy parameter. Expected one of: model, provider, user, apiKey.' },
        400,
      );
    }

    const filterId = (c.req.query('filterId') ?? c.req.query('id') ?? '').trim();
    const result = getTokenActivity(db, {
      nowSec: nowSeconds(),
      range: rawRange as ActivityRange,
      groupBy: rawGroupBy as ActivityGroupBy,
      filterId: filterId || undefined,
      userIdScope: user.role === 'guest' ? user.id : undefined,
    });

    return c.json(result);
  });

  app.get('/api/system/retention', (c) => {
    if (c.get('user').role !== 'admin') return c.json({ error: 'Admin privileges required.' }, 403);
    return c.json({ policy: getRetentionPolicy(db) });
  });

  app.on(['POST', 'PUT'], '/api/system/retention', async (c) => {
    if (c.get('user').role !== 'admin') return c.json({ error: 'Admin privileges required.' }, 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }
    const policy = parseRetentionPolicy(body);
    if (!policy) return c.json({ error: 'Expected retention days of 30, 90, 120, 365 or null.' }, 400);

    const nowSec = nowSeconds();
    if (c.req.method === 'POST') {
      return c.json({ policy, previewedAt: nowSec, ...previewRetention(db, policy, nowSec) });
    }
    const { previewedAt, usageRows, systemRows, confirm } = body as Record<string, unknown>;
    const finiteRetention = policy.usageDays !== null || policy.systemDays !== null;
    if (finiteRetention) {
      if (confirm !== true || typeof previewedAt !== 'number' || !Number.isSafeInteger(previewedAt) ||
          previewedAt > nowSec || previewedAt < nowSec - 300) {
        return c.json({ error: 'A recent preview and explicit confirmation are required.' }, 409);
      }
      const preview = previewRetention(db, policy, previewedAt);
      if (usageRows !== preview.usageRows || systemRows !== preview.systemRows) {
        return c.json({ error: 'The affected records have changed. Refresh the preview.' }, 409);
      }
    }
    setRetentionPolicy(db, policy);
    return c.json({ policy });
  });

  app.get('/api/logs', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    const rawLevel = (c.req.query('level') ?? '').trim();
    if (rawLevel && !VALID_LOG_LEVELS.has(rawLevel)) {
      return c.json({ error: 'Invalid level parameter. Expected info, warn, or error.' }, 400);
    }

    const rawCategory = (c.req.query('category') ?? '').trim();
    if (rawCategory && !VALID_LOG_CATEGORIES.has(rawCategory)) {
      return c.json({ error: 'Invalid category parameter.' }, 400);
    }

    const q = c.req.query('q');
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');

    const limit = rawLimit !== undefined && rawLimit !== '' ? Number(rawLimit) : 50;
    const offset = rawOffset !== undefined && rawOffset !== '' ? Number(rawOffset) : 0;

    if (!Number.isFinite(limit) || limit < 1) {
      return c.json({ error: 'Invalid limit parameter.' }, 400);
    }
    if (!Number.isFinite(offset) || offset < 0) {
      return c.json({ error: 'Invalid offset parameter.' }, 400);
    }

    const result = querySystemLogs(db, {
      level: (rawLevel || undefined) as SystemLogLevel | undefined,
      category: (rawCategory || undefined) as SystemLogCategory | undefined,
      q: q ?? undefined,
      limit,
      offset,
    });

    return c.json(result);
  });

  // --- Phase 6: Integrated Playground Chat (HU-21, HU-22) ---

  app.post('/api/playground/chat', async (c) => {
    const user = c.get('user');

    let rawBody: Record<string, unknown>;
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.', code: 'invalid_json' }, 400);
    }

    return handlePlaygroundChat({
      db,
      masterKey,
      registry,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
      rawBody,
      acceptHeader: c.req.header('accept'),
      signal: c.req.raw.signal,
      fetchImpl,
      allowLocalhost: effectiveAllowLocalhostUpstreams,
      upstreamTls: options.upstreamTls,
      now,
      isGuestModelAllowed: (userId, modelFullId) => isGuestModelAllowed(userId, modelFullId),
      isProviderOrAllKeysDraining,
    });
  });

  // --- Conditional Routing Flows Admin CRUD & Simulator (Issue #129) ---

  app.get('/api/routes', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }
    return c.json({ routes: listRoutingFlows(db) });
  });

  app.get('/api/routes/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }
    let idOrSlug = c.req.param('id') ?? '';
    try {
      idOrSlug = decodeURIComponent(idOrSlug);
    } catch {
      return c.json({ error: 'Invalid route identifier encoding.' }, 400);
    }
    const route = getRoutingFlowByIdOrSlug(db, idOrSlug);
    if (!route) {
      return c.json({ error: `Routing flow "${idOrSlug}" not found.` }, 404);
    }
    return c.json({ route });
  });

  app.get('/api/routes/:id/usage', (c) => {
    if (c.get('user').role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }
    const range = (c.req.query('range') ?? '7d').trim();
    if (!VALID_METRICS_RANGES.has(range)) {
      return c.json({ error: 'Invalid range parameter. Expected one of: today, 24h, 7d, 30d.' }, 400);
    }
    const route = getRoutingFlowByIdOrSlug(db, c.req.param('id'));
    if (!route) {
      return c.json({ error: 'Routing flow not found.' }, 404);
    }
    return c.json(getRouteUsage(db, route.id, range as ActivityRange, nowSeconds()));
  });

  app.get('/api/routes/:id/executions', (c) => {
    if (c.get('user').role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }
    const range = (c.req.query('range') ?? '7d').trim();
    if (!VALID_METRICS_RANGES.has(range)) {
      return c.json({ error: 'Invalid range parameter. Expected one of: today, 24h, 7d, 30d.' }, 400);
    }
    const limit = Number(c.req.query('limit') ?? 25);
    const rawBefore = c.req.query('before');
    const before = rawBefore === undefined ? null : Number(rawBefore);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (before !== null && (!Number.isSafeInteger(before) || before < 1))) {
      return c.json({ error: 'Invalid pagination parameters.' }, 400);
    }
    const route = getRoutingFlowByIdOrSlug(db, c.req.param('id'));
    if (!route) {
      return c.json({ error: 'Routing flow not found.' }, 404);
    }
    return c.json(getRouteExecutions(db, route.id, range as ActivityRange, nowSeconds(), limit, before));
  });

  app.post('/api/routes', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    try {
      const route = createRoutingFlow(db, body, nowSeconds());
      writeSystemLog(
        db,
        'info',
        'system',
        `Admin created conditional routing flow "${route.virtualModelId}"`,
        {
          adminUserId: user.id,
          routeId: route.id,
          slug: route.slug,
          nodeCount: route.graph.nodes.length,
          edgeCount: route.graph.edges.length,
        },
        nowSeconds(),
      );
      return c.json({ route }, 201);
    } catch (err) {
      if (err instanceof RoutingFlowValidationError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  });

  app.put('/api/routes/:id', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let idOrSlug = c.req.param('id') ?? '';
    try {
      idOrSlug = decodeURIComponent(idOrSlug);
    } catch {
      return c.json({ error: 'Invalid route identifier encoding.' }, 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    try {
      const route = updateRoutingFlow(db, idOrSlug, body, nowSeconds());
      writeSystemLog(
        db,
        'info',
        'system',
        `Admin updated conditional routing flow "${route.virtualModelId}"`,
        {
          adminUserId: user.id,
          routeId: route.id,
          slug: route.slug,
          enabled: route.enabled,
          nodeCount: route.graph.nodes.length,
          edgeCount: route.graph.edges.length,
        },
        nowSeconds(),
      );
      return c.json({ route });
    } catch (err) {
      if (err instanceof RoutingFlowValidationError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  });

  app.delete('/api/routes/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let idOrSlug = c.req.param('id') ?? '';
    try {
      idOrSlug = decodeURIComponent(idOrSlug);
    } catch {
      return c.json({ error: 'Invalid route identifier encoding.' }, 400);
    }

    try {
      const deleted = deleteRoutingFlow(db, idOrSlug);
      writeSystemLog(
        db,
        'info',
        'system',
        `Admin deleted conditional routing flow "route/${deleted.slug}"`,
        { adminUserId: user.id, routeId: deleted.id, slug: deleted.slug },
        nowSeconds(),
      );
      return c.json({ ok: true, id: deleted.id, slug: deleted.slug });
    } catch (err) {
      if (err instanceof RoutingFlowValidationError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/routes/:id/simulate', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let idOrSlug = c.req.param('id') ?? '';
    try {
      idOrSlug = decodeURIComponent(idOrSlug);
    } catch {
      return c.json({ error: 'Invalid route identifier encoding.' }, 400);
    }

    const route = getRoutingFlowByIdOrSlug(db, idOrSlug);
    if (!route) {
      return c.json({ error: `Routing flow "${idOrSlug}" not found.` }, 404);
    }

    let body: unknown = {};
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText);
      } catch {
        return c.json({ error: 'Invalid JSON request body.' }, 400);
      }
    }

    try {
      const result = simulateRoutingFlow(route, body);
      return c.json(result);
    } catch (err) {
      if (err instanceof RoutingFlowValidationError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  });

  // --- HU-43: Encrypted Per-Account Playground Chat History (strictly isolated by user.id, no admin override) ---

  app.get('/api/playground/chats', (c) => {
    const user = c.get('user');
    const chats = listPlaygroundChats(db, masterKey, user.id);
    return c.json({ chats });
  });

  app.post('/api/playground/chats', async (c) => {
    const user = c.get('user');

    let rawBody: Record<string, unknown> = {};
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ error: 'Request body must be a JSON object.' }, 400);
        }
        rawBody = parsed as Record<string, unknown>;
      } catch {
        return c.json({ error: 'Invalid JSON request body.' }, 400);
      }
    }

    try {
      const chat = createPlaygroundChat(db, masterKey, user.id, rawBody, nowSeconds());
      return c.json({ chat }, 201);
    } catch (err) {
      if (err instanceof PlaygroundHistoryError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.on(['GET', 'PUT'], '/api/playground/chats/:id/notebook', async (c) => {
    c.header('Cache-Control', 'no-store');
    const user = c.get('user');
    const chatId = c.req.param('id');
    try {
      if (c.req.method === 'GET') {
        return c.json(loadNotebook(db, masterKey, user.id, chatId));
      }
      assertPlaygroundChatOwned(db, user.id, chatId);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON request body.' }, 400);
      }
      const { revision, notebook } = body && typeof body === 'object'
        ? body as Record<string, unknown> : {};
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
        return c.json({ error: 'Expected a notebook revision.' }, 400);
      }
      return c.json(saveNotebook(db, masterKey, user.id, chatId, revision, notebook));
    } catch (err) {
      if (err instanceof PlaygroundHistoryError || err instanceof NotebookError) return c.json({ error: err.message }, err.status);
      return c.json({ error: 'Notebook unavailable.' }, 500);
    }
  });

  app.get('/api/playground/chats/:id', (c) => {
    const user = c.get('user');
    try {
      const chatId = c.req.param('id');
      const detail = getPlaygroundChatDetail(db, masterKey, user.id, chatId);
      const summary = getContextSummary(db, masterKey, user.id, chatId)?.summary;
      const omittedMessages = db.prepare(
        'SELECT context_omitted_messages FROM playground_chats WHERE id = ? AND user_id = ?',
      ).get(chatId, user.id)?.context_omitted_messages;
      return c.json({
        ...detail,
        ...(typeof omittedMessages === 'number' && omittedMessages > 0
          ? { contextOmittedMessages: omittedMessages }
          : {}),
        ...(summary ? { contextSummary: {
          text: summary.text,
          coveredMessages: summary.coveredMessages,
        } } : {}),
      });
    } catch (err) {
      if (err instanceof PlaygroundHistoryError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.patch('/api/playground/chats/:id', async (c) => {
    const user = c.get('user');

    let rawBody: Record<string, unknown>;
    try {
      const parsed = (await c.req.json()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: 'Request body must be a JSON object.' }, 400);
      }
      rawBody = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    try {
      const chat = updatePlaygroundChat(
        db,
        masterKey,
        user.id,
        c.req.param('id'),
        rawBody,
        nowSeconds(),
      );
      return c.json({ chat });
    } catch (err) {
      if (err instanceof PlaygroundHistoryError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/playground/chats/:id/messages', async (c) => {
    const user = c.get('user');

    let rawBody: Record<string, unknown>;
    try {
      const parsed = (await c.req.json()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: 'Request body must be a JSON object.' }, 400);
      }
      rawBody = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    try {
      const result = appendPlaygroundMessages(
        db,
        masterKey,
        user.id,
        c.req.param('id'),
        rawBody,
        nowSeconds(),
      );
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof PlaygroundHistoryError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete('/api/playground/chats/:id', (c) => {
    const user = c.get('user');
    try {
      deletePlaygroundChat(db, user.id, c.req.param('id'));
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof PlaygroundHistoryError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete('/api/playground/chats', (c) => {
    const user = c.get('user');
    const result = clearPlaygroundChats(db, user.id);
    return c.json(result);
  });

  // --- Phase 8: Users, Single-Use Invitations & Encrypted .bifrost.enc Backups (HU-04, HU-05, HU-25, HU-25b) ---

  app.get('/api/users', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    return c.json({ users: listUsers(db, nowSeconds()) });
  });

  app.patch('/api/users/:id', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    try {
      const updated = updateManagedUser(
        db,
        user.id,
        c.req.param('id'),
        body,
        nowSeconds(),
      );
      return c.json({ user: updated });
    } catch (err) {
      if (err instanceof UserHttpError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete('/api/users/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    try {
      deleteManagedUser(db, user.id, c.req.param('id'), nowSeconds());
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof UserHttpError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.get('/api/invitations', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    return c.json({ invitations: listInvitations(db, nowSeconds()) });
  });

  app.post('/api/invitations', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const requestOrigin = resolveEffectiveOrigin(c, isTrustProxy());

    try {
      const created = createInvitation(
        db,
        user.id,
        body,
        requestOrigin,
        nowSeconds(),
      );
      return c.json(created, 201);
    } catch (err) {
      if (err instanceof UserHttpError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete('/api/invitations/:id', (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    try {
      deleteInvitation(db, user.id, c.req.param('id'), nowSeconds());
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof UserHttpError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/invitations/:token/accept', async (c) => {
    const clientIp = resolveEffectiveClientIp(c, isTrustProxy());
    const inviteIpKey = `invite:ip:${clientIp}`;
    if (rateLimitEnabled) {
      const ipCheck = authRateLimiter.check(inviteIpKey, inviteAcceptMaxAttempts);
      if (!ipCheck.allowed) {
        return c.json(
          { error: 'Too many invitation attempts. Please try again later.' },
          429,
          { 'Retry-After': String(ipCheck.retryAfterSec) },
        );
      }
    }

    let rawToken = c.req.param('token') ?? '';
    try {
      rawToken = decodeURIComponent(rawToken);
    } catch {
      if (rateLimitEnabled) {
        authRateLimiter.record(inviteIpKey);
      }
      return c.json({ error: 'Malformed invitation token.' }, 400);
    }

    const inviteTokenKey = rawToken.trim()
      ? `invite:token:${sha256Hex(rawToken.trim())}`
      : null;
    if (rateLimitEnabled && inviteTokenKey) {
      const tokenCheck = authRateLimiter.check(inviteTokenKey, inviteAcceptMaxAttempts);
      if (!tokenCheck.allowed) {
        return c.json(
          { error: 'Too many invitation attempts. Please try again later.' },
          429,
          { 'Retry-After': String(tokenCheck.retryAfterSec) },
        );
      }
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      if (rateLimitEnabled) {
        authRateLimiter.record(inviteIpKey);
        if (inviteTokenKey) authRateLimiter.record(inviteTokenKey);
      }
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    try {
      const accepted = await acceptInvitation(
        db,
        rawToken,
        body,
        SESSION_TTL_SECONDS,
        nowSeconds(),
      );

      if (rateLimitEnabled && inviteTokenKey) {
        authRateLimiter.clear(inviteTokenKey);
      }

      setCookie(c, SESSION_COOKIE_NAME, accepted.sessionToken, {
        httpOnly: true,
        sameSite: 'Lax',
        secure: shouldUseSecureCookie(c),
        path: '/',
        maxAge: SESSION_TTL_SECONDS,
      });

      return c.json({ user: accepted.user }, 201);
    } catch (err) {
      if (err instanceof UserHttpError) {
        if (rateLimitEnabled) {
          authRateLimiter.record(inviteIpKey);
          if (inviteTokenKey) authRateLimiter.record(inviteTokenKey);
        }
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/backup/export', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    // BF-07 (backward-compatible): if adminPassword is supplied, verify it before exporting secrets
    if (body.adminPassword !== undefined) {
      if (typeof body.adminPassword !== 'string' || body.adminPassword.length === 0) {
        return c.json({ error: 'Invalid administrator password.' }, 401);
      }
      const adminRow = db
        .prepare(`SELECT password_hash FROM users WHERE id = ?`)
        .get(user.id) as { password_hash: string } | undefined;
      if (!adminRow || !(await verifyPassword(body.adminPassword, adminRow.password_hash))) {
        return c.json({ error: 'Invalid administrator password.' }, 401);
      }
    }

    try {
      const envelope = await exportEncryptedBackup({
        db,
        masterKey,
        password: typeof body.password === 'string' ? body.password : '',
        actingUserId: user.id,
        includeProvidersAndConfig:
          typeof body.includeProvidersAndConfig === 'boolean'
            ? body.includeProvidersAndConfig
            : true,
        includeProviderKeys:
          typeof body.includeProviderKeys === 'boolean'
            ? body.includeProviderKeys
            : true,
        includeUsersAndQuotas:
          typeof body.includeUsersAndQuotas === 'boolean'
            ? body.includeUsersAndQuotas
            : true,
        includeNodes:
          typeof body.includeNodes === 'boolean' ? body.includeNodes : true,
        includeTelemetry:
          typeof body.includeTelemetry === 'boolean' ? body.includeTelemetry : false,
        includeUsageLogs:
          typeof body.includeUsageLogs === 'boolean' ? body.includeUsageLogs : undefined,
        includeSystemLogs:
          typeof body.includeSystemLogs === 'boolean'
            ? body.includeSystemLogs
            : undefined,
        includeCache:
          typeof body.includeCache === 'boolean' ? body.includeCache : false,
        nowSec: nowSeconds(),
      });

      const dateSlug = new Date(now()).toISOString().slice(0, 10);
      return c.body(new Uint8Array(envelope), 200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="bifrost-backup-${dateSlug}.bifrost.enc"`,
        'Cache-Control': 'no-store',
      });
    } catch (err) {
      if (err instanceof BackupValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post('/api/backup/import', async (c) => {
    const user = c.get('user');
    if (user.role !== 'admin') {
      return c.json({ error: 'Administrator privileges required.' }, 403);
    }

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    let password = '';
    let envelope: Buffer;

    try {
      if (contentType.includes('multipart/form-data')) {
        const formData = await c.req.formData();
        const rawPassword = formData.get('password');
        password = typeof rawPassword === 'string' ? rawPassword : '';

        const fileEntry = formData.get('file');
        if (!fileEntry || typeof fileEntry === 'string') {
          return c.json(
            { error: 'Missing binary backup file ("file") in multipart form data.' },
            400,
          );
        }
        const blob = fileEntry as Blob;
        const maxCap = (options.maxBackupUncompressedBytes ?? 50 * 1024 * 1024) + 1024;
        if (blob.size > maxCap) {
          return c.json(
            { error: `Backup file exceeds maximum allowed size (${maxCap} bytes).` },
            400,
          );
        }
        envelope = Buffer.from(await blob.arrayBuffer());
      } else {
        let body: Record<string, unknown>;
        try {
          body = (await c.req.json()) as Record<string, unknown>;
        } catch {
          return c.json({ error: 'Invalid backup import request body.' }, 400);
        }
        password = typeof body.password === 'string' ? body.password : '';
        const rawB64 =
          typeof body.fileBase64 === 'string'
            ? body.fileBase64
            : typeof body.data === 'string'
              ? body.data
              : '';
        if (!rawB64) {
          return c.json(
            { error: 'Missing "fileBase64" or multipart "file" payload.' },
            400,
          );
        }
        const strippedB64 = rawB64.trim().replace(/^data:[^;]+;base64,/i, '');
        const maxCap = (options.maxBackupUncompressedBytes ?? 50 * 1024 * 1024) + 1024;
        const maxBase64Chars = Math.ceil(maxCap / 3) * 4;
        if (strippedB64.length > maxBase64Chars) {
          return c.json(
            { error: `Backup file exceeds maximum allowed size (${maxCap} bytes).` },
            400,
          );
        }
        if (!/^[A-Za-z0-9+/_=-]+$/.test(strippedB64)) {
          return c.json({ error: 'Corrupted BIFROST1 base64 backup payload.' }, 400);
        }
        envelope = Buffer.from(strippedB64, 'base64');
      }

      const result = await importEncryptedBackup({
        db,
        masterKey,
        envelope,
        password,
        schemasDir: resolvedSchemasDir,
        actingUserId: user.id,
        actingSessionId: c.get('sessionId'),
        maxUncompressedBytes: options.maxBackupUncompressedBytes,
        nowSec: nowSeconds(),
      });

      return c.json(result);
    } catch (err) {
      if (err instanceof BackupValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.all('/api/*', (c) => {
    return c.json({ error: 'Not Found' }, 404);
  });

  // --- OpenAI-Compatible API /v1/* (HU-03b, HU-09, HU-10, HU-17) ---

  app.use('/v1/*', async (c, next) => {
    const authHeader = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(sk-bf-\S+)$/i.exec(authHeader.trim());
    if (!match) {
      return c.json(
        openAiError(
          'Missing or invalid Authorization header. Expected "Bearer sk-bf-...".',
          'invalid_request_error',
          'invalid_api_key',
        ),
        401,
      );
    }

    const rawKey = match[1]!;
    const keyHash = sha256Hex(rawKey);

    const row = db
      .prepare(
        `SELECT k.id AS key_id, k.expires_at,
                u.id, u.username, u.role, u.daily_token_limit, u.quota_reset_mode, u.created_at
         FROM internal_api_keys k
         JOIN users u ON u.id = k.user_id
         WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
      )
      .get(keyHash) as Record<string, unknown> | undefined;

    if (!row) {
      return c.json(
        openAiError(
          'Invalid or revoked API key.',
          'invalid_request_error',
          'invalid_api_key',
        ),
        401,
      );
    }

    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);
    if (
      row.expires_at !== null &&
      row.expires_at !== undefined &&
      Number(row.expires_at) <= nowSec
    ) {
      return c.json(
        openAiError(
          'API key has expired.',
          'invalid_request_error',
          'expired_api_key',
        ),
        401,
      );
    }

    const keyId = String(row.key_id);
    const user = mapUserRow(row);

    db.prepare(`UPDATE internal_api_keys SET last_used_at = ? WHERE id = ?`).run(nowSec, keyId);

    // Server-side UTC quota check (100% anchored to server UTC clock; ignores client headers)
    const quotaCheck = checkUserDailyQuotaUtc(db, user.id, nowMs);
    if (quotaCheck.exceeded) {
      return quotaCheck.response;
    }

    c.set('user', user);
    c.set('apiKeyId', keyId);
    return next();
  });

  app.get('/v1/models', (c) => {
    const user = c.get('user');

    const rows =
      user.role === 'admin'
        ? (db
            .prepare(
              `SELECT m.full_id, m.provider_id, m.first_seen_at, m.upstream_created_at
               FROM models m
               JOIN providers p ON p.id = m.provider_id
               WHERE m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1
               ORDER BY m.full_id ASC`,
            )
            .all() as Array<Record<string, unknown>>)
        : (db
            .prepare(
              `SELECT DISTINCT m.full_id, m.provider_id, m.first_seen_at, m.upstream_created_at
               FROM models m
               JOIN providers p ON p.id = m.provider_id
               JOIN user_model_access uma
                 ON uma.user_id = ?
                AND (uma.model_full_id = m.full_id OR uma.model_full_id = '*' OR uma.model_full_id = m.provider_id || '/*')
               WHERE m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1
               ORDER BY m.full_id ASC`,
            )
            .all(user.id) as Array<Record<string, unknown>>);

    const data = rows
      .filter((m) => !isProviderOrAllKeysDraining(String(m.provider_id)))
      .map((m) => {
        const upTs =
          m.upstream_created_at !== null && m.upstream_created_at !== undefined
            ? Number(m.upstream_created_at)
            : null;
        return {
          id: String(m.full_id),
          object: 'model' as const,
          created:
            upTs !== null && Number.isFinite(upTs) && upTs >= MIN_VALID_MODEL_TIMESTAMP_SEC
              ? upTs
              : Number(m.first_seen_at),
          owned_by: String(m.provider_id),
        };
      });

    const enabledRoutes = listRoutingFlows(db, { enabledOnly: true }).filter((flow) =>
      user.role === 'admin'
        ? true
        : isGuestModelAllowed(user.id, flow.virtualModelId, 'route'),
    );
    const routeData = enabledRoutes.map((flow) => ({
      id: flow.virtualModelId,
      object: 'model' as const,
      created: flow.createdAt,
      owned_by: 'bifrost-route',
    }));

    return c.json({
      object: 'list',
      data: [...data, ...routeData],
    });
  });

  app.post('/v1/chat/completions', async (c) => {
    const user = c.get('user');

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(
        openAiError(
          'Malformed JSON request body.',
          'invalid_request_error',
          'invalid_json',
        ),
        400,
      );
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    if (!requestedModel) {
      return c.json(
        openAiError(
          'Missing required parameter: "model".',
          'invalid_request_error',
          'missing_model',
          'model',
        ),
        400,
      );
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return c.json(
        openAiError(
          'Missing or empty required parameter: "messages".',
          'invalid_request_error',
          'invalid_messages',
          'messages',
        ),
        400,
      );
    }

    if (isVirtualRouteModelId(requestedModel)) {
      return executeRoutedChatCompletions({
        db,
        masterKey,
        registry,
        fetchImpl,
        allowLocalhost: effectiveAllowLocalhostUpstreams,
        dnsLookup,
        upstreamTls: options.upstreamTls,
        now,
        userId: user.id,
        userRole: user.role,
        internalApiKeyId: c.get('apiKeyId') ?? null,
        requestedModel,
        requestBody: body,
        signal: c.req.raw.signal,
        isGuestModelAllowed,
        isProviderOrAllKeysDraining,
      });
    }

    if (user.role === 'guest' && !isGuestModelAllowed(user.id, requestedModel)) {
      return c.json(
        openAiError(
          `You do not have access to model "${requestedModel}".`,
          'permission_error',
          'model_not_allowed',
          'model',
        ),
        403,
      );
    }

    const modelRow = db
      .prepare(
        `SELECT m.full_id, m.model_id, m.provider_id
         FROM models m
         JOIN providers p ON p.id = m.provider_id
         WHERE m.full_id = ? AND m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1`,
      )
      .get(requestedModel) as
      | { full_id: string; model_id: string; provider_id: string }
      | undefined;

    if (!modelRow || isProviderOrAllKeysDraining(modelRow.provider_id)) {
      return c.json(
        openAiError(
          `No active provider or model is configured for "${requestedModel}" yet.`,
          'invalid_request_error',
          'model_not_found',
          'model',
        ),
        404,
      );
    }

    const providerRow = db
      .prepare(`SELECT * FROM providers WHERE id = ? AND enabled = 1`)
      .get(modelRow.provider_id) as Record<string, unknown> | undefined;

    if (!providerRow) {
      return c.json(
        openAiError(
          `Provider "${modelRow.provider_id}" is not enabled.`,
          'service_unavailable',
          'provider_unavailable',
        ),
        503,
      );
    }

    return executeChatCompletions({
      db,
      masterKey,
      registry,
      fetchImpl,
      allowLocalhost: effectiveAllowLocalhostUpstreams,
      dnsLookup,
      upstreamTls: options.upstreamTls,
      now,
      userId: user.id,
      internalApiKeyId: c.get('apiKeyId') ?? null,
      modelFullId: modelRow.full_id,
      modelId: modelRow.model_id,
      providerRow,
      requestBody: body,
      signal: c.req.raw.signal,
    });
  });

  app.post('/v1/embeddings', async (c) => {
    const user = c.get('user');

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(
        openAiError(
          'Malformed JSON request body.',
          'invalid_request_error',
          'invalid_json',
        ),
        400,
      );
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    if (!requestedModel) {
      return c.json(
        openAiError(
          'Missing required parameter: "model".',
          'invalid_request_error',
          'missing_model',
          'model',
        ),
        400,
      );
    }

    const rawInput = body.input;
    const validInput =
      (typeof rawInput === 'string' && rawInput.length > 0) ||
      (Array.isArray(rawInput) && rawInput.length > 0);
    if (!validInput) {
      return c.json(
        openAiError(
          'Missing or empty required parameter: "input".',
          'invalid_request_error',
          'invalid_input',
          'input',
        ),
        400,
      );
    }

    if (user.role === 'guest' && !isGuestModelAllowed(user.id, requestedModel)) {
      return c.json(
        openAiError(
          `You do not have access to model "${requestedModel}".`,
          'permission_error',
          'model_not_allowed',
          'model',
        ),
        403,
      );
    }

    const modelRow = db
      .prepare(
        `SELECT m.full_id, m.model_id, m.provider_id
         FROM models m
         JOIN providers p ON p.id = m.provider_id
         WHERE m.full_id = ? AND m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1`,
      )
      .get(requestedModel) as
      | { full_id: string; model_id: string; provider_id: string }
      | undefined;

    if (!modelRow || isProviderOrAllKeysDraining(modelRow.provider_id)) {
      return c.json(
        openAiError(
          `No active provider or model is configured for "${requestedModel}" yet.`,
          'invalid_request_error',
          'model_not_found',
          'model',
        ),
        404,
      );
    }

    const providerRow = db
      .prepare(`SELECT * FROM providers WHERE id = ? AND enabled = 1`)
      .get(modelRow.provider_id) as Record<string, unknown> | undefined;

    if (!providerRow) {
      return c.json(
        openAiError(
          `Provider "${modelRow.provider_id}" is not enabled.`,
          'service_unavailable',
          'provider_unavailable',
        ),
        503,
      );
    }

    return executeEmbeddings({
      db,
      masterKey,
      registry,
      fetchImpl,
      allowLocalhost: effectiveAllowLocalhostUpstreams,
      dnsLookup,
      upstreamTls: options.upstreamTls,
      now,
      userId: user.id,
      internalApiKeyId: c.get('apiKeyId') ?? null,
      modelFullId: modelRow.full_id,
      modelId: modelRow.model_id,
      providerRow,
      requestBody: body,
      signal: c.req.raw.signal,
    });
  });

  app.all('/v1/*', (c) => {
    return c.json(
      openAiError(
        `Unknown OpenAI API endpoint: ${c.req.method} ${c.req.path}`,
        'invalid_request_error',
        'unknown_endpoint',
      ),
      404,
    );
  });

  // --- Egress Node One-Command Installer Script (HU-11) ---

  app.get('/install-node.sh', (c) => {
    const candidateScript = path.resolve(import.meta.dirname, '../../nodes/install-node.sh');
    if (fs.existsSync(candidateScript) && fs.statSync(candidateScript).isFile()) {
      const script = fs.readFileSync(candidateScript, 'utf8');
      return c.body(script, 200, { 'Content-Type': 'text/x-shellscript; charset=utf-8' });
    }
    return c.json({ error: 'Node installer script not found on this server.' }, 404);
  });

  // --- Static SPA serving from panel/dist ---

  app.get('*', (c) => {
    if (!fs.existsSync(resolvedPanelDistDir)) {
      return c.json({ error: 'Not Found' }, 404);
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(c.req.path);
    } catch {
      return c.text('Bad Request', 400);
    }

    const relativeReqPath = decodedPath.replace(/^\/+/, '');
    if (relativeReqPath) {
      const candidatePath = path.resolve(resolvedPanelDistDir, relativeReqPath);
      if (
        candidatePath.startsWith(resolvedPanelDistDir + path.sep) &&
        fs.existsSync(candidatePath)
      ) {
        const stat = fs.statSync(candidatePath);
        if (stat.isFile()) {
          const ext = path.extname(candidatePath).toLowerCase();
          const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
          const body = fs.readFileSync(candidatePath);
          const headers: Record<string, string> = { 'Content-Type': contentType };
          if (decodedPath === '/sw.js') {
            headers['Service-Worker-Allowed'] = '/';
            headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
          }
          return c.body(body, 200, headers);
        }
      }

      if (decodedPath.startsWith('/assets/') || decodedPath.startsWith('/icons/')) {
        return c.json({ error: 'Asset not found' }, 404, {
          'Cache-Control': 'no-store',
        });
      }
    }

    const indexHtmlPath = path.join(resolvedPanelDistDir, 'index.html');
    if (fs.existsSync(indexHtmlPath) && fs.statSync(indexHtmlPath).isFile()) {
      const html = fs.readFileSync(indexHtmlPath);
      return c.body(html, 200, { 'Content-Type': 'text/html; charset=utf-8' });
    }

    return c.json({ error: 'Not Found' }, 404);
  });

  return app;
}
