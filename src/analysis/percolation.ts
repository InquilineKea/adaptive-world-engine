import type { World } from '../kernel/world';
import type { FieldSet } from '../laws/field';
import { bondGraph } from './geometry';
import { registerAnalysis } from './index';

class DSU {
  parent: Int32Array; size: Int32Array;
  constructor(n: number) { this.parent = new Int32Array(n).map((_, i) => i); this.size = new Int32Array(n).fill(1); }
  find(i: number): number { while (this.parent[i] !== i) { this.parent[i] = this.parent[this.parent[i]]; i = this.parent[i]; } return i; }
  union(a: number, b: number): number { a = this.find(a); b = this.find(b); if (a === b) return a; if (this.size[a] < this.size[b]) [a, b] = [b, a]; this.parent[b] = a; this.size[a] += this.size[b]; return a; }
}

export interface SitePercolation {
  /** occupied fraction of the open sites, ascending */
  p: number[];
  /** share of open sites in the largest cluster */
  largest: number[];
  /** mean size of the clusters other than the largest, weighted by size (the percolation susceptibility) */
  meanFinite: number[];
  /** smallest occupied fraction at which one cluster touches two opposite edges, or -1 */
  spanning: number;
  /** field value at that point */
  threshold: number;
  sites: number;
}
/**
 * Site percolation of the super-level sets of a field: sites are occupied from the highest value
 * down (Newman–Ziff union-find), 4-neighbour clusters. `open` marks sites that can be occupied.
 */
export function sitePercolation(f: ArrayLike<number>, w: number, h: number, open?: (k: number) => boolean, samples = 40): SitePercolation {
  const order: number[] = [];
  for (let k = 0; k < w * h; k++) if (!open || open(k)) order.push(k);
  order.sort((a, b) => f[b] - f[a] || a - b);
  const n = order.length, d = new DSU(w * h), on = new Uint8Array(w * h);
  // per-root edge contact flags: 1 left, 2 right, 4 top, 8 bottom
  const touch = new Uint8Array(w * h);
  const out: SitePercolation = { p: [], largest: [], meanFinite: [], spanning: -1, threshold: 0, sites: n };
  let big = 0, sumSq = 0;
  const every = Math.max(1, Math.floor(n / samples));
  for (let i = 0; i < n; i++) {
    const k = order[i], x = k % w, y = (k - x) / w;
    on[k] = 1; sumSq += 1;
    let flags = (x === 0 ? 1 : 0) | (x === w - 1 ? 2 : 0) | (y === 0 ? 4 : 0) | (y === h - 1 ? 8 : 0), root = k;
    for (const q of [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < h - 1 ? k + w : -1]) {
      if (q < 0 || !on[q]) continue;
      const ra = d.find(root), rb = d.find(q);
      if (ra === rb) continue;
      sumSq += 2 * d.size[ra] * d.size[rb];
      flags |= touch[ra] | touch[rb];
      root = d.union(ra, rb);
    }
    root = d.find(root);
    touch[root] |= flags;
    if (d.size[root] > big) big = d.size[root];
    if (out.spanning < 0 && ((touch[root] & 3) === 3 || (touch[root] & 12) === 12)) { out.spanning = (i + 1) / n; out.threshold = f[k]; }
    if ((i + 1) % every === 0 || i === n - 1) {
      out.p.push((i + 1) / n); out.largest.push(big / n);
      const rest = i + 1 - big;
      out.meanFinite.push(rest > 0 ? (sumSq - big * big) / rest : 0);
    }
  }
  return out;
}

export interface BondPercolation { p: number[]; largest: number[]; second: number[]; pc: number; molloyReed: number; nodes: number; edges: number }
/**
 * Bond percolation on a graph: keep each edge with probability p, averaged over `trials`
 * (own seeded generator, never the world's). `pc` is where the mean largest-cluster share
 * crosses one half; `molloyReed` is the random-graph estimate ⟨k⟩ / (⟨k²⟩ − ⟨k⟩).
 */
