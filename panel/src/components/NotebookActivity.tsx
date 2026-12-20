import type { NotebookToolActivity } from '../types';
import { InfoTip } from './InfoTip';

export function NotebookActivity({ events }: { events?: NotebookToolActivity[] }) {
  if (!events?.length) return null;
  const groups = [
    {tool:'buscar_notas', label:'Memoria consultada', error:'Error al consultar memoria'},
    {tool:'guardar_nota', label:'Nota guardada en memoria', error:'Error al guardar nota'},
    {tool:'leer_bloc', label:'Memoria leída', error:'Error al leer memoria'},
  ] as const;
  return <div className="pg-memory-activity-group">{groups.flatMap(group => {
    const matches=events.filter(event=>event.tool===group.tool);
    const success=matches.filter(event=>event.status==='success');
    const errors=matches.length-success.length;
    const complete=group.tool==='leer_bloc'&&success.some(event=>event.complete);
    return ([{count:success.length,label:complete?'Lectura completa de memoria':group.label,error:false},{count:errors,label:group.error,error:true}]).filter(item=>item.count>0).map(item=>
      <div key={group.tool+String(item.error)} className={'pg-memory-activity'+(item.error?' pg-memory-activity-error':'')}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="5" y="3" width="15" height="18" rx="2"/><path d="M3 7h4M3 12h4M3 17h4M10 8h6M10 12h6"/></svg>
        <span>{item.label}{item.count>1&&<span className="mono"> ×{item.count}</span>}</span>
        <InfoTip text={item.error?'El agente informó de un fallo al ejecutar esta herramienta de memoria.':complete?'Las páginas consultadas cubrieron todas las notas del bloc.':'El agente confirmó esta operación de memoria.'}/>
      </div>
    );
  })}</div>;
}
