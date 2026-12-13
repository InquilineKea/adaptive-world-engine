import { Transform } from '../kernel/hierarchy';
import type { World } from '../kernel/world';
import type { FieldSet } from '../laws/field';
import { Cell } from '../morpho/tissue';
import { registerAnalysis } from './index';

/** A non-negative density on a w×h grid of square cells of side `cell`, normalised to total mass 1. */
export interface Density { w: number; h: number; cell: number; p: Float64Array; mass: number }

export function normalise(v: ArrayLike<number>, w: number, h: number, cell: number): Density {
  const p = new Float64Array(w * h);
  let mass = 0;
  for (let k = 0; k < p.length; k++) { p[k] = Math.max(0, v[k]); mass += p[k]; }
  if (mass > 0) for (let k = 0; k < p.length; k++) p[k] /= mass;
  return { w, h, cell, p, mass };
}

/** KL(p‖q) and Jensen–Shannon divergence in bits, and the Fisher–Rao geodesic distance 2·arccos Σ√(pq) in radians. */
export function divergences(p: ArrayLike<number>, q: ArrayLike<number>): { kl: number; js: number; fisherRao: number } {
  let kl = 0, js = 0, bc = 0;
  const floor = 1e-12;
  for (let k = 0; k < p.length; k++) {
    const a = p[k], b = q[k], m = 0.5 * (a + b);
    if (a > 0) { kl += a * Math.log2(a / Math.max(b, floor)); js += 0.5 * a * Math.log2(a / m); }
    if (b > 0) js += 0.5 * b * Math.log2(b / m);
    bc += Math.sqrt(a * b);
  }
  return { kl, js: Math.max(0, js), fisherRao: 2 * Math.acos(Math.min(1, bc)) };
}

/** transport cost ⟨P, |x−y|²⟩ of the entropic plan between two densities on the same grid (separable Gaussian kernel) */
function entropicCost(a: Float64Array, b: Float64Array, w: number, h: number, cell: number, eps: number, iters: number): number {
  const kern = (n: number) => { const K = new Float64Array(n * n), D = new Float64Array(n * n); for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const d2 = ((i - j) * cell) ** 2; K[i * n + j] = Math.exp(-d2 / eps); D[i * n + j] = d2 * K[i * n + j]; } return { K, D }; };
  const X = kern(w), Y = kern(h), n = w * h, tmp = new Float64Array(n);
  // out = (Ay ⊗ Ax) v, rows are y
  const apply = (Ax: Float64Array, Ay: Float64Array, v: Float64Array, out: Float64Array) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let j = 0; j < w; j++) s += Ax[x * w + j] * v[y * w + j]; tmp[y * w + x] = s; }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let j = 0; j < h; j++) s += Ay[y * h + j] * tmp[j * w + x]; out[y * w + x] = s; }
  };
  const u = new Float64Array(n).fill(1), v = new Float64Array(n).fill(1), Kv = new Float64Array(n), Ku = new Float64Array(n);
  for (let it = 0; it < iters; it++) {
    apply(X.K, Y.K, v, Kv);
    for (let k = 0; k < n; k++) u[k] = a[k] > 0 ? a[k] / Math.max(Kv[k], 1e-300) : 0;
    apply(X.K, Y.K, u, Ku);
    for (let k = 0; k < n; k++) v[k] = b[k] > 0 ? b[k] / Math.max(Ku[k], 1e-300) : 0;
  }
  let cost = 0;
  apply(X.D, Y.K, v, Kv);
  for (let k = 0; k < n; k++) cost += u[k] * Kv[k];
  apply(X.K, Y.D, v, Kv);
  for (let k = 0; k < n; k++) cost += u[k] * Kv[k];
  return cost;
}

/**
 * Debiased entropic 2-Wasserstein distance between two normalised densities on the same grid:
 * √(C(a,b) − ½C(a,a) − ½C(b,b)) with C the Sinkhorn transport cost. In length units of the grid.
 * `blur` is the entropic smoothing length in grid cells.
 */
export function sinkhornDistance(a: Density, b: Density, blur = 2, iters = 200): number {
  if (!a.mass || !b.mass) return 0;
  const eps = (blur * a.cell) ** 2, c = (p: Float64Array, q: Float64Array) => entropicCost(p, q, a.w, a.h, a.cell, eps, iters);
  return Math.sqrt(Math.max(0, c(a.p, b.p) - 0.5 * c(a.p, a.p) - 0.5 * c(b.p, b.p)));
}

