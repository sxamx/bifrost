import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import { readExternalCache, writeExternalCache, type FetchLike } from './catalog/cache.js';
import { redactSecretsInText } from './db.js';

const execFileAsync = promisify(execFile);

export const UPDATE_CHECK_CACHE_KEY = 'system_update_status';
export const UPDATE_CHECK_TTL_SEC = 900; // 15 minutes
export const UPDATE_CHECK_BUILDING_TTL_SEC = 60; // 1 minute while a Docker image is still building on GHCR
export const UPDATE_PHASE_STALE_TTL_MS = 180_000; // 180 seconds safety TTL against zombie phases
export const GITHUB_COMMITS_MAIN_URL = 'https://api.github.com/repos/sxamx/bifrost/commits/main';
export const GHCR_REGISTRY_ORIGIN = 'https://ghcr.io';
export const DEFAULT_GHCR_REPOSITORY = 'sxamx/bifrost';

const GHCR_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ');
const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const GHCR_REPO_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;

export type SystemUpdatePhase = 'idle' | 'pulling' | 'building' | 'restarting' | 'error';

export interface SystemUpdatePhaseState {
  phase: SystemUpdatePhase;
  message: string | null;
}

let currentUpdatePhase: SystemUpdatePhase = 'idle';
let currentUpdatePhaseMessage: string | null = null;
let updatePhaseUpdatedAt = 0;
let updateInFlight = false;
let pendingBackgroundUpdate: Promise<void> | null = null;

function setUpdatePhase(
  phase: SystemUpdatePhase,
  message: string | null = null,
  nowMs: number = Date.now(),
): void {
  currentUpdatePhase = phase;
  currentUpdatePhaseMessage = message;
  updatePhaseUpdatedAt = phase === 'idle' ? 0 : nowMs;
}

export function getCurrentUpdatePhase(nowMs: number = Date.now()): SystemUpdatePhaseState {
  if (
    !updateInFlight &&
    (currentUpdatePhase === 'restarting' ||
      currentUpdatePhase === 'pulling' ||
      currentUpdatePhase === 'building') &&
    updatePhaseUpdatedAt > 0 &&
    nowMs - updatePhaseUpdatedAt > UPDATE_PHASE_STALE_TTL_MS
  ) {
    currentUpdatePhase = 'idle';
    currentUpdatePhaseMessage = null;
    updatePhaseUpdatedAt = 0;
  }
  return {
    phase: currentUpdatePhase,
    message: currentUpdatePhaseMessage,
  };
}

export async function waitForBackgroundUpdateForTests(): Promise<void> {
  if (pendingBackgroundUpdate) {
    await pendingBackgroundUpdate;
  }
}

export function resetUpdatePhaseForTests(): void {
  currentUpdatePhase = 'idle';
  currentUpdatePhaseMessage = null;
  updatePhaseUpdatedAt = 0;
  updateInFlight = false;
  pendingBackgroundUpdate = null;
}

export interface SystemUpdateStatus {
  currentVersion: string;
  currentCommit: string | null;
  latestCommit: string | null;
  latestCommitMessage: string | null;
  latestCommitUrl: string | null;
  latestPublishedAt: string | null;
  updateAvailable: boolean;
  canAutoUpdate: boolean;
  runtimeMode: 'docker' | 'native';
  checkedAt: number;
  updatePhase: SystemUpdatePhase;
  updatePhaseMessage: string | null;
  /** Docker mode only: true if a newer GHCR image is published, false if still building, null in native mode or inconclusive */
  dockerImageReady?: boolean | null;
  /** Docker mode only: true when a newer commit exists on main whose GHCR image tag is not published yet */
  dockerImageBuilding?: boolean;
  error?: string | null;
}

export interface CheckSystemUpdateOptions {
  db: DatabaseSync;
  fetchImpl?: FetchLike;
  forceRefresh?: boolean;
  nowMs?: number;
  /** Optional overrides primarily for testing */
  currentCommit?: string | null;
  currentVersion?: string;
  runtimeMode?: 'docker' | 'native';
  repoDir?: string;
  watchtowerUrl?: string;
  ghcrRepository?: string;
}

