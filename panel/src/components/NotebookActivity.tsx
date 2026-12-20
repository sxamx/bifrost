import type { NotebookToolActivity, NotebookTurn } from '../types';
import { InfoTip } from './InfoTip';

const groups = [
  {tool:'buscar_notas', label:'Memoria consultada', error:'Error al consultar memoria'},
  {tool:'guardar_nota', label:'Nota guardada en memoria', error:'Error al guardar nota'},
  {tool:'leer_bloc', label:'Memoria leída', error:'Error al leer memoria'},
  {tool:'editar_nota', label:'Nota editada en memoria', error:'Error al editar nota'},
  {tool:'borrar_nota', label:'Nota eliminada de memoria', error:'Error al eliminar nota'},
] as const;

const reasons: Record<string, string> = {
  tool_limit:'Se alcanzó el límite de operaciones de memoria.',
  invalid_tool_call:'El modelo solicitó una operación de memoria inválida.',
  upstream_tool_rejected:'El proveedor rechazó una llamada de herramienta.',
  upstream_stream_error:'La conexión con el proveedor se interrumpió.',
  output_limit:'Se alcanzó el límite de salida.',
  no_visible_text:'El modelo no generó una respuesta visible.',
  notebook_context_limit:'Se agotó el presupuesto de contexto de memoria.',
  notebook_timeout:'Se agotó el tiempo disponible para el turno.',
  upstream_rate_limited:'El proveedor alcanzó su límite de cuota.',
  upstream_error:'El proveedor devolvió un error.',
  notebook_permission_changed:'Los permisos de memoria cambiaron durante el turno.',
  notebook_changed:'Las notas cambiaron durante el turno.',
};

export function NotebookActivity({events, live, phase, report}: {
  events?: NotebookToolActivity[];
  live?: boolean;
  phase?: {phase:'retrying'|'closing';code:string} | null;
  report?: NotebookTurn;
}) {
  if (!events?.length && !phase && report?.status !== 'incomplete') return null;
  return <div className="pg-notebook-feedback">
    {!!events?.length && <div className="pg-memory-activity-group">{groups.flatMap(group => {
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
    })}</div>}
    {live && <div className="pg-notebook-phase" role="status">
      <span className="pg-notebook-spinner" aria-hidden="true"/>
      <span>{phase?.phase==='retrying'?'Recuperando la respuesta…':phase?.phase==='closing'?'Finalizando el turno…':'Procesando memoria…'}</span>
      {phase && <InfoTip text={reasons[phase.code]??'El backend está recuperando el turno.'}/>}
    </div>}
    {report?.status==='incomplete' && <div className="pg-memory-activity pg-notebook-incomplete">
      <svg className="pg-notebook-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 9v4m0 4h.01M10.3 4.8 2.8 18a2 2 0 0 0 1.7 3H19.5a2 2 0 0 0 1.7-3L13.7 4.8a2 2 0 0 0-3.4 0Z"/></svg>
      <span>Respuesta incompleta</span>
      <InfoTip
        label="Más información sobre la respuesta incompleta"
        text={(reasons[report.code]??'El turno terminó antes de completar todas las operaciones.')+' Operaciones de memoria: '+report.confirmed+(report.confirmed===1?' confirmada, ':' confirmadas, ')+report.rejected+(report.rejected===1?' rechazada y ':' rechazadas y ')+report.skippedCalls+' sin ejecutar. Las operaciones confirmadas se conservan.'}
      />
    </div>}
  </div>;
}
