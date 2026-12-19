import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { redactSecretsInText } from '../db.js';
import { computeAdaptiveFreeQuotas } from './adaptive-quota.js';
import { parseAndScrubMetaJson, scrubSecretsFromText } from './redact.js';
import {
  buildTimeBuckets,
  computePercentiles,
  formatIsoUtc,
  formatUtcDate,
  round2,
  utcNextMidnightSec,
  utcStartOfDaySec,
} from './stats.js';
import type {
  ActivityRange,
  LatencyBucket,
  LatencyMetricsOptions,
  LatencyMetricsResult,
  ModelSpeedMetrics,
  ProviderCacheMetrics,
  ProviderErrorRateItem,
  ProviderErrorRates7dOptions,
  ProviderErrorRates7dResult,
  ProviderUptime60Days,
  QuerySystemLogsOptions,
  QuerySystemLogsResult,
  QuotaResetMode,
  SpeedAndCacheMetricsOptions,
  SpeedAndCacheMetricsResult,
  SummaryMetricsOptions,
  SummaryMetricsResult,
  SystemLogCategory,
  SystemLogLevel,
  TokenActivityBreakdownRow,
  TokenActivityOptions,
  TokenActivityResult,
  TokenActivitySeriesBucket,
  TokenVolumeTotals,
  Uptime60DaysOptions,
  Uptime60DaysResult,
  UptimeDayCell,
  UptimeDayState,
} from './types.js';

function classifyUptimeState(totalRequests: number, okRequests: number): {
  uptimePct: number | null;
  state: UptimeDayState;
} {
  if (totalRequests === 0) {
    return { uptimePct: null, state: 'no_data' };
  }
  const uptimePct = round2((okRequests / totalRequests) * 100);
  if (okRequests * 100 >= totalRequests * 99) {
    return { uptimePct, state: 'ok' };
  }
  if (okRequests * 100 >= totalRequests * 95) {
    return { uptimePct, state: 'partial' };
  }
  return { uptimePct, state: 'error' };
}

/**
 * HU-17: Computes "Cuota gratuita de hoy" + reset countdown + summary counters
 * anchored strictly to the server's UTC clock.
 */
