import { Rng } from '../kernel/rng';

/**
 * Hierarchical graph rewriting. A body plan is a labelled graph whose nodes may contain
 * sub-graphs (organ -> tissue -> ...). A rule matches a node by label (optionally requiring a
 * neighbour label) and replaces it with a small graph, reconnecting the old edges to designated
 * ports. This is the graph analogue of an L-system and works at any level of the hierarchy.
 */
export interface GNode {
  id: number;
  label: string;
  /** nested graph (hierarchy) */
  sub?: Graph;
  data?: Record<string, number>;
}
export interface Graph {
  nodes: GNode[];
  edges: [number, number][];
  nextId: number;
}
export interface RewriteRule {
  name: string;
  match: string;
  /** only fire if some neighbour has this label */
  neighbor?: string;
  /** only fire if degree <= maxDegree */
  maxDegree?: number;
  /** replacement labels; index 0 inherits incoming edges unless `ports` says otherwise */
  replace: string[];
  /** edges among replacement nodes (indices into `replace`) */
  edges: [number, number][];
  /** which replacement nodes inherit the matched node's old edges (default [0]) */
  ports?: number[];
  p?: number;
  /** apply inside sub-graphs of nodes with this label (hierarchical scope); undefined = any level */
  scope?: string;
}

export const emptyGraph = (): Graph => ({ nodes: [], edges: [], nextId: 0 });
export function gAdd(g: Graph, label: string, sub?: Graph): GNode {
  const n: GNode = { id: g.nextId++, label };
  if (sub) n.sub = sub;
  g.nodes.push(n);
  return n;
}
export const gLink = (g: Graph, a: number, b: number) => void g.edges.push([a, b]);
export const neighbors = (g: Graph, id: number) => g.edges.filter((e) => e[0] === id || e[1] === id).map((e) => (e[0] === id ? e[1] : e[0]));

/** One synchronous rewriting pass (every node present at the start may fire at most once). */
export function rewriteStep(g: Graph, rules: RewriteRule[], rng: Rng, scope?: string): number {
  let fired = 0;
  const snapshot = [...g.nodes];
  for (const n of snapshot) {
    if (n.sub) fired += rewriteStep(n.sub, rules, rng, n.label);
    const cands = rules.filter((r) => {
      if (r.match !== n.label || (r.scope !== undefined && r.scope !== scope)) return false;
      const nb = neighbors(g, n.id);
      if (r.maxDegree !== undefined && nb.length > r.maxDegree) return false;
      if (r.neighbor && !nb.some((id) => g.nodes.find((m) => m.id === id)?.label === r.neighbor)) return false;
      return true;
    });
    if (!cands.length) continue;
    let total = 0;
    for (const r of cands) total += r.p ?? 1;
    // total < 1 leaves a chance of not firing
    let x = rng.next() * Math.max(1, total), rule: RewriteRule | undefined;
    for (const r of cands) { x -= r.p ?? 1; if (x <= 0) { rule = r; break; } }
    if (!rule) continue;
    const made = rule.replace.map((label, i) => {
      if (i === 0) { n.label = label; return n; }
      return gAdd(g, label);
    });
    const ports = rule.ports ?? [0];
    if (!ports.includes(0)) {
      // move inherited edges from node 0 to the first port
      for (const e of g.edges) {
        if (e[0] === n.id) e[0] = made[ports[0]].id;
        if (e[1] === n.id) e[1] = made[ports[0]].id;
      }
    }
    for (const [a, b] of rule.edges) g.edges.push([made[a].id, made[b].id]);
    fired++;
  }
  return fired;
}

export function rewrite(g: Graph, rules: RewriteRule[], rng: Rng, steps: number): Graph {
  for (let i = 0; i < steps; i++) if (!rewriteStep(g, rules, rng)) break;
  return g;
}

