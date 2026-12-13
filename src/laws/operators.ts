import { Rng, hashString } from '../kernel/rng';
import { ExprError, identifiers, JS_PRELUDE, parse, toJS } from './expr';
import type { FieldSet } from './field';

/**
 * physical  - discretises a real physical law; verified against an analytic solution in tests/
 * model     - an established mathematical model, verified against known results (no claim about nature)
 * fictional - invented or user-defined law; internally consistent mathematics only
 */
export type Provenance = 'physical' | 'model' | 'fictional';
export const PROVENANCE_RANK: Record<Provenance, number> = { physical: 0, model: 1, fictional: 2 };

export interface ParamDef {
  key: string;
  kind: 'number' | 'field' | 'expr' | 'text' | 'scalar';
  default: number | string;
  min?: number;
  max?: number;
  doc?: string;
}

export interface OperatorSpec {
  id: string;
  type: string;
  enabled?: boolean;
  params: Record<string, number | string>;
  /** optional expression (x, y, zone, t, fields, scalars) multiplying this operator's strength per cell */
  mask?: string;
  note?: string;
}

export interface LawSpec {
  operators: OperatorSpec[];
  /** minimum explicit substeps per world tick (raised automatically for stiff diffusion) */
  substeps?: number;
  clamp?: Record<string, [number, number]>;
}

export interface BuiltOperator {
  /** add time-derivative contributions into ctx.deriv(...) */
  rate?(time: number): void;
  /** direct state update after integration (noise, automata, controllers) */
  post?(dt: number, time: number): void;
  /** 1/time scale of the fastest explicit mode; used to choose substeps */
  stiffness?: number;
}

export interface BuildCtx {
  fs: FieldSet;
  rng: () => Rng;
  deriv(field: string): Float32Array;
  /** per-cell kernel: out[k] (+)= expr for every non-wall cell */
  cellFn(expr: string): (out: Float32Array, add: boolean, time: number) => void;
  /** mask buffer for the operator being built (null = uniform 1); refreshed before rate/post */
  mask: Float32Array | null;
  num(key: string): number;
  str(key: string): string;
}

export interface OperatorType {
  type: string;
  label: string;
  symbol: string;
  doc: string;
  provenance: Provenance;
  validatedBy?: string;
  params: ParamDef[];
  build(ctx: BuildCtx): BuiltOperator;
}

const types = new Map<string, OperatorType>();
export function registerOperator(t: OperatorType): OperatorType {
  types.set(t.type, t);
  return t;
}
export function operatorType(type: string): OperatorType | undefined {
  return types.get(type);
}
export function operatorTypes(): OperatorType[] {
  return [...types.values()];
}
export function defaultSpec(type: string, id: string): OperatorSpec {
  const t = types.get(type);
  if (!t) throw new Error(`unknown operator type ${type}`);
  const params: Record<string, number | string> = {};
  for (const p of t.params) params[p.key] = p.default;
  return { id, type, enabled: true, params };
}

/** Build a per-cell kernel from an expression. Variables: fields, scalars, x, y (0..1), zone, t. */
export function compileCellFn(fs: FieldSet, src: string): { fn: (out: Float32Array, add: boolean, time: number) => void; dynamic: boolean } {
  const ast = parse(src);
  const ids = identifiers(ast);
  const fieldNames = fs.names();
  const used: string[] = [];
  let dynamic = false;
  const body = toJS(ast, (name) => {
    if (name === 'x' || name === 'y' || name === 'zone') return name;
    if (name === 't') {
      dynamic = true;
      return 'time';
    }
    if (fieldNames.includes(name)) {
      dynamic = true;
      if (!used.includes(name)) used.push(name);
      return `f${used.indexOf(name)}[k]`;
    }
    if (name in fs.scalars) {
      dynamic = true;
      return `S[${JSON.stringify(name)}]`;
    }
    return null;
  });
  void ids;
  const code = `${JS_PRELUDE}
    const W = fs.w, H = fs.h, M = fs.material, S = fs.scalars;
    ${used.map((n, i) => `const f${i} = fs.fields.get(${JSON.stringify(n)});`).join('\n')}
    for (let j = 0, k = 0; j < H; j++) { const y = (j + 0.5) / H;
      for (let i = 0; i < W; i++, k++) { const zone = M[k]; if (zone === 1) continue; const x = (i + 0.5) / W;
        const v = ${body};
        if (add) out[k] += v; else out[k] = v; } }`;
  const raw = new Function('fs', 'out', 'add', 'time', code) as (fs: FieldSet, out: Float32Array, add: boolean, time: number) => void;
  return { fn: (out, add, time) => raw(fs, out, add, time), dynamic };
}

