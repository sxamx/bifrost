import type { DatabaseSync } from 'node:sqlite';
import type { ProviderRateLimitWindow } from '../schema.js';
import {
  type ProviderAdaptiveQuota,
  type QuotaConfidence,
  type QuotaUnit,
  computeAdaptiveFreeQuotas,
} from './adaptive-quota.js';
import { formatIsoUtc, formatUtcDate, round2 } from './stats.js';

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

export interface EvaluateCalibrationStatusInput {
  predictedLimit: number | null;
  actualUsed: number;
  allKeysExhausted: boolean;
  exhaustedUsed?: number | null;
  tolerancePct?: number;
}

export interface RecordQuotaCalibrationOptions {
  providerId: string;
  nowSec: number;
  exhaustedAllKeys?: boolean;
}

export interface GetQuotaCalibrationReportOptions {
  nowSec: number;
  providerId?: string;
  granularity?: QuotaCalibrationGranularity;
  range?: QuotaCalibrationRange;
  tolerancePct?: number;
}

const DEFAULT_TOLERANCE_PCT = 10;
const MAX_HOURLY_BUCKETS = 168;

export function truncateToBucketStart(
  nowSec: number,
  granularity: QuotaCalibrationGranularity,
): number {
  const safeNow = Number.isFinite(nowSec) ? Math.floor(nowSec) : 0;
  const step = granularity === 'hour' ? 3600 : 86400;
  return Math.floor(safeNow / step) * step;
}

function computeToleranceMargin(predictedLimit: number, tolerancePct: number): number {
  const safeTolPct =
    Number.isFinite(tolerancePct) && tolerancePct >= 0 ? tolerancePct : DEFAULT_TOLERANCE_PCT;
  return Math.max(2, Math.round(predictedLimit * (safeTolPct / 100)));
}

export function evaluateCalibrationBucketStatus(
  input: EvaluateCalibrationStatusInput,
): QuotaCalibrationStatus {
  const {
    predictedLimit,
    actualUsed,
    allKeysExhausted,
    exhaustedUsed = null,
    tolerancePct = DEFAULT_TOLERANCE_PCT,
  } = input;

  if (predictedLimit === null || !Number.isFinite(predictedLimit) || predictedLimit <= 0) {
    return 'neutral';
  }

  const safeActual = Number.isFinite(actualUsed) ? actualUsed : 0;
  const tol = computeToleranceMargin(predictedLimit, tolerancePct);

  // Overshoot: actual usage exceeded the predicted ceiling beyond tolerance
  if (safeActual > predictedLimit + tol) {
    return 'red';
  }

  if (allKeysExhausted) {
    const effectiveExhausted =
      exhaustedUsed !== null && exhaustedUsed !== undefined && Number.isFinite(exhaustedUsed)
        ? exhaustedUsed
        : safeActual;

    // Premature exhaustion (or out-of-band exhausted marker)
    if (effectiveExhausted < predictedLimit - tol || effectiveExhausted > predictedLimit + tol) {
      return 'red';
    }

    // Verified hit: all keys exhausted and both exhaustion point and final usage are within tolerance
    if (
      effectiveExhausted >= predictedLimit - tol &&
      effectiveExhausted <= predictedLimit + tol &&
      safeActual >= predictedLimit - tol &&
      safeActual <= predictedLimit + tol
    ) {
      return 'green';
    }
  }

  return 'neutral';
}

