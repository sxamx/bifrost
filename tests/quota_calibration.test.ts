import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';

import { createApp } from '../core/src/app.js';
import { encryptSecret } from '../core/src/crypto.js';
import { openDatabase } from '../core/src/db.js';
import {
  type QuotaCalibrationReport,
  evaluateCalibrationBucketStatus,
  getQuotaCalibrationReport,
  recordQuotaCalibrationObservation,
  truncateToBucketStart,
} from '../core/src/metrics/quota-calibration.js';
import { closeHttpServer, createOfflineFetch } from './helpers/test-app.js';

const openServers: http.Server[] = [];

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      res.end(String(err));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, server };
}

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  return setCookieHeader.split(';')[0]!;
}

function buildManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '1.0',
    id: 'cal-provider',
    name: 'Calibration Provider',
    packageType: 'official-json',
    baseUrl: 'https://api.example.com/v1',
    auth: {
      type: 'bearer',
      header: 'Authorization',
      prefix: 'Bearer ',
    },
    modelsSource: 'static',
    reviewedAt: '2026-11-01',
    rateLimitKind: 'requests',
    rateLimitWindows: ['day'],
    staticModels: [
      {
        id: 'cal-model',
        name: 'Calibration Model',
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await closeHttpServer(srv);
  }
});

