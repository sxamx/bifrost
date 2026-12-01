import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  type ModelsDevSnapshot,
  resolveCanonicalAndEnrichModel,
} from './catalog/models-dev.js';
import type { FormattedModelItem } from './models-sync.js';

export const VIRTUAL_ROUTE_PREFIX = 'route/';
export const MAX_ROUTING_FLOW_NODES = 24;
export const MAX_ROUTING_FLOW_EDGES = 64;
export const MIN_ROUTING_FLOW_HOPS = 1;
export const MAX_ROUTING_FLOW_HOPS = 16;
export const DEFAULT_ROUTING_FLOW_HOPS = 6;

export const ROUTING_EDGE_CONDITIONS = [
  'on_rate_limit',
  'on_modality_unsupported',
  'on_other_error',
  'on_any_error',
] as const;

export type RoutingEdgeCondition = (typeof ROUTING_EDGE_CONDITIONS)[number];

export const ROUTING_ERROR_CATEGORIES = [
  'rate_limit',
  'modality_not_supported',
  'other_error',
] as const;

export type RoutingErrorCategory = (typeof ROUTING_ERROR_CATEGORIES)[number];

export type RoutingFlowSimulationOutcome = 'ok' | RoutingErrorCategory;

export interface RoutingFlowNodePosition {
  x: number;
  y: number;
}

export interface RoutingFlowNode {
  id: string;
  modelFullId: string;
  label?: string | null;
  position: RoutingFlowNodePosition;
}

export interface RoutingFlowEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  condition: RoutingEdgeCondition;
  priority: number;
}

export interface RoutingFlowGraph {
  nodes: RoutingFlowNode[];
  edges: RoutingFlowEdge[];
}

export interface RoutingFlowRecord {
  id: string;
  slug: string;
  virtualModelId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  entryNodeId: string;
  graph: RoutingFlowGraph;
  maxHops: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoutingFlowSummary {
  id: string;
  slug: string;
  virtualModelId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  entryNodeId: string;
  maxHops: number;
  nodeCount: number;
  edgeCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoutingFlowSimulationStep {
  hop: number;
  nodeId: string;
  modelFullId: string;
  result: RoutingFlowSimulationOutcome;
  matchedEdgeId: string | null;
  matchedCondition: RoutingEdgeCondition | null;
  nextNodeId: string | null;
}

export interface RoutingFlowSimulationResult {
  routeId: string;
  slug: string;
  virtualModelId: string;
  outcome: 'resolved' | 'failed';
  resolvedNodeId: string | null;
  resolvedModelFullId: string | null;
  hops: number;
  maxHops: number;
  steps: RoutingFlowSimulationStep[];
}

export interface ValidatedRoutingFlowInput {
  slug: string;
  name: string;
  description: string | null;
  enabled: boolean;
  entryNodeId: string;
  graph: RoutingFlowGraph;
  maxHops: number;
}

export class RoutingFlowValidationError extends Error {
  public readonly status: 400 | 404 | 409;
  public readonly code: string;

  constructor(status: 400 | 404 | 409, message: string, code = 'invalid_routing_flow') {
    super(message);
    this.name = 'RoutingFlowValidationError';
    this.status = status;
    this.code = code;
  }
}

const ROUTE_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const GRAPH_ELEMENT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const FORBIDDEN_GRAPH_ELEMENT_IDS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const VALID_EDGE_CONDITIONS = new Set<string>(ROUTING_EDGE_CONDITIONS);
const VALID_SIMULATION_OUTCOMES = new Set<string>([
  'ok',
  'rate_limit',
  'modality_not_supported',
  'other_error',
]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function isVirtualRouteModelId(modelId: string): boolean {
  if (typeof modelId !== 'string') return false;
  return modelId.trim().toLowerCase().startsWith(VIRTUAL_ROUTE_PREFIX);
}

export function extractVirtualRouteSlug(modelId: string): string | null {
  if (!isVirtualRouteModelId(modelId)) return null;
  const slug = modelId.trim().slice(VIRTUAL_ROUTE_PREFIX.length).trim().toLowerCase();
  if (!slug || !ROUTE_SLUG_RE.test(slug)) {
    return null;
  }
  return slug;
}

export function formatVirtualRouteModelId(slug: string): string {
  return `${VIRTUAL_ROUTE_PREFIX}${slug.trim().toLowerCase()}`;
}

function assertGraphIsAcyclic(nodes: RoutingFlowNode[], edges: RoutingFlowEdge[]): void {
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodes) {
    adjacency.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    adjacency.get(edge.sourceNodeId)!.push(edge.targetNodeId);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [nodeId, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(nodeId);
    }
  }

  let visitedCount = 0;
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    visitedCount += 1;
    const neighbors = adjacency.get(current) ?? [];
    for (const nextId of neighbors) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        queue.push(nextId);
      }
    }
  }

  if (visitedCount !== nodes.length) {
    throw new RoutingFlowValidationError(
      400,
      'Routing flow graph must be acyclic (DAG); a cycle was detected.',
      'routing_flow_cycle',
    );
  }
}

