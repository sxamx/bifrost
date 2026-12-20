import {Retention} from './ProviderAndRetentionControls';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { SystemLogEntry } from '../types';
import { InfoTip } from './InfoTip';

const LOG_LEVEL_OPTIONS = [
  { value: '', label: 'Todos los niveles' },
  { value: 'info', label: 'Info' },
  { value: 'warn', label: 'Advertencia (warn)' },
  { value: 'error', label: 'Error' },
];

const LOG_CATEGORY_OPTIONS = [
  { value: '', label: 'Todas las categorías' },
  { value: 'failover', label: 'Failover de claves' },
  { value: 'stream_resume', label: 'Reanudación SSE (stream_resume)' },
  { value: 'node', label: 'Nodos de salida' },
  { value: 'sync', label: 'Sincronización modelos' },
  { value: 'auth', label: 'Autenticación' },
  { value: 'backup', label: 'Respaldos' },
  { value: 'system', label: 'Sistema' },
];

function formatUtcTimestamp(ts: number | string): string {
  let date: Date;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts;
    date = new Date(ms);
  } else if (typeof ts === 'string' && ts.trim().length > 0) {
    const parsed = Date.parse(ts);
    if (Number.isNaN(parsed)) return '—';
    date = new Date(parsed);
  } else {
    return '—';
  }
  if (Number.isNaN(date.getTime())) return '—';
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

const LOGS_PAGE_SIZE = 50;

