import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, DEFAULT_PLAYGROUND_SYSTEM_PROMPT, api } from '../api';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
    },
  });
}

describe('panel/src/api.ts', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves only supported notebook activity from JSON responses and stored history', async () => {
    const activity = [
      { tool: 'buscar_notas', status: 'success', query: 'private' },
      { tool: 'leer_bloc', status: 'success', complete: true },
      { tool: 'guardar_nota', status: 'error', complete: true },
      { tool: 'unknown', status: 'success' },
    ];
    const expected = [
      { tool: 'buscar_notas', status: 'success' },
      { tool: 'leer_bloc', status: 'success', complete: true },
      { tool: 'guardar_nota', status: 'error' },
    ];
    fetchMock.mockResolvedValueOnce(jsonResponse({ content: 'Respuesta', notebookToolActivity: activity }));
    const response = await api.streamPlaygroundChat({ model: 'demo/model', messages: [{ role: 'user', content: 'Hola' }] });
    expect(response.notebookToolActivity).toEqual(expected);
    fetchMock.mockResolvedValueOnce(jsonResponse({
      chat: { id: 'chat-1', title: 'Chat' },
      messages: [{ id: 'message-1', chatId: 'chat-1', role: 'assistant', content: 'Respuesta', metrics: { notebookToolActivity: activity } }],
    }));
    const history = await api.getPlaygroundChat('chat-1');
    expect(history.messages[0]?.metrics?.notebookToolActivity).toEqual(expected);
  });
  it('normalizes editing, deletion and incomplete turn metadata from JSON and history', async () => {
    const activity = [
      { tool: 'editar_nota', status: 'success', key: 'private' },
      { tool: 'borrar_nota', status: 'error', value: 'private' },
      ...Array.from({ length: 6 }, () => ({ tool: 'buscar_notas', status: 'success' })),
      { tool: 'leer_bloc', status: 'success' },
    ];
    const report = { status: 'incomplete', code: 'notebook_changed', confirmed: 7, rejected: 1, skippedCalls: 2 };
    const expected = activity.slice(0, 8).map(({ tool, status }) => ({ tool, status }));
    fetchMock.mockResolvedValueOnce(jsonResponse({
      content: 'Respuesta parcial', notebookToolActivity: activity, notebookTurn: { ...report, private: 'note' },
    }));
    const response = await api.streamPlaygroundChat({ model: 'demo/model', messages: [{ role: 'user', content: 'Hola' }] });
    expect(response.notebookToolActivity).toEqual(expected);
    expect(response.notebookTurn).toEqual(report);

    fetchMock.mockResolvedValueOnce(jsonResponse({
      chat: { id: 'chat-1', title: 'Chat' },
      messages: [
        { id: 'm1', role: 'assistant', content: 'Parcial', metrics: { notebookToolActivity: activity, notebookTurn: report } },
        { id: 'm2', role: 'assistant', content: 'Completa', metrics: { notebookTurn: { status: 'complete' } } },
        { id: 'm3', role: 'assistant', content: 'Inválida', metrics: { notebookTurn: { ...report, confirmed: -1 } } },
      ],
    }));
    const history = await api.getPlaygroundChat('chat-1');
    expect(history.messages[0]?.metrics?.notebookToolActivity).toEqual(expected);
    expect(history.messages[0]?.metrics?.notebookTurn).toEqual(report);
    expect(history.messages[1]?.metrics?.notebookTurn).toEqual({ status: 'complete' });
    expect(history.messages[2]?.metrics?.notebookTurn).toBeUndefined();
  });

  it('emits notebook activity and recovery phases and reconciles the final SSE summary', async () => {
    const activity = { tool: 'editar_nota', status: 'success' };
    const report = { status: 'incomplete', code: 'upstream_stream_error', confirmed: 1, rejected: 0, skippedCalls: 1 };
    const frames = [
      { object: 'bifrost.playground.notebook', activity: { ...activity, key: 'private' } },
      { object: 'bifrost.playground.notebook', phase: 'retrying', code: 'upstream_stream_error' },
      { object: 'bifrost.playground.notebook', activity: { tool: 'borrar_nota', status: 'success' } },
      { object: 'bifrost.playground.notebook', phase: 'closing', code: 'upstream_stream_error' },
      { choices: [{ delta: { content: 'Parcial', reasoning_content: 'Pensando' } }] },
      { object: 'bifrost.playground.metrics', notebookToolActivity: [activity], notebookTurn: report, ttftMs: 123, tokensPerSec: 25 },
    ].map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
    fetchMock.mockResolvedValueOnce(sseResponse([frames.slice(0, 75), frames.slice(75)]));
    const onNotebook = vi.fn();
    const onDelta = vi.fn();
    const result = await api.streamPlaygroundChat(
      { model: 'demo/model', messages: [{ role: 'user', content: 'Hola' }] }, onDelta, { onNotebook },
    );
    expect(onNotebook.mock.calls.map(([event]) => event)).toEqual([
      { activity }, { phase: 'retrying', code: 'upstream_stream_error' },
      { activity: { tool: 'borrar_nota', status: 'success' } },
      { phase: 'closing', code: 'upstream_stream_error' },
    ]);
    expect(onDelta).toHaveBeenLastCalledWith('Parcial', 'Pensando');
    expect(result.notebookToolActivity).toEqual([activity]);
    expect(result.notebookTurn).toEqual(report);
    expect(result.ttftMs).toBe(123);
    expect(result.tokensPerSec).toBe(25);
  });
  describe('Playground SSE streaming parser (sendPlaygroundChat / streamPlaygroundChat)', () => {
    it('parses split SSE chunks, reasoning_content, bifrost.playground.metrics frame, and [DONE]', async () => {
      const frame1 =
        'data: {"choices":[{"delta":{"reasoning_content":"Analizando "}}]}\n\n' +
        'data: {"choices":[{"delta":{"reasoning_content":"el prompt","content":"Hola "}}]}\n\n';
      const frame2 =
        'data: {"choices":[{"delta":{"content":"mundo!"}}]}\n\n' +
        'data: {"object":"bifrost.playground.metrics","ttftMs":145,"tokensPerSec":72.5,' +
        '"usage":{"prompt_tokens":20,"completion_tokens":12,"completion_tokens_details":{"reasoning_tokens":8}}}\n\n' +
        'data: [DONE]\n\n';

      // Deliberately split JSON frames mid-line across stream reads
      const combined = `: keepalive comment\n\n${frame1}data: {malformed-json}\n\n${frame2}`;
      const splitA = combined.slice(0, 48);
      const splitB = combined.slice(48, 130);
      const splitC = combined.slice(130, 235);
      const splitD = combined.slice(235);

      fetchMock.mockResolvedValueOnce(sseResponse([splitA, splitB, splitC, splitD]));

      const deltas: Array<{ text: string; reasoning: string | undefined }> = [];
      const result = await api.streamPlaygroundChat(
        {
          model: 'openrouter/deepseek/deepseek-r1:free',
          messages: [{ role: 'user', content: 'Di hola' }],
          temperature: 0.4,
          maxTokens: 256,
          reasoningEffort: 'medium',
          chatId: 'chat-1',
        },
        (partialText, partialReasoning) => {
          deltas.push({ text: partialText, reasoning: partialReasoning });
        }
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('/api/playground/chat');
      expect(init?.method).toBe('POST');
      const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sentBody.stream).toBe(true);
      expect(sentBody.chatId).toBe('chat-1');
      expect(sentBody.reasoning_effort).toBe('medium');

      expect(deltas).toEqual([
        { text: '', reasoning: 'Analizando ' },
        { text: 'Hola ', reasoning: 'Analizando el prompt' },
        { text: 'Hola mundo!', reasoning: 'Analizando el prompt' },
      ]);

      expect(result.content).toBe('Hola mundo!');
      expect(result.reasoningContent).toBe('Analizando el prompt');
      expect(result.model).toBe('openrouter/deepseek/deepseek-r1:free');
      expect(result.ttftMs).toBe(145);
      expect(result.tokensPerSec).toBe(72.5);
      expect(result.usage).toEqual({
        promptTokens: 20,
        completionTokens: 12,
        reasoningTokens: 8,
        totalTokens: 40,
      });
    });

    it('throws ApiError with server message on HTTP error response', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'Modelo no permitido para este usuario' }, 403)
      );

      await expect(
        api.sendPlaygroundChat({
          model: 'groq/llama-3.3-70b',
          messages: [{ role: 'user', content: 'ping' }],
          stream: true,
        })
      ).rejects.toMatchObject({
        name: 'ApiError',
        status: 403,
        message: 'Modelo no permitido para este usuario',
      });
    });

    it('propagates AbortSignal to fetch and rejects when aborted', async () => {
      const controller = new AbortController();
      const abortErr = new DOMException('Aborted', 'AbortError');

      fetchMock.mockImplementationOnce((_input, init) => {
        expect(init?.signal).toBe(controller.signal);
        return Promise.reject(abortErr);
      });

      controller.abort();

      await expect(
        api.streamPlaygroundChat(
          {
            model: 'groq/llama-3.3-70b',
            messages: [{ role: 'user', content: 'cancel me' }],
          },
          undefined,
          { signal: controller.signal }
        )
      ).rejects.toThrow('Aborted');
    });
  });

  describe('ApiError normalization (401 / 403 / 409 / 429)', () => {
    it('normalizes 401 expired session errors', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'Sesión expirada. Inicia sesión nuevamente.' }, 401)
      );

      let caught: unknown;
      try {
        await api.getMe();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(401);
      expect(apiErr.message).toBe('Sesión expirada. Inicia sesión nuevamente.');
      expect(apiErr.data).toEqual({ error: 'Sesión expirada. Inicia sesión nuevamente.' });
    });

    it('normalizes 403 guest forbidden errors', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'Acceso restringido a administradores', role: 'guest' }, 403)
      );

      await expect(api.getUsers()).rejects.toMatchObject({
        name: 'ApiError',
        status: 403,
        message: 'Acceso restringido a administradores',
        data: { role: 'guest' },
      });
    });

    it('normalizes 409 NODE_PROVIDER_COLLISION errors preserving payload metadata', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'El nodo ya tiene otra clave asignada para el mismo proveedor',
            code: 'NODE_PROVIDER_COLLISION',
            conflictingKeyId: 'key-existing-1',
          },
          409
        )
      );

      let caught: unknown;
      try {
        await api.assignKeyNode('groq', 'key-2', 'node-eu-1', false);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(409);
      expect(apiErr.data.code).toBe('NODE_PROVIDER_COLLISION');
      expect(apiErr.data.conflictingKeyId).toBe('key-existing-1');
    });

    it('normalizes 429 rate-limit errors preserving reset_at', async () => {
      const resetAt = 1763500000;
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'Límite de cuota excedido', reset_at: resetAt }, 429)
      );

      let caught: unknown;
      try {
        await api.getModels();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(429);
      expect(apiErr.message).toBe('Límite de cuota excedido');
      expect(apiErr.data.reset_at).toBe(resetAt);
    });

    it('falls back to HTTP status message on non-JSON empty error response', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 502 }));

      await expect(api.getHealth()).rejects.toMatchObject({
        name: 'ApiError',
        status: 502,
        message: 'Error HTTP 502',
      });
    });
  });

  describe('addProviderKey default egressMode & setKeyEgress / assignKeyNode', () => {
    it('sends egressMode: "none" and status: "no_node" by default when no egress/node/status/enabled is provided', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          key: {
            id: 'k-1',
            providerId: 'groq',
            label: 'Clave principal',
            last4: '9876',
            nodeId: null,
            egressMode: 'none',
            status: 'no_node',
          },
        })
      );

      const created = await api.addProviderKey('groq', {
        label: '  Clave principal  ',
        secret: 'test-provider-secret-9876',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('/api/providers/groq/keys');
      expect(init?.method).toBe('POST');

      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        label: 'Clave principal',
        secret: 'test-provider-secret-9876',
        egressMode: 'none',
        status: 'no_node',
      });
      expect(created.status).toBe('no_node');
      expect(created.nodeId).toBeNull();
      expect(created.egressMode).toBe('none');
    });

    it('honors explicit enabled: true, explicit status: "active", and explicit egressMode values', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            key: { id: 'k-2', label: 'Activa', last4: '1111', nodeId: 'node-1', status: 'active' },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: { id: 'k-3', label: 'Explicita', last4: '2222', nodeId: null, status: 'active' },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: {
              id: 'k-4',
              label: 'Directa',
              last4: '3333',
              nodeId: null,
              egressMode: 'direct',
              status: 'active',
            },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: {
              id: 'k-5',
              label: 'Nodo',
              last4: '4444',
              nodeId: 'node-2',
              egressMode: 'node',
              status: 'active',
            },
          })
        );

      const k2 = await api.addProviderKey('openrouter', {
        label: 'Activa',
        secret: 'test-secret-1111',
        enabled: true,
        dailyQuotaLimit: 50000,
        nodeId: 'node-1',
      });

      const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<
        string,
        unknown
      >;
      expect(firstBody.status).toBe('active');
      expect(firstBody.dailyQuotaLimit).toBe(50000);
      expect(firstBody.nodeId).toBe('node-1');
      // Derived egressMode when backend response omits it
      expect(k2.egressMode).toBe('node');

      const k3 = await api.addProviderKey('openrouter', {
        label: 'Explicita',
        secret: 'test-secret-2222',
        status: 'active',
      });

      const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<
        string,
        unknown
      >;
      expect(secondBody.status).toBe('active');
      expect(k3.egressMode).toBe('direct');

      const k4 = await api.addProviderKey('openrouter', {
        label: 'Directa',
        secret: 'test-secret-3333',
        egressMode: 'direct',
      });
      const thirdBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)) as Record<
        string,
        unknown
      >;
      expect(thirdBody).toEqual({
        label: 'Directa',
        secret: 'test-secret-3333',
        egressMode: 'direct',
      });
      expect(k4.egressMode).toBe('direct');

      const k5 = await api.addProviderKey('openrouter', {
        label: 'Nodo',
        secret: 'test-secret-4444',
        egressMode: 'node',
        nodeId: 'node-2',
        confirmForce: true,
      });
      const fourthBody = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body)) as Record<
        string,
        unknown
      >;
      expect(fourthBody).toEqual({
        label: 'Nodo',
        secret: 'test-secret-4444',
        egressMode: 'node',
        nodeId: 'node-2',
        confirmForce: true,
      });
      expect(k5.egressMode).toBe('node');
    });

    it('supports setKeyEgress and assignKeyNode with "none", "direct", and "node" modes', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            key: {
              id: 'k-10',
              label: 'Key 10',
              last4: '1010',
              nodeId: null,
              egressMode: 'none',
              status: 'no_node',
            },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: {
              id: 'k-10',
              label: 'Key 10',
              last4: '1010',
              nodeId: null,
              egressMode: 'direct',
              status: 'active',
            },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: {
              id: 'k-10',
              label: 'Key 10',
              last4: '1010',
              nodeId: 'node-eu-1',
              egressMode: 'node',
              forcedNode: true,
              status: 'active',
            },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: {
              id: 'k-10',
              label: 'Key 10',
              last4: '1010',
              nodeId: null,
              status: 'disabled',
            },
          })
        );

      const asNone = await api.setKeyEgress('groq', 'k-10', { egressMode: 'none' });
      expect(asNone.egressMode).toBe('none');
      expect(asNone.status).toBe('no_node');
      expect(asNone.nodeId).toBeNull();
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
        nodeId: null,
        confirmForce: false,
        egressMode: 'none',
      });

      const asDirect = await api.setKeyEgress('groq', 'k-10', { egressMode: 'direct' });
      expect(asDirect.egressMode).toBe('direct');
      expect(asDirect.status).toBe('active');
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
        nodeId: null,
        confirmForce: false,
        egressMode: 'direct',
      });

      const asNode = await api.setKeyEgress('groq', 'k-10', {
        egressMode: 'node',
        nodeId: 'node-eu-1',
        confirmForce: true,
      });
      expect(asNode.egressMode).toBe('node');
      expect(asNode.nodeId).toBe('node-eu-1');
      expect(asNode.forcedNode).toBe(true);
      expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
        nodeId: 'node-eu-1',
        confirmForce: true,
        egressMode: 'node',
      });

      const asLegacyAssign = await api.assignKeyNode('groq', 'k-10', null, false, 'none');
      expect(asLegacyAssign.egressMode).toBe('none');
      expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
        nodeId: null,
        confirmForce: false,
        egressMode: 'none',
      });
    });
  });

  describe('Resilient normalization for providers, metrics, benchmarks, and backups', () => {
    it('normalizes partial provider payloads without throwing on malformed schema_json', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          providers: [
            {
              id: 'groq',
              name: 'Groq',
              schema_json: '{broken-json',
              keys: [{ id: 'k1', status: 'unknown_status' }],
            },
            {
              schema_json: JSON.stringify({
                id: 'cerebras',
                name: 'Cerebras',
                packageType: 'official-json',
                modelsSource: 'api',
                baseUrl: 'https://api.cerebras.ai/v1',
              }),
            },
          ],
        })
      );

      const res = await api.getProviders();
      expect(res.providers).toHaveLength(2);
      expect(res.providers[0]).toMatchObject({
        id: 'groq',
        name: 'Groq',
        enabled: true,
        keysCount: 1,
      });
      expect(res.providers[0]?.keys?.[0]?.status).toBe('active');
      expect(res.providers[1]).toMatchObject({
        id: 'cerebras',
        name: 'Cerebras',
        baseUrl: 'https://api.cerebras.ai/v1',
      });
    });

    it('preserves null values in metrics summary and handles empty/partial payloads', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          usedTokensToday: 1200,
          totalDailyLimit: null,
          quotaPercentageRemaining: null,
          nextResetAt: null,
          providerQuotas: [
            {
              provider_id: 'openrouter',
              provider_name: 'OpenRouter',
              rate_limit_kind: 'requests',
              active_window: 'day',
              configured_limit: null,
              inferred_limit: null,
              effective_limit: null,
              used_in_window: 5,
              remaining_in_window: null,
              header_remaining: null,
              earliest_reset_at: null,
            },
          ],
        })
      );

      const summary = await api.getMetricsSummary();
      expect(summary.quotaPercentageRemaining).toBeNull();
      expect(summary.totalDailyLimit).toBeNull();
      expect(summary.effectiveLimit).toBeNull();
      expect(summary.nextResetAt).toBeNull();
      expect(summary.usedTokensToday).toBe(1200);
      expect(summary.providerQuotas).toHaveLength(1);
      expect(summary.providerQuotas?.[0]).toMatchObject({
        providerId: 'openrouter',
        unit: 'requests',
        configuredLimit: null,
        inferredLimit: null,
        effectiveLimit: null,
        remainingInWindow: null,
        headerRemaining: null,
        earliestResetAt: null,
      });

      // Empty partial responses on secondary metrics endpoints never throw
      fetchMock
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(jsonResponse({ providers: [{ id: 'groq', days: [{ date: '2026-01-01', totalRequests: 0, uptimePct: 100 }] }] }));

      const freeQuota = await api.getFreeQuota();
      expect(freeQuota.effectiveLimit).toBeNull();
      expect(freeQuota.quotaPercentageRemaining).toBeNull();
      expect(freeQuota.providers).toEqual([]);

      const latency = await api.getMetricsLatency();
      expect(latency).toEqual({ buckets: [], overall: null, overallRaw: null });

      const speed = await api.getMetricsSpeed();
      expect(speed).toEqual({ models: [], cacheByProvider: [] });

      const uptime = await api.getMetricsUptime();
      expect(uptime).toHaveLength(1);
      expect(uptime[0]?.days).toHaveLength(60);
      expect(uptime[0]?.overallUptimePct).toBeNull();
    });

    it('normalizes partial and complete model benchmark payloads without throwing', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(
          jsonResponse({
            canonicalModelId: 'deepseek/deepseek-r1',
            sources: {
              lmarena: {
                score: 1358,
                rank: 4,
                totalRanked: 120,
                license: 'CC BY 4.0',
              },
              artificialwatch: {
                globalIndex: 88.2,
                medianPercentile: 94,
                axes: [{ axisKey: 'coding', label: 'Código', percentile: 96 }],
              },
              epoch: {
                runs: [{ id: 'gpqa', name: 'GPQA Diamond', score: 71.5, stderr: 1.2 }],
              },
              opencharts: {
                compositeIndex: 91.4,
                grade: 'A+',
                rankRange: '#1-5',
              },
            },
          })
        );

      const emptyBench = await api.getModelBenchmarks('groq/llama-3.3-70b');
      expect(emptyBench.fullId).toBe('groq/llama-3.3-70b');
      expect(emptyBench.lmarena.available).toBe(false);
      expect(emptyBench.lmarena.score).toBeNull();
      expect(emptyBench.artificialwatch.available).toBe(false);
      expect(emptyBench.epoch.available).toBe(false);
      expect(emptyBench.opencharts.available).toBe(false);

      const fullBench = await api.getModelBenchmarks('openrouter/deepseek/deepseek-r1:free');
      expect(fullBench.canonicalModelId).toBe('deepseek/deepseek-r1');
      expect(fullBench.lmarena).toMatchObject({
        available: true,
        score: 1358,
        rank: 4,
        license: 'CC BY 4.0',
      });
      expect(fullBench.artificialwatch).toMatchObject({
        available: true,
        globalIndex: 88.2,
        medianPercentile: 94,
      });
      expect(fullBench.epoch.runs[0]).toMatchObject({
        benchmarkId: 'gpqa',
        score: 71.5,
        stderr: 1.2,
      });
      expect(fullBench.opencharts).toMatchObject({
        available: true,
        compositeIndex: 91.4,
        grade: 'A+',
        rankRange: '#1-5',
      });
    });

    it('handles backup export Blob, multipart import, base64 fallback on 415, and preserves password errors', async () => {
      const exportBytes = new Uint8Array([0x42, 0x49, 0x46, 0x31]);
      fetchMock.mockResolvedValueOnce(
        new Response(exportBytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        })
      );

      const blob = await api.exportBackup({
        password: 'test-backup-password',
        includeProvidersAndConfig: true,
        includeProviderKeys: true,
        includeUsersAndQuotas: false,
        includeNodes: true,
      });
      expect(blob.size).toBe(4);

      // Export error throws ApiError
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Contraseña demasiado corta' }, 400));
      await expect(
        api.exportBackup({
          password: '123',
          includeProvidersAndConfig: true,
          includeProviderKeys: false,
          includeUsersAndQuotas: false,
          includeNodes: false,
        })
      ).rejects.toMatchObject({
        name: 'ApiError',
        status: 400,
        message: 'Contraseña demasiado corta',
      });

      // Import fallback to JSON base64 when endpoint returns 415
      const backupFile = new File([exportBytes], 'backup.bifrost.enc', {
        type: 'application/octet-stream',
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: 'Unsupported Media Type' }, 415))
        .mockResolvedValueOnce(
          jsonResponse({
            ok: true,
            message: 'Respaldo restaurado',
            restored: { providers: 2, nodes: 1 },
          })
        );

      const imported = await api.importBackup(backupFile, 'test-backup-password');
      expect(imported).toEqual({
        ok: true,
        message: 'Respaldo restaurado',
        restored: { providers: 2, nodes: 1 },
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const fallbackBody = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body)) as Record<
        string,
        unknown
      >;
      expect(fallbackBody.fileBase64).toBe(btoa('BIF1'));

      // Import password error on 400 does NOT trigger fallback retry
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'Contraseña incorrecta al descifrar respaldo' }, 400)
      );
      await expect(api.importBackup(backupFile, 'wrong-pass')).rejects.toMatchObject({
        name: 'ApiError',
        status: 400,
        message: 'Contraseña incorrecta al descifrar respaldo',
      });
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
  });

  describe('Admin Quota Calibration diagnostics (getQuotaCalibration)', () => {
    it('builds query params, normalizes full report, and preserves null fields', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          granularity: 'day',
          range: '7d',
          tolerancePct: 10,
          generatedAt: '2026-11-27T20:00:00.000Z',
          summary: {
            totalBuckets: 3,
            evaluatedBuckets: 2,
            greenCount: 1,
            redCount: 1,
            neutralCount: 1,
            accuracyPct: 50,
            meanAbsErrorPct: 30,
          },
          providers: [
            {
              providerId: 'openrouter',
              providerName: 'OpenRouter',
              unit: 'requests',
              activeWindow: 'day',
              summary: {
                totalBuckets: 3,
                evaluatedBuckets: 2,
                greenCount: 1,
                redCount: 1,
                neutralCount: 1,
                accuracyPct: 50,
                meanAbsErrorPct: 30,
              },
              buckets: [
                {
                  bucketStart: 1795564800,
                  bucketStartIso: '2026-11-26T00:00:00.000Z',
                  label: '2026-11-26',
                  unit: 'requests',
                  predictedLimit: 100,
                  latestPredictedLimit: 100,
                  confidence: 'configured',
                  usableKeysCount: 2,
                  actualUsed: 100,
                  allKeysExhausted: true,
                  exhaustedAt: '2026-11-26T18:30:00.000Z',
                  exhaustedUsed: 100,
                  deltaPct: 0,
                  status: 'green',
                  updatedAt: '2026-11-26T18:30:00.000Z',
                },
                {
                  bucketStart: 1795651200,
                  bucketStartIso: '2026-11-27T00:00:00.000Z',
                  label: '2026-11-27',
                  unit: 'requests',
                  predictedLimit: 100,
                  latestPredictedLimit: 40,
                  confidence: 'inferred',
                  usableKeysCount: 2,
                  actualUsed: 40,
                  allKeysExhausted: true,
                  exhaustedAt: '2026-11-27T12:00:00.000Z',
                  exhaustedUsed: 40,
                  deltaPct: -60,
                  status: 'red',
                  updatedAt: '2026-11-27T12:00:00.000Z',
                },
                {
                  bucket_start: 1795478400,
                  unit: 'requests',
                  predicted_limit: null,
                  latest_predicted_limit: null,
                  actual_used: 15,
                  all_keys_exhausted: false,
                  exhausted_at: null,
                  exhausted_used: null,
                  delta_pct: null,
                  status: 'neutral',
                },
              ],
            },
          ],
        })
      );

      const report = await api.getQuotaCalibration({
        providerId: 'openrouter',
        granularity: 'day',
        range: '7d',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('/api/admin/quota-calibration?providerId=openrouter&granularity=day&range=7d');
      expect(init?.method).toBe('GET');

      expect(report.granularity).toBe('day');
      expect(report.range).toBe('7d');
      expect(report.tolerancePct).toBe(10);
      expect(report.summary).toEqual({
        totalBuckets: 3,
        evaluatedBuckets: 2,
        greenCount: 1,
        redCount: 1,
        neutralCount: 1,
        accuracyPct: 50,
        meanAbsErrorPct: 30,
      });
      expect(report.providers).toHaveLength(1);
      expect(report.providers[0]?.buckets[0]?.status).toBe('green');
      expect(report.providers[0]?.buckets[1]?.status).toBe('red');
      expect(report.providers[0]?.buckets[1]?.deltaPct).toBe(-60);
      expect(report.providers[0]?.buckets[2]).toMatchObject({
        predictedLimit: null,
        latestPredictedLimit: null,
        actualUsed: 15,
        allKeysExhausted: false,
        exhaustedAt: null,
        exhaustedUsed: null,
        deltaPct: null,
        status: 'neutral',
      });
    });

    it('handles empty partial payload safely and surfaces 403 errors for non-admin users', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(jsonResponse({ error: 'Administrator privileges required.' }, 403));

      const emptyReport = await api.getQuotaCalibration({ granularity: 'hour' });
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/admin/quota-calibration?granularity=hour');
      expect(emptyReport).toMatchObject({
        granularity: 'hour',
        range: '24h',
        tolerancePct: 10,
        summary: {
          totalBuckets: 0,
          evaluatedBuckets: 0,
          greenCount: 0,
          redCount: 0,
          neutralCount: 0,
          accuracyPct: null,
          meanAbsErrorPct: null,
        },
        providers: [],
      });

      await expect(api.getQuotaCalibration()).rejects.toMatchObject({
        name: 'ApiError',
        status: 403,
        message: 'Administrator privileges required.',
      });
    });
  });

  describe('Exit nodes tlsFingerprint normalization (LOG-17) & sensitive manifest updates (BF-02)', () => {
    it('preserves tlsFingerprint from GET /api/nodes in camelCase, snake_case, and null', async () => {
      const fpA = 'A1B2C3D4'.repeat(8);
      const fpB = 'F0E1D2C3'.repeat(8);
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          nodes: [
            {
              id: 'node-pub-1',
              name: 'Public Camel',
              mode: 'public_ip',
              endpoint: '203.0.113.10:9443',
              tlsFingerprint: fpA,
              status: 'online',
              lastSeenAt: 1795564800000,
              lastRotatedAt: null,
            },
            {
              id: 'node-pub-2',
              name: 'Public Snake',
              mode: 'public_ip',
              endpoint: '203.0.113.11:9443',
              tls_fingerprint: fpB,
              status: 'online',
              last_seen_at: 1795564800000,
              last_rotated_at: null,
            },
            {
              id: 'node-ts-1',
              name: 'Tailscale Node',
              mode: 'tailscale',
              endpoint: '100.64.0.10:9443',
              status: 'online',
              lastSeenAt: null,
              lastRotatedAt: null,
            },
          ],
        })
      );

      const nodes = await api.getNodes();
      expect(nodes).toHaveLength(3);
      expect(nodes[0]?.tlsFingerprint).toBe(fpA);
      expect(nodes[1]?.tlsFingerprint).toBe(fpB);
      expect(nodes[2]?.tlsFingerprint).toBeNull();
    });

    it('sends confirmSensitiveChange: true only when explicitly confirmed and preserves 409 MANIFEST_SENSITIVE_CHANGE payload', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(
            {
              code: 'MANIFEST_SENSITIVE_CHANGE',
              requiresConfirmation: true,
              changes: [
                {
                  providerId: 'groq',
                  field: 'baseUrl',
                  previous: 'https://api.groq.com/openai/v1',
                  next: 'https://api-v2.groq.com/openai/v1',
                },
              ],
              message: 'Sensitive fields changed',
            },
            409
          )
        )
        .mockResolvedValueOnce(
          jsonResponse({
            ok: true,
            updated: ['groq'],
            skipped: [],
            providers: [],
          })
        );

      let caught: unknown;
      try {
        await api.updateInstalledMarketplaceProviders('groq');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(409);
      expect(apiErr.data.code).toBe('MANIFEST_SENSITIVE_CHANGE');
      expect(Array.isArray(apiErr.data.changes)).toBe(true);
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
        providerId: 'groq',
      });

      const confirmed = await api.updateInstalledMarketplaceProviders('groq', true);
      expect(confirmed.ok).toBe(true);
      expect(confirmed.updated).toEqual(['groq']);
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
        providerId: 'groq',
        confirmSensitiveChange: true,
      });
    });
  });

  describe('Playground multimodal attachments & modality_not_supported error handling', () => {
    it('exports DEFAULT_PLAYGROUND_SYSTEM_PROMPT and forwards useDefaultSystemPrompt when provided', async () => {
      expect(DEFAULT_PLAYGROUND_SYSTEM_PROMPT.length).toBeGreaterThan(40);
      expect(DEFAULT_PLAYGROUND_SYSTEM_PROMPT.toLowerCase()).toContain('imagen');

      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          content: 'Respuesta ok',
          model: 'groq/llama-3.3-70b',
          ttftMs: 42,
          tokensPerSec: 60,
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            reasoningTokens: 0,
            totalTokens: 15,
          },
        })
      );

      await api.sendPlaygroundChat({
        model: 'groq/llama-3.3-70b',
        messages: [{ role: 'user', content: 'hola' }],
        useDefaultSystemPrompt: false,
        stream: false,
      });

      const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<
        string,
        unknown
      >;
      expect(sentBody.useDefaultSystemPrompt).toBe(false);
    });

    it('normalizes attachments and metrics.errorCode in api.getPlaygroundChat', async () => {
      const pngDataUrl =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII=';
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          chat: {
            id: 'chat-mm-1',
            title: 'Prueba imagen',
            modelFullId: 'nvidia-nim/meta/llama-3.1-8b-instruct',
            messageCount: 2,
            createdAt: 1763500000,
            updatedAt: 1763500010,
          },
          messages: [
            {
              id: 'msg-user-1',
              chatId: 'chat-mm-1',
              role: 'user',
              content: '¿Qué aparece en la captura?',
              reasoningContent: null,
              attachments: [
                {
                  type: 'image',
                  dataUrl: pngDataUrl,
                  mimeType: 'image/png',
                  name: 'captura.png',
                  sizeBytes: 68,
                },
                {
                  type: 'image',
                  dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
                  mimeType: 'image/svg+xml',
                  name: 'bad.svg',
                  sizeBytes: 11,
                },
                {
                  type: 'image',
                  dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
                  mimeType: 'image/png',
                  name: 'spoofed.png',
                  sizeBytes: 11,
                },
              ],
              modelFullId: 'nvidia-nim/meta/llama-3.1-8b-instruct',
              metrics: null,
              createdAt: 1763500001,
            },
            {
              id: 'msg-assistant-1',
              chatId: 'chat-mm-1',
              role: 'assistant',
              content: 'Multimodal processing is not enabled for this deployment.',
              reasoningContent: null,
              attachments: [],
              modelFullId: 'nvidia-nim/meta/llama-3.1-8b-instruct',
              metrics: {
                error: 'Multimodal processing is not enabled for this deployment.',
                errorCode: 'modality_not_supported',
              },
              createdAt: 1763500002,
            },
          ],
        })
      );

      const detail = await api.getPlaygroundChat('chat-mm-1');
      expect(detail.messages).toHaveLength(2);
      expect(detail.messages[0]?.attachments).toEqual([
        {
          type: 'image',
          dataUrl: pngDataUrl,
          mimeType: 'image/png',
          name: 'captura.png',
          sizeBytes: 68,
        },
      ]);
      expect(detail.messages[1]?.attachments).toEqual([]);
      expect(detail.messages[1]?.metrics).toEqual({
        error: 'Multimodal processing is not enabled for this deployment.',
        errorCode: 'modality_not_supported',
      });
    });

    it('throws ApiError with modality_not_supported on inline SSE error frame', async () => {
      const sseChunks = [
        'data: {"error":{"message":"Multimodal processing is not enabled. Pass --enable-multimodal.","type":"invalid_request_error","code":400,"bifrost_code":"modality_not_supported"}}\n\n',
        'data: {"object":"bifrost.playground.metrics","ttftMs":35,"tokensPerSec":0,"usage":{"prompt_tokens":12,"completion_tokens":0}}\n\n',
        'data: [DONE]\n\n',
      ];
      fetchMock.mockResolvedValueOnce(sseResponse(sseChunks));

      let caught: unknown;
      try {
        await api.sendPlaygroundChat({
          model: 'nvidia-nim/meta/llama-3.1-8b-instruct',
          messages: [{ role: 'user', content: 'Describe esta foto' }],
          stream: true,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(400);
      expect(apiErr.message).toContain('--enable-multimodal');
      expect(apiErr.data.code).toBe('modality_not_supported');
      expect(apiErr.data.type).toBe('invalid_request_error');
    });

    it('throws ApiError with modality_not_supported on HTTP 400 JSON error (flat and nested)', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: 'No endpoints found that support image input',
              message: 'No endpoints found that support image input',
              type: 'invalid_request_error',
              code: 'modality_not_supported',
            },
            400
          )
        )
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: {
                message: 'Model does not support image inputs.',
                type: 'invalid_request_error',
                code: 400,
                bifrost_code: 'modality_not_supported',
              },
            },
            400
          )
        );

      let caughtFlat: unknown;
      try {
        await api.sendPlaygroundChat({
          model: 'openrouter/deepseek/deepseek-chat:free',
          messages: [{ role: 'user', content: 'Mira esta imagen' }],
          stream: false,
        });
      } catch (err) {
        caughtFlat = err;
      }

      expect(caughtFlat).toBeInstanceOf(ApiError);
      expect((caughtFlat as ApiError).status).toBe(400);
      expect((caughtFlat as ApiError).data.code).toBe('modality_not_supported');

      let caughtNested: unknown;
      try {
        await api.sendPlaygroundChat({
          model: 'groq/llama-3.3-70b',
          messages: [{ role: 'user', content: 'Mira esta imagen' }],
          stream: false,
        });
      } catch (err) {
        caughtNested = err;
      }

      expect(caughtNested).toBeInstanceOf(ApiError);
      expect((caughtNested as ApiError).status).toBe(400);
      expect((caughtNested as ApiError).data.code).toBe('modality_not_supported');
      expect((caughtNested as ApiError).data.type).toBe('invalid_request_error');
    });

    it('extracts nested error.message on standard API 413 responses', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              message: 'Request payload too large.',
              type: 'invalid_request_error',
              code: 'payload_too_large',
            },
          },
          413
        )
      );

      await expect(
        api.appendPlaygroundMessage('chat-mm-1', {
          role: 'user',
          content: 'payload grande',
        })
      ).rejects.toMatchObject({
        name: 'ApiError',
        status: 413,
        message: 'Request payload too large.',
      });
    });
  });

  describe('Conditional Routing Flows API & virtual route models (Issue #129)', () => {
    const sampleRoutePayload = {
      id: 'route-uuid-1',
      slug: 'smart-vision',
      virtualModelId: 'route/smart-vision',
      name: 'Smart Vision Fallback',
      description: 'Falls back to vision model when modality is unsupported',
      enabled: true,
      entryNodeId: 'n1',
      maxHops: 4,
      createdAt: 1763500000,
      updatedAt: 1763500100,
      graph: {
        nodes: [
          { id: 'n1', modelFullId: 'groq/llama-3.3-70b', label: 'Fast Text', position: { x: 0, y: 0 } },
          { id: 'n2', modelFullId: 'openrouter/gemini-2.0-flash:free', label: 'Vision', position: { x: 240, y: 0 } },
        ],
        edges: [
          {
            id: 'e1',
            sourceNodeId: 'n1',
            targetNodeId: 'n2',
            condition: 'on_modality_unsupported',
            priority: 1,
          },
        ],
      },
    };

    it('lists, creates, updates, deletes, and simulates conditional routing flows', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ routes: [sampleRoutePayload] }))
        .mockResolvedValueOnce(jsonResponse({ route: sampleRoutePayload }, 201))
        .mockResolvedValueOnce(
          jsonResponse({
            route: {
              ...sampleRoutePayload,
              slug: 'smart-vision-v2',
              virtualModelId: 'route/smart-vision-v2',
              name: 'Smart Vision V2',
            },
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            routeId: 'route-uuid-1',
            slug: 'smart-vision-v2',
            virtualModelId: 'route/smart-vision-v2',
            outcome: 'resolved',
            resolvedNodeId: 'n2',
            resolvedModelFullId: 'openrouter/gemini-2.0-flash:free',
            hops: 2,
            maxHops: 4,
            steps: [
              {
                hop: 1,
                nodeId: 'n1',
                modelFullId: 'groq/llama-3.3-70b',
                result: 'modality_not_supported',
                matchedEdgeId: 'e1',
                matchedCondition: 'on_modality_unsupported',
                nextNodeId: 'n2',
              },
              {
                hop: 2,
                nodeId: 'n2',
                modelFullId: 'openrouter/gemini-2.0-flash:free',
                result: 'ok',
                matchedEdgeId: null,
                matchedCondition: null,
                nextNodeId: null,
              },
            ],
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({ ok: true, id: 'route-uuid-1', slug: 'smart-vision-v2' })
        );

      const listed = await api.listRoutes();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.virtualModelId).toBe('route/smart-vision');
      expect(listed[0]?.graph.edges[0]?.condition).toBe('on_modality_unsupported');

      const created = await api.createRoute({
        slug: 'smart-vision',
        name: 'Smart Vision Fallback',
        description: 'Falls back to vision model when modality is unsupported',
        entryNodeId: 'n1',
        maxHops: 4,
        graph: {
          nodes: [
            { id: 'n1', modelFullId: 'groq/llama-3.3-70b', label: 'Fast Text', position: { x: 0, y: 0 } },
            { id: 'n2', modelFullId: 'openrouter/gemini-2.0-flash:free', label: 'Vision', position: { x: 240, y: 0 } },
          ],
          edges: [
            {
              id: 'e1',
              sourceNodeId: 'n1',
              targetNodeId: 'n2',
              condition: 'on_modality_unsupported',
              priority: 1,
            },
          ],
        },
      });
      expect(created.id).toBe('route-uuid-1');
      expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/routes');
      expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');

      const updated = await api.updateRoute('route-uuid-1', {
        slug: 'smart-vision-v2',
        name: 'Smart Vision V2',
      });
      expect(updated.slug).toBe('smart-vision-v2');
      expect(updated.virtualModelId).toBe('route/smart-vision-v2');
      expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/routes/route-uuid-1');
      expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('PUT');

      const sim = await api.simulateRoute('route-uuid-1', {
        n1: 'modality_not_supported',
        n2: 'ok',
      });
      expect(sim.outcome).toBe('resolved');
      expect(sim.resolvedNodeId).toBe('n2');
      expect(sim.hops).toBe(2);
      expect(sim.steps).toHaveLength(2);
      expect(sim.steps[0]?.matchedCondition).toBe('on_modality_unsupported');
      expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/routes/route-uuid-1/simulate');

      const deleted = await api.deleteRoute('route-uuid-1');
      expect(deleted).toEqual({ ok: true, id: 'route-uuid-1', slug: 'smart-vision-v2' });
      expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('DELETE');
    });

    it('normalizes virtual route/<slug> entries in getModels and getModel', async () => {
      const virtualModelRaw = {
        fullId: 'route/smart-vision',
        providerId: 'route',
        providerName: 'Rutas',
        modelId: 'smart-vision',
        name: 'Smart Vision Fallback',
        modalities: { input: ['text', 'image'], output: ['text'] },
        capabilities: { tools: true, reasoning: false, structuredOutput: true },
        active: true,
        available: true,
        disabledByAdmin: false,
        isVirtualRoute: true,
        routeId: 'route-uuid-1',
        routeSlug: 'smart-vision',
        routeName: 'Smart Vision Fallback',
        routeNodeCount: 2,
        routeModels: ['groq/llama-3.3-70b', 'openrouter/gemini-2.0-flash:free'],
      };

      fetchMock
        .mockResolvedValueOnce(jsonResponse({ models: [virtualModelRaw] }))
        .mockResolvedValueOnce(jsonResponse({ model: virtualModelRaw }));

      const models = await api.getModels();
      expect(models).toHaveLength(1);
      expect(models[0]?.isVirtualRoute).toBe(true);
      expect(models[0]?.routeId).toBe('route-uuid-1');
      expect(models[0]?.routeSlug).toBe('smart-vision');
      expect(models[0]?.routeName).toBe('Smart Vision Fallback');
      expect(models[0]?.routeNodeCount).toBe(2);
      expect(models[0]?.routeModels).toEqual([
        'groq/llama-3.3-70b',
        'openrouter/gemini-2.0-flash:free',
      ]);
      expect(models[0]?.available).toBe(true);
      expect(models[0]?.modalities?.input).toEqual(['text', 'image']);

      const detail = await api.getModel('route/smart-vision');
      expect(detail.fullId).toBe('route/smart-vision');
      expect(detail.isVirtualRoute).toBe(true);
      expect(detail.routeNodeCount).toBe(2);
    });
  });

  describe('Exit Node auto-updater contracts & structured diagnostics (Issue #133)', () => {
    it('normalizes previousCommit and newCommit on api.updateNode responses', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            ok: true,
            upToDate: false,
            restarting: true,
            message: 'Node updated and restarting.',
            previousCommit: '1111111',
            newCommit: '2222222',
          })
        )
        .mockResolvedValueOnce(
          jsonResponse({
            ok: true,
            upToDate: true,
            restarting: false,
            message: 'Node is already on the latest version.',
            previous_commit: '2222222',
            new_commit: '2222222',
          })
        );

      const updated = await api.updateNode('node-eu-1');
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/nodes/node-eu-1/update');
      expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
      expect(updated).toEqual({
        ok: true,
        upToDate: false,
        restarting: true,
        message: 'Node updated and restarting.',
        previousCommit: '1111111',
        newCommit: '2222222',
      });

      const upToDate = await api.updateNode('node-eu-1');
      expect(upToDate).toEqual({
        ok: true,
        upToDate: true,
        restarting: false,
        message: 'Node is already on the latest version.',
        previousCommit: '2222222',
        newCommit: '2222222',
      });
    });

    it('preserves structured diagnostic metadata on ApiError for legacy_shallow_git_history', async () => {
      const recoveryCmd =
        "sudo -u bifrost-node bash -c 'cd /opt/bifrost-node && git fetch --depth 1 origin +refs/heads/main:refs/remotes/origin/main && git reset --hard FETCH_HEAD && npm --prefix nodes ci --include=dev --ignore-scripts && npm --prefix nodes run build' && sudo systemctl restart bifrost-node";

      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            error:
              'El nodo "eu-west-1" ejecuta una versión antigua del agente incompatible con clones superficiales (--depth 1) y requiere una única actualización manual en el servidor.',
            code: 'legacy_shallow_git_history',
            stage: 'git_pull',
            hint: 'Tras ejecutar este comando una sola vez en el servidor del nodo, todas las actualizaciones futuras volverán a funcionar con 1 clic desde el panel.',
            recoveryCommand: recoveryCmd,
            details: 'Command failed: git pull --ff-only fatal: refusing to merge unrelated histories',
          },
          502
        )
      );

      let caught: unknown;
      try {
        await api.updateNode('node-legacy-1');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(502);
      expect(apiErr.message).toContain('--depth 1');
      expect(apiErr.data.code).toBe('legacy_shallow_git_history');
      expect(apiErr.data.stage).toBe('git_pull');
      expect(apiErr.data.hint).toContain('1 clic');
      expect(apiErr.data.recoveryCommand).toBe(recoveryCmd);
      expect(apiErr.data.details).toContain('unrelated histories');
    });
  });
});
