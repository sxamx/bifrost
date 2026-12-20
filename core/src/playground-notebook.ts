import type { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret } from './crypto.js';
import { deriveUserPlaygroundKey } from './playground-history.js';

export type NotebookMode = 'off' | 'on_demand' | 'always';
export type NotebookEntry = { key: string; value: string };
export type PlaygroundNotebook = {
  mode: NotebookMode;
  allowReadAll: boolean;
  contextTokens: number;
  entries: NotebookEntry[];
};

export class NotebookError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 413, message: string) {
    super(message);
  }
}

export const DEFAULT_NOTEBOOK_BYTES = 8192;
export const MAX_NOTEBOOK_CONTEXT_TOKENS = 2048;

function getByteLimit(): number {
  const configured = Number(process.env.BIFROST_PLAYGROUND_NOTEBOOK_BYTES);
  return Number.isSafeInteger(configured) && configured >= 1024 && configured <= 65_536
    ? configured : DEFAULT_NOTEBOOK_BYTES;
}

function invalid(message: string): never {
  throw new NotebookError(400, message);
}

export function notebookEntry(raw: unknown): NotebookEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('Invalid notebook entry.');
  const { key, value } = raw as Record<string, unknown>;
  if (typeof key !== 'string' || !key.trim() || key.trim().length > 80 ||
      /[\x00-\x1f\x7f]/u.test(key) || typeof value !== 'string' || !value.trim() ||
      Buffer.byteLength(value, 'utf8') > 2048) {
    invalid('Notebook entries require a key of up to 80 characters and a value of up to 2048 bytes.');
  }
  return { key: key.trim(), value };
}

function parseNotebook(raw: unknown): PlaygroundNotebook {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('Invalid notebook.');
  const { mode, allowReadAll, contextTokens, entries } = raw as Record<string, unknown>;
  if ((mode !== 'off' && mode !== 'on_demand' && mode !== 'always') ||
      typeof allowReadAll !== 'boolean' ||
      typeof contextTokens !== 'number' || !Number.isInteger(contextTokens) ||
      contextTokens < 64 || contextTokens > MAX_NOTEBOOK_CONTEXT_TOKENS ||
      !Array.isArray(entries) || entries.length > 128) {
    invalid('Invalid notebook mode, context budget or entries.');
  }
  const normalized = entries.map(notebookEntry);
  if (new Set(normalized.map((entry) => entry.key)).size !== normalized.length) {
    invalid('Notebook keys must be unique.');
  }
  return { mode, allowReadAll, contextTokens, entries: normalized };
}

export function loadNotebook(db: DatabaseSync, masterKey: Buffer, userId: string, chatId: string) {
  const row = db.prepare(
    'SELECT encrypted_notebook, notebook_revision FROM playground_chats WHERE id = ? AND user_id = ?',
  ).get(chatId, userId);
  if (!row) throw new NotebookError(404, 'Playground chat not found.');
  const notebook: PlaygroundNotebook = row.encrypted_notebook instanceof Uint8Array
    ? parseNotebook(JSON.parse(decryptSecret(row.encrypted_notebook, deriveUserPlaygroundKey(masterKey, userId))))
    : { mode: 'off', allowReadAll: false, contextTokens: 512, entries: [] };
  return { notebook, revision: Number(row.notebook_revision), maxBytes: getByteLimit() };
}

export function saveNotebook(
  db: DatabaseSync, masterKey: Buffer, userId: string, chatId: string, revision: number, raw: unknown,
) {
  const current = loadNotebook(db, masterKey, userId, chatId);
  const notebook = parseNotebook(raw);
  if (revision !== current.revision) throw new NotebookError(409, 'Notebook changed. Reload it before saving.');
  const serialized = JSON.stringify(notebook);
  if (Buffer.byteLength(serialized, 'utf8') > current.maxBytes) {
    throw new NotebookError(413, 'Notebook size limit exceeded.');
  }
  const encrypted = encryptSecret(serialized, deriveUserPlaygroundKey(masterKey, userId));
  const changed = db.prepare(`
    UPDATE playground_chats SET encrypted_notebook = ?, notebook_revision = notebook_revision + 1
    WHERE id = ? AND user_id = ? AND notebook_revision = ?
  `).run(encrypted, chatId, userId, revision);
  if (changed.changes !== 1) throw new NotebookError(409, 'Notebook changed. Reload it before saving.');
  return { notebook, revision: revision + 1, maxBytes: current.maxBytes };
}
