import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';

import { createApp } from '../core/src/app.js';
import {
  exportEncryptedBackup,
  importEncryptedBackup,
  packBifrostEnvelope,
  unpackBifrostEnvelopeRaw,
} from '../core/src/backup.js';
import { encryptSecret, generateInternalApiKey, hashPassword } from '../core/src/crypto.js';
import { openDatabase } from '../core/src/db.js';
import { waitForPendingPlaygroundStreamsForTests } from '../core/src/playground.js';
import { resetGeneratingChatsForTests } from '../core/src/playground-history.js';
import { resetInFlightQuotaReservationsForTests } from '../core/src/router.js';
import type { DnsLookupFn } from '../core/src/ssrf.js';
import { createOfflineFetch } from './helpers/test-app.js';

const OFFLINE_PUBLIC_DNS: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header to be present');
  return setCookieHeader.split(';')[0]!;
}

function makeSseResponse(frames: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function makeJsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(extraHeaders ?? {}),
    },
  });
}

interface SeedModelSpec {
  providerId: string;
  providerName: string;
  baseUrl: string;
  modelId: string;
  modelName: string;
  modalities?: { input: string[]; output: string[] };
  capabilities?: { tools: boolean; reasoning: boolean; structuredOutput: boolean };
  disabledByAdmin?: boolean;
}

async function setupRoutingFixture(options: {
  fetchImpl: typeof fetch;
  nowMs?: number;
  models?: SeedModelSpec[];
}) {
  const db = openDatabase(':memory:');
  const masterKey = randomBytes(32);
  let clockMs = options.nowMs ?? Date.UTC(2026, 11, 1, 12, 0, 0);
  const nowSec = Math.floor(clockMs / 1000);

  const app = createApp({
    db,
    masterKey,
    fetchImpl: options.fetchImpl,
    dnsLookup: OFFLINE_PUBLIC_DNS,
    now: () => clockMs,
  });

  // Setup admin account
  const setupRes = await app.request('/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-strong-password-123' }),
  });
  assert.equal(setupRes.status, 201);
  const adminCookie = extractCookiePair(setupRes.headers.get('set-cookie'));
  const setupBody = (await setupRes.json()) as { user: { id: string; username: string } };
  const adminUserId = setupBody.user.id;

  // Admin internal API key
  const adminKey = generateInternalApiKey();
  db.prepare(
    `INSERT INTO internal_api_keys (id, user_id, name, key_prefix, key_hash, created_at)
     VALUES (?, ?, 'Admin Key', ?, ?, ?)`,
  ).run(randomUUID(), adminUserId, adminKey.keyPrefix, adminKey.keyHash, nowSec);

  const specs: SeedModelSpec[] = options.models ?? [
    {
      providerId: 'prov-a',
      providerName: 'Provider A',
      baseUrl: 'https://prov-a.example.test/v1',
      modelId: 'model-a',
      modelName: 'Model A (Text)',
      modalities: { input: ['text'], output: ['text'] },
      capabilities: { tools: true, reasoning: false, structuredOutput: false },
    },
    {
      providerId: 'prov-b',
      providerName: 'Provider B',
      baseUrl: 'https://prov-b.example.test/v1',
      modelId: 'model-b',
      modelName: 'Model B (Rate Limit Fallback)',
      modalities: { input: ['text'], output: ['text'] },
      capabilities: { tools: true, reasoning: true, structuredOutput: false },
    },
    {
      providerId: 'prov-c',
      providerName: 'Provider C',
      baseUrl: 'https://prov-c.example.test/v1',
      modelId: 'model-c',
      modelName: 'Model C (Vision)',
      modalities: { input: ['text', 'image'], output: ['text'] },
      capabilities: { tools: false, reasoning: false, structuredOutput: true },
    },
    {
      providerId: 'prov-d',
      providerName: 'Provider D',
      baseUrl: 'https://prov-d.example.test/v1',
      modelId: 'model-d',
      modelName: 'Model D (Other Error Fallback)',
      modalities: { input: ['text'], output: ['text'] },
      capabilities: { tools: false, reasoning: false, structuredOutput: false },
    },
    {
      providerId: 'prov-e',
      providerName: 'Provider E',
      baseUrl: 'https://prov-e.example.test/v1',
      modelId: 'model-e',
      modelName: 'Model E (Catch-All)',
      modalities: { input: ['text'], output: ['text'] },
      capabilities: { tools: false, reasoning: false, structuredOutput: false },
    },
  ];

  const seededProviders = new Set<string>();
  for (const spec of specs) {
    if (!seededProviders.has(spec.providerId)) {
      seededProviders.add(spec.providerId);
      const manifest = {
        schemaVersion: '1.0',
        id: spec.providerId,
        name: spec.providerName,
        packageType: 'official-json',
        baseUrl: spec.baseUrl,
        auth: { type: 'bearer', header: 'Authorization', prefix: 'Bearer ' },
        modelsSource: 'static',
        reviewedAt: '2026-12-01',
        rateLimitKind: 'tokens',
        rateLimitWindows: ['day'],
        staticModels: [{ id: spec.modelId, name: spec.modelName }],
      };
      db.prepare(
        `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
         VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
      ).run(spec.providerId, spec.providerName, JSON.stringify(manifest), nowSec);

      const rawSecret = `sk-secret-${spec.providerId}-super-sensitive-9999`;
      db.prepare(
        `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?)`,
      ).run(
        `key-${spec.providerId}-1`,
        spec.providerId,
        `Key ${spec.providerId}`,
        encryptSecret(rawSecret, masterKey),
        rawSecret.slice(-4),
        nowSec,
      );
    }

    const fullId = `${spec.providerId}/${spec.modelId}`;
    db.prepare(
      `INSERT INTO models (
         full_id, provider_id, model_id, name, context_length, max_output,
         modalities_json, capabilities_json, is_free, first_seen_at, active, disabled_by_admin
       ) VALUES (?, ?, ?, ?, 128000, 8192, ?, ?, 1, ?, 1, ?)`,
    ).run(
      fullId,
      spec.providerId,
      spec.modelId,
      spec.modelName,
      JSON.stringify(spec.modalities ?? { input: ['text'], output: ['text'] }),
      JSON.stringify(spec.capabilities ?? { tools: false, reasoning: false, structuredOutput: false }),
      nowSec,
      spec.disabledByAdmin ? 1 : 0,
    );
  }

  const createGuest = async (opts: {
    username: string;
    allowedModels: string[];
    dailyTokenLimit: number | null;
    enforceStrictQuota?: boolean;
  }) => {
    const guestId = randomUUID();
    const password = 'guest-strong-password-123';
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, daily_token_limit, quota_reset_mode, enforce_strict_quota, created_at)
       VALUES (?, ?, ?, 'guest', ?, 'utc_midnight', ?, ?)`,
    ).run(
      guestId,
      opts.username,
      await hashPassword(password),
      opts.dailyTokenLimit,
      opts.enforceStrictQuota === false ? 0 : 1,
      nowSec,
    );
    for (const m of opts.allowedModels) {
      db.prepare(`INSERT INTO user_model_access (user_id, model_full_id) VALUES (?, ?)`).run(
        guestId,
        m,
      );
    }
    const guestApiKey = generateInternalApiKey();
    db.prepare(
      `INSERT INTO internal_api_keys (id, user_id, name, key_prefix, key_hash, created_at)
       VALUES (?, ?, 'Guest Key', ?, ?, ?)`,
    ).run(randomUUID(), guestId, guestApiKey.keyPrefix, guestApiKey.keyHash, nowSec);

    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: opts.username, password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookiePair(loginRes.headers.get('set-cookie'));

    return {
      userId: guestId,
      cookie,
      rawApiKey: guestApiKey.rawKey,
    };
  };

  return {
    db,
    app,
    masterKey,
    adminCookie,
    adminUserId,
    adminApiKey: adminKey.rawKey,
    nowSec,
    createGuest,
    advanceClockMs: (ms: number) => {
      clockMs += ms;
    },
  };
}

