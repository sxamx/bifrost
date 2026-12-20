import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';

import { createApp } from '../core/src/app.js';
import { encryptSecret, generateInternalApiKey } from '../core/src/crypto.js';
import { loadNotebook, saveNotebook } from '../core/src/playground-notebook.js';
import { createNotebookTurn } from '../core/src/playground-notebook-tools.js';
import { runNotebookTurn } from '../core/src/playground-notebook-runner.js';
import { openDatabase } from '../core/src/db.js';
import {
  DEFAULT_PLAYGROUND_SYSTEM_PROMPT,
  waitForPendingPlaygroundStreamsForTests,
} from '../core/src/playground.js';
import {
  MAX_PLAYGROUND_ATTACHMENT_BYTES,
  resetGeneratingChatsForTests,
} from '../core/src/playground-history.js';
import {
  estimateMessagesPromptTokens,
  isModalityUnsupportedError,
  resetInFlightQuotaReservationsForTests,
} from '../core/src/router.js';
import { createOfflineFetch } from './helpers/test-app.js';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII=';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
  'base64',
);
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${TINY_JPEG_B64}`;

function makeSizedDataUrl(mimeType: 'image/jpeg' | 'image/png', decodedBytes: number, fillByte = 0xab): string {
  const buf = Buffer.alloc(decodedBytes, fillByte);
  return `data:${mimeType};base64,${buf.toString('base64')}`;
}

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header to be present');
  return setCookieHeader.split(';')[0]!;
}

async function setupMultimodalFixture(options: {
  fetchImpl: typeof fetch;
  keyCount?: number;
  nowMs?: number;
}) {
  const db = openDatabase(':memory:');
  const masterKey = randomBytes(32);
  let clockMs = options.nowMs ?? Date.UTC(2026, 11, 1, 12, 0, 0);
  const nowSec = Math.floor(clockMs / 1000);

  const app = createApp({
    db,
    masterKey,
    fetchImpl: options.fetchImpl,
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

  // Create internal API key for /v1/chat/completions
  const internalKey = generateInternalApiKey();
  db.prepare(
    `INSERT INTO internal_api_keys (id, user_id, name, key_prefix, key_hash, created_at)
     VALUES (?, ?, 'Multimodal Key', ?, ?, ?)`,
  ).run(randomUUID(), adminUserId, internalKey.keyPrefix, internalKey.keyHash, nowSec);

  // Seed provider, keys, and model
  const providerId = 'mm-provider';
  const modelId = 'vision-test-model';
  const modelFullId = `${providerId}/${modelId}`;
  const manifest = {
    schemaVersion: '1.0',
    id: providerId,
    name: 'Multimodal Test Provider',
    packageType: 'official-json',
    baseUrl: 'https://mm-upstream.example.test/v1',
    auth: { type: 'bearer', header: 'Authorization', prefix: 'Bearer ' },
    modelsSource: 'static',
    reviewedAt: '2026-12-01',
    rateLimitKind: 'tokens',
    rateLimitWindows: ['day'],
    staticModels: [{ id: modelId, name: 'Vision Test Model' }],
  };

  db.prepare(
    `INSERT INTO providers (id, name, package_type, models_source, schema_json, enabled, created_at)
     VALUES (?, ?, 'official-json', 'static', ?, 1, ?)`,
  ).run(providerId, manifest.name, JSON.stringify(manifest), nowSec);

  const keyCount = options.keyCount ?? 1;
  const keyIds: string[] = [];
  for (let i = 0; i < keyCount; i++) {
    const id = `mm-key-${i + 1}`;
    const rawSecret = `mm_provider_secret_key_${i + 1}_9999`;
    keyIds.push(id);
    db.prepare(
      `INSERT INTO provider_keys (id, provider_id, label, encrypted_secret, last4, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`,
    ).run(id, providerId, `Key ${i + 1}`, encryptSecret(rawSecret, masterKey), rawSecret.slice(-4), nowSec);
  }

  db.prepare(
    `INSERT INTO models (full_id, provider_id, model_id, name, modalities_json, capabilities_json, is_free, first_seen_at, active, disabled_by_admin)
     VALUES (?, ?, ?, 'Vision Test Model', '{"input":["text","image"],"output":["text"]}', '{"tools":true,"reasoning":false,"structuredOutput":false}', 1, ?, 1, 0)`,
  ).run(modelFullId, providerId, modelId, nowSec);

  return {
    db,
    app,
    masterKey,
    adminCookie,
    adminUserId,
    rawApiKey: internalKey.rawKey,
    providerId,
    modelFullId,
    keyIds,
    advanceClockMs: (ms: number) => {
      clockMs += ms;
    },
  };
}

afterEach(() => {
  resetGeneratingChatsForTests();
  resetInFlightQuotaReservationsForTests();
});

it('keeps notebook entries encrypted and retrieves them only during a model tool call', async () => {
  const requests: string[] = [];
  const value = 'Private notebook fixture';
  const fix = await setupMultimodalFixture({
    fetchImpl: createOfflineFetch(async (input, init) => {
      if (!String(input).endsWith('/chat/completions')) return undefined;
      requests.push(String(init?.body));
      const message = requests.length === 1
        ? { role: 'assistant', content: null, tool_calls: [{
            id: 'lookup-1', type: 'function',
            function: { name: 'buscar_notas', arguments: '{"query":"balance"}' },
          }, {
            id: 'save-1', type: 'function',
            function: { name: 'guardar_nota', arguments: '{"key":"project","value":"new fixture note"}' },
          }, {
            id: 'lookup-2', type: 'function',
            function: { name: 'buscar_notas', arguments: '{"query":""}' },
          }] }
        : requests.length === 3
          ? { role: 'assistant', content: null, tool_calls: [1, -1, 0].map((cursor, index) => ({
              id: 'read-' + index, type: 'function',
              function: { name: 'leer_bloc', arguments: JSON.stringify({ cursor }) },
            })) }
          : requests.length === 4
            ? { role: 'assistant', content: null, tool_calls: [
                { name: 'editar_nota', arguments: '{"key":"project","value":"edited fixture"}' },
                { name: 'borrar_nota', arguments: '{"key":"missing"}' },
                { name: 'borrar_nota', arguments: '{"key":"balance"}' },
              ].map((call, index) => ({ id: 'mutate-' + index, type: 'function', function: call })) }
            : { role: 'assistant', content: 'Found the requested note.' };
      return Response.json({
        choices: [{ message, finish_reason: 'tool_calls' in message ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      });
    }),
  });
  try {
    const headers = { Cookie: fix.adminCookie, 'Content-Type': 'application/json' };
    const created = await fix.app.request('/api/playground/chats', {
      method: 'POST', headers, body: '{}',
    });
    assert.equal(created.status, 201);
    const { chat } = await created.json() as { chat: { id: string } };
    const path = '/api/playground/chats/' + chat.id + '/notebook';
    const initialResponse = await fix.app.request(path, { headers });
    assert.equal(initialResponse.headers.get('Cache-Control'), 'no-store');
    const initial = await initialResponse.json() as {
      revision: number; notebook: { mode: string };
    };
    assert.equal(initial.notebook.mode, 'off');
    const update = {
      method: 'PUT', headers, body: JSON.stringify({
        revision: initial.revision,
        notebook: { mode: 'on_demand', contextTokens: 512, allowReadAll: false,
          entries: [{ key: 'balance', value }] },
      }),
    };
    const saved = await fix.app.request(path, update);
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get('Cache-Control'), 'no-store');
    assert.equal((await fix.app.request(path, update)).status, 409);
    const row = fix.db.prepare('SELECT encrypted_notebook FROM playground_chats WHERE id = ?').get(chat.id);
    assert.ok(row?.encrypted_notebook instanceof Uint8Array);
    assert.ok(!Buffer.from(row.encrypted_notebook).includes(value));
    fix.db.prepare('UPDATE models SET context_length = 4096 WHERE full_id = ?').run(fix.modelFullId);
    const preview = await fix.app.request('/api/playground/chat', {
      method: 'POST', headers, body: JSON.stringify({
        chatId: chat.id, model: fix.modelFullId,
        context: { action: 'preview' },
        messages: [{ role: 'user', content: 'Check my notes.' }],
      }),
    });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json() as { context: { extraTokens: number } };
    assert.ok(previewBody.context.extraTokens > 100);
    assert.equal(requests.length, 0);
    const response = await fix.app.request('/api/playground/chat', {
      method: 'POST', headers, body: JSON.stringify({
        chatId: chat.id, model: fix.modelFullId, stream: false,
        messages: [{ role: 'user', content: 'Check my notes.' }],
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const answer = await response.json() as { content: string; notebookToolActivity: unknown };
    assert.match(answer.content, /Found the requested note/);
    const expectedActivity = [
      { tool: 'buscar_notas', status: 'success' },
      { tool: 'guardar_nota', status: 'success' },
      { tool: 'buscar_notas', status: 'error' },
    ];
    assert.deepEqual(answer.notebookToolActivity, expectedActivity);
    assert.equal(requests.length, 2);
    assert.match(requests[0]!, /buscar_notas/);
    assert.ok(!requests[0]!.includes(value));
    assert.ok(!requests[0]!.includes('leer_bloc'));
    assert.ok(requests[1]!.includes(value));
    const history = await fix.app.request('/api/playground/chats/' + chat.id, { headers });
    const savedHistory = await history.text();
    assert.ok(!savedHistory.includes(value));
    const { messages } = JSON.parse(savedHistory) as {
      messages: Array<{ role: string; metrics?: { notebookToolActivity?: unknown } }>;
    };
    assert.deepEqual(messages.find((message) => message.role === 'assistant')?.metrics?.notebookToolActivity,
      expectedActivity);
    const stored = await (await fix.app.request(path, { headers })).json() as {
      revision: number;
      notebook: { mode: string; entries: Array<{ key: string; value: string }> };
    };
    assert.deepEqual(stored.notebook.entries.find(({ key }) => key === 'project'),
      { key: 'project', value: 'new fixture note' });
    assert.equal((await fix.app.request(path, {
      method: 'PUT', headers,
      body: JSON.stringify({ revision: stored.revision, notebook: { ...stored.notebook, allowReadAll: true } }),
    })).status, 200);
    const readAll = await fix.app.request('/api/playground/chat', {
      method: 'POST', headers, body: JSON.stringify({
        chatId: chat.id, model: fix.modelFullId, stream: false,
        messages: [{ role: 'user', content: 'Read the whole notebook.' }],
      }),
    });
    assert.equal(readAll.status, 200, await readAll.clone().text());
    const expectedReadActivity = [
      { tool: 'leer_bloc', status: 'success' },
      { tool: 'leer_bloc', status: 'error' },
      { tool: 'leer_bloc', status: 'success', complete: true },
      { tool: 'editar_nota', status: 'success' },
      { tool: 'borrar_nota', status: 'error' },
      { tool: 'borrar_nota', status: 'success' },
    ];
    assert.deepEqual((await readAll.json() as typeof answer).notebookToolActivity, expectedReadActivity);
    const continuation = JSON.parse(requests[4]!) as {
      messages: Array<{ tool_call_id?: string; content: string }>;
    };
    const conflict = continuation.messages.find(({ tool_call_id }) => tool_call_id === 'mutate-1');
    assert.ok(conflict);
    assert.deepEqual(JSON.parse(conflict.content), {
      ok: false,
      error: 'Notebook note not found.',
      message: 'Notebook note not found.',
      code: 'note_not_found',
      key: 'missing',
      availableKeys: ['balance', 'project'],
      keysLimited: false,
    });
    const reopened = await fix.app.request('/api/playground/chats/' + chat.id, { headers });
    const reopenedHistory = await reopened.json() as { messages: typeof messages };
    assert.deepEqual(reopenedHistory.messages.findLast(({ role }) => role === 'assistant')
      ?.metrics?.notebookToolActivity, expectedReadActivity);
    const modified = await (await fix.app.request(path, { headers })).json() as typeof stored;
    assert.deepEqual(modified.notebook.entries, [{ key: 'project', value: 'edited fixture' }]);
    assert.equal((await fix.app.request(path, {
      method: 'PUT', headers,
      body: JSON.stringify({ revision: modified.revision, notebook: { ...modified.notebook, mode: 'always' } }),
    })).status, 200);
    const alwaysResponse = await fix.app.request('/api/playground/chat', {
      method: 'POST', headers, body: JSON.stringify({
        chatId: chat.id, model: fix.modelFullId, stream: false,
        messages: [{ role: 'user', content: 'Continue.' }],
      }),
    });
    assert.equal(alwaysResponse.status, 200, await alwaysResponse.clone().text());
    const alwaysAnswer = await alwaysResponse.json() as Record<string, unknown>;
    assert.ok(!('notebookToolActivity' in alwaysAnswer));
    assert.equal(requests.length, 6);
    assert.ok(requests[5]!.includes('edited fixture'));
    assert.ok(!requests[5]!.includes(value));
  } finally {
    fix.db.close();
  }
});

describe('Phase 1 Backend (Issue #127) — Playground Multimodal & Modality Errors', () => {
  it('compacts explicitly, persists an encrypted summary and reuses it on a later send', async () => {
    const requests: Array<Array<{ role: string; content: string }>> = [];
    const fix = await setupMultimodalFixture({
      fetchImpl: createOfflineFetch(async (input, init) => {
        if (!String(input).endsWith('/chat/completions')) return undefined;
        const raw = JSON.parse(String(init?.body)) as { messages: typeof requests[number] };
        requests.push(raw.messages);
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: requests.length === 1
            ? 'Compact operation test summary.'
            : 'Normal response.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 22, completion_tokens: 6 },
        }), { headers: { 'Content-Type': 'application/json' } });
      }),
    });
    try {
      fix.db.prepare('UPDATE models SET context_length = 4096 WHERE full_id = ?').run(fix.modelFullId);
      const headers = { Cookie: fix.adminCookie, 'Content-Type': 'application/json' };
      const create = await fix.app.request('/api/playground/chats', {
        method: 'POST', headers,
        body: JSON.stringify({ settings: { contextPolicy: { mode: 'off', triggerPct: 85, targetPct: 65 } } }),
      });
      assert.equal(create.status, 201);
      const { chat } = await create.json() as { chat: { id: string } };
      const messages = [
        { role: 'user', content: 'Earlier context '.repeat(24) },
        { role: 'assistant', content: 'Earlier response '.repeat(24) },
        { role: 'user', content: 'Current request' },
      ];
      const chatRequest = (context: object) => fix.app.request('/api/playground/chat', {
        method: 'POST', headers,
        body: JSON.stringify({ chatId: chat.id, model: fix.modelFullId, messages, stream: false, context }),
      });
      const preview = await chatRequest({ action: 'preview', omitTurns: 1 });
      assert.equal(preview.status, 200);
      assert.equal(requests.length, 0);
      const compact = await chatRequest({ action: 'compact-only', omitTurns: 1 });
      assert.equal(compact.status, 200);
      assert.equal(requests.length, 1);

      const row = fix.db.prepare('SELECT encrypted_context_summary FROM playground_chats WHERE id = ?').get(chat.id);
      assert.ok(row?.encrypted_context_summary instanceof Uint8Array);
      assert.equal(Buffer.from(row.encrypted_context_summary).includes('Compact operation test summary.'), false);
      const detail = await fix.app.request('/api/playground/chats/' + chat.id, { headers });
      const data = await detail.json() as { contextSummary: { coveredMessages: number } };
      assert.equal(data.contextSummary.coveredMessages, 2);
      const sent = await chatRequest({ action: 'reuse', triggerPct: 100, targetPct: 65 });
      assert.equal(sent.status, 200);
      assert.equal(requests.length, 2);
      assert.ok(requests[1]?.some((item) => item.content.includes('Compact operation test summary.')));
      assert.equal(requests[1]?.some((item) => item.content.includes('Earlier response')), false);
      assert.equal(sent.headers.get('x-bifrost-context-summarized'), '2');
      const reopened = await fix.app.request('/api/playground/chats/' + chat.id, { headers });
      const saved = await reopened.json() as { settings: { contextPolicy: unknown } };
      assert.deepEqual(saved.settings.contextPolicy, { mode: 'off', triggerPct: 85, targetPct: 65 });
    } finally {
      fix.db.close();
    }
  });

  it('1) isModalityUnsupportedError accurately classifies positive and negative error patterns', () => {
    // Positive cases
    assert.equal(
      isModalityUnsupportedError(
        'Multimodal processing is not enabled. Start server with --enable-multimodal.',
      ),
      true,
    );
    assert.equal(
      isModalityUnsupportedError('Received multimodal data, but model server has no vision support'),
      true,
    );
    assert.equal(
      isModalityUnsupportedError('No endpoints found that support image input'),
      true,
    );
    assert.equal(
      isModalityUnsupportedError('This model does not support image inputs.'),
      true,
    );
    assert.equal(
      isModalityUnsupportedError('This deployment only supports text prompts.'),
      true,
    );
    assert.equal(
      isModalityUnsupportedError('Bad request', 'modality_not_supported'),
      true,
    );

    // Negative cases
    assert.equal(
      isModalityUnsupportedError('Rate limit exceeded. Please retry after 60 seconds.', 'rate_limit_exceeded'),
      false,
    );
    assert.equal(
      isModalityUnsupportedError('Malformed JSON in request body at position 42', 'invalid_request_error'),
      false,
    );
    assert.equal(
      isModalityUnsupportedError('Upstream gateway timeout after 30000ms', 'upstream_error'),
      false,
    );
    assert.equal(isModalityUnsupportedError('', null), false);
  });

  it('2) /v1/chat/completions returns modality_not_supported on HTTP 400 and SSE inline 400 without failover or key poisoning', async () => {
    let upstreamCalls = 0;
    let mode: 'http400' | 'sse400' = 'http400';

    const mockFetch = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;
      upstreamCalls += 1;

      if (mode === 'http400') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Multimodal processing is not enabled. Pass --enable-multimodal.',
              type: 'invalid_request_error',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                error: {
                  message: 'No endpoints found that support image input',
                  type: 'invalid_request_error',
                  code: 400,
                },
              })}\n\n`,
            ),
          );
          ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
          ctrl.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch, keyCount: 2 });
    try {
      // Part A: Non-streaming HTTP 400
      mode = 'http400';
      upstreamCalls = 0;
      const nonStreamRes = await fix.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${fix.rawApiKey}`,
        },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this image' },
                { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
              ],
            },
          ],
        }),
      });

      assert.equal(nonStreamRes.status, 400);
      const nonStreamJson = (await nonStreamRes.json()) as {
        error?: { message?: string; code?: string; type?: string };
      };
      assert.equal(nonStreamJson.error?.code, 'modality_not_supported');
      assert.equal(upstreamCalls, 1, 'Must not failover to second key on modality 400');

      const keysAfterHttp400 = fix.db
        .prepare(`SELECT id, status FROM provider_keys WHERE provider_id = ? ORDER BY id ASC`)
        .all(fix.providerId) as Array<{ id: string; status: string }>;
      assert.deepEqual(
        keysAfterHttp400.map((k) => k.status),
        ['active', 'active'],
        'Healthy keys must not be poisoned after modality 400',
      );

      // Part B: Streaming SSE inline 400
      mode = 'sse400';
      upstreamCalls = 0;
      const streamRes = await fix.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${fix.rawApiKey}`,
        },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: true,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this image' },
                { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
              ],
            },
          ],
        }),
      });

      assert.equal(streamRes.status, 200);
      const sseText = await streamRes.text();
      const dataFrames = sseText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('data:') && line !== 'data: [DONE]')
        .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);

      const errFrame = dataFrames.find((f) => f.error && typeof f.error === 'object');
      assert.ok(errFrame, 'Expected inline SSE error frame');
      const errObj = errFrame.error as Record<string, unknown>;
      assert.equal(errObj.code, 400);
      assert.equal(errObj.bifrost_code, 'modality_not_supported');
      assert.equal(upstreamCalls, 1, 'Must not failover on inline SSE modality error');

      const keysAfterSse400 = fix.db
        .prepare(`SELECT id, status FROM provider_keys WHERE provider_id = ? ORDER BY id ASC`)
        .all(fix.providerId) as Array<{ id: string; status: string }>;
      assert.deepEqual(
        keysAfterSse400.map((k) => k.status),
        ['active', 'active'],
        'Healthy keys must remain active after inline SSE modality error',
      );
    } finally {
      fix.db.close();
    }
  });

  it('3) /api/playground/chat forwards OpenAI image_url blocks, encrypts attachments in SQLite, and decrypts via GET /api/playground/chats/:id', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];

    const mockFetch = createOfflineFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;

      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(parsed);

      return new Response(
        JSON.stringify({
          id: 'chatcmpl-mm-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Veo una imagen válida.' } }],
          usage: { prompt_tokens: 80, completion_tokens: 8, total_tokens: 88 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      // Create a persisted Playground chat
      const createChatRes = await fix.app.request('/api/playground/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({ modelFullId: fix.modelFullId }),
      });
      assert.equal(createChatRes.status, 201);
      const { chat } = (await createChatRes.json()) as { chat: { id: string } };

      // Turn 1: send image via `attachments` format
      const res1 = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          chatId: chat.id,
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: 'Analiza esta captura PNG',
              attachments: [
                {
                  type: 'image',
                  dataUrl: TINY_PNG_DATA_URL,
                  mimeType: 'image/png',
                  name: 'pixel.png',
                  sizeBytes: 68,
                },
              ],
            },
          ],
        }),
      });
      assert.equal(res1.status, 200);

      // Verify upstream received OpenAI content array with image_url
      const firstUpstreamMsgs = capturedBodies[0]!.messages as Array<Record<string, unknown>>;
      const firstUserMsg = firstUpstreamMsgs.find((m) => m.role === 'user');
      assert.ok(firstUserMsg && Array.isArray(firstUserMsg.content));
      assert.deepEqual(firstUserMsg.content, [
        { type: 'text', text: 'Analiza esta captura PNG' },
        { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
      ]);

      // Turn 2: send JPEG via OpenAI `content: [{ type: 'text' }, { type: 'image_url' }]` format
      const res2 = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          chatId: chat.id,
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Y ahora esta foto JPEG' },
                { type: 'image_url', image_url: { url: TINY_JPEG_DATA_URL, detail: 'high' } },
              ],
            },
          ],
        }),
      });
      assert.equal(res2.status, 200);

      const secondUpstreamMsgs = capturedBodies[1]!.messages as Array<Record<string, unknown>>;
      const secondUserMsg = secondUpstreamMsgs.find((m) => m.role === 'user');
      assert.ok(secondUserMsg && Array.isArray(secondUserMsg.content));
      assert.deepEqual(secondUserMsg.content, [
        { type: 'text', text: 'Y ahora esta foto JPEG' },
        { type: 'image_url', image_url: { url: TINY_JPEG_DATA_URL, detail: 'high' } },
      ]);

      // Inspect SQLite directly: encrypted_attachments must NOT contain plaintext Base64
      const rawUserRows = fix.db
        .prepare(
          `SELECT encrypted_attachments FROM playground_messages
           WHERE chat_id = ? AND role = 'user'
           ORDER BY rowid ASC`,
        )
        .all(chat.id) as Array<{ encrypted_attachments: Uint8Array | Buffer | null }>;
      assert.equal(rawUserRows.length, 2);

      for (const row of rawUserRows) {
        assert.ok(row.encrypted_attachments, 'Expected encrypted_attachments BLOB to be persisted');
        const blobBuf = Buffer.from(row.encrypted_attachments);
        assert.equal(
          blobBuf.includes(Buffer.from(TINY_PNG_B64, 'utf8')),
          false,
          'Plaintext PNG Base64 must never appear in SQLite BLOB',
        );
        assert.equal(
          blobBuf.includes(Buffer.from(TINY_JPEG_B64, 'utf8')),
          false,
          'Plaintext JPEG Base64 must never appear in SQLite BLOB',
        );
        assert.equal(
          blobBuf.includes(Buffer.from('data:image/', 'utf8')),
          false,
          'Plaintext data URI prefix must never appear in SQLite BLOB',
        );
      }

      // GET /api/playground/chats/:id decrypts attachments cleanly
      const detailRes = await fix.app.request(`/api/playground/chats/${chat.id}`, {
        headers: { Cookie: fix.adminCookie },
      });
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        messages: Array<{
          role: string;
          content: string;
          attachments: Array<{
            type: string;
            dataUrl: string;
            mimeType: string;
            name?: string | null;
            sizeBytes: number;
          }>;
        }>;
      };
      const userMsgs = detail.messages.filter((m) => m.role === 'user');
      assert.equal(userMsgs.length, 2);
      assert.equal(userMsgs[0]!.attachments.length, 1);
      assert.equal(userMsgs[0]!.attachments[0]!.dataUrl, TINY_PNG_DATA_URL);
      assert.equal(userMsgs[0]!.attachments[0]!.mimeType, 'image/png');
      assert.equal(userMsgs[0]!.attachments[0]!.name, 'pixel.png');
      assert.equal(userMsgs[1]!.attachments.length, 1);
      assert.equal(userMsgs[1]!.attachments[0]!.dataUrl, TINY_JPEG_DATA_URL);
      assert.equal(userMsgs[1]!.attachments[0]!.mimeType, 'image/jpeg');
    } finally {
      fix.db.close();
    }
  });

  it('4) allows >2 MiB (<16 MiB) multimodal payloads on /api/playground/chat while keeping 2 MiB limit on other /api/* routes', async () => {
    const mockFetch = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;
      return new Response(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Recibidas 3 imágenes.' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      // 3 images x 680 KiB decoded = ~1.99 MiB decoded (<= 2 MiB decoded total),
      // Base64 JSON body = ~2.66 MiB (> 2 MiB general API limit, < 16 MiB v1/playground limit)
      const img1 = makeSizedDataUrl('image/jpeg', 680 * 1024, 0x11);
      const img2 = makeSizedDataUrl('image/jpeg', 680 * 1024, 0x22);
      const img3 = makeSizedDataUrl('image/jpeg', 680 * 1024, 0x33);

      const largePlaygroundBody = JSON.stringify({
        model: fix.modelFullId,
        stream: false,
        messages: [
          {
            role: 'user',
            content: 'Compara estas tres imágenes grandes',
            attachments: [
              { type: 'image', dataUrl: img1, mimeType: 'image/jpeg', sizeBytes: 680 * 1024 },
              { type: 'image', dataUrl: img2, mimeType: 'image/jpeg', sizeBytes: 680 * 1024 },
              { type: 'image', dataUrl: img3, mimeType: 'image/jpeg', sizeBytes: 680 * 1024 },
            ],
          },
        ],
      });
      assert.ok(
        Buffer.byteLength(largePlaygroundBody, 'utf8') > 2 * 1024 * 1024,
        'Test payload must exceed 2 MiB',
      );

      const pgRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: largePlaygroundBody,
      });
      assert.equal(pgRes.status, 200);

      // Other /api/* endpoints (e.g. POST /api/keys) must still enforce the 2 MiB body limit
      const oversizedOtherApiBody = JSON.stringify({
        name: 'x'.repeat(2 * 1024 * 1024 + 65_536),
      });
      const otherRes = await fix.app.request('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: oversizedOtherApiBody,
      });
      assert.equal(otherRes.status, 413);
    } finally {
      fix.db.close();
    }
  });

  it('5) injects DEFAULT_PLAYGROUND_SYSTEM_PROMPT without overwriting saved settings, and respects custom systemPrompt & useDefaultSystemPrompt: false', async () => {
    const capturedMessages: Array<Array<Record<string, unknown>>> = [];

    const mockFetch = createOfflineFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<Record<string, unknown>>;
      };
      capturedMessages.push(body.messages);
      return new Response(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      const createChatRes = await fix.app.request('/api/playground/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({ modelFullId: fix.modelFullId }),
      });
      const { chat } = (await createChatRes.json()) as { chat: { id: string } };

      // Case A: no systemPrompt, no system message -> injects DEFAULT_PLAYGROUND_SYSTEM_PROMPT, settings.systemPrompt stays null
      const resA = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          chatId: chat.id,
          model: fix.modelFullId,
          stream: false,
          messages: [{ role: 'user', content: 'Hola' }],
        }),
      });
      assert.equal(resA.status, 200);
      assert.equal(capturedMessages[0]![0]!.role, 'system');
      assert.equal(capturedMessages[0]![0]!.content, DEFAULT_PLAYGROUND_SYSTEM_PROMPT);

      const detailAfterA = (await (
        await fix.app.request(`/api/playground/chats/${chat.id}`, {
          headers: { Cookie: fix.adminCookie },
        })
      ).json()) as { settings: { systemPrompt?: string | null } | null };
      assert.equal(
        detailAfterA.settings?.systemPrompt ?? null,
        null,
        'Default system prompt must not overwrite saved settings.systemPrompt',
      );

      // Case B: custom systemPrompt -> uses custom prompt and persists it
      const customPrompt = 'Eres un asistente técnico conciso.';
      const resB = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          chatId: chat.id,
          model: fix.modelFullId,
          stream: false,
          systemPrompt: customPrompt,
          messages: [{ role: 'user', content: 'Explica TLS' }],
        }),
      });
      assert.equal(resB.status, 200);
      assert.equal(capturedMessages[1]![0]!.role, 'system');
      assert.equal(capturedMessages[1]![0]!.content, customPrompt);

      const detailAfterB = (await (
        await fix.app.request(`/api/playground/chats/${chat.id}`, {
          headers: { Cookie: fix.adminCookie },
        })
      ).json()) as { settings: { systemPrompt?: string | null } | null };
      assert.equal(detailAfterB.settings?.systemPrompt, customPrompt);

      // Case C: useDefaultSystemPrompt: false -> does not inject system message
      const resC = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          useDefaultSystemPrompt: false,
          messages: [{ role: 'user', content: 'Sin system prompt' }],
        }),
      });
      assert.equal(resC.status, 200);
      assert.equal(capturedMessages[2]!.length, 1);
      assert.equal(capturedMessages[2]![0]!.role, 'user');
    } finally {
      fix.db.close();
    }
  });

  it('6) estimates prompt_tokens sensibly for Base64 images without exploding on data URL length', async () => {
    const bigJpegDataUrl = makeSizedDataUrl('image/jpeg', 500 * 1024, 0x77);
    assert.ok(bigJpegDataUrl.length > 650_000, 'Expected large Base64 string (>650k chars)');

    // Direct unit check on estimateMessagesPromptTokens
    const directEstimate = estimateMessagesPromptTokens([
      {
        role: 'user',
        content: [
          { type: 'text', text: '¿Qué hay en la foto?' },
          { type: 'image_url', image_url: { url: bigJpegDataUrl } },
        ],
      },
    ]);
    assert.ok(directEstimate > 50 && directEstimate < 200, `Unexpected token estimate: ${directEstimate}`);

    // End-to-end check through /api/playground/chat when upstream omits usage
    const mockFetch = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;
      return new Response(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Imagen recibida.' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      const res = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: '¿Qué hay en la foto?',
              attachments: [
                {
                  type: 'image',
                  dataUrl: bigJpegDataUrl,
                  mimeType: 'image/jpeg',
                  sizeBytes: 500 * 1024,
                },
              ],
            },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { usage: { promptTokens: number } };
      assert.ok(
        body.usage.promptTokens > 0 && body.usage.promptTokens < 500,
        `Expected reasonable promptTokens (<500), got ${body.usage.promptTokens}`,
      );
    } finally {
      fix.db.close();
    }
  });

  it('7) rejects SVG, external/loopback URLs, >4 images, and >768 KiB images with HTTP 400', async () => {
    let upstreamCalled = false;
    const mockFetch = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;
      upstreamCalled = true;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      // A: SVG data URL
      const svgRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'svg' },
                { type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' } },
              ],
            },
          ],
        }),
      });
      assert.equal(svgRes.status, 400);

      // B: Loopback/external HTTP URL
      const urlRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'ssrf' },
                { type: 'image_url', image_url: { url: 'http://127.0.0.1/x.png' } },
              ],
            },
          ],
        }),
      });
      assert.equal(urlRes.status, 400);

      // C: >4 images per message (5 distinct images)
      const fiveImages = [0x01, 0x02, 0x03, 0x04, 0x05].map((b) => ({
        type: 'image',
        dataUrl: makeSizedDataUrl('image/png', 64, b),
        mimeType: 'image/png',
        sizeBytes: 64,
      }));
      const tooManyRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [{ role: 'user', content: '5 fotos', attachments: fiveImages }],
        }),
      });
      assert.equal(tooManyRes.status, 400);

      // D: Single image > 768 KiB decoded
      const oversizedImageUrl = makeSizedDataUrl(
        'image/jpeg',
        MAX_PLAYGROUND_ATTACHMENT_BYTES + 1024,
        0x55,
      );
      const tooBigRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: 'imagen enorme',
              attachments: [
                {
                  type: 'image',
                  dataUrl: oversizedImageUrl,
                  mimeType: 'image/jpeg',
                  sizeBytes: MAX_PLAYGROUND_ATTACHMENT_BYTES + 1024,
                },
              ],
            },
          ],
        }),
      });
      assert.equal(tooBigRes.status, 400);

      assert.equal(upstreamCalled, false, 'Upstream must never be called for invalid multimodal payloads');
    } finally {
      fix.db.close();
    }
  });

  it('8) persists metrics.errorCode === "modality_not_supported" on both HTTP 400 and inline SSE 400 errors', async () => {
    let mode: 'http400' | 'sse400' = 'http400';

    const mockFetch = createOfflineFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;

      if (mode === 'http400') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Multimodal processing is not enabled. Use --enable-multimodal.',
              type: 'invalid_request_error',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                error: {
                  message: 'No endpoints found that support image input',
                  type: 'invalid_request_error',
                  code: 400,
                },
              })}\n\n`,
            ),
          );
          ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
          ctrl.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      const createChatRes = await fix.app.request('/api/playground/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({ modelFullId: fix.modelFullId }),
      });
      const { chat } = (await createChatRes.json()) as { chat: { id: string } };

      // Part A: HTTP 400 non-streaming error
      mode = 'http400';
      const httpErrRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          chatId: chat.id,
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: 'Prueba error HTTP 400',
              attachments: [
                { type: 'image', dataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png', sizeBytes: 68 },
              ],
            },
          ],
        }),
      });
      assert.equal(httpErrRes.status, 400);
      const httpErrBody = (await httpErrRes.json()) as { code?: string };
      assert.equal(httpErrBody.code, 'modality_not_supported');

      // Part B: Inline SSE 400 error
      mode = 'sse400';
      const sseErrRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          chatId: chat.id,
          model: fix.modelFullId,
          stream: true,
          messages: [
            {
              role: 'user',
              content: 'Prueba error SSE 400',
              attachments: [
                { type: 'image', dataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png', sizeBytes: 68 },
              ],
            },
          ],
        }),
      });
      assert.equal(sseErrRes.status, 200);
      const sseBodyText = await sseErrRes.text();
      assert.ok(sseBodyText.includes('"bifrost_code":"modality_not_supported"'));
      await waitForPendingPlaygroundStreamsForTests();

      // Verify both assistant error messages persisted errorCode === 'modality_not_supported'
      const detailRes = await fix.app.request(`/api/playground/chats/${chat.id}`, {
        headers: { Cookie: fix.adminCookie },
      });
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        messages: Array<{
          role: string;
          metrics: { error?: string | null; errorCode?: string | null } | null;
        }>;
      };

      const assistantMsgs = detail.messages.filter((m) => m.role === 'assistant');
      assert.equal(assistantMsgs.length, 2);
      assert.equal(assistantMsgs[0]!.metrics?.errorCode, 'modality_not_supported');
      assert.equal(assistantMsgs[1]!.metrics?.errorCode, 'modality_not_supported');
    } finally {
      fix.db.close();
    }
  });

  it('9) enforces word boundaries & rawCode in modality classification, skips duplicate stream_options retry, deduplicates repeated image_url parts, and restricts 16 MiB limit to POST', async () => {
    // 1) Word boundary & OpenAI punctuation regressions
    assert.equal(isModalityUnsupportedError('User profile is disabled'), false);
    assert.equal(isModalityUnsupportedError('Account provision is not enabled'), false);
    assert.equal(isModalityUnsupportedError('Unsupported filename format'), false);
    assert.equal(
      isModalityUnsupportedError(
        'Invalid content type. image_url is only supported by certain models.',
      ),
      true,
    );
    assert.equal(isModalityUnsupportedError('Bad request', 'modality_not_supported'), true);

    let upstreamCalls = 0;
    let lastCapturedContent: unknown = null;
    let upstreamMode: 'code_only_400' | 'stream_modality_400' | 'echo_content' = 'code_only_400';

    const mockFetch = createOfflineFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://mm-upstream.example.test/')) return undefined;
      upstreamCalls += 1;

      if (upstreamMode === 'code_only_400') {
        return new Response(
          JSON.stringify({
            error: { message: 'Bad request', code: 'modality_not_supported' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (upstreamMode === 'stream_modality_400') {
        return new Response(
          JSON.stringify({
            error: { message: 'Image input is not supported', type: 'invalid_request_error' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      const userMsg = body.messages.find((m) => m.role === 'user');
      lastCapturedContent = userMsg?.content ?? null;
      return new Response(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Dedup OK' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const fix = await setupMultimodalFixture({ fetchImpl: mockFetch });
    try {
      // 2) HTTP 400 with generic message + error.code === 'modality_not_supported'
      upstreamMode = 'code_only_400';
      upstreamCalls = 0;
      const codeOnlyRes = await fix.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${fix.rawApiKey}`,
        },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [{ role: 'user', content: 'test' }],
        }),
      });
      assert.equal(codeOnlyRes.status, 400);
      const codeOnlyBody = (await codeOnlyRes.json()) as { error: { code: string } };
      assert.equal(codeOnlyBody.error.code, 'modality_not_supported');
      assert.equal(upstreamCalls, 1);

      // 3) Streaming HTTP 400 "Image input is not supported" must NOT retry without stream_options
      upstreamMode = 'stream_modality_400';
      upstreamCalls = 0;
      const streamModRes = await fix.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${fix.rawApiKey}`,
        },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: true,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'foto' },
                { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
              ],
            },
          ],
        }),
      });
      assert.equal(streamModRes.status, 400);
      const streamModBody = (await streamModRes.json()) as { error: { code: string } };
      assert.equal(streamModBody.error.code, 'modality_not_supported');
      assert.equal(
        upstreamCalls,
        1,
        'Streaming modality 400 must not trigger a duplicate retry without stream_options',
      );

      // 4) Duplicate image_url parts in content[] must be deduplicated before forwarding upstream
      upstreamMode = 'echo_content';
      upstreamCalls = 0;
      const repeatedParts = Array.from({ length: 6 }, () => ({
        type: 'image_url',
        image_url: { url: TINY_PNG_DATA_URL },
      }));
      const dedupRes = await fix.app.request('/api/playground/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({
          model: fix.modelFullId,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: 'repetidas' }, ...repeatedParts],
            },
          ],
        }),
      });
      assert.equal(dedupRes.status, 200);
      assert.ok(Array.isArray(lastCapturedContent));
      const forwardedImages = (lastCapturedContent as Array<{ type?: string }>).filter(
        (p) => p.type === 'image_url',
      );
      assert.equal(forwardedImages.length, 1, 'Duplicate image_url blocks must be deduplicated');

      // 5) Non-POST on /api/playground/chat stays under 2 MiB limit (returns 413 for >2 MiB body)
      const filler = 'x'.repeat(2_300_000);
      const putRes = await fix.app.request('/api/playground/chat', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: fix.adminCookie },
        body: JSON.stringify({ filler }),
      });
      assert.equal(putRes.status, 413, 'PUT /api/playground/chat must stay limited to 2 MiB');
    } finally {
      fix.db.close();
    }
  });
});

function notebookSse(...chunks: Array<Record<string, unknown> | '[DONE]'>): Response {
  return new Response(chunks.map((chunk) => 'data: ' +
    (typeof chunk === 'string' ? chunk : JSON.stringify(chunk)) + '\n\n').join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function notebookChunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return { choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

async function createStreamingNotebook(fix: Awaited<ReturnType<typeof setupMultimodalFixture>>) {
  const headers = { Cookie: fix.adminCookie, 'Content-Type': 'application/json' };
  const created = await fix.app.request('/api/playground/chats', {
    method: 'POST', headers, body: '{}',
  });
  const { chat: { id } } = await created.json() as { chat: { id: string } };
  const chatPath = '/api/playground/chats/' + id;
  const notebookPath = chatPath + '/notebook';
  const { revision } = await (await fix.app.request(notebookPath, { headers })).json() as { revision: number };
  const notebook = await fix.app.request(notebookPath, {
    method: 'PUT', headers,
    body: JSON.stringify({ revision, notebook: {
      mode: 'on_demand', allowReadAll: false, contextTokens: 512, entries: [],
    } }),
  });
  assert.equal(notebook.status, 200);
  return {
    id,
    read: () => fix.app.request(notebookPath, { headers }),
    history: () => fix.app.request(chatPath, { headers }),
    send: () => fix.app.request('/api/playground/chat', {
      method: 'POST', headers, body: JSON.stringify({
        chatId: id, model: fix.modelFullId, stream: true,
        messages: [{ role: 'user', content: 'Use the notebook.' }],
      }),
    }),
  };
}

it('returns actionable notebook results without exposing keys after permission revocation', async () => {
  const fix = await setupMultimodalFixture({ fetchImpl: createOfflineFetch() });
  try {
    const { id } = await createStreamingNotebook(fix);
    const { db, masterKey, adminUserId } = fix;
    const load = () => loadNotebook(db, masterKey, adminUserId, id);
    const configure = (settings: Partial<ReturnType<typeof load>['notebook']>) => {
      const current = load();
      return saveNotebook(db, masterKey, adminUserId, id, current.revision, { ...current.notebook, ...settings });
    };
    configure({ allowReadAll: true, entries: [{ key: 'fixture', value: 'private fixture' }] });
    const begin = () => createNotebookTurn(db, masterKey, adminUserId, id, load());
    const turn = begin();
    const call = (name: string, args: Record<string, unknown>, active = turn) =>
      JSON.parse(active.execute(name, JSON.stringify(args)));
    assert.deepEqual(call('guardar_nota', { key: 'fixture', value: 'new' }).availableKeys, ['fixture']);
    assert.equal(call('editar_nota', { key: 'missing', value: 'new' }).code, 'note_not_found');
    assert.equal(call('borrar_nota', { key: 'missing' }).code, 'note_not_found');
    const empty = call('buscar_notas', { query: 'unmatched' });
    assert.deepEqual(empty, { ok: true, entries: [], nextCursor: null, limited: false,
      availableKeys: ['fixture'], keysLimited: false });
    assert.equal(call('guardar_nota', { key: 'blank', value: '' }).code, 'invalid_note');
    configure({ entries: [{ key: 'fixture', value: 'externally edited' }, { key: 'external', value: 'secret' }] });
    const change = call('borrar_nota', { key: 'fixture' });
    assert.equal(change.code, 'notebook_changed');
    assert.deepEqual(change.changes, { addedKeys: ['external'], updatedKeys: ['fixture'], removedKeys: [] });
    assert.ok(!JSON.stringify(change).includes('secret'));
    configure({ allowReadAll: false });
    const revoked = call('leer_bloc', {});
    assert.equal(revoked.code, 'notebook_permission_changed');
    assert.equal(revoked.enabled, false);
    assert.equal(call('leer_bloc', {}).code, 'notebook_read_all_disabled');
    assert.equal(call('buscar_notas', { query: 'unmatched' }, begin()).availableKeys, undefined);

    configure({ allowReadAll: true, contextTokens: 64, entries: Array.from({ length: 3 }, (_, index) =>
      ({ key: 'entry_' + index, value: 'x'.repeat(2048) })) });
    const limited = begin();
    assert.equal(call('leer_bloc', {}, limited).code, 'notebook_read_budget_exhausted');
    const full = call('guardar_nota', { key: 'overflow', value: 'y'.repeat(2048) }, limited);
    assert.equal(full.code, 'notebook_full');
    assert.match(full.message, /confirmation/);
    assert.equal(load().notebook.entries.length, 3);

    configure({ contextTokens: 512, entries: [{ key: 'readable', value: 'private fixture' }] });
    let upstreamRequests = 0;
    const result = await runNotebookTurn({
      turn: begin(),
      payload: { messages: [{ role: 'system', content: '' }], stream: true },
      fitsContext: () => true,
      dispatch: async () => {
        upstreamRequests++;
        return notebookSse(notebookChunk({ tool_calls: [{
          index: 0, id: 'read', type: 'function', function: { name: 'leer_bloc', arguments: '{}' },
        }] }, 'tool_calls'), '[DONE]');
      },
      onActivity() { configure({ allowReadAll: false }); },
    });
    assert.equal(upstreamRequests, 1, 'do not replay the completed read after revocation');
    assert.deepEqual(result.report, {
      status: 'incomplete', code: 'notebook_permission_changed', confirmed: 1, rejected: 0, skippedCalls: 0,
    });

    configure({ allowReadAll: true });
    const stale = await runNotebookTurn({
      turn: begin(),
      payload: { messages: [{ role: 'system', content: '' }], stream: true },
      fitsContext: () => true,
      dispatch: async () => {
        configure({ entries: [{ key: 'newer', value: 'fixture' }] });
        return notebookSse(notebookChunk({ tool_calls: ['one', 'two'].map((key, index) => ({
          index, id: key, type: 'function',
          function: { name: 'guardar_nota', arguments: JSON.stringify({ key, value: 'fixture' }) },
        })) }, 'tool_calls'), '[DONE]');
      },
    });
    assert.deepEqual(stale.report, {
      status: 'incomplete', code: 'notebook_changed', confirmed: 0, rejected: 1, skippedCalls: 1,
    });
    assert.deepEqual(load().notebook.entries.map(({ key }) => key), ['newer']);
  } finally {
    fix.db.close();
  }
});

it('streams notebook text before the provider finishes and keeps fragmented tool calls private', { timeout: 10_000 }, async () => {
  const requests: Record<string, unknown>[] = [];
  const enc = new TextEncoder();
  let finishResponse!: () => void;
  const gate = new Promise<void>((resolve) => { finishResponse = resolve; });
  const fix = await setupMultimodalFixture({
    fetchImpl: createOfflineFetch(async (input, init) => {
      if (!String(input).endsWith('/chat/completions')) return undefined;
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) {
        return notebookSse(
          notebookChunk({ tool_calls: [{ index: 0, id: 'call_', type: 'function',
            function: { name: 'guardar_', arguments: '{"key":"fixture",' } }] }),
          notebookChunk({ tool_calls: [{ index: 0, id: 'one',
            function: { name: 'nota', arguments: '"value":"private fixture"}' } }] }),
          notebookChunk({}, 'tool_calls'), '[DONE]',
        );
      }
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(enc.encode('data: ' + JSON.stringify(notebookChunk({ content: 'Saved.' })) + '\n\n'));
          await gate;
          controller.enqueue(enc.encode('data: ' + JSON.stringify(notebookChunk({}, 'stop')) + '\n\ndata: [DONE]\n\n'));
          controller.close();
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }),
  });
  try {
    const notebook = await createStreamingNotebook(fix);
    const response = await notebook.send();
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let body = '';
    while (!body.includes('Saved.')) {
      const frame = await reader.read();
      assert.equal(frame.done, false);
      body += decoder.decode(frame.value);
    }
    assert.ok(body.includes('bifrost.playground.notebook'));
    assert.ok(!body.includes('[DONE]'));
    assert.ok(!body.includes('private fixture'));
    assert.ok(!body.includes('call_one'));
    finishResponse();
    while (true) {
      const frame = await reader.read();
      if (frame.done) break;
      body += decoder.decode(frame.value);
    }
    assert.match(body, /"notebookTurn":\{"status":"complete"\}/);
    assert.match(body, /data: \[DONE\]/);
    const usage = fix.db.prepare(
      'SELECT SUM(prompt_tokens) AS prompts FROM usage_logs WHERE model_full_id = ?',
    ).get(fix.modelFullId);
    assert.ok(Number(usage?.prompts) > 0);
    assert.ok(body.includes('"promptTokens":' + usage?.prompts + ','));
    assert.ok(requests.every(({ stream }) => stream === true));
    assert.match(JSON.stringify(requests[1]!.messages), /"tool_call_id":"call_one"/);
    const { notebook: state } = await (await notebook.read()).json() as {
      notebook: { entries: unknown[] };
    };
    assert.deepEqual(state.entries, [{ key: 'fixture', value: 'private fixture' }]);
  } finally {
    finishResponse();
    await waitForPendingPlaygroundStreamsForTests();
    fix.db.close();
  }
});

it('recovers a private provider tool rejection without replaying a confirmed write', async () => {
  const requests: Record<string, unknown>[] = [];
  const privateError = 'Provider echoed a private tool payload';
  const fix = await setupMultimodalFixture({
    fetchImpl: createOfflineFetch(async (input, init) => {
      if (!String(input).endsWith('/chat/completions')) return undefined;
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) {
        return notebookSse(notebookChunk({ tool_calls: [{
          index: 0, id: 'first', type: 'function',
          function: { name: 'guardar_nota', arguments: '{"key":"fixture","value":"saved fixture"}' },
        }] }, 'tool_calls'), '[DONE]');
      }
      if (requests.length === 2) {
        return notebookSse({ error: { code: 'tool_use_failed', message: privateError } }, '[DONE]');
      }
      if (requests.length === 3) {
        return Response.json({ error: { code: 'tool_use_failed', message: privateError } }, { status: 400 });
      }
      return notebookSse(notebookChunk({ content: 'Only one operation was confirmed.' }, 'stop'), '[DONE]');
    }),
  });
  try {
    const notebook = await createStreamingNotebook(fix);
    const body = await (await notebook.send()).text();
    assert.equal(requests.length, 4);
    assert.ok(requests.slice(0, 3).every(({ tools }) => Array.isArray(tools)));
    assert.equal(JSON.stringify(requests[1]!.messages), JSON.stringify(requests[2]!.messages));
    assert.equal(requests[3]!.tools, undefined);
    assert.ok(!JSON.stringify(requests[3]).includes('saved fixture'));
    assert.match(body, /"status":"incomplete","code":"upstream_tool_rejected","confirmed":1,"rejected":0/);
    assert.match(body, /Only one operation was confirmed/);
    assert.doesNotMatch(body, /Operaciones del bloc confirmadas/);
    assert.ok(!body.includes(privateError));
    assert.ok(!JSON.stringify(fix.db.prepare('SELECT * FROM system_logs').all()).includes(privateError));
    const state = await (await notebook.read()).json() as {
      notebook: { entries: unknown[] };
    };
    assert.deepEqual(state.notebook.entries, [{ key: 'fixture', value: 'saved fixture' }]);
    const history = await (await notebook.history()).json() as {
      messages: Array<{ role: string; content: string; metrics?: { notebookToolActivity?: unknown; notebookTurn?: unknown } }>;
    };
    const assistant = history.messages.find(({ role }) => role === 'assistant');
    assert.equal(assistant?.content, 'Only one operation was confirmed.');
    assert.deepEqual(assistant?.metrics?.notebookTurn, {
      status: 'incomplete', code: 'upstream_tool_rejected', confirmed: 1, rejected: 0, skippedCalls: 0,
    });
    assert.deepEqual(assistant?.metrics?.notebookToolActivity, [{ tool: 'guardar_nota', status: 'success' }]);
  } finally {
    await waitForPendingPlaygroundStreamsForTests();
    fix.db.close();
  }
});

it('preserves seven confirmed notebook writes and rejects a subsequent tool batch as a unit', async () => {
  let calls = 0;
  const fix = await setupMultimodalFixture({
    fetchImpl: createOfflineFetch(async (input, init) => {
      if (!String(input).endsWith('/chat/completions')) return undefined;
      calls++;
      const { tools } = JSON.parse(String(init?.body)) as { tools?: unknown[] };
      const batchSize = calls === 8 ? 2 : 1;
      if (!tools) return notebookSse(notebookChunk({ content: 'The block was left with seven entries.' }, 'stop'), '[DONE]');
      return notebookSse(notebookChunk({ tool_calls: Array.from({ length: batchSize }, (_, index) => ({
        index, id: 'call_' + calls + '_' + index, type: 'function',
        function: { name: 'guardar_nota', arguments: JSON.stringify({ key: 'fixture_' + calls + '_' + index, value: 'fixture' }) },
      })) }, 'tool_calls'), '[DONE]');
    }),
  });
  try {
    const notebook = await createStreamingNotebook(fix);
    const body = await (await notebook.send()).text();
    assert.equal(calls, 9);
    assert.match(body, /"status":"incomplete","code":"tool_limit","confirmed":7,"rejected":0,"skippedCalls":2/);
    const state = await (await notebook.read()).json() as { notebook: { entries: unknown[] } };
    assert.equal(state.notebook.entries.length, 7);
  } finally {
    await waitForPendingPlaygroundStreamsForTests();
    fix.db.close();
  }
});

it('blocks a router stream-options retry if notebook access was revoked in flight', async () => {
  let requests = 0;
  let revoke = () => {};
  const fix = await setupMultimodalFixture({
    fetchImpl: createOfflineFetch(async (input, init) => {
      if (!String(input).endsWith('/chat/completions')) return undefined;
      requests++;
      if (requests === 1) {
        return notebookSse(notebookChunk({ tool_calls: [{
          index: 0, id: 'read', type: 'function',
          function: { name: 'leer_bloc', arguments: '{}' },
        }] }, 'tool_calls'), '[DONE]');
      }
      assert.match(String(init?.body), /private fixture/);
      assert.match(String(init?.body), /stream_options/);
      revoke();
      return Response.json({ error: { message: 'stream_options is not supported' } }, { status: 400 });
    }),
  });
  try {
    const notebook = await createStreamingNotebook(fix);
    const { db, masterKey, adminUserId } = fix;
    const current = loadNotebook(db, masterKey, adminUserId, notebook.id);
    saveNotebook(db, masterKey, adminUserId, notebook.id, current.revision, {
      ...current.notebook, allowReadAll: true, entries: [{ key: 'fixture', value: 'private fixture' }],
    });
    revoke = () => {
      const latest = loadNotebook(db, masterKey, adminUserId, notebook.id);
      saveNotebook(db, masterKey, adminUserId, notebook.id, latest.revision, {
        ...latest.notebook, allowReadAll: false,
      });
    };
    const body = await (await notebook.send()).text();
    assert.equal(requests, 2);
    assert.match(body, /"code":"notebook_permission_changed"/);
    assert.doesNotMatch(body, /private fixture/);
  } finally {
    await waitForPendingPlaygroundStreamsForTests();
    fix.db.close();
  }
});

it('keeps the HTTP quota error when a notebook stream cannot start', async () => {
  let calls = 0;
  const fix = await setupMultimodalFixture({
    fetchImpl: createOfflineFetch(async (input) => {
      if (!String(input).endsWith('/chat/completions')) return undefined;
      calls++;
      return Response.json({ error: { message: 'Private provider quota detail' } }, {
        status: 429, headers: { 'Retry-After': '30' },
      });
    }),
  });
  try {
    const notebook = await createStreamingNotebook(fix);
    const response = await notebook.send();
    assert.equal(response.status, 429);
    assert.equal(calls, 1);
    assert.ok(!(await response.text()).includes('Private provider quota detail'));
  } finally {
    await waitForPendingPlaygroundStreamsForTests();
    fix.db.close();
  }
});