function queryBucketActualUsage(
  db: DatabaseSync,
  providerId: string,
  unit: QuotaUnit,
  bucketStart: number,
  bucketEndInclusive: number,
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(prompt_tokens + completion_tokens + reasoning_tokens), 0) AS used_tokens,
              COUNT(*) AS used_requests
       FROM usage_logs
       WHERE provider_id = ?
         AND status IN ('ok', 'resumed')
         AND created_at >= ?
         AND created_at <= ?`,
    )
    .get(providerId, bucketStart, bucketEndInclusive) as
    | { used_tokens: number | bigint; used_requests: number | bigint }
    | undefined;

  if (!row) return 0;
  return unit === 'tokens' ? Number(row.used_tokens ?? 0) : Number(row.used_requests ?? 0);
}

function verifySustainedAllKeysExhausted(
  db: DatabaseSync,
  providerId: string,
  nowSec: number,
): boolean {
  const usableKeys = db
    .prepare(
      `SELECT pk.id, pk.status, pk.ratelimit_reset_at
       FROM provider_keys pk
       LEFT JOIN nodes n ON n.id = pk.node_id
       WHERE pk.provider_id = ?
         AND pk.status IN ('active', 'rate_limited')
         AND (pk.node_id IS NULL OR n.status = 'online')`,
    )
    .all(providerId) as Array<{
    id: string;
    status: string;
    ratelimit_reset_at: number | bigint | null;
  }>;

  if (usableKeys.length === 0) {
    return false;
  }

  // Parse recent sustained 'quota' 429 events (ignoring short RPM 'burst' events)
  const quotaEventKeyIds = new Set<string>();
  let hasUnattributedQuotaEvent = false;
  const rlCacheRow = db
    .prepare(`SELECT payload_json FROM external_cache WHERE cache_key = ?`)
    .get(`adaptive_rl:${providerId}`) as { payload_json: string } | undefined;

  if (rlCacheRow?.payload_json) {
    try {
      const parsed = JSON.parse(rlCacheRow.payload_json) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const e = item as Record<string, unknown>;
          const createdAt = Number(e.createdAt ?? 0);
          if (!Number.isFinite(createdAt) || createdAt < nowSec - 600 || createdAt > nowSec) {
            continue;
          }
          if (e.kind !== 'quota') {
            continue;
          }
          const keyId =
            typeof e.keyId === 'string' && e.keyId.length > 0
              ? e.keyId
              : typeof e.providerKeyId === 'string' && e.providerKeyId.length > 0
                ? e.providerKeyId
                : null;
          if (keyId) {
            quotaEventKeyIds.add(keyId);
          } else {
            hasUnattributedQuotaEvent = true;
          }
        }
      }
    } catch {
      // Ignore malformed adaptive_rl cache
    }
  }

  for (const key of usableKeys) {
    // Any active key or expired cooldown means the provider is NOT exhausted
    if (key.status !== 'rate_limited') {
      return false;
    }
    const resetAt =
      key.ratelimit_reset_at !== null && key.ratelimit_reset_at !== undefined
        ? Number(key.ratelimit_reset_at)
        : null;
    if (resetAt !== null && Number.isFinite(resetAt) && resetAt <= nowSec) {
      return false;
    }

    // Require sustained quota exhaustion per key (long reset > 120s OR explicit 'quota' 429 event);
    // short RPM bursts (<= 120s) and transient 5xx/network backoffs must NOT seal all_keys_exhausted.
    const hasLongReset = resetAt !== null && Number.isFinite(resetAt) && resetAt > nowSec + 120;
    const hasQuotaEvent = hasUnattributedQuotaEvent || quotaEventKeyIds.has(key.id);
    if (!hasLongReset && !hasQuotaEvent) {
      return false;
    }
  }

  return true;
}

function recordProviderCalibrationSnapshot(
  db: DatabaseSync,
  provQuota: ProviderAdaptiveQuota,
  nowSec: number,
  exhaustedAllKeys: boolean,
  preventInferredInsertFreeze = false,
): void {
  const safeNowSec = Number.isFinite(nowSec) ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);

  for (const granularity of ['hour', 'day'] as const) {
    const bucketStart = truncateToBucketStart(safeNowSec, granularity);
    const bucketWidth = granularity === 'hour' ? 3600 : 86400;
    const bucketEndInclusive = Math.min(safeNowSec, bucketStart + bucketWidth - 1);
    const actualUsed = queryBucketActualUsage(
      db,
      provQuota.providerId,
      provQuota.unit,
      bucketStart,
      bucketEndInclusive,
    );

    const predictedForGranularity =
      provQuota.activeWindow === granularity && provQuota.effectiveLimit !== null
        ? Math.max(0, Math.round(provQuota.effectiveLimit))
        : null;

    // Prevent hindsight bias: when called from a 429 exhaustion path and effectiveLimit
    // is derived from or lowered by 429 inference (even when Retry-After/ratelimit_remaining=0
    // marks confidence as 'header_exact'), never freeze that brand-new inferred ceiling as
    // predicted_limit on INSERT or UPDATE.
    const effectiveLimitFromInference =
      provQuota.confidence === 'inferred' ||
      provQuota.adaptiveAdjusted ||
      (provQuota.inferredLimit !== null &&
        provQuota.effectiveLimit !== null &&
        (provQuota.configuredLimit === null ||
          provQuota.effectiveLimit < provQuota.configuredLimit));
    const avoidInferredFreeze = preventInferredInsertFreeze && effectiveLimitFromInference;
    const insertPredictedLimit = avoidInferredFreeze ? null : predictedForGranularity;
    const freezeExpr = avoidInferredFreeze
      ? 'quota_calibration_snapshots.predicted_limit'
      : 'COALESCE(quota_calibration_snapshots.predicted_limit, excluded.predicted_limit)';

    if (exhaustedAllKeys) {
      db.prepare(
        `INSERT INTO quota_calibration_snapshots (
           provider_id, granularity, bucket_start, unit,
           predicted_limit, latest_predicted_limit, confidence, usable_keys_count,
           actual_used, all_keys_exhausted, exhausted_at, exhausted_used, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(provider_id, granularity, bucket_start) DO UPDATE SET
           unit = excluded.unit,
           predicted_limit = CASE
             WHEN quota_calibration_snapshots.all_keys_exhausted = 1
               THEN quota_calibration_snapshots.predicted_limit
             ELSE ${freezeExpr}
           END,
           latest_predicted_limit = excluded.latest_predicted_limit,
           confidence = excluded.confidence,
           usable_keys_count = excluded.usable_keys_count,
           actual_used = MAX(quota_calibration_snapshots.actual_used, excluded.actual_used),
           all_keys_exhausted = 1,
           exhausted_at = COALESCE(quota_calibration_snapshots.exhausted_at, excluded.exhausted_at),
           exhausted_used = COALESCE(
             quota_calibration_snapshots.exhausted_used,
             MAX(quota_calibration_snapshots.actual_used, excluded.exhausted_used)
           ),
           updated_at = MAX(quota_calibration_snapshots.updated_at, excluded.updated_at)`,
      ).run(
        provQuota.providerId,
        granularity,
        bucketStart,
        provQuota.unit,
        insertPredictedLimit,
        predictedForGranularity,
        provQuota.confidence,
        provQuota.usableKeysCount,
        actualUsed,
        safeNowSec,
        actualUsed,
        safeNowSec,
      );
    } else {
      db.prepare(
        `INSERT INTO quota_calibration_snapshots (
           provider_id, granularity, bucket_start, unit,
           predicted_limit, latest_predicted_limit, confidence, usable_keys_count,
           actual_used, all_keys_exhausted, exhausted_at, exhausted_used, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)
         ON CONFLICT(provider_id, granularity, bucket_start) DO UPDATE SET
           unit = excluded.unit,
           predicted_limit = CASE
             WHEN quota_calibration_snapshots.all_keys_exhausted = 1
               THEN quota_calibration_snapshots.predicted_limit
             ELSE ${freezeExpr}
           END,
           latest_predicted_limit = excluded.latest_predicted_limit,
           confidence = excluded.confidence,
           usable_keys_count = excluded.usable_keys_count,
           actual_used = MAX(quota_calibration_snapshots.actual_used, excluded.actual_used),
           updated_at = MAX(quota_calibration_snapshots.updated_at, excluded.updated_at)`,
      ).run(
        provQuota.providerId,
        granularity,
        bucketStart,
        provQuota.unit,
        insertPredictedLimit,
        predictedForGranularity,
        provQuota.confidence,
        provQuota.usableKeysCount,
        actualUsed,
        safeNowSec,
      );
    }
  }
}

export function recordQuotaCalibrationObservation(
  db: DatabaseSync,
  options: RecordQuotaCalibrationOptions,
): void {
  try {
    const providerId = options.providerId?.trim();
    if (!providerId) return;
    const nowSec = Number.isFinite(options.nowSec)
      ? Math.floor(options.nowSec)
      : Math.floor(Date.now() / 1000);
    const adaptive = computeAdaptiveFreeQuotas(db, nowSec);
    const provQuota = adaptive.providers.find((p) => p.providerId === providerId);
    if (!provQuota) return;

    const requestedExhausted = Boolean(options.exhaustedAllKeys);
    const verifiedExhausted =
      requestedExhausted && verifySustainedAllKeysExhausted(db, providerId, nowSec);

    recordProviderCalibrationSnapshot(
      db,
      provQuota,
      nowSec,
      verifiedExhausted,
      requestedExhausted,
    );
  } catch {
    // Fail-safe: never interfere with request routing or surface SQLITE_BUSY errors
  }
}

interface SnapshotRow {
  provider_id: string;
  granularity: string;
  bucket_start: number | bigint;
  unit: string;
  predicted_limit: number | bigint | null;
  latest_predicted_limit: number | bigint | null;
  confidence: string;
  usable_keys_count: number | bigint;
  actual_used: number | bigint;
  all_keys_exhausted: number | bigint;
  exhausted_at: number | bigint | null;
  exhausted_used: number | bigint | null;
  updated_at: number | bigint;
}

function normalizeUnit(raw: string): QuotaUnit {
  if (raw === 'requests' || raw === 'tokens' || raw === 'none') {
    return raw;
  }
  return 'requests';
}

function normalizeConfidence(raw: string): QuotaConfidence {
  if (raw === 'header_exact' || raw === 'configured' || raw === 'inferred') {
    return raw;
  }
  return 'inferred';
}

function summarizeBuckets(buckets: readonly QuotaCalibrationBucket[]): QuotaCalibrationSummary {
  let greenCount = 0;
  let redCount = 0;
  let neutralCount = 0;
  let absErrorSum = 0;
  let absErrorCount = 0;

  for (const b of buckets) {
    if (b.status === 'green') {
      greenCount += 1;
    } else if (b.status === 'red') {
      redCount += 1;
    } else {
      neutralCount += 1;
    }

    if ((b.status === 'green' || b.status === 'red') && b.deltaPct !== null) {
      absErrorSum += Math.abs(b.deltaPct);
      absErrorCount += 1;
    }
  }

  const totalBuckets = greenCount + redCount + neutralCount;
  const evaluatedBuckets = greenCount + redCount;
  const accuracyPct =
    evaluatedBuckets > 0 ? round2((greenCount / evaluatedBuckets) * 100) : null;
  const meanAbsErrorPct =
    absErrorCount > 0 ? round2(absErrorSum / absErrorCount) : null;

  return {
    totalBuckets,
    evaluatedBuckets,
    greenCount,
    redCount,
    neutralCount,
    accuracyPct,
    meanAbsErrorPct,
  };
}

function resolveBucketCount(
  granularity: QuotaCalibrationGranularity,
  range: QuotaCalibrationRange,
): number {
  if (granularity === 'hour') {
    if (range === '24h') return 24;
    return MAX_HOURLY_BUCKETS; // 7d and 30d both cap at 168 hours
  }
  if (range === '24h') return 2;
  if (range === '30d') return 30;
  return 7;
}

function formatBucketLabel(
  bucketStart: number,
  granularity: QuotaCalibrationGranularity,
): string {
  if (granularity === 'day') {
    return formatUtcDate(bucketStart);
  }
  return `${formatIsoUtc(bucketStart).slice(0, 16)}Z`;
}

export function getQuotaCalibrationReport(
  db: DatabaseSync,
  options: GetQuotaCalibrationReportOptions,
): QuotaCalibrationReport {
  const nowSec = Number.isFinite(options.nowSec)
    ? Math.floor(options.nowSec)
    : Math.floor(Date.now() / 1000);
  const granularity: QuotaCalibrationGranularity = options.granularity ?? 'day';
  const range: QuotaCalibrationRange =
    options.range ?? (granularity === 'hour' ? '24h' : '7d');
  const tolerancePct =
    typeof options.tolerancePct === 'number' &&
    Number.isFinite(options.tolerancePct) &&
    options.tolerancePct >= 0
      ? options.tolerancePct
      : DEFAULT_TOLERANCE_PCT;
  const providerFilter = options.providerId?.trim() || undefined;

  // 1. Live-sync current buckets for enabled providers (fail-safe)
  let adaptiveProviders: ProviderAdaptiveQuota[] = [];
  try {
    const adaptive = computeAdaptiveFreeQuotas(db, nowSec);
    adaptiveProviders = providerFilter
      ? adaptive.providers.filter((p) => p.providerId === providerFilter)
      : adaptive.providers;

    for (const provQuota of adaptiveProviders) {
      try {
        recordProviderCalibrationSnapshot(db, provQuota, nowSec, false);
      } catch {
        // Fail-safe: do not block report generation on write failure
      }
    }
  } catch {
    adaptiveProviders = [];
  }

  // 2. Query snapshots within the requested window
  const bucketStep = granularity === 'hour' ? 3600 : 86400;
  const bucketCount = resolveBucketCount(granularity, range);
  const currentBucketStart = truncateToBucketStart(nowSec, granularity);
  const minBucketStart = currentBucketStart - (bucketCount - 1) * bucketStep;

  const rows = (
    providerFilter
      ? db
          .prepare(
            `SELECT provider_id, granularity, bucket_start, unit,
                    predicted_limit, latest_predicted_limit, confidence, usable_keys_count,
                    actual_used, all_keys_exhausted, exhausted_at, exhausted_used, updated_at
             FROM quota_calibration_snapshots
             WHERE granularity = ?
               AND bucket_start >= ?
               AND bucket_start <= ?
               AND provider_id = ?
             ORDER BY provider_id ASC, bucket_start ASC`,
          )
          .all(granularity, minBucketStart, currentBucketStart, providerFilter)
      : db
          .prepare(
            `SELECT provider_id, granularity, bucket_start, unit,
                    predicted_limit, latest_predicted_limit, confidence, usable_keys_count,
                    actual_used, all_keys_exhausted, exhausted_at, exhausted_used, updated_at
             FROM quota_calibration_snapshots
             WHERE granularity = ?
               AND bucket_start >= ?
               AND bucket_start <= ?
             ORDER BY provider_id ASC, bucket_start ASC`,
          )
          .all(granularity, minBucketStart, currentBucketStart)
  ) as unknown as SnapshotRow[];

  // Build provider metadata lookup (enabled providers + any providers referenced by stored snapshots)
  const providerMetaById = new Map<
    string,
    {
      providerId: string;
      providerName: string;
      unit: QuotaUnit;
      activeWindow: ProviderRateLimitWindow;
    }
  >();

  for (const p of adaptiveProviders) {
    providerMetaById.set(p.providerId, {
      providerId: p.providerId,
      providerName: p.providerName,
      unit: p.unit,
      activeWindow: p.activeWindow,
    });
  }

  const allProviderRows = db
    .prepare(`SELECT id, name FROM providers`)
    .all() as Array<{ id: string; name: string }>;
  const providerNamesById = new Map(allProviderRows.map((r) => [r.id, r.name]));

  const bucketsByProvider = new Map<string, QuotaCalibrationBucket[]>();

  for (const row of rows) {
    const provId = row.provider_id;
    const unit = normalizeUnit(row.unit);
    if (!providerMetaById.has(provId)) {
      providerMetaById.set(provId, {
        providerId: provId,
        providerName: providerNamesById.get(provId) ?? provId,
        unit,
        activeWindow: granularity,
      });
    }

    const bucketStart = Number(row.bucket_start);
    const predictedLimit =
      row.predicted_limit !== null && row.predicted_limit !== undefined
        ? Number(row.predicted_limit)
        : null;
    const latestPredictedLimit =
      row.latest_predicted_limit !== null && row.latest_predicted_limit !== undefined
        ? Number(row.latest_predicted_limit)
        : null;
    const actualUsed = Number(row.actual_used ?? 0);
    const allKeysExhausted = Number(row.all_keys_exhausted ?? 0) !== 0;
    const exhaustedAt =
      row.exhausted_at !== null && row.exhausted_at !== undefined
        ? formatIsoUtc(Number(row.exhausted_at))
        : null;
    const exhaustedUsed =
      row.exhausted_used !== null && row.exhausted_used !== undefined
        ? Number(row.exhausted_used)
        : null;

    const status = evaluateCalibrationBucketStatus({
      predictedLimit,
      actualUsed,
      allKeysExhausted,
      exhaustedUsed,
      tolerancePct,
    });

    let deltaPct: number | null = null;
    if (
      (status === 'green' || status === 'red') &&
      predictedLimit !== null &&
      predictedLimit > 0
    ) {
      const tol = computeToleranceMargin(predictedLimit, tolerancePct);
      const observed =
        actualUsed > predictedLimit + tol ? actualUsed : (exhaustedUsed ?? actualUsed);
      deltaPct = round2(((observed - predictedLimit) / predictedLimit) * 100);
    }

    const bucket: QuotaCalibrationBucket = {
      bucketStart,
      bucketStartIso: formatIsoUtc(bucketStart),
      label: formatBucketLabel(bucketStart, granularity),
      unit,
      predictedLimit,
      latestPredictedLimit,
      confidence: normalizeConfidence(row.confidence),
      usableKeysCount: Number(row.usable_keys_count ?? 0),
      actualUsed,
      allKeysExhausted,
      exhaustedAt,
      exhaustedUsed,
      deltaPct,
      status,
      updatedAt: formatIsoUtc(Number(row.updated_at)),
    };

    const list = bucketsByProvider.get(provId);
    if (list) {
      list.push(bucket);
    } else {
      bucketsByProvider.set(provId, [bucket]);
    }
  }

  const providers: ProviderQuotaCalibration[] = [];
  const allBuckets: QuotaCalibrationBucket[] = [];

  for (const meta of providerMetaById.values()) {
    const provBuckets = bucketsByProvider.get(meta.providerId) ?? [];
    allBuckets.push(...provBuckets);
    providers.push({
      providerId: meta.providerId,
      providerName: meta.providerName,
      unit: meta.unit,
      activeWindow: meta.activeWindow,
      summary: summarizeBuckets(provBuckets),
      buckets: provBuckets,
    });
  }

  return {
    granularity,
    range,
    tolerancePct,
    generatedAt: formatIsoUtc(nowSec),
    summary: summarizeBuckets(allBuckets),
    providers,
  };
}
