import { estimateMessagesPromptTokens } from './router.js';

export type ContextRequest = {
  action: 'preview' | 'trim' | 'compact' | 'compact-only' | 'reuse';
  triggerPct: number;
  targetPct: number;
  omitTurns: number | null;
};

export function parseContextRequest(raw: unknown): ContextRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { action, triggerPct = 85, targetPct = 65, omitTurns = null } = raw as Record<string, unknown>;
  if ((action !== 'preview' && action !== 'trim' && action !== 'compact' && action !== 'compact-only' && action !== 'reuse') ||
      typeof triggerPct !== 'number' || !Number.isInteger(triggerPct) || triggerPct > 100 ||
      typeof targetPct !== 'number' || !Number.isInteger(targetPct) ||
      targetPct < 1 || targetPct >= triggerPct ||
      (omitTurns !== null && (typeof omitTurns !== 'number' ||
        !Number.isSafeInteger(omitTurns) || omitTurns < 1))) return null;
  return { action, triggerPct, targetPct, omitTurns };
}

export function planPlaygroundContext(
  messages: Array<Record<string, unknown>>,
  contextLength: number | null,
  maxOutputTokens: number | undefined,
  request: ContextRequest,
  extraPayload: Record<string, unknown> = {},
) {
  const reserve = maxOutputTokens ??
    (contextLength === null ? null : Math.max(1, Math.min(4096, Math.floor(contextLength / 4))));
  const inputBudget = contextLength === null || reserve === null
    ? null : Math.max(0, contextLength - reserve);
  const turns: Array<Array<Record<string, unknown>>> = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const current = turns.at(-1);
    if (message.role === 'user' || !current) turns.push([message]);
    else current.push(message);
  }

  const measured = messages.map((message) => ({
    role: message.role,
    tokens: estimateMessagesPromptTokens([message]),
  }));
  const draftIndex = messages.findLastIndex((message) => message.role === 'user');
  const breakdown = { systemTokens: 0, userTokens: 0, assistantTokens: 0, draftTokens: 0, otherTokens: 0 };
  for (const [index, item] of measured.entries()) {
    if (item.role === 'system') breakdown.systemTokens += item.tokens;
    else if (index === draftIndex) breakdown.draftTokens += item.tokens;
    else if (item.role === 'user') breakdown.userTokens += item.tokens;
    else if (item.role === 'assistant') breakdown.assistantTokens += item.tokens;
    else breakdown.otherTokens += item.tokens;
  }
  const hasMedia = messages.some((message) => Array.isArray(message.content) &&
    message.content.some((part) => part && typeof part === 'object' && 'type' in part && part.type !== 'text'));
  const extraTokens = Object.keys(extraPayload).length === 0
    ? 0 : Math.ceil(JSON.stringify(extraPayload).length / 4);
  const estimatedTokens = measured.reduce((sum, item) => sum + item.tokens, extraTokens);
  const tokenPct = (count: number) => inputBudget !== null && inputBudget > 0
    ? (count / inputBudget) * 100 : null;
  const threshold = inputBudget === null ? null : Math.floor(inputBudget * request.triggerPct / 100);
  const target = inputBudget === null ? null : Math.floor(inputBudget * request.targetPct / 100);
  let remainingTokens = estimatedTokens;
  let omittedTurns = 0;
  let omittedMessages = 0;
  const overThreshold = threshold !== null && estimatedTokens > threshold;
  if (overThreshold || request.omitTurns !== null) {
    for (const turn of turns.slice(0, -1)) {
      if (request.omitTurns !== null ? omittedTurns >= request.omitTurns :
          target === null || remainingTokens <= target) break;
      omittedTurns++;
      omittedMessages += turn.length;
      remainingTokens -= turn.reduce((sum, message) => sum + estimateMessagesPromptTokens([message]), 0);
    }
  }

  let remainingMessages = messages;
  if (omittedMessages > 0) {
    // System messages keep their original order even if a caller supplied one mid-conversation.
    let toOmit = omittedMessages;
    remainingMessages = messages.filter((message) => {
      if (message.role === 'system' || toOmit === 0) return true;
      toOmit--;
      return false;
    });
  }
  return {
    messages: remainingMessages,
    details: {
      contextLength, reservedOutputTokens: reserve, inputBudget, estimatedTokens, extraTokens,
      estimatedPct: tokenPct(estimatedTokens), remainingTokens, remainingPct: tokenPct(remainingTokens),
      omittedTurns, omittedMessages, breakdown, approximateMedia: hasMedia,
      fits: inputBudget === null ? null : remainingTokens <= inputBudget,
    },
  };
}
