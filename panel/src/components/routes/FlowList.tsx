import React from 'react';
import { ProviderLogo } from '../ProviderLogo';
import type {
  RoutingEdgeCondition,
  RoutingFlowEdge,
  RoutingFlowNode,
  RoutingFlowSimulationOutcome,
} from '../../types';

interface ModelInfo {
  name: string;
  provider: string;
  logoSlug: string;
  vision: boolean;
}
interface Props {
  nodes: RoutingFlowNode[];
  edges: RoutingFlowEdge[];
  entryId: string;
  selected: string;
  selectedType: string;
  steps?: { nodeId: string; result: RoutingFlowSimulationOutcome; edgeId?: string }[];
  getModel: (id: string) => ModelInfo;
  labelOf: (node: RoutingFlowNode) => string;
  conditionLabels: Record<RoutingEdgeCondition, string>;
  edgeColor: (condition: RoutingEdgeCondition) => string;
  onNode: (id: string) => void;
  onEdge: (id: string) => void;
}

const sortRules = (a: RoutingFlowEdge, b: RoutingFlowEdge) =>
  Number(a.condition === 'on_any_error') - Number(b.condition === 'on_any_error') ||
  a.priority - b.priority;

export function FlowList({
  nodes,
  edges,
  entryId,
  selected,
  selectedType,
  steps,
  getModel,
  labelOf,
  conditionLabels,
  edgeColor,
  onNode,
  onEdge,
}: Props) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const ordered: RoutingFlowNode[] = [];
  const visited = new Set<string>();
  const queue = [entryId];
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    if (visited.has(id)) continue;
    visited.add(id);
    const node = byId.get(id);
    if (!node) continue;
    ordered.push(node);
    queue.push(
      ...edges
        .filter((edge) => edge.sourceNodeId === id)
        .sort(sortRules)
        .map((edge) => edge.targetNodeId),
    );
  }
  const disconnected = nodes.filter((node) => !visited.has(node.id));
  const renderItem = (node: RoutingFlowNode) => {
    const model = getModel(node.modelFullId);
    const incoming = edges.filter((edge) => edge.targetNodeId === node.id).length;
    const outgoing = edges.filter((edge) => edge.sourceNodeId === node.id).sort(sortRules);
    const step = steps?.find((step) => step.nodeId === node.id);
    const isSelected = selectedType === 'node' && selected === node.id;
    return (
      <article
        className={`rp-decision-group ${isSelected ? 'selected' : ''}${step?.result === 'ok' ? ' resolved' : ''}`}
        key={node.id}
      >
        <button
          type="button"
          className="rp-decision-source"
          onClick={() => onNode(node.id)}
          aria-label={`Modelo ${labelOf(node)}: ${model.name}`}
        >
          <ProviderLogo slug={model.logoSlug} name={model.provider} size={31} />
          <span className="rp-decision-model">
            <strong>{labelOf(node)}</strong>
            <span>
              {model.name} · {model.provider}
            </span>
            <span className="rp-decision-meta">
              {node.id === entryId && <span className="meta-tag accent">Entrada</span>}
              {incoming > 1 && <span className="meta-tag">{incoming} entradas</span>}
              {step && (
                <span className={`rp-step-state ${step.result === 'ok' ? 'ok' : 'warn'}`}>
                  {step.result === 'ok' ? 'Resuelto' : 'Error'}
                </span>
              )}
            </span>
          </span>
          <svg
            className="rp-decision-chevron"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <path d="m6 3 5 5-5 5" />
          </svg>
        </button>
        <div className="rp-decision-rules">
          {outgoing.length === 0 ? (
            <div className="rp-decision-terminal">
              <span className="rp-terminal-dash">—</span>
              <span>Sin modelo alternativo</span>
            </div>
          ) : (
            outgoing.map((edge) => {
              const target = byId.get(edge.targetNodeId);
              if (!target) return null;
              const destination = getModel(target.modelFullId);
              const active = steps?.some((step) => step.edgeId === edge.id);
              return (
                <div
                  className={`rp-decision-rule ${active ? 'highlighted' : ''}${selectedType === 'edge' && selected === edge.id ? ' selected' : ''}`}
                  style={{ '--edge-color': edgeColor(edge.condition) } as React.CSSProperties}
                  key={edge.id}
                >
                  <button
                    type="button"
                    className="rp-decision-condition"
                    onClick={() => onEdge(edge.id)}
                    aria-label={`Editar condición ${conditionLabels[edge.condition]} hacia ${labelOf(target)}`}
                  >
                    <span className="rp-decision-dot" />
                    <span>{conditionLabels[edge.condition]}</span>
                  </button>
                  <svg
                    className="rp-decision-arrow"
                    width="15"
                    height="15"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    aria-hidden="true"
                  >
                    <path d="M2 8h11m-4-4 4 4-4 4" />
                  </svg>
                  <button
                    type="button"
                    className="rp-decision-target"
                    onClick={() => onNode(target.id)}
                    aria-label={`Abrir modelo ${labelOf(target)}`}
                  >
                    <span>
                      <strong>{labelOf(target)}</strong>
                      <small>{destination.name}</small>
                    </span>
                    <svg
                      className="rp-decision-chevron"
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      aria-hidden="true"
                    >
                      <path d="m6 3 5 5-5 5" />
                    </svg>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </article>
    );
  };
  return (
    <div className="rp-decision-list" aria-label="Reglas de enrutamiento">
      <div className="rp-decision-head" aria-hidden="true">
        <span>Modelo de origen</span>
        <span>Si ocurre</span>
        <span>Continuar con</span>
      </div>
      <div className="rp-decision-items">
        {ordered.map(renderItem)}
        {disconnected.length > 0 && (
          <>
            <div className="rp-decision-section">
              <span>Sin conexión con la entrada</span>
              <span className="mono">{disconnected.length}</span>
            </div>
            {disconnected.map(renderItem)}
          </>
        )}
      </div>
    </div>
  );
}