export function validateRoutingFlowInput(raw: unknown): ValidatedRoutingFlowInput {
  if (!isPlainObject(raw)) {
    throw new RoutingFlowValidationError(400, 'Routing flow payload must be a JSON object.');
  }

  if (typeof raw.slug !== 'string') {
    throw new RoutingFlowValidationError(400, 'Field "slug" is required and must be a string.');
  }
  const slug = raw.slug.trim().toLowerCase();
  if (!ROUTE_SLUG_RE.test(slug)) {
    throw new RoutingFlowValidationError(
      400,
      'Field "slug" must match /^[a-z0-9][a-z0-9-]{1,47}$/ (2-48 lowercase alphanumeric characters or hyphens).',
      'invalid_route_slug',
    );
  }

  if (typeof raw.name !== 'string') {
    throw new RoutingFlowValidationError(400, 'Field "name" is required and must be a string.');
  }
  const name = raw.name.trim();
  if (!name || name.length > 100 || CONTROL_CHARS_RE.test(name)) {
    throw new RoutingFlowValidationError(
      400,
      'Field "name" must be a non-empty string of at most 100 characters.',
    );
  }

  let description: string | null = null;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') {
      throw new RoutingFlowValidationError(400, 'Field "description" must be a string or null.');
    }
    const trimmedDesc = raw.description.trim();
    if (trimmedDesc.length > 500) {
      throw new RoutingFlowValidationError(
        400,
        'Field "description" must be at most 500 characters.',
      );
    }
    description = trimmedDesc.length > 0 ? trimmedDesc : null;
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new RoutingFlowValidationError(400, 'Field "enabled" must be a boolean.');
    }
    enabled = raw.enabled;
  }

  let maxHops = DEFAULT_ROUTING_FLOW_HOPS;
  if (raw.maxHops !== undefined && raw.maxHops !== null) {
    if (
      typeof raw.maxHops !== 'number' ||
      !Number.isFinite(raw.maxHops) ||
      !Number.isInteger(raw.maxHops) ||
      raw.maxHops < MIN_ROUTING_FLOW_HOPS ||
      raw.maxHops > MAX_ROUTING_FLOW_HOPS
    ) {
      throw new RoutingFlowValidationError(
        400,
        `Field "maxHops" must be an integer between ${MIN_ROUTING_FLOW_HOPS} and ${MAX_ROUTING_FLOW_HOPS}.`,
      );
    }
    maxHops = raw.maxHops;
  }

  if (!isPlainObject(raw.graph)) {
    throw new RoutingFlowValidationError(
      400,
      'Field "graph" is required and must be an object containing "nodes" and "edges".',
    );
  }

  if (!Array.isArray(raw.graph.nodes)) {
    throw new RoutingFlowValidationError(400, 'Field "graph.nodes" must be an array.');
  }
  if (raw.graph.nodes.length < 1 || raw.graph.nodes.length > MAX_ROUTING_FLOW_NODES) {
    throw new RoutingFlowValidationError(
      400,
      `Field "graph.nodes" must contain between 1 and ${MAX_ROUTING_FLOW_NODES} nodes.`,
    );
  }

  const rawEdges = raw.graph.edges === undefined ? [] : raw.graph.edges;
  if (!Array.isArray(rawEdges)) {
    throw new RoutingFlowValidationError(400, 'Field "graph.edges" must be an array.');
  }
  if (rawEdges.length > MAX_ROUTING_FLOW_EDGES) {
    throw new RoutingFlowValidationError(
      400,
      `Field "graph.edges" must contain at most ${MAX_ROUTING_FLOW_EDGES} edges.`,
    );
  }

  const nodes: RoutingFlowNode[] = [];
  const nodeIds = new Set<string>();

  for (let i = 0; i < raw.graph.nodes.length; i++) {
    const item = raw.graph.nodes[i];
    if (!isPlainObject(item)) {
      throw new RoutingFlowValidationError(400, `Node at index ${i} must be an object.`);
    }

    if (typeof item.id !== 'string' || !GRAPH_ELEMENT_ID_RE.test(item.id)) {
      throw new RoutingFlowValidationError(
        400,
        `Node at index ${i} must have a valid "id" matching /^[a-zA-Z0-9_-]{1,64}$/.`,
      );
    }
    if (FORBIDDEN_GRAPH_ELEMENT_IDS.has(item.id)) {
      throw new RoutingFlowValidationError(
        400,
        `Node at index ${i} cannot use reserved identifier "${item.id}".`,
        'forbidden_graph_element_id',
      );
    }
    if (nodeIds.has(item.id)) {
      throw new RoutingFlowValidationError(400, `Duplicate node id "${item.id}" in graph.nodes.`);
    }
    nodeIds.add(item.id);

    if (typeof item.modelFullId !== 'string') {
      throw new RoutingFlowValidationError(
        400,
        `Node "${item.id}" requires a non-empty string "modelFullId".`,
      );
    }
    const modelFullId = item.modelFullId.trim();
    if (!modelFullId || modelFullId.length > 200 || CONTROL_CHARS_RE.test(modelFullId)) {
      throw new RoutingFlowValidationError(
        400,
        `Node "${item.id}" has an invalid "modelFullId" (must be 1..200 printable characters).`,
      );
    }
    if (modelFullId.toLowerCase().startsWith(VIRTUAL_ROUTE_PREFIX)) {
      throw new RoutingFlowValidationError(
        400,
        `Node "${item.id}" cannot reference another virtual route ("${modelFullId}"); recursive routes are forbidden.`,
        'recursive_route_forbidden',
      );
    }

    let label: string | null = null;
    if (item.label !== undefined && item.label !== null) {
      if (typeof item.label !== 'string') {
        throw new RoutingFlowValidationError(
          400,
          `Node "${item.id}" field "label" must be a string or null.`,
        );
      }
      const trimmedLabel = item.label.trim();
      if (trimmedLabel.length > 100) {
        throw new RoutingFlowValidationError(
          400,
          `Node "${item.id}" field "label" must be at most 100 characters.`,
        );
      }
      label = trimmedLabel.length > 0 ? trimmedLabel : null;
    }

    if (!isPlainObject(item.position)) {
      throw new RoutingFlowValidationError(
        400,
        `Node "${item.id}" requires a "position" object with numeric "x" and "y".`,
      );
    }
    const posX = item.position.x;
    const posY = item.position.y;
    if (
      typeof posX !== 'number' ||
      !Number.isFinite(posX) ||
      posX < -10_000 ||
      posX > 10_000 ||
      typeof posY !== 'number' ||
      !Number.isFinite(posY) ||
      posY < -10_000 ||
      posY > 10_000
    ) {
      throw new RoutingFlowValidationError(
        400,
        `Node "${item.id}" position coordinates "x" and "y" must be finite numbers in [-10000, 10000].`,
      );
    }

    nodes.push({
      id: item.id,
      modelFullId,
      ...(label !== null ? { label } : { label: null }),
      position: { x: posX, y: posY },
    });
  }

  if (typeof raw.entryNodeId !== 'string' || !nodeIds.has(raw.entryNodeId)) {
    throw new RoutingFlowValidationError(
      400,
      'Field "entryNodeId" must reference an existing node id in "graph.nodes".',
    );
  }
  const entryNodeId = raw.entryNodeId;

  const edges: RoutingFlowEdge[] = [];
  const edgeIds = new Set<string>();

  for (let i = 0; i < rawEdges.length; i++) {
    const item = rawEdges[i];
    if (!isPlainObject(item)) {
      throw new RoutingFlowValidationError(400, `Edge at index ${i} must be an object.`);
    }

    if (typeof item.id !== 'string' || !GRAPH_ELEMENT_ID_RE.test(item.id)) {
      throw new RoutingFlowValidationError(
        400,
        `Edge at index ${i} must have a valid "id" matching /^[a-zA-Z0-9_-]{1,64}$/.`,
      );
    }
    if (FORBIDDEN_GRAPH_ELEMENT_IDS.has(item.id)) {
      throw new RoutingFlowValidationError(
        400,
        `Edge at index ${i} cannot use reserved identifier "${item.id}".`,
        'forbidden_graph_element_id',
      );
    }
    if (edgeIds.has(item.id)) {
      throw new RoutingFlowValidationError(400, `Duplicate edge id "${item.id}" in graph.edges.`);
    }
    edgeIds.add(item.id);

    if (typeof item.sourceNodeId !== 'string' || !nodeIds.has(item.sourceNodeId)) {
      throw new RoutingFlowValidationError(
        400,
        `Edge "${item.id}" sourceNodeId does not exist in graph.nodes.`,
      );
    }
    if (typeof item.targetNodeId !== 'string' || !nodeIds.has(item.targetNodeId)) {
      throw new RoutingFlowValidationError(
        400,
        `Edge "${item.id}" targetNodeId does not exist in graph.nodes.`,
      );
    }
    if (item.sourceNodeId === item.targetNodeId) {
      throw new RoutingFlowValidationError(
        400,
        `Edge "${item.id}" cannot form a self-loop on node "${item.sourceNodeId}".`,
        'routing_flow_cycle',
      );
    }

    if (typeof item.condition !== 'string' || !VALID_EDGE_CONDITIONS.has(item.condition)) {
      throw new RoutingFlowValidationError(
        400,
        `Edge "${item.id}" has invalid condition "${String(item.condition)}". Allowed: ${ROUTING_EDGE_CONDITIONS.join(', ')}.`,
      );
    }

    let priority = 0;
    if (item.priority !== undefined && item.priority !== null) {
      if (
        typeof item.priority !== 'number' ||
        !Number.isFinite(item.priority) ||
        !Number.isInteger(item.priority) ||
        item.priority < 0 ||
        item.priority > 1000
      ) {
        throw new RoutingFlowValidationError(
          400,
          `Edge "${item.id}" priority must be an integer between 0 and 1000.`,
        );
      }
      priority = item.priority;
    }

    edges.push({
      id: item.id,
      sourceNodeId: item.sourceNodeId,
      targetNodeId: item.targetNodeId,
      condition: item.condition as RoutingEdgeCondition,
      priority,
    });
  }

  assertGraphIsAcyclic(nodes, edges);

  return {
    slug,
    name,
    description,
    enabled,
    entryNodeId,
    graph: { nodes, edges },
    maxHops,
  };
}