export function getSummaryMetrics(
  db: DatabaseSync,
  options: SummaryMetricsOptions,
): SummaryMetricsResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);

  const userRow = db
    .prepare('SELECT daily_token_limit, quota_reset_mode FROM users WHERE id = ?')
    .get(options.userId) as
    | { daily_token_limit: number | null; quota_reset_mode: QuotaResetMode }
    | undefined;

  const quotaResetMode: QuotaResetMode = userRow?.quota_reset_mode ?? 'utc_midnight';
  const windowStartSec =
    quotaResetMode === 'rolling_24h' ? nowSec - 86400 : utcStartOfDaySec(nowSec);

  if (options.role === 'guest') {
    const usageRow = db
      .prepare(
        `SELECT COALESCE(SUM(prompt_tokens + completion_tokens + reasoning_tokens), 0) AS used_tokens,
                MIN(CASE WHEN (prompt_tokens + completion_tokens + reasoning_tokens) > 0 THEN created_at END) AS earliest_ts
         FROM usage_logs
         WHERE user_id = ? AND created_at >= ? AND created_at <= ?`,
      )
      .get(options.userId, windowStartSec, nowSec) as {
      used_tokens: number;
      earliest_ts: number | null;
    };

    const usedTokensToday = Number(usageRow?.used_tokens ?? 0);
    const configuredDailyLimit =
      userRow?.daily_token_limit === null || userRow?.daily_token_limit === undefined
        ? null
        : Number(userRow.daily_token_limit);
    const remainingTokensToday =
      configuredDailyLimit !== null ? Math.max(0, configuredDailyLimit - usedTokensToday) : null;
    const usedPct =
      configuredDailyLimit !== null && configuredDailyLimit > 0
        ? round2((usedTokensToday / configuredDailyLimit) * 100)
        : null;

    const nextResetAt =
      quotaResetMode === 'rolling_24h'
        ? formatIsoUtc((usageRow?.earliest_ts ?? nowSec) + 86400)
        : formatIsoUtc(utcNextMidnightSec(nowSec));

    const counts = db
      .prepare(
        `SELECT COUNT(DISTINCT m.full_id) AS models_cnt,
                COUNT(DISTINCT m.provider_id) AS providers_cnt
         FROM user_model_access uma
         JOIN models m
           ON (uma.model_full_id = m.full_id OR uma.model_full_id = '*' OR uma.model_full_id = m.provider_id || '/*')
         JOIN providers p ON p.id = m.provider_id
         WHERE uma.user_id = ? AND m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1`,
      )
      .get(options.userId) as { models_cnt: number; providers_cnt: number };

    const quotaPercentageRemaining =
      configuredDailyLimit !== null && configuredDailyLimit > 0 && remainingTokensToday !== null
        ? round2(Math.max(0, Math.min(100, (remainingTokensToday / configuredDailyLimit) * 100)))
        : null;

    return {
      quotaToday: {
        configuredDailyLimit,
        providerRateLimitRemaining: null,
        usedTokensToday,
        remainingTokensToday,
        usedPct,
        quotaResetMode,
        nextResetAt,
        earliestProviderResetAt: null,
        activeWindow: 'day',
        windowSeconds: 86400,
        windowLabel: '24h',
        confidence: 'configured',
        effectiveLimit: configuredDailyLimit,
        quotaPercentageRemaining,
        adaptiveAdjusted: false,
      },
      providersCount: Number(counts?.providers_cnt ?? 0),
      activeModelsCount: Number(counts?.models_cnt ?? 0),
      onlineNodesCount: 0,
    };
  }

  // Admin view: align global quota pool with computeAdaptiveFreeQuotas (unit-safe, online-node filtered, isRealHeaderSignal)
  const adaptive = computeAdaptiveFreeQuotas(db, nowSec);
  const countableProviders = adaptive.providers.filter((p) => p.unit !== 'none');
  const hasTokenProviders = countableProviders.some((p) => p.unit === 'tokens');
  const hasRequestProviders = countableProviders.some((p) => p.unit === 'requests');
  const hasMixedUnits = hasTokenProviders && hasRequestProviders;
  const isRequestsOnly = hasRequestProviders && !hasTokenProviders;

  const userDailyLimit =
    userRow?.daily_token_limit !== null && userRow?.daily_token_limit !== undefined
      ? Number(userRow.daily_token_limit)
      : null;

  const configuredDailyLimit = hasMixedUnits
    ? null
    : (adaptive.configuredLimit ?? userDailyLimit);
  const effectiveLimit = hasMixedUnits
    ? null
    : (adaptive.effectiveLimit ?? configuredDailyLimit);

  const providersWithRealHeader = countableProviders.filter((p) => p.headerRemaining !== null);
  const providerRateLimitRemaining =
    !hasMixedUnits && providersWithRealHeader.length > 0
      ? providersWithRealHeader.reduce((sum, p) => sum + (p.headerRemaining ?? 0), 0)
      : null;

  let earliestResetMs: number | null = null;
  let earliestProviderResetAt: string | null = null;
  for (const p of countableProviders) {
    if (p.earliestResetAt) {
      const tsMs = Date.parse(p.earliestResetAt);
      if (Number.isFinite(tsMs) && (earliestResetMs === null || tsMs < earliestResetMs)) {
        earliestResetMs = tsMs;
        earliestProviderResetAt = p.earliestResetAt;
      }
    }
  }

  const todayStartSec = utcStartOfDaySec(nowSec);
  const usageRow = db
    .prepare(
      `SELECT COALESCE(SUM(prompt_tokens + completion_tokens + reasoning_tokens), 0) AS used_tokens
       FROM usage_logs
       WHERE created_at >= ? AND created_at <= ?`,
    )
    .get(todayStartSec, nowSec) as { used_tokens: number };

  const usedTokensToday = Number(usageRow?.used_tokens ?? 0);

  let remainingTokensToday: number | null = null;
  let usedPct: number | null = null;
  let quotaPercentageRemaining: number | null = adaptive.quotaPercentageRemaining;

  if (hasMixedUnits) {
    // Mixed units (tokens + requests): never sum limits or subtract tokens from requests
    remainingTokensToday = null;
    usedPct =
      quotaPercentageRemaining !== null
        ? round2(Math.max(0, Math.min(100, 100 - quotaPercentageRemaining)))
        : null;
  } else if (isRequestsOnly) {
    // Requests-only providers: never subtract usedTokensToday (tokens) from a requests limit
    remainingTokensToday = adaptive.remainingInWindow;
    usedPct =
      quotaPercentageRemaining !== null
        ? round2(Math.max(0, Math.min(100, 100 - quotaPercentageRemaining)))
        : null;
  } else {
    remainingTokensToday =
      configuredDailyLimit !== null
        ? Math.max(0, configuredDailyLimit - usedTokensToday)
        : providerRateLimitRemaining;
    usedPct =
      configuredDailyLimit !== null && configuredDailyLimit > 0
        ? round2((usedTokensToday / configuredDailyLimit) * 100)
        : null;
    if (quotaPercentageRemaining === null && configuredDailyLimit !== null && configuredDailyLimit > 0) {
      quotaPercentageRemaining = round2(
        Math.max(0, Math.min(100, ((configuredDailyLimit - usedTokensToday) / configuredDailyLimit) * 100)),
      );
    }
  }

  const providersCount = Number(
    (
      db.prepare('SELECT COUNT(*) AS c FROM providers WHERE enabled = 1').get() as {
        c: number;
      }
    )?.c ?? 0,
  );
  const activeModelsCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM models m
           JOIN providers p ON p.id = m.provider_id
           WHERE m.active = 1 AND m.disabled_by_admin = 0 AND p.enabled = 1`,
        )
        .get() as { c: number }
    )?.c ?? 0,
  );
  const onlineNodesCount = Number(
    (
      db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE status = 'online'").get() as {
        c: number;
      }
    )?.c ?? 0,
  );

  return {
    quotaToday: {
      configuredDailyLimit,
      providerRateLimitRemaining,
      usedTokensToday,
      remainingTokensToday,
      usedPct,
      quotaResetMode: 'utc_midnight',
      nextResetAt: formatIsoUtc(utcNextMidnightSec(nowSec)),
      earliestProviderResetAt,
      activeWindow: adaptive.activeWindow,
      windowSeconds: adaptive.windowSeconds,
      windowLabel: adaptive.windowLabel,
      confidence: adaptive.confidence,
      effectiveLimit,
      quotaPercentageRemaining,
      adaptiveAdjusted: adaptive.adaptiveAdjusted,
    },
    providersCount,
    activeModelsCount,
    onlineNodesCount,
    providerQuotas: adaptive.providers,
  };
}

const MAX_PERCENTILE_SAMPLES_PER_BUCKET = 10_000;
const MAX_OVERALL_LATENCY_SAMPLES = 50_000;
const MAX_SPEED_SAMPLES_PER_MODEL = 10_000;

interface BoundedSampleReservoir {
  total: number;
  samples: number[];
}

function pushReservoirSample(
  reservoir: BoundedSampleReservoir,
  value: number,
  cap: number,
): void {
  reservoir.total += 1;
  if (reservoir.samples.length < cap) {
    reservoir.samples.push(value);
    return;
  }
  const replaceIdx = Math.floor(Math.random() * reservoir.total);
  if (replaceIdx < cap) {
    reservoir.samples[replaceIdx] = value;
  }
}

/**
 * HU-18: Computes grouped duration_ms percentiles (P50, P75, P90, P95, P99)
 * bucketed by UTC hour (`today` / `24h`) or UTC day (`7d` / `30d`).
 * Preserves `null` for buckets with 0 samples.
 * Streams rows via SQLite cursor (`iterate`) with bounded reservoir sampling
 * so 30-day windows remain memory-safe on 1 GB RAM VMs.
 */
export function getLatencyMetrics(
  db: DatabaseSync,
  options: LatencyMetricsOptions,
): LatencyMetricsResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const spec = buildTimeBuckets(nowSec, options.range);

  const clauses: string[] = ['created_at >= ?', 'created_at <= ?', 'duration_ms IS NOT NULL'];
  const params: SQLInputValue[] = [spec.rangeStartSec, spec.rangeEndSec];

  if (options.providerId) {
    clauses.push('provider_id = ?');
    params.push(options.providerId);
  }
  if (options.modelFullId) {
    clauses.push('model_full_id = ?');
    params.push(options.modelFullId);
  }
  if (options.userId) {
    clauses.push('user_id = ?');
    params.push(options.userId);
  }

  const bucketExpr =
    spec.granularity === 'hour'
      ? '(created_at / 3600) * 3600'
      : '(created_at / 86400) * 86400';

  const bucketReservoirs = new Map<number, BoundedSampleReservoir>();
  for (const b of spec.buckets) {
    bucketReservoirs.set(b.bucketStartSec, { total: 0, samples: [] });
  }

  const overallReservoir: BoundedSampleReservoir = { total: 0, samples: [] };
  const stmt = db.prepare(
    `SELECT ${bucketExpr} AS bucket_sec, duration_ms
     FROM usage_logs
     WHERE ${clauses.join(' AND ')}`,
  );

  for (const rawRow of stmt.iterate(...params)) {
    const r = rawRow as { bucket_sec: number; duration_ms: number };
    const duration = Number(r.duration_ms);
    if (!Number.isFinite(duration)) {
      continue;
    }
    pushReservoirSample(overallReservoir, duration, MAX_OVERALL_LATENCY_SAMPLES);
    const bucketKey = Number(r.bucket_sec);
    const bucket = bucketReservoirs.get(bucketKey);
    if (bucket) {
      pushReservoirSample(bucket, duration, MAX_PERCENTILE_SAMPLES_PER_BUCKET);
    }
  }

  const buckets: LatencyBucket[] = spec.buckets.map((b) => {
    const reservoir = bucketReservoirs.get(b.bucketStartSec) ?? { total: 0, samples: [] };
    const pcts = computePercentiles(reservoir.samples);
    return {
      bucketStartSec: b.bucketStartSec,
      timestamp: b.bucketStartSec,
      label: b.label,
      sampleCount: reservoir.total,
      count: reservoir.total,
      ...pcts,
    };
  });

  const overallPcts = computePercentiles(overallReservoir.samples);

  return {
    range: options.range,
    granularity: spec.granularity,
    overall: {
      sampleCount: overallReservoir.total,
      percentiles: overallPcts,
      ...overallPcts,
    },
    buckets,
  };
}

/**
 * HU-18b: Computes TTFT and tokens/sec percentiles (P50..P99) per active model
 * and prompt cache hit rate (%) per provider.
 * Filters active models directly in SQL and streams rows via `iterate` with bounded reservoirs.
 */
export function getSpeedAndCacheMetrics(
  db: DatabaseSync,
  options: SpeedAndCacheMetricsOptions,
): SpeedAndCacheMetricsResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const spec = buildTimeBuckets(nowSec, options.range);

  const activeModels = db
    .prepare(
      `SELECT m.full_id, m.name, m.provider_id
       FROM models m
       JOIN providers p ON p.id = m.provider_id
       WHERE m.active = 1 AND p.enabled = 1
       ORDER BY m.full_id ASC`,
    )
    .all() as Array<{ full_id: string; name: string; provider_id: string }>;

  const perModelSamples = new Map<
    string,
    { count: number; ttft: BoundedSampleReservoir; tps: BoundedSampleReservoir }
  >();
  for (const m of activeModels) {
    perModelSamples.set(m.full_id, {
      count: 0,
      ttft: { total: 0, samples: [] },
      tps: { total: 0, samples: [] },
    });
  }

  if (activeModels.length > 0) {
    const modelLogsStmt = db.prepare(
      `SELECT u.model_full_id, u.ttft_ms, u.tokens_per_sec
       FROM usage_logs u
       INNER JOIN models m ON m.full_id = u.model_full_id
       INNER JOIN providers p ON p.id = m.provider_id
       WHERE u.created_at >= ? AND u.created_at <= ?
         AND m.active = 1 AND p.enabled = 1`,
    );

    for (const rawRow of modelLogsStmt.iterate(spec.rangeStartSec, spec.rangeEndSec)) {
      const row = rawRow as {
        model_full_id: string;
        ttft_ms: number | null;
        tokens_per_sec: number | null;
      };
      const bucket = perModelSamples.get(row.model_full_id);
      if (!bucket) continue;
      bucket.count += 1;
      if (typeof row.ttft_ms === 'number' && Number.isFinite(row.ttft_ms)) {
        pushReservoirSample(bucket.ttft, row.ttft_ms, MAX_SPEED_SAMPLES_PER_MODEL);
      }
      if (typeof row.tokens_per_sec === 'number' && Number.isFinite(row.tokens_per_sec)) {
        pushReservoirSample(bucket.tps, row.tokens_per_sec, MAX_SPEED_SAMPLES_PER_MODEL);
      }
    }
  }

  const models: ModelSpeedMetrics[] = activeModels
    .map((m) => {
      const entry = perModelSamples.get(m.full_id);
      const count = entry?.count ?? 0;
      return {
        modelFullId: m.full_id,
        modelName: m.name,
        providerId: m.provider_id,
        sampleCount: count,
        ttftMs: computePercentiles(entry?.ttft.samples ?? []),
        tokensPerSec: computePercentiles(entry?.tps.samples ?? []),
      };
    })
    .filter((m) => m.sampleCount > 0);

  const providerRows = db
    .prepare(
      `SELECT p.id AS provider_id,
              p.name AS provider_name,
              COUNT(u.id) AS req_count,
              COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens
       FROM providers p
       LEFT JOIN usage_logs u
         ON u.provider_id = p.id
        AND u.created_at >= ?
        AND u.created_at <= ?
       GROUP BY p.id, p.name
       ORDER BY p.id ASC`,
    )
    .all(spec.rangeStartSec, spec.rangeEndSec) as Array<{
    provider_id: string;
    provider_name: string;
    req_count: number;
    prompt_tokens: number;
    cached_tokens: number;
  }>;

  const providers: ProviderCacheMetrics[] = providerRows.map((row) => {
    const promptTokens = Number(row.prompt_tokens ?? 0);
    const cachedTokens = Number(row.cached_tokens ?? 0);
    return {
      providerId: row.provider_id,
      providerName: row.provider_name,
      requestCount: Number(row.req_count ?? 0),
      promptTokens,
      cachedTokens,
      cacheHitRate: promptTokens > 0 ? round2((cachedTokens / promptTokens) * 100) : null,
    };
  });

  return {
    range: options.range,
    models,
    providers,
    cacheByProvider: providers,
  };
}

/**
 * HU-19: Computes 60-day daily uptime per provider strictly from real usage_logs
 * (`ok`: >= 99%, `partial`: 95%..<99%, `error`: < 95%, `no_data`: 0 requests -> uptimePct: null).
 */
export function getUptime60Days(
  db: DatabaseSync,
  options: Uptime60DaysOptions = {},
): Uptime60DaysResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const todayStartSec = utcStartOfDaySec(nowSec);
  const startDaySec = todayStartSec - 59 * 86400;

  const dayStarts: number[] = [];
  for (let ts = startDaySec; ts <= todayStartSec; ts += 86400) {
    dayStarts.push(ts);
  }

  const providerList = db
    .prepare('SELECT id, name FROM providers ORDER BY id ASC')
    .all() as Array<{ id: string; name: string }>;

  const groupedTraffic = db
    .prepare(
      `SELECT provider_id,
              (created_at / 86400) * 86400 AS day_start_sec,
              COUNT(*) AS total_reqs,
              SUM(CASE WHEN status IN ('ok', 'resumed') THEN 1 ELSE 0 END) AS ok_reqs
       FROM usage_logs
       WHERE created_at >= ? AND created_at <= ?
       GROUP BY provider_id, day_start_sec`,
    )
    .all(startDaySec, nowSec) as Array<{
    provider_id: string;
    day_start_sec: number;
    total_reqs: number;
    ok_reqs: number;
  }>;

  const trafficMap = new Map<string, { total: number; ok: number }>();
  for (const r of groupedTraffic) {
    trafficMap.set(`${r.provider_id}::${r.day_start_sec}`, {
      total: Number(r.total_reqs ?? 0),
      ok: Number(r.ok_reqs ?? 0),
    });
  }

  const providers: ProviderUptime60Days[] = providerList.map((prov) => {
    let total60d = 0;
    let ok60d = 0;

    const days: UptimeDayCell[] = dayStarts.map((daySec) => {
      const hit = trafficMap.get(`${prov.id}::${daySec}`);
      const totalRequests = hit?.total ?? 0;
      const okRequests = hit?.ok ?? 0;
      total60d += totalRequests;
      ok60d += okRequests;

      const { uptimePct, state } = classifyUptimeState(totalRequests, okRequests);
      return {
        date: formatUtcDate(daySec),
        dayStartSec: daySec,
        totalRequests,
        okRequests,
        errorRequests: Math.max(0, totalRequests - okRequests),
        uptimePct,
        state,
      };
    });

    const overall = classifyUptimeState(total60d, ok60d);
    return {
      providerId: prov.id,
      providerName: prov.name,
      totalRequests60d: total60d,
      okRequests60d: ok60d,
      overallUptimePct: overall.uptimePct,
      overallState: overall.state,
      days,
    };
  });

  return {
    windowDays: 60,
    fromDate: formatUtcDate(startDaySec),
    toDate: formatUtcDate(todayStartSec),
    providers,
  };
}

/**
 * HU-20: Computes 7-day tool_error and structured_error rates (%) per provider.
 */
export function getProviderErrorRates7d(
  db: DatabaseSync,
  options: ProviderErrorRates7dOptions = {},
): ProviderErrorRates7dResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const todayStartSec = utcStartOfDaySec(nowSec);
  const startDaySec = todayStartSec - 6 * 86400;

  const rows = db
    .prepare(
      `SELECT p.id AS provider_id,
              p.name AS provider_name,
              COUNT(u.id) AS total_reqs,
              COALESCE(SUM(CASE WHEN u.error_type = 'tool_error' THEN 1 ELSE 0 END), 0) AS tool_errors,
              COALESCE(SUM(CASE WHEN u.error_type = 'structured_error' THEN 1 ELSE 0 END), 0) AS structured_errors
       FROM providers p
       LEFT JOIN usage_logs u
         ON u.provider_id = p.id
        AND u.created_at >= ?
        AND u.created_at <= ?
       GROUP BY p.id, p.name
       ORDER BY p.id ASC`,
    )
    .all(startDaySec, nowSec) as Array<{
    provider_id: string;
    provider_name: string;
    total_reqs: number;
    tool_errors: number;
    structured_errors: number;
  }>;

  const providers: ProviderErrorRateItem[] = rows.map((r) => {
    const totalRequests = Number(r.total_reqs ?? 0);
    const toolErrors = Number(r.tool_errors ?? 0);
    const structuredErrors = Number(r.structured_errors ?? 0);

    return {
      providerId: r.provider_id,
      providerName: r.provider_name,
      totalRequests,
      toolErrors,
      structuredErrors,
      toolErrorRate: totalRequests > 0 ? round2((toolErrors / totalRequests) * 100) : null,
      structuredErrorRate:
        totalRequests > 0 ? round2((structuredErrors / totalRequests) * 100) : null,
    };
  });

  return {
    windowDays: 7,
    fromDate: formatUtcDate(startDaySec),
    toDate: formatUtcDate(todayStartSec),
    providers,
  };
}

type RouteUsageTotals = {
  usageRecords: number;
  errorRecords: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
};

export function getRouteUsage(
  db: DatabaseSync,
  routeId: string,
  range: ActivityRange,
  nowSec: number,
) {
  const { rangeStartSec, rangeEndSec } = buildTimeBuckets(nowSec, range);
  const rows = db.prepare(
    `SELECT route_node_id AS nodeId, model_full_id AS modelFullId,
            COUNT(*) AS usageRecords,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errorRecords,
            AVG(CASE WHEN status IN ('ok', 'resumed') AND ttft_ms > 0
                     THEN ttft_ms END) AS avgTtftMs,
            AVG(CASE WHEN status IN ('ok', 'resumed') AND tokens_per_sec > 0
                     THEN tokens_per_sec END) AS avgTokensPerSec,
            SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens,
            SUM(reasoning_tokens) AS reasoningTokens, SUM(cached_tokens) AS cachedTokens,
            SUM(prompt_tokens + completion_tokens + reasoning_tokens) AS totalTokens
     FROM usage_logs
     WHERE route_id = ? AND created_at >= ? AND created_at <= ?
     GROUP BY route_node_id, model_full_id
     ORDER BY route_node_id, model_full_id`,
  ).all(routeId, rangeStartSec, rangeEndSec) as Array<
    RouteUsageTotals & {
      nodeId: string | null;
      modelFullId: string;
      avgTtftMs: number | null;
      avgTokensPerSec: number | null;
    }
  >;
  const totals: RouteUsageTotals = {
    usageRecords: 0,
    errorRecords: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
  };
  for (const node of rows) {
    totals.usageRecords += node.usageRecords;
    totals.errorRecords += node.errorRecords;
    totals.promptTokens += node.promptTokens;
    totals.completionTokens += node.completionTokens;
    totals.reasoningTokens += node.reasoningTokens;
    totals.cachedTokens += node.cachedTokens;
    totals.totalTokens += node.totalTokens;
  }
  const nodes = rows.map((node) => ({
    ...node,
    tokenSharePct: totals.totalTokens > 0 ? (node.totalTokens / totals.totalTokens) * 100 : null,
  }));
  return { routeId, range, rangeStartSec, rangeEndSec, totals, nodes };
}

export function getRouteExecutions(
  db: DatabaseSync,
  routeId: string,
  range: ActivityRange,
  nowSec: number,
  limit: number,
  before: number | null,
) {
  const { rangeStartSec, rangeEndSec } = buildTimeBuckets(nowSec, range);
  const summary = db.prepare(`
    SELECT COUNT(*) AS requests,
           COUNT(CASE WHEN outcome = 'ok' THEN 1 END) AS succeeded,
           COUNT(CASE WHEN outcome = 'error' THEN 1 END) AS failed,
           COUNT(CASE WHEN outcome = 'cancelled' THEN 1 END) AS cancelled,
           COUNT(CASE WHEN outcome = 'quota_rejected' THEN 1 END) AS quotaRejected,
           COUNT(CASE WHEN json_array_length(steps_json) > 1 THEN 1 END) AS withFallback
    FROM route_executions
    WHERE route_id = ? AND created_at BETWEEN ? AND ?
  `).get(routeId, rangeStartSec, rangeEndSec);
  const rows = db.prepare(`
    SELECT sequence, id, created_at, duration_ms, outcome, resolved_model_full_id, steps_json
    FROM route_executions
    WHERE route_id = ? AND created_at BETWEEN ? AND ?
      AND sequence < ?
    ORDER BY sequence DESC
    LIMIT ?
  `).all(routeId, rangeStartSec, rangeEndSec, before ?? Number.MAX_SAFE_INTEGER, limit + 1);
  const page = rows.slice(0, limit);
  return {
    routeId,
    range,
    rangeStartSec,
    rangeEndSec,
    summary,
    executions: page.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      durationMs: row.duration_ms,
      outcome: row.outcome,
      resolvedModelFullId: row.resolved_model_full_id,
      steps: JSON.parse(String(row.steps_json)) as unknown,
    })),
    nextBefore: rows.length > limit ? Number(page.at(-1)?.sequence) : null,
  };
}

/**
 * HU-20b: Computes prompt, completion, and reasoning token volume across time buckets
 * and grouped breakdown by `model`, `provider`, or `user`.
 */
export function getTokenActivity(
  db: DatabaseSync,
  options: TokenActivityOptions,
): TokenActivityResult {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const spec = buildTimeBuckets(nowSec, options.range);

  const clauses: string[] = ['u.created_at >= ?', 'u.created_at <= ?'];
  const params: SQLInputValue[] = [spec.rangeStartSec, spec.rangeEndSec];

  if (options.userIdScope) {
    clauses.push('u.user_id = ?');
    params.push(options.userIdScope);
  }

  if (options.filterId) {
    if (options.groupBy === 'model') {
      clauses.push('u.model_full_id = ?');
      params.push(options.filterId);
    } else if (options.groupBy === 'provider') {
      clauses.push('u.provider_id = ?');
      params.push(options.filterId);
    } else if (options.groupBy === 'apiKey') {
      if (options.filterId === 'session') {
        clauses.push('u.internal_api_key_id IS NULL');
      } else {
        clauses.push('u.internal_api_key_id = ?');
        params.push(options.filterId);
      }
    } else {
      clauses.push('u.user_id = ?');
      params.push(options.filterId);
    }
  }

  const whereSql = clauses.join(' AND ');
  const bucketExpr =
    spec.granularity === 'hour'
      ? '(u.created_at / 3600) * 3600'
      : '(u.created_at / 86400) * 86400';

  const seriesRows = db
    .prepare(
      `SELECT ${bucketExpr} AS bucket_sec,
              COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(u.completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(u.reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
              COUNT(*) AS req_count
       FROM usage_logs u
       WHERE ${whereSql}
       GROUP BY bucket_sec`,
    )
    .all(...params) as Array<{
    bucket_sec: number;
    prompt_tokens: number;
    completion_tokens: number;
    reasoning_tokens: number;
    cached_tokens: number;
    req_count: number;
  }>;

  const seriesMap = new Map<number, (typeof seriesRows)[number]>();
  for (const r of seriesRows) {
    seriesMap.set(Number(r.bucket_sec), r);
  }

  const totals: TokenVolumeTotals = {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    requestCount: 0,
  };

  const series: TokenActivitySeriesBucket[] = spec.buckets.map((b) => {
    const hit = seriesMap.get(b.bucketStartSec);
    const promptTokens = Number(hit?.prompt_tokens ?? 0);
    const completionTokens = Number(hit?.completion_tokens ?? 0);
    const reasoningTokens = Number(hit?.reasoning_tokens ?? 0);
    const cachedTokens = Number(hit?.cached_tokens ?? 0);
    const requestCount = Number(hit?.req_count ?? 0);
    const totalTokens = promptTokens + completionTokens + reasoningTokens;

    totals.promptTokens += promptTokens;
    totals.completionTokens += completionTokens;
    totals.reasoningTokens += reasoningTokens;
    totals.cachedTokens += cachedTokens;
    totals.totalTokens += totalTokens;
    totals.requestCount += requestCount;

    return {
      bucketStartSec: b.bucketStartSec,
      label: b.label,
      promptTokens,
      completionTokens,
      reasoningTokens,
      cachedTokens,
      totalTokens,
      requestCount,
    };
  });

  let breakdownSql: string;
  if (options.groupBy === 'model') {
    breakdownSql = `
      SELECT u.model_full_id AS group_id,
             COALESCE(m.name, u.model_full_id) AS group_label,
             COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
             COALESCE(SUM(u.completion_tokens), 0) AS completion_tokens,
             COALESCE(SUM(u.reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
             COUNT(*) AS req_count
      FROM usage_logs u
      LEFT JOIN models m ON m.full_id = u.model_full_id
      WHERE ${whereSql}
      GROUP BY u.model_full_id, group_label
    `;
  } else if (options.groupBy === 'provider') {
    breakdownSql = `
      SELECT u.provider_id AS group_id,
             COALESCE(p.name, u.provider_id) AS group_label,
             COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
             COALESCE(SUM(u.completion_tokens), 0) AS completion_tokens,
             COALESCE(SUM(u.reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
             COUNT(*) AS req_count
      FROM usage_logs u
      LEFT JOIN providers p ON p.id = u.provider_id
      WHERE ${whereSql}
      GROUP BY u.provider_id, group_label
    `;
  } else if (options.groupBy === 'apiKey') {
    breakdownSql = `
      SELECT COALESCE(u.internal_api_key_id, 'session') AS group_id,
             CASE
               WHEN u.internal_api_key_id IS NULL THEN 'Panel / Sesión'
               WHEN k.name IS NOT NULL THEN k.name || ' (' || k.key_prefix || '…)'
               ELSE u.internal_api_key_id
             END AS group_label,
             COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
             COALESCE(SUM(u.completion_tokens), 0) AS completion_tokens,
             COALESCE(SUM(u.reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
             COUNT(*) AS req_count
      FROM usage_logs u
      LEFT JOIN internal_api_keys k ON k.id = u.internal_api_key_id
      WHERE ${whereSql}
      GROUP BY COALESCE(u.internal_api_key_id, 'session'), group_label
    `;
  } else {
    breakdownSql = `
      SELECT u.user_id AS group_id,
             COALESCE(usr.username, u.user_id) AS group_label,
             COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
             COALESCE(SUM(u.completion_tokens), 0) AS completion_tokens,
             COALESCE(SUM(u.reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
             COUNT(*) AS req_count
      FROM usage_logs u
      LEFT JOIN users usr ON usr.id = u.user_id
      WHERE ${whereSql}
      GROUP BY u.user_id, group_label
    `;
  }

  const rawBreakdown = db.prepare(breakdownSql).all(...params) as Array<{
    group_id: string;
    group_label: string;
    prompt_tokens: number;
    completion_tokens: number;
    reasoning_tokens: number;
    cached_tokens: number;
    req_count: number;
  }>;

  const breakdown: TokenActivityBreakdownRow[] = rawBreakdown
    .map((r) => {
      const promptTokens = Number(r.prompt_tokens ?? 0);
      const completionTokens = Number(r.completion_tokens ?? 0);
      const reasoningTokens = Number(r.reasoning_tokens ?? 0);
      const cachedTokens = Number(r.cached_tokens ?? 0);
      const requestCount = Number(r.req_count ?? 0);
      return {
        id: r.group_id,
        key: r.group_id,
        label: r.group_label,
        promptTokens,
        completionTokens,
        reasoningTokens,
        cachedTokens,
        totalTokens: promptTokens + completionTokens + reasoningTokens,
        requestCount,
        requestsCount: requestCount,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.id.localeCompare(b.id));

  return {
    range: options.range,
    granularity: spec.granularity,
    groupBy: options.groupBy,
    totals,
    series,
    breakdown,
    items: breakdown,
  };
}

/**
 * HU-20c: Paginated admin query over `system_logs` with level/category/search filters
 * and defense-in-depth secret redaction.
 */
export function querySystemLogs(
  db: DatabaseSync,
  options: QuerySystemLogsOptions = {},
): QuerySystemLogsResult {
  const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));

  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  if (options.level) {
    clauses.push('level = ?');
    params.push(options.level);
  }

  if (options.category) {
    clauses.push('category = ?');
    params.push(options.category);
  }

  if (options.q && options.q.trim().length > 0) {
    const escaped = options.q
      .trim()
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    const pattern = `%${escaped}%`;
    clauses.push("(message LIKE ? ESCAPE '\\' OR COALESCE(meta_json, '') LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const countRow = db
    .prepare(`SELECT COUNT(*) AS total FROM system_logs ${whereSql}`)
    .get(...params) as { total: number };
  const total = Number(countRow?.total ?? 0);

  const rows = db
    .prepare(
      `SELECT id, level, category, message, meta_json, created_at
       FROM system_logs
       ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<{
    id: number;
    level: SystemLogLevel;
    category: SystemLogCategory;
    message: string;
    meta_json: string | null;
    created_at: number;
  }>;

  const items = rows.map((row) => ({
    id: Number(row.id),
    level: row.level,
    category: row.category,
    message: redactSecretsInText(scrubSecretsFromText(row.message)),
    meta: parseAndScrubMetaJson(row.meta_json),
    createdAt: Number(row.created_at),
  }));

  return {
    total,
    limit,
    offset,
    items,
    logs: items,
  };
}
