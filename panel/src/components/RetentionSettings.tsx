import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { RetentionPolicy, RetentionPreview } from '../types';

const choices = [
  ['', 'Ilimitado'],
  ['30', '30 días'],
  ['90', '90 días'],
  ['120', '120 días'],
  ['365', '1 año'],
] as const;
const numberFormat = new Intl.NumberFormat('es-ES');
const cutoffDate = new Intl.DateTimeFormat('es-ES', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
});

function formatCutoff(value: number | null) {
  return value === null ? 'Ilimitado' : cutoffDate.format(value * 1000) + ' UTC';
}

export function RetentionSettings() {
  const [policy, setPolicy] = useState<RetentionPolicy | null>(null);
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void api.getRetentionPolicy(controller.signal).then((result) => {
      if (!controller.signal.aborted) setPolicy(result.policy);
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'No se pudo cargar la retención.');
    });
    return () => controller.abort();
  }, [attempt]);

  function changePolicy(key: keyof RetentionPolicy, value: string) {
    setPolicy((prior) => prior && { ...prior, [key]: value ? Number(value) : null });
    setPreview(null);
    setConfirmed(false);
    setNotice('');
    setError('');
  }

  async function showPreview() {
    if (!policy || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirmed(false);
    setPreview(null);
    try {
      setPreview(await api.previewRetention(policy));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo calcular la previsualización.');
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!preview || !confirmed || busy) return;
    setBusy(true);
    setError('');
    try {
      setPolicy((await api.saveRetention(preview)).policy);
      setPreview(null);
      setConfirmed(false);
      setNotice('Política de retención guardada.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setPreview(null);
        setConfirmed(false);
        setError('La previsualización ya no está vigente. Vuelve a calcularla.');
      } else {
        setError(err instanceof Error ? err.message : 'No se pudo guardar la retención.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="page-header"><h1 className="page-title">Configuración</h1></header>
      <section className="card" aria-labelledby="retention-policy-title">
        <h2 className="card-title" id="retention-policy-title">Retención de datos</h2>
        <p className="field-hint">Acortar el historial de uso reduce el período disponible en las métricas.</p>
        {error && <p className="field-error" role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {!policy ? (error
          ? <button className="btn btn-secondary" type="button" onClick={() => { setError(''); setAttempt((value) => value + 1); }}>Reintentar</button>
          : <p role="status">Cargando configuración…</p>
        ) : (
          <div className="form-stack">
            <label className="field-label">Historial de uso y métricas
              <select className="input" value={policy.usageDays ?? ''} disabled={busy} onChange={(event) => changePolicy('usageDays', event.target.value)}>
                {choices.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
              </select>
            </label>
            <label className="field-label">Logs del sistema
              <select className="input" value={policy.systemDays ?? ''} disabled={busy} onChange={(event) => changePolicy('systemDays', event.target.value)}>
                {choices.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
              </select>
            </label>
            <button type="button" disabled={busy} className="btn btn-secondary" onClick={() => void showPreview()}>
              Previsualizar
            </button>
            {preview && <>
              <p>Historial de uso: {numberFormat.format(preview.usageRows)} registros afectados. Corte: {formatCutoff(preview.usageBefore)}.</p>
              <p>Logs del sistema: {numberFormat.format(preview.systemRows)} registros afectados. Corte: {formatCutoff(preview.systemBefore)}.</p>
              <label>
                <input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
                {' '}{preview.policy.usageDays === null && preview.policy.systemDays === null
                  ? 'Confirmo que quiero conservar el historial sin límite de tiempo.'
                  : 'Confirmo la política y el borrado periódico según estos plazos.'}
              </label>
              <button type="button" disabled={!confirmed || busy} className="btn btn-primary" onClick={() => void save()}>
                Guardar política
              </button>
            </>}
          </div>
        )}
      </section>
    </>
  );
}
