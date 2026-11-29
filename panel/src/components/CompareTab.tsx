import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { copyTextToClipboard } from '../clipboard';
import type { ModelSpeedEntry, ProviderModelItem } from '../types';
import { InfoTip } from './InfoTip';

interface CompareTabProps {
  onOpenModel?: (fullId: string) => void;
}

const COMPARE_SESSION_KEY = 'bf_compare_selected_ids';

function readStoredCompareIds(): string[] {
  try {
    const raw = sessionStorage.getItem(COMPARE_SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 3)
      : [];
  } catch {
    return [];
  }
}

export const CompareTab: React.FC<CompareTabProps> = ({ onOpenModel }) => {
  const [models, setModels] = useState<ProviderModelItem[]>([]);
  const [speedByModel, setSpeedByModel] = useState<Record<string, ModelSpeedEntry>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<string[]>(() => readStoredCompareIds());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    try {
      if (selectedIds.length > 0) {
        sessionStorage.setItem(COMPARE_SESSION_KEY, JSON.stringify(selectedIds));
      } else {
        sessionStorage.removeItem(COMPARE_SESSION_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }, [selectedIds]);

  const loadComparisonData = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setLoadError(null);

    const [modelsRes, speedRes] = await Promise.allSettled([
      api.getModels(),
      api.getMetricsSpeed(),
    ]);
    if (reqId !== reqIdRef.current) return;

    if (modelsRes.status === 'fulfilled') {
      const list = modelsRes.value.filter((m) => m.active !== false && !m.disabledByAdmin);
      setModels(list);

      // Preserve user selection whenever possible; only initialize when list has items and no valid selection exists
      if (list.length > 0) {
        setSelectedIds((prev) => {
          const validPrev = prev.filter((id) => list.some((m) => m.fullId === id));
          return validPrev.length > 0 ? validPrev.slice(0, 3) : [list[0].fullId];
        });
      }
    } else {
      // UI-04: Never clear the user's current model selection when a fetch/reload fails
      const reason = modelsRes.reason;
      setLoadError(
        reason instanceof ApiError
          ? reason.message
          : 'No se pudo actualizar el catálogo de modelos. Se conservó tu selección actual.'
      );
    }

    if (speedRes.status === 'fulfilled') {
      const map: Record<string, ModelSpeedEntry> = {};
      for (const item of speedRes.value.models) {
        map[item.modelFullId] = item;
      }
      setSpeedByModel(map);
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    void loadComparisonData();
    return () => {
      reqIdRef.current += 1;
    };
  }, [loadComparisonData]);

  const availableToAdd = useMemo(
    () => models.filter((m) => !selectedIds.includes(m.fullId)),
    [models, selectedIds]
  );

  function handleAddColumn() {
    if (selectedIds.length >= 3 || availableToAdd.length === 0) return;
    const nextCandidate = availableToAdd[0];
    if (!nextCandidate) return;
    setSelectedIds((prev) => [...prev, nextCandidate.fullId]);
  }

  function handleChangeColumnModel(colIndex: number, newFullId: string) {
    setSelectedIds((prev) => prev.map((id, idx) => (idx === colIndex ? newFullId : id)));
  }

  function handleRemoveColumn(colIndex: number) {
    setSelectedIds((prev) => prev.filter((_, idx) => idx !== colIndex));
  }

  async function handleCopyModelId(fullId: string) {
    const ok = await copyTextToClipboard(fullId);
    if (ok) {
      setCopiedId(fullId);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === fullId ? null : prev));
      }, 2000);
    } else {
      setCopiedId(null);
    }
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Comparador de modelos</h1>
          <p className="page-subtitle">
            Contrasta lado a lado hasta 3 modelos permitidos: ventana de contexto, capacidades,
            modalidades y velocidad real medida en tu instancia.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadComparisonData()}
            disabled={loading}
          >
            {loading ? 'Actualizando…' : 'Actualizar'}
          </button>
          {models.length > 0 && selectedIds.length < 3 ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleAddColumn}
              disabled={availableToAdd.length === 0}
            >
              + Agregar modelo ({selectedIds.length}/3)
            </button>
          ) : null}
        </div>
      </header>

      {loadError ? (
        <div className="alert alert-warning" role="alert">
          <div style={{ flex: 1 }}>
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadComparisonData()}
            disabled={loading}
          >
            Reintentar
          </button>
        </div>
      ) : null}

      {loading && models.length === 0 ? (
        <section className="card">
          <p className="field-hint">Cargando catálogo de modelos permitidos…</p>
        </section>
      ) : models.length === 0 ? (
        <section className="card">
          <div className="empty-state">
            <h2 className="card-title">
              {loadError
                ? 'No se pudo cargar el catálogo de modelos'
                : 'Sin modelos activos para comparar'}
            </h2>
            <p className="field-hint" style={{ maxWidth: 480 }}>
              {loadError && selectedIds.length > 0
                ? `Tu selección actual (${selectedIds.join(', ')}) se mantiene guardada. Pulsa «Reintentar» cuando el servicio responda.`
                : 'Una vez que se detecten modelos en los proveedores conectados (y estén habilitados para tu cuenta), podrás comparar hasta 3 modelos en paralelo aquí.'}
            </p>
          </div>
        </section>
      ) : selectedIds.length === 0 ? (
        <section className="card">
          <div className="empty-state">
            <p className="field-hint">Ninguna columna activa.</p>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setSelectedIds([models[0].fullId])}
            >
              Seleccionar primer modelo
            </button>
          </div>
        </section>
      ) : (
        <section className="compare-columns-grid" aria-label="Columnas de comparación de modelos">
          {selectedIds.map((fullId, colIdx) => {
            const model = models.find((m) => m.fullId === fullId) ?? models[0];
            const speed = speedByModel[model.fullId];
            const inputMods = model.modalities?.input ?? ['text'];
            const outputMods = model.modalities?.output ?? ['text'];

            return (
              <article key={`compare-col-${colIdx}`} className="compare-col-card">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <span className="meta-tag accent">Columna #{colIdx + 1}</span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => handleRemoveColumn(colIdx)}
                  >
                    Quitar
                  </button>
                </div>

                <div className="field">
                  <label
                    htmlFor={`compare-select-${colIdx}`}
                    className="field-label"
                    style={{ fontSize: '0.8rem' }}
                  >
                    Modelo seleccionado
                  </label>
                  <select
                    id={`compare-select-${colIdx}`}
                    className="input"
                    value={model.fullId}
                    onChange={(e) => handleChangeColumnModel(colIdx, e.target.value)}
                  >
                    {models.map((opt) => (
                      <option key={opt.fullId} value={opt.fullId}>
                        {opt.name} ({opt.fullId})
                      </option>
                    ))}
                  </select>
                </div>

                {/* HU-15 Copyable provider/model ID */}
                <div
                  style={{
                    background: 'var(--surface-muted)',
                    border: '1px solid var(--line)',
                    borderRadius: 12,
                    padding: '10px 12px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <code
                    className="mono"
                    style={{
                      fontSize: '0.8rem',
                      fontWeight: 600,
                      color: 'var(--accent)',
                      wordBreak: 'break-all',
                    }}
                  >
                    {model.fullId}
                  </code>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleCopyModelId(model.fullId)}
                  >
                    {copiedId === model.fullId ? '✓ Copiado' : 'Copiar ID'}
                  </button>
                </div>

                <div className="compare-spec-list">
                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Proveedor</span>
                    <code className="key-prefix-pill">{model.providerId}</code>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Tarifa / Nivel</span>
                    {model.isFree !== false ? (
                      <span className="status-badge active">Gratis ($0 / $0)</span>
                    ) : (
                      <span className="meta-tag">
                        {model.pricing?.prompt !== undefined
                          ? `$${model.pricing.prompt} / $${model.pricing.completion ?? 0}`
                          : 'Estándar'}
                      </span>
                    )}
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Ventana de contexto</span>
                    <strong className="mono">
                      {typeof model.contextLength === 'number' && model.contextLength > 0
                        ? `${model.contextLength.toLocaleString('es-ES')} tok`
                        : 'No declarada'}
                    </strong>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Salida máxima</span>
                    <strong className="mono">
                      {typeof model.maxOutput === 'number' && model.maxOutput > 0
                        ? `${model.maxOutput.toLocaleString('es-ES')} tok`
                        : 'No declarada'}
                    </strong>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Modalidades</span>
                    <span className="mono" style={{ fontSize: '0.8rem' }}>
                      {inputMods.join(', ')} → {outputMods.join(', ')}
                    </span>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Herramientas (Tools)</span>
                    <span
                      className={`status-badge ${
                        model.capabilities?.tools ? 'active' : 'offline'
                      }`}
                    >
                      {model.capabilities?.tools ? 'Sí' : 'No'}
                    </span>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Razonamiento</span>
                    <span
                      className={`status-badge ${
                        model.capabilities?.reasoning ? 'active' : 'offline'
                      }`}
                    >
                      {model.capabilities?.reasoning ? 'Sí' : 'No'}
                    </span>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Structured Output (JSON)</span>
                    <span
                      className={`status-badge ${
                        model.capabilities?.structuredOutput ? 'active' : 'offline'
                      }`}
                    >
                      {model.capabilities?.structuredOutput ? 'Sí' : 'No'}
                    </span>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">
                      TTFT mediana (P50){' '}
                      <InfoTip text="Mediana real de Time to First Token registrada por tu propio router." />
                    </span>
                    <strong className="mono">
                      {(() => {
                        const ttftP50 =
                          speed && speed.sampleCount > 0
                            ? speed.rawTtftMs !== undefined
                              ? speed.rawTtftMs.p50
                              : speed.ttftMs.p50
                            : null;
                        return ttftP50 !== null
                          ? `${Math.round(ttftP50).toLocaleString('es-ES')} ms`
                          : '—';
                      })()}
                    </strong>
                  </div>

                  <div className="compare-spec-row">
                    <span className="compare-spec-label">Velocidad (P50)</span>
                    <strong className="mono" style={{ color: 'var(--accent)' }}>
                      {(() => {
                        const tpsP50 =
                          speed && speed.sampleCount > 0
                            ? speed.rawTokensPerSec !== undefined
                              ? speed.rawTokensPerSec.p50
                              : speed.tokensPerSec.p50
                            : null;
                        return tpsP50 !== null
                          ? `${tpsP50.toLocaleString('es-ES', {
                              minimumFractionDigits: 1,
                              maximumFractionDigits: 1,
                            })} tok/s`
                          : '—';
                      })()}
                    </strong>
                  </div>
                </div>

                {onOpenModel ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ width: '100%', justifyContent: 'center', marginTop: 4 }}
                    onClick={() => onOpenModel(model.fullId)}
                  >
                    Ver ficha y benchmarks →
                  </button>
                ) : null}
              </article>
            );
          })}
        </section>
      )}
    </>
  );
};
