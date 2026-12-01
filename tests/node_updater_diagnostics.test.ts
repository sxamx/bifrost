import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';

import { createApp } from '../core/src/app.js';
import { openDatabase } from '../core/src/db.js';
import {
  NodeOperationError,
  classifyNodeUpdateError,
  triggerNodeUpdate,
} from '../core/src/nodes.js';
import { closeHttpServer } from './helpers/test-app.js';

const EXPECTED_LEGACY_RECOVERY_CMD =
  "sudo -u bifrost-node bash -c 'cd /opt/bifrost-node && git fetch --depth 1 origin +refs/heads/main:refs/remotes/origin/main && git reset --hard FETCH_HEAD && npm --prefix nodes ci --include=dev --ignore-scripts && npm --prefix nodes run build' && sudo systemctl restart bifrost-node";

const EXPECTED_DUBIOUS_RECOVERY_CMD =
  'sudo chown -R bifrost-node:bifrost-node /opt/bifrost-node && sudo systemctl restart bifrost-node';

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  return setCookieHeader.split(';')[0]!;
}

async function setupAdminAndNode(app: ReturnType<typeof createApp>, port: number, name = 'EU Exit Node') {
  const setupRes = await app.request('http://localhost/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'adminPassword123!' }),
  });
  assert.equal(setupRes.status, 201);
  const adminCookie = extractCookiePair(setupRes.headers.get('set-cookie'));

  const createNodeRes = await app.request('http://localhost/api/nodes', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mode: 'tailscale',
      endpoint: `127.0.0.1:${port}`,
    }),
  });
  assert.equal(createNodeRes.status, 201);
  const created = (await createNodeRes.json()) as {
    node: { id: string; name: string };
    rawToken: string;
  };
  return { adminCookie, nodeId: created.node.id, rawToken: created.rawToken };
}