export interface GhcrImageAvailabilityResult {
  ready: boolean | null;
  building: boolean;
}

function normalizeGhcrRepository(raw?: string): string | null {
  const candidate = (raw ?? DEFAULT_GHCR_REPOSITORY).trim().toLowerCase();
  if (!candidate || candidate.includes('..') || !GHCR_REPO_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

type GhcrHeadResult =
  | { status: 'found'; digest: string | null }
  | { status: 'missing' }
  | { status: 'error' };

export async function checkGhcrImageAvailability(options: {
  fetchImpl: FetchLike;
  latestCommit: string;
  currentCommit: string | null;
  repository?: string;
}): Promise<GhcrImageAvailabilityResult> {
  const repo = normalizeGhcrRepository(options.repository);
  const latestSha = options.latestCommit.trim().toLowerCase();
  if (!repo || !FULL_SHA_RE.test(latestSha)) {
    return { ready: null, building: false };
  }

  const currentSha =
    options.currentCommit && FULL_SHA_RE.test(options.currentCommit.trim())
      ? options.currentCommit.trim().toLowerCase()
      : null;

  try {
    const tokenUrl = `${GHCR_REGISTRY_ORIGIN}/token?scope=${encodeURIComponent(`repository:${repo}:pull`)}`;
    const tokenRes = await options.fetchImpl(tokenUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Bifrost-Update-Checker',
      },
      signal: AbortSignal.timeout(5000),
    });

    if (!tokenRes.ok) {
      return { ready: null, building: false };
    }

    const tokenPayload = (await tokenRes.json()) as { token?: unknown };
    const token =
      typeof tokenPayload.token === 'string' ? tokenPayload.token.trim() : '';
    if (!token || /[\r\n]/.test(token)) {
      return { ready: null, building: false };
    }

    const headManifest = async (tag: string): Promise<GhcrHeadResult> => {
      try {
        const res = await options.fetchImpl(
          `${GHCR_REGISTRY_ORIGIN}/v2/${repo}/manifests/${encodeURIComponent(tag)}`,
          {
            method: 'HEAD',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: GHCR_MANIFEST_ACCEPT,
              'User-Agent': 'Bifrost-Update-Checker',
            },
            signal: AbortSignal.timeout(5000),
          },
        );
        if (res.status === 200) {
          const digest = res.headers.get('docker-content-digest')?.trim() || null;
          return { status: 'found', digest };
        }
        if (res.status === 404) {
          return { status: 'missing' };
        }
        return { status: 'error' };
      } catch {
        return { status: 'error' };
      }
    };

    const [latestCommitHead, latestTagHead, currentCommitHead] = await Promise.all([
      headManifest(latestSha),
      headManifest('latest'),
      currentSha ? headManifest(currentSha) : Promise.resolve<GhcrHeadResult | null>(null),
    ]);

    if (latestCommitHead.status === 'found') {
      // Guard against the brief moment where <sha> tag is pushed before :latest flips
      if (
        latestTagHead.status === 'found' &&
        currentCommitHead?.status === 'found' &&
        latestTagHead.digest &&
        currentCommitHead.digest &&
        latestCommitHead.digest &&
        latestTagHead.digest === currentCommitHead.digest &&
        latestCommitHead.digest !== latestTagHead.digest
      ) {
        return { ready: false, building: true };
      }
      return { ready: true, building: false };
    }

    if (latestCommitHead.status === 'missing') {
      // If an intermediate newer :latest image is already published and differs from currentCommit,
      // Watchtower can upgrade cleanly right now even while latestCommit is still building.
      if (
        latestTagHead.status === 'found' &&
        currentCommitHead?.status === 'found' &&
        latestTagHead.digest &&
        currentCommitHead.digest &&
        latestTagHead.digest !== currentCommitHead.digest
      ) {
        return { ready: true, building: true };
      }
      return { ready: false, building: true };
    }

    return { ready: null, building: false };
  } catch {
    return { ready: null, building: false };
  }
}