export const LogsTab: React.FC = () => {
  const [level, setLevel] = useState('');
  const [category, setCategory] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [offset, setOffset] = useState(0);

  const [logs, setLogs] = useState<SystemLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [expandedMetaId, setExpandedMetaId] = useState<number | string | null>(null);

  const logsReqIdRef = useRef(0);

  const fetchLogs = useCallback(async () => {
    const reqId = ++logsReqIdRef.current;
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await api.getSystemLogs({
        level: level || undefined,
        category: category || undefined,
        q: appliedQuery || undefined,
        limit: LOGS_PAGE_SIZE,
        offset,
      });
      if (reqId !== logsReqIdRef.current) return;
      if (offset > 0 && res.logs.length === 0) {
        const clampedOffset =
          res.total > 0
            ? Math.max(0, Math.floor((res.total - 1) / LOGS_PAGE_SIZE) * LOGS_PAGE_SIZE)
            : 0;
        if (clampedOffset !== offset) {
          setOffset(clampedOffset);
          return;
        }
      }
      setLogs(res.logs);
      setTotal(res.total);
      setExpandedMetaId(null);
    } catch (err) {
      if (reqId !== logsReqIdRef.current) return;
      // UI-05: Clear stale results on query error so previous data never misleads the user
      setLogs([]);
      setTotal(0);
      setExpandedMetaId(null);
      setErrorMessage(
        err instanceof ApiError
          ? err.message
          : 'No fue posible consultar los registros del sistema.'
      );
    } finally {
      if (reqId === logsReqIdRef.current) setLoading(false);
    }
  }, [level, category, appliedQuery, offset]);

  useEffect(() => {
    void fetchLogs();
  }, [fetchLogs]);

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setOffset(0);
    setAppliedQuery(searchInput.trim());
  }

  const totalPages = Math.max(1, Math.ceil(total / LOGS_PAGE_SIZE));
  const currentPage = Math.floor(offset / LOGS_PAGE_SIZE) + 1;
  const hasPrevPage = offset > 0;
  const hasNextPage = offset + logs.length < total;
  const rangeStart = logs.length > 0 ? offset + 1 : 0;
  const rangeEnd = offset + logs.length;

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Logs del sistema y Failover</h1>
          <p className="page-subtitle">
            Auditoría cronológica en UTC de rotación por <code className="mono">429</code>,
            reanudación de streams cortados, caídas de nodos y eventos internos sin exponer
            secretos.
          </p>
        </div>
        <div className="preview-header-actions"><button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={loading}
          onClick={() => void fetchLogs()}
        >
          {loading ? 'Actualizando…' : 'Refrescar logs'}
        </button>
        <Retention/></div>
      </header>

      {errorMessage ? (
        <div className="alert alert-error" role="alert">
          <div style={{ flex: 1 }}>
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => void fetchLogs()}
          >
            Reintentar
          </button>
        </div>
      ) : null}

      {/* Filter Bar */}
      <section className="card" style={{ padding: '20px 24px' }} aria-label="Filtros de auditoría">
        <form
          onSubmit={handleSearchSubmit}
          style={{
            display: 'flex',
            alignItems: 'flex-end',
            gap: 14,
            flexWrap: 'wrap',
          }}
        >
          <div className="field" style={{ flex: '1 1 160px', minWidth: 0 }}>
            <label htmlFor="log-level-select" className="field-label">
              Nivel
            </label>
            <select
              id="log-level-select"
              className="input"
              value={level}
              onChange={(e) => {
                setOffset(0);
                setLevel(e.target.value);
              }}
            >
              {LOG_LEVEL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="field" style={{ flex: '1 1 200px', minWidth: 0 }}>
            <label htmlFor="log-category-select" className="field-label">
              Categoría
              <InfoTip text="Filtra por eventos de failover entre cuentas, reanudación automática de SSE (stream_resume), nodos o sincronización." />
            </label>
            <select
              id="log-category-select"
              className="input"
              value={category}
              onChange={(e) => {
                setOffset(0);
                setCategory(e.target.value);
              }}
            >
              {LOG_CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="field" style={{ flex: '2 1 280px', minWidth: 0 }}>
            <label htmlFor="log-search-input" className="field-label">
              Búsqueda por texto
            </label>
            <input
              id="log-search-input"
              type="search"
              className="input"
              placeholder="Buscar proveedor, nodo, HTTP o mensaje…"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" className="btn btn-primary">
              Filtrar
            </button>
            {level || category || appliedQuery ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setOffset(0);
                  setLevel('');
                  setCategory('');
                  setSearchInput('');
                  setAppliedQuery('');
                }}
              >
                Limpiar
              </button>
            ) : null}
          </div>
        </form>
      </section>

      {/* UTC Audit Table */}
      <section className="card" aria-labelledby="logs-audit-heading">
        <div className="card-header">
          <h2 id="logs-audit-heading" className="card-title">
            Eventos registrados ({total.toLocaleString('es-ES')})
          </h2>
          {logs.length > 0 ? (
            <span className="field-hint mono" style={{ fontSize: '0.78rem' }}>
              Mostrando {rangeStart.toLocaleString('es-ES')}–{rangeEnd.toLocaleString('es-ES')} de{' '}
              {total.toLocaleString('es-ES')} · Pág. {currentPage}/{totalPages}
            </span>
          ) : null}
        </div>

        {loading && logs.length === 0 ? (
          <p className="field-hint">Cargando eventos del sistema…</p>
        ) : errorMessage && logs.length === 0 ? (
          <div className="empty-state">
            <h3 style={{ fontSize: '1.05rem' }}>Error al cargar registros</h3>
            <p className="field-hint" style={{ maxWidth: 460 }}>
              No se pudieron recuperar los eventos solicitados. Verifica tu conexión o pulsa
              «Reintentar».
            </p>
          </div>
        ) : logs.length === 0 ? (
          <div className="empty-state">
            <h3 style={{ fontSize: '1.05rem' }}>Sin registros para los filtros seleccionados</h3>
            <p className="field-hint" style={{ maxWidth: 460 }}>
              Cuando ocurran failovers automáticos, reanudaciones de streaming o cambios en nodos,
              aparecerán registrados aquí con marca de tiempo UTC.
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="bf-table">
              <thead>
                <tr>
                  <th>Fecha / Hora (UTC)</th>
                  <th>Nivel</th>
                  <th>Categoría</th>
                  <th>Mensaje</th>
                  <th style={{ textAlign: 'right' }}>Contexto</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => {
                  const hasMeta =
                    entry.meta && Object.keys(entry.meta).length > 0;
                  const isExpanded = expandedMetaId === entry.id;

                  return (
                    <React.Fragment key={entry.id}>
                      <tr>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <code className="mono" style={{ fontSize: '0.8rem', color: 'var(--sub)' }}>
                            {formatUtcTimestamp(entry.createdAt)}
                          </code>
                        </td>
                        <td>
                          <span className={`log-badge ${entry.level}`}>{entry.level}</span>
                        </td>
                        <td>
                          <code className="key-prefix-pill">{entry.category}</code>
                        </td>
                        <td className="wrap-cell" style={{ color: 'var(--fg)', fontWeight: 500 }}>
                          {entry.message}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {hasMeta ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedMetaId(isExpanded ? null : entry.id)
                              }
                            >
                              {isExpanded ? 'Ocultar JSON' : 'Ver detalle'}
                            </button>
                          ) : (
                            <span className="field-hint">—</span>
                          )}
                        </td>
                      </tr>
                      {hasMeta && isExpanded ? (
                        <tr>
                          <td colSpan={5} style={{ background: 'var(--surface-muted)' }}>
                            <pre
                              className="mono"
                              style={{
                                margin: 0,
                                fontSize: '0.78rem',
                                color: 'var(--fg)',
                                whiteSpace: 'pre-wrap',
                                overflowWrap: 'anywhere',
                                wordBreak: 'normal',
                              }}
                            >
                              {JSON.stringify(entry.meta, null, 2)}
                            </pre>
                          </td>
                        </tr>
                      ) : null}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {total > LOGS_PAGE_SIZE || offset > 0 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              marginTop: 14,
              paddingTop: 12,
              borderTop: '1px solid var(--line)',
            }}
          >
            <span className="field-hint mono" style={{ fontSize: '0.78rem' }}>
              Página {currentPage} de {totalPages}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={loading || !hasPrevPage}
                onClick={() => setOffset((prev) => Math.max(0, prev - LOGS_PAGE_SIZE))}
              >
                ← Anterior
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={loading || !hasNextPage}
                onClick={() => setOffset((prev) => prev + LOGS_PAGE_SIZE)}
              >
                Siguiente →
              </button>
            </div>
          </div>
        ) : null}
      </section>
    </>
  );
};