describe('Issue #116: Developer/Admin Quota Calibration Diagnostics (Predicted vs Actual)', () => {
  describe('Unit helpers: truncateToBucketStart & evaluateCalibrationBucketStatus', () => {
    it('truncates UTC timestamps cleanly to hour and day boundaries', () => {
      const ts = Math.floor(Date.UTC(2026, 10, 27, 15, 42, 19) / 1000);
      assert.equal(
        truncateToBucketStart(ts, 'hour'),
        Math.floor(Date.UTC(2026, 10, 27, 15, 0, 0) / 1000),
      );
      assert.equal(
        truncateToBucketStart(ts, 'day'),
        Math.floor(Date.UTC(2026, 10, 27, 0, 0, 0) / 1000),
      );
    });

    it('classifies green, red (overshoot / early exhaustion), and neutral deterministically with ±10% (min ±2)', () => {
      // Exact hit -> green
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 100,
          actualUsed: 100,
          allKeysExhausted: true,
          exhaustedUsed: 100,
        }),
        'green',
      );

      // Within ±10% boundary -> green
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 100,
          actualUsed: 90,
          allKeysExhausted: true,
          exhaustedUsed: 90,
        }),
        'green',
      );
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 100,
          actualUsed: 110,
          allKeysExhausted: true,
          exhaustedUsed: 110,
        }),
        'green',
      );

      // Minimum ±2 tolerance for small ceilings (e.g. predicted 5 -> tol = 2 -> [3, 7])
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 5,
          actualUsed: 3,
          allKeysExhausted: true,
          exhaustedUsed: 3,
        }),
        'green',
      );
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 5,
          actualUsed: 2,
          allKeysExhausted: true,
          exhaustedUsed: 2,
        }),
        'red',
      );

      // Overshoot (> predicted + tol) without exhaustion -> red
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 100,
          actualUsed: 120,
          allKeysExhausted: false,
          exhaustedUsed: null,
        }),
        'red',
      );

      // Early exhaustion (< predicted - tol) -> red
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 100,
          actualUsed: 40,
          allKeysExhausted: true,
          exhaustedUsed: 40,
        }),
        'red',
      );

      // Partial usage without exhaustion or overshoot -> neutral
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 100,
          actualUsed: 30,
          allKeysExhausted: false,
          exhaustedUsed: null,
        }),
        'neutral',
      );

      // Null or non-positive predictedLimit -> neutral
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: null,
          actualUsed: 150,
          allKeysExhausted: true,
          exhaustedUsed: 150,
        }),
        'neutral',
      );
      assert.equal(
        evaluateCalibrationBucketStatus({
          predictedLimit: 0,
          actualUsed: 10,
          allKeysExhausted: true,
          exhaustedUsed: 10,
        }),
        'neutral',
      );
    });
  });

  describe('RBAC & validation on GET /api/admin/quota-calibration', () => {
    it('enforces 401 unauthenticated, 403 guest, 400 invalid params, and 200 admin', async () => {
      const db = openDatabase(':memory:');
      const masterKey = randomBytes(32);
      const clockMs = Date.UTC(2026, 10, 27, 12, 0, 0);

      try {
        const app = createApp({
          db,
          masterKey,
          now: () => clockMs,
          fetchImpl: createOfflineFetch(),
        });

        // 1. Setup admin
        const setupRes = await app.request('http://localhost/api/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
        });
        assert.equal(setupRes.status, 201);
        const adminCookie = extractCookiePair(setupRes.headers.get('set-cookie'));

        // 2. Unauthenticated -> 401
        const unauthRes = await app.request('http://localhost/api/admin/quota-calibration');
        assert.equal(unauthRes.status, 401);

        // 3. Create guest via invitation and verify 403
        const inviteRes = await app.request('http://localhost/api/invitations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            dailyTokenLimit: 10000,
            quotaResetMode: 'utc_midnight',
            allowedModels: ['*'],
          }),
        });
        assert.equal(inviteRes.status, 201);
        const inviteBody = (await inviteRes.json()) as { token: string };

        const acceptRes = await app.request(
          `http://localhost/api/invitations/${inviteBody.token}/accept`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'guest1', password: 'GuestPassword123!' }),
          },
        );
        assert.equal(acceptRes.status, 201);
        const guestCookie = extractCookiePair(acceptRes.headers.get('set-cookie'));

        const guestRes = await app.request('http://localhost/api/admin/quota-calibration', {
          headers: { Cookie: guestCookie },
        });
        assert.equal(guestRes.status, 403);

        // 4. Invalid granularity or range -> 400
        const badGranRes = await app.request(
          'http://localhost/api/admin/quota-calibration?granularity=week',
          { headers: { Cookie: adminCookie } },
        );
        assert.equal(badGranRes.status, 400);

        const badRangeRes = await app.request(
          'http://localhost/api/admin/quota-calibration?range=90d',
          { headers: { Cookie: adminCookie } },
        );
        assert.equal(badRangeRes.status, 400);

        // 5. Valid admin calls -> 200 with defaults (day/7d and hour/24h)
        const adminDefaultRes = await app.request(
          'http://localhost/api/admin/quota-calibration',
          { headers: { Cookie: adminCookie } },
        );
        assert.equal(adminDefaultRes.status, 200);
        const defaultReport = (await adminDefaultRes.json()) as QuotaCalibrationReport;
        assert.equal(defaultReport.granularity, 'day');
        assert.equal(defaultReport.range, '7d');
        assert.equal(defaultReport.tolerancePct, 10);
        assert.equal(defaultReport.summary.accuracyPct, null);
        assert.equal(defaultReport.summary.meanAbsErrorPct, null);

        const adminHourRes = await app.request(
          'http://localhost/api/admin/quota-calibration?granularity=hour',
          { headers: { Cookie: adminCookie } },
        );
        assert.equal(adminHourRes.status, 200);
        const hourReport = (await adminHourRes.json()) as QuotaCalibrationReport;
        assert.equal(hourReport.granularity, 'hour');
        assert.equal(hourReport.range, '24h');
      } finally {
        db.close();
      }
    });
  });

  describe('Anti-cheat predicted_limit freezing & 4-scenario accuracy math', () => {
    it('freezes predicted_limit against subsequent upward auto-healing and detects red overshoot', () => {
      const db = openDatabase(':memory:');
      const masterKey = randomBytes(32);
      const dayStart = Math.floor(Date.UTC(2026, 10, 27, 0, 0, 0) / 1000);
      const t1 = dayStart + 3600; // 01:00 UTC
      const t2 = dayStart + 7200; // 02:00 UTC

      try {
        const userId = randomUUID();
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at)
           VALUES (?, 'admin', 'hash', 'admin', ?)`,
        ).run(userId, dayStart - 86400);

        const manifest = buildManifest({
          id: 'autoheal-prov',
          name: 'AutoHeal Provider',
          rateLimitKind: 'requests',
          rateLimitWindows: ['day'],
        });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(manifest.id, manifest.name, JSON.stringify(manifest), dayStart - 86400);

        const keyId = randomUUID();
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, status, created_at)
           VALUES (?, ?, 'Key 1', ?, '1234', NULL, 'active', ?)`,
        ).run(keyId, manifest.id, encryptSecret('secret-key-1234', masterKey), dayStart - 86400);

        // Seed yesterday's inferred 429 quota ceiling = 100 requests/day
        db.prepare(
          `INSERT INTO external_cache (cache_key, payload_json, etag, fetched_at)
           VALUES (?, ?, NULL, ?)`,
        ).run(
          `adaptive_rl:${manifest.id}`,
          JSON.stringify([
            {
              keyId,
              kind: 'quota',
              windowSeconds: 86400,
              windowHint: 'day',
              observedTokens: 0,
              observedRequests: 100,
              resetDeltaSec: 86400,
              createdAt: dayStart - 3600,
            },
          ]),
          dayStart - 3600,
        );

        // Insert 50 ok requests at t1 and record observation -> predicted_limit freezes at 100
        const insertUsage = db.prepare(
          `INSERT INTO usage_logs (
             user_id, provider_id, provider_key_id, model_full_id,
             prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens,
             duration_ms, status, created_at
           ) VALUES (?, ?, ?, 'autoheal-prov/cal-model', 10, 10, 0, 0, 50, 'ok', ?)`,
        );
        for (let i = 0; i < 50; i++) {
          insertUsage.run(userId, manifest.id, keyId, t1);
        }

        recordQuotaCalibrationObservation(db, {
          providerId: manifest.id,
          nowSec: t1,
          exhaustedAllKeys: false,
        });

        // Verify frozen at 100 and currently neutral (50 / 100)
        const midReport = getQuotaCalibrationReport(db, {
          nowSec: t1,
          providerId: manifest.id,
          granularity: 'day',
          range: '7d',
        });
        assert.equal(midReport.providers.length, 1);
        const midBucket = midReport.providers[0]!.buckets[0]!;
        assert.equal(midBucket.predictedLimit, 100);
        assert.equal(midBucket.latestPredictedLimit, 100);
        assert.equal(midBucket.actualUsed, 50);
        assert.equal(midBucket.status, 'neutral');
        assert.equal(midBucket.deltaPct, null);

        // Now 70 MORE ok requests succeed (total 120) -> computeAdaptiveFreeQuotas heals upward (effectiveLimit -> null)
        for (let i = 0; i < 70; i++) {
          insertUsage.run(userId, manifest.id, keyId, t2);
        }

        recordQuotaCalibrationObservation(db, {
          providerId: manifest.id,
          nowSec: t2,
          exhaustedAllKeys: false,
        });

        const afterReport = getQuotaCalibrationReport(db, {
          nowSec: t2,
          providerId: manifest.id,
          granularity: 'day',
          range: '7d',
        });
        const afterBucket = afterReport.providers[0]!.buckets[0]!;

        // Anti-cheat: predictedLimit MUST stay frozen at 100 even though latestPredictedLimit healed to null
        assert.equal(afterBucket.predictedLimit, 100);
        assert.equal(afterBucket.latestPredictedLimit, null);
        assert.equal(afterBucket.actualUsed, 120);
        assert.equal(afterBucket.allKeysExhausted, false);
        assert.equal(afterBucket.status, 'red');
        assert.equal(afterBucket.deltaPct, 20);

        // Verify usage_logs was never deleted
        const usageCount = db
          .prepare(`SELECT COUNT(*) AS cnt FROM usage_logs WHERE provider_id = ?`)
          .get(manifest.id) as { cnt: number | bigint };
        assert.equal(Number(usageCount.cnt), 120);
      } finally {
        db.close();
      }
    });

    it('computes green, red overshoot, red early exhaustion, neutral, accuracyPct, and meanAbsErrorPct', () => {
      const db = openDatabase(':memory:');
      const day0 = Math.floor(Date.UTC(2026, 10, 27, 0, 0, 0) / 1000);
      const nowSec = day0 + 3600;

      try {
        const manifest = buildManifest({ id: 'eval-prov', name: 'Eval Provider' });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(manifest.id, manifest.name, JSON.stringify(manifest), day0 - 10 * 86400);

        const insertSnap = db.prepare(
          `INSERT INTO quota_calibration_snapshots (
             provider_id, granularity, bucket_start, unit,
             predicted_limit, latest_predicted_limit, confidence, usable_keys_count,
             actual_used, all_keys_exhausted, exhausted_at, exhausted_used, updated_at
           ) VALUES (?, 'day', ?, 'requests', ?, ?, 'configured', 2, ?, ?, ?, ?, ?)`,
        );

        // Day -3: GREEN (predicted 100, exhausted at 100) -> delta 0%
        insertSnap.run(
          manifest.id,
          day0 - 3 * 86400,
          100,
          100,
          100,
          1,
          day0 - 3 * 86400 + 50000,
          100,
          day0 - 3 * 86400 + 50000,
        );

        // Day -2: RED overshoot (predicted 100, actual 120, no 429) -> delta +20%
        insertSnap.run(
          manifest.id,
          day0 - 2 * 86400,
          100,
          100,
          120,
          0,
          null,
          null,
          day0 - 2 * 86400 + 60000,
        );

        // Day -1: RED early exhaustion (predicted 100, exhausted at 40) -> delta -60%
        insertSnap.run(
          manifest.id,
          day0 - 1 * 86400,
          100,
          40,
          40,
          1,
          day0 - 1 * 86400 + 20000,
          40,
          day0 - 1 * 86400 + 20000,
        );

        // Day 0 (today): NEUTRAL (predicted 100, actual 30, no 429) -> delta null
        insertSnap.run(
          manifest.id,
          day0,
          100,
          100,
          30,
          0,
          null,
          null,
          nowSec,
        );

        const report = getQuotaCalibrationReport(db, {
          nowSec,
          providerId: manifest.id,
          granularity: 'day',
          range: '7d',
        });

        assert.equal(report.summary.totalBuckets, 4);
        assert.equal(report.summary.evaluatedBuckets, 3);
        assert.equal(report.summary.greenCount, 1);
        assert.equal(report.summary.redCount, 2);
        assert.equal(report.summary.neutralCount, 1);
        assert.equal(report.summary.accuracyPct, 33.33);
        assert.equal(report.summary.meanAbsErrorPct, 26.67);

        const buckets = report.providers[0]!.buckets;
        assert.equal(buckets.length, 4);

        assert.equal(buckets[0]!.status, 'green');
        assert.equal(buckets[0]!.deltaPct, 0);

        assert.equal(buckets[1]!.status, 'red');
        assert.equal(buckets[1]!.deltaPct, 20);

        assert.equal(buckets[2]!.status, 'red');
        assert.equal(buckets[2]!.deltaPct, -60);

        assert.equal(buckets[3]!.status, 'neutral');
        assert.equal(buckets[3]!.deltaPct, null);
      } finally {
        db.close();
      }
    });

    it('caps hourly range=30d at 168 buckets and supports token-based providers', () => {
      const db = openDatabase(':memory:');
      const hour0 = Math.floor(Date.UTC(2026, 10, 27, 18, 0, 0) / 1000);
      const nowSec = hour0 + 300;

      try {
        const userId = randomUUID();
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at)
           VALUES (?, 'admin', 'hash', 'admin', ?)`,
        ).run(userId, hour0 - 300 * 3600);

        const manifest = buildManifest({
          id: 'tok-hourly',
          name: 'Hourly Tokens Provider',
          rateLimitKind: 'tokens',
          rateLimitWindows: ['hour'],
        });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(manifest.id, manifest.name, JSON.stringify(manifest), hour0 - 300 * 3600);

        const keyId = randomUUID();
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, status, created_at)
           VALUES (?, ?, 'Tok Key', ?, '5678', 1000, 'active', ?)`,
        ).run(keyId, manifest.id, encryptSecret('tok-secret-5678', randomBytes(32)), hour0 - 300 * 3600);

        // Insert one snapshot 200 hours ago (should be excluded by 168h cap) and one 10 hours ago (included)
        const insertSnap = db.prepare(
          `INSERT INTO quota_calibration_snapshots (
             provider_id, granularity, bucket_start, unit,
             predicted_limit, latest_predicted_limit, confidence, usable_keys_count,
             actual_used, all_keys_exhausted, exhausted_at, exhausted_used, updated_at
           ) VALUES (?, 'hour', ?, 'tokens', 1000, 1000, 'configured', 1, 1000, 1, ?, 1000, ?)`,
        );
        insertSnap.run(manifest.id, hour0 - 200 * 3600, hour0 - 200 * 3600 + 60, hour0 - 200 * 3600 + 60);
        insertSnap.run(manifest.id, hour0 - 10 * 3600, hour0 - 10 * 3600 + 60, hour0 - 10 * 3600 + 60);

        // Record token usage in the current hour
        db.prepare(
          `INSERT INTO usage_logs (
             user_id, provider_id, provider_key_id, model_full_id,
             prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens,
             duration_ms, status, created_at
           ) VALUES (?, ?, ?, 'tok-hourly/cal-model', 200, 150, 50, 0, 80, 'ok', ?)`,
        ).run(userId, manifest.id, keyId, nowSec);

        const report = getQuotaCalibrationReport(db, {
          nowSec,
          providerId: manifest.id,
          granularity: 'hour',
          range: '30d',
        });

        assert.equal(report.granularity, 'hour');
        assert.equal(report.range, '30d');
        const prov = report.providers[0]!;
        assert.equal(prov.unit, 'tokens');
        assert.equal(prov.activeWindow, 'hour');
        // Should only include the bucket 10h ago + current hour (200h ago excluded by 168h cap)
        assert.equal(prov.buckets.length, 2);
        assert.equal(prov.buckets[0]!.bucketStart, hour0 - 10 * 3600);
        assert.equal(prov.buckets[0]!.status, 'green');
        assert.equal(prov.buckets[1]!.bucketStart, hour0);
        assert.equal(prov.buckets[1]!.actualUsed, 400); // 200 + 150 + 50
        assert.equal(prov.buckets[1]!.predictedLimit, 1000);
        assert.equal(prov.buckets[1]!.status, 'neutral');
      } finally {
        db.close();
      }
    });
  });

  describe('End-to-end /v1/chat/completions & /v1/embeddings exhaustion hooks', () => {
    it('records GREEN bucket when /v1/chat/completions exhausts all keys with 429 right at predicted limit', async () => {
      const db = openDatabase(':memory:');
      const masterKey = randomBytes(32);
      let clockMs = Date.UTC(2026, 10, 27, 14, 0, 0);
      const callsByAuth = new Map<string, number>();

      try {
        const mockUpstream = await startMockServer((req, res) => {
          const auth = String(req.headers.authorization ?? '');
          const count = (callsByAuth.get(auth) ?? 0) + 1;
          callsByAuth.set(auth, count);

          // Each key succeeds 2 times, then returns 429 on 3rd attempt (total 4 successes across 2 keys)
          if (count <= 2) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: `chatcmpl-${count}`,
                object: 'chat.completion',
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'ok' },
                    finish_reason: 'stop',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              }),
            );
            return;
          }

          res.writeHead(429, {
            'Content-Type': 'application/json',
            'retry-after': '86400',
          });
          res.end(JSON.stringify({ error: { message: 'Daily request limit reached' } }));
        });

        const app = createApp({
          db,
          masterKey,
          now: () => clockMs,
          allowLocalhostUpstreamsForTests: true,
          fetchImpl: createOfflineFetch(),
        });

        // Setup admin & internal API key
        const setupRes = await app.request('http://localhost/api/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
        });
        assert.equal(setupRes.status, 201);
        const adminCookie = extractCookiePair(setupRes.headers.get('set-cookie'));

        const keyCreateRes = await app.request('http://localhost/api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ name: 'cal-test-key' }),
        });
        assert.equal(keyCreateRes.status, 201);
        const { rawKey: internalKey } = (await keyCreateRes.json()) as { rawKey: string };

        // Install provider with 2 keys (dailyQuotaLimit: 2 each -> predictedLimit: 4)
        const manifest = buildManifest({
          id: 'e2e-req-prov',
          name: 'E2E Requests Provider',
          baseUrl: mockUpstream.url,
          rateLimitKind: 'requests',
          rateLimitWindows: ['day'],
        });
        const provRes = await app.request('http://localhost/api/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify(manifest),
        });
        assert.equal(provRes.status, 201);

        for (const [idx, secret] of ['upstream-key-alpha', 'upstream-key-beta'].entries()) {
          const addKeyRes = await app.request(
            `http://localhost/api/providers/${manifest.id}/keys`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
              body: JSON.stringify({
                label: `Key ${idx + 1}`,
                secret,
                dailyQuotaLimit: 2,
                status: 'active',
              }),
            },
          );
          assert.equal(addKeyRes.status, 201);
        }

        const detectRes = await app.request(
          `http://localhost/api/providers/${manifest.id}/detect-models`,
          { method: 'POST', headers: { Cookie: adminCookie } },
        );
        assert.equal(detectRes.status, 200);

        // Send 4 successful requests (Key 1 handles #1, #2; on #3 Key 1 hits 429 and fails over to Key 2; Key 2 handles #3, #4)
        for (let i = 0; i < 4; i++) {
          clockMs += 1000;
          const chatRes = await app.request('http://localhost/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${internalKey}`,
            },
            body: JSON.stringify({
              model: `${manifest.id}/cal-model`,
              messages: [{ role: 'user', content: `ping ${i + 1}` }],
            }),
          });
          assert.equal(chatRes.status, 200, `Expected 200 on request #${i + 1}`);
        }

        // Request #5 exhausts the remaining active key (Key 2) with 429 -> all keys exhausted!
        clockMs += 1000;
        const exhaustedRes = await app.request('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${internalKey}`,
          },
          body: JSON.stringify({
            model: `${manifest.id}/cal-model`,
            messages: [{ role: 'user', content: 'ping 5' }],
          }),
        });
        assert.equal(exhaustedRes.status, 429);

        // Query GET /api/admin/quota-calibration
        const reportRes = await app.request(
          `http://localhost/api/admin/quota-calibration?providerId=${manifest.id}&granularity=day&range=7d`,
          { headers: { Cookie: adminCookie } },
        );
        assert.equal(reportRes.status, 200);
        const report = (await reportRes.json()) as QuotaCalibrationReport;

        assert.equal(report.providers.length, 1);
        const prov = report.providers[0]!;
        assert.equal(prov.providerId, manifest.id);
        assert.equal(prov.buckets.length, 1);

        const bucket = prov.buckets[0]!;
        assert.equal(bucket.predictedLimit, 4);
        assert.equal(bucket.actualUsed, 4);
        assert.equal(bucket.allKeysExhausted, true);
        assert.equal(bucket.exhaustedUsed, 4);
        assert.ok(bucket.exhaustedAt !== null);
        assert.equal(bucket.status, 'green');
        assert.equal(bucket.deltaPct, 0);

        assert.equal(report.summary.greenCount, 1);
        assert.equal(report.summary.redCount, 0);
        assert.equal(report.summary.accuracyPct, 100);
        assert.equal(report.summary.meanAbsErrorPct, 0);
      } finally {
        db.close();
      }
    });

    it('records RED early exhaustion on streaming /v1/chat/completions and /v1/embeddings 429 exhaustion', async () => {
      const db = openDatabase(':memory:');
      const masterKey = randomBytes(32);
      let clockMs = Date.UTC(2026, 10, 27, 16, 0, 0);
      let streamCalls = 0;
      let embedCalls = 0;

      try {
        const mockUpstream = await startMockServer((req, res) => {
          if (req.url === '/chat/completions') {
            streamCalls += 1;
            if (streamCalls <= 2) {
              res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
              res.write(
                `data: ${JSON.stringify({
                  id: `chunk-${streamCalls}`,
                  choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
                })}\n\n`,
              );
              res.end('data: [DONE]\n\n');
              return;
            }
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'retry-after': '86400',
            });
            res.end(JSON.stringify({ error: { message: 'Stream quota exhausted early' } }));
            return;
          }

          if (req.url === '/embeddings') {
            embedCalls += 1;
            if (embedCalls <= 1) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  object: 'list',
                  data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
                  usage: { prompt_tokens: 8, total_tokens: 8 },
                }),
              );
              return;
            }
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'retry-after': '86400',
            });
            res.end(JSON.stringify({ error: { message: 'Embeddings quota exhausted early' } }));
            return;
          }

          res.writeHead(404);
          res.end();
        });

        const app = createApp({
          db,
          masterKey,
          now: () => clockMs,
          allowLocalhostUpstreamsForTests: true,
          fetchImpl: createOfflineFetch(),
        });

        const setupRes = await app.request('http://localhost/api/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
        });
        assert.equal(setupRes.status, 201);
        const adminCookie = extractCookiePair(setupRes.headers.get('set-cookie'));

        const keyCreateRes = await app.request('http://localhost/api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ name: 'stream-embed-key' }),
        });
        assert.equal(keyCreateRes.status, 201);
        const { rawKey: internalKey } = (await keyCreateRes.json()) as { rawKey: string };

        // Provider A (streaming chat): predicted 100 requests/day, exhausts at 2
        const streamManifest = buildManifest({
          id: 'stream-early-prov',
          name: 'Stream Early Provider',
          baseUrl: mockUpstream.url,
        });
        await app.request('http://localhost/api/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify(streamManifest),
        });
        await app.request(`http://localhost/api/providers/${streamManifest.id}/keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            label: 'Stream Key 1',
            secret: 'stream-secret-1',
            dailyQuotaLimit: 100,
            status: 'active',
          }),
        });
        const detectStreamRes = await app.request(
          `http://localhost/api/providers/${streamManifest.id}/detect-models`,
          { method: 'POST', headers: { Cookie: adminCookie } },
        );
        assert.equal(detectStreamRes.status, 200);

        // 2 streaming successes
        for (let i = 0; i < 2; i++) {
          clockMs += 1000;
          const res = await app.request('http://localhost/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${internalKey}`,
            },
            body: JSON.stringify({
              model: `${streamManifest.id}/cal-model`,
              stream: true,
              messages: [{ role: 'user', content: `stream ${i + 1}` }],
            }),
          });
          assert.equal(res.status, 200);
          const bodyText = await res.text();
          assert.ok(bodyText.includes('[DONE]'));
        }

        // 3rd streaming call hits 429
        clockMs += 1000;
        const stream429Res = await app.request('http://localhost/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${internalKey}`,
          },
          body: JSON.stringify({
            model: `${streamManifest.id}/cal-model`,
            stream: true,
            messages: [{ role: 'user', content: 'stream 3' }],
          }),
        });
        assert.equal(stream429Res.status, 429);

        // Provider B (embeddings): predicted 50 requests/day, exhausts at 1
        const embedManifest = buildManifest({
          id: 'embed-early-prov',
          name: 'Embed Early Provider',
          baseUrl: mockUpstream.url,
        });
        await app.request('http://localhost/api/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify(embedManifest),
        });
        await app.request(`http://localhost/api/providers/${embedManifest.id}/keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            label: 'Embed Key 1',
            secret: 'embed-secret-1',
            dailyQuotaLimit: 50,
            status: 'active',
          }),
        });
        const detectEmbedRes = await app.request(
          `http://localhost/api/providers/${embedManifest.id}/detect-models`,
          { method: 'POST', headers: { Cookie: adminCookie } },
        );
        assert.equal(detectEmbedRes.status, 200);

        clockMs += 1000;
        const embOk = await app.request('http://localhost/v1/embeddings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${internalKey}`,
          },
          body: JSON.stringify({
            model: `${embedManifest.id}/cal-model`,
            input: 'hello world',
          }),
        });
        assert.equal(embOk.status, 200);

        clockMs += 1000;
        const emb429 = await app.request('http://localhost/v1/embeddings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${internalKey}`,
          },
          body: JSON.stringify({
            model: `${embedManifest.id}/cal-model`,
            input: 'hello again',
          }),
        });
        assert.equal(emb429.status, 429);

        const reportRes = await app.request(
          'http://localhost/api/admin/quota-calibration?granularity=day&range=7d',
          { headers: { Cookie: adminCookie } },
        );
        assert.equal(reportRes.status, 200);
        const report = (await reportRes.json()) as QuotaCalibrationReport;

        const streamProv = report.providers.find((p) => p.providerId === streamManifest.id);
        assert.ok(streamProv);
        assert.equal(streamProv.buckets[0]!.predictedLimit, 100);
        assert.equal(streamProv.buckets[0]!.actualUsed, 2);
        assert.equal(streamProv.buckets[0]!.exhaustedUsed, 2);
        assert.equal(streamProv.buckets[0]!.allKeysExhausted, true);
        assert.equal(streamProv.buckets[0]!.status, 'red');
        assert.equal(streamProv.buckets[0]!.deltaPct, -98);

        const embedProv = report.providers.find((p) => p.providerId === embedManifest.id);
        assert.ok(embedProv);
        assert.equal(embedProv.buckets[0]!.predictedLimit, 50);
        assert.equal(embedProv.buckets[0]!.actualUsed, 1);
        assert.equal(embedProv.buckets[0]!.exhaustedUsed, 1);
        assert.equal(embedProv.buckets[0]!.allKeysExhausted, true);
        assert.equal(embedProv.buckets[0]!.status, 'red');
        assert.equal(embedProv.buckets[0]!.deltaPct, -98);

        assert.equal(report.summary.redCount, 2);
        assert.equal(report.summary.accuracyPct, 0);
      } finally {
        db.close();
      }
    });

    it('is fail-safe when SQLite fails (never throws on closed database)', () => {
      const db = openDatabase(':memory:');
      db.close();

      assert.doesNotThrow(() => {
        recordQuotaCalibrationObservation(db, {
          providerId: 'any-provider',
          nowSec: Math.floor(Date.now() / 1000),
          exhaustedAllKeys: true,
        });
      });
    });

    it('cascades DELETE FROM providers to quota_calibration_snapshots (no orphan rows)', () => {
      const db = openDatabase(':memory:');
      const nowSec = Math.floor(Date.UTC(2026, 10, 28, 12, 0, 0) / 1000);
      try {
        const manifest = buildManifest({ id: 'cascade-prov', name: 'Cascade Provider' });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(manifest.id, manifest.name, JSON.stringify(manifest), nowSec - 3600);
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, status, created_at)
           VALUES (?, ?, 'Key 1', ?, '1234', 100, 'active', ?)`,
        ).run(randomUUID(), manifest.id, encryptSecret('sec-1234', randomBytes(32)), nowSec - 3600);

        recordQuotaCalibrationObservation(db, {
          providerId: manifest.id,
          nowSec,
          exhaustedAllKeys: false,
        });

        const beforeCount = (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM quota_calibration_snapshots WHERE provider_id = ?`)
            .get(manifest.id) as { cnt: number | bigint }
        ).cnt;
        assert.ok(Number(beforeCount) >= 1);

        db.prepare(`DELETE FROM providers WHERE id = ?`).run(manifest.id);

        const afterCount = (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM quota_calibration_snapshots WHERE provider_id = ?`)
            .get(manifest.id) as { cnt: number | bigint }
        ).cnt;
        assert.equal(Number(afterCount), 0);
      } finally {
        db.close();
      }
    });

    it('prevents hindsight bias on brand-new bucket INSERT when confidence is inferred from the current 429', () => {
      const db = openDatabase(':memory:');
      const day0 = Math.floor(Date.UTC(2026, 10, 28, 0, 0, 0) / 1000);
      const nowSec = day0 + 3600;
      try {
        const userId = randomUUID();
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at)
           VALUES (?, 'admin', 'hash', 'admin', ?)`,
        ).run(userId, day0 - 86400);

        const manifest = buildManifest({
          id: 'inferred-first-prov',
          name: 'Inferred First 429 Provider',
          rateLimitKind: 'requests',
          rateLimitWindows: ['day'],
        });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(manifest.id, manifest.name, JSON.stringify(manifest), day0 - 86400);

        const keyId = randomUUID();
        // No daily_quota_limit configured -> confidence will become 'inferred' after 429
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, ratelimit_remaining, ratelimit_reset_at, status, created_at)
           VALUES (?, ?, 'Inferred Key', ?, '9999', NULL, 0, ?, 'rate_limited', ?)`,
        ).run(keyId, manifest.id, encryptSecret('sec-9999', randomBytes(32)), nowSec + 86400, day0 - 86400);

        // 20 prior requests in today's bucket, but NO calibration snapshot exists yet
        const insertUsage = db.prepare(
          `INSERT INTO usage_logs (
             user_id, provider_id, provider_key_id, model_full_id,
             prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens,
             duration_ms, status, created_at
           ) VALUES (?, ?, ?, 'inferred-first-prov/cal-model', 10, 10, 0, 0, 50, 'ok', ?)`,
        );
        for (let i = 0; i < 20; i++) {
          insertUsage.run(userId, manifest.id, keyId, nowSec - 60);
        }

        // Simulate recordRateLimitEvent having just written an inferred 429 ceiling of 20
        db.prepare(
          `INSERT INTO external_cache (cache_key, payload_json, etag, fetched_at)
           VALUES (?, ?, NULL, ?)`,
        ).run(
          `adaptive_rl:${manifest.id}`,
          JSON.stringify([
            {
              keyId,
              kind: 'quota',
              windowSeconds: 86400,
              windowHint: 'day',
              observedTokens: 400,
              observedRequests: 20,
              resetDeltaSec: 86400,
              createdAt: nowSec,
            },
          ]),
          nowSec,
        );

        // Trigger exhaustion observation on brand-new bucket (INSERT path)
        recordQuotaCalibrationObservation(db, {
          providerId: manifest.id,
          nowSec,
          exhaustedAllKeys: true,
        });

        const report = getQuotaCalibrationReport(db, {
          nowSec,
          providerId: manifest.id,
          granularity: 'day',
          range: '7d',
        });
        const bucket = report.providers[0]!.buckets[0]!;
        assert.equal(bucket.allKeysExhausted, true);
        assert.equal(bucket.exhaustedUsed, 20);
        // Must NOT cheat by freezing predictedLimit=20 from the 429 that just fired!
        assert.equal(bucket.predictedLimit, null);
        assert.equal(bucket.latestPredictedLimit, 20);
        assert.equal(bucket.status, 'neutral');
      } finally {
        db.close();
      }
    });

    it('does NOT seal all_keys_exhausted on short RPM bursts (Retry-After <= 120s), mixed 502+429 failures, or when active keys remain', () => {
      const db = openDatabase(':memory:');
      const day0 = Math.floor(Date.UTC(2026, 10, 28, 0, 0, 0) / 1000);
      const nowSec = day0 + 7200;
      try {
        // Case 1: Single key hit short RPM burst (Retry-After: 60s, kind='burst')
        const burstManifest = buildManifest({ id: 'burst-prov', name: 'Burst Provider' });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(burstManifest.id, burstManifest.name, JSON.stringify(burstManifest), day0 - 3600);
        const burstKeyId = randomUUID();
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, ratelimit_remaining, ratelimit_reset_at, status, created_at)
           VALUES (?, ?, 'Burst Key', ?, '1111', 100, 0, ?, 'rate_limited', ?)`,
        ).run(burstKeyId, burstManifest.id, encryptSecret('sec-1111', randomBytes(32)), nowSec + 60, day0 - 3600);
        db.prepare(
          `INSERT INTO external_cache (cache_key, payload_json, etag, fetched_at)
           VALUES (?, ?, NULL, ?)`,
        ).run(
          `adaptive_rl:${burstManifest.id}`,
          JSON.stringify([
            {
              keyId: burstKeyId,
              kind: 'burst',
              windowSeconds: 60,
              observedTokens: 0,
              observedRequests: 1,
              resetDeltaSec: 60,
              createdAt: nowSec,
            },
          ]),
          nowSec,
        );

        recordQuotaCalibrationObservation(db, {
          providerId: burstManifest.id,
          nowSec,
          exhaustedAllKeys: true,
        });

        const burstReport = getQuotaCalibrationReport(db, {
          nowSec,
          providerId: burstManifest.id,
          granularity: 'day',
          range: '7d',
        });
        assert.equal(burstReport.providers[0]!.buckets[0]!.allKeysExhausted, false);
        assert.equal(burstReport.providers[0]!.buckets[0]!.status, 'neutral');

        // Case 2: Mixed failure — Key 1 had transient 502 (60s backoff, no quota 429), Key 2 hit 429 (86400s)
        const mixedManifest = buildManifest({ id: 'mixed-prov', name: 'Mixed Failure Provider' });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(mixedManifest.id, mixedManifest.name, JSON.stringify(mixedManifest), day0 - 3600);
        const k502 = randomUUID();
        const k429 = randomUUID();
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, ratelimit_remaining, ratelimit_reset_at, status, created_at)
           VALUES (?, ?, 'K502', ?, '2222', 100, 0, ?, 'rate_limited', ?),
                  (?, ?, 'K429', ?, '3333', 100, 0, ?, 'rate_limited', ?)`,
        ).run(
          k502,
          mixedManifest.id,
          encryptSecret('sec-2222', randomBytes(32)),
          nowSec + 60,
          day0 - 3600,
          k429,
          mixedManifest.id,
          encryptSecret('sec-3333', randomBytes(32)),
          nowSec + 86400,
          day0 - 3600,
        );
        db.prepare(
          `INSERT INTO external_cache (cache_key, payload_json, etag, fetched_at)
           VALUES (?, ?, NULL, ?)`,
        ).run(
          `adaptive_rl:${mixedManifest.id}`,
          JSON.stringify([
            {
              keyId: k429,
              kind: 'quota',
              windowSeconds: 86400,
              observedTokens: 0,
              observedRequests: 50,
              resetDeltaSec: 86400,
              createdAt: nowSec,
            },
          ]),
          nowSec,
        );

        recordQuotaCalibrationObservation(db, {
          providerId: mixedManifest.id,
          nowSec,
          exhaustedAllKeys: true,
        });

        const mixedReport = getQuotaCalibrationReport(db, {
          nowSec,
          providerId: mixedManifest.id,
          granularity: 'day',
          range: '7d',
        });
        assert.equal(mixedReport.providers[0]!.buckets[0]!.allKeysExhausted, false);
        assert.equal(mixedReport.providers[0]!.buckets[0]!.status, 'neutral');

        // Case 3: Active key still available in DB -> must NOT seal exhaustion
        const partialManifest = buildManifest({ id: 'partial-prov', name: 'Partial Exhaustion Provider' });
        db.prepare(
          `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
           VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
        ).run(partialManifest.id, partialManifest.name, JSON.stringify(partialManifest), day0 - 3600);
        db.prepare(
          `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, daily_quota_limit, ratelimit_remaining, ratelimit_reset_at, status, created_at)
           VALUES (?, ?, 'Exhausted Key', ?, '4444', 100, 0, ?, 'rate_limited', ?),
                  (?, ?, 'Still Active Key', ?, '5555', 100, NULL, NULL, 'active', ?)`,
        ).run(
          randomUUID(),
          partialManifest.id,
          encryptSecret('sec-4444', randomBytes(32)),
          nowSec + 86400,
          day0 - 3600,
          randomUUID(),
          partialManifest.id,
          encryptSecret('sec-5555', randomBytes(32)),
          day0 - 3600,
        );

        recordQuotaCalibrationObservation(db, {
          providerId: partialManifest.id,
          nowSec,
          exhaustedAllKeys: true,
        });

        const partialReport = getQuotaCalibrationReport(db, {
          nowSec,
          providerId: partialManifest.id,
          granularity: 'day',
          range: '7d',
        });
        assert.equal(partialReport.providers[0]!.buckets[0]!.allKeysExhausted, false);
        assert.equal(partialReport.providers[0]!.buckets[0]!.status, 'neutral');
      } finally {
        db.close();
      }
    });
  });
});
