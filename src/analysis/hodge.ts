import type { World } from '../kernel/world';
import type { FieldSet } from '../laws/field';
import { Cell } from '../morpho/tissue';
import { bondGraph } from './geometry';
import { registerAnalysis } from './index';

/** A 2-complex: oriented edges a→b and faces given as signed edge lists (their boundary). */
export interface Complex { nV: number; ea: ArrayLike<number>; eb: ArrayLike<number>; faces: { e: number[]; s: number[] }[] }
export interface HodgeParts {
  gradient: Float64Array;
  curl: Float64Array;
  harmonic: Float64Array;
  /** squared norms of the flow and of its three parts */
  energy: { total: number; gradient: number; curl: number; harmonic: number };
  /** vertex potential of the gradient part and face potential of the curl part */
  potential: Float64Array;
  /** circulation of the flow around each face */
  circulation: Float64Array;
}

function cg(apply: (x: Float64Array, out: Float64Array) => void, b: Float64Array, iters = 600): Float64Array {
  const n = b.length, x = new Float64Array(n), r = Float64Array.from(b), p = Float64Array.from(b), Ap = new Float64Array(n);
  let rr = 0, bb = 0;
  for (let i = 0; i < n; i++) { rr += r[i] * r[i]; bb += b[i] * b[i]; }
  if (bb === 0) return x;
  for (let it = 0; it < iters && rr > 1e-22 * bb; it++) {
    apply(p, Ap);
    let pAp = 0;
    for (let i = 0; i < n; i++) pAp += p[i] * Ap[i];
    if (pAp <= 0) break;
    const a = rr / pAp;
    let rn = 0;
    for (let i = 0; i < n; i++) { x[i] += a * p[i]; r[i] -= a * Ap[i]; rn += r[i] * r[i]; }
    const beta = rn / rr;
    rr = rn;
    for (let i = 0; i < n; i++) p[i] = r[i] + beta * p[i];
  }
  return x;
}

/**
 * Hodge decomposition of an edge flow f on a 2-complex: f = dφ (gradient: driven by a potential)
 * + δψ (curl: circulates around faces) + h (harmonic: circulates around holes, neither of the
 * others). The three parts are mutually orthogonal.
 */
export function hodge(K: Complex, f: ArrayLike<number>): HodgeParts {
  const E = K.ea.length, F = K.faces.length;
  const d0 = (phi: Float64Array, out: Float64Array) => { for (let e = 0; e < E; e++) out[e] = phi[K.eb[e]] - phi[K.ea[e]]; };
  const d0T = (g: ArrayLike<number>, out: Float64Array) => { out.fill(0); for (let e = 0; e < E; e++) { out[K.eb[e]] += g[e]; out[K.ea[e]] -= g[e]; } };
  const d1 = (g: ArrayLike<number>, out: Float64Array) => { for (let k = 0; k < F; k++) { const fc = K.faces[k]; let s = 0; for (let i = 0; i < fc.e.length; i++) s += fc.s[i] * g[fc.e[i]]; out[k] = s; } };
  const d1T = (psi: Float64Array, out: Float64Array) => { out.fill(0); for (let k = 0; k < F; k++) { const fc = K.faces[k]; for (let i = 0; i < fc.e.length; i++) out[fc.e[i]] += fc.s[i] * psi[k]; } };
  const tmpE = new Float64Array(E);
  const rhs0 = new Float64Array(K.nV);
  d0T(f, rhs0);
  const phi = cg((x, out) => { d0(x, tmpE); d0T(tmpE, out); }, rhs0);
  const gradient = new Float64Array(E);
  d0(phi, gradient);
  const circulation = new Float64Array(F);
  d1(f, circulation);
  const psi = cg((x, out) => { d1T(x, tmpE); d1(tmpE, out); }, circulation);
  const curl = new Float64Array(E);
  d1T(psi, curl);
  const harmonic = new Float64Array(E);
  const sq = (v: ArrayLike<number>) => { let s = 0; for (let e = 0; e < v.length; e++) s += v[e] * v[e]; return s; };
  for (let e = 0; e < E; e++) harmonic[e] = f[e] - gradient[e] - curl[e];
  return { gradient, curl, harmonic, potential: phi, circulation, energy: { total: sq(f), gradient: sq(gradient), curl: sq(curl), harmonic: sq(harmonic) } };
}

