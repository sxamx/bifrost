import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { copyTextToClipboard } from '../clipboard';
import type {
  AuthUser,
  DashboardStats,
  FreeQuotaStatus,
  MetricsSummary,
  ProviderRateLimitWindow,
  ProviderSummary,
  QuotaConfidence,
  SystemUpdateStatus,
} from '../types';
import { InfoTip } from './InfoTip';
import { OnboardingCard } from './OnboardingCard';
import { safeExternalHref } from '../utils/safeExternalHref';

interface OverviewTabProps {
  user: AuthUser;
  stats: DashboardStats;
  providers: ProviderSummary[];
  providersLoaded: boolean;
  keysCount: number;
  onNavigateProviders: () => void;
  onNavigateCreateKey: () => void;
  onNavigateMetrics: () => void;
  onOpenMarketplaceInfo: () => void;
}

function parseResetTimestampMs(nextResetAt: string | number | null): number | null {
  if (nextResetAt === null || nextResetAt === undefined) {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
  }
  if (typeof nextResetAt === 'number' && Number.isFinite(nextResetAt)) {
    return nextResetAt < 1_000_000_000_000 ? nextResetAt * 1000 : nextResetAt;
  }
  if (typeof nextResetAt === 'string' && nextResetAt.length > 0) {
    const parsed = Date.parse(nextResetAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function formatCountdown(targetMs: number | null, nowMs: number): string {
  if (!targetMs) return '00:00 UTC';
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
}

function commitsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = (a ?? '').trim().toLowerCase();
  const cb = (b ?? '').trim().toLowerCase();
  if (!ca || !cb) return false;
  return ca.startsWith(cb) || cb.startsWith(ca);
}

function formatActiveWindowLabel(w?: ProviderRateLimitWindow | null): string {
  if (w === 'hour') return 'Ventana: hora';
  if (w === 'week') return 'Ventana: semana';
  return 'Ventana: día';
}

function formatConfidenceLabel(c?: QuotaConfidence | null): string {
  if (c === 'header_exact') return 'Exacto por cabecera';
  if (c === 'inferred') return 'Inferido por 429';
  return 'Configurado';
}

export const OverviewTab: React.FC<OverviewTabProps> = ({
  user,
  stats,
  providers,
  providersLoaded,
  keysCount,
  onNavigateProviders,
  onNavigateCreateKey,
  onNavigateMetrics,
  onOpenMarketplaceInfo,
}) => {
  const [summary, setSummary] = useState<MetricsSummary | null>(null);
  const [freeQuota, setFreeQuota] = useState<FreeQuotaStatus | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);

  // HU-41 System Update State (admin only)
  const [healthInfo, setHealthInfo] = useState<{
    version?: string;
    buildCommit?: string | null;
  } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<SystemUpdateStatus | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [triggeringUpdate, setTriggeringUpdate] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<{
    text: string;
    isError?: boolean;
    isWarn?: boolean;
  } | null>(null);
  const [updateProgress, setUpdateProgress] = useState<{
    active: boolean;
    pct: number;
    label: string;
    isError?: boolean;
  } | null>(null);
  const [copiedUpdateCmd, setCopiedUpdateCmd] = useState(false);
  const isMountedRef = useRef(true);
  const updatePollTimerRef = useRef<number | null>(null);
  const reloadTimerRef = useRef<number | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (updatePollTimerRef.current !== null) {
        window.clearInterval(updatePollTimerRef.current);
        updatePollTimerRef.current = null;
      }
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
    };
  }, []);

  const isAdmin = user.role === 'admin';
  const effectiveProvidersCount = providersLoaded
    ? providers.length
    : summary?.providersCount ?? stats.providersCount;
  const effectiveModelsCount = summary?.activeModelsCount ?? stats.modelsCount ?? 0;
  const showOnboarding = effectiveProvidersCount === 0;
  const baseUrl = `${window.location.origin}/v1`;

  useEffect(() => {
    let cancelled = false;
    setSummaryLoading(true);
    Promise.allSettled([api.getMetricsSummary(), api.getFreeQuota()])
      .then(([sumRes, fqRes]) => {
        if (cancelled) return;
        setSummary(sumRes.status === 'fulfilled' ? sumRes.value : null);
        setFreeQuota(fqRes.status === 'fulfilled' ? fqRes.value : null);
      })
      .finally(() => {
        if (!cancelled) setSummaryLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [providers.length, keysCount]);

  const startUpdatePolling = (previousCommit: string | null, expectedLatest: string | null) => {
    if (updatePollTimerRef.current !== null) {
      window.clearInterval(updatePollTimerRef.current);
      updatePollTimerRef.current = null;
    }
    const startedAt = Date.now();
    let sawDisconnect = false;
    let polling = false;

    const pollOnce = async () => {
      if (!isMountedRef.current || polling) return;
      polling = true;
      try {
        if (Date.now() - startedAt > 180_000) {
          if (updatePollTimerRef.current !== null) {
            window.clearInterval(updatePollTimerRef.current);
            updatePollTimerRef.current = null;
          }
          if (!isMountedRef.current) return;
          setTriggeringUpdate(false);
          setUpdateProgress({
            active: false,
            pct: 100,
            label:
              'Tiempo de espera agotado (3 min). Recarga manualmente o revisa los logs del servidor.',
            isError: true,
          });
          return;
        }

        const [hRes, stRes] = await Promise.allSettled([
          api.getHealth(),
          api.getUpdateStatus(false),
        ]);
        if (!isMountedRef.current) return;

        if (hRes.status === 'rejected') {
          sawDisconnect = true;
          setUpdateProgress({
            active: true,
            pct: 75,
            label: 'Reiniciando servidor…',
          });
          return;
        }

        const liveCommit = hRes.value.buildCommit ?? null;
        const liveStatus = stRes.status === 'fulfilled' ? stRes.value : null;
        if (liveStatus) setUpdateStatus(liveStatus);

        const phase = liveStatus?.updatePhase;
        const phaseMsg = liveStatus?.updatePhaseMessage;

        const commitChanged =
          (Boolean(liveCommit) &&
            Boolean(previousCommit) &&
            !commitsMatch(liveCommit, previousCommit)) ||
          (sawDisconnect &&
            Boolean(liveCommit) &&
            Boolean(expectedLatest) &&
            commitsMatch(liveCommit, expectedLatest)) ||
          (sawDisconnect &&
            (!liveCommit || (liveStatus && !liveStatus.updateAvailable)) &&
            (!phase || phase === 'idle'));

        if (commitChanged) {
          if (updatePollTimerRef.current !== null) {
            window.clearInterval(updatePollTimerRef.current);
            updatePollTimerRef.current = null;
          }
          setUpdateProgress({
            active: true,
            pct: 100,
            label: '¡Actualizado correctamente! Recargando…',
          });
          reloadTimerRef.current = window.setTimeout(() => {
            if (isMountedRef.current) window.location.reload();
          }, 1200);
          return;
        }

        if (phase === 'error') {
          if (updatePollTimerRef.current !== null) {
            window.clearInterval(updatePollTimerRef.current);
            updatePollTimerRef.current = null;
          }
          setTriggeringUpdate(false);
          setUpdateProgress({
            active: false,
            pct: 100,
            label: phaseMsg || 'Error durante la actualización.',
            isError: true,
          });
        } else if (phase === 'pulling') {
          setUpdateProgress({
            active: true,
            pct: 45,
            label: phaseMsg || 'Descargando nueva versión…',
          });
        } else if (phase === 'building') {
          setUpdateProgress({
            active: true,
            pct: 60,
            label: phaseMsg || 'Compilando nueva versión…',
          });
        } else if (phase === 'restarting' || sawDisconnect) {
          setUpdateProgress({
            active: true,
            pct: 75,
            label: phaseMsg || 'Reiniciando servidor…',
          });
        } else {
          setUpdateProgress((prev) => ({
            active: true,
            pct: Math.min(70, (prev?.pct ?? 25) + 4),
            label: phaseMsg || prev?.label || 'Actualización en curso…',
          }));
        }
      } catch {
        if (!isMountedRef.current) return;
        sawDisconnect = true;
        setUpdateProgress({
          active: true,
          pct: 75,
          label: 'Reiniciando servidor…',
        });
      } finally {
        polling = false;
      }
    };

    if (!isMountedRef.current) return;
    updatePollTimerRef.current = window.setInterval(() => {
      void pollOnce();
    }, 2000);
  };

  useEffect(() => {
    let cancelled = false;
    api
      .getHealth()
      .then((h) => {
        if (!cancelled) setHealthInfo({ version: h.version, buildCommit: h.buildCommit });
      })
      .catch(() => {
        // ignore
      });
    if (isAdmin) {
      api
        .getUpdateStatus(false)
        .then((st) => {
          if (cancelled) return;
          setUpdateStatus(st);
          if (
            st.updatePhase === 'pulling' ||
            st.updatePhase === 'building' ||
            st.updatePhase === 'restarting'
          ) {
            setTriggeringUpdate(true);
            setUpdateProgress({
              active: true,
              pct: st.updatePhase === 'pulling' ? 45 : st.updatePhase === 'building' ? 60 : 75,
              label: st.updatePhaseMessage || 'Actualización en curso…',
            });
            startUpdatePolling(st.currentCommit ?? null, st.latestCommit ?? null);
          }
        })
        .catch(() => {
          // Silent if backend does not expose or offline
        });
    }
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  async function handleCheckUpdateNow() {
    if (!isAdmin) return;
    setCheckingUpdate(true);
    setUpdateFeedback(null);
    try {
      const st = await api.getUpdateStatus(true);
      if (!isMountedRef.current) return;
      setUpdateStatus(st);
      if (st.error) {
        setUpdateFeedback({ text: st.error, isError: true });
      } else if (
        st.runtimeMode === 'docker' &&
        st.dockerImageBuilding === true &&
        !st.updateAvailable
      ) {
        setUpdateFeedback({
          text: 'La imagen Docker sigue compilándose en GHCR. Reintenta en unos minutos.',
          isWarn: true,
        });
      } else if (!st.updateAvailable) {
        setUpdateFeedback({ text: 'Bifrost ya está en la última versión disponible.' });
      }
    } catch {
      if (!isMountedRef.current) return;
      setUpdateFeedback({
        text: 'No se pudo comprobar actualizaciones en este momento.',
        isError: true,
      });
    } finally {
      if (isMountedRef.current) setCheckingUpdate(false);
    }
  }

  async function handleTriggerUpdateNow() {
    if (!isAdmin) return;
    if (updatePollTimerRef.current !== null) {
      window.clearInterval(updatePollTimerRef.current);
      updatePollTimerRef.current = null;
    }
    if (reloadTimerRef.current !== null) {
      window.clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = null;
    }

    const previousCommit = updateStatus?.currentCommit ?? healthInfo?.buildCommit ?? null;
    const expectedLatest = updateStatus?.latestCommit ?? null;

    setTriggeringUpdate(true);
    setUpdateFeedback(null);
    setUpdateProgress({
      active: true,
      pct: 15,
      label: 'Enviando orden de actualización…',
    });

    // Start polling immediately so live phases (pulling -> building -> restarting)
    // and container restarts are tracked even if POST /api/system/update blocks or resets.
    startUpdatePolling(previousCommit, expectedLatest);

    try {
      const res = await api.triggerSystemUpdate();
      if (!isMountedRef.current) return;
      if (res.upToDate) {
        if (updatePollTimerRef.current !== null) {
          window.clearInterval(updatePollTimerRef.current);
          updatePollTimerRef.current = null;
        }
        setUpdateProgress(null);
        setTriggeringUpdate(false);
        setUpdateFeedback({ text: res.message || 'Bifrost ya está al día.' });
        return;
      }

      setUpdateProgress((prev) => ({
        active: true,
        pct: Math.max(prev?.pct ?? 35, 35),
        label: res.message || prev?.label || 'Descargando nueva versión…',
      }));
    } catch (err) {
      if (!isMountedRef.current) return;
      const status =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : 0;
      const isExpectedRestartNetworkError =
        !status || status === 502 || status === 503 || status === 504;

      if (isExpectedRestartNetworkError) {
        setUpdateProgress((prev) => ({
          active: true,
          pct: Math.max(prev?.pct ?? 75, 75),
          label: 'Reiniciando servidor…',
        }));
        return;
      }

      if (updatePollTimerRef.current !== null) {
        window.clearInterval(updatePollTimerRef.current);
        updatePollTimerRef.current = null;
      }
      setTriggeringUpdate(false);
      setUpdateProgress({
        active: false,
        pct: 100,
        label:
          err instanceof Error ? err.message : 'No se pudo iniciar la actualización automática.',
        isError: true,
      });
    }
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  async function handleCopyEndpoint() {
    const ok = await copyTextToClipboard(baseUrl);
    if (ok) {
      setCopiedEndpoint(true);
      window.setTimeout(() => setCopiedEndpoint(false), 2200);
    } else {
      setCopiedEndpoint(false);
    }
  }

  function handleAddProviderAction() {
    if (isAdmin) {
      onNavigateProviders();
    } else {
      onOpenMarketplaceInfo();
    }
  }

  const effectiveActiveWindow = freeQuota?.activeWindow ?? summary?.activeWindow ?? 'day';
  const effectiveConfidence = freeQuota?.confidence ?? summary?.quotaConfidence ?? 'configured';
  const effectiveAdaptiveAdjusted = Boolean(
    freeQuota?.adaptiveAdjusted ?? summary?.adaptiveAdjusted
  );
  const providerQuotasList = freeQuota?.providers ?? summary?.providerQuotas ?? [];

  type GlobalQuotaUnit = 'tokens' | 'requests' | 'mixed' | 'none';
  const countableProviders = providerQuotasList.filter((pq) => pq.unit !== 'none');
  const hasTokenProviders = countableProviders.some((pq) => pq.unit === 'tokens');
  const hasRequestProviders = countableProviders.some((pq) => pq.unit === 'requests');
  const rawExplicitUnit =
    (freeQuota as { unit?: string } | null)?.unit ??
    (summary as { unit?: string } | null)?.unit ??
    null;

  const globalQuotaUnit: GlobalQuotaUnit =
    rawExplicitUnit === 'requests' ||
    rawExplicitUnit === 'tokens' ||
    rawExplicitUnit === 'mixed' ||
    rawExplicitUnit === 'none'
      ? rawExplicitUnit
      : countableProviders.length === 0
        ? providerQuotasList.length > 0
          ? 'none'
          : summary?.totalDailyLimit !== null && summary?.totalDailyLimit !== undefined
            ? 'tokens'
            : 'none'
        : hasTokenProviders && hasRequestProviders
          ? 'mixed'
          : hasRequestProviders
            ? 'requests'
            : 'tokens';

  // LOG-01: Never mix tokens and requests or fall back to token limits when unit is requests/mixed/none
  const totalLimit: number | null =
    globalQuotaUnit === 'mixed' || globalQuotaUnit === 'none'
      ? null
      : globalQuotaUnit === 'requests'
        ? freeQuota?.effectiveLimit ?? null
        : freeQuota?.effectiveLimit ??
          summary?.effectiveLimit ??
          summary?.totalDailyLimit ??
          (typeof user.dailyTokenLimit === 'number' && user.dailyTokenLimit > 0
            ? user.dailyTokenLimit
            : null);

  const usedToday: number | null =
    globalQuotaUnit === 'mixed' || globalQuotaUnit === 'none'
      ? null
      : globalQuotaUnit === 'requests'
        ? freeQuota?.usedInWindow ?? null
        : freeQuota?.usedInWindow ?? (summary ? summary.usedTokensToday : null);

  const hasConfiguredLimit = totalLimit !== null && totalLimit > 0;

  const rawPctRemaining =
    globalQuotaUnit === 'mixed' || globalQuotaUnit === 'none'
      ? null
      : globalQuotaUnit === 'requests'
        ? hasConfiguredLimit &&
          freeQuota?.quotaPercentageRemaining !== null &&
          freeQuota?.quotaPercentageRemaining !== undefined &&
          Number.isFinite(freeQuota.quotaPercentageRemaining)
          ? Math.max(0, Math.min(100, Math.round(freeQuota.quotaPercentageRemaining)))
          : hasConfiguredLimit && totalLimit && usedToday !== null
            ? Math.max(0, Math.min(100, Math.round(((totalLimit - usedToday) / totalLimit) * 100)))
            : null
        : hasConfiguredLimit &&
            freeQuota?.quotaPercentageRemaining !== null &&
            freeQuota?.quotaPercentageRemaining !== undefined &&
            Number.isFinite(freeQuota.quotaPercentageRemaining)
          ? Math.max(0, Math.min(100, Math.round(freeQuota.quotaPercentageRemaining)))
          : hasConfiguredLimit &&
              summary?.quotaPercentageRemaining !== null &&
              summary?.quotaPercentageRemaining !== undefined &&
              Number.isFinite(summary.quotaPercentageRemaining)
            ? Math.max(0, Math.min(100, Math.round(summary.quotaPercentageRemaining)))
            : hasConfiguredLimit && totalLimit && usedToday !== null
              ? Math.max(0, Math.min(100, Math.round(((totalLimit - usedToday) / totalLimit) * 100)))
              : null;

  const pctRemaining = rawPctRemaining;

  const hasAny429 = providerQuotasList.some((pq) => pq.recent429Count7d > 0);
  const isLearningState =
    pctRemaining === null &&
    effectiveProvidersCount > 0 &&
    globalQuotaUnit !== 'none' &&
    globalQuotaUnit !== 'mixed' &&
    (effectiveConfidence === 'inferred' || hasAny429);

  const globalConfidenceBadge =
    totalLimit === null && !effectiveAdaptiveAdjusted
      ? hasAny429
        ? 'En aprendizaje (429)'
        : 'Sin límite fijo'
      : formatConfidenceLabel(effectiveConfidence);

  const resetMode = summary?.resetMode ?? user.quotaResetMode ?? 'utc_midnight';
  const resetTargetMs = parseResetTimestampMs(summary?.nextResetAt ?? null);
  const countdownText = formatCountdown(resetTargetMs, nowMs);

  const fillClass =
    pctRemaining === null
      ? 'healthy'
      : pctRemaining < 15
        ? 'critical'
        : pctRemaining < 35
          ? 'warn'
          : 'healthy';

  const unitLabel =
    globalQuotaUnit === 'requests'
      ? usedToday === 1
        ? 'petición'
        : 'peticiones'
      : globalQuotaUnit === 'tokens'
        ? 'tokens'
        : '';
  const unitPluralLabel =
    globalQuotaUnit === 'requests'
      ? 'peticiones'
      : globalQuotaUnit === 'tokens'
        ? 'tokens'
        : '';
  const unitShort =
    globalQuotaUnit === 'requests' ? 'pet.' : globalQuotaUnit === 'tokens' ? 'tok' : '';
  const windowPhrase =
    effectiveActiveWindow === 'hour'
      ? 'esta hora'
      : effectiveActiveWindow === 'week'
        ? 'esta semana'
        : 'hoy';

  const resetModeShort = resetMode === 'rolling_24h' ? 'móvil 24 h' : '00:00 UTC';

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Actividad y Resumen</h1>
          <p className="page-subtitle">
            Balance de cuota gratuita ({windowPhrase}), salud del enrutador y punto de enlace local
            compatible con OpenAI.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onNavigateMetrics}>
            Ver métricas detalladas →
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onNavigateCreateKey}>
            + Nueva clave sk-bf
          </button>
        </div>
      </header>

      {/* KPI Strip — Real Data Only (LOG-11 & LOG-12) */}
      <section className="kpi-grid-5" aria-label="Indicadores principales">
        <article
          className="kpi-card"
          style={{ cursor: 'pointer' }}
          onClick={onNavigateMetrics}
        >
          <div className="kpi-top-split">
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label-row">
                <span>Cuota gratuita ({windowPhrase})</span>
                <InfoTip text="Porcentaje disponible combinando topes configurados y cabeceras x-ratelimit-*." />
              </div>
              <div className="kpi-value">
                {pctRemaining !== null ? `${pctRemaining}%` : '—'}
              </div>
            </div>
          </div>
          <div className="kpi-footnote">
            <span className={`status-dot ${pctRemaining !== null ? 'ok' : 'partial'}`} />
            <span>
              {pctRemaining !== null
                ? `Reinicio ${resetModeShort} · ${countdownText}`
                : effectiveProvidersCount === 0
                  ? 'Sin proveedores aún'
                  : globalQuotaUnit === 'mixed'
                    ? 'Unidades mixtas · ver desglose'
                    : globalQuotaUnit === 'none'
                      ? 'Sin límite fijo'
                      : isLearningState
                        ? `En aprendizaje · ${resetModeShort}`
                        : `Sin límite fijo · ${resetModeShort}`}
            </span>
          </div>
        </article>

        <article
          className="kpi-card"
          style={{ cursor: 'pointer' }}
          onClick={onNavigateMetrics}
        >
          <div className="kpi-top-split">
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label-row">
                <span>
                  {globalQuotaUnit === 'requests'
                    ? `Peticiones consumidas (${windowPhrase})`
                    : globalQuotaUnit === 'tokens'
                      ? `Tokens consumidos (${windowPhrase})`
                      : `Consumo (${windowPhrase})`}
                </span>
                <InfoTip text="Volumen acumulado en la ventana activa UTC según la unidad reportada por tus proveedores." />
              </div>
              <div className="kpi-value">
                {globalQuotaUnit === 'mixed'
                  ? 'Mixto'
                  : globalQuotaUnit === 'none' || usedToday === null
                    ? '—'
                    : usedToday.toLocaleString('es-ES')}
              </div>
            </div>
          </div>
          <div className="kpi-footnote">
            <span>
              {globalQuotaUnit === 'mixed'
                ? 'Tokens y peticiones según proveedor'
                : globalQuotaUnit === 'none'
                  ? 'Sin límite fijo / concurrencia'
                  : totalLimit
                    ? `Tope: ${totalLimit.toLocaleString('es-ES')} ${unitShort}`
                    : isLearningState
                      ? 'En aprendizaje por proveedor'
                      : 'Sin límite fijo'}
            </span>
          </div>
        </article>

        <article
          className="kpi-card"
          style={{ cursor: 'pointer' }}
          onClick={handleAddProviderAction}
        >
          <div className="kpi-top-split">
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label-row">
                <span>Proveedores conectados</span>
                <InfoTip text="Adaptadores activos instalados en core/ listos para enrutar peticiones." />
              </div>
              <div className="kpi-value">{effectiveProvidersCount}</div>
            </div>
          </div>
          <div className="kpi-footnote">
            <span className={`status-dot ${effectiveProvidersCount > 0 ? 'ok' : 'partial'}`} />
            <span>
              {effectiveProvidersCount > 0
                ? 'Rotación BYOK activa'
                : 'Pendiente de primer proveedor'}
            </span>
          </div>
        </article>

        <article
          className="kpi-card"
          style={{ cursor: 'pointer' }}
          onClick={onNavigateMetrics}
        >
          <div className="kpi-top-split">
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label-row">
                <span>Modelos activos</span>
                <InfoTip text="Catálogo combinado de modelos gratuitos expuestos por tus proveedores configurados." />
              </div>
              <div className="kpi-value">{effectiveModelsCount}</div>
            </div>
          </div>
          <div className="kpi-footnote">
            <span className={`status-dot ${effectiveModelsCount > 0 ? 'ok' : 'partial'}`} />
            <span>Expuestos vía /v1/models</span>
          </div>
        </article>

        <article
          className="kpi-card"
          style={{ cursor: 'pointer' }}
          onClick={onNavigateCreateKey}
        >
          <div className="kpi-top-split">
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label-row">
                <span>API Keys internas</span>
                <InfoTip text="Llaves sk-bf-… asociadas a tu cuenta para autenticar editores y herramientas." />
              </div>
              <div className="kpi-value">{keysCount}</div>
            </div>
          </div>
          <div className="kpi-footnote">
            <span className={`status-dot ${keysCount > 0 ? 'ok' : 'partial'}`} />
            <span>{keysCount === 1 ? '1 llave sk-bf-… activa' : `${keysCount} llaves activas`}</span>
          </div>
        </article>
      </section>

      {/* HU-41 + UI-17 System Update Card (always accessible for admin) */}
      {isAdmin ? (() => {
        const isDockerImageBuilding =
          updateStatus?.runtimeMode === 'docker' &&
          updateStatus.dockerImageBuilding === true &&
          !updateStatus.updateAvailable;
        const isDockerImageNotReady =
          updateStatus?.runtimeMode === 'docker' &&
          (updateStatus.dockerImageBuilding === true || updateStatus.dockerImageReady === false);
        const safeCommitHref =
          updateStatus?.updateAvailable || isDockerImageBuilding
            ? safeExternalHref(updateStatus?.latestCommitUrl)
            : null;

        return (
          <section className="card" aria-label="Estado de versión y actualizaciones de Bifrost">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 14,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    {updateStatus?.error ? (
                      <span className="status-badge error">Error al comprobar</span>
                    ) : isDockerImageBuilding ? (
                      <span className="status-badge rate_limited">Compilando en GHCR</span>
                    ) : updateStatus?.updateAvailable ? (
                      <span className="status-badge active">Actualización disponible</span>
                    ) : (
                      <span className="meta-tag verified">Al día</span>
                    )}
                    <strong style={{ fontSize: '0.92rem' }}>
                      {updateStatus?.error
                        ? 'No se pudo verificar actualizaciones'
                        : isDockerImageBuilding
                          ? 'Compilando imagen Docker en GHCR…'
                          : updateStatus?.updateAvailable
                            ? updateStatus.latestCommitMessage ||
                              'Nueva versión de Bifrost disponible'
                            : 'Sistema Bifrost actualizado'}
                    </strong>
                    {updateStatus?.currentVersion || healthInfo?.version ? (
                      <span className="meta-tag mono">
                        v{updateStatus?.currentVersion || healthInfo?.version}
                        {updateStatus?.currentCommit || healthInfo?.buildCommit
                          ? ` · ${(updateStatus?.currentCommit || healthInfo?.buildCommit)?.slice(0, 7)}`
                          : ''}
                      </span>
                    ) : null}
                    {safeCommitHref ? (
                      <a
                        href={safeCommitHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="meta-tag accent mono"
                        style={{ textDecoration: 'none' }}
                      >
                        → {updateStatus?.latestCommit?.slice(0, 7) || 'commit'} ↗
                      </a>
                    ) : null}
                  </div>
                  {isDockerImageBuilding && !updateProgress ? (
                    <span className="field-hint">
                      {updateStatus.latestCommitMessage
                        ? `Último cambio: ${updateStatus.latestCommitMessage}. `
                        : ''}
                      El botón de actualización automática permanecerá deshabilitado hasta que la
                      imagen esté publicada en GHCR.
                    </span>
                  ) : null}
                  {updateFeedback && !updateProgress ? (
                    <span
                      className="field-hint"
                      style={{
                        color: updateFeedback.isError
                          ? 'var(--err)'
                          : updateFeedback.isWarn
                            ? 'var(--partial)'
                            : 'var(--ok)',
                      }}
                    >
                      {updateFeedback.text}
                    </span>
                  ) : null}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={checkingUpdate || triggeringUpdate}
                    onClick={() => void handleCheckUpdateNow()}
                  >
                    {checkingUpdate ? 'Comprobando…' : 'Comprobar ahora'}
                  </button>
                  {isDockerImageBuilding ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled
                      title="Esperando a que la imagen Docker termine de compilarse y publicarse en GHCR"
                    >
                      Esperando imagen GHCR…
                    </button>
                  ) : updateStatus?.updateAvailable ? (
                    updateStatus.canAutoUpdate ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={triggeringUpdate || isDockerImageNotReady}
                        title={
                          isDockerImageNotReady
                            ? 'Esperando a que la imagen Docker termine de publicarse en GHCR'
                            : undefined
                        }
                        onClick={() => void handleTriggerUpdateNow()}
                      >
                        {triggeringUpdate
                          ? 'Actualizando…'
                          : isDockerImageNotReady
                            ? 'Esperando imagen GHCR…'
                            : 'Actualizar ahora'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          const cmd =
                            updateStatus.runtimeMode === 'docker'
                              ? 'docker compose pull && docker compose up -d'
                              : 'git pull && npm run build && systemctl restart bifrost';
                          void copyTextToClipboard(cmd).then((ok) => {
                            if (!ok) return;
                            setCopiedUpdateCmd(true);
                            window.setTimeout(() => setCopiedUpdateCmd(false), 2200);
                          });
                        }}
                      >
                        {copiedUpdateCmd
                          ? '✓ Comando copiado'
                          : `Copiar comando (${updateStatus.runtimeMode})`}
                      </button>
                    )
                  ) : null}
                </div>
              </div>

              {updateProgress ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: '0.82rem',
                    }}
                  >
                    <span
                      style={{ color: updateProgress.isError ? 'var(--err)' : 'var(--fg-2)' }}
                    >
                      {updateProgress.label}
                    </span>
                    {!updateProgress.isError ? (
                      <strong className="mono" style={{ color: 'var(--accent)' }}>
                        {updateProgress.pct}%
                      </strong>
                    ) : null}
                  </div>
                  <div className="quota-track" style={{ height: 6 }}>
                    <div
                      className={`quota-fill ${updateProgress.isError ? 'critical' : 'healthy'}`}
                      style={{
                        width: `${updateProgress.pct}%`,
                        transition: 'width 0.35s ease',
                      }}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          </section>
        );
      })() : null}

      {/* HU-17 Primary Hero Block: "Cuota gratuita de hoy" */}
      <section className="quota-hero-card" aria-labelledby="daily-quota-hero-title">
        <div className="quota-hero-top">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="meta-tag accent">{formatActiveWindowLabel(effectiveActiveWindow)}</span>
              <span className="meta-tag">{globalConfidenceBadge}</span>
              {effectiveAdaptiveAdjusted ? (
                <span className="status-badge rate_limited">Ajuste adaptativo 429</span>
              ) : null}
              <h2 id="daily-quota-hero-title" className="card-title">
                Cuota gratuita ({windowPhrase})
              </h2>
              <InfoTip text="Calculada en el reloj UTC del servidor combinando los topes configurados en tus claves, cabeceras x-ratelimit-* y ajuste adaptativo ante respuestas 429." />
            </div>

            {summaryLoading && !summary ? (
              <p className="field-hint">Consultando consumo en core/…</p>
            ) : globalQuotaUnit === 'mixed' ? (
              <p style={{ color: 'var(--sub)', fontSize: '0.88rem' }}>
                Unidades mixtas (tokens y peticiones según proveedor) · revisa el desglose inferior
                para ver el detalle de cada proveedor.
              </p>
            ) : globalQuotaUnit === 'none' ? (
              <p style={{ color: 'var(--sub)', fontSize: '0.88rem' }}>
                Tus proveedores activos operan por concurrencia o sin límite numérico fijo de cuota.
              </p>
            ) : totalLimit !== null && totalLimit > 0 && usedToday !== null ? (
              <p style={{ color: 'var(--sub)', fontSize: '0.88rem' }}>
                Consumidos ({windowPhrase}):{' '}
                <strong className="mono" style={{ color: 'var(--fg)' }}>
                  {usedToday.toLocaleString('es-ES')} {unitLabel}
                </strong>
                {usedToday > totalLimit ? (
                  <>
                    {' '}
                    · Tope estimado:{' '}
                    <strong className="mono" style={{ color: 'var(--fg)' }}>
                      {totalLimit.toLocaleString('es-ES')} {unitPluralLabel}
                    </strong>
                  </>
                ) : (
                  <>
                    {' '}
                    de{' '}
                    <strong className="mono" style={{ color: 'var(--fg)' }}>
                      {totalLimit.toLocaleString('es-ES')} {unitPluralLabel}
                    </strong>{' '}
                    disponibles
                  </>
                )}
              </p>
            ) : (
              <p style={{ color: 'var(--sub)', fontSize: '0.88rem' }}>
                {effectiveProvidersCount === 0 ? (
                  'Aún no hay proveedores ni topes configurados. Instala tu primer proveedor y define un tope estimado por cuenta para visualizar el porcentaje restante.'
                ) : (
                  <>
                    {isLearningState
                      ? 'En aprendizaje (sin límite fijo aún)'
                      : 'Sin límite fijo'}{' '}
                    {usedToday !== null ? (
                      <>
                        · Consumo registrado ({windowPhrase}):{' '}
                        <strong className="mono" style={{ color: 'var(--fg)' }}>
                          {usedToday.toLocaleString('es-ES')} {unitLabel}
                        </strong>
                      </>
                    ) : null}
                  </>
                )}
              </p>
            )}
          </div>

          <div style={{ textAlign: 'right' }}>
            {pctRemaining !== null ? (
              <>
                <div className="quota-hero-pct">{pctRemaining}%</div>
                <span className="field-hint">disponible ({windowPhrase})</span>
              </>
            ) : (
              <>
                <div className="quota-hero-pct">—</div>
                <span className="field-hint">
                  {effectiveProvidersCount === 0
                    ? 'sin claves aún'
                    : globalQuotaUnit === 'mixed'
                      ? 'unidades mixtas'
                      : globalQuotaUnit === 'none'
                        ? 'Sin límite fijo'
                        : isLearningState
                          ? 'en aprendizaje'
                          : 'Sin límite fijo'}
                </span>
              </>
            )}
          </div>
        </div>

        <div
          className="quota-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pctRemaining ?? undefined}
          aria-label="Porcentaje de cuota gratuita disponible"
        >
          <div
            className={`quota-fill ${fillClass}`}
            style={{
              width: `${pctRemaining ?? 0}%`,
            }}
          />
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            fontSize: '0.8rem',
            color: 'var(--sub)',
          }}
        >
          <span>
            Próximo reinicio en:{' '}
            <strong className="mono" style={{ color: 'var(--fg)' }}>
              {countdownText}
            </strong>{' '}
            ({resetMode === 'rolling_24h' ? 'ventana móvil 24 h' : '00:00 UTC'})
          </span>

          {summary && typeof summary.onlineNodesCount === 'number' && isAdmin ? (
            <span>
              Nodos en línea: <strong className="mono">{summary.onlineNodesCount}</strong>
            </span>
          ) : null}
        </div>

        {providerQuotasList.length > 0 ? (
          <div
            style={{
              marginTop: 6,
              paddingTop: 12,
              borderTop: '1px solid var(--line)',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
              gap: 10,
            }}
          >
            {providerQuotasList.map((pq) => {
              const unitTxt = pq.unit === 'requests' ? 'pet.' : 'tok';
              const winTxt = pq.windowLabel || formatActiveWindowLabel(pq.activeWindow);
              const confidenceTxt =
                pq.effectiveLimit === null
                  ? pq.recent429Count7d === 0
                    ? 'Sin límite fijo'
                    : 'En aprendizaje (429)'
                  : formatConfidenceLabel(pq.confidence);
              return (
                <div
                  key={pq.providerId}
                  style={{
                    background: 'var(--bg)',
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    padding: '9px 11px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                    }}
                  >
                    <strong style={{ fontSize: '0.82rem', color: 'var(--fg)' }}>
                      {pq.providerName}
                    </strong>
                    <span className="meta-tag mono">{winTxt}</span>
                  </div>
                  <div className="mono" style={{ fontSize: '0.78rem', color: 'var(--sub)' }}>
                    {pq.unit === 'none' ? (
                      <strong style={{ color: 'var(--fg)' }}>
                        {pq.rateLimitKind === 'concurrency'
                          ? 'Límite por concurrencia'
                          : 'Sin límite de cuota'}
                      </strong>
                    ) : (
                      <>
                        <strong style={{ color: 'var(--fg)' }}>
                          {pq.usedInWindow.toLocaleString('es-ES')}
                        </strong>
                        {pq.effectiveLimit !== null
                          ? ` / ${pq.effectiveLimit.toLocaleString('es-ES')} ${unitTxt}`
                          : ` ${unitTxt} usados`}
                      </>
                    )}
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      fontSize: '0.72rem',
                      color: 'var(--fg-3)',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span>
                      {confidenceTxt} · {pq.usableKeysCount}{' '}
                      {pq.usableKeysCount === 1 ? 'clave' : 'claves'}
                    </span>
                    {pq.recent429Count7d > 0 ? (
                      <span style={{ color: 'var(--partial)' }}>{pq.recent429Count7d} × 429</span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      {showOnboarding ? (
        <OnboardingCard
          isAdmin={isAdmin}
          onAddProvider={handleAddProviderAction}
          onCreateKey={onNavigateCreateKey}
        />
      ) : null}

      <section className="card" aria-labelledby="endpoint-card-title">
        <div className="card-header">
          <h2 id="endpoint-card-title" className="card-title">
            Endpoint compatible con OpenAI
            <InfoTip text="Configura esta URL base junto con cualquiera de tus claves sk-bf-… en Zed, Cursor, Continue o el SDK oficial de OpenAI." />
          </h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onNavigateCreateKey}>
            Gestionar llaves sk-bf-… →
          </button>
        </div>

        <div className="snippet-box">
          <div>
            <div className="field-hint" style={{ marginBottom: 4 }}>
              OpenAI Base URL
            </div>
            <code className="snippet-url">{baseUrl}</code>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopyEndpoint}>
            {copiedEndpoint ? '✓ URL copiada' : 'Copiar URL base'}
          </button>
        </div>
      </section>
    </>
  );
};