export function mapErrorCategoryToCondition(
  category: RoutingErrorCategory,
): Exclude<RoutingEdgeCondition, 'on_any_error'> {
  if (category === 'rate_limit') return 'on_rate_limit';
  if (category === 'modality_not_supported') return 'on_modality_unsupported';
  return 'on_other_error';
}

export function selectNextRoutingEdge(
  graph: RoutingFlowGraph,
  currentNodeId: string,
  errorCategory: RoutingErrorCategory,
  visitedNodeIds: ReadonlySet<string>,
): RoutingFlowEdge | null {
  const specificCondition = mapErrorCategoryToCondition(errorCategory);
  const outgoing = graph.edges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.sourceNodeId === currentNodeId && !visitedNodeIds.has(edge.targetNodeId),
    );

  const specificMatches = outgoing
    .filter(({ edge }) => edge.condition === specificCondition)
    .sort((a, b) => a.edge.priority - b.edge.priority || a.index - b.index);
  if (specificMatches.length > 0) {
    return specificMatches[0]!.edge;
  }

  const fallbackMatches = outgoing
    .filter(({ edge }) => edge.condition === 'on_any_error')
    .sort((a, b) => a.edge.priority - b.edge.priority || a.index - b.index);
  if (fallbackMatches.length > 0) {
    return fallbackMatches[0]!.edge;
  }

  return null;
}