/** First Betti number of the complex over GF(2): independent loops not filled by faces. */
export function betti1(K: Complex): number {
  const E = K.ea.length, words = Math.ceil(E / 32);
  // components by union-find
  const parent = new Int32Array(K.nV).map((_, i) => i);
  const find = (i: number) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  let comps = K.nV;
  for (let e = 0; e < E; e++) { const a = find(K.ea[e]), b = find(K.eb[e]); if (a !== b) { parent[a] = b; comps--; } }
  const pivot = new Map<number, Uint32Array>();
  let rank = 0;
  for (const fc of K.faces) {
    const row = new Uint32Array(words);
    for (const e of fc.e) row[e >> 5] ^= 1 << (e & 31);
    for (;;) {
      let lead = -1;
      for (let w = words - 1; w >= 0; w--) if (row[w]) { lead = w * 32 + 31 - Math.clz32(row[w]); break; }
      if (lead < 0) break;
      const p = pivot.get(lead);
      if (!p) { pivot.set(lead, row); rank++; break; }
      for (let w = 0; w < words; w++) row[w] ^= p[w];
    }
  }
  return E - (K.nV - comps) - rank;
}

const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/** The cubical complex of the oscillating cells of a lattice world, and the wrapped phase differences along its edges. */
export function phaseComplex(fs: FieldSet, field = 'theta'): { K: Complex; flow: Float64Array } {
  const th = fs.get(field), w = fs.w, h = fs.h, id = new Int32Array(w * h).fill(-1);
  let nV = 0;
  for (let k = 0; k < w * h; k++) if (fs.material[k] >= 3) id[k] = nV++;
  const ea: number[] = [], eb: number[] = [], flow: number[] = [], right = new Int32Array(w * h).fill(-1), down = new Int32Array(w * h).fill(-1);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x;
    if (id[k] < 0) continue;
    if (x + 1 < w && id[k + 1] >= 0) { right[k] = ea.length; ea.push(id[k]); eb.push(id[k + 1]); flow.push(wrap(th[k + 1] - th[k])); }
    if (y + 1 < h && id[k + w] >= 0) { down[k] = ea.length; ea.push(id[k]); eb.push(id[k + w]); flow.push(wrap(th[k + w] - th[k])); }
  }
  const faces: Complex['faces'] = [];
  for (let y = 0; y + 1 < h; y++) for (let x = 0; x + 1 < w; x++) {
    const k = y * w + x;
    if (right[k] < 0 || down[k] < 0 || down[k + 1] < 0 || right[k + w] < 0) continue;
    faces.push({ e: [right[k], down[k + 1], right[k + w], down[k]], s: [1, 1, -1, -1] });
  }
  return { K: { nV, ea, eb, faces }, flow: Float64Array.from(flow) };
}

const CHANNELS = ['voltage', 'm0', 'm1', 'm2'] as const;
const channel = (world: World, name: string): ArrayLike<number> => { const C = world.view(Cell) as any; return name === 'voltage' ? C.v : C[name]; };

