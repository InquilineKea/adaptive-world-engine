import type { World } from '../kernel/world';
import { Bonds, Cell } from '../morpho/tissue';
import { registerAnalysis, symmetricEigen } from './index';

/** Spectral and discrete-curvature geometry of the cell bond graph. Arrays are indexed by entity id. */
export interface TissueGeometry {
  cells: number;
  edges: number;
  /** connected pieces (β₀) and independent cycles of the bond graph (β₁ = E − V + β₀) */
  b0: number;
  b1: number;
  /** first and second non-constant Laplacian eigenvectors of each piece, rescaled to 0..1 */
  mode1: Float32Array;
  mode2: Float32Array;
  /** mean augmented Forman–Ricci curvature of each cell's bonds: 4 − deg(a) − deg(b) + 3·triangles */
  curvature: Float32Array;
  curvatureRange: [number, number];
  meanCurvature: number;
  /** algebraic connectivity λ₁ of the largest piece, and its size */
  gap: number;
  largest: number;
}

/** lowest two non-constant eigenpairs of a connected graph's Laplacian */
function lowModes(n: number, start: Int32Array, adj: Int32Array): { values: [number, number]; v1: Float64Array; v2: Float64Array } {
  if (n <= 120) {
    const L = new Float64Array(n * n);
    for (let i = 0; i < n; i++) { L[i * n + i] = start[i + 1] - start[i]; for (let k = start[i]; k < start[i + 1]; k++) L[i * n + adj[k]] = -1; }
    const e = symmetricEigen(L, n, true);
    return { values: [e.values[1], e.values[2] ?? e.values[1]], v1: e.vectors[1], v2: e.vectors[2] ?? e.vectors[1] };
  }
  // subspace iteration on cI − L, deflating the constant vector
  let c = 0;
  for (let i = 0; i < n; i++) c = Math.max(c, 2 * (start[i + 1] - start[i]));
  const V = [new Float64Array(n), new Float64Array(n)], tmp = new Float64Array(n);
  for (let i = 0; i < n; i++) { V[0][i] = Math.sin(1 + 0.7 * i); V[1][i] = Math.cos(2 + 1.3 * i); }
  const ortho = () => {
    for (let q = 0; q < 2; q++) {
      const v = V[q];
      let m = 0;
      for (let i = 0; i < n; i++) m += v[i];
      m /= n;
      for (let i = 0; i < n; i++) v[i] -= m;
      if (q === 1) { let d = 0; for (let i = 0; i < n; i++) d += v[i] * V[0][i]; for (let i = 0; i < n; i++) v[i] -= d * V[0][i]; }
      let s = 0;
      for (let i = 0; i < n; i++) s += v[i] * v[i];
      s = Math.sqrt(s) || 1;
      for (let i = 0; i < n; i++) v[i] /= s;
    }
  };
  const applyL = (v: Float64Array, out: Float64Array) => { for (let i = 0; i < n; i++) { let s = (start[i + 1] - start[i]) * v[i]; for (let k = start[i]; k < start[i + 1]; k++) s -= v[adj[k]]; out[i] = s; } };
  ortho();
  for (let it = 0; it < 400; it++) {
    for (const v of V) { applyL(v, tmp); for (let i = 0; i < n; i++) v[i] = c * v[i] - tmp[i]; }
    ortho();
  }
  const ray = (v: Float64Array) => { applyL(v, tmp); let s = 0; for (let i = 0; i < n; i++) s += v[i] * tmp[i]; return s; };
  return { values: [ray(V[0]), ray(V[1])], v1: V[0], v2: V[1] };
}

/** The living cell bond graph in local indices: CSR adjacency (sorted), edge list and connected pieces. */
export interface BondGraph { n: number; cells: ArrayLike<number>; ea: number[]; eb: number[]; start: Int32Array; adj: Int32Array; pieces: number[][] }
export function bondGraph(world: World): BondGraph {
  const bonds = world.res<Bonds>('bonds'), cells = world.query(Cell);
  const local = new Int32Array(world.nextId).fill(-1);
  for (let i = 0; i < cells.length; i++) local[cells[i]] = i;
  const n = cells.length, deg = new Int32Array(n + 1);
  const ea: number[] = [], eb: number[] = [];
  for (let k = 0; k < bonds.n; k++) {
    const a = local[bonds.a[k]], b = local[bonds.b[k]];
    if (a < 0 || b < 0 || a === b) continue;
    ea.push(a); eb.push(b); deg[a + 1]++; deg[b + 1]++;
  }
  const start = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) start[i + 1] = start[i] + deg[i + 1];
  const adj = new Int32Array(ea.length * 2), cur = start.slice(0, n);
  for (let k = 0; k < ea.length; k++) { adj[cur[ea[k]]++] = eb[k]; adj[cur[eb[k]]++] = ea[k]; }
  for (let i = 0; i < n; i++) adj.subarray(start[i], start[i + 1]).sort();
  const comp = new Int32Array(n).fill(-1), pieces: number[][] = [];
  for (let s = 0; s < n; s++) {
    if (comp[s] >= 0) continue;
    const list = [s];
    comp[s] = pieces.length;
    for (let h = 0; h < list.length; h++) for (let k = start[list[h]]; k < start[list[h] + 1]; k++) if (comp[adj[k]] < 0) { comp[adj[k]] = pieces.length; list.push(adj[k]); }
    pieces.push(list);
  }
  return { n, cells, ea, eb, start, adj, pieces };
}