export function bondPercolation(n: number, ea: ArrayLike<number>, eb: ArrayLike<number>, trials = 12, steps = 24, seed = 1): BondPercolation {
  const E = ea.length, largest = new Float64Array(steps + 1), second = new Float64Array(steps + 1);
  let state = seed >>> 0 || 1;
  const rand = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
  const order = new Int32Array(E);
  for (let t = 0; t < trials; t++) {
    for (let i = 0; i < E; i++) order[i] = i;
    for (let i = E - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)), s = order[i]; order[i] = order[j]; order[j] = s; }
    const d = new DSU(n);
    let big = 1, added = 0;
    for (let s = 0; s <= steps; s++) {
      const want = Math.round((s / steps) * E);
      for (; added < want; added++) { const r = d.union(ea[order[added]], eb[order[added]]); if (d.size[r] > big) big = d.size[r]; }
      // the largest of the remaining pieces, which may tie with the largest
      let sec = 0, seenBig = false;
      for (let i = 0; i < n; i++) if (d.parent[i] === i) { const z = d.size[i]; if (z === big && !seenBig) seenBig = true; else if (z > sec) sec = z; }
      largest[s] += big / n / trials; second[s] += sec / n / trials;
    }
  }
  const p = Array.from({ length: steps + 1 }, (_, s) => s / steps);
  let pc = 1;
  for (let s = 1; s <= steps; s++) if (largest[s] >= 0.5) { const a = largest[s - 1], b = largest[s]; pc = p[s - 1] + ((0.5 - a) / (b - a || 1)) * (p[s] - p[s - 1]); break; }
  const deg = new Int32Array(n);
  for (let k = 0; k < E; k++) { deg[ea[k]]++; deg[eb[k]]++; }
  let k1 = 0, k2 = 0;
  for (let i = 0; i < n; i++) { k1 += deg[i]; k2 += deg[i] * deg[i]; }
  return { p, largest: [...largest], second: [...second], pc, molloyReed: k2 > k1 ? k1 / (k2 - k1) : 1, nodes: n, edges: E };
}

registerAnalysis({
  id: 'percolation',
  label: 'Percolation',
  doc: 'When does the world connect up? For a field: occupy sites from the highest value down and find the occupied fraction at which one cluster first spans the grid (an uncorrelated random field spans near 0.593; lower means the field is organised into connected structure). For tissue: delete bonds of the largest body at random and find the kept fraction at which it stops holding together, next to the random-graph estimate.',
  params: [{ key: 'field', label: 'field', default: '' }],
  applies: (w) => !!w.tryRes('fields') || !!w.tryRes('bonds'),
  run({ world, params }) {
    const fs = world.tryRes<FieldSet>('fields');
    if (fs) {
      const name = fs.fields.has(params.field) ? params.field : fs.names()[0], f = fs.fields.get(name)!;
      const r = sitePercolation(f, fs.w, fs.h, (k) => fs.material[k] !== 1);
      if (!r.sites) return { values: [], note: 'no open sites' };
      let lo = Infinity, hi = -Infinity;
      for (let k = 0; k < f.length; k++) if (fs.material[k] !== 1) { if (f[k] < lo) lo = f[k]; if (f[k] > hi) hi = f[k]; }
      if (!(hi > lo)) return { values: [{ label: 'open sites', value: r.sites }], note: `${name} has the same value (${lo}) at every open site, so there is no order in which to fill them` };
      let peak = 0;
      for (let i = 1; i < r.p.length; i++) if (r.meanFinite[i] > r.meanFinite[peak]) peak = i;
      return {
        values: [
          { label: 'open sites', value: r.sites },
          ...(r.spanning >= 0 ? [{ label: 'occupied fraction when a cluster first spans', value: r.spanning }, { label: `${name} at that point`, value: r.threshold }] : []),
          { label: 'occupied fraction at peak susceptibility', value: r.p[peak] },
          { label: 'peak mean finite-cluster size', value: r.meanFinite[peak], unit: 'sites' },
        ],
        curves: [
          { label: 'largest cluster', x: r.p, y: r.largest, xLabel: 'occupied fraction', yLabel: 'share of open sites' },
          { label: 'mean finite-cluster size', x: r.p, y: r.meanFinite, xLabel: 'occupied fraction', yLabel: 'sites' },
        ],
        note: r.spanning < 0 ? 'no cluster ever touches two opposite edges: walls block every crossing' : undefined,
      };
    }
    const g = bondGraph(world);
    const piece = g.pieces.reduce((a, b) => (b.length > a.length ? b : a), [] as number[]);
    if (piece.length < 8) return { values: [], note: 'needs a body of at least 8 bonded cells' };
    const idx = new Int32Array(g.n).fill(-1);
    piece.forEach((q, i) => (idx[q] = i));
    const ea: number[] = [], eb: number[] = [];
    for (let k = 0; k < g.ea.length; k++) if (idx[g.ea[k]] >= 0 && idx[g.eb[k]] >= 0) { ea.push(idx[g.ea[k]]); eb.push(idx[g.eb[k]]); }
    const r = bondPercolation(piece.length, ea, eb);
    return {
      values: [
        { label: 'cells in the largest body', value: r.nodes },
        { label: 'bonds', value: r.edges },
        { label: 'mean bonds per cell', value: (2 * r.edges) / r.nodes },
        { label: 'kept bond fraction where it falls apart', value: r.pc },
        { label: 'random-graph estimate (Molloy–Reed)', value: r.molloyReed },
      ],
      curves: [
        { label: 'largest piece', x: r.p, y: r.largest, xLabel: 'fraction of bonds kept', yLabel: 'share of cells' },
        { label: 'second largest piece', x: r.p, y: r.second, xLabel: 'fraction of bonds kept', yLabel: 'share of cells' },
      ],
      note: 'bonds are deleted in a copy of the graph (12 random orders, fixed seed); the living body is not touched',
    };
  },
});