// ---------------------------------------------------------------------------
// Built-in operators
// ---------------------------------------------------------------------------

registerOperator({
  type: 'diffusion',
  label: 'Diffusion',
  symbol: 'D∇²u',
  doc: '∂u/∂t = ∇·(D m ∇u). Conservative 5-point stencil; walls and non-wrapping borders are no-flux.',
  provenance: 'physical',
  validatedBy: 'laws.test: sine-mode decay and mass conservation',
  params: [
    { key: 'field', kind: 'field', default: 'u' },
    { key: 'D', kind: 'number', default: 0.2, min: 0, max: 5 },
  ],
  build(ctx) {
    const { fs } = ctx;
    const name = ctx.str('field');
    const D = ctx.num('D');
    const d = ctx.deriv(name);
    const inv = 1 / (fs.cell * fs.cell);
    return {
      stiffness: 4 * D * inv,
      rate() {
        const f = fs.get(name);
        const W = fs.w, H = fs.h, M = fs.material, wrap = fs.wrap, mask = ctx.mask;
        for (let j = 0, k = 0; j < H; j++)
          for (let i = 0; i < W; i++, k++) {
            if (M[k] === 1) continue;
            const u = f[k];
            const m = mask ? mask[k] : 1;
            let acc = 0;
            for (let q = 0; q < 4; q++) {
              let ni = i, nj = j;
              if (q === 0) ni--; else if (q === 1) ni++; else if (q === 2) nj--; else nj++;
              if (ni < 0 || ni >= W) { if (!wrap) continue; ni = (ni + W) % W; }
              if (nj < 0 || nj >= H) { if (!wrap) continue; nj = (nj + H) % H; }
              const n = nj * W + ni;
              if (M[n] === 1) continue;
              acc += (mask ? 0.5 * (m + mask[n]) : 1) * (f[n] - u);
            }
            d[k] += D * inv * acc;
          }
      },
    };
  },
});

registerOperator({
  type: 'advection',
  label: 'Advection',
  symbol: '−∇·(vu)',
  doc: '∂u/∂t = −∇·(v u) with first-order upwind fluxes (conservative). vx, vy are expressions and may depend on any field.',
  provenance: 'physical',
  validatedBy: 'laws.test: pulse transport speed and mass conservation',
  params: [
    { key: 'field', kind: 'field', default: 'u' },
    { key: 'vx', kind: 'expr', default: '0.5' },
    { key: 'vy', kind: 'expr', default: '0' },
  ],
  build(ctx) {
    const { fs } = ctx;
    const name = ctx.str('field');
    const d = ctx.deriv(name);
    const vxFn = ctx.cellFn(ctx.str('vx'));
    const vyFn = ctx.cellFn(ctx.str('vy'));
    const vx = new Float32Array(fs.w * fs.h);
    const vy = new Float32Array(fs.w * fs.h);
    const inv = 1 / fs.cell;
    return {
      rate(time) {
        vxFn(vx, false, time);
        vyFn(vy, false, time);
        const f = fs.get(name);
        const W = fs.w, H = fs.h, M = fs.material, wrap = fs.wrap, mask = ctx.mask;
        for (let j = 0, k = 0; j < H; j++)
          for (let i = 0; i < W; i++, k++) {
            if (M[k] === 1) continue;
            // +x face
            let ni = i + 1;
            if (ni < W || wrap) {
              ni %= W;
              const n = j * W + ni;
              if (M[n] !== 1) {
                let v = 0.5 * (vx[k] + vx[n]);
                if (mask) v *= 0.5 * (mask[k] + mask[n]);
                const flux = (v > 0 ? f[k] : f[n]) * v * inv;
                d[k] -= flux;
                d[n] += flux;
              }
            }
            let nj = j + 1;
            if (nj < H || wrap) {
              nj %= H;
              const n = nj * W + i;
              if (M[n] !== 1) {
                let v = 0.5 * (vy[k] + vy[n]);
                if (mask) v *= 0.5 * (mask[k] + mask[n]);
                const flux = (v > 0 ? f[k] : f[n]) * v * inv;
                d[k] -= flux;
                d[n] += flux;
              }
            }
          }
      },
    };
  },
});

