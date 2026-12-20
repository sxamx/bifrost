import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { ProviderSummary, ProviderModelItem, RetentionPolicy, RetentionPreview } from '../types';
import { InfoTip } from './InfoTip';

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ApiError ? error.message : fallback;
}

interface DialogProps {
  title: string;
  description: string;
  close: () => void;
  busy?: boolean;
  children: React.ReactNode;
}

function Dialog({ title, description, close, busy = false, children }: DialogProps) {
  const ref = useRef<HTMLElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  const closeRef = useRef(close);
  const busyRef = useRef(busy);
  closeRef.current = close;
  busyRef.current = busy;
  useEffect(() => {
    lastFocused.current = document.activeElement as HTMLElement;
    const dialog = ref.current;
    const fields = () => Array.from(dialog?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]'
    ) ?? []).filter(element => element.getClientRects().length > 0);
    (dialog?.querySelector<HTMLElement>('input') ?? fields()[0])?.focus();
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) closeRef.current();
      if (event.key !== 'Tab') return;
      const items = fields();
      const first = items[0], last = items[items.length - 1];
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || !dialog?.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog?.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', handler);
      lastFocused.current?.focus();
    };
  }, []);
  return (
    <div className="modal-backdrop" onClick={event => {
      if (!busy && event.target === event.currentTarget) close();
    }}>
      <section ref={ref} className="modal-card preview-dialog" role="dialog" aria-modal="true" aria-label={title} aria-busy={busy}>
        <header className="preview-dialog-head">
          <div><h2>{title}</h2><p className="field-hint">{description}</p></div>
          <button type="button" aria-label="Cerrar" className="btn btn-secondary btn-sm preview-close" disabled={busy} onClick={close}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8m0-8-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
            </svg>
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

export function UrlProvider({ refresh, onCreated }: {
  refresh: () => Promise<void>;
  onCreated: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [url, setUrl] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);

  const close = () => setOpen(false);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!created) {
        await api.createProviderFromUrl({ id, name: name.trim(), baseUrl: url.trim() });
        setCreated(true);
      }
      await refresh();
      onCreated(id);
      close();
    } catch (err) {
      setError(errorMessage(err, 'No se pudo completar el registro. Reintenta para actualizar la lista.'));
    } finally { setBusy(false); }
  }

  return <>
    <button className="btn btn-secondary btn-sm" onClick={() => {
      setName(''); setId(''); setUrl(''); setIdEdited(false); setCreated(false); setError(''); setOpen(true);
    }}>+ Añadir por URL</button>
    {open && <Dialog title="Proveedor por URL" description="Registra una API compatible con OpenAI mediante su URL base." close={close} busy={busy}>
      <form className="preview-form" onSubmit={submit}>
        <label>Nombre del proveedor
          <input className="input" required maxLength={100} disabled={busy || created} placeholder="Ej. Mi proveedor" value={name} onChange={event => {
            setName(event.target.value);
            if (!idEdited) setId(event.target.value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64));
          }}/>
        </label>
        <label><span>Identificador <InfoTip text="Identificador único utilizado como prefijo de los modelos del proveedor."/></span>
          <input className="input mono" required pattern="[a-z0-9][a-z0-9\-]{0,63}" maxLength={64} disabled={busy || created} placeholder="mi-proveedor" value={id} onChange={event => { setIdEdited(true); setId(event.target.value); }}/>
        </label>
        <label><span>URL base <InfoTip text="URL de la API compatible con OpenAI, incluyendo /v1 cuando corresponda."/></span>
          <input className="input mono" required type="url" maxLength={2048} disabled={busy || created} placeholder="https://api.ejemplo.com/v1" value={url} onChange={event => setUrl(event.target.value)}/>
        </label>
        <div className="preview-note"><strong>Después de registrar el proveedor</strong>
          <p>Añade una clave y elige su salida. Los modelos sin precios declarados en cero se pueden registrar manualmente cuando corresponda.</p>
        </div>
        {error && <p className="alert alert-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={close}>Cancelar</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || id === 'route'}>{busy ? 'Guardando…' : created ? 'Actualizar lista' : 'Crear proveedor'}</button>
        </div>
      </form>
    </Dialog>}
  </>;
}

