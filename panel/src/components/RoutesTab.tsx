import { RouteStatistics } from './routes/RouteStatistics';
import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { copyTextToClipboard } from '../clipboard';
import { modelDeclaresImageInput } from '../utils/playgroundImages';
import { InfoTip } from './InfoTip';
import { ProviderLogo } from './ProviderLogo';
import type {
  CreateRoutingFlowInput,
  ProviderModelItem,
  RoutingEdgeCondition,
  RoutingFlow,
  RoutingFlowEdge,
  RoutingFlowNode,
  RoutingFlowSimulationOutcome,
  RoutingFlowSimulationResult,
} from '../types';
import { SearchPicker } from './routes/SearchPicker';
import { FlowList } from './routes/FlowList';

const conditionLabels: Record<RoutingEdgeCondition, string> = {
  on_rate_limit: 'Límite de cuota',
  on_modality_unsupported: 'Modalidad no soportada',
  on_other_error: 'Otro error',
  on_any_error: 'Cualquier error',
};
const conditionShort: Record<RoutingEdgeCondition, string> = {
  on_rate_limit: 'Cuota agotada',
  on_modality_unsupported: 'Modalidad no soportada',
  on_other_error: 'Otro error',
  on_any_error: 'Cualquier error',
};
const outcomes: Record<RoutingFlowSimulationOutcome, string> = {
  ok: 'Respuesta correcta',
  rate_limit: 'Límite de cuota (429)',
  modality_not_supported: 'Modalidad no soportada',
  other_error: 'Otro error',
};
const edgeColor = (condition: RoutingEdgeCondition) =>
  condition === 'on_rate_limit'
    ? 'var(--warn)'
    : condition === 'on_modality_unsupported'
      ? 'var(--accent)'
      : condition === 'on_other_error'
        ? 'var(--err)'
        : 'var(--sub)';
const uid = () => globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 12);
const NODE_W = 196,
  NODE_H = 104;

function Icon({ name, size = 15 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    plus: <path d="M12 5v14M5 12h14" />,
    link: (
      <>
        <path d="M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2" />
      </>
    ),
    play: <path d="m8 5 12 7-12 7Z" />,
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M5 19l3-3m8-8 3-3" />
      </>
    ),
    fit: <path d="M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6" />,
    minus: <path d="M5 12h14" />,
    check: <path d="m5 12 4 4L19 6" />,
    eye: (
      <>
        <path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Z" />
        <circle cx="12" cy="12" r="2.5" />
      </>
    ),
    copy: (
      <>
        <rect x="8" y="8" width="12" height="12" rx="2" />
        <path d="M15 4H6a2 2 0 0 0-2 2v9" />
      </>
    ),
    arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
    trash: (
      <>
        <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

const EMPTY_ROUTE: RoutingFlow = {
  id: '',
  slug: '',
  virtualModelId: '',
  name: '',
  description: null,
  enabled: false,
  entryNodeId: '',
  graph: { nodes: [], edges: [] },
  maxHops: 6,
  createdAt: 0,
  updatedAt: 0,
};
const isRoute = (model: ProviderModelItem) =>
  model.isVirtualRoute === true || model.fullId.toLowerCase().startsWith('route/');
const selectable = (model: ProviderModelItem) =>
  !isRoute(model) && model.active !== false && !model.disabledByAdmin &&
  (!model.modalities?.output?.length || model.modalities.output.some(modality => modality !== 'embedding' && modality !== 'embeddings'));
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'No se pudo completar la operación.';
const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Math.trunc(value) || 0));