registerOperator({
  type: 'reaction',
  label: 'Reaction term',
  symbol: 'f(u,v,…)',
  doc: '∂field/∂t += expr. The expression may use every field, scalar, x, y (0..1), zone and t.',
  provenance: 'fictional',
  params: [
    { key: 'field', kind: 'field', default: 'u' },
    { key: 'expr', kind: 'expr', default: '-0.1*u' },
  ],
  build(ctx) {
    const d = ctx.deriv(ctx.str('field'));
    const fn = ctx.cellFn(ctx.mask ? `(${ctx.str('expr')})` : ctx.str('expr'));
    const tmp = ctx.mask ? new Float32Array(d.length) : null;
    return {
      rate(time) {
        if (!tmp) return fn(d, true, time);
        fn(tmp, false, time);
        const m = ctx.mask!;
        for (let k = 0; k < tmp.length; k++) d[k] += tmp[k] * m[k];
      },
    };
  },
});

registerOperator({
  type: 'exchange',
  label: 'Conservative exchange',
  symbol: 'a ⇄ b',
  doc: 'State-dependent coupling: moves quantity from field `from` to field `to` at local rate expr (what leaves one enters the other).',
  provenance: 'fictional',
  params: [
    { key: 'from', kind: 'field', default: 'u' },
    { key: 'to', kind: 'field', default: 'v' },
    { key: 'rate', kind: 'expr', default: 'u*v' },
    { key: 'yield', kind: 'number', default: 1, min: 0, max: 1, doc: 'fraction arriving in `to`' },
  ],
  build(ctx) {
    const a = ctx.deriv(ctx.str('from'));
    const b = ctx.deriv(ctx.str('to'));
    const y = ctx.num('yield');
    const fn = ctx.cellFn(ctx.str('rate'));
    const tmp = new Float32Array(a.length);
    return {
      rate(time) {
        fn(tmp, false, time);
        const m = ctx.mask;
        for (let k = 0; k < tmp.length; k++) {
          const r = m ? tmp[k] * m[k] : tmp[k];
          a[k] -= r;
          b[k] += r * y;
        }
      },
    };
  },
});

registerOperator({
  type: 'kuramoto',
  label: 'Oscillatory coupling',
  symbol: 'K Σ sin(θⱼ−θᵢ)',
  doc: 'Kuramoto phase coupling: ∂θᵢ/∂t = ω + K Σⱼ wᵢⱼ sin(θⱼ − θᵢ) over lattice neighbours or the graph links. Optional Hebbian plasticity adapts graph weights: ẇ = ε(cos Δθ − w).',
  provenance: 'model',
  validatedBy: 'laws.test: two-oscillator locking threshold and locked phase lag',
  params: [
    { key: 'field', kind: 'field', default: 'theta' },
    { key: 'omega', kind: 'expr', default: '1' },
    { key: 'K', kind: 'number', default: 0.5, min: -5, max: 5 },
    { key: 'topology', kind: 'text', default: 'lattice', doc: 'lattice | graph | both' },
    { key: 'plasticity', kind: 'number', default: 0, min: 0, max: 2 },
  ],
  build(ctx) {
    const { fs } = ctx;
    const name = ctx.str('field');
    const d = ctx.deriv(name);
    const K = ctx.num('K');
    const topo = ctx.str('topology');
    const eps = ctx.num('plasticity');
    const omega = ctx.cellFn(ctx.str('omega'));
    return {
      rate(time) {
        omega(d, true, time);
        const f = fs.get(name);
        const mask = ctx.mask;
        if (topo !== 'graph') {
          const W = fs.w, H = fs.h, M = fs.material, wrap = fs.wrap;
          for (let j = 0, k = 0; j < H; j++)
            for (let i = 0; i < W; i++, k++) {
              if (M[k] === 1) continue;
              for (let q = 0; q < 2; q++) {
                let ni = i + (q === 0 ? 1 : 0), nj = j + (q === 1 ? 1 : 0);
                if (ni >= W) { if (!wrap || W < 3) continue; ni = 0; }
                if (nj >= H) { if (!wrap || H < 3) continue; nj = 0; }
                const n = nj * W + ni;
                if (M[n] === 1) continue;
                const s = K * (mask ? 0.5 * (mask[k] + mask[n]) : 1) * Math.sin(f[n] - f[k]);
                d[k] += s;
                d[n] -= s;
              }
            }
        }
        if (topo !== 'lattice') {
          const g = fs.graph;
          for (let e = 0; e < g.a.length; e++) {
            const a = g.a[e], b = g.b[e];
            const s = K * g.w[e] * (mask ? 0.5 * (mask[a] + mask[b]) : 1) * Math.sin(f[b] - f[a]);
            d[a] += s;
            d[b] -= s;
          }
        }
      },
      post(dt) {
        const f = fs.get(name);
        if (eps > 0 && topo !== 'lattice') {
          const g = fs.graph;
          for (let e = 0; e < g.a.length; e++) g.w[e] += dt * eps * (Math.cos(f[g.b[e]] - f[g.a[e]]) - g.w[e]);
        }
        // keep phases bounded for float32 precision
        const TWO_PI = 2 * Math.PI;
        for (let k = 0; k < f.length; k++) if (f[k] > 64 || f[k] < -64) f[k] -= TWO_PI * Math.round(f[k] / TWO_PI);
      },
    };
  },
});