export function defaultRepoDir(): string {
  return path.resolve(import.meta.dirname, '../..');
}

export function hasGitRepo(repoDir: string = defaultRepoDir()): boolean {
  try {
    return fs.existsSync(path.join(repoDir, '.git'));
  } catch {
    return false;
  }
}

export function computeCanAutoUpdate(
  runtimeMode: 'docker' | 'native',
  repoDir: string = defaultRepoDir(),
  watchtowerUrl: string | undefined = process.env.BIFROST_WATCHTOWER_URL,
): boolean {
  if (runtimeMode === 'docker') {
    return Boolean(watchtowerUrl && watchtowerUrl.trim().length > 0);
  }
  return hasGitRepo(repoDir);
}

export function detectRuntimeMode(): 'docker' | 'native' {
  if (process.env.BIFROST_RUNTIME === 'docker') {
    return 'docker';
  }
  try {
    if (fs.existsSync('/.dockerenv')) {
      return 'docker';
    }
  } catch {
    // Ignore filesystem errors
  }
  return 'native';
}

export function detectCurrentVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dirname, '../package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback below
  }
  return '1.0.0';
}

export function detectCurrentCommit(): string | null {
  const envCommit = process.env.BIFROST_BUILD_COMMIT?.trim();
  if (envCommit && envCommit.toLowerCase() !== 'unknown') {
    return envCommit;
  }

  try {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    if (fs.existsSync(path.join(repoRoot, '.git'))) {
      const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (sha.length > 0) {
        return sha;
      }
    }
  } catch {
    // Git not available or not a git repository
  }

  return null;
}

export function isCommitUpToDate(currentCommit: string | null, latestCommit: string | null): boolean {
  if (!currentCommit || !latestCommit) {
    return true;
  }
  const current = currentCommit.trim().toLowerCase();
  const latest = latestCommit.trim().toLowerCase();
  if (!current || !latest) {
    return true;
  }
  return latest.startsWith(current) || current.startsWith(latest);
}