registerAnalysis({
  id: 'hodge',
  label: 'Hodge decomposition',
  doc: 'Splits a flow on the world\'s network into three orthogonal parts: gradient (driven by a potential), curl (circulating around small faces) and harmonic (circulating around holes). In oscillator worlds the flow is the phase difference between neighbours: curl counts phase vortices and the harmonic part is phase winding around a ring. In tissue the flow along each bond is carrier × difference of potential between the two cells (default: morphogen m1 moved by voltage) on the largest body, with triangles of mutually bonded cells as faces.',
  params: [
    { key: 'potential', label: 'potential', default: 'voltage', options: [...CHANNELS], only: 'tissue' },
    { key: 'carrier', label: 'carrier', default: 'm1', options: ['m1', 'm0', 'm2', 'voltage', 'none'], only: 'tissue' },
  ],
  applies: (w) => !!w.tryRes('bonds') || !!w.tryRes<FieldSet>('fields')?.fields.has('theta'),
  run({ world, params }) {
    const fs = world.tryRes<FieldSet>('fields');
    const share = (r: HodgeParts) => { const t = r.energy.total || 1; return [
      { label: 'gradient share of flow energy', value: r.energy.gradient / t },
      { label: 'curl share', value: r.energy.curl / t },
      { label: 'harmonic share', value: r.energy.harmonic / t },
    ]; };
    if (fs?.fields.has('theta')) {
      const { K, flow } = phaseComplex(fs);
      if (K.ea.length < 4) return { values: [], note: 'no oscillating cells' };
      const r = hodge(K, flow);
      if (!(r.energy.total > 1e-20)) return { values: [{ label: 'oscillating cells', value: K.nV }], note: 'no flow: every oscillator has the same phase' };
      let plus = 0, minus = 0;
      for (const c of r.circulation) if (c > Math.PI) plus++; else if (c < -Math.PI) minus++;
      return {
        values: [
          { label: 'oscillating cells', value: K.nV },
          { label: 'β₁ holes in the oscillating region', value: betti1(K) },
          { label: 'phase vortices (+)', value: plus },
          { label: 'phase vortices (−)', value: minus },
          ...share(r),
          { label: 'harmonic flow, root-mean-square per link', value: Math.sqrt(r.energy.harmonic / K.ea.length), unit: 'rad' },
        ],
        note: 'a harmonic share near zero means every ring is phase-locked without winding; a wave travelling around a ring shows up as harmonic flow',
      };
    }
    const g = bondGraph(world);
    const piece = g.pieces.reduce((a, b) => (b.length > a.length ? b : a), [] as number[]);
    if (piece.length < 4) return { values: [], note: 'needs a body of at least 4 bonded cells' };
    const idx = new Int32Array(g.n).fill(-1);
    piece.forEach((q, i) => (idx[q] = i));
    const pot = channel(world, CHANNELS.includes(params.potential) ? params.potential : 'voltage'), car = params.carrier === 'none' ? null : channel(world, ['m0', 'm1', 'm2', 'voltage'].includes(params.carrier) ? params.carrier : 'm1');
    const ea: number[] = [], eb: number[] = [], flow: number[] = [], edgeId = new Map<number, number>();
    for (let k = 0; k < g.ea.length; k++) {
      const a = idx[g.ea[k]], b = idx[g.eb[k]];
      if (a < 0 || b < 0) continue;
      const lo = Math.min(a, b), hi = Math.max(a, b), ca = g.cells[piece[lo]], cb = g.cells[piece[hi]];
      if (edgeId.has(lo * piece.length + hi)) continue;
      edgeId.set(lo * piece.length + hi, ea.length);
      ea.push(lo); eb.push(hi);
      flow.push((car ? 0.5 * (car[ca] + car[cb]) : 1) * (pot[cb] - pot[ca]));
    }
    // triangles a < b < c of mutually bonded cells
    const nb: number[][] = piece.map(() => []);
    for (let e = 0; e < ea.length; e++) nb[ea[e]].push(eb[e]);
    const faces: Complex['faces'] = [], n = piece.length;
    for (let a = 0; a < n; a++) for (const b of nb[a]) for (const c of nb[b]) {
      const ac = edgeId.get(a * n + c);
      if (ac === undefined) continue;
      faces.push({ e: [edgeId.get(a * n + b)!, edgeId.get(b * n + c)!, ac], s: [1, 1, -1] });
    }
    const K: Complex = { nV: n, ea, eb, faces }, r = hodge(K, Float64Array.from(flow));
    if (!(r.energy.total > 1e-20)) return { values: [{ label: 'cells in the largest body', value: n }, { label: 'bonds', value: ea.length }], note: 'no flow: the chosen potential is the same in every cell (or the carrier is absent), so there is nothing to decompose' };
    return {
      values: [
        { label: 'cells in the largest body', value: n },
        { label: 'bonds', value: ea.length },
        { label: 'triangles', value: faces.length },
        ...(ea.length <= 4000 ? [{ label: 'β₁ loops not filled by triangles', value: betti1(K) }] : []),
        ...share(r),
        { label: 'flow, root-mean-square per bond', value: Math.sqrt(r.energy.total / (ea.length || 1)) },
      ],
      note: car ? 'with carrier "none" the flow is a pure gradient by construction; a carrier makes circulation possible' : 'pure gradient by construction: use this as a check',
    };
  },
});
