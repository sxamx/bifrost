import { NOTEBOOK_READ_ALL_TOOL, type createNotebookTurn } from './playground-notebook-tools.js';
import { toSafeNonNegInt } from './router.js';

type Turn = ReturnType<typeof createNotebookTurn>;
type Message = Record<string, unknown>;
type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type StopCode =
  | 'tool_limit' | 'invalid_tool_call' | 'upstream_tool_rejected' | 'upstream_stream_error'
  | 'output_limit' | 'no_visible_text' | 'notebook_context_limit' | 'notebook_timeout'
  | 'upstream_rate_limited' | 'upstream_error' | 'notebook_permission_changed' | 'notebook_changed';
type Progress = { phase: 'retrying' | 'closing'; code: StopCode };

const MAX_FRAME_CHARS = 1_048_576;
const MAX_TURN_MS = 55_000;
const CLOSING_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_CHARS = 200_000;

class RoundError extends Error {
  constructor(readonly code: StopCode, readonly response?: Response) {
    super(code);
  }
}

function record(value: unknown): Message {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Message : {};
}

function fragment(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function upstreamCode(error: unknown, status?: number): StopCode {
  const code = record(error).code;
  if (code === 'upstream_tool_rejected' || code === 'notebook_permission_changed') return code;
  if (status === 429 || code === 'upstream_rate_limited') return 'upstream_rate_limited';
  return status ? 'upstream_error' : 'upstream_stream_error';
}

async function readRound(response: Response, onDelta: (text: string, reasoning: string) => void) {
  const headers = response.headers;
  let content = '';
  let reasoning = '';
  let finish = '';
  let usage: Message = {};
  const calls = new Map<number, ToolCall>();
  let ended = false;

  function readFrame(frame: Message, streamed: boolean) {
    if (frame.error) throw new RoundError(upstreamCode(frame.error));
    if (frame.usage) usage = record(frame.usage);
    const choice = Array.isArray(frame.choices) ? record(frame.choices[0]) : {};
    const delta = record(streamed ? choice.delta : choice.message);
    finish = fragment(choice.finish_reason) || finish;
    const text = fragment(delta.content).slice(0, Math.max(0, MAX_OUTPUT_CHARS - content.length));
    const thought = (fragment(delta.reasoning_content) || fragment(delta.reasoning))
      .slice(0, Math.max(0, MAX_OUTPUT_CHARS - reasoning.length));
    content += text;
    reasoning += thought;
    if (text || thought) onDelta(text, thought);
    if (!Array.isArray(delta.tool_calls)) return;

    for (const [position, raw] of delta.tool_calls.entries()) {
      const part = record(raw);
      const index = part.index ?? position;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 128 ||
          (part.type != null && part.type !== 'function')) {
        throw new RoundError('invalid_tool_call');
      }
      const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      const details = record(part.function);
      call.id += fragment(part.id);
      call.function.name += fragment(details.name);
      call.function.arguments += fragment(details.arguments);
      if (call.id.length > 256 || call.function.name.length > 80 || call.function.arguments.length > 4096) {
        throw new RoundError('invalid_tool_call');
      }
      calls.set(index, call);
    }
  }

  if (headers.get('content-type')?.includes('text/event-stream') && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!ended) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/u);
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (frame.length > MAX_FRAME_CHARS) throw new RoundError('upstream_stream_error');
          const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart()).join('\n');
          if (data.trim() === '[DONE]') {
            ended = true;
            break;
          }
          if (data) readFrame(record(JSON.parse(data)), true);
        }
        if (buffer.length > MAX_FRAME_CHARS) throw new RoundError('upstream_stream_error');
      }
    } finally {
      try {
        // Drain a clean stream so the router completes telemetry before releasing the reader.
        if (ended) while (!(await reader.read()).done) { /* router EOF */ }
        else await reader.cancel().catch(() => {});
      } finally {
        reader.releaseLock();
      }
    }
    if (!ended) throw new RoundError('upstream_stream_error');
  } else {
    readFrame(record(await response.json()), false);
  }

  const ordered = [...calls].sort(([left], [right]) => left - right).map(([, call]) => call);
  return { content, reasoning, finish, calls: ordered, usage };
}

