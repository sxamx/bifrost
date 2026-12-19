import { useId, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';

export function ProviderUrlForm({ onCreated }: { onCreated: (id: string) => Promise<void> }) {
  const formId = useId();
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');
    setSaving(true);
    try {
      await api.createProviderFromUrl({ name: name.trim(), id: id.trim(), baseUrl: baseUrl.trim() });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo crear el proveedor.');
      setSaving(false);
      return;
    }
    await onCreated(id.trim());
  }

  return (
    <section className="card" aria-labelledby={formId}>
      <h2 id={formId} className="card-title">Agregar proveedor compatible con OpenAI</h2>
      <form className="form-stack" onSubmit={(event) => void submit(event)}>
        <label className="field-label">Nombre
          <input className="input" value={name} maxLength={100} required disabled={saving}
            onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="field-label">Identificador
          <input className="input" value={id} maxLength={64} pattern="[a-z0-9][a-z0-9\\-]{0,63}"
            required disabled={saving} onChange={(event) => setId(event.target.value)} />
        </label>
        <label className="field-label">URL base
          <input className="input" type="url" value={baseUrl} placeholder="https://api.example.com/v1"
            maxLength={2048} required disabled={saving} onChange={(event) => setBaseUrl(event.target.value)} />
        </label>
        <p className="field-hint">Usa la URL base de la API. Luego puedes agregar la clave en la ficha del proveedor.</p>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary" disabled={saving || !name.trim()}>
          {saving ? 'Guardando…' : 'Agregar proveedor'}
        </button>
      </form>
    </section>
  );
}