function buildBranchingRoutePayload(slug = 'smart-router') {
  return {
    slug,
    name: 'Smart Conditional Router',
    description: 'Routes by rate limit, modality, other error, and catch-all',
    enabled: true,
    entryNodeId: 'nA',
    maxHops: 6,
    graph: {
      nodes: [
        { id: 'nA', modelFullId: 'prov-a/model-a', label: 'Primary', position: { x: 0, y: 0 } },
        { id: 'nB', modelFullId: 'prov-b/model-b', label: 'RL Fallback', position: { x: 240, y: -120 } },
        { id: 'nC', modelFullId: 'prov-c/model-c', label: 'Vision Fallback', position: { x: 240, y: 0 } },
        { id: 'nD', modelFullId: 'prov-d/model-d', label: 'Error Fallback', position: { x: 240, y: 120 } },
        { id: 'nE', modelFullId: 'prov-e/model-e', label: 'Last Resort', position: { x: 480, y: 0 } },
      ],
      edges: [
        { id: 'e-a-b', sourceNodeId: 'nA', targetNodeId: 'nB', condition: 'on_rate_limit', priority: 0 },
        { id: 'e-a-c', sourceNodeId: 'nA', targetNodeId: 'nC', condition: 'on_modality_unsupported', priority: 0 },
        { id: 'e-a-d', sourceNodeId: 'nA', targetNodeId: 'nD', condition: 'on_other_error', priority: 0 },
        { id: 'e-b-e', sourceNodeId: 'nB', targetNodeId: 'nE', condition: 'on_any_error', priority: 0 },
      ],
    },
  };
}

afterEach(async () => {
  await waitForPendingPlaygroundStreamsForTests();
  resetGeneratingChatsForTests();
  resetInFlightQuotaReservationsForTests();
});