function parseStoredGraph(graphJson: string): RoutingFlowGraph {
  try {
    const parsed = JSON.parse(graphJson) as unknown;
    if (isPlainObject(parsed) && Array.isArray(parsed.nodes) && Array.isArray(parsed.edges)) {
      return {
        nodes: parsed.nodes as RoutingFlowNode[],
        edges: parsed.edges as RoutingFlowEdge[],
      };
    }
  } catch {
    // Fall through to empty graph fallback
  }
  return { nodes: [], edges: [] };
}

function mapRowToRoutingFlow(row: Record<string, unknown>): RoutingFlowRecord {
  const slug = String(row.slug);
  return {
    id: String(row.id),
    slug,
    virtualModelId: formatVirtualRouteModelId(slug),
    name: String(row.name),
    description:
      row.description === null || row.description === undefined ? null : String(row.description),
    enabled: Number(row.enabled) === 1,
    entryNodeId: String(row.entry_node_id),
    graph: parseStoredGraph(String(row.graph_json)),
    maxHops: Number(row.max_hops),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listRoutingFlows(
  db: DatabaseSync,
  options?: { enabledOnly?: boolean },
): RoutingFlowRecord[] {
  const sql = options?.enabledOnly
    ? `SELECT id, slug, name, description, enabled, entry_node_id, graph_json, max_hops, created_at, updated_at
       FROM routing_flows
       WHERE enabled = 1
       ORDER BY slug ASC`
    : `SELECT id, slug, name, description, enabled, entry_node_id, graph_json, max_hops, created_at, updated_at
       FROM routing_flows
       ORDER BY created_at DESC, slug ASC`;

  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map(mapRowToRoutingFlow);
}

export function getRoutingFlowByIdOrSlug(
  db: DatabaseSync,
  idOrSlug: string,
): RoutingFlowRecord | null {
  const trimmed = idOrSlug.trim();
  if (!trimmed) return null;
  const normalizedSlug = trimmed.toLowerCase();
  const row = db
    .prepare(
      `SELECT id, slug, name, description, enabled, entry_node_id, graph_json, max_hops, created_at, updated_at
       FROM routing_flows
       WHERE id = ? OR slug = ?
       LIMIT 1`,
    )
    .get(trimmed, normalizedSlug) as Record<string, unknown> | undefined;

  return row ? mapRowToRoutingFlow(row) : null;
}

export function getEnabledRoutingFlowBySlug(
  db: DatabaseSync,
  slug: string,
): RoutingFlowRecord | null {
  const normalizedSlug = slug.trim().toLowerCase();
  if (!normalizedSlug || !ROUTE_SLUG_RE.test(normalizedSlug)) return null;
  const row = db
    .prepare(
      `SELECT id, slug, name, description, enabled, entry_node_id, graph_json, max_hops, created_at, updated_at
       FROM routing_flows
       WHERE slug = ? AND enabled = 1
       LIMIT 1`,
    )
    .get(normalizedSlug) as Record<string, unknown> | undefined;

  return row ? mapRowToRoutingFlow(row) : null;
}

export function createRoutingFlow(
  db: DatabaseSync,
  rawInput: unknown,
  nowSec: number = Math.floor(Date.now() / 1000),
): RoutingFlowRecord {
  const validated = validateRoutingFlowInput(rawInput);

  const duplicate = db
    .prepare(`SELECT id FROM routing_flows WHERE slug = ? LIMIT 1`)
    .get(validated.slug) as { id: string } | undefined;
  if (duplicate) {
    throw new RoutingFlowValidationError(
      409,
      `A routing flow with slug "${validated.slug}" already exists.`,
      'duplicate_route_slug',
    );
  }

  const id = randomUUID();
  db.prepare(
    `INSERT INTO routing_flows (
       id, slug, name, description, enabled, entry_node_id, graph_json, max_hops, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    validated.slug,
    validated.name,
    validated.description,
    validated.enabled ? 1 : 0,
    validated.entryNodeId,
    JSON.stringify(validated.graph),
    validated.maxHops,
    nowSec,
    nowSec,
  );

  return {
    id,
    slug: validated.slug,
    virtualModelId: formatVirtualRouteModelId(validated.slug),
    name: validated.name,
    description: validated.description,
    enabled: validated.enabled,
    entryNodeId: validated.entryNodeId,
    graph: validated.graph,
    maxHops: validated.maxHops,
    createdAt: nowSec,
    updatedAt: nowSec,
  };
}

export function updateRoutingFlow(
  db: DatabaseSync,
  idOrSlug: string,
  rawInput: unknown,
  nowSec: number = Math.floor(Date.now() / 1000),
): RoutingFlowRecord {
  if (!isPlainObject(rawInput)) {
    throw new RoutingFlowValidationError(400, 'Routing flow payload must be a JSON object.');
  }

  const existing = getRoutingFlowByIdOrSlug(db, idOrSlug);
  if (!existing) {
    throw new RoutingFlowValidationError(
      404,
      `Routing flow "${idOrSlug}" not found.`,
      'routing_flow_not_found',
    );
  }

  const mergedCandidate = {
    slug: rawInput.slug !== undefined ? rawInput.slug : existing.slug,
    name: rawInput.name !== undefined ? rawInput.name : existing.name,
    description: rawInput.description !== undefined ? rawInput.description : existing.description,
    enabled: rawInput.enabled !== undefined ? rawInput.enabled : existing.enabled,
    entryNodeId: rawInput.entryNodeId !== undefined ? rawInput.entryNodeId : existing.entryNodeId,
    graph: rawInput.graph !== undefined ? rawInput.graph : existing.graph,
    maxHops: rawInput.maxHops !== undefined ? rawInput.maxHops : existing.maxHops,
  };

  const validated = validateRoutingFlowInput(mergedCandidate);

  if (validated.slug !== existing.slug) {
    const conflict = db
      .prepare(`SELECT id FROM routing_flows WHERE slug = ? AND id != ? LIMIT 1`)
      .get(validated.slug, existing.id) as { id: string } | undefined;
    if (conflict) {
      throw new RoutingFlowValidationError(
        409,
        `A routing flow with slug "${validated.slug}" already exists.`,
        'duplicate_route_slug',
      );
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE routing_flows
       SET slug = ?, name = ?, description = ?, enabled = ?, entry_node_id = ?, graph_json = ?, max_hops = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      validated.slug,
      validated.name,
      validated.description,
      validated.enabled ? 1 : 0,
      validated.entryNodeId,
      JSON.stringify(validated.graph),
      validated.maxHops,
      nowSec,
      existing.id,
    );

    if (validated.slug !== existing.slug) {
      const oldVirtualId = formatVirtualRouteModelId(existing.slug);
      const newVirtualId = formatVirtualRouteModelId(validated.slug);
      db.prepare(
        `INSERT OR IGNORE INTO user_model_access (user_id, model_full_id)
         SELECT user_id, ? FROM user_model_access WHERE model_full_id = ?`,
      ).run(newVirtualId, oldVirtualId);
      db.prepare(`DELETE FROM user_model_access WHERE model_full_id = ?`).run(oldVirtualId);
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    id: existing.id,
    slug: validated.slug,
    virtualModelId: formatVirtualRouteModelId(validated.slug),
    name: validated.name,
    description: validated.description,
    enabled: validated.enabled,
    entryNodeId: validated.entryNodeId,
    graph: validated.graph,
    maxHops: validated.maxHops,
    createdAt: existing.createdAt,
    updatedAt: nowSec,
  };
}

export function deleteRoutingFlow(
  db: DatabaseSync,
  idOrSlug: string,
): { deleted: true; id: string; slug: string } {
  const existing = getRoutingFlowByIdOrSlug(db, idOrSlug);
  if (!existing) {
    throw new RoutingFlowValidationError(
      404,
      `Routing flow "${idOrSlug}" not found.`,
      'routing_flow_not_found',
    );
  }

  const virtualId = formatVirtualRouteModelId(existing.slug);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`DELETE FROM routing_flows WHERE id = ?`).run(existing.id);
    db.prepare(`DELETE FROM user_model_access WHERE model_full_id = ?`).run(virtualId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { deleted: true, id: existing.id, slug: existing.slug };
}

export function simulateRoutingFlow(
  flow: RoutingFlowRecord,
  rawInput?: unknown,
): RoutingFlowSimulationResult {
  const nodeOutcomes = new Map<string, RoutingFlowSimulationOutcome>();

  if (rawInput !== undefined && rawInput !== null) {
    if (!isPlainObject(rawInput)) {
      throw new RoutingFlowValidationError(400, 'Simulation payload must be a JSON object.');
    }
    if (rawInput.nodeOutcomes !== undefined && rawInput.nodeOutcomes !== null) {
      if (!isPlainObject(rawInput.nodeOutcomes)) {
        throw new RoutingFlowValidationError(
          400,
          'Field "nodeOutcomes" must be an object mapping node IDs to outcomes.',
        );
      }
      for (const [nodeId, rawOutcome] of Object.entries(rawInput.nodeOutcomes)) {
        if (FORBIDDEN_GRAPH_ELEMENT_IDS.has(nodeId)) {
          throw new RoutingFlowValidationError(
            400,
            `Reserved identifier "${nodeId}" is not allowed in "nodeOutcomes".`,
            'forbidden_graph_element_id',
          );
        }
        if (typeof rawOutcome !== 'string' || !VALID_SIMULATION_OUTCOMES.has(rawOutcome)) {
          throw new RoutingFlowValidationError(
            400,
            `Invalid simulated outcome "${String(rawOutcome)}" for node "${nodeId}". Expected one of: ok, rate_limit, modality_not_supported, other_error.`,
          );
        }
        nodeOutcomes.set(nodeId, rawOutcome as RoutingFlowSimulationOutcome);
      }
    }
  }

  const nodesById = new Map<string, RoutingFlowNode>();
  for (const node of flow.graph.nodes) {
    nodesById.set(node.id, node);
  }

  const visitedNodeIds = new Set<string>();
  const steps: RoutingFlowSimulationStep[] = [];
  let currentNodeId: string | null = flow.entryNodeId;
  let hops = 0;

  while (currentNodeId !== null && hops < flow.maxHops) {
    const node = nodesById.get(currentNodeId);
    if (!node) break;

    hops += 1;
    visitedNodeIds.add(node.id);

    const result: RoutingFlowSimulationOutcome = nodeOutcomes.get(node.id) ?? 'ok';
    if (result === 'ok') {
      steps.push({
        hop: hops,
        nodeId: node.id,
        modelFullId: node.modelFullId,
        result: 'ok',
        matchedEdgeId: null,
        matchedCondition: null,
        nextNodeId: null,
      });
      return {
        routeId: flow.id,
        slug: flow.slug,
        virtualModelId: flow.virtualModelId,
        outcome: 'resolved',
        resolvedNodeId: node.id,
        resolvedModelFullId: node.modelFullId,
        hops,
        maxHops: flow.maxHops,
        steps,
      };
    }

    const matchedEdge =
      hops < flow.maxHops
        ? selectNextRoutingEdge(flow.graph, node.id, result, visitedNodeIds)
        : null;

    steps.push({
      hop: hops,
      nodeId: node.id,
      modelFullId: node.modelFullId,
      result,
      matchedEdgeId: matchedEdge?.id ?? null,
      matchedCondition: matchedEdge?.condition ?? null,
      nextNodeId: matchedEdge?.targetNodeId ?? null,
    });

    if (!matchedEdge) {
      break;
    }

    currentNodeId = matchedEdge.targetNodeId;
  }

  return {
    routeId: flow.id,
    slug: flow.slug,
    virtualModelId: flow.virtualModelId,
    outcome: 'failed',
    resolvedNodeId: null,
    resolvedModelFullId: null,
    hops,
    maxHops: flow.maxHops,
    steps,
  };
}

function mergeUniqueStrings(base: string[], extra: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...base, ...extra]) {
    const normalized = String(item).trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function buildVirtualRouteModelCatalogEntry(
  db: DatabaseSync,
  flow: RoutingFlowRecord,
  options?: {
    isProviderOrAllKeysDraining?: (providerId: string) => boolean;
    modelsDevSnapshot?: ModelsDevSnapshot;
  },
): FormattedModelItem {
  const routeModels = Array.from(new Set(flow.graph.nodes.map((n) => n.modelFullId)));

  let inputMods: string[] = [];
  let outputMods: string[] = [];
  let hasTools = false;
  let hasReasoning = false;
  let hasStructuredOutput = false;
  let maxContextLength: number | null = null;
  let maxOutputTokens: number | null = null;
  let anyActiveModelAvailable = false;

  if (routeModels.length > 0) {
    const placeholders = routeModels.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT m.full_id, m.provider_id, m.model_id, m.canonical_model_id,
                m.context_length, m.max_output, m.modalities_json, m.capabilities_json,
                m.active, m.disabled_by_admin, p.enabled AS provider_enabled
         FROM models m
         JOIN providers p ON p.id = m.provider_id
         WHERE m.full_id IN (${placeholders})`,
      )
      .all(...routeModels) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const providerId = String(row.provider_id);
      const modelId = String(row.model_id);
      const canonicalModelId =
        row.canonical_model_id === null || row.canonical_model_id === undefined
          ? null
          : String(row.canonical_model_id);
      const isRowAvailable =
        Number(row.active ?? 0) === 1 &&
        Number(row.disabled_by_admin ?? 0) === 0 &&
        Number(row.provider_enabled ?? 0) === 1 &&
        !(options?.isProviderOrAllKeysDraining?.(providerId) ?? false);

      if (isRowAvailable) {
        anyActiveModelAvailable = true;
      }

      try {
        const parsedMod = JSON.parse(String(row.modalities_json ?? '{}')) as {
          input?: unknown[];
          output?: unknown[];
        };
        if (Array.isArray(parsedMod.input)) {
          inputMods = mergeUniqueStrings(inputMods, parsedMod.input.map(String));
        }
        if (Array.isArray(parsedMod.output)) {
          outputMods = mergeUniqueStrings(outputMods, parsedMod.output.map(String));
        }
      } catch {
        // Ignore malformed modalities_json
      }

      try {
        const parsedCap = JSON.parse(String(row.capabilities_json ?? '{}')) as Record<
          string,
          unknown
        >;
        if (parsedCap.tools) hasTools = true;
        if (parsedCap.reasoning) hasReasoning = true;
        if (parsedCap.structuredOutput ?? parsedCap.structured_output) {
          hasStructuredOutput = true;
        }
      } catch {
        // Ignore malformed capabilities_json
      }

      let rowCtx =
        row.context_length !== null && row.context_length !== undefined
          ? Number(row.context_length)
          : null;
      let rowOut =
        row.max_output !== null && row.max_output !== undefined ? Number(row.max_output) : null;

      if (options?.modelsDevSnapshot) {
        const md = resolveCanonicalAndEnrichModel(
          providerId,
          modelId,
          options.modelsDevSnapshot,
          { canonicalSlug: canonicalModelId },
        );
        if (md.modalities) {
          inputMods = mergeUniqueStrings(inputMods, md.modalities.input);
          outputMods = mergeUniqueStrings(outputMods, md.modalities.output);
        }
        if (md.capabilities) {
          if (md.capabilities.tools) hasTools = true;
          if (md.capabilities.reasoning) hasReasoning = true;
          if (md.capabilities.structuredOutput) hasStructuredOutput = true;
        }
        rowCtx = rowCtx ?? md.contextLength;
        rowOut = rowOut ?? md.maxOutput;
      }

      if (rowCtx !== null && Number.isFinite(rowCtx)) {
        maxContextLength = maxContextLength === null ? rowCtx : Math.max(maxContextLength, rowCtx);
      }
      if (rowOut !== null && Number.isFinite(rowOut)) {
        maxOutputTokens = maxOutputTokens === null ? rowOut : Math.max(maxOutputTokens, rowOut);
      }
    }
  }

  return {
    fullId: flow.virtualModelId,
    providerId: 'route',
    providerName: 'Rutas',
    providerPrivacy: null,
    logoSlug: 'route',
    modelId: flow.slug,
    canonicalModelId: null,
    name: flow.name,
    family: 'Virtual Route',
    contextLength: maxContextLength,
    maxOutput: maxOutputTokens,
    modalities: {
      input: inputMods.length > 0 ? inputMods : ['text'],
      output: outputMods.length > 0 ? outputMods : ['text'],
    },
    capabilities: {
      tools: hasTools,
      reasoning: hasReasoning,
      structuredOutput: hasStructuredOutput,
    },
    pricing: null,
    releaseDate: null,
    isFree: true,
    firstSeenAt: flow.createdAt,
    upstreamCreatedAt: flow.updatedAt,
    active: flow.enabled,
    available: flow.enabled && anyActiveModelAvailable,
    disabledByAdmin: false,
    hasCatalogInfo: true,
    isVirtualRoute: true,
    routeId: flow.id,
    routeSlug: flow.slug,
    routeName: flow.name,
    routeDescription: flow.description,
    routeNodeCount: flow.graph.nodes.length,
    routeModels,
  };
}