/** The density a world offers for comparison: a named field, or cell counts projected on the x–y plane. */
export function worldDensity(world: World, field: string): Density | null {
  const fs = world.tryRes<FieldSet>('fields');
  if (fs) {
    const f = fs.fields.get(field) ?? fs.fields.get(fs.names()[0]);
    if (!f) return null;
    // block-sum to at most 32 cells a side so the transport solve stays interactive
    const k = Math.max(1, Math.ceil(Math.max(fs.w, fs.h) / 32)), w = Math.ceil(fs.w / k), h = Math.ceil(fs.h / k), v = new Float64Array(w * h);
    for (let y = 0; y < fs.h; y++) for (let x = 0; x < fs.w; x++) v[Math.floor(y / k) * w + Math.floor(x / k)] += Math.max(0, f[y * fs.w + x]);
    return normalise(v, w, h, fs.cell * k);
  }
  if (!world.tryRes('bonds')) return null;
  const n = 32, R = 32, cell = (2 * R) / n, v = new Float64Array(n * n), T = world.view(Transform);
  for (const e of world.query(Cell)) { const x = Math.floor((T.x[e] + R) / cell), y = Math.floor((T.y[e] + R) / cell); if (x >= 0 && y >= 0 && x < n && y < n) v[y * n + x]++; }
  return normalise(v, n, n, cell);
}

registerAnalysis({
  id: 'transport',
  label: 'Transport & divergence',
  doc: 'How far an intervention moves the world, as a distance between distributions. Two twins run from the present with the same random numbers, one with the intervention. Compares a field (or, for tissue, where the cells are) between them: Wasserstein distance by debiased Sinkhorn (how far mass moved, in world units), Jensen–Shannon and KL divergence (bits), and the Fisher–Rao distance.',
  params: [
    { key: 'field', label: 'field', default: '' },
    { key: 'command', label: 'intervention', default: null },
    { key: 'horizon', label: 'horizon (ticks)', default: 400 },
  ],
  applies: (w) => !!w.tryRes('fields') || !!w.tryRes('bonds'),
  run({ fork, params, world }) {
    if (!params.command) return { values: [], note: 'choose an intervention' };
    const horizon = Math.max(8, +params.horizon || 400), steps = 8, every = Math.max(1, Math.round(horizon / steps));
    const base = fork(), pert = fork();
    pert.command(params.command.type, params.command.payload);
    const t: number[] = [], W: number[] = [], JS: number[] = [];
    let last = { kl: 0, js: 0, fisherRao: 0 }, massRatio = 1;
    for (let i = 1; i <= steps; i++) {
      base.run(every); pert.run(every);
      const a = worldDensity(base, params.field), b = worldDensity(pert, params.field);
      if (!a || !b) return { values: [], note: 'nothing to compare in this world' };
      if (!a.mass || !b.mass) return { values: [], note: 'this field has no positive mass in one of the twins, so there is no distribution to compare; choose another field' };
      last = divergences(b.p, a.p);
      massRatio = a.mass ? b.mass / a.mass : 0;
      t.push(i * every * world.dt); W.push(sinkhornDistance(a, b, 2, 60)); JS.push(last.js);
    }
    return {
      values: [
        { label: 'Wasserstein distance at horizon', value: W[W.length - 1], unit: 'length' },
        { label: 'largest Wasserstein distance', value: Math.max(...W), unit: 'length' },
        { label: 'Jensen–Shannon divergence', value: last.js, unit: 'bits' },
        { label: 'KL(perturbed ‖ baseline)', value: last.kl, unit: 'bits' },
        { label: 'Fisher–Rao distance', value: last.fisherRao, unit: 'rad' },
        { label: 'total mass, perturbed / baseline', value: massRatio },
      ],
      curves: [
        { label: 'Wasserstein distance', x: t, y: W, xLabel: 'time since intervention', yLabel: 'length' },
        { label: 'Jensen–Shannon divergence', x: t, y: JS, xLabel: 'time since intervention', yLabel: 'bits' },
      ],
      note: 'distances compare shapes after normalising each to total mass 1; the mass ratio is reported separately',
    };
  },
});
