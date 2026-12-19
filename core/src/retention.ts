import type { DatabaseSync } from 'node:sqlite';

const DAY_SECONDS = 86_400;
const RETENTION_DAYS = new Set([30, 90, 120, 365]);

export type RetentionPolicy = { usageDays: number | null; systemDays: number | null };

export function parseRetentionPolicy(body: unknown): RetentionPolicy | null {
  if (!body || typeof body !== 'object') return null;
  const { usageDays, systemDays } = body as Record<string, unknown>;
  if ((usageDays !== null && (typeof usageDays !== 'number' || !RETENTION_DAYS.has(usageDays))) ||
      (systemDays !== null && (typeof systemDays !== 'number' || !RETENTION_DAYS.has(systemDays)))) {
    return null;
  }
  return { usageDays, systemDays };
}

export function getRetentionPolicy(db: DatabaseSync): RetentionPolicy {
  const row = db.prepare('SELECT usage_days, system_days FROM retention_policy WHERE id = 1').get();
  return {
    usageDays: typeof row?.usage_days === 'number' ? row.usage_days : null,
    systemDays: typeof row?.system_days === 'number' ? row.system_days : null,
  };
}

export function setRetentionPolicy(db: DatabaseSync, policy: RetentionPolicy): void {
  db.prepare(`
    INSERT INTO retention_policy (id, usage_days, system_days) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET usage_days = excluded.usage_days, system_days = excluded.system_days
  `).run(policy.usageDays, policy.systemDays);
}

function getCutoff(days: number | null, nowSec: number): number | null {
  return days === null ? null : nowSec - days * DAY_SECONDS;
}

export function previewRetention(db: DatabaseSync, policy: RetentionPolicy, nowSec: number) {
  const usageBefore = getCutoff(policy.usageDays, nowSec);
  const systemBefore = getCutoff(policy.systemDays, nowSec);
  return {
    usageBefore,
    systemBefore,
    usageRows: usageBefore === null ? 0 : Number(db.prepare(
      'SELECT COUNT(*) AS count FROM usage_logs WHERE created_at < ?',
    ).get(usageBefore)?.count),
    systemRows: systemBefore === null ? 0 : Number(db.prepare(
      'SELECT COUNT(*) AS count FROM system_logs WHERE created_at < ?',
    ).get(systemBefore)?.count),
  };
}

export function runRetentionTick(db: DatabaseSync, nowSec: number): void {
  const policy = getRetentionPolicy(db);
  const usageBefore = getCutoff(policy.usageDays, nowSec);
  const systemBefore = getCutoff(policy.systemDays, nowSec);
  if (usageBefore !== null) {
    db.prepare(`
      DELETE FROM usage_logs WHERE id IN (
        SELECT id FROM usage_logs WHERE created_at < ? ORDER BY created_at, id LIMIT 5000
      )
    `).run(usageBefore);
  }
  if (systemBefore !== null) {
    db.prepare(`
      DELETE FROM system_logs WHERE id IN (
        SELECT id FROM system_logs WHERE created_at < ? ORDER BY created_at, id LIMIT 5000
      )
    `).run(systemBefore);
  }
}
