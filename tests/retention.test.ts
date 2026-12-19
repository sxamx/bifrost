import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { it } from 'node:test';
import { createApp } from '../core/src/app.js';
import { openDatabase } from '../core/src/db.js';
import { runRetentionTick } from '../core/src/retention.js';
import { createOfflineFetch } from './helpers/test-app.js';

it('requires a recent retention preview and purges only the confirmed log category', async () => {
  const db = openDatabase(':memory:');
  const nowSec = 1_800_000_000;
  try {
    const app = createApp({
      db,
      masterKey: randomBytes(32),
      now: () => nowSec * 1000,
      fetchImpl: createOfflineFetch(),
    });
    const setup = await app.request('/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'retention-fixture-password' }),
    });
    assert.equal(setup.status, 201);
    const { user } = (await setup.json()) as { user: { id: string } };
    const cookie = setup.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
    const send = (method: 'POST' | 'PUT', body: unknown) => app.request('/api/system/retention', {
      method, headers, body: JSON.stringify(body),
    });
    const insert = db.prepare(
      "INSERT INTO system_logs (level, category, message, created_at) VALUES ('info', 'system', ?, ?)",
    );
    const cutoff = nowSec - 365 * 86_400;
    insert.run('old fixture', cutoff - 1);
    insert.run('boundary fixture', cutoff);
    const usage = db.prepare(`
      INSERT INTO usage_logs (user_id, provider_id, model_full_id, status, duration_ms, created_at)
      VALUES (?, 'fixture', 'fixture/model', 'ok', 1, ?)
    `);
    usage.run(user.id, cutoff - 1);
    usage.run(user.id, nowSec - 60);
    const count = () => Number(db.prepare(
      "SELECT COUNT(*) AS count FROM system_logs WHERE message LIKE '% fixture'",
    ).get()?.count);
    runRetentionTick(db, nowSec);
    assert.equal(count(), 2);
    const policy = { usageDays: null, systemDays: 365 };
    assert.equal((await send('PUT', policy)).status, 409);
    const response = await send('POST', policy);
    assert.equal(response.status, 200);
    const preview = (await response.json()) as {
      previewedAt: number; usageRows: number; systemRows: number;
    };
    assert.equal(preview.systemRows, 1);
    assert.equal(preview.usageRows, 0);
    assert.equal((await send('PUT', { ...policy, ...preview, systemRows: 2, confirm: true })).status, 409);
    assert.equal((await send('PUT', { ...preview, ...policy, confirm: true })).status, 200);
    runRetentionTick(db, nowSec);
    assert.equal(count(), 1);
    runRetentionTick(db, nowSec);
    assert.equal(count(), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_logs').get()?.count, 2);
  } finally {
    db.close();
  }
});