export function RoutesTab({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const [data, setData] = useState<{ routes: RoutingFlow[]; models: ProviderModelItem[] } | null>(
    null,
  );
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError('');
    Promise.all([
      api.listRoutes(),
      api.getModels(),
      api.getProviders().catch(() => ({ providers: [] })),
    ])
      .then(([routes, models, providerResult]) => {
        const providerNames = new Map(
          providerResult.providers.map((provider) => [provider.id, provider.name]),
        );
        if (!cancelled)
          setData({
            routes,
            models: models.map((model) => ({
              ...model,
              providerName:
                model.providerName || providerNames.get(model.providerId) || model.providerId,
            })),
          });
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);
  if (!data)
    return (
      <>
        <header className="page-header">
          <div>
            <h1 className="page-title">Rutas</h1>
            <p className="page-subtitle">Configura el enrutamiento condicional entre modelos.</p>
          </div>
        </header>
        <section className="card" role={error ? 'alert' : 'status'}>
          {error ? (
            <>
              <p className="field-error">{error}</p>
              <button className="btn btn-secondary btn-sm" onClick={() => setAttempt((v) => v + 1)}>
                Reintentar
              </button>
            </>
          ) : (
            <p className="field-hint">Cargando rutas y modelos…</p>
          )}
        </section>
      </>
    );
  return (
    <RoutesWorkspace
      initialRoutes={data.routes}
      models={data.models}
      onDirtyChange={onDirtyChange}
    />
  );
}

function RoutesWorkspace({
  initialRoutes,
  models,
  onDirtyChange,
}: {
  initialRoutes: RoutingFlow[];
  models: ProviderModelItem[];
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [routes, setRoutes] = useState(initialRoutes);
  const [section, setSection] = useState<'flow' | 'stats'>('flow');
  const [draft, setDraft] = useState(initialRoutes[0] ?? EMPTY_ROUTE);
  const [selected, setSelected] = useState(initialRoutes[0]?.entryNodeId ?? '');
  const [pane, setPane] = useState<'node' | 'edge' | 'connect' | 'settings' | 'simulation'>('node');
  const [dirty, setDirty] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [operationError, setOperationError] = useState('');
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(650);
  const [view, setView] = useState<'graph' | 'list'>(() =>
    window.innerWidth <= 640 ? 'list' : 'graph',
  );
  const [nodeOutcomes, setNodeOutcomes] = useState<Record<string, RoutingFlowSimulationOutcome>>(
    {},
  );
  const simulationInFlight = useRef(false);
  const [simulation, setSimulation] = useState<RoutingFlowSimulationResult | null>(null);
  const [connection, setConnection] = useState({
    sourceNodeId: '',
    targetNodeId: '',
    condition: 'on_any_error' as RoutingEdgeCondition,
    priority: 0,
  });
  const [formError, setFormError] = useState('');
  const [confirmation, setConfirmation] = useState<{
    title: string;
    text: string;
    action: () => void;
    danger?: boolean;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    id: string;
    x: number;
    y: number;
    originX: number;
    originY: number;
    scale: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const copyTimeout = useRef<number | null>(null);
  const confirmationRef = useRef<HTMLElement | null>(null);
  const hasDraft = Boolean(draft.id);
  const savedRoute = routes.find((route) => route.id === draft.id);
  const isNew = hasDraft && !savedRoute;
  const pickerRoutes = isNew ? [...routes, draft] : routes;
  const availableModels = models.filter(selectable);
  const getModel = (id: string) => {
    const m = models.find((model) => model.fullId === id);
    return {
      name: m?.name || id.split('/').slice(1).join('/') || id,
      provider: m?.providerName || m?.providerId || id.split('/')[0] || 'Proveedor desconocido',
      logoSlug: m?.logoSlug || m?.providerId || '',
      vision: modelDeclaresImageInput(m),
      available: m?.available,
      detected: Boolean(m),
      disabled: m?.active === false || Boolean(m?.disabledByAdmin),
    };
  };
  const labelOf = (node: RoutingFlowNode) => node.label?.trim() || getModel(node.modelFullId).name;
  const { nodes, edges } = draft.graph;
  const node = nodes.find((n) => n.id === selected);
  const edge = edges.find((e) => e.id === selected);
  const isEntry = node?.id === draft.entryNodeId;
  const offsetX = drag.current?.offsetX ?? Math.min(0, ...nodes.map((n) => n.position.x - 28));
  const offsetY = drag.current?.offsetY ?? Math.min(0, ...nodes.map((n) => n.position.y - 42));
  const canvasW = Math.max(660, ...nodes.map((n) => n.position.x - offsetX + NODE_W + 32));
  const canvasH = Math.max(406, ...nodes.map((n) => n.position.y - offsetY + NODE_H + 30));
  const scale = drag.current?.scale ?? Math.max(0.72, Math.min(1, (width - 4) / canvasW)) * zoom;
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, [view, hasDraft]);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 640px)');
    const onChange = (event: MediaQueryListEvent) => setView(event.matches ? 'list' : 'graph');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (!confirmation) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const buttons = confirmationRef.current?.querySelectorAll<HTMLButtonElement>('button');
    buttons?.[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirmation(null);
      }
      if (event.key === 'Tab' && buttons?.length) {
        const first = buttons[0],
          last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [confirmation]);
  useEffect(
    () => () => {
      if (copyTimeout.current !== null) window.clearTimeout(copyTimeout.current);
    },
    [],
  );
  const update = (value: RoutingFlow) => {
    if (busy) return;
    setDraft(value);
    setDirty(true);
    setFeedback('');
    setOperationError('');
    setSimulation(null);
  };
  const updateNode = (patch: Partial<RoutingFlowNode>) => {
    if (node)
      update({
        ...draft,
        graph: {
          ...draft.graph,
          nodes: nodes.map((n) => (n.id === node.id ? { ...n, ...patch } : n)),
        },
      });
  };
  const revealInspector = () => {
    if (window.innerWidth <= 1150)
      requestAnimationFrame(() =>
        document.querySelector('.rp-inspector')?.scrollIntoView({
          block: 'start',
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
            ? 'auto'
            : 'smooth',
        }),
      );
  };
  const pickNode = (id: string) => {
    setSelected(id);
    setPane('node');
    setFormError('');
    revealInspector();
  };
  const pickEdge = (id: string) => {
    setSelected(id);
    setPane('edge');
    setFormError('');
    revealInspector();
  };
  const resetDraft = (r: RoutingFlow) => {
    setDraft(r);
    setDirty(false);
    setSimulation(null);
    setNodeOutcomes({});
    setSelected(r.entryNodeId);
    setPane('node');
    setFeedback('');
    setOperationError('');
    setFormError('');
  };
  const confirmDiscard = (action: () => void) => {
    if (dirty)
      setConfirmation({
        title: 'Descartar cambios',
        text: 'Hay cambios sin guardar en esta ruta. ¿Quieres descartarlos?',
        action,
      });
    else action();
  };
  const selectRoute = (id: string) => {
    if (busy || id === draft.id) return;
    const r = routes.find((x) => x.id === id);
    if (r) confirmDiscard(() => resetDraft(r));
  };
  const createRoute = () => {
    if (busy || availableModels.length === 0) return;
    confirmDiscard(() => {
      const id = uid();
      const n: RoutingFlowNode = {
        id: uid(),
        modelFullId: availableModels[0].fullId,
        label: 'Modelo principal',
        position: { x: 28, y: 159 },
      };
      const slug = 'ruta-' + id.slice(0, 6);
      resetDraft({
        ...EMPTY_ROUTE,
        id,
        slug,
        virtualModelId: 'route/' + slug,
        name: 'Nueva ruta',
        entryNodeId: n.id,
        graph: { nodes: [n], edges: [] },
      });
      setSection('flow');
      setDirty(true);
      setPane('settings');
      revealInspector();
    });
  };
  const save = async () => {
    if (busy || !hasDraft || !dirty) return;
    const name = draft.name.trim(),
      slug = draft.slug.trim().toLowerCase();
    if (!name || name.length > 100 || !/^[a-z0-9][a-z0-9-]{1,47}$/.test(slug)) {
      setFormError(
        'Introduce un nombre válido y un ID de 2 a 48 caracteres (letras minúsculas, números y guiones).',
      );
      setPane('settings');
      revealInspector();
      return;
    }
    if (draft.description && draft.description.trim().length > 500) {
      setFormError('La descripción no puede superar los 500 caracteres.');
      setPane('settings');
      return;
    }
    if (routes.some((r) => r.id !== draft.id && r.slug === slug)) {
      setFormError('Ya existe una ruta con ese ID.');
      setPane('settings');
      return;
    }
    const input: CreateRoutingFlowInput = {
      name,
      slug,
      description: draft.description,
      enabled: draft.enabled,
      entryNodeId: draft.entryNodeId,
      maxHops: draft.maxHops,
      graph: draft.graph,
    };
    setBusy(true);
    setFeedback('');
    setOperationError('');
    setFormError('');
    try {
      const saved = isNew ? await api.createRoute(input) : await api.updateRoute(draft.id, input);
      setRoutes((prev) =>
        isNew ? [saved, ...prev] : prev.map((r) => (r.id === saved.id ? saved : r)),
      );
      setDraft(saved);
      setDirty(false);
      setFeedback('Ruta guardada correctamente.');
      setSimulation(null);
    } catch (error) {
      setOperationError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const deleteRoute = () => {
    if (!hasDraft || busy) return;
    setConfirmation({
      title: isNew ? 'Descartar nueva ruta' : 'Eliminar ruta',
      text: isNew
        ? 'Se descartará esta ruta sin guardar.'
        : `Se eliminará «${draft.name}» y el permiso a su modelo virtual en las cuentas que lo tengan asignado. Esta acción no se puede deshacer.`,
      danger: true,
      action: () => {
        void (async () => {
          setBusy(true);
          setOperationError('');
          try {
            if (!isNew) await api.deleteRoute(draft.id);
            const rest = routes.filter((r) => r.id !== draft.id);
            setRoutes(rest);
            resetDraft(rest[0] ?? EMPTY_ROUTE);
            setFeedback(isNew ? 'Ruta descartada.' : 'Ruta eliminada.');
          } catch (error) {
            setOperationError(errorMessage(error));
          } finally {
            setBusy(false);
          }
        })();
      },
    });
  };
  const addNode = () => {
    if (busy || nodes.length >= 24 || availableModels.length === 0) return;
    const candidate =
      availableModels.find((m) => !nodes.some((n) => n.modelFullId === m.fullId)) ??
      availableModels[0];
    const n: RoutingFlowNode = {
      id: uid(),
      modelFullId: candidate.fullId,
      label: 'Modelo alternativo',
      position: {
        x: 420,
        y: Math.min(
          10000,
          Math.max(67, ...nodes.filter((n) => n.position.x > 200).map((n) => n.position.y + 130)),
        ),
      },
    };
    update({ ...draft, graph: { ...draft.graph, nodes: [...nodes, n] } });
    pickNode(n.id);
  };
  const removeNode = () => {
    if (!node || isEntry || busy) return;
    setConfirmation({
      title: 'Eliminar modelo',
      text: `¿Eliminar «${labelOf(node)}» y sus conexiones de esta ruta?`,
      danger: true,
      action: () => {
        update({
          ...draft,
          graph: {
            nodes: nodes.filter((n) => n.id !== node.id),
            edges: edges.filter((e) => e.sourceNodeId !== node.id && e.targetNodeId !== node.id),
          },
        });
        pickNode(draft.entryNodeId);
      },
    });
  };
  const startConnect = () => {
    if (busy || edges.length >= 64) return;
    const sourceNodeId = node?.id ?? draft.entryNodeId;
    setConnection({
      sourceNodeId,
      targetNodeId: nodes.find((n) => n.id !== sourceNodeId)?.id ?? '',
      condition: 'on_any_error',
      priority: 0,
    });
    setPane('connect');
    setFormError('');
    revealInspector();
  };
  const connect = () => {
    if (busy || edges.length >= 64) return;
    if (!connection.targetNodeId || connection.sourceNodeId === connection.targetNodeId) {
      setFormError('Selecciona dos modelos distintos.');
      return;
    }
    const visited = new Set<string>();
    const reaches = (id: string): boolean => {
      if (id === connection.sourceNodeId) return true;
      if (visited.has(id)) return false;
      visited.add(id);
      return edges.some((e) => e.sourceNodeId === id && reaches(e.targetNodeId));
    };
    if (reaches(connection.targetNodeId)) {
      setFormError('Esta conexión crearía un ciclo.');
      return;
    }
    if (
      edges.some(
        (e) =>
          e.sourceNodeId === connection.sourceNodeId &&
          e.targetNodeId === connection.targetNodeId &&
          e.condition === connection.condition,
      )
    ) {
      setFormError('Esta conexión ya existe.');
      return;
    }
    const e = { ...connection, id: uid() };
    update({ ...draft, graph: { ...draft.graph, edges: [...edges, e] } });
    pickEdge(e.id);
  };
  const updateEdge = (patch: Partial<RoutingFlowEdge>) => {
    if (!edge) return;
    const next = { ...edge, ...patch };
    if (
      edges.some(
        (e) =>
          e.id !== edge.id &&
          e.sourceNodeId === next.sourceNodeId &&
          e.targetNodeId === next.targetNodeId &&
          e.condition === next.condition,
      )
    ) {
      setFormError('Esta conexión ya existe.');
      return;
    }
    setFormError('');
    update({
      ...draft,
      graph: { ...draft.graph, edges: edges.map((e) => (e.id === edge.id ? next : e)) },
    });
  };
  const runSimulation = async () => {
    if (busy || simulationInFlight.current || dirty || isNew || !hasDraft) return;
    simulationInFlight.current = true;
    setBusy(true);
    setOperationError('');
    setSimulation(null);
    const outcomesForNodes = Object.fromEntries(
      nodes.map((n) => [n.id, nodeOutcomes[n.id] ?? 'ok']),
    );
    try {
      setSimulation(await api.simulateRoute(draft.id, outcomesForNodes));
    } catch (error) {
      setOperationError(errorMessage(error));
    } finally {
      simulationInFlight.current = false;
      setBusy(false);
    }
  };
  const changeNodeOutcome = (nodeId: string, outcome: RoutingFlowSimulationOutcome) => {
    if (busy || simulationInFlight.current) return;
    setNodeOutcomes((previous) => ({ ...previous, [nodeId]: outcome }));
    setSimulation(null);
  };
  const copy = async () => {
    if (!(await copyTextToClipboard('route/' + draft.slug))) {
      setOperationError('No se pudo copiar el ID.');
      return;
    }
    setCopied(true);
    if (copyTimeout.current !== null) window.clearTimeout(copyTimeout.current);
    copyTimeout.current = window.setTimeout(() => setCopied(false), 1500);
  };
  const dragStart = (event: React.PointerEvent, id: string) => {
    if (busy || event.pointerType === 'touch' || event.button !== 0) return;
    const n = nodes.find((n) => n.id === id);
    if (!n) return;
    drag.current = {
      id,
      x: event.clientX,
      y: event.clientY,
      originX: n.position.x,
      originY: n.position.y,
      scale,
      offsetX,
      offsetY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const dragMove = (event: React.PointerEvent) => {
    const d = drag.current;
    if (!d || busy) return;
    const x = d.originX + (event.clientX - d.x) / d.scale,
      y = d.originY + (event.clientY - d.y) / d.scale;
    if (Math.abs(event.clientX - d.x) + Math.abs(event.clientY - d.y) < 5) return;
    setDraft((prev) => ({
      ...prev,
      graph: {
        ...prev.graph,
        nodes: prev.graph.nodes.map((n) =>
          n.id === d.id
            ? {
                ...n,
                position: {
                  x: clamp(x, Math.max(-10000, d.offsetX + 28), 10000),
                  y: clamp(y, Math.max(-10000, d.offsetY + 42), 10000),
                },
              }
            : n,
        ),
      },
    }));
    setDirty(true);
    setSimulation(null);
  };
  const finishDrag = () => {
    if (!drag.current) return;
    drag.current = null;
    setDraft(prev => ({ ...prev }));
  };
  const edgeOffset = (edge: RoutingFlowEdge) => {
    const siblings = edges.filter(
      (e) => e.sourceNodeId === edge.sourceNodeId && e.targetNodeId === edge.targetNodeId,
    );
    return (siblings.findIndex((e) => e.id === edge.id) - (siblings.length - 1) / 2) * 56;
  };
  const nodeOptions = (exclude?: string) =>
    nodes
      .filter((n) => n.id !== exclude)
      .map((n) => (
        <option key={n.id} value={n.id}>
          {labelOf(n)}
        </option>
      ));
  const conditionOptions = Object.entries(conditionLabels).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
  const simulationSteps = simulation?.steps.map((step) => ({
    nodeId: step.nodeId,
    result: step.result,
    edgeId: step.matchedEdgeId ?? undefined,
  }));
  const confirmationModal = confirmation && (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rp-confirm-title"
      onClick={() => setConfirmation(null)}
    >
      <section ref={confirmationRef} className="modal-card" onClick={(e) => e.stopPropagation()}>
        <h2 id="rp-confirm-title" className="card-title">
          {confirmation.title}
        </h2>
        <p className="field-hint">{confirmation.text}</p>
        <div className="modal-actions">
          <button className="btn btn-secondary" onClick={() => setConfirmation(null)}>
            Cancelar
          </button>
          <button
            className={`btn ${confirmation.danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={() => {
              const action = confirmation.action;
              setConfirmation(null);
              action();
            }}
          >
            {confirmation.danger ? 'Eliminar' : 'Descartar'}
          </button>
        </div>
      </section>
    </div>
  );
  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Rutas</h1>
          <p className="page-subtitle">
            Define cómo Bifrost cambia de modelo ante errores, cuotas agotadas o modalidades no
            compatibles.
          </p>
        </div>
        <button
          className="btn btn-primary"
          onClick={createRoute}
          disabled={busy || availableModels.length === 0}
        >
          <Icon name="plus" />
          Nueva ruta
        </button>
      </header>
      {operationError && (
        <div className="alert alert-error" role="alert">
          {operationError}
        </div>
      )}
      {feedback && (
        <div role="status" className="rp-feedback">
          {feedback}
        </div>
      )}
      {!hasDraft ? (
        <section className="card rp-empty">
          <h2 className="card-title">Aún no hay rutas</h2>
          <p className="field-hint">
            {availableModels.length
              ? 'Crea una ruta para elegir un modelo de entrada y configurar sus alternativas.'
              : 'Instala y sincroniza al menos un modelo activo para poder crear una ruta.'}
          </p>
          <button
            className="btn btn-primary btn-sm"
            onClick={createRoute}
            disabled={!availableModels.length}
          >
            <Icon name="plus" />
            Nueva ruta
          </button>
        </section>
      ) : (
        <fieldset className="rp-workspace-fieldset" disabled={busy} aria-busy={busy}>
          <section className="card rp-route-bar">
            <div className="rp-route-picker">
              <label className="field-label" htmlFor="rp-route">
                Ruta
              </label>
              <SearchPicker
                id="rp-route"
                label="Ruta"
                type="routes"
                value={draft.id}
                options={pickerRoutes.map((r) => {
                  const current = r.id === draft.id ? draft : r;
                  return {
                    id: r.id,
                    name: current.name,
                    detail: `route/${current.slug}`,
                    state: current.enabled,
                  };
                })}
                onChange={selectRoute}
              />
            </div>
            <div className="rp-route-identity">
              <div className="rp-id-line">
                <code className="mono">route/{draft.slug}</code>
                <button
                  className="btn btn-ghost rp-icon-btn"
                  aria-label="Copiar ID de modelo"
                  onClick={copy}
                >
                  <Icon name={copied ? 'check' : 'copy'} />
                </button>
                <span className={`status-badge ${draft.enabled ? 'active' : 'offline'}`}>
                  <span className={`status-dot ${draft.enabled ? 'ok' : ''}`} />
                  {draft.enabled ? 'Activa' : 'Desactivada'}
                </span>
              </div>
              <span className="field-hint">Modelo virtual compatible con la API OpenAI</span>
            </div>
            <div className="rp-route-actions">
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setSection('flow');
                  setPane('settings');
                  setFormError('');
                  revealInspector();
                }}
              >
                <Icon name="settings" />
                Configurar
              </button>
              <button className="btn btn-primary btn-sm" onClick={save} disabled={!dirty || busy}>
                <Icon name="check" />
                {busy ? 'Guardando…' : 'Guardar cambios'}
              </button>
            </div>
          </section>
          <div className="rs-route-tabs" aria-label="Vista de ruta">
            <button
              className={`btn btn-ghost btn-sm ${section === 'flow' ? 'rp-current' : ''}`}
              aria-pressed={section === 'flow'}
              onClick={() => setSection('flow')}
            >
              Flujo
            </button>
            <button
              className={`btn btn-ghost btn-sm ${section === 'stats' ? 'rp-current' : ''}`}
              aria-pressed={section === 'stats'}
              disabled={isNew}
              onClick={() => setSection('stats')}
            >
              Estadísticas
            </button>
          </div>
          {section === 'stats' && savedRoute && <RouteStatistics key={savedRoute.id} route={savedRoute} />}
          <div className="rp-workspace" style={section === 'stats' && !isNew ? { display: 'none' } : undefined}>
            <section className="card rp-editor">
              <div className="rp-editor-header">
                <div>
                  <h2 className="card-title">Flujo de enrutamiento</h2>
                  <p className="field-hint">
                    {nodes.length} {nodes.length === 1 ? 'modelo' : 'modelos'} · {edges.length}{' '}
                    {edges.length === 1 ? 'conexión' : 'conexiones'} · máximo {draft.maxHops}{' '}
                    {draft.maxHops === 1 ? 'salto' : 'saltos'}{' '}
                    <InfoTip
                      text="Cada modelo que se intenta cuenta como un salto, incluido el primero."
                      label="Información de saltos"
                    />
                  </p>
                </div>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setPane('simulation');
                    setSimulation(null);
                    revealInspector();
                  }}
                >
                  <Icon name="play" />
                  Simular
                </button>
              </div>
              <div className="rp-tools">
                <div className="rp-tools-group">
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={addNode}
                    disabled={nodes.length >= 24 || availableModels.length === 0}
                  >
                    <Icon name="plus" />
                    Añadir modelo
                  </button>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={startConnect}
                    disabled={nodes.length < 2 || edges.length >= 64}
                  >
                    <Icon name="link" />
                    Conectar
                  </button>
                </div>
                <div className="rp-tools-group">
                  <button
                    className={`btn btn-ghost btn-sm ${view === 'graph' ? 'rp-current' : ''}`}
                    aria-pressed={view === 'graph'}
                    onClick={() => setView('graph')}
                  >
                    Grafo
                  </button>
                  <button
                    className={`btn btn-ghost btn-sm ${view === 'list' ? 'rp-current' : ''}`}
                    aria-pressed={view === 'list'}
                    onClick={() => setView('list')}
                  >
                    Lista
                  </button>
                </div>
              </div>
              {view === 'graph' ? (
                <div
                  className="rp-canvas"
                  style={{ '--rp-canvas-height': Math.min(540, canvasH * zoom) + 'px' } as React.CSSProperties}
                  ref={viewport}
                  aria-label="Grafo de rutas condicionales, desplazable horizontalmente"
                >
                  <div
                    className="rp-canvas-size"
                    style={{ width: canvasW * scale, height: canvasH * scale }}
                  >
                    <div
                      className="rp-canvas-content"
                      style={{ width: canvasW, height: canvasH, transform: `scale(${scale})` }}
                    >
                      <svg className="rp-edges" width={canvasW} height={canvasH} aria-hidden="true">
                        <defs>
                          {Object.keys(conditionLabels).map((c) => (
                            <marker
                              key={c}
                              id={`arrow-${c}`}
                              markerWidth="6"
                              markerHeight="6"
                              refX="5"
                              refY="3"
                              orient="auto"
                            >
                              <path d="M0 0L6 3L0 6Z" fill={edgeColor(c as RoutingEdgeCondition)} />
                            </marker>
                          ))}
                        </defs>
                        {edges.map((e) => {
                          const a = nodes.find((n) => n.id === e.sourceNodeId)!,
                            b = nodes.find((n) => n.id === e.targetNodeId)!;
                          const sx = a.position.x - offsetX + NODE_W,
                            sy = a.position.y - offsetY + NODE_H / 2,
                            tx = b.position.x - offsetX,
                            ty = b.position.y - offsetY + NODE_H / 2;
                          const mid = (sx + tx) / 2,
                            offset = edgeOffset(e);
                          const highlighted = simulation?.steps.some(
                            (s) => s.matchedEdgeId === e.id,
                          );
                          return (
                            <path
                              key={e.id}
                              d={`M${sx} ${sy} C${mid} ${sy + offset},${mid} ${ty + offset},${tx - 7} ${ty}`}
                              fill="none"
                              stroke={edgeColor(e.condition)}
                              strokeWidth={highlighted || selected === e.id ? 2.3 : 1.4}
                              strokeOpacity={simulation && !highlighted ? 0.35 : 0.9}
                              markerEnd={`url(#arrow-${e.condition})`}
                            />
                          );
                        })}
                      </svg>
                      {edges.map((e) => {
                        const a = nodes.find((n) => n.id === e.sourceNodeId)!,
                          b = nodes.find((n) => n.id === e.targetNodeId)!;
                        const left = (a.position.x + NODE_W + b.position.x) / 2 - offsetX,
                          top =
                            (a.position.y + b.position.y) / 2 -
                            offsetY +
                            NODE_H / 2 +
                            edgeOffset(e) * 0.75;
                        return (
                          <button
                            key={e.id}
                            className={`rp-edge-label ${selected === e.id ? 'selected' : ''}`}
                            style={
                              {
                                left,
                                top,
                                '--edge-color': edgeColor(e.condition),
                              } as React.CSSProperties
                            }
                            onClick={() => pickEdge(e.id)}
                            aria-label={`Conexión: ${conditionLabels[e.condition]} hacia ${labelOf(b)}`}
                          >
                            <span className="rp-edge-dot" />
                            {conditionShort[e.condition]}
                          </button>
                        );
                      })}
                      {nodes.map((n) => {
                        const m = getModel(n.modelFullId),
                          step = simulation?.steps.find((s) => s.nodeId === n.id);
                        return (
                          <button
                            key={n.id}
                            className={`rp-node ${selected === n.id && pane === 'node' ? 'selected' : ''} ${step?.result === 'ok' ? 'resolved' : ''}`}
                            style={{
                              left: n.position.x - offsetX,
                              top: n.position.y - offsetY,
                              width: NODE_W,
                              height: NODE_H,
                            }}
                            onClick={() => pickNode(n.id)}
                            onPointerDown={(e) => dragStart(e, n.id)}
                            onPointerMove={dragMove}
                            onPointerUp={finishDrag}
                            onPointerCancel={finishDrag}
                            aria-label={`Modelo ${labelOf(n)}: ${m.name}`}
                          >
                            <span className="rp-node-top">
                              <span className="rp-node-label">{labelOf(n)}</span>
                              {n.id === draft.entryNodeId ? (
                                <span className="rp-entry-tag">Entrada</span>
                              ) : (
                                <span className="rp-grip">⠿</span>
                              )}
                            </span>
                            <span className="rp-node-main">
                              <ProviderLogo slug={m.logoSlug} name={m.provider} size={31} />
                              <span className="rp-model-text">
                                <strong>{m.name}</strong>
                                <span>{m.provider}</span>
                              </span>
                            </span>
                            <span className="rp-node-foot">
                              <span className="rp-capability">
                                {m.vision ? (
                                  <>
                                    <Icon name="eye" size={12} />
                                    Visión
                                  </>
                                ) : (
                                  'Solo texto'
                                )}
                              </span>
                              {step ? (
                                <span
                                  className={`rp-step-state ${step.result === 'ok' ? 'ok' : 'warn'}`}
                                >
                                  {step.result === 'ok' ? 'Resuelto' : 'Error'}
                                </span>
                              ) : (
                                <span className="rp-node-ready">
                                  <span
                                    className={`status-dot ${m.available === true && !m.disabled ? 'ok' : ''}`}
                                  />
                                  {!m.detected
                                    ? 'No detectado'
                                    : m.disabled
                                      ? 'Deshabilitado'
                                      : m.available === true
                                        ? 'Disponible'
                                        : m.available === false
                                          ? 'Sin disponibilidad'
                                          : 'Activo'}
                                </span>
                              )}
                            </span>
                            {n.id !== draft.entryNodeId && <span className="rp-port rp-port-in" />}
                            <span className="rp-port rp-port-out" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ) : (
                <FlowList
                  nodes={nodes}
                  edges={edges}
                  entryId={draft.entryNodeId}
                  selected={selected}
                  selectedType={pane}
                  steps={simulationSteps}
                  getModel={getModel}
                  labelOf={labelOf}
                  conditionLabels={conditionLabels}
                  edgeColor={edgeColor}
                  onNode={pickNode}
                  onEdge={pickEdge}
                />
              )}
              <div className="rp-canvas-footer">
                <span className="rp-legend">
                  <span>
                    <i style={{ background: 'var(--accent)' }} />
                    Modalidad
                  </span>
                  <span>
                    <i style={{ background: 'var(--warn)' }} />
                    Cuota
                  </span>
                  <span>
                    <i style={{ background: 'var(--sub)' }} />
                    Otros errores
                  </span>
                </span>
                {view === 'graph' && (
                  <div className="rp-zoom">
                    <button
                      className="btn btn-ghost rp-icon-btn"
                      aria-label="Reducir zoom"
                      onClick={() => setZoom((z) => Math.max(0.7, z - 0.1))}
                    >
                      <Icon name="minus" />
                    </button>
                    <span className="mono">{Math.round(scale * 100)}%</span>
                    <button
                      className="btn btn-ghost rp-icon-btn"
                      aria-label="Aumentar zoom"
                      onClick={() => setZoom((z) => Math.min(1.5, z + 0.1))}
                    >
                      <Icon name="plus" />
                    </button>
                    <button
                      className="btn btn-ghost rp-icon-btn"
                      aria-label="Ajustar grafo"
                      onClick={() => {
                        setZoom(1);
                        viewport.current?.scrollTo(0, 0);
                      }}
                    >
                      <Icon name="fit" />
                    </button>
                  </div>
                )}
              </div>
            </section>
            <aside className="card rp-inspector">
              <div className="rp-inspector-head">
                <span className="rp-inspector-kicker">
                  {pane === 'node'
                    ? 'Modelo'
                    : pane === 'edge'
                      ? 'Conexión'
                      : pane === 'connect'
                        ? 'Nueva conexión'
                        : pane === 'settings'
                          ? 'Ruta'
                          : 'Simulador'}
                </span>
                <h2 className="card-title">
                  {pane === 'node' && node
                    ? labelOf(node)
                    : pane === 'edge'
                      ? 'Editar condición'
                      : pane === 'connect'
                        ? 'Conectar modelos'
                        : pane === 'settings'
                          ? 'Configuración'
                          : 'Simular recorrido'}
                </h2>
                <p className="field-hint">
                  {pane === 'node'
                    ? 'Selecciona un modelo o una conexión del grafo.'
                    : pane === 'simulation'
                      ? 'Prueba el failover sin realizar peticiones reales.'
                      : pane === 'connect'
                        ? 'Define cuándo se cambia al modelo alternativo.'
                        : 'Los cambios se guardan al finalizar.'}
                </p>
              </div>
              {pane === 'node' && node && (
                <div className="rp-inspector-body">
                  <div className="field">
                    <label className="field-label" htmlFor="rp-label">
                      Nombre en el flujo
                    </label>
                    <input
                      id="rp-label"
                      className="input"
                      maxLength={100}
                      value={node.label ?? ''}
                      onChange={(e) => updateNode({ label: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-model">
                      Modelo
                    </label>
                    <SearchPicker
                      id="rp-model"
                      label="Modelo"
                      type="models"
                      value={node.modelFullId}
                      options={[
                        ...availableModels,
                        ...(availableModels.some((m) => m.fullId === node.modelFullId)
                          ? []
                          : [
                              {
                                fullId: node.modelFullId,
                                name: getModel(node.modelFullId).name,
                                providerName: getModel(node.modelFullId).provider,
                                providerId: node.modelFullId.split('/')[0],
                                modalities: undefined,
                              },
                            ]),
                      ].map((m) => ({
                        id: m.fullId,
                        name: m.name,
                        detail: m.fullId,
                        group: m.providerName || m.providerId,
                        groupId: m.providerId,
                        modalities: m.modalities?.input ?? [],
                      }))}
                      onChange={(modelFullId) => updateNode({ modelFullId })}
                    />
                    <span className="field-hint mono rp-wrap">{node.modelFullId}</span>
                  </div>
                  <div className="rp-entry-row">
                    {isEntry ? (
                      <span className="meta-tag accent">Punto de entrada</span>
                    ) : (
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => update({ ...draft, entryNodeId: node.id })}
                      >
                        Usar como entrada
                      </button>
                    )}
                    <InfoTip text="Cada petición empieza en el modelo de entrada. Las conexiones solo se activan si se produce el error seleccionado." />
                  </div>
                  <div className="rp-inspector-divider" />
                  <div className="rp-section-title">
                    <strong>Si falla este modelo</strong>
                    <span className="mono">
                      {edges.filter((e) => e.sourceNodeId === node.id).length}
                    </span>
                  </div>
                  {edges
                    .filter((e) => e.sourceNodeId === node.id)
                    .map((e) => {
                      const target = nodes.find((n) => n.id === e.targetNodeId)!;
                      return (
                        <button key={e.id} className="rp-rule" onClick={() => pickEdge(e.id)}>
                          <span
                            className="rp-rule-dot"
                            style={{ background: edgeColor(e.condition) }}
                          />
                          <span>
                            <strong>{conditionLabels[e.condition]}</strong>
                            <small>{getModel(target.modelFullId).name}</small>
                          </span>
                          <Icon name="arrow" />
                        </button>
                      );
                    })}
                  {!edges.some((e) => e.sourceNodeId === node.id) && (
                    <p className="field-hint">No hay modelos alternativos configurados.</p>
                  )}
                  <button
                    className="btn btn-secondary btn-sm rp-wide"
                    onClick={startConnect}
                    disabled={nodes.length < 2 || edges.length >= 64}
                  >
                    <Icon name="plus" />
                    Añadir condición
                  </button>
                  {!isEntry && (
                    <button className="btn btn-ghost rp-remove" onClick={removeNode}>
                      <Icon name="trash" />
                      Eliminar modelo
                    </button>
                  )}
                </div>
              )}
              {pane === 'edge' && edge && (
                <div className="rp-inspector-body">
                  <div className="field">
                    <label className="field-label">Origen</label>
                    <div className="rp-readonly">
                      {labelOf(nodes.find((n) => n.id === edge.sourceNodeId)!)}
                    </div>
                  </div>
                  <div className="field">
                    <label className="field-label">Destino</label>
                    <div className="rp-readonly">
                      {labelOf(nodes.find((n) => n.id === edge.targetNodeId)!)}
                    </div>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-condition">
                      Condición
                    </label>
                    <select
                      className="input"
                      id="rp-condition"
                      value={edge.condition}
                      onChange={(e) =>
                        updateEdge({ condition: e.target.value as RoutingEdgeCondition })
                      }
                    >
                      {conditionOptions}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-priority">
                      Prioridad{' '}
                      <InfoTip text="Dentro de la misma condición, un valor menor se evalúa primero." />
                    </label>
                    <input
                      id="rp-priority"
                      className="input mono"
                      type="number"
                      min="0"
                      max="1000"
                      value={edge.priority}
                      onChange={(e) =>
                        updateEdge({ priority: clamp(Number(e.target.value), 0, 1000) })
                      }
                    />
                  </div>
                  <button
                    className="btn btn-ghost rp-remove"
                    onClick={() => {
                      update({
                        ...draft,
                        graph: { ...draft.graph, edges: edges.filter((e) => e.id !== edge.id) },
                      });
                      pickNode(edge.sourceNodeId);
                    }}
                  >
                    <Icon name="trash" />
                    Eliminar conexión
                  </button>
                  {formError && (
                    <span className="field-error" role="alert">
                      {formError}
                    </span>
                  )}
                </div>
              )}
              {pane === 'connect' && (
                <div className="rp-inspector-body">
                  <div className="field">
                    <label className="field-label" htmlFor="rp-from">
                      Desde
                    </label>
                    <select
                      id="rp-from"
                      className="input"
                      value={connection.sourceNodeId}
                      onChange={(e) =>
                        setConnection({
                          ...connection,
                          sourceNodeId: e.target.value,
                          targetNodeId: nodes.find((n) => n.id !== e.target.value)?.id ?? '',
                        })
                      }
                    >
                      {nodeOptions()}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-to">
                      Hacia
                    </label>
                    <select
                      id="rp-to"
                      className="input"
                      value={connection.targetNodeId}
                      onChange={(e) =>
                        setConnection({ ...connection, targetNodeId: e.target.value })
                      }
                    >
                      {nodeOptions(connection.sourceNodeId)}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-when">
                      Cuando ocurra
                    </label>
                    <select
                      id="rp-when"
                      className="input"
                      value={connection.condition}
                      onChange={(e) =>
                        setConnection({
                          ...connection,
                          condition: e.target.value as RoutingEdgeCondition,
                        })
                      }
                    >
                      {conditionOptions}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-order">
                      Prioridad
                    </label>
                    <input
                      id="rp-order"
                      className="input mono"
                      type="number"
                      min="0"
                      max="1000"
                      value={connection.priority}
                      onChange={(e) =>
                        setConnection({
                          ...connection,
                          priority: clamp(Number(e.target.value), 0, 1000),
                        })
                      }
                    />
                  </div>
                  {formError && (
                    <span className="field-error" role="alert">
                      {formError}
                    </span>
                  )}
                  <button className="btn btn-primary" onClick={connect}>
                    Crear conexión
                  </button>
                </div>
              )}
              {pane === 'settings' && (
                <div className="rp-inspector-body">
                  <div className="field">
                    <label className="field-label" htmlFor="rp-name">
                      Nombre
                    </label>
                    <input
                      id="rp-name"
                      className="input"
                      maxLength={100}
                      value={draft.name}
                      onChange={(e) => update({ ...draft, name: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-slug">
                      ID del modelo
                    </label>
                    <div className="rp-slug">
                      <span className="mono">route/</span>
                      <input
                        id="rp-slug"
                        className="input mono"
                        maxLength={48}
                        value={draft.slug}
                        onChange={(e) => update({ ...draft, slug: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-description">
                      Descripción
                    </label>
                    <textarea
                      id="rp-description"
                      className="input"
                      maxLength={500}
                      rows={3}
                      value={draft.description ?? ''}
                      onChange={(e) => update({ ...draft, description: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="rp-hops">
                      Máximo de saltos{' '}
                      <InfoTip
                        text="Número máximo de modelos que Bifrost puede intentar por petición, incluido el modelo de entrada. Por ejemplo, con 3 saltos puede probar el modelo principal y hasta dos alternativas antes de detenerse."
                        label="Qué significa máximo de saltos"
                      />
                    </label>
                    <input
                      id="rp-hops"
                      className="input mono"
                      type="number"
                      min="1"
                      max="16"
                      value={draft.maxHops}
                      onChange={(e) =>
                        update({ ...draft, maxHops: clamp(Number(e.target.value), 1, 16) })
                      }
                    />
                  </div>
                  <label className="rp-toggle-row">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(e) => update({ ...draft, enabled: e.target.checked })}
                    />
                    Ruta activa
                  </label>
                  <button className="btn btn-ghost rp-remove" onClick={deleteRoute}>
                    <Icon name="trash" />
                    {isNew ? 'Descartar ruta' : 'Eliminar ruta'}
                  </button>
                  {formError && (
                    <span className="field-error" role="alert">
                      {formError}
                    </span>
                  )}
                </div>
              )}
              {pane === 'simulation' && (
                <div className="rp-inspector-body">
                  <div className="field">
                    <label className="field-label" htmlFor="rp-scenario">
                      Resultado del modelo de entrada
                    </label>
                    <select
                      className="input"
                      id="rp-scenario"
                      disabled={busy}
                      value={nodeOutcomes[draft.entryNodeId] ?? 'ok'}
                      onChange={(e) => changeNodeOutcome(draft.entryNodeId, e.target.value as RoutingFlowSimulationOutcome)}
                    >
                      {Object.entries(outcomes).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {nodes.length > 1 && (
                    <details className="rp-sim-options">
                      <summary>Resultados de modelos alternativos</summary>
                      {nodes
                        .filter((n) => n.id !== draft.entryNodeId)
                        .map((n) => (
                          <div className="field" key={n.id}>
                            <label className="field-label" htmlFor={`rp-simulation-${n.id}`}>
                              {labelOf(n)}
                            </label>
                            <select
                              className="input"
                              id={`rp-simulation-${n.id}`}
                              disabled={busy}
                              value={nodeOutcomes[n.id] ?? 'ok'}
                              onChange={(e) => changeNodeOutcome(n.id, e.target.value as RoutingFlowSimulationOutcome)}
                            >
                              {Object.entries(outcomes).map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                    </details>
                  )}
                  {dirty && (
                    <p className="field-hint">Guarda los cambios antes de simular la ruta.</p>
                  )}
                  <button
                    className="btn btn-primary"
                    disabled={dirty || isNew || busy}
                    onClick={runSimulation}
                  >
                    <Icon name="play" />
                    {busy ? 'Simulando…' : 'Ejecutar simulación'}
                  </button>
                  {simulation && (
                    <div className="rp-sim-result" aria-live="polite">
                      <span
                        className={`status-badge ${simulation.outcome === 'resolved' ? 'active' : 'error'}`}
                      >
                        {simulation.outcome === 'resolved' ? 'Ruta resuelta' : 'Ruta sin salida'}
                      </span>
                      <span className="field-hint mono">
                        {simulation.hops} / {simulation.maxHops} saltos
                      </span>
                      {simulation.steps.map((step) => (
                        <div className="rp-sim-step" key={step.hop}>
                          <span className={`rp-sim-index ${step.result === 'ok' ? 'ok' : 'warn'}`}>
                            {step.hop}
                          </span>
                          <span>
                            <strong>{getModel(step.modelFullId).name}</strong>
                            <small>
                              {outcomes[step.result]}
                              {step.matchedCondition && conditionLabels[step.matchedCondition] !== outcomes[step.result]
                                ? ` · ${conditionLabels[step.matchedCondition]}`
                                : ''}
                            </small>
                          </span>
                        </div>
                      ))}
                      {simulation.resolvedModelFullId && (
                        <span className="field-hint mono rp-wrap">
                          {simulation.resolvedModelFullId}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </aside>
          </div>
          <div className="rp-bottom-note" style={section === 'stats' && !isNew ? { display: 'none' } : undefined}>
            <Icon name="link" />
            <span>
              Las peticiones se resuelven en el primer modelo que responde correctamente. Las
              condiciones específicas tienen prioridad sobre «Cualquier error».
            </span>
            <InfoTip text="Las rutas se exponen como modelos virtuales route/<slug> y pueden utilizarse desde el Playground o aplicaciones compatibles con OpenAI." />
          </div>
        </fieldset>
      )}
      {confirmationModal}
    </>
  );
}