function validateCalls(calls: ToolCall[], tools: Turn['tools']) {
  const knownNames = new Set<string>(tools.map(({ function: fn }) => fn.name));
  // A provider may request this known tool even when the notebook did not advertise it.
  knownNames.add(NOTEBOOK_READ_ALL_TOOL);
  const ids = new Set<string>();
  for (const { id, function: fn } of calls) {
    if (!id.trim() || ids.has(id) || !knownNames.has(fn.name)) throw new RoundError('invalid_tool_call');
    try {
      const value: unknown = JSON.parse(fn.arguments);
      if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    } catch {
      throw new RoundError('invalid_tool_call');
    }
    ids.add(id);
  }
}

export async function runNotebookTurn(opts: {
  turn: Turn;
  payload: Message;
  dispatch: (payload: Message, signal: AbortSignal) => Promise<Response>;
  fitsContext: (messages: Message[], includeTools: boolean) => boolean;
  signal?: AbortSignal;
  onDelta?: (text: string, reasoning: string) => void;
  onActivity?: (activity: Turn['activity'][number]) => void;
  onProgress?: (progress: Progress) => void;
  onUpstreamReady?: (headers: Headers) => void;
}) {
  const { turn, payload } = opts;
  const baseMessages = payload.messages as Message[];
  const messages = [...baseMessages];
  const timeout = AbortSignal.timeout(MAX_TURN_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let retried = false;
  let reason: StopCode | null = null;
  let skippedCalls = 0;
  let content = '';
  let reasoning = '';
  let responseHeaders = new Headers();
  let opened = false;
  const usage = { prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 };

  function publish(text: string, thought: string) {
    content += text;
    reasoning += thought;
    opts.onDelta?.(text, thought);
  }

  async function request(roundMessages: Message[], tools: Turn['tools'] | undefined, requestSignal: AbortSignal,
    onDelta: (text: string, reasoning: string) => void, closing = false) {
    requestSignal.throwIfAborted();
    if (!turn.canContinue()) throw new RoundError('notebook_permission_changed');
    if (!opts.fitsContext(roundMessages, Boolean(tools))) throw new RoundError('notebook_context_limit');
    const roundPayload: Message = {
      ...payload,
      messages: roundMessages,
      ...(tools ? { tools, tool_choice: 'auto' } : {}),
    };
    if (closing) delete roundPayload.response_format;
    const response = await opts.dispatch(roundPayload, requestSignal);
    if (!response.ok) {
      const info = record(await response.clone().json().catch(() => null));
      throw new RoundError(upstreamCode(info.error, response.status), response);
    }
    if (!opened) opts.onUpstreamReady?.(response.headers);
    opened = true;
    if (!closing) responseHeaders = response.headers;
    const result = await readRound(response, onDelta);
    usage.prompt_tokens += toSafeNonNegInt(result.usage.prompt_tokens);
    usage.completion_tokens += toSafeNonNegInt(result.usage.completion_tokens);
    usage.reasoning_tokens += toSafeNonNegInt(record(result.usage.completion_tokens_details).reasoning_tokens ??
      result.usage.reasoning_tokens);
    usage.cached_tokens += toSafeNonNegInt(record(result.usage.prompt_tokens_details).cached_tokens ??
      result.usage.cached_tokens);
    return result;
  }

  let upstreamFailure: Response | undefined;
  while (!reason) {
    let visibleThisRound = false;
    const budget = turn.remainingCalls();
    const tools = budget && turn.tools.length ? turn.tools : undefined;
    const roundMessages = [
      { ...messages[0], content: turn.instructions + (tools ? '\nRemaining notebook calls in this turn: ' +
        budget + '. Keep each tool request within this budget and report any work left pending.' : '') },
      ...messages.slice(1),
    ];
    try {
      const result = await request(roundMessages, tools, signal, (text, thought) => {
        visibleThisRound ||= Boolean(text || thought);
        publish(text, thought);
      });
      if (result.finish === 'length') throw new RoundError('output_limit');
      if (!result.calls.length) {
        if (result.finish === 'tool_calls') throw new RoundError('invalid_tool_call');
        if (!result.content.trim()) throw new RoundError(budget ? 'no_visible_text' : 'tool_limit');
        break;
      }
      if (result.finish !== 'tool_calls' && result.finish !== 'stop') {
        throw new RoundError('invalid_tool_call');
      }
      validateCalls(result.calls, turn.tools);
      signal.throwIfAborted();
      if (!tools && budget) throw new RoundError('invalid_tool_call');
      if (result.calls.length > budget) {
        skippedCalls = result.calls.length;
        throw new RoundError('tool_limit');
      }
      messages.push({ role: 'assistant', content: result.content || null, tool_calls: result.calls });
      for (const [index, call] of result.calls.entries()) {
        const output = turn.execute(call.function.name, call.function.arguments);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: output,
        });
        opts.onActivity?.(turn.activity.at(-1)!);
        const code = record(JSON.parse(output)).code;
        if (code === 'notebook_permission_changed' || code === 'notebook_changed') {
          skippedCalls = result.calls.length - index - 1;
          throw new RoundError(code);
        }
      }
    } catch (error) {
      const failure = error instanceof RoundError ? error : null;
      const code = timeout.aborted ? 'notebook_timeout' : failure?.code ?? 'upstream_stream_error';
      if (code === 'upstream_tool_rejected' || code === 'invalid_tool_call') {
        if (!retried && !visibleThisRound && !signal.aborted && tools) {
          retried = true;
          opts.onProgress?.({ phase: 'retrying', code });
          continue;
        }
      }
      reason = code;
      upstreamFailure = failure?.response;
    }
  }

  if (reason && !opened && upstreamFailure) {
    return { response: upstreamFailure };
  }

  let report: { status: 'incomplete'; code: StopCode; confirmed: number; rejected: number; skippedCalls: number } |
    { status: 'complete' };
  if (reason) {
    const confirmed = turn.activity.filter(({ status }) => status === 'success').length;
    const rejected = turn.activity.length - confirmed;
    report = { status: 'incomplete', code: reason, confirmed, rejected, skippedCalls };
    const summary = 'Turno incompleto (' + reason + '). Operaciones del bloc confirmadas: ' +
      confirmed + '. Rechazadas: ' + rejected + '. Llamadas sin ejecutar: ' + skippedCalls + '.';
    if (!signal.aborted && reason !== 'upstream_rate_limited' && turn.activity.length &&
        ['upstream_tool_rejected', 'invalid_tool_call', 'no_visible_text', 'tool_limit', 'output_limit'].includes(reason)) {
      // Close with an ordinary request. Past tool payloads and private note data stay out of this request.
      const latestUser = baseMessages.findLast((message) => message.role === 'user');
      const closing: Message[] = [
        { role: 'system', content: 'Explain the incomplete result in the user’s language using only the verified report. Do not repeat operations or claim other results.' },
        { role: 'user', content: fragment(latestUser?.content).slice(0, 1200) + '\nVerified report: ' + summary },
      ];
      let started = false;
      opts.onProgress?.({ phase: 'closing', code: reason });
      const closingSignal = AbortSignal.any([signal, AbortSignal.timeout(CLOSING_TIMEOUT_MS)]);
      await request(closing, undefined, closingSignal, (text) => {
        if (!text || (!started && !text.trim())) return;
        publish((!started && content ? '\n\n' : '') + text, '');
        started = true;
      }, true).catch(() => {});
    }
    if (!content.trim()) publish('El turno quedó incompleto.', '');
  } else {
    report = { status: 'complete' };
  }

  return { content, reasoning, report, usage, headers: responseHeaders };
}