registerOperator({
  type: 'stochastic',
  label: 'Stochastic forcing',
  symbol: 'σ dW',
  doc: 'Euler–Maruyama noise: u += σ √dt 𝒩(0,1) (additive) or u += σ u √dt 𝒩(0,1) (multiplicative). Seeded and replayable.',
  provenance: 'model',
  validatedBy: 'laws.test: variance grows as σ² t',
  params: [
    { key: 'field', kind: 'field', default: 'u' },
    { key: 'sigma', kind: 'number', default: 0.05, min: 0, max: 2 },
    { key: 'multiplicative', kind: 'number', default: 0, min: 0, max: 1 },
  ],
  build(ctx) {
    const { fs } = ctx;
    const name = ctx.str('field');
    const sigma = ctx.num('sigma');
    const mult = ctx.num('multiplicative') > 0.5;
    return {
      post(dt) {
        const f = fs.get(name);
        const r = ctx.rng();
        const s = sigma * Math.sqrt(dt);
        const M = fs.material, mask = ctx.mask;
        for (let k = 0; k < f.length; k++) {
          if (M[k] === 1) continue;
          const n = r.normal() * s * (mask ? mask[k] : 1);
          f[k] += mult ? f[k] * n : n;
        }
      },
    };
  },
});

registerOperator({
  type: 'graph',
  label: 'Graph interaction',
  symbol: 'Σ wᵢⱼ(uⱼ−uᵢ)',
  doc: 'Non-local diffusive coupling along seeded random long-range links between cells ("wormholes"). Conservative.',
  provenance: 'fictional',
  params: [
    { key: 'field', kind: 'field', default: 'u' },
    { key: 'strength', kind: 'number', default: 0.5, min: 0, max: 5 },
    { key: 'links', kind: 'number', default: 64, min: 0, max: 4096 },
    { key: 'seed', kind: 'number', default: 1 },
  ],
  build(ctx) {
    const { fs } = ctx;
    const name = ctx.str('field');
    const d = ctx.deriv(name);
    const s = ctx.num('strength');
    const r = new Rng(hashString('graph') ^ ctx.num('seed'));
    const n = Math.floor(ctx.num('links'));
    const A = new Int32Array(n), B = new Int32Array(n);
    let made = 0;
    for (let tries = 0; made < n && tries < n * 20; tries++) {
      const a = r.int(fs.w * fs.h), b = r.int(fs.w * fs.h);
      if (a === b || fs.material[a] === 1 || fs.material[b] === 1) continue;
      A[made] = a;
      B[made++] = b;
    }
    return {
      stiffness: 0,
      rate() {
        const f = fs.get(name);
        const mask = ctx.mask;
        for (let e = 0; e < made; e++) {
          const a = A[e], b = B[e];
          const q = s * (mask ? 0.5 * (mask[a] + mask[b]) : 1) * (f[b] - f[a]);
          d[a] += q;
          d[b] -= q;
        }
      },
    };
  },
});