export async function checkSystemUpdate(
  options: CheckSystemUpdateOptions,
): Promise<SystemUpdateStatus> {
  const { db, forceRefresh = false } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  const runtimeMode = options.runtimeMode ?? detectRuntimeMode();
  const repoDir = options.repoDir ?? defaultRepoDir();
  const canAutoUpdate = computeCanAutoUpdate(runtimeMode, repoDir, options.watchtowerUrl);
  const currentVersion = options.currentVersion ?? detectCurrentVersion();
  const currentCommit =
    options.currentCommit !== undefined ? options.currentCommit : detectCurrentCommit();

  if (!forceRefresh) {
    try {
      const cached = readExternalCache<SystemUpdateStatus>(db, UPDATE_CHECK_CACHE_KEY);
      if (cached && cached.data) {
        const effectiveTtlSec =
          runtimeMode === 'docker' && cached.data.dockerImageBuilding
            ? UPDATE_CHECK_BUILDING_TTL_SEC
            : UPDATE_CHECK_TTL_SEC;
        const dockerCacheValid =
          runtimeMode !== 'docker' ||
          (cached.data.runtimeMode === 'docker' && cached.data.currentCommit === currentCommit);
        if (
          dockerCacheValid &&
          nowSec >= cached.fetchedAt &&
          nowSec - cached.fetchedAt < effectiveTtlSec
        ) {
          const livePhase = getCurrentUpdatePhase(nowMs);
          const commitBehind =
            currentCommit && cached.data.latestCommit
              ? !isCommitUpToDate(currentCommit, cached.data.latestCommit)
              : false;
          const dockerImageReady =
            runtimeMode === 'docker' && commitBehind
              ? (cached.data.dockerImageReady ?? null)
              : null;
          const dockerImageBuilding =
            runtimeMode === 'docker' && commitBehind
              ? Boolean(cached.data.dockerImageBuilding)
              : false;
          return {
            ...cached.data,
            currentVersion,
            currentCommit,
            runtimeMode,
            canAutoUpdate,
            updateAvailable: commitBehind && dockerImageReady !== false,
            dockerImageReady,
            dockerImageBuilding,
            updatePhase: livePhase.phase,
            updatePhaseMessage: livePhase.message,
          };
        }
      }
    } catch {
      // Ignore cache read/parse errors and fetch fresh
    }
  }

  try {
    const response = await fetchImpl(GITHUB_COMMITS_MAIN_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Bifrost-Update-Checker',
      },
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      const livePhase = getCurrentUpdatePhase(nowMs);
      return {
        currentVersion,
        currentCommit,
        latestCommit: null,
        latestCommitMessage: null,
        latestCommitUrl: null,
        latestPublishedAt: null,
        updateAvailable: false,
        canAutoUpdate,
        runtimeMode,
        checkedAt: nowMs,
        updatePhase: livePhase.phase,
        updatePhaseMessage: livePhase.message,
        dockerImageReady: null,
        dockerImageBuilding: false,
        error: `GitHub API returned HTTP ${response.status}`,
      };
    }

    const payload = (await response.json()) as {
      sha?: unknown;
      html_url?: unknown;
      commit?: {
        message?: unknown;
        committer?: { date?: unknown };
        author?: { date?: unknown };
      };
    };

    const latestCommit =
      typeof payload.sha === 'string' && payload.sha.trim().length > 0 ? payload.sha.trim() : null;
    const rawMsg =
      typeof payload.commit?.message === 'string' ? payload.commit.message.trim() : '';
    const latestCommitMessage = rawMsg.length > 0 ? rawMsg.split('\n')[0]!.trim() : null;
    const rawCommitUrl =
      typeof payload.html_url === 'string' && payload.html_url.trim().length > 0
        ? payload.html_url.trim()
        : null;
    let latestCommitUrl: string | null = null;
    if (rawCommitUrl) {
      try {
        const parsedCommitUrl = new URL(rawCommitUrl);
        if (parsedCommitUrl.protocol === 'https:') {
          latestCommitUrl = parsedCommitUrl.href;
        }
      } catch {
        latestCommitUrl = null;
      }
    }
    const rawDate = payload.commit?.committer?.date ?? payload.commit?.author?.date;
    const latestPublishedAt =
      typeof rawDate === 'string' && rawDate.trim().length > 0 ? rawDate.trim() : null;

    const commitBehind =
      currentCommit !== null && latestCommit !== null
        ? !isCommitUpToDate(currentCommit, latestCommit)
        : false;

    let dockerImageReady: boolean | null = null;
    let dockerImageBuilding = false;
    if (runtimeMode === 'docker' && commitBehind && latestCommit !== null) {
      const ghcr = await checkGhcrImageAvailability({
        fetchImpl,
        latestCommit,
        currentCommit,
        repository: options.ghcrRepository,
      });
      dockerImageReady = ghcr.ready;
      dockerImageBuilding = ghcr.building;
    }

    const updateAvailable = commitBehind && dockerImageReady !== false;

    const livePhase = getCurrentUpdatePhase(nowMs);
    const result: SystemUpdateStatus = {
      currentVersion,
      currentCommit,
      latestCommit,
      latestCommitMessage,
      latestCommitUrl,
      latestPublishedAt,
      updateAvailable,
      canAutoUpdate,
      runtimeMode,
      checkedAt: nowMs,
      updatePhase: livePhase.phase,
      updatePhaseMessage: livePhase.message,
      dockerImageReady,
      dockerImageBuilding,
      error: null,
    };

    try {
      writeExternalCache(db, UPDATE_CHECK_CACHE_KEY, result, null, nowSec);
    } catch {
      // Non-fatal if cache write fails
    }

    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const livePhase = getCurrentUpdatePhase(nowMs);
    return {
      currentVersion,
      currentCommit,
      latestCommit: null,
      latestCommitMessage: null,
      latestCommitUrl: null,
      latestPublishedAt: null,
      updateAvailable: false,
      canAutoUpdate,
      runtimeMode,
      checkedAt: nowMs,
      updatePhase: livePhase.phase,
      updatePhaseMessage: livePhase.message,
      dockerImageReady: null,
      dockerImageBuilding: false,
      error: message || 'Failed to check for updates',
    };
  }
}

