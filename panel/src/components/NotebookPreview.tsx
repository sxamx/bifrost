import { useEffect, useRef, useState } from 'react';
import { InfoTip } from './InfoTip';

type Mode = 'off' | 'on_demand' | 'always';
type Note = { key: string; value: string };
type Notebook = { mode: Mode; allowReadAll: boolean; contextTokens: number; entries: Note[] };
const initial: Notebook = {mode:'off',allowReadAll:false,contextTokens:512,entries:[]};
const modes = [{id:'off',label:'Desactivada',desc:'El modelo no utiliza las notas.'},{id:'on_demand',label:'Bajo demanda',desc:'El modelo busca o guarda notas cuando las necesita, si admite herramientas.'},{id:'always',label:'Siempre disponible',desc:'Adjunta una selección de notas a cada solicitud.'}] as const;

export function NotebookPreview({id,onClose}:{id:string;onClose:()=>void}){
 const [budgetText,setBudgetText]=useState(String(initial.contextTokens)); const [saved,setSaved]=useState(initial); const [draft,setDraft]=useState(initial); const [revision,setRevision]=useState<number|null>(null); const [maxBytes,setMaxBytes]=useState(8192); const [busy,setBusy]=useState(false); const [error,setError]=useState<string|null>(null);
 useEffect(()=>{const previous=document.body.style.overflow;document.body.style.overflow='hidden';return()=>{document.body.style.overflow=previous}},[]);
 const mounted=useRef(true); const saving=useRef(false);
 const dialogRef=useRef<HTMLElement>(null);
 const closeRef=useRef(onClose);
 closeRef.current=onClose;
 useEffect(()=>{
   const dialog=dialogRef.current;
   if(!dialog)return;
   const previousFocus=document.activeElement instanceof HTMLElement?document.activeElement:null;
   const focusable=()=>Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')).filter(element=>element.getClientRects().length>0&&!element.closest('fieldset:disabled'));
   const focusFirst=()=> (focusable()[0]??dialog).focus();
   dialog.focus();
   const handleFocus=(event:FocusEvent)=>{if(event.target instanceof Node&&!dialog.contains(event.target))focusFirst();};
   const handleKey=(event:KeyboardEvent)=>{
     if(event.key==='Escape'){
       event.preventDefault();event.stopPropagation();
       if(!saving.current)closeRef.current();
       return;
     }
     if(event.key!=='Tab')return;
     const controls=focusable();const first=controls[0];const last=controls[controls.length-1];
     if(!first||!last){event.preventDefault();dialog.focus();return;}
     if(!controls.includes(document.activeElement as HTMLElement)||(event.shiftKey?document.activeElement===first:document.activeElement===last)){
       event.preventDefault();(event.shiftKey?last:first).focus();
     }
   };
   document.addEventListener('focusin',handleFocus);
   document.addEventListener('keydown',handleKey,true);
   return()=>{
     document.removeEventListener('focusin',handleFocus);
     document.removeEventListener('keydown',handleKey,true);
     if(previousFocus?.isConnected)previousFocus.focus();
   };
 },[]);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[]);
 const endpoint='/api/playground/chats/'+encodeURIComponent(id)+'/notebook';
 useEffect(()=>{
   const controller=new AbortController();
   fetch(endpoint,{credentials:'include',signal:controller.signal}).then(async response=>{
     if(!response.ok)throw Error('No se pudo cargar la memoria del chat.');
     return response.json();
   }).then(data=>{setSaved(data.notebook);setDraft(data.notebook);setBudgetText(String(data.notebook.contextTokens));setRevision(data.revision);setMaxBytes(data.maxBytes);}).catch(err=>{if(!controller.signal.aborted)setError(err.message)});
   return()=>controller.abort();
 },[endpoint]);
 const budget=Number(budgetText);
 const invalidBudget=draft.mode!=='off'&&(!/^\d+$/.test(budgetText)||!Number.isInteger(budget)||budget<64||budget>2048);
 const normalizedDraft={...draft,contextTokens:draft.mode==='off'||invalidBudget?draft.contextTokens:budget};
 const bytes=new TextEncoder().encode(JSON.stringify({...normalizedDraft,entries:normalizedDraft.entries.map(n=>({...n,key:n.key.trim()}))})).length;
 const dirty=JSON.stringify(saved)!==JSON.stringify(normalizedDraft)||invalidBudget;
 const invalid=draft.entries.length>128 || draft.entries.some(n=>!n.key.trim()||n.key.trim().length>80||!n.value.trim()||new TextEncoder().encode(n.value).length>2048)||new Set(draft.entries.map(n=>n.key.trim())).size!==draft.entries.length;
 const patch=(index:number,field:keyof Note,value:string)=>setDraft(p=>({...p,entries:p.entries.map((n,i)=>i===index?{...n,[field]:value}:n)}));
  const save=async()=>{
   if(revision===null||saving.current||invalid||invalidBudget||bytes>maxBytes)return;
   saving.current=true;
   setBusy(true);setError(null);
   try{
     const response=await fetch(endpoint,{method:'PUT',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({notebook:normalizedDraft,revision})});
     if(!response.ok)throw Error(response.status===409?'La memoria cambió en otra sesión. Cierra y vuelve a abrir para recargar.':response.status===413?'El bloc supera el límite permitido.':'No se pudo guardar la memoria.');
     if(mounted.current)onClose();
   }catch(err){if(mounted.current)setError(err instanceof Error?err.message:'No se pudo guardar.');}finally{saving.current=false;if(mounted.current)setBusy(false);}
 };
 return <><div className="modal-backdrop" onClick={()=>{if(!dirty&&!saving.current)onClose()}}><section className="pg-memory-dialog card" ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Memoria del chat" onClick={e=>e.stopPropagation()}><header className="pg-memory-head"><div><h2 className="card-title">Memoria del chat <InfoTip text="Bloc privado que se conserva entre mensajes de esta conversación."/></h2><p className="field-hint">Preferencias y datos que el modelo puede recordar en este chat.</p></div><button className="btn btn-secondary btn-sm pg-memory-icon-button" aria-label="Cerrar" disabled={busy} onClick={()=>{if(!saving.current)onClose()}}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></header>
 <fieldset className="pg-memory-body" disabled={busy}>{error&&<div className="alert alert-error" role="alert">{error}</div>}{revision===null?<p className="field-hint">{error?'Memoria no disponible.':'Cargando memoria…'}</p>:<><section><h3>Acceso del modelo</h3><div className="pg-memory-modes">{modes.map(mode=><button type="button" key={mode.id} className={'pg-memory-mode '+(draft.mode===mode.id?'selected':'')} onClick={()=>setDraft(p=>({...p,mode:mode.id}))}><span className="pg-memory-radio"/><span><strong>{mode.label}</strong><small>{mode.desc}</small></span></button>)}</div>
 {draft.mode!=='off'&&<div className="pg-memory-options"><label>Presupuesto de contexto <InfoTip text="Máximo de tokens de memoria que pueden incorporarse a la solicitud."/><input className="input" type="text" inputMode="numeric" aria-label="Presupuesto de contexto" aria-invalid={invalidBudget} value={budgetText} onChange={e=>setBudgetText(e.target.value)}/></label>{<label className="pg-memory-check"><input type="checkbox" checked={draft.allowReadAll} onChange={e=>setDraft(p=>({...p,allowReadAll:e.target.checked}))}/> Permitir lectura completa de notas</label>}</div>}</section>
 <section className="pg-memory-notes"><header><div><h3>Notas guardadas <span className="meta-tag">{draft.entries.length}</span></h3><p className="field-hint">{bytes.toLocaleString('es-ES')} / {maxBytes.toLocaleString('es-ES')} bytes</p></div><button className="btn btn-secondary btn-sm" onClick={()=>setDraft(p=>({...p,entries:[...p.entries,{key:'',value:''}]}))}>+ Añadir nota</button></header><div className="pg-memory-meter"><span style={{width:Math.min(100,bytes/maxBytes*100)+'%'}}/></div>
 {draft.entries.length===0&&<p className="field-hint">No hay notas guardadas.</p>}{draft.entries.map((note,i)=><div className="pg-memory-note" key={i}><div><input className="input" aria-label={'Nombre de nota '+(i+1)} placeholder="Nombre de la nota" value={note.key} onChange={e=>patch(i,'key',e.target.value)}/><button className="btn btn-secondary btn-sm pg-memory-icon-button" aria-label={'Eliminar nota '+(i+1)} onClick={()=>setDraft(p=>({...p,entries:p.entries.filter((_,j)=>i!==j)}))}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div><textarea className="input" aria-label={'Contenido de nota '+(i+1)} placeholder="Contenido que quieres recordar" rows={2} value={note.value} onChange={e=>patch(i,'value',e.target.value)}/></div>)}</section>
 <p className="pg-memory-privacy"><InfoTip text="La memoria queda fuera de los respaldos generales. Si se sustituye la cuenta administradora durante una importación, se elimina el bloc anterior."/> Las notas utilizadas pueden enviarse al proveedor seleccionado y a sus modelos alternativos.</p></>}</fieldset>
 <footer className="pg-memory-footer"><span className="field-hint" role="status">{bytes>maxBytes?'Límite de almacenamiento excedido':invalidBudget?'Introduce un entero entre 64 y 2048':invalid?'Completa las notas con nombres únicos':dirty?'Cambios sin guardar':'Cambios guardados'}</span><button className="btn btn-secondary" disabled={busy} onClick={()=>{if(!saving.current)onClose()}}>Cancelar</button><button className="btn btn-primary" disabled={revision===null||busy||!dirty||invalid||invalidBudget||bytes>maxBytes} onClick={()=>void save()}>{busy?'Guardando…':'Guardar'}</button></footer></section></div></>;
}