registerOperator({
  type: 'feedback',
  label: 'Adaptive feedback',
  symbol: 'ṗ = g(p*−⟨m⟩)',
  doc: 'Homeostatic controller on a global scalar: ṗ = gain·(setpoint − mean(measure)). Other operators can use the scalar by name, closing the loop.',
  provenance: 'fictional',
  params: [
    { key: 'scalar', kind: 'scalar', default: 'p' },
    { key: 'measure', kind: 'expr', default: 'u' },
    { key: 'setpoint', kind: 'number', default: 0.5 },
    { key: 'gain', kind: 'number', default: 0.1, min: -5, max: 5 },
    { key: 'min', kind: 'number', default: 0 },
    { key: 'max', kind: 'number', default: 1 },
  ],
  build(ctx) {
    const { fs } = ctx;
    const key = ctx.str('scalar');
    if (!(key in fs.scalars)) fs.scalars[key] = 0;
    const fn = ctx.cellFn(ctx.str('measure'));
    const tmp = new Float32Array(fs.w * fs.h);
    const set = ctx.num('setpoint'), gain = ctx.num('gain'), lo = ctx.num('min'), hi = ctx.num('max');
    return {
      post(dt, time) {
        fn(tmp, false, time);
        let s = 0, n = 0;
        const M = fs.material, mask = ctx.mask;
        for (let k = 0; k < tmp.length; k++) {
          if (M[k] === 1) continue;
          const w = mask ? mask[k] : 1;
          s += tmp[k] * w;
          n += w;
        }
        const mean = n > 0 ? s / n : 0;
        const v = fs.scalars[key] + dt * gain * (set - mean);
        fs.scalars[key] = v < lo ? lo : v > hi ? hi : v;
      },
    };
  },
});

registerOperator({
  type: 'automaton',
  label: 'Cellular automaton',
  symbol: 'B/S',
  doc: 'Synchronous outer-totalistic rule (e.g. B3/S23) applied to the field thresholded at 0.5, once every `period` ticks.',
  provenance: 'model',
  validatedBy: 'laws.test: Life blinker and block',
  params: [
    { key: 'field', kind: 'field', default: 'u' },
    { key: 'rule', kind: 'text', default: 'B3/S23' },
    { key: 'period', kind: 'number', default: 4, min: 1, max: 120 },
  ],
  build(ctx) {
    const { fs } = ctx;
    const name = ctx.str('field');
    const m = /^B(\d*)\/S(\d*)$/i.exec(ctx.str('rule').trim());
    if (!m) throw new ExprError('rule must look like B3/S23');
    const born = new Uint8Array(9), stay = new Uint8Array(9);
    for (const c of m[1]) born[+c] = 1;
    for (const c of m[2]) stay[+c] = 1;
    const period = Math.max(1, Math.floor(ctx.num('period')));
    const next = new Float32Array(fs.w * fs.h);
    return {
      post(dt, time) {
        // derived from simulation time (not a private counter) so snapshots stay exact
        if (Math.round(time / dt) % period !== 0) return;
        const f = fs.get(name);
        const W = fs.w, H = fs.h, wrap = fs.wrap, M = fs.material, mask = ctx.mask;
        for (let j = 0, k = 0; j < H; j++)
          for (let i = 0; i < W; i++, k++) {
            if (M[k] === 1 || (mask && mask[k] <= 0)) { next[k] = f[k]; continue; }
            let c = 0;
            for (let dj = -1; dj <= 1; dj++)
              for (let di = -1; di <= 1; di++) {
                if (!di && !dj) continue;
                let ni = i + di, nj = j + dj;
                if (ni < 0 || ni >= W) { if (!wrap) continue; ni = (ni + W) % W; }
                if (nj < 0 || nj >= H) { if (!wrap) continue; nj = (nj + H) % H; }
                if (f[nj * W + ni] > 0.5) c++;
              }
            next[k] = (f[k] > 0.5 ? stay[c] : born[c]) ? 1 : 0;
          }
        f.set(next);
      },
    };
  },
});