export function tissueGeometry(world: World): TissueGeometry {
  const { n, cells, ea, eb, start, adj, pieces } = bondGraph(world), N = world.nextId;
  const g: TissueGeometry = { cells: n, edges: ea.length, b0: pieces.length, b1: ea.length - n + pieces.length, mode1: new Float32Array(N).fill(0.5), mode2: new Float32Array(N).fill(0.5), curvature: new Float32Array(N), curvatureRange: [0, 0], meanCurvature: 0, gap: 0, largest: 0 };
  const idx = new Int32Array(n);
  for (const list of pieces) {
    const m = list.length;
    const lead = m > g.largest;
    if (lead) { g.largest = m; g.gap = m === 2 ? 2 : 0; }
    if (m < 3) continue;
    list.forEach((q, i) => (idx[q] = i));
    const st = new Int32Array(m + 1), ad: number[] = [];
    list.forEach((q, i) => { for (let k = start[q]; k < start[q + 1]; k++) ad.push(idx[adj[k]]); st[i + 1] = ad.length; });
    const r = lowModes(m, st, Int32Array.from(ad));
    if (lead) g.gap = r.values[0];
    [r.v1, r.v2].forEach((v, which) => {
      let lo = Infinity, hi = -Infinity, big = 0;
      for (let i = 0; i < m; i++) { if (v[i] < lo) lo = v[i]; if (v[i] > hi) hi = v[i]; if (Math.abs(v[i]) > Math.abs(v[big])) big = i; }
      const flip = v[big] < 0, out = which ? g.mode2 : g.mode1; // eigenvectors have no sign: fix one
      for (let i = 0; i < m; i++) { const t = (v[i] - lo) / (hi - lo || 1); out[cells[list[i]]] = flip ? 1 - t : t; }
    });
  }
  // augmented Forman–Ricci curvature
  const sum = new Float64Array(n);
  let total = 0;
  for (let k = 0; k < ea.length; k++) {
    const a = ea[k], b = eb[k];
    let tri = 0, i = start[a], j = start[b];
    while (i < start[a + 1] && j < start[b + 1]) { if (adj[i] === adj[j]) { tri++; i++; j++; } else if (adj[i] < adj[j]) i++; else j++; }
    const F = 4 - (start[a + 1] - start[a]) - (start[b + 1] - start[b]) + 3 * tri;
    sum[a] += F; sum[b] += F; total += F;
  }
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const d = start[i + 1] - start[i], c = d ? sum[i] / d : 0;
    g.curvature[cells[i]] = c;
    if (d) { if (c < lo) lo = c; if (c > hi) hi = c; }
  }
  g.curvatureRange = lo <= hi ? [lo, hi] : [0, 0];
  g.meanCurvature = ea.length ? total / ea.length : 0;
  return g;
}

registerAnalysis({
  id: 'tissue.geometry',
  label: 'Network geometry',
  doc: 'Geometry of the cell bond graph: Betti numbers (pieces and independent cycles), the algebraic connectivity of the largest body (how hard it is to cut in two), and augmented Forman–Ricci curvature of the bonds (negative on bridges and necks, positive in dense clusters). The same quantities colour the body under "show".',
  applies: (w) => !!w.tryRes('bonds'),
  run({ world }) {
    const g = tissueGeometry(world);
    const [lo, hi] = g.curvatureRange, bins = 16, hist = new Array(bins).fill(0), xs = hist.map((_, i) => lo + ((i + 0.5) * (hi - lo)) / bins);
    for (const e of world.query(Cell)) hist[Math.min(bins - 1, Math.floor(((g.curvature[e] - lo) / (hi - lo || 1)) * bins))]++;
    return {
      values: [
        { label: 'cells', value: g.cells },
        { label: 'bonds', value: g.edges },
        { label: 'β₀ pieces', value: g.b0 },
        { label: 'β₁ independent cycles', value: g.b1 },
        { label: 'largest piece: cells', value: g.largest },
        { label: 'largest piece: algebraic connectivity λ₁', value: g.gap },
        { label: 'mean bond curvature', value: g.meanCurvature },
      ],
      curves: [{ label: 'cells by curvature', x: xs, y: hist, xLabel: 'Forman–Ricci curvature', yLabel: 'cells' }],
    };
  },
});