describe('Issue #133: Exit Node Auto-Updater Diagnostics & Resilience', () => {
  it('classifies legacy and structured node update errors cleanly and redacts/bounds details', () => {
    const legacy = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteError: 'Command failed: git pull --ff-only\nfatal: refusing to merge unrelated histories',
    });
    assert.equal(legacy.code, 'legacy_shallow_git_history');
    assert.equal(legacy.httpStatus, 502);
    assert.equal(legacy.recoveryCommand, EXPECTED_LEGACY_RECOVERY_CMD);
    assert.match(legacy.message, /--depth 1/);
    assert.match(legacy.hint ?? '', /1 clic/i);

    const dubious = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteError: "fatal: detected dubious ownership in repository at '/opt/bifrost-node'",
    });
    assert.equal(dubious.code, 'git_dubious_ownership');
    assert.equal(dubious.httpStatus, 502);
    assert.equal(dubious.recoveryCommand, EXPECTED_DUBIOUS_RECOVERY_CMD);

    const eacces = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteError: "EACCES: permission denied, open '/opt/bifrost-node/nodes/dist/index.js'",
    });
    assert.equal(eacces.code, 'permission_denied');
    assert.equal(eacces.httpStatus, 502);
    assert.match(eacces.recoveryCommand ?? '', /chown -R bifrost-node:bifrost-node/);

    const noRepo = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 409,
      remoteError: 'Node repository (.git) not found for auto-update',
    });
    assert.equal(noRepo.code, 'repo_not_found');
    assert.equal(noRepo.httpStatus, 409);
    assert.match(noRepo.hint ?? '', /install-node\.sh/);

    const inProgress = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 409,
      remoteError: 'Node update is already in progress',
    });
    assert.equal(inProgress.code, 'update_in_progress');
    assert.equal(inProgress.httpStatus, 409);

    const unauth = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 401,
      remoteError: 'update_requires_active_token',
    });
    assert.equal(unauth.code, 'update_requires_active_token');
    assert.equal(unauth.httpStatus, 502);

    const timedOut = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      transportError: 'Node request timed out after 180000ms',
    });
    assert.equal(timedOut.code, 'timeout');
    assert.equal(timedOut.httpStatus, 502);
    assert.match(timedOut.hint ?? '', /Probar conexión/i);

    const tlsMismatch = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      transportError: 'Node TLS certificate SHA-256 fingerprint mismatch',
    });
    assert.equal(tlsMismatch.code, 'tls_fingerprint_mismatch');
    assert.equal(tlsMismatch.httpStatus, 502);

    const unreachable = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      transportError: 'connect ECONNREFUSED 100.64.0.10:9443',
    });
    assert.equal(unreachable.code, 'unreachable');
    assert.equal(unreachable.httpStatus, 502);

    const npmFail = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteCode: 'npm_install_failed',
      remoteStage: 'npm_ci',
      remoteError: `npm ERR! ECONNRESET with Bearer secret_token_1234567890 and sk-bf-supersecretkey123 ${'x'.repeat(500)}`,
      explicitSecrets: ['custom_raw_node_token_xyz'],
    });
    assert.equal(npmFail.code, 'npm_install_failed');
    assert.equal(npmFail.stage, 'npm_ci');
    assert.ok((npmFail.details ?? '').length <= 300);
    assert.ok(!(npmFail.details ?? '').includes('secret_token_1234567890'));
    assert.ok(!(npmFail.details ?? '').includes('sk-bf-supersecretkey123'));

    const buildFail = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteCode: 'build_failed',
      remoteStage: 'npm_build',
      remoteError: 'error TS2304: Cannot find name Foo',
    });
    assert.equal(buildFail.code, 'build_failed');
    assert.equal(buildFail.stage, 'npm_build');

    const gitFetchFail = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteCode: 'git_fetch_failed',
      remoteStage: 'git_fetch',
      remoteError: 'fatal: unable to access https://github.com/sxamx/bifrost.git/',
    });
    assert.equal(gitFetchFail.code, 'git_fetch_failed');
    assert.equal(gitFetchFail.stage, 'git_fetch');

    const gitResetFail = classifyNodeUpdateError({
      nodeName: 'vps-eu-1',
      httpStatus: 500,
      remoteCode: 'git_reset_failed',
      remoteStage: 'git_reset',
      remoteError: 'git reset failed: fatal: Could not reset index file',
    });
    assert.equal(gitResetFail.code, 'git_reset_failed');
    assert.equal(gitResetFail.stage, 'git_reset');
  });

  it('handles legacy shallow git error, structured errors, secret redaction, and success commits via POST /api/nodes/:id/update', async () => {
    const db = openDatabase(':memory:');
    const masterKey = randomBytes(32);

    type MockResponseSpec = {
      status: number;
      body: Record<string, unknown>;
    };
    let nextUpdateResponse: MockResponseSpec = {
      status: 200,
      body: { ok: true, upToDate: true, restarting: false, message: 'ok' },
    };
    let nextHealthResponse: MockResponseSpec = {
      status: 200,
      body: {
        ok: true,
        uptime_sec: 10,
        version: '0.1.0',
        commit: 'aaaa111',
        active_tunnels: 0,
        updatePhase: 'installing',
        updateMessage: 'Installing node agent dependencies...',
      },
    };

    const mockNodeServer = http.createServer((req, res) => {
      const spec = req.url === '/_bifrost/health' ? nextHealthResponse : nextUpdateResponse;
      const payload = JSON.stringify(spec.body);
      res.writeHead(spec.status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload).toString(),
      });
      res.end(payload);
    });

    await new Promise<void>((resolve) => mockNodeServer.listen(0, '127.0.0.1', resolve));
    const addr = mockNodeServer.address() as { port: number };

    try {
      const app = createApp({ db, masterKey });
      const { adminCookie, nodeId, rawToken } = await setupAdminAndNode(app, addr.port, 'Legacy VPS');

      // 1. Legacy node 500 with unrelated histories -> 502 legacy_shallow_git_history
      nextUpdateResponse = {
        status: 500,
        body: {
          ok: false,
          error: 'Node update failed: Command failed: git pull --ff-only fatal: refusing to merge unrelated histories',
        },
      };
      const legacyRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(legacyRes.status, 502);
      const legacyJson = (await legacyRes.json()) as {
        error: string;
        code: string;
        stage: string;
        hint: string;
        recoveryCommand: string;
        details: string;
      };
      assert.equal(legacyJson.code, 'legacy_shallow_git_history');
      assert.equal(legacyJson.stage, 'git_pull');
      assert.equal(legacyJson.recoveryCommand, EXPECTED_LEGACY_RECOVERY_CMD);
      assert.match(legacyJson.error, /--depth 1/);
      assert.match(legacyJson.hint, /1 clic/i);

      // Verify system_logs recorded code and stage
      const logRow = db
        .prepare(`SELECT message, meta_json FROM system_logs WHERE category = 'node' ORDER BY id DESC LIMIT 1`)
        .get() as { message: string; meta_json: string };
      const logMeta = JSON.parse(logRow.meta_json) as { code?: string; stage?: string };
      assert.equal(logMeta.code, 'legacy_shallow_git_history');
      assert.equal(logMeta.stage, 'git_pull');

      // 2. Dubious ownership -> 502 git_dubious_ownership
      nextUpdateResponse = {
        status: 500,
        body: {
          ok: false,
          code: 'git_dubious_ownership',
          stage: 'git_fetch',
          error: 'fatal: detected dubious ownership in repository at /opt/bifrost-node',
          details: 'fatal: detected dubious ownership in repository at /opt/bifrost-node',
        },
      };
      const dubiousRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(dubiousRes.status, 502);
      const dubiousJson = (await dubiousRes.json()) as { code: string; recoveryCommand: string };
      assert.equal(dubiousJson.code, 'git_dubious_ownership');
      assert.equal(dubiousJson.recoveryCommand, EXPECTED_DUBIOUS_RECOVERY_CMD);

      // 3. EACCES permission denied -> 502 permission_denied
      nextUpdateResponse = {
        status: 500,
        body: {
          ok: false,
          error: 'EACCES: permission denied, mkdir /opt/bifrost-node/nodes/dist',
        },
      };
      const permRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(permRes.status, 502);
      const permJson = (await permRes.json()) as { code: string; recoveryCommand: string };
      assert.equal(permJson.code, 'permission_denied');
      assert.match(permJson.recoveryCommand, /chown -R bifrost-node:bifrost-node/);

      // 4. Missing .git -> 409 repo_not_found
      nextUpdateResponse = {
        status: 409,
        body: {
          ok: false,
          code: 'repo_not_found',
          stage: 'preflight',
          error: 'Node repository (.git) not found for auto-update',
        },
      };
      const noRepoRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(noRepoRes.status, 409);
      const noRepoJson = (await noRepoRes.json()) as { code: string; hint: string };
      assert.equal(noRepoJson.code, 'repo_not_found');
      assert.match(noRepoJson.hint, /install-node\.sh/);

      // 5. Already in progress -> 409 update_in_progress
      nextUpdateResponse = {
        status: 409,
        body: {
          ok: false,
          code: 'update_in_progress',
          stage: 'npm_ci',
          error: 'Node update is already in progress',
        },
      };
      const busyRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(busyRes.status, 409);
      const busyJson = (await busyRes.json()) as { code: string };
      assert.equal(busyJson.code, 'update_in_progress');

      // 6. npm ci failure with embedded raw node token & Bearer secret -> redacted in details
      nextUpdateResponse = {
        status: 500,
        body: {
          ok: false,
          code: 'npm_install_failed',
          stage: 'npm_ci',
          error: 'npm ci failed',
          details: `npm ERR! auth failure token=${rawToken} Bearer secret_value_abcdef123456`,
        },
      };
      const npmRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(npmRes.status, 502);
      const npmJson = (await npmRes.json()) as { code: string; stage: string; details: string };
      assert.equal(npmJson.code, 'npm_install_failed');
      assert.equal(npmJson.stage, 'npm_ci');
      assert.ok(!npmJson.details.includes(rawToken), 'Raw node token must be redacted from details');
      assert.ok(!npmJson.details.includes('secret_value_abcdef123456'), 'Bearer token must be redacted');

      // 7. Success: upToDate = true with previousCommit === newCommit
      nextUpdateResponse = {
        status: 200,
        body: {
          ok: true,
          upToDate: true,
          restarting: false,
          previousCommit: 'aaaa111',
          newCommit: 'aaaa111',
          message: 'Node is already on the latest version.',
        },
      };
      const upToDateRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(upToDateRes.status, 200);
      const upToDateJson = (await upToDateRes.json()) as {
        ok: boolean;
        upToDate: boolean;
        restarting: boolean;
        previousCommit: string | null;
        newCommit: string | null;
      };
      assert.equal(upToDateJson.ok, true);
      assert.equal(upToDateJson.upToDate, true);
      assert.equal(upToDateJson.restarting, false);
      assert.equal(upToDateJson.previousCommit, 'aaaa111');
      assert.equal(upToDateJson.newCommit, 'aaaa111');

      // 8. Success: upToDate = false with previousCommit -> newCommit
      nextUpdateResponse = {
        status: 200,
        body: {
          ok: true,
          upToDate: false,
          restarting: true,
          previousCommit: 'aaaa111',
          newCommit: 'bbbb222',
          message: 'Node updated and restarting.',
        },
      };
      const updatedRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(updatedRes.status, 200);
      const updatedJson = (await updatedRes.json()) as {
        ok: boolean;
        upToDate: boolean;
        restarting: boolean;
        previousCommit: string | null;
        newCommit: string | null;
      };
      assert.equal(updatedJson.ok, true);
      assert.equal(updatedJson.upToDate, false);
      assert.equal(updatedJson.restarting, true);
      assert.equal(updatedJson.previousCommit, 'aaaa111');
      assert.equal(updatedJson.newCommit, 'bbbb222');

      // 9. POST /api/nodes/:id/test forwards optional updatePhase and updateMessage from /_bifrost/health
      const testRes = await app.request(`http://localhost/api/nodes/${nodeId}/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as {
        ok: boolean;
        status: string;
        updatePhase?: string;
        updateMessage?: string | null;
      };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.status, 'online');
      assert.equal(testJson.updatePhase, 'installing');
      assert.equal(testJson.updateMessage, 'Installing node agent dependencies...');
    } finally {
      await closeHttpServer(mockNodeServer);
      db.close();
    }
  });

  it('classifies slow/stalled node updates as timeout with actionable hint (direct + HTTP)', async () => {
    const db = openDatabase(':memory:');
    const masterKey = randomBytes(32);

    const stalledServer = http.createServer((_req, _res) => {
      // Intentionally never respond so client timeout triggers deterministically
    });

    await new Promise<void>((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
    const addr = stalledServer.address() as { port: number };

    try {
      const app = createApp({ db, masterKey, nodeUpdateTimeoutMs: 120 });
      const { adminCookie, nodeId } = await setupAdminAndNode(app, addr.port, 'Slow VPS');

      // Direct triggerNodeUpdate call with short timeoutMs
      await assert.rejects(
        () => triggerNodeUpdate(db, masterKey, nodeId, { timeoutMs: 120 }),
        (err: unknown) => {
          assert.ok(err instanceof NodeOperationError);
          assert.equal(err.status, 502);
          assert.equal(err.code, 'timeout');
          assert.match(err.hint ?? '', /Probar conexión/i);
          return true;
        },
      );

      // HTTP POST /api/nodes/:id/update returns 502 with code: 'timeout' and hint
      const httpRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(httpRes.status, 502);
      const body = (await httpRes.json()) as { error: string; code: string; hint: string };
      assert.equal(body.code, 'timeout');
      assert.match(body.error, /tiempo de espera/i);
      assert.match(body.hint, /Probar conexión/i);
    } finally {
      await closeHttpServer(stalledServer);
      db.close();
    }
  });

  it('audit regressions: avoids false positives in classifyNodeUpdateError, isolates upstreamTls.timeoutMs, and redacts raw token in health updateMessage', async () => {
    // 1) HTTP 500 git_fetch_failed / npm_install_failed with certificate or Unauthorized stderr
    const gitCertErr = classifyNodeUpdateError({
      nodeName: 'vps-eu',
      httpStatus: 500,
      remoteCode: 'git_fetch_failed',
      remoteStage: 'git_fetch',
      remoteError: 'fatal: unable to access https://github.com/sxamx/bifrost.git/: SSL certificate problem',
    });
    assert.equal(gitCertErr.code, 'git_fetch_failed');

    const npmCertErr = classifyNodeUpdateError({
      nodeName: 'vps-eu',
      httpStatus: 500,
      remoteCode: 'npm_install_failed',
      remoteStage: 'npm_ci',
      remoteError: 'npm ERR! code CERT_HAS_EXPIRED',
    });
    assert.equal(npmCertErr.code, 'npm_install_failed');

    const npmUnauthErr = classifyNodeUpdateError({
      nodeName: 'vps-eu',
      httpStatus: 500,
      remoteCode: 'npm_install_failed',
      remoteStage: 'npm_ci',
      remoteError: 'npm ERR! 401 Unauthorized - GET https://registry.npmjs.org/',
    });
    assert.equal(npmUnauthErr.code, 'npm_install_failed');

    // Transport-level TLS mismatch still classifies as tls_fingerprint_mismatch
    const transportTlsErr = classifyNodeUpdateError({
      nodeName: 'vps-pub',
      transportError: 'TLS certificate SHA-256 fingerprint mismatch',
    });
    assert.equal(transportTlsErr.code, 'tls_fingerprint_mismatch');

    // 2) Legacy git pull --ff-only errors with dubious ownership / permission denied / not a git repo
    const legacyDubious = classifyNodeUpdateError({
      nodeName: 'opencode',
      httpStatus: 500,
      remoteError: 'Node update failed: Command failed: git pull --ff-only fatal: detected dubious ownership in repository',
    });
    assert.equal(legacyDubious.code, 'git_dubious_ownership');

    const legacyPerm = classifyNodeUpdateError({
      nodeName: 'opencode',
      httpStatus: 500,
      remoteError: 'Node update failed: Command failed: git pull --ff-only error: Permission denied',
    });
    assert.equal(legacyPerm.code, 'permission_denied');

    const legacyNoGit = classifyNodeUpdateError({
      nodeName: 'opencode',
      httpStatus: 500,
      remoteError: 'Node update failed: Command failed: git pull --ff-only fatal: not a git repository',
    });
    assert.equal(legacyNoGit.code, 'repo_not_found');

    // 3) upstreamTls.timeoutMs must NOT shrink POST /api/nodes/:id/update timeout,
    //    and raw node token in /_bifrost/health updateMessage is redacted on /api/nodes/:id/test
    const db = openDatabase(':memory:');
    const masterKey = randomBytes(32);
    let leakedTokenForHealth = '';

    const mockServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/_bifrost/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: '1.0.0',
            commit: 'abc1234',
            updatePhase: 'error',
            updateMessage: `Failed while using ${leakedTokenForHealth} in stderr`,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/_bifrost/update') {
        // Respond after 80ms (> upstreamTls.timeoutMs of 25ms) to prove node update ignores upstreamTls.timeoutMs
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              upToDate: true,
              restarting: false,
              previousCommit: 'abc1234',
              newCommit: 'abc1234',
              message: 'Node is already on the latest version.',
            }),
          );
        }, 80);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address() as { port: number };

    try {
      const app = createApp({
        db,
        masterKey,
        upstreamTls: { timeoutMs: 25 },
      });
      const { adminCookie, nodeId, rawToken } = await setupAdminAndNode(app, addr.port, 'Audit VPS');
      leakedTokenForHealth = rawToken;

      const updateRes = await app.request(`http://localhost/api/nodes/${nodeId}/update`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(updateRes.status, 200, 'Node update must not inherit short upstreamTls.timeoutMs');

      const testRes = await app.request(`http://localhost/api/nodes/${nodeId}/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as { updateMessage?: string | null };
      assert.ok(testJson.updateMessage);
      assert.ok(
        !testJson.updateMessage.includes(rawToken),
        'Raw node token must be redacted from health updateMessage',
      );
    } finally {
      await closeHttpServer(mockServer);
      db.close();
    }
  });
});
