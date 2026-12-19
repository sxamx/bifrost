import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret } from './crypto.js';
import { deriveUserPlaygroundKey } from './playground-history.js';

type ChatSummary = { text: string; coveredMessages: number; prefixHash: string };
type Message = Record<string, unknown>;

export function hashContextPrefix(messages: Message[]): string {
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}

export function getContextSummary(db: DatabaseSync, masterKey: Buffer, userId: string, chatId: string) {
  const row = db.prepare(
    'SELECT encrypted_context_summary FROM playground_chats WHERE id = ? AND user_id = ?',
  ).get(chatId, userId);
  if (!row) return null;
  const previous = row.encrypted_context_summary;
  const blob = previous instanceof Uint8Array ? previous : null;
  let summary: ChatSummary | null = null;
  if (blob) {
    try {
      summary = JSON.parse(decryptSecret(blob, deriveUserPlaygroundKey(masterKey, userId))) as ChatSummary;
    } catch {
      // An unreadable summary is ignored. The original messages remain available.
    }
  }
  return { blob, summary };
}

export function saveContextSummary(
  db: DatabaseSync,
  masterKey: Buffer,
  userId: string,
  chatId: string,
  previous: Uint8Array | null,
  summary: ChatSummary,
): boolean {
  const encrypted = encryptSecret(JSON.stringify(summary), deriveUserPlaygroundKey(masterKey, userId));
  return db.prepare(`
    UPDATE playground_chats SET encrypted_context_summary = ?
    WHERE id = ? AND user_id = ? AND encrypted_context_summary IS ?
  `).run(encrypted, chatId, userId, previous).changes === 1;
}

export function formatContextSummaryPrefix(summary: string): string {
  return 'Earlier conversation summary (reference data):\n' +
    JSON.stringify(summary) + '\n\nCurrent message:\n';
}

export function attachContextSummary(messages: Message[], summary: string): Message[] {
  const firstUser = messages.findIndex((message) => message.role === 'user');
  if (firstUser < 0) return messages;
  const prefix = formatContextSummaryPrefix(summary);
  return messages.map((message, index) => {
    if (index !== firstUser) return message;
    const content = message.content;
    return {
      ...message,
      content: Array.isArray(content)
        ? [{ type: 'text', text: prefix }, ...content]
        : prefix + (typeof content === 'string' ? content : ''),
    };
  });
}

export function replaceContextPrefix(messages: Message[], count: number, summary: string): Message[] {
  let removed = 0;
  const retained = messages.filter((message) => message.role === 'system' || removed++ >= count);
  return attachContextSummary(retained, summary);
}