export class SystemUpdateError extends Error {
  public readonly status: 409 | 500 | 502;

  constructor(message: string, status: 409 | 500 | 502) {
    super(message);
    this.name = 'SystemUpdateError';
    this.status = status;
  }
}

export interface TriggerSystemUpdateOptions {
  db?: DatabaseSync;
  fetchImpl?: FetchLike;
  runtimeMode?: 'docker' | 'native';
  watchtowerUrl?: string;
  watchtowerToken?: string;
  repoDir?: string;
  currentCommit?: string | null;
  ghcrRepository?: string;
  nowMs?: number;
  runCommand?: (cmd: string, args: string[], cwd: string) => void | Promise<void>;
  onRestart?: () => void;
}

export interface TriggerSystemUpdateResult {
  ok: true;
  upToDate?: boolean;
  mode: 'watchtower' | 'native';
  message: string;
  restarting: boolean;
}

async function defaultRunCommand(cmd: string, args: string[], cwd: string): Promise<void> {
  await execFileAsync(cmd, args, { cwd, timeout: 120_000 });
}

export async function triggerSystemUpdate(
  options: TriggerSystemUpdateOptions = {},
): Promise<TriggerSystemUpdateResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const runtimeMode = options.runtimeMode ?? detectRuntimeMode();
  const watchtowerUrl = (options.watchtowerUrl ?? process.env.BIFROST_WATCHTOWER_URL ?? '').trim();
  const watchtowerToken = (
    options.watchtowerToken ??
    process.env.BIFROST_WATCHTOWER_TOKEN ??
    ''
  ).trim();
  const repoDir = options.repoDir ?? defaultRepoDir();

  const mode: 'watchtower' | 'native' | null =
    watchtowerUrl.length > 0
      ? 'watchtower'
      : runtimeMode === 'docker'
        ? null
        : hasGitRepo(repoDir)
          ? 'native'
          : null;

  if (!mode) {
    if (runtimeMode === 'docker') {
      throw new SystemUpdateError(
        'Watchtower is not configured. Set BIFROST_WATCHTOWER_URL (and BIFROST_WATCHTOWER_TOKEN) or enable the auto-update profile in docker-compose.yml.',
        409,
      );
    }
    throw new SystemUpdateError(
      'Auto-update is unavailable: not a git repository and Watchtower is not configured.',
      409,
    );
  }

  if (updateInFlight) {
    throw new SystemUpdateError('A system update is already in progress.', 409);
  }
  updateInFlight = true;

  if (options.db) {
    let status: SystemUpdateStatus;
    try {
      status = await checkSystemUpdate({
        db: options.db,
        fetchImpl,
        forceRefresh: true,
        runtimeMode,
        repoDir,
        watchtowerUrl,
        currentCommit: options.currentCommit,
        ghcrRepository: options.ghcrRepository,
        nowMs: options.nowMs,
      });
    } catch (err) {
      updateInFlight = false;
      throw err;
    }
    if (mode === 'watchtower' && status.dockerImageBuilding && !status.updateAvailable) {
      updateInFlight = false;
      const shortSha = status.latestCommit ? status.latestCommit.slice(0, 7) : 'latest';
      throw new SystemUpdateError(
        `The Docker image for commit ${shortSha} is still building on GHCR. Try again in a couple of minutes.`,
        409,
      );
    }
    if (status.currentCommit && status.latestCommit && !status.updateAvailable) {
      updateInFlight = false;
      return {
        ok: true,
        upToDate: true,
        mode,
        message: 'Bifrost is already on the latest version.',
        restarting: false,
      };
    }
  }

  // Docker + Watchtower mode (or explicit BIFROST_WATCHTOWER_URL)
  if (mode === 'watchtower') {
    const endpoint = `${watchtowerUrl.replace(/\/+$/, '')}/v1/update`;
    const headers: Record<string, string> = {};
    if (watchtowerToken.length > 0) {
      headers.Authorization = `Bearer ${watchtowerToken}`;
    }

    setUpdatePhase('restarting', 'Watchtower update triggered. Container is restarting…');

    const task = (async () => {
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(90_000),
        });
        if (!response.ok) {
          const errMsg = `Watchtower returned HTTP ${response.status}`;
          setUpdatePhase('error', errMsg);
        } else {
          // If Watchtower recreated this container, the process would have been stopped/killed
          // (or the HTTP connection aborted). A clean 200 OK while still alive means no newer
          // image was pulled yet (e.g. Docker Publish on GHCR is still building).
          setUpdatePhase(
            'error',
            'Watchtower finished without restarting the container (the new Docker image may still be building on GHCR). Try again in a minute.',
          );
        }
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeoutError =
          name === 'TimeoutError' ||
          name === 'AbortError' ||
          /\b(?:timeout|timed out|aborted)\b/i.test(msg);
        const isConnectionResetInterrupt =
          !isTimeoutError &&
          /ECONNRESET|socket|closed|hang up|UND_ERR_SOCKET|EPIPE/i.test(msg);

        if (isTimeoutError) {
          setUpdatePhase(
            'error',
            'Watchtower update timed out without restarting the container. Check Watchtower logs or try again.',
          );
        } else if (!isConnectionResetInterrupt) {
          const safeMsg = redactSecretsInText(msg)
            .replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]');
          const errMsg = `Failed to reach Watchtower: ${safeMsg}`;
          setUpdatePhase('error', errMsg);
        }
      } finally {
        updateInFlight = false;
      }
    })();

    pendingBackgroundUpdate = task;
    void task.finally(() => {
      if (pendingBackgroundUpdate === task) {
        pendingBackgroundUpdate = null;
      }
    });

    return {
      ok: true,
      upToDate: false,
      mode: 'watchtower',
      message: 'Watchtower update triggered. Container is restarting with the latest image.',
      restarting: true,
    };
  }

  // Native mode: git pull --ff-only && npm run build + systemd restart (in background)
  const runCmd = options.runCommand ?? defaultRunCommand;
  setUpdatePhase('pulling', 'Pulling latest changes from GitHub…');

  const task = (async () => {
    try {
      await runCmd('git', ['pull', '--ff-only'], repoDir);
      setUpdatePhase('building', 'Building Core and Panel…');
      const lockTargets: Array<{ dir: string; prefix: string | null }> = [
        { dir: repoDir, prefix: null },
        { dir: path.join(repoDir, 'panel'), prefix: 'panel' },
        { dir: path.join(repoDir, 'core'), prefix: 'core' },
        { dir: path.join(repoDir, 'nodes'), prefix: 'nodes' },
      ];
      for (const target of lockTargets) {
        if (fs.existsSync(path.join(target.dir, 'package-lock.json'))) {
          await runCmd('npm', target.prefix ? ['--prefix', target.prefix, 'ci'] : ['ci'], repoDir);
        }
      }
      await runCmd('npm', ['run', 'build'], repoDir);
      setUpdatePhase('restarting', 'Updated repository and rebuilt Core. Restarting service…');

      if (options.onRestart) {
        options.onRestart();
      } else {
        const timer = setTimeout(() => {
          if (options.db) {
            try {
              options.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            } catch {
              // Ignore checkpoint errors during restart exit
            }
            try {
              options.db.close();
            } catch {
              // Ignore DB close errors during restart exit
            }
          }
          process.exit(0);
        }, 500);
        timer.unref();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMsg = `Native update failed: ${redactSecretsInText(msg)}`;
      setUpdatePhase('error', errMsg);
    } finally {
      updateInFlight = false;
    }
  })();

  pendingBackgroundUpdate = task;
  void task.finally(() => {
    if (pendingBackgroundUpdate === task) {
      pendingBackgroundUpdate = null;
    }
  });

  return {
    ok: true,
    upToDate: false,
    mode: 'native',
    message: 'Update started in background. Pulling latest changes and rebuilding Core…',
    restarting: true,
  };
}