describe('Phase 2 Backend (Issue #129) — Conditional Routing Flows (`route/<slug>`)', () => {
  it('1) validates DAG cycles, self-loops, slug rules, recursive routes, limits, and admin RBAC (401/403)', async () => {
    const fetchImpl = createOfflineFetch();
    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      const guest = await fx.createGuest({
        username: 'guest-rbac',
        allowedModels: ['prov-a/model-a'],
        dailyTokenLimit: 10000,
      });

      // Anonymous gets 401 on all /api/routes endpoints
      for (const [method, path] of [
        ['GET', '/api/routes'],
        ['GET', '/api/routes/missing'],
        ['GET', '/api/routes/missing/usage'],
        ['GET', '/api/routes/missing/executions'],
        ['POST', '/api/routes'],
        ['PUT', '/api/routes/missing'],
        ['DELETE', '/api/routes/missing'],
        ['POST', '/api/routes/missing/simulate'],
      ] as const) {
        const res = await fx.app.request(path, {
          method,
          headers: method === 'POST' || method === 'PUT' ? { 'Content-Type': 'application/json' } : undefined,
          body: method === 'POST' || method === 'PUT' ? '{}' : undefined,
        });
        assert.equal(res.status, 401, `Expected 401 for anonymous ${method} ${path}`);
      }

      // Guest gets 403 on all /api/routes endpoints
      for (const [method, path] of [
        ['GET', '/api/routes'],
        ['GET', '/api/routes/missing'],
        ['GET', '/api/routes/missing/usage'],
        ['GET', '/api/routes/missing/executions'],
        ['POST', '/api/routes'],
        ['PUT', '/api/routes/missing'],
        ['DELETE', '/api/routes/missing'],
        ['POST', '/api/routes/missing/simulate'],
      ] as const) {
        const res = await fx.app.request(path, {
          method,
          headers: {
            Cookie: guest.cookie,
            ...(method === 'POST' || method === 'PUT' ? { 'Content-Type': 'application/json' } : {}),
          },
          body: method === 'POST' || method === 'PUT' ? '{}' : undefined,
        });
        assert.equal(res.status, 403, `Expected 403 for guest ${method} ${path}`);
      }

      const postRoute = (payload: unknown) =>
        fx.app.request('/api/routes', {
          method: 'POST',
          headers: {
            Cookie: fx.adminCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

      // Reject self-loop
      const selfLoopRes = await postRoute({
        slug: 'self-loop',
        name: 'Self Loop',
        entryNodeId: 'n1',
        graph: {
          nodes: [{ id: 'n1', modelFullId: 'prov-a/model-a', position: { x: 0, y: 0 } }],
          edges: [{ id: 'e1', sourceNodeId: 'n1', targetNodeId: 'n1', condition: 'on_any_error', priority: 0 }],
        },
      });
      assert.equal(selfLoopRes.status, 400);

      // Reject 2-cycle (n1 -> n2 -> n1)
      const twoCycleRes = await postRoute({
        slug: 'two-cycle',
        name: 'Two Cycle',
        entryNodeId: 'n1',
        graph: {
          nodes: [
            { id: 'n1', modelFullId: 'prov-a/model-a', position: { x: 0, y: 0 } },
            { id: 'n2', modelFullId: 'prov-b/model-b', position: { x: 100, y: 0 } },
          ],
          edges: [
            { id: 'e1', sourceNodeId: 'n1', targetNodeId: 'n2', condition: 'on_rate_limit', priority: 0 },
            { id: 'e2', sourceNodeId: 'n2', targetNodeId: 'n1', condition: 'on_other_error', priority: 0 },
          ],
        },
      });
      assert.equal(twoCycleRes.status, 400);

      // Reject 3-cycle (n1 -> n2 -> n3 -> n1)
      const threeCycleRes = await postRoute({
        slug: 'three-cycle',
        name: 'Three Cycle',
        entryNodeId: 'n1',
        graph: {
          nodes: [
            { id: 'n1', modelFullId: 'prov-a/model-a', position: { x: 0, y: 0 } },
            { id: 'n2', modelFullId: 'prov-b/model-b', position: { x: 100, y: 0 } },
            { id: 'n3', modelFullId: 'prov-c/model-c', position: { x: 200, y: 0 } },
          ],
          edges: [
            { id: 'e1', sourceNodeId: 'n1', targetNodeId: 'n2', condition: 'on_any_error', priority: 0 },
            { id: 'e2', sourceNodeId: 'n2', targetNodeId: 'n3', condition: 'on_any_error', priority: 0 },
            { id: 'e3', sourceNodeId: 'n3', targetNodeId: 'n1', condition: 'on_any_error', priority: 0 },
          ],
        },
      });
      assert.equal(threeCycleRes.status, 400);

      // Reject invalid slugs
      for (const badSlug of ['a', '-bad', 'bad slug', 'bad/slug', 'x'.repeat(49)]) {
        const res = await postRoute({
          ...buildBranchingRoutePayload('valid-slug'),
          slug: badSlug,
        });
        assert.equal(res.status, 400, `Expected 400 for invalid slug "${badSlug}"`);
      }

      // Reject recursive route/* reference (lowercase and uppercase)
      for (const recModel of ['route/another', 'ROUTE/another']) {
        const res = await postRoute({
          slug: 'no-recursion',
          name: 'No Recursion',
          entryNodeId: 'n1',
          graph: {
            nodes: [{ id: 'n1', modelFullId: recModel, position: { x: 0, y: 0 } }],
            edges: [],
          },
        });
        assert.equal(res.status, 400, `Expected 400 for recursive modelFullId "${recModel}"`);
      }

      // Reject maxHops out of range
      for (const badHops of [0, 17, 1.5, -1]) {
        const res = await postRoute({
          ...buildBranchingRoutePayload('bad-hops'),
          maxHops: badHops,
        });
        assert.equal(res.status, 400, `Expected 400 for maxHops=${badHops}`);
      }

      // Reject > 24 nodes
      const tooManyNodes = Array.from({ length: 25 }, (_, i) => ({
        id: `n${i}`,
        modelFullId: 'prov-a/model-a',
        position: { x: i * 10, y: 0 },
      }));
      const tooManyNodesRes = await postRoute({
        slug: 'too-many-nodes',
        name: 'Too Many Nodes',
        entryNodeId: 'n0',
        graph: { nodes: tooManyNodes, edges: [] },
      });
      assert.equal(tooManyNodesRes.status, 400);

      // Reject > 64 edges
      const validNodes = Array.from({ length: 20 }, (_, i) => ({
        id: `n${i}`,
        modelFullId: 'prov-a/model-a',
        position: { x: i * 10, y: 0 },
      }));
      const tooManyEdges = [];
      let edgeCounter = 0;
      for (let i = 0; i < validNodes.length && edgeCounter < 65; i++) {
        for (let j = i + 1; j < validNodes.length && edgeCounter < 65; j++) {
          tooManyEdges.push({
            id: `e${edgeCounter++}`,
            sourceNodeId: `n${i}`,
            targetNodeId: `n${j}`,
            condition: 'on_any_error',
            priority: edgeCounter,
          });
        }
      }
      const tooManyEdgesRes = await postRoute({
        slug: 'too-many-edges',
        name: 'Too Many Edges',
        entryNodeId: 'n0',
        graph: { nodes: validNodes, edges: tooManyEdges },
      });
      assert.equal(tooManyEdgesRes.status, 400);

      // Reject duplicate slug with 409
      const okCreate = await postRoute(buildBranchingRoutePayload('unique-slug'));
      assert.equal(okCreate.status, 201);
      const dupCreate = await postRoute(buildBranchingRoutePayload('UNIQUE-SLUG'));
      assert.equal(dupCreate.status, 409);
    } finally {
      fx.db.close();
    }
  });

  it('2) supports full Admin CRUD on /api/routes and syncs/cleans user_model_access on slug rename & delete', async () => {
    const fetchImpl = createOfflineFetch();
    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      // Create
      const createRes = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('crud-flow')),
      });
      assert.equal(createRes.status, 201);
      const createdBody = (await createRes.json()) as {
        route: { id: string; slug: string; virtualModelId: string; name: string };
      };
      assert.equal(createdBody.route.slug, 'crud-flow');
      assert.equal(createdBody.route.virtualModelId, 'route/crud-flow');

      // Assign route/crud-flow to a guest via PATCH /api/users/:id
      const guest = await fx.createGuest({
        username: 'guest-crud',
        allowedModels: ['prov-a/model-a'],
        dailyTokenLimit: 50000,
      });
      const patchUserRes = await fx.app.request(`/api/users/${guest.userId}`, {
        method: 'PATCH',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowedModels: ['route/crud-flow'] }),
      });
      assert.equal(patchUserRes.status, 200);

      // List
      const listRes = await fx.app.request('/api/routes', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { routes: Array<{ id: string; slug: string }> };
      assert.equal(listBody.routes.length, 1);
      assert.equal(listBody.routes[0]!.id, createdBody.route.id);

      // Get by ID and by slug
      const getByIdRes = await fx.app.request(`/api/routes/${createdBody.route.id}`, {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(getByIdRes.status, 200);
      const getBySlugRes = await fx.app.request('/api/routes/crud-flow', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(getBySlugRes.status, 200);

      // Update renaming slug -> must update user_model_access atomically
      const updateRes = await fx.app.request(`/api/routes/${createdBody.route.id}`, {
        method: 'PUT',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'crud-flow-renamed',
          name: 'Renamed Flow',
        }),
      });
      assert.equal(updateRes.status, 200);
      const updatedBody = (await updateRes.json()) as {
        route: { slug: string; virtualModelId: string; name: string };
      };
      assert.equal(updatedBody.route.slug, 'crud-flow-renamed');
      assert.equal(updatedBody.route.virtualModelId, 'route/crud-flow-renamed');
      assert.equal(updatedBody.route.name, 'Renamed Flow');

      const accessAfterRename = fx.db
        .prepare(`SELECT model_full_id FROM user_model_access WHERE user_id = ?`)
        .all(guest.userId) as Array<{ model_full_id: string }>;
      assert.deepEqual(
        accessAfterRename.map((r) => r.model_full_id),
        ['route/crud-flow-renamed'],
      );

      // Delete -> must clean up orphan user_model_access entries
      const delRes = await fx.app.request(`/api/routes/${createdBody.route.id}`, {
        method: 'DELETE',
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { ok: boolean; id: string; slug: string };
      assert.equal(delBody.ok, true);
      assert.equal(delBody.slug, 'crud-flow-renamed');

      const accessAfterDelete = fx.db
        .prepare(`SELECT model_full_id FROM user_model_access WHERE user_id = ?`)
        .all(guest.userId) as Array<{ model_full_id: string }>;
      assert.equal(accessAfterDelete.length, 0);
    } finally {
      fx.db.close();
    }
  });

  it('3) exposes enabled routes as virtual route/<slug> models and enforces guest allowedModels isolation', async () => {
    const calls: string[] = [];
    const fetchImpl = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.includes('prov-a.example.test')) {
        return makeJsonResponse({ error: { message: 'rate limited' } }, 429);
      }
      if (url.includes('prov-b.example.test')) {
        return makeJsonResponse({
          id: 'chatcmpl-b',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'from-b' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }
      return undefined;
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      // Create enabled route and disabled route
      const createEnabled = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('public-flow')),
      });
      assert.equal(createEnabled.status, 201);

      const createDisabled = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...buildBranchingRoutePayload('disabled-flow'),
          enabled: false,
        }),
      });
      assert.equal(createDisabled.status, 201);

      // Admin sees enabled route in /v1/models and /api/models, NOT disabled route
      const v1AdminRes = await fx.app.request('/v1/models', {
        headers: { Authorization: `Bearer ${fx.adminApiKey}` },
      });
      assert.equal(v1AdminRes.status, 200);
      const v1AdminBody = (await v1AdminRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      const publicV1 = v1AdminBody.data.find((m) => m.id === 'route/public-flow');
      assert.ok(publicV1, 'Expected route/public-flow in /v1/models');
      assert.equal(publicV1.owned_by, 'bifrost-route');
      assert.equal(
        v1AdminBody.data.some((m) => m.id === 'route/disabled-flow'),
        false,
        'Disabled route must not appear in /v1/models',
      );

      const apiAdminModelsRes = await fx.app.request('/api/models', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(apiAdminModelsRes.status, 200);
      const apiAdminModels = (await apiAdminModelsRes.json()) as {
        models: Array<{
          fullId: string;
          providerId: string;
          providerName: string;
          isVirtualRoute?: boolean;
          routeSlug?: string;
          routeNodeCount?: number;
          routeModels?: string[];
          available?: boolean;
          modalities: { input: string[]; output: string[] };
          capabilities: { tools: boolean; reasoning: boolean; structuredOutput: boolean };
        }>;
      };
      const virtualEntry = apiAdminModels.models.find((m) => m.fullId === 'route/public-flow');
      assert.ok(virtualEntry, 'Expected route/public-flow in /api/models');
      assert.equal(virtualEntry.providerId, 'route');
      assert.equal(virtualEntry.providerName, 'Rutas');
      assert.equal(virtualEntry.isVirtualRoute, true);
      assert.equal(virtualEntry.routeSlug, 'public-flow');
      assert.equal(virtualEntry.routeNodeCount, 5);
      assert.equal(virtualEntry.available, true);
      assert.ok(virtualEntry.modalities.input.includes('image'));
      assert.equal(virtualEntry.capabilities.tools, true);
      assert.equal(virtualEntry.capabilities.reasoning, true);
      assert.equal(virtualEntry.capabilities.structuredOutput, true);

      // GET /api/models/:id works both raw slash and URL-encoded
      const detailSlashRes = await fx.app.request('/api/models/route/public-flow', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(detailSlashRes.status, 200);
      const detailEncodedRes = await fx.app.request(
        `/api/models/${encodeURIComponent('route/public-flow')}`,
        { headers: { Cookie: fx.adminCookie } },
      );
      assert.equal(detailEncodedRes.status, 200);
      const disabledDetailRes = await fx.app.request('/api/models/route/disabled-flow', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(disabledDetailRes.status, 404);

      // Guest WITH access ONLY to route/public-flow (NO direct access to prov-a/model-a or prov-b/model-b)
      const allowedGuest = await fx.createGuest({
        username: 'guest-allowed',
        allowedModels: ['route/public-flow'],
        dailyTokenLimit: 10000,
      });

      const v1AllowedRes = await fx.app.request('/v1/models', {
        headers: { Authorization: `Bearer ${allowedGuest.rawApiKey}` },
      });
      assert.equal(v1AllowedRes.status, 200);
      const v1AllowedBody = (await v1AllowedRes.json()) as { data: Array<{ id: string }> };
      assert.deepEqual(
        v1AllowedBody.data.map((m) => m.id),
        ['route/public-flow'],
      );

      // Allowed guest can execute route/public-flow even across internal failover models
      const chatRes = await fx.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${allowedGuest.rawApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'route/public-flow',
          messages: [{ role: 'user', content: 'hello' }],
          stream: false,
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.equal(chatRes.headers.get('x-bifrost-route'), 'public-flow');
      assert.equal(chatRes.headers.get('x-bifrost-resolved-model'), 'prov-b/model-b');
      assert.equal(chatRes.headers.get('x-bifrost-route-hops'), '2');
      assert.equal(calls.length, 2);

      // Guest WITHOUT access to route/public-flow cannot see or execute it (403)
      const deniedGuest = await fx.createGuest({
        username: 'guest-denied',
        allowedModels: ['prov-a/model-a'],
        dailyTokenLimit: 10000,
      });

      const v1DeniedRes = await fx.app.request('/v1/models', {
        headers: { Authorization: `Bearer ${deniedGuest.rawApiKey}` },
      });
      const v1DeniedBody = (await v1DeniedRes.json()) as { data: Array<{ id: string }> };
      assert.equal(
        v1DeniedBody.data.some((m) => m.id === 'route/public-flow'),
        false,
      );

      const deniedDetailRes = await fx.app.request('/api/models/route/public-flow', {
        headers: { Cookie: deniedGuest.cookie },
      });
      assert.equal(deniedDetailRes.status, 403);

      const deniedChatRes = await fx.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${deniedGuest.rawApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'route/public-flow',
          messages: [{ role: 'user', content: 'blocked' }],
          stream: false,
        }),
      });
      assert.equal(deniedChatRes.status, 403);
      const deniedChatBody = (await deniedChatRes.json()) as { error: { code: string } };
      assert.equal(deniedChatBody.error.code, 'model_access_denied');
    } finally {
      fx.db.close();
    }
  });

  it('4) routes conditionally on 429, modality_not_supported, 502, multi-hop chains, respects maxHops & admin-disabled models, and returns safe route_trace', async () => {
    let scenario: 'rate_limit' | 'modality' | 'other_error' | 'chain_3' | 'all_fail' = 'rate_limit';
    const fetchImpl = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.includes('prov-a.example.test')) {
        if (scenario === 'rate_limit' || scenario === 'chain_3' || scenario === 'all_fail') {
          return makeJsonResponse({ error: { message: 'Too many requests', type: 'rate_limit_error' } }, 429);
        }
        if (scenario === 'modality') {
          return makeJsonResponse(
            {
              error: {
                message: 'Model does not support image input.',
                type: 'invalid_request_error',
                code: 'invalid_request_error',
              },
            },
            400,
          );
        }
        return makeJsonResponse({ error: { message: 'Bad Gateway upstream' } }, 502);
      }

      if (url.includes('prov-b.example.test')) {
        if (scenario === 'chain_3' || scenario === 'all_fail') {
          return makeJsonResponse({ error: { message: 'Upstream 502 with sk-secret-prov-b-super-sensitive-9999' } }, 502);
        }
        return makeJsonResponse({
          id: 'ok-b',
          choices: [{ index: 0, message: { role: 'assistant', content: 'resolved-B' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      }

      if (url.includes('prov-c.example.test')) {
        return makeJsonResponse({
          id: 'ok-c',
          choices: [{ index: 0, message: { role: 'assistant', content: 'resolved-C' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      }

      if (url.includes('prov-d.example.test')) {
        return makeJsonResponse({
          id: 'ok-d',
          choices: [{ index: 0, message: { role: 'assistant', content: 'resolved-D' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      }

      if (url.includes('prov-e.example.test')) {
        if (scenario === 'all_fail') {
          return makeJsonResponse({ error: { message: 'Provider E unavailable' } }, 503);
        }
        return makeJsonResponse({
          id: 'ok-e',
          choices: [{ index: 0, message: { role: 'assistant', content: 'resolved-E' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      }

      return undefined;
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      const createRes = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('branch-flow')),
      });
      assert.equal(createRes.status, 201);

      const runChat = (slug = 'branch-flow') =>
        fx.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${fx.adminApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: `route/${slug}`,
            messages: [{ role: 'user', content: 'test' }],
            stream: false,
          }),
        });

      const resetKeys = () => {
        fx.db.prepare(`UPDATE provider_keys SET status = 'active', ratelimit_reset_at = NULL`).run();
      };

      // Case A: 429 -> on_rate_limit -> B
      scenario = 'rate_limit';
      const resRL = await runChat();
      assert.equal(resRL.status, 200);
      assert.equal(resRL.headers.get('x-bifrost-route'), 'branch-flow');
      assert.equal(resRL.headers.get('x-bifrost-resolved-model'), 'prov-b/model-b');
      assert.equal(resRL.headers.get('x-bifrost-route-hops'), '2');

      const usageRes = await fx.app.request('/api/routes/branch-flow/usage?range=today', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(usageRes.status, 200);
      const usage = (await usageRes.json()) as {
        totals: { completionTokens: number };
        nodes: Array<{ nodeId: string; modelFullId: string; completionTokens: number }>;
      };
      assert.ok(usage.totals.completionTokens > 0);
      assert.ok(usage.nodes.some((node) =>
        node.modelFullId === 'prov-b/model-b' && node.nodeId === 'nB' && node.completionTokens > 0,
      ));

      const executionRes = await fx.app.request('/api/routes/branch-flow/executions', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(executionRes.status, 200);
      const execution = (await executionRes.json()) as {
        summary: { requests: number; succeeded: number; failed: number; withFallback: number };
        executions: Array<{
          id: string;
          outcome: string;
          resolvedModelFullId: string;
          steps: Array<{ nodeId: string; errorCategory: string | null; matchedCondition?: string }>;
        }>;
      };
      assert.equal(execution.summary.requests, 1);
      assert.equal(execution.summary.succeeded, 1);
      assert.equal(execution.summary.failed, 0);
      assert.equal(execution.summary.withFallback, 1);
      const [run] = execution.executions;
      assert.ok(run);
      assert.equal(run.resolvedModelFullId, 'prov-b/model-b');
      assert.deepEqual(run.steps.map((step) => step.nodeId), ['nA', 'nB']);
      assert.equal(run.steps[0]?.matchedCondition, 'on_rate_limit');
      assert.equal(run.steps[1]?.errorCategory, null);
      assert.ok(fx.db.prepare('SELECT id FROM usage_logs WHERE route_execution_id = ?').get(run.id));

      // Case B: modality_not_supported -> on_modality_unsupported -> C
      resetKeys();
      scenario = 'modality';
      const resMod = await runChat();
      assert.equal(resMod.status, 200);
      assert.equal(resMod.headers.get('x-bifrost-resolved-model'), 'prov-c/model-c');
      assert.equal(resMod.headers.get('x-bifrost-route-hops'), '2');

      // Case C: 502 -> on_other_error -> D
      resetKeys();
      scenario = 'other_error';
      const resOther = await runChat();
      assert.equal(resOther.status, 200);
      assert.equal(resOther.headers.get('x-bifrost-resolved-model'), 'prov-d/model-d');
      assert.equal(resOther.headers.get('x-bifrost-route-hops'), '2');

      // Case D: multi-hop A (429) -> B (502) -> E (on_any_error) in 3 hops
      resetKeys();
      scenario = 'chain_3';
      const resChain = await runChat();
      assert.equal(resChain.status, 200);
      assert.equal(resChain.headers.get('x-bifrost-resolved-model'), 'prov-e/model-e');
      assert.equal(resChain.headers.get('x-bifrost-route-hops'), '3');

      // Case E: terminal failure returns safe route_trace with zero secrets
      resetKeys();
      scenario = 'all_fail';
      const resFail = await runChat();
      assert.equal(resFail.status, 502);
      assert.equal(resFail.headers.get('x-bifrost-route'), 'branch-flow');
      assert.equal(resFail.headers.get('x-bifrost-route-hops'), '3');
      const failText = await resFail.text();
      assert.equal(failText.includes('super-sensitive'), false, 'Secret must never leak in route error');
      const failJson = JSON.parse(failText) as {
        route_trace: Array<{ hop: number; nodeId: string; modelFullId: string; errorCategory: string; status: number }>;
        error: { route_trace: Array<{ hop: number; nodeId: string }> };
      };
      assert.equal(failJson.route_trace.length, 3);
      assert.deepEqual(
        failJson.route_trace.map((t) => [t.hop, t.nodeId, t.errorCategory]),
        [
          [1, 'nA', 'rate_limit'],
          [2, 'nB', 'other_error'],
          [3, 'nE', 'other_error'],
        ],
      );
      assert.equal(failJson.error.route_trace.length, 3);

      // Case F: maxHops = 2 stops before reaching 3rd node E
      resetKeys();
      const createCapped = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...buildBranchingRoutePayload('capped-flow'),
          maxHops: 2,
        }),
      });
      assert.equal(createCapped.status, 201);
      scenario = 'chain_3';
      const resCapped = await runChat('capped-flow');
      assert.equal(resCapped.status, 502);
      assert.equal(resCapped.headers.get('x-bifrost-route-hops'), '2');
      const cappedJson = (await resCapped.json()) as { route_trace: Array<{ nodeId: string }> };
      assert.deepEqual(
        cappedJson.route_trace.map((t) => t.nodeId),
        ['nA', 'nB'],
      );

      // Case G: disabled_by_admin on entry model A is respected and fails over via on_other_error -> D
      resetKeys();
      fx.db.prepare(`UPDATE models SET disabled_by_admin = 1 WHERE full_id = 'prov-a/model-a'`).run();
      const resDisabledModel = await runChat();
      assert.equal(resDisabledModel.status, 200);
      assert.equal(resDisabledModel.headers.get('x-bifrost-resolved-model'), 'prov-d/model-d');
      assert.equal(resDisabledModel.headers.get('x-bifrost-route-hops'), '2');
    } finally {
      fx.db.close();
    }
  });

  it('5) NEVER bypasses a guest user UTC daily quota via route failover (stops immediately with 429)', async () => {
    const upstreamCalls: string[] = [];
    const fetchImpl = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      upstreamCalls.push(url);
      return makeJsonResponse({
        id: 'should-not-run',
        choices: [{ index: 0, message: { role: 'assistant', content: 'oops' }, finish_reason: 'stop' }],
      });
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      const createRes = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('quota-guard-flow')),
      });
      assert.equal(createRes.status, 201);

      // Case 5a: Guest whose daily UTC quota is already exhausted in usage_logs
      const exhaustedGuest = await fx.createGuest({
        username: 'guest-exhausted',
        allowedModels: ['route/quota-guard-flow'],
        dailyTokenLimit: 100,
      });
      fx.db
        .prepare(
          `INSERT INTO usage_logs (
             user_id, provider_id, model_full_id, prompt_tokens, completion_tokens,
             reasoning_tokens, cached_tokens, duration_ms, status, created_at
           ) VALUES (?, 'prov-a', 'prov-a/model-a', 60, 50, 0, 0, 100, 'ok', ?)`,
        )
        .run(exhaustedGuest.userId, fx.nowSec);

      const resExhausted = await fx.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${exhaustedGuest.rawApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'route/quota-guard-flow',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });
      assert.equal(resExhausted.status, 429);
      const bodyExhausted = (await resExhausted.json()) as { error: { code: string; type: string } };
      assert.equal(bodyExhausted.error.type, 'quota_exceeded');
      assert.equal(upstreamCalls.length, 0, 'Exhausted guest must trigger 0 upstream calls');
      assert.equal(fx.db.prepare('SELECT COUNT(*) AS count FROM route_executions').get()?.count, 0);

      // Case 5b: Guest with 10 tokens remaining on strict quota sends a 100-token prompt (triggers hop-level 429)
      const strictGuest = await fx.createGuest({
        username: 'guest-strict',
        allowedModels: ['route/quota-guard-flow'],
        dailyTokenLimit: 10,
        enforceStrictQuota: true,
      });
      const resStrict = await fx.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${strictGuest.rawApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'route/quota-guard-flow',
          messages: [{ role: 'user', content: 'x'.repeat(200) }],
          stream: false,
        }),
      });
      assert.equal(resStrict.status, 429);
      assert.equal(resStrict.headers.get('x-bifrost-route'), 'quota-guard-flow');
      assert.equal(resStrict.headers.get('x-bifrost-route-hops'), '1');
      assert.equal(upstreamCalls.length, 0, 'Strict quota breach on hop 1 must NOT jump to node B');
      const rejected = fx.db.prepare('SELECT outcome, steps_json FROM route_executions').get();
      assert.equal(rejected?.outcome, 'quota_rejected');
      const rejectedSteps = JSON.parse(String(rejected?.steps_json)) as Array<{ status: number }>;
      assert.equal(rejectedSteps.length, 1);
      assert.equal(rejectedSteps[0]?.status, 429);
    } finally {
      fx.db.close();
    }
  });

  it('6) performs transparent SSE pre-first-token failover on inline errors and NEVER switches mid-stream after first token', async () => {
    let mode: 'inline_modality' | 'inline_429' | 'mid_stream_drop' = 'inline_modality';
    const upstreamHits: string[] = [];

    const fetchImpl = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      upstreamHits.push(url);

      if (url.includes('prov-a.example.test')) {
        if (mode === 'inline_modality') {
          return makeSseResponse([
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
            'data: {"error":{"message":"Model does not support image inputs","type":"invalid_request_error","code":400}}\n\n',
          ]);
        }
        if (mode === 'inline_429') {
          return makeSseResponse([
            'data: {"error":{"message":"Rate limit exceeded inline","type":"rate_limit_error","code":429}}\n\n',
          ]);
        }
        // mid_stream_drop: emits substantive token first, then fails mid-stream
        return makeSseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"Partial token "},"finish_reason":null}]}\n\n',
          'data: {"error":{"message":"Connection dropped mid-stream","type":"server_error","code":500}}\n\n',
        ]);
      }

      if (url.includes('prov-b.example.test')) {
        return makeSseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"Stream from B"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }

      if (url.includes('prov-c.example.test')) {
        return makeSseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"Vision stream from C"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }

      return undefined;
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      const createRes = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('sse-flow')),
      });
      assert.equal(createRes.status, 201);

      const runStream = () =>
        fx.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${fx.adminApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'route/sse-flow',
            messages: [{ role: 'user', content: 'stream test' }],
            stream: true,
          }),
        });

      // 6a: Pre-token inline modality_not_supported -> fails over to C
      mode = 'inline_modality';
      upstreamHits.length = 0;
      const resMod = await runStream();
      assert.equal(resMod.status, 200);
      assert.equal(resMod.headers.get('x-bifrost-route'), 'sse-flow');
      assert.equal(resMod.headers.get('x-bifrost-resolved-model'), 'prov-c/model-c');
      assert.equal(resMod.headers.get('x-bifrost-route-hops'), '2');
      const bodyMod = await resMod.text();
      assert.ok(bodyMod.includes('Vision stream from C'));
      assert.equal(bodyMod.includes('does not support image'), false);

      // 6b: Pre-token inline 429 -> fails over to B
      fx.db.prepare(`UPDATE provider_keys SET status = 'active', ratelimit_reset_at = NULL`).run();
      mode = 'inline_429';
      upstreamHits.length = 0;
      const resRl = await runStream();
      assert.equal(resRl.status, 200);
      assert.equal(resRl.headers.get('x-bifrost-resolved-model'), 'prov-b/model-b');
      assert.equal(resRl.headers.get('x-bifrost-route-hops'), '2');
      const bodyRl = await resRl.text();
      assert.ok(bodyRl.includes('Stream from B'));

      // 6c: Mid-stream drop AFTER first token -> commits to A and NEVER switches to B/D
      fx.db.prepare(`UPDATE provider_keys SET status = 'active', ratelimit_reset_at = NULL`).run();
      mode = 'mid_stream_drop';
      upstreamHits.length = 0;
      const resMid = await runStream();
      assert.equal(resMid.status, 200);
      assert.equal(resMid.headers.get('x-bifrost-resolved-model'), 'prov-a/model-a');
      assert.equal(resMid.headers.get('x-bifrost-route-hops'), '1');
      const bodyMid = await resMid.text();
      assert.ok(bodyMid.includes('Partial token '));
      const interrupted = fx.db.prepare(
        'SELECT outcome, steps_json FROM route_executions ORDER BY sequence DESC LIMIT 1',
      ).get();
      assert.equal(interrupted?.outcome, 'error');
      const interruptedSteps = JSON.parse(String(interrupted?.steps_json)) as Array<{
        status: number;
        errorCategory: string;
      }>;
      assert.equal(interruptedSteps[0]?.status, 200);
      assert.equal(interruptedSteps[0]?.errorCategory, 'stream_error');
      assert.equal(
        upstreamHits.some((u) => !u.includes('prov-a.example.test')),
        false,
        'Must NEVER switch model after first token has been emitted',
      );
    } finally {
      fx.db.close();
    }
  });

  it('7) executes route/<slug> via POST /api/playground/chat in buffered and streaming modes', async () => {
    const fetchImpl = createOfflineFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as { stream?: boolean }) : {};

      if (url.includes('prov-a.example.test')) {
        return makeJsonResponse({ error: { message: 'rate limited' } }, 429);
      }
      if (url.includes('prov-b.example.test')) {
        if (parsedBody.stream) {
          return makeSseResponse([
            'data: {"choices":[{"index":0,"delta":{"content":"Playground SSE via B"},"finish_reason":null}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        return makeJsonResponse({
          id: 'pg-b',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Playground JSON via B' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        });
      }
      return undefined;
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    try {
      const createRes = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('pg-flow')),
      });
      assert.equal(createRes.status, 201);

      // Buffered playground chat
      const bufRes = await fx.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'route/pg-flow',
          messages: [{ role: 'user', content: 'hello buffered' }],
          stream: false,
        }),
      });
      assert.equal(bufRes.status, 200);
      assert.equal(bufRes.headers.get('x-bifrost-route'), 'pg-flow');
      assert.equal(bufRes.headers.get('x-bifrost-resolved-model'), 'prov-b/model-b');
      assert.equal(bufRes.headers.get('x-bifrost-route-hops'), '2');
      const bufJson = (await bufRes.json()) as { content: string };
      assert.equal(bufJson.content, 'Playground JSON via B');

      for (const model of ['prov-b/model-b', 'route/pg-flow-two']) {
        if (model.startsWith('route/')) {
          const secondRoute = await fx.app.request('/api/routes', {
            method: 'POST',
            headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify(buildBranchingRoutePayload('pg-flow-two')),
          });
          assert.equal(secondRoute.status, 201);
          fx.db.prepare("UPDATE provider_keys SET status = 'active', ratelimit_reset_at = NULL").run();
        }
        const response = await fx.app.request('/api/playground/chat', {
          method: 'POST',
          headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'hello buffered' }],
            stream: false,
          }),
        });
        assert.equal(response.status, 200);
        await response.json();
      }

      for (const slug of ['pg-flow', 'pg-flow-two']) {
        const response = await fx.app.request(`/api/routes/${slug}/usage`, {
          headers: { Cookie: fx.adminCookie },
        });
        assert.equal(response.status, 200);
        const usage = (await response.json()) as {
          totals: { promptTokens: number; completionTokens: number; totalTokens: number };
          nodes: Array<{
            modelFullId: string;
            tokenSharePct: number | null;
            avgTokensPerSec: number | null;
          }>;
        };
        assert.equal(usage.totals.promptTokens, 12);
        assert.equal(usage.totals.completionTokens, 6);
        assert.equal(usage.totals.totalTokens, 18);
        const model = usage.nodes.find((node) => node.modelFullId === 'prov-b/model-b');
        assert.equal(model?.tokenSharePct, 100);
        assert.ok(model?.avgTokensPerSec && model.avgTokensPerSec > 0);
      }

      // Streaming playground chat
      fx.db.prepare(`UPDATE provider_keys SET status = 'active', ratelimit_reset_at = NULL`).run();
      const sseRes = await fx.app.request('/api/playground/chat', {
        method: 'POST',
        headers: {
          Cookie: fx.adminCookie,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: 'route/pg-flow',
          messages: [{ role: 'user', content: 'hello stream' }],
          stream: true,
        }),
      });
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get('x-bifrost-route'), 'pg-flow');
      assert.equal(sseRes.headers.get('x-bifrost-resolved-model'), 'prov-b/model-b');
      assert.equal(sseRes.headers.get('x-bifrost-route-hops'), '2');
      const sseText = await sseRes.text();
      assert.ok(sseText.includes('Playground SSE via B'));
      assert.ok(sseText.includes('bifrost.playground.metrics'));

      const firstPage = await fx.app.request('/api/routes/pg-flow/executions?limit=1', {
        headers: { Cookie: fx.adminCookie },
      });
      assert.equal(firstPage.status, 200);
      const first = (await firstPage.json()) as {
        summary: { requests: number; succeeded: number };
        executions: Array<{ id: string; outcome: string }>;
        nextBefore: number | null;
      };
      assert.equal(first.summary.requests, 2);
      assert.equal(first.summary.succeeded, 2);
      assert.equal(first.executions[0]?.outcome, 'ok');
      assert.ok(first.nextBefore);
      const secondPage = await fx.app.request(
        '/api/routes/pg-flow/executions?limit=1&before=' + first.nextBefore,
        { headers: { Cookie: fx.adminCookie } },
      );
      assert.equal(secondPage.status, 200);
      const second = (await secondPage.json()) as typeof first;
      assert.equal(second.nextBefore, null);
      assert.notEqual(second.executions[0]?.id, first.executions[0]?.id);

    } finally {
      fx.db.close();
    }
  });

  it('8) simulates routing flows offline via POST /api/routes/:id/simulate and preserves flows across encrypted backups', async () => {
    let networkCalled = false;
    const fetchImpl = createOfflineFetch(async () => {
      networkCalled = true;
      return undefined;
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    const restoreDb = openDatabase(':memory:');
    const legacyRestoreDb = openDatabase(':memory:');
    try {
      const createRes = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('sim-flow')),
      });
      assert.equal(createRes.status, 201);
      const { route } = (await createRes.json()) as { route: { id: string } };

      const runSim = async (nodeOutcomes?: Record<string, string>) => {
        const res = await fx.app.request(`/api/routes/${route.id}/simulate`, {
          method: 'POST',
          headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify(nodeOutcomes ? { nodeOutcomes } : {}),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as {
          outcome: 'resolved' | 'failed';
          resolvedNodeId: string | null;
          resolvedModelFullId: string | null;
          hops: number;
          steps: Array<{
            hop: number;
            nodeId: string;
            result: string;
            matchedEdgeId: string | null;
            matchedCondition: string | null;
            nextNodeId: string | null;
          }>;
        };
      };

      // Default (all ok)
      const simOk = await runSim();
      assert.equal(simOk.outcome, 'resolved');
      assert.equal(simOk.resolvedNodeId, 'nA');
      assert.equal(simOk.hops, 1);

      // Rate limit -> B
      const simRl = await runSim({ nA: 'rate_limit', nB: 'ok' });
      assert.equal(simRl.outcome, 'resolved');
      assert.equal(simRl.resolvedNodeId, 'nB');
      assert.equal(simRl.hops, 2);
      assert.equal(simRl.steps[0]!.matchedCondition, 'on_rate_limit');

      // Modality unsupported -> C
      const simMod = await runSim({ nA: 'modality_not_supported', nC: 'ok' });
      assert.equal(simMod.outcome, 'resolved');
      assert.equal(simMod.resolvedNodeId, 'nC');
      assert.equal(simMod.steps[0]!.matchedCondition, 'on_modality_unsupported');

      // Other error -> D
      const simOther = await runSim({ nA: 'other_error', nD: 'ok' });
      assert.equal(simOther.outcome, 'resolved');
      assert.equal(simOther.resolvedNodeId, 'nD');
      assert.equal(simOther.steps[0]!.matchedCondition, 'on_other_error');

      // Multi-hop chain A (rate_limit) -> B (other_error) -> E (on_any_error)
      const simChain = await runSim({ nA: 'rate_limit', nB: 'other_error', nE: 'ok' });
      assert.equal(simChain.outcome, 'resolved');
      assert.equal(simChain.resolvedNodeId, 'nE');
      assert.equal(simChain.resolvedModelFullId, 'prov-e/model-e');
      assert.equal(simChain.hops, 3);
      assert.equal(simChain.steps[1]!.matchedCondition, 'on_any_error');

      // Terminal failure
      const simFail = await runSim({ nA: 'rate_limit', nB: 'other_error', nE: 'other_error' });
      assert.equal(simFail.outcome, 'failed');
      assert.equal(simFail.resolvedNodeId, null);
      assert.equal(simFail.hops, 3);
      assert.equal(networkCalled, false, 'Simulator must be 100% offline');

      // Backup export & import round-trip preserves routing_flows
      const backupPassword = 'backup-strong-passphrase-123';
      const envelope = await exportEncryptedBackup({
        db: fx.db,
        masterKey: fx.masterKey,
        password: backupPassword,
        includeProvidersAndConfig: true,
        includeProviderKeys: true,
        includeUsersAndQuotas: true,
        includeNodes: false,
      });

      const destMasterKey = randomBytes(32);
      const importRes = await importEncryptedBackup({
        db: restoreDb,
        masterKey: destMasterKey,
        envelope,
        password: backupPassword,
      });
      assert.equal(importRes.ok, true);
      assert.equal(importRes.restored.routingFlows, 1);

      const restoredRow = restoreDb
        .prepare(`SELECT slug, name FROM routing_flows WHERE slug = 'sim-flow'`)
        .get() as { slug: string; name: string } | undefined;
      assert.ok(restoredRow);
      assert.equal(restoredRow.name, 'Smart Conditional Router');

      // Legacy backup WITHOUT routingFlows field imports cleanly with 0 routingFlows
      const rawPayload = JSON.parse(
        await unpackBifrostEnvelopeRaw(envelope, backupPassword),
      ) as Record<string, unknown>;
      delete rawPayload.routingFlows;
      const legacyEnvelope = await packBifrostEnvelope(rawPayload, backupPassword);
      const legacyImportRes = await importEncryptedBackup({
        db: legacyRestoreDb,
        masterKey: randomBytes(32),
        envelope: legacyEnvelope,
        password: backupPassword,
      });
      assert.equal(legacyImportRes.ok, true);
      assert.equal(legacyImportRes.restored.routingFlows, 0);
    } finally {
      fx.db.close();
      restoreDb.close();
      legacyRestoreDb.close();
    }
  });

  it('9) security audit regressions: blocks prototype pollution & Object.prototype collisions, releases strict-quota in-flight reservation on MAX_SSE_PEEK_BYTES cancel, rejects duplicate backup flows & invalid route allowedModels', async () => {
    const fetchImpl = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.includes('prov-a.example.test')) {
        // Stream > 1 MiB of SSE keepalive comments with no tokens, triggering MAX_SSE_PEEK_BYTES cancel
        const encoder = new TextEncoder();
        const padChunk = encoder.encode(`: ${'k'.repeat(65_500)}\n\n`);
        let sent = 0;
        const overflowStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent < 25) {
              sent += 1;
              controller.enqueue(padChunk);
            } else {
              controller.close();
            }
          },
        });
        return new Response(overflowStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }

      if (url.includes('prov-d.example.test')) {
        return makeSseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"Recovered after peek overflow"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }

      return undefined;
    });

    const fx = await setupRoutingFixture({ fetchImpl });
    const dupRestoreDb = openDatabase(':memory:');
    try {
      // 9a: Reserved prototype-pollution IDs rejected on nodes and edges
      for (const badId of ['__proto__', 'constructor', 'prototype']) {
        const resBadNode = await fx.app.request('/api/routes', {
          method: 'POST',
          headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slug: 'bad-node-id',
            name: 'Bad Node ID',
            entryNodeId: badId,
            graph: {
              nodes: [{ id: badId, modelFullId: 'prov-a/model-a', position: { x: 0, y: 0 } }],
              edges: [],
            },
          }),
        });
        assert.equal(resBadNode.status, 400, `Node id "${badId}" must be rejected`);
      }

      const resBadEdge = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'bad-edge-id',
          name: 'Bad Edge ID',
          entryNodeId: 'n1',
          graph: {
            nodes: [
              { id: 'n1', modelFullId: 'prov-a/model-a', position: { x: 0, y: 0 } },
              { id: 'n2', modelFullId: 'prov-b/model-b', position: { x: 100, y: 0 } },
            ],
            edges: [
              {
                id: 'constructor',
                sourceNodeId: 'n1',
                targetNodeId: 'n2',
                condition: 'on_any_error',
                priority: 0,
              },
            ],
          },
        }),
      });
      assert.equal(resBadEdge.status, 400, 'Reserved edge id "constructor" must be rejected');

      // 9b: Object.prototype key ("toString") as node id simulates cleanly without prototype collision,
      //     and raw JSON {"nodeOutcomes":{"__proto__":"rate_limit"}} is rejected with 400
      const resToString = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'proto-safe-flow',
          name: 'Proto Safe Flow',
          entryNodeId: 'toString',
          graph: {
            nodes: [
              { id: 'toString', modelFullId: 'prov-a/model-a', position: { x: 0, y: 0 } },
              { id: 'fallback', modelFullId: 'prov-b/model-b', position: { x: 200, y: 0 } },
            ],
            edges: [
              {
                id: 'e1',
                sourceNodeId: 'toString',
                targetNodeId: 'fallback',
                condition: 'on_any_error',
                priority: 0,
              },
            ],
          },
        }),
      });
      assert.equal(resToString.status, 201);
      const createdProto = (await resToString.json()) as { route: { id: string } };

      const simOkRes = await fx.app.request(`/api/routes/${createdProto.route.id}/simulate`, {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(simOkRes.status, 200);
      const simOkBody = (await simOkRes.json()) as {
        outcome: string;
        resolvedNodeId: string;
        steps: Array<{ result: string }>;
      };
      assert.equal(simOkBody.outcome, 'resolved');
      assert.equal(simOkBody.resolvedNodeId, 'toString');
      assert.equal(simOkBody.steps[0]?.result, 'ok');

      const simProtoRes = await fx.app.request(`/api/routes/${createdProto.route.id}/simulate`, {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: '{"nodeOutcomes":{"__proto__":"rate_limit"}}',
      });
      assert.equal(simProtoRes.status, 400);

      // 9c: MAX_SSE_PEEK_BYTES cancel deterministically releases strict-quota in-flight reservation before hop 2
      const resPeekFlow = await fx.app.request('/api/routes', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBranchingRoutePayload('peek-limit-flow')),
      });
      assert.equal(resPeekFlow.status, 201);

      // Reserve >50% of daily quota per hop (max_tokens: 250 out of 400): if hop 1 didn't release before hop 2,
      // hop 2 would hit a false 429 daily_quota_exceeded!
      const strictPeekGuest = await fx.createGuest({
        username: 'guest-strict-peek',
        allowedModels: ['route/peek-limit-flow'],
        dailyTokenLimit: 400,
        enforceStrictQuota: true,
      });

      const peekFailoverRes = await fx.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${strictPeekGuest.rawApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'route/peek-limit-flow',
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 250,
          stream: true,
        }),
      });
      assert.equal(
        peekFailoverRes.status,
        200,
        'Strict-quota guest must fail over to hop 2 without false 429 after MAX_SSE_PEEK_BYTES cancel',
      );
      assert.equal(peekFailoverRes.headers.get('x-bifrost-resolved-model'), 'prov-d/model-d');
      assert.equal(peekFailoverRes.headers.get('x-bifrost-route-hops'), '2');
      const peekFailoverBody = await peekFailoverRes.text();
      assert.ok(peekFailoverBody.includes('Recovered after peek overflow'));

      // 9d: Duplicate routingFlows id/slug in backup envelope is rejected
      const backupPassword = 'backup-dup-test-password-123';
      const envelope = await exportEncryptedBackup({
        db: fx.db,
        masterKey: fx.masterKey,
        password: backupPassword,
        includeProvidersAndConfig: true,
        includeProviderKeys: false,
        includeUsersAndQuotas: false,
        includeNodes: false,
      });
      const rawBackup = JSON.parse(
        await unpackBifrostEnvelopeRaw(envelope, backupPassword),
      ) as { routingFlows: Array<Record<string, unknown>> };
      assert.ok(rawBackup.routingFlows.length >= 1);
      const firstFlow = rawBackup.routingFlows[0]!;
      rawBackup.routingFlows.push({ ...firstFlow, id: randomUUID() }); // duplicate slug
      const dupSlugEnvelope = await packBifrostEnvelope(rawBackup, backupPassword);
      await assert.rejects(
        () =>
          importEncryptedBackup({
            db: dupRestoreDb,
            masterKey: randomBytes(32),
            envelope: dupSlugEnvelope,
            password: backupPassword,
          }),
        /duplicate routingFlows slug/i,
      );

      // 9e: allowedModels rejects malformed route/* patterns ("route/a/b", "route/x")
      for (const badRouteAccess of ['route/a/b', 'route/x']) {
        const resBadInv = await fx.app.request('/api/invitations', {
          method: 'POST',
          headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            allowedModels: [badRouteAccess],
            dailyTokenLimit: 1000,
          }),
        });
        assert.equal(
          resBadInv.status,
          400,
          `Invalid route access pattern "${badRouteAccess}" must be rejected`,
        );
      }
      const resValidWildcardInv = await fx.app.request('/api/invitations', {
        method: 'POST',
        headers: { Cookie: fx.adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          allowedModels: ['route/*'],
          dailyTokenLimit: 1000,
        }),
      });
      assert.equal(resValidWildcardInv.status, 201);
    } finally {
      fx.db.close();
      dupRestoreDb.close();
    }
  });
});
