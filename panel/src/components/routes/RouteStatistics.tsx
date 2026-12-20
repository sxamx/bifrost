import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type { RoutingFlow, RouteExecutionPage, RouteStatsRange, RouteUsageStats } from '../../types';
import { InfoTip } from '../InfoTip';
import { ProviderLogo } from '../ProviderLogo';

const fmt = new Intl.NumberFormat('es-ES');
const outcomeLabel = {ok:'Correcta',error:'Fallida',cancelled:'Cancelada',quota_rejected:'Cuota agotada'};
const conditions:Record<string,string> = {on_rate_limit:'Límite de cuota',on_modality_unsupported:'Modalidad no soportada',on_other_error:'Otro error',on_any_error:'Cualquier error',rate_limit:'Límite de cuota',modality_not_supported:'Modalidad no soportada',other_error:'Otro error'};
const duration = (ms:number) => ms < 1000 ? Math.round(ms)+' ms' : (ms/1000).toLocaleString('es-ES',{maximumFractionDigits:2})+' s';
const date = (value:number) => new Intl.DateTimeFormat('es-ES',{dateStyle:'short',timeStyle:'medium'}).format(new Date(value<1e12?value*1000:value));
function Model({id,label}:{id:string;label?:string|null}){
 const [provider,...model]=id.split('/');
 return <div className="rs-model"><div className="rs-model-mark"><ProviderLogo slug={provider} name={provider} size={20}/></div><div><strong>{label||model.join('/')||id}</strong><small className="mono">{id}</small></div></div>;
}
export function RouteStatistics({route}:{route:RoutingFlow}){
 const [range,setRange]=useState<RouteStatsRange>('7d');
 const [tab,setTab]=useState<'usage'|'executions'>('usage');
 const [usage,setUsage]=useState<RouteUsageStats|null>(null);
 const [page,setPage]=useState<RouteExecutionPage|null>(null);
 const [error,setError]=useState('');
 const [loading,setLoading]=useState(true);
 const [moreBusy,setMoreBusy]=useState(false);
 const [expanded,setExpanded]=useState<string|null>(null);
 const [attempt,setAttempt]=useState(0);
 const moreController=useRef<AbortController|null>(null);
 const [moreError,setMoreError]=useState('');
 useEffect(()=>{
   const controller=new AbortController();
   setLoading(true);setError('');setMoreError('');setMoreBusy(false);setExpanded(null);setPage(null);setUsage(null);
   Promise.all([api.getRouteUsage(route.id,range,controller.signal),api.getRouteExecutions(route.id,range,null,controller.signal)])
   .then(([u,p])=>{if(!controller.signal.aborted){setUsage(u);setPage(p);}})
   .catch(err=>{if(!controller.signal.aborted)setError(err instanceof Error?err.message:'No se pudo cargar la actividad.');})
   .finally(()=>{if(!controller.signal.aborted)setLoading(false)});
   return()=>{controller.abort();moreController.current?.abort();};
 },[route.id,range,attempt]);
 async function more(){
   if(!page?.nextBefore||moreBusy)return;
   setMoreBusy(true);setMoreError('');
   const controller=new AbortController();moreController.current=controller;
   try{const result=await api.getRouteExecutions(route.id,range,page.nextBefore,controller.signal);if(!controller.signal.aborted)setPage(old=>old?{...result,executions:[...old.executions,...result.executions]}:result);}
   catch{if(!controller.signal.aborted)setMoreError('No se pudieron cargar más ejecuciones.');}finally{if(!controller.signal.aborted)setMoreBusy(false)}
 }
 const summary=page?.summary;
 const label=(id:string|null,model:string)=>route.graph.nodes.find(n=>n.id===id&&n.modelFullId===model)?.label;
 const rate=summary?.requests?Math.round(summary.succeeded/summary.requests*100):null;
 return <section className="rs-workspace">
 <div className="card rs-overview"><header className="rs-heading"><div><h2 className="card-title">Actividad de la ruta</h2><p className="field-hint">Consumo y resultados de las peticiones enrutadas.</p></div><select className="input rs-range" aria-label="Periodo" value={range} disabled={moreBusy} onChange={e=>setRange(e.target.value as RouteStatsRange)}><option value="today">Hoy (UTC)</option><option value="24h">Últimas 24 horas</option><option value="7d">Últimos 7 días</option><option value="30d">Últimos 30 días</option></select></header>
 {loading?<p className="field-hint" role="status">Cargando actividad…</p>:error?<div className="alert alert-error">{error} <button className="btn btn-secondary btn-sm" onClick={()=>setAttempt(n=>n+1)}>Reintentar</button></div>:<div className="rs-kpis">
 <div><span>Solicitudes</span><strong>{fmt.format(summary?.requests??0)}</strong><small>{fmt.format(summary?.succeeded??0)} correctas · {fmt.format(summary?.failed??0)} fallidas</small></div>
 <div><span>Tasa de éxito</span><strong className="rs-ok">{rate===null?'—':rate+'%'}</strong><small>{fmt.format(summary?.cancelled??0)} canceladas · {fmt.format(summary?.quotaRejected??0)} sin cuota</small></div>
 <div><span>Tokens totales <InfoTip text="Entrada, salida y razonamiento de todos los intentos registrados, incluidos los de respaldo."/></span><strong>{fmt.format(usage?.totals.totalTokens??0)}</strong><small>Consumo de la ruta</small></div>
 <div><span>Con failover</span><strong>{fmt.format(summary?.withFallback??0)}</strong><small>Solicitudes con alternativas</small></div>
 </div>}</div>
 <section className="card rs-detail"><div className="rs-tabs"><div><button className={'btn btn-ghost btn-sm '+(tab==='usage'?'rp-current':'')} aria-pressed={tab==='usage'} onClick={()=>setTab('usage')}>Consumo por modelo</button><button className={'btn btn-ghost btn-sm '+(tab==='executions'?'rp-current':'')} aria-pressed={tab==='executions'} onClick={()=>setTab('executions')}>Ejecuciones</button></div><span className="field-hint">{tab==='usage'?'Desglose por nodo y modelo':'Historial de solicitudes'}</span></div>
 {loading?<p className="field-hint">Cargando…</p>:error?<p className="field-hint rs-empty">Actividad no disponible.</p>:tab==='usage'?<div className="rs-model-list">{usage?.nodes.length?usage.nodes.map((node,i)=><article className="rs-usage-row" key={node.nodeId+'-'+node.modelFullId}>
 <Model id={node.modelFullId} label={label(node.nodeId,node.modelFullId)}/>
 <div className="rs-share"><div><strong className="mono">{fmt.format(node.totalTokens)} <small>tokens</small></strong><span>{node.tokenSharePct===null?'—':node.tokenSharePct.toFixed(1)+'%'}</span></div><div className="rs-bar"><i style={{width:Math.max(0,Math.min(100,node.tokenSharePct??0))+'%',background:['var(--accent)','var(--ok)','var(--warn)','var(--sub)'][i%4]}}/></div></div>
 <div className="rs-mini"><span>Intentos</span><strong>{fmt.format(node.usageRecords)}</strong></div><div className="rs-mini"><span>Errores</span><strong className={node.errorRecords?'rs-error':''}>{fmt.format(node.errorRecords)}</strong></div>
 <div className="rs-mini"><span>TTFT medio</span><strong className="mono">{node.avgTtftMs===null?'—':duration(node.avgTtftMs)}</strong></div><div className="rs-mini"><span>Velocidad</span><strong className="mono">{node.avgTokensPerSec===null?'—':node.avgTokensPerSec.toFixed(1)+' tok/s'}</strong></div>
 </article>):<p className="field-hint rs-empty">Aún no hay consumo registrado para este periodo.</p>}<p className="field-hint rs-foot"><InfoTip text="Los intentos incluyen fallbacks. Los registros de uso pueden ser más numerosos que las solicitudes finalizadas."/> El consumo incluye modelos intentados durante los fallbacks.</p></div>:
 <div className="rs-executions">{page?.executions.length?page.executions.map(ex=><article className="rs-execution" key={ex.id}><button type="button" className="rs-execution-row" onClick={()=>setExpanded(id=>id===ex.id?null:ex.id)} aria-expanded={expanded===ex.id}>
 <span className={'rs-status '+(ex.outcome==='ok'?'rs-ok':ex.outcome==='error'?'rs-error':'')}><i/>{outcomeLabel[ex.outcome]}</span><span className="rs-execution-model">{ex.resolvedModelFullId??'Sin modelo resuelto'}<small>{date(ex.createdAt)}</small></span><span className="mono rs-execution-hops">{ex.steps.length} {ex.steps.length===1?'salto':'saltos'}</span><span className="mono rs-execution-time">{duration(ex.durationMs)}</span><svg className={'rs-chevron '+(expanded===ex.id?'open':'')} viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m5 4 4 4-4 4"/></svg></button>
 {expanded===ex.id&&<div className="rs-timeline">{ex.steps.map((step,i)=><div className="rs-step" key={i}><span className={'rs-step-dot '+(step.errorCategory?'rs-error':step.status>=200&&step.status<300?'rs-ok':'')}>{i+1}</span><div><Model id={step.modelFullId} label={label(step.nodeId,step.modelFullId)}/>{step.matchedCondition&&<small className="field-hint rs-condition">↳ {conditions[step.matchedCondition]??step.matchedCondition}</small>}</div><span className={'meta-tag '+(step.errorCategory?'':'verified')}>{step.errorCategory?conditions[step.errorCategory]??step.errorCategory:'HTTP '+step.status}</span></div>)}</div>}
 </article>):<p className="field-hint rs-empty">Aún no hay ejecuciones registradas para este periodo.</p>}
 {moreError&&<p className="alert alert-error" role="alert">{moreError}</p>}{page?.nextBefore!==null&&page?.nextBefore!==undefined&&<button className="btn btn-secondary btn-sm rs-more" disabled={moreBusy} onClick={()=>void more()}>{moreBusy?'Cargando…':'Cargar más ejecuciones'}</button>}</div>}
 </section></section>
}