export interface GraphStats { nodes: number; edges: number; depth: number; labels: Record<string, number>; cycles: number }
export function graphStats(g: Graph, depth = 1, out: GraphStats = { nodes: 0, edges: 0, depth: 0, labels: {}, cycles: 0 }): GraphStats {
  out.nodes += g.nodes.length;
  out.edges += g.edges.length;
  out.depth = Math.max(out.depth, depth);
  // components by union-find -> independent cycles of this level
  const p = new Map<number, number>(g.nodes.map((n) => [n.id, n.id]));
  const find = (a: number): number => (p.get(a) === a ? a : (p.set(a, find(p.get(a)!)), p.get(a)!));
  let comps = g.nodes.length;
  for (const [a, b] of g.edges) { const ra = find(a), rb = find(b); if (ra !== rb) { p.set(ra, rb); comps--; } }
  out.cycles += g.edges.length - g.nodes.length + comps;
  for (const n of g.nodes) {
    out.labels[n.label] = (out.labels[n.label] ?? 0) + 1;
    if (n.sub) graphStats(n.sub, depth + 1, out);
  }
  return out;
}

/** Deterministic force-free layout: BFS tree embedding in 3D, for display and for seeding tissue. */
export function layoutGraph(g: Graph, spacing = 1): Map<number, [number, number, number]> {
  const pos = new Map<number, [number, number, number]>();
  if (!g.nodes.length) return pos;
  const adj = new Map<number, number[]>(g.nodes.map((n) => [n.id, []]));
  for (const [a, b] of g.edges) { adj.get(a)?.push(b); adj.get(b)?.push(a); }
  const golden = Math.PI * (3 - Math.sqrt(5));
  let root = 0;
  for (const n of g.nodes) {
    if (pos.has(n.id)) continue;
    pos.set(n.id, [root++ * spacing * 4, 0, 0]);
    const queue: { id: number; dir: [number, number, number] }[] = [{ id: n.id, dir: [0, 1, 0] }];
    while (queue.length) {
      const { id, dir } = queue.shift()!;
      const kids = adj.get(id)!.filter((k) => !pos.has(k));
      const p0 = pos.get(id)!;
      kids.forEach((k, i) => {
        // spread children on a cone around the incoming direction
        const th = i * golden + id, spread = kids.length === 1 ? 0 : 0.9;
        const ux: [number, number, number] = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        const a: [number, number, number] = [dir[1] * ux[2] - dir[2] * ux[1], dir[2] * ux[0] - dir[0] * ux[2], dir[0] * ux[1] - dir[1] * ux[0]];
        const al = Math.hypot(...a) || 1;
        a[0] /= al; a[1] /= al; a[2] /= al;
        const b: [number, number, number] = [dir[1] * a[2] - dir[2] * a[1], dir[2] * a[0] - dir[0] * a[2], dir[0] * a[1] - dir[1] * a[0]];
        const d: [number, number, number] = [
          dir[0] * Math.cos(spread) + (a[0] * Math.cos(th) + b[0] * Math.sin(th)) * Math.sin(spread),
          dir[1] * Math.cos(spread) + (a[1] * Math.cos(th) + b[1] * Math.sin(th)) * Math.sin(spread),
          dir[2] * Math.cos(spread) + (a[2] * Math.cos(th) + b[2] * Math.sin(th)) * Math.sin(spread),
        ];
        pos.set(k, [p0[0] + d[0] * spacing, p0[1] + d[1] * spacing, p0[2] + d[2] * spacing]);
        queue.push({ id: k, dir: d });
      });
    }
  }
  return pos;
}

export const REWRITE_PRESETS: Record<string, { axiom: string; rules: RewriteRule[]; steps: number }> = {
  segmented: {
    axiom: 'head',
    steps: 7,
    rules: [
      { name: 'head lays segment', match: 'head', replace: ['head', 'segment'], edges: [[0, 1]], ports: [1], p: 1 },
      { name: 'segment sprouts limb pair', match: 'segment', maxDegree: 2, replace: ['segment', 'limb', 'limb'], edges: [[0, 1], [0, 2]], p: 0.5 },
      { name: 'limb extends', match: 'limb', maxDegree: 1, replace: ['limb', 'limb'], edges: [[0, 1]], p: 0.35 },
    ],
  },
  radial: {
    axiom: 'core',
    steps: 5,
    rules: [
      { name: 'core buds arm', match: 'core', maxDegree: 4, replace: ['core', 'arm'], edges: [[0, 1]], p: 1 },
      { name: 'arm extends', match: 'arm', maxDegree: 1, replace: ['arm', 'arm'], edges: [[0, 1]], p: 0.8 },
      { name: 'arm forks', match: 'arm', maxDegree: 1, replace: ['arm', 'arm', 'arm'], edges: [[0, 1], [0, 2]], p: 0.15 },
    ],
  },
};
