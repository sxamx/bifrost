import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { RouteExecutionPage, RouteStatsRange, RouteUsageStats, RoutingFlow } from '../../types';

const units = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat('es-ES', { dateStyle: 'short', timeStyle: 'short' });
const outcomes = {
  ok: 'Exitosa',
  error: 'Fallida',
  cancelled: 'Cancelada',
  quota_rejected: 'Cuota rechazada',
};
const conditions: Record<string, string> = {
  on_rate_limit: 'Límite de cuota',
  on_modality_unsupported: 'Modalidad no soportada',
  on_other_error: 'Otro error',
  on_any_error: 'Cualquier error',
};
const errors: Record<string, string> = {
  rate_limit: 'Límite de cuota',
  modality_not_supported: 'Modalidad no soportada',
  other_error: 'Otro error',
  stream_error: 'Error de streaming',
  cancelled: 'Cancelado',
};

function format(value: number | null, suffix = '') {
  return value === null ? '—' : units.format(value) + suffix;
}

export function RouteStatistics({ route }: { route: RoutingFlow }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="card route-statistics" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Estadísticas de {route.name}</summary>
      {open && <RouteStatisticsContent route={route} />}
    </details>
  );
}

function RouteStatisticsContent({ route }: { route: RoutingFlow }) {
  const [range, setRange] = useState<RouteStatsRange>('7d');
  const [cursors, setCursors] = useState<number[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<{ usage: RouteUsageStats; page: RouteExecutionPage } | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const before = cursors.at(-1) ?? null;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    Promise.all([
      api.getRouteUsage(route.id, range, controller.signal),
      api.getRouteExecutions(route.id, range, before, controller.signal),
    ]).then(([usage, page]) => {
      if (!controller.signal.aborted) setData({ usage, page });
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'No se pudieron cargar las estadísticas.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [route.id, range, before, attempt]);

  const label = (nodeId: string | null) => route.graph.nodes.find((node) => node.id === nodeId)?.label;
  const summary = data?.page.summary;
  return (
    <div className="route-statistics-content">
      <label className="field-label">
        Período
        <select className="input" value={range} onChange={(event) => {
          setRange(event.target.value as RouteStatsRange);
          setCursors([]);
          setData(null);
          setLoading(true);
        }}>
          <option value="today">Hoy (UTC)</option>
          <option value="24h">Últimas 24 horas</option>
          <option value="7d">Últimos 7 días</option>
          <option value="30d">Últimos 30 días</option>
        </select>
      </label>
      {loading ? <p role="status">Cargando estadísticas…</p> : null}
      {error && <div className="alert alert-error" role="alert">
        <span>{error}</span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAttempt((x) => x + 1)}>
          Reintentar
        </button>
      </div>}
      {!loading && !error && data && summary && <>
        <dl className="route-statistics-totals">
          <div><dt>Solicitudes</dt><dd>{format(summary.requests)}</dd></div>
          <div><dt>Exitosas</dt><dd>{format(summary.succeeded)}</dd></div>
          <div><dt>Fallidas</dt><dd>{format(summary.failed)}</dd></div>
          <div><dt>Con alternativa</dt><dd>{format(summary.withFallback)}</dd></div>
          <div><dt>Canceladas</dt><dd>{format(summary.cancelled)}</dd></div>
          <div><dt>Cuota rechazada</dt><dd>{format(summary.quotaRejected)}</dd></div>
          <div><dt>Tokens</dt><dd>{format(data.usage.totals.totalTokens)}</dd></div>
        </dl>
        {data.usage.nodes.length === 0 ? <p className="field-hint">Sin consumo en este período.</p> :
          <div className="route-statistics-table" tabIndex={0} role="region" aria-label="Consumo por nodo">
            <table>
              <thead><tr>
                <th>Nodo y modelo</th><th>Tokens</th><th>Registros</th><th>Errores</th><th>TTFT</th><th>Velocidad</th>
              </tr></thead>
              <tbody>{data.usage.nodes.map((node) => <tr key={JSON.stringify([node.nodeId, node.modelFullId])}>
                <th scope="row">{label(node.nodeId) && <span>{label(node.nodeId)} </span>}<code>{node.modelFullId}</code></th>
                <td>
                  {format(node.totalTokens)} ({format(node.tokenSharePct, ' %')})
                  {node.tokenSharePct !== null &&
                    <progress aria-label="Porcentaje de tokens de la ruta" max={100} value={node.tokenSharePct} />}
                </td>
                <td>{format(node.usageRecords)}</td>
                <td>{format(node.errorRecords)}</td>
                <td>{format(node.avgTtftMs, ' ms')}</td>
                <td>{format(node.avgTokensPerSec, ' tok/s')}</td>
              </tr>)}</tbody>
            </table>
          </div>}
        <h3 className="card-title">Ejecuciones</h3>
        {data.page.executions.length === 0 && <p className="field-hint">Sin ejecuciones en este período.</p>}
        {data.page.executions.map((execution) => <details key={execution.id} className="route-statistics-execution">
          <summary>
            {dateTime.format(execution.createdAt * 1000)} · {outcomes[execution.outcome]} · {format(execution.durationMs, ' ms')}
            {execution.resolvedModelFullId && <code>{execution.resolvedModelFullId}</code>}
          </summary>
          {execution.steps.length > 0 ? <ol>{execution.steps.map((step, index) => <li key={index}>
            <code>{step.modelFullId}</code> · {step.errorCategory
              ? errors[step.errorCategory] ?? step.errorCategory : 'Respuesta correcta'} (HTTP {step.status})
            {step.matchedCondition && <> · Alternativa por {conditions[step.matchedCondition] ?? step.matchedCondition}</>}
          </li>)}</ol> : <p className="field-hint">La solicitud terminó antes del primer salto.</p>}
        </details>)}
        {(cursors.length > 0 || data.page.nextBefore !== null) && <div className="route-statistics-pagination">
          <button type="button" className="btn btn-secondary btn-sm" disabled={cursors.length === 0}
            onClick={() => { setLoading(true); setCursors((prev) => prev.slice(0, -1)); }}>Anterior</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={data.page.nextBefore === null}
            onClick={() => {
              const next = data.page.nextBefore;
              if (next !== null) { setLoading(true); setCursors((prev) => [...prev, next]); }
            }}>Siguiente</button>
        </div>}
      </>}
    </div>
  );
}