export function ManualModels({ provider, models, refresh }: {
  provider: ProviderSummary;
  models: ProviderModelItem[];
  refresh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  const [remove, setRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const manualModels = models.filter(model => model.manual);

  function close() { setOpen(false); setRemove(null); setError(''); setId(''); }
  async function mutate(modelId: string, operation: 'add' | 'remove') {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.setManualProviderModel(provider.id, modelId, operation);
      setId('');
      setRemove(null);
      await refresh();
    } catch (err) {
      setError(errorMessage(err, 'No se pudo actualizar el catálogo. Revisa los modelos y reintenta.'));
    } finally { setBusy(false); }
  }
  if ((provider.modelsSource ?? provider.manifest?.modelsSource ?? 'api') === 'static') return null;
  return <>
    <button className="btn btn-secondary btn-sm" onClick={() => setOpen(true)}>+ Añadir modelo</button>
    {open && <Dialog title="Modelos manuales" description={provider.name + ' · Gestiona modelos que no aparecen en la detección automática.'} close={close} busy={busy}>
      <form className="preview-form" onSubmit={event => { event.preventDefault(); void mutate(id.trim(), 'add'); }}>
        <label>
          <span>ID exacto del modelo <InfoTip text="Copia el identificador que utiliza la API del proveedor, sin añadir el prefijo de Bifrost."/></span>
          <div className="preview-inline">
            <input className="input mono" required maxLength={256} disabled={busy} placeholder="Ej. llama-3.3-70b-versatile" value={id} onChange={event => setId(event.target.value)}/>
            <button type="submit" className="btn btn-primary" disabled={busy || !id.trim() || /\s/u.test(id.trim())}>{busy ? 'Guardando…' : 'Añadir'}</button>
          </div>
        </label>
      </form>
      <div className="preview-note">
        <strong>Disponibilidad y costes</strong><p>Verifica las condiciones del modelo antes de registrarlo. Si la API indica que incumple las reglas gratuitas, Bifrost bloquea el alta.</p>
      </div>
      <div className="preview-section">
        <h3>Registros manuales disponibles <span className="meta-tag">{manualModels.length}</span></h3>
        {manualModels.map(model => <div className="preview-model-row" key={model.fullId}>
          <div><strong>{model.name}</strong><code className="mono">{model.modelId}</code></div>
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setRemove(model.modelId)}>Retirar</button>
        </div>)}
        {!manualModels.length && <p className="field-hint">Aún no hay modelos manuales.</p>}
      </div>
      {remove && <div className="preview-note">
        <strong>¿Retirar el alta de {remove}?</strong><p>Si el modelo sigue detectado por la API, permanecerá disponible.</p>
        <div className="modal-actions">
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setRemove(null)}>Cancelar</button>
          <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void mutate(remove, 'remove')}>Retirar alta</button>
        </div>
      </div>}
      {error && <p className="alert alert-error" role="alert">{error}</p>}
      <div className="modal-actions"><button className="btn btn-secondary" disabled={busy} onClick={close}>Cerrar</button></div>
    </Dialog>}
  </>;
}

const retentionFields = [
  { key: 'usageDays', title: 'Historial de uso', desc: 'Peticiones, tokens y métricas de consumo.', tip: 'Afecta a registros históricos de consumo usados en las métricas.' },
  { key: 'systemDays', title: 'Logs del sistema', desc: 'Eventos operativos, errores y diagnósticos.', tip: 'Afecta a la auditoría cronológica del sistema.' },
] as const;

export function Retention() {
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<RetentionPolicy | null>(null);
  const [current, setCurrent] = useState<RetentionPolicy | null>(null);
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const label = (days: number | null) => days === null ? 'Ilimitada' : days + ' días';
  const close = () => { setOpen(false); setPreview(null); setError(''); };

  async function load() {
    setOpen(true); setNotice(''); setError(''); setCurrent(null); setPolicy(null); setPreview(null); setBusy(true);
    try {
      const result = await api.getRetentionPolicy(new AbortController().signal);
      setPolicy(result.policy);
      setCurrent(result.policy);
    } catch (err) { setError(errorMessage(err, 'No se pudo cargar la política de retención.')); }
    finally { setBusy(false); }
  }

  async function review() {
    if (!policy || busy) return;
    setBusy(true); setError(''); setPreview(null);
    try { setPreview(await api.previewRetention(policy)); }
    catch (err) { setError(errorMessage(err, 'No se pudo calcular el impacto.')); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!preview || busy) return;
    setBusy(true); setError('');
    try {
      await api.saveRetention(preview);
      setNotice('Política guardada');
      close();
    } catch (err) {
      setError(errorMessage(err, 'No se pudo guardar la política. Revisa los cambios de nuevo.'));
      setPreview(null);
    } finally { setBusy(false); }
  }

  return <>
    <button className="btn btn-secondary btn-sm" onClick={() => void load()}>Retención de datos</button>
    {notice && <span className="meta-tag verified" role="status">{notice}</span>}
    {open && <Dialog title="Retención de datos" description="Define durante cuánto tiempo conserva esta instancia sus registros." close={close} busy={busy}>
      {policy && current ? <>
        <div className="preview-section">
          {retentionFields.map(item => <div className="preview-retention-row" key={item.key}>
            <div><strong>{item.title} <InfoTip text={item.tip}/></strong><p className="field-hint">{item.desc}</p><small>Actual: {label(current[item.key])}</small></div>
            <select aria-label={item.title} className="input" disabled={busy} value={policy[item.key] ?? ''} onChange={event => {
              setPolicy({ ...policy, [item.key]: event.target.value ? Number(event.target.value) : null });
              setPreview(null); setError('');
            }}>
              <option value="">Ilimitada</option>
              {[30, 90, 120, 365].map(days => <option key={days} value={days}>{days} días</option>)}
            </select>
          </div>)}
        </div>
        <div className="preview-note"><strong>Eliminación automática</strong><p>Los registros anteriores al plazo seleccionado se eliminan durante el mantenimiento. Los chats y las ejecuciones de rutas quedan fuera de esta política.</p></div>
        {preview && <div className="preview-impact"><h3>Impacto estimado</h3>
          <div><span>Historial de uso</span><strong className="mono">{preview.usageRows.toLocaleString('es-ES')} registros</strong></div>
          <div><span>Logs del sistema</span><strong className="mono">{preview.systemRows.toLocaleString('es-ES')} registros</strong></div>
          <p className="field-hint">Confirma dentro de 5 minutos. La eliminación de registros es irreversible.</p>
        </div>}
      </> : busy ? <p role="status" className="field-hint">Cargando política…</p> : null}
      {error && <p className="alert alert-error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="btn btn-secondary" disabled={busy} onClick={close}>Cancelar</button>
        {!policy ? <button className="btn btn-primary" disabled={busy} onClick={() => void load()}>Reintentar</button> :
          preview ? <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Guardando…' : 'Confirmar y guardar'}</button> :
          <button className="btn btn-primary" disabled={busy || (policy.usageDays === current?.usageDays && policy.systemDays === current?.systemDays)} onClick={() => void review()}>{busy ? 'Calculando…' : 'Revisar cambios'}</button>}
      </div>
    </Dialog>}
  </>;
}
