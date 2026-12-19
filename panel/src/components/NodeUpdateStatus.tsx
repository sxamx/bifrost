import { useState } from 'react';
import { copyTextToClipboard } from '../clipboard';
import type { NodeUpdateErrorDetails, NodeUpdatePhase } from '../types';

export interface NodeUpdateView {
  phase: NodeUpdatePhase | 'complete' | 'unknown';
  message?: string | null;
  previousCommit?: string | null;
  newCommit?: string | null;
  diagnostic?: NodeUpdateErrorDetails;
}

const phases = ['checking', 'pulling', 'installing', 'building', 'restarting'];
const labels = ['Comprobar', 'Descargar', 'Instalar', 'Compilar', 'Reiniciar'];

export function NodeUpdateStatus({ update }: { update: NodeUpdateView }) {
  const [copied, setCopied] = useState(false);
  const complete = update.phase === 'complete';
  const error = update.phase === 'error';
  const active = phases.indexOf(error ? update.diagnostic?.stage ?? '' : update.phase);
  const diagnostic = update.diagnostic;
  return (
    <div className="node-update-status" aria-live="polite">
      <div className="node-update-heading">
        <strong>{error ? 'Error de actualización' : complete ? 'Actualización completada' : update.phase === 'unknown' ? 'Estado pendiente de confirmar' : 'Actualización en curso'}</strong>
        {complete && <span className="meta-tag verified">Al día</span>}
      </div>
      {(active >= 0 || complete) && (
        <div className="node-update-steps">
          <div className="node-update-track" aria-hidden="true"><span style={{ width: complete ? '100%' : (Math.max(active, 0) * 25) + '%' }} /></div>
          {labels.map((label, index) => (
            <div key={label} className={'node-update-step ' + (complete || index < active ? 'finished' : index === active ? error ? 'failed' : 'current' : '')}>
              <span className="node-update-dot" aria-hidden="true">{complete || index < active ? '✓' : index === active && error ? '!' : index + 1}</span>
              <span>{label}</span>
            </div>
          ))}
        </div>
      )}
      {update.message && <p className="field-hint">{update.message}</p>}
      {(update.previousCommit || update.newCommit) && (
        <div className="node-update-revisions">
          {update.previousCommit && <span>Anterior <code className="mono">{update.previousCommit.slice(0, 8)}</code></span>}
          {update.newCommit && <span>Nueva <code className="mono">{update.newCommit.slice(0, 8)}</code></span>}
        </div>
      )}
      {diagnostic && (
        <details className="node-update-diagnostic" open>
          <summary>Diagnóstico</summary>
          {diagnostic.code && <code className="mono">{diagnostic.code}</code>}
          {diagnostic.stage && <p className="field-hint">Etapa: {diagnostic.stage}</p>}
          {diagnostic.hint && <p>{diagnostic.hint}</p>}
          {diagnostic.details && <pre>{diagnostic.details}</pre>}
          {diagnostic.recoveryCommand && <div className="pv-code"><div className="pv-code-head"><span>Comando de recuperación</span><button className="btn btn-secondary btn-sm" onClick={async () => setCopied(await copyTextToClipboard(diagnostic.recoveryCommand!))}>{copied ? 'Copiado' : 'Copiar'}</button></div><pre>{diagnostic.recoveryCommand}</pre></div>}
        </details>
      )}
    </div>
  );
}
