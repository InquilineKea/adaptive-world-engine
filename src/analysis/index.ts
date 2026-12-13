import type { World } from '../kernel/world';
import { metricById } from '../kernel/tracker';
import type { FieldSet } from '../laws/field';

/**
 * Optional analysis plugins. Each is a pure function of computed simulation data; the UI lists
 * whatever is registered here. Nothing in this file fabricates or smooths numbers for display.
 */
export interface AnalysisCtx {
  world: World;
  /** independent copy of the world at its current state (for counterfactual probes) */
  fork(): World;
  /** recorded metric history of the live run: id -> samples */
  series: Record<string, { t: number[]; v: number[] }>;
  params: Record<string, any>;
}
export interface AnalysisResult {
  /** headline numbers */
  values: { label: string; value: number; unit?: string }[];
  /** optional curves for plotting */
  curves?: { label: string; x: number[]; y: number[]; xLabel?: string; yLabel?: string; ref?: { label: string; y: number[] } }[];
  /** optional node-link flows */
  flows?: { from: string; to: string; total: number }[];
  note?: string;
}
export interface Analysis {
  id: string;
  label: string;
  doc: string;
  params?: { key: string; label: string; default: any; options?: string[]; only?: 'tissue' | 'field' }[];
  applies?(world: World): boolean;
  run(ctx: AnalysisCtx): AnalysisResult;
}
const registry = new Map<string, Analysis>();
export function registerAnalysis(a: Analysis): Analysis {
  registry.set(a.id, a);
  return a;
}
export const analyses = (world?: World) => [...registry.values()].filter((a) => !world || !a.applies || a.applies(world));
export const analysisById = (id: string) => registry.get(id);

// ---------------------------------------------------------------------------
// Numerics
// ---------------------------------------------------------------------------
/** In-place radix-2 FFT. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** One-sided power spectrum of a uniformly sampled series (mean removed, Hann window). */
export function powerSpectrum(v: ArrayLike<number>, dt: number): { freq: number[]; power: number[]; peakFreq: number; peakPower: number; total: number } {
  let n = 1;
  while (n * 2 <= v.length) n *= 2;
  const freq: number[] = [], power: number[] = [];
  if (n < 8) return { freq, power, peakFreq: 0, peakPower: 0, total: 0 };
  const off = v.length - n;
  const re = new Float64Array(n), im = new Float64Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[off + i];
  mean /= n;
  let wsum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    wsum += w * w;
    re[i] = (v[off + i] - mean) * w;
  }
  fft(re, im);
  let peak = 0, peakF = 0, total = 0;
  for (let k = 1; k < n / 2; k++) {
    const p = (2 * (re[k] * re[k] + im[k] * im[k])) / (n * wsum);
    const f = k / (n * dt);
    freq.push(f); power.push(p); total += p;
    if (p > peak) { peak = p; peakF = f; }
  }
  return { freq, power, peakFreq: peakF, peakPower: peak, total };
}

/** Radially averaged spatial power spectrum of a field (cropped to a power-of-two square). */
export function radialSpectrum(f: Float32Array, w: number, h: number): { k: number[]; power: number[]; peakWavelength: number } {
  let n = 1;
  while (n * 2 <= Math.min(w, h)) n *= 2;
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  let mean = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) mean += f[j * w + i];
  mean /= n * n;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) re[j * n + i] = f[j * w + i] - mean;
  const rr = new Float64Array(n), ri = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    rr.set(re.subarray(j * n, j * n + n)); ri.fill(0);
    fft(rr, ri);
    re.set(rr, j * n); im.set(ri, j * n);
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) { rr[j] = re[j * n + i]; ri[j] = im[j * n + i]; }
    fft(rr, ri);
    for (let j = 0; j < n; j++) { re[j * n + i] = rr[j]; im[j * n + i] = ri[j]; }
  }
  const sum = new Float64Array(n / 2), cnt = new Float64Array(n / 2);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const kx = i < n / 2 ? i : i - n, ky = j < n / 2 ? j : j - n;
      const k = Math.round(Math.hypot(kx, ky));
      if (k < 1 || k >= n / 2) continue;
      sum[k] += re[j * n + i] ** 2 + im[j * n + i] ** 2;
      cnt[k]++;
    }
  const ks: number[] = [], power: number[] = [];
  let peak = 0, pk = 0;
  for (let k = 1; k < n / 2; k++) {
    const p = cnt[k] ? sum[k] / cnt[k] / (n * n) : 0;
    ks.push(k); power.push(p);
    if (p > peak) { peak = p; pk = k; }
  }
  return { k: ks, power, peakWavelength: pk ? n / pk : 0 };
}

/**
 * Betti numbers of the set {f > threshold} on a grid, as a cubical complex (4-connectivity for
 * the set): β₀ = connected components, β₁ = holes = β₀ − χ with χ = V − E + F.
 */
export function fieldTopology(f: ArrayLike<number>, w: number, h: number, threshold: number, wrap = false): { b0: number; b1: number; filled: number } {
  const on = (i: number, j: number) => {
    if (wrap) { i = (i + w) % w; j = (j + h) % h; } else if (i < 0 || j < 0 || i >= w || j >= h) return false;
    return f[j * w + i] > threshold;
  };
  const parent = new Int32Array(w * h).fill(-1);
  const find = (a: number): number => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  let F = 0, E = 0, V = 0, comps = 0;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (on(i, j)) { parent[j * w + i] = j * w + i; F++; comps++; }
  const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) { parent[ra] = rb; comps--; } };
  const W = wrap ? w : w + 1, H = wrap ? h : h + 1;
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++) {
      // vertex (i,j) is the corner shared by cells (i-1..i, j-1..j)
      const a = on(i - 1, j - 1), b = on(i, j - 1), c = on(i - 1, j), d = on(i, j);
      if (a || b || c || d) V++;
      // edge from vertex (i,j) to (i+1,j) borders cells (i,j-1),(i,j); to (i,j+1) borders (i-1,j),(i,j)
      if (i < w && (b || d)) E++;
      if (j < h && (c || d)) E++;
      if (d && i < w && j < h) {
        if (on(i + 1, j) && (wrap || i + 1 < w)) union(j * w + i, j * w + ((i + 1) % w));
        if (on(i, j + 1) && (wrap || j + 1 < h)) union(j * w + i, ((j + 1) % h) * w + i);
      }
    }
  const chi = V - E + F;
  return { b0: comps, b1: comps - chi, filled: F / (w * h) };
}

/** Kuramoto order parameter r e^{iψ} of a set of phases. */
export function orderParameter(theta: ArrayLike<number>, select?: (k: number) => boolean): { r: number; psi: number; n: number } {
  let c = 0, s = 0, n = 0;
  for (let k = 0; k < theta.length; k++) {
    if (select && !select(k)) continue;
    c += Math.cos(theta[k]); s += Math.sin(theta[k]); n++;
  }
  return n ? { r: Math.hypot(c, s) / n, psi: Math.atan2(s, c), n } : { r: 0, psi: 0, n: 0 };
}

export interface ResponseResult { t: number[]; baseline: number[]; perturbed: number[]; delta: number[]; peak: number; peakTime: number; recoveryTime: number; residual: number; integral: number }
/**
 * Response function by twin experiment: fork the world twice, apply `command` to one copy, and
 * measure metric(perturbed) − metric(baseline). Both copies share state and RNG streams, so the
 * difference is caused by the perturbation alone (common random numbers).
 * recoveryTime = first time after the peak when |Δ| stays below `tol`·peak; −1 if never.
 */
export function response(fork: () => World, command: { type: string; payload: any }, metric: (w: World) => number, horizon: number, every = 5, tol = 0.1): ResponseResult {
  const a = fork(), b = fork();
  b.command(command.type, command.payload);
  const t: number[] = [], baseline: number[] = [], perturbed: number[] = [], delta: number[] = [];
  const dt = a.dt;
  for (let i = 0; i <= horizon; i += every) {
    if (i) { a.run(every); b.run(every); } else { a.step(); b.step(); }
    const va = metric(a), vb = metric(b);
    t.push(i * dt); baseline.push(va); perturbed.push(vb); delta.push(vb - va);
  }
  let peak = 0, pi = 0, integral = 0;
  for (let i = 0; i < delta.length; i++) { if (Math.abs(delta[i]) > Math.abs(peak)) { peak = delta[i]; pi = i; } integral += delta[i] * every * dt; }
  let rec = -1;
  for (let i = delta.length - 1; i >= pi; i--) {
    if (Math.abs(delta[i]) > tol * Math.abs(peak)) { rec = i + 1 < delta.length ? t[i + 1] - t[pi] : -1; break; }
    if (i === pi) rec = 0;
  }
  return { t, baseline, perturbed, delta, peak, peakTime: t[pi], recoveryTime: peak === 0 ? 0 : rec, residual: delta[delta.length - 1], integral };
}

// ---------------------------------------------------------------------------
// Registered plugins
// ---------------------------------------------------------------------------
const fieldsOf = (w: World) => w.tryRes<FieldSet>('fields');

registerAnalysis({
  id: 'spectrum.time',
  label: 'Temporal spectrum',
  doc: 'Power spectrum (Hann-windowed FFT) of a recorded metric over the live run. Finds rhythms: population cycles, growth pulses, phase slips.',
  params: [{ key: 'metric', label: 'metric', default: '' }],
  run({ series, params, world }) {
    const id = params.metric || Object.keys(series)[0];
    const s = series[id];
    if (!s || s.v.length < 16) return { values: [], note: 'needs at least 16 recorded samples of the metric' };
    const dt = s.t.length > 1 ? ((s.t[s.t.length - 1] - s.t[0]) / (s.t.length - 1)) * world.dt : world.dt;
    const p = powerSpectrum(s.v, dt);
    return {
      values: [
        { label: 'dominant frequency', value: p.peakFreq, unit: '1/time' },
        { label: 'dominant period', value: p.peakFreq ? 1 / p.peakFreq : 0, unit: 'time' },
        { label: 'share of variance at peak', value: p.total ? p.peakPower / p.total : 0 },
      ],
      curves: [{ label: `power of ${metricById(id)?.label ?? id}`, x: p.freq, y: p.power, xLabel: 'frequency', yLabel: 'power' }],
    };
  },
});

registerAnalysis({
  id: 'spectrum.space',
  label: 'Spatial spectrum',
  doc: 'Radially averaged 2D power spectrum of a field: the dominant wavelength of its pattern.',
  params: [{ key: 'field', label: 'field', default: '' }],
  applies: (w) => !!fieldsOf(w),
  run({ world, params }) {
    const fs = fieldsOf(world)!;
    const name = params.field || fs.names()[0];
    const f = fs.fields.get(name);
    if (!f) return { values: [], note: `no field "${name}"` };
    const r = radialSpectrum(f, fs.w, fs.h);
    return {
      values: [{ label: `dominant wavelength of ${name}`, value: r.peakWavelength * fs.cell, unit: 'length' }],
      curves: [{ label: `spatial power of ${name}`, x: r.k, y: r.power, xLabel: 'wavenumber', yLabel: 'power' }],
    };
  },
});

registerAnalysis({
  id: 'flows',
  label: 'Resource flows',
  doc: 'Cumulative transfers recorded by the world ledger: who gave how much of which resource to whom. Accounts starting with @ are outside the system.',
  run({ world }) {
    const res = world.ledger.resources();
    const flows = res.flatMap((r) => world.ledger.flows(r).map((f) => ({ ...f, from: f.from, to: f.to })));
    const values = res.map((r) => ({ label: `${r} held inside the system`, value: world.ledger.internalTotal(r) }));
    let inflow = 0, outflow = 0;
    for (const f of flows) { if (f.from.startsWith('@')) inflow += f.total; if (f.to.startsWith('@')) outflow += f.total; }
    values.push({ label: 'total inflow', value: inflow }, { label: 'total outflow', value: outflow });
    return { values, flows, note: flows.length ? undefined : 'no transfers recorded yet' };
  },
});

registerAnalysis({
  id: 'response',
  label: 'Response & recovery',
  doc: 'Twin-world experiment with common random numbers: Δ(t) = metric(perturbed) − metric(baseline) after an intervention. Reports peak response, recovery time (|Δ| < 10% of peak) and the residual, i.e. whether the system returns or settles somewhere new.',
  params: [
    { key: 'metric', label: 'metric', default: '' },
    { key: 'command', label: 'intervention', default: null },
    { key: 'horizon', label: 'horizon (ticks)', default: 600 },
  ],
  run({ fork, params, world }) {
    const m = metricById(params.metric);
    if (!m || !params.command) return { values: [], note: 'choose a metric and an intervention' };
    const horizon = +params.horizon || 600;
    const r = response(fork, params.command, (w) => m.fn(w), horizon, Math.max(1, Math.round(horizon / 120)));
    const base = r.baseline[0] || 1;
    return {
      values: [
        { label: 'peak response Δ', value: r.peak, unit: m.unit },
        { label: 'peak as fraction of baseline', value: r.peak / base },
        { label: 'time of peak', value: r.peakTime, unit: 'time' },
        ...(r.recoveryTime >= 0 ? [{ label: 'recovery time', value: r.recoveryTime, unit: 'time' }] : []),
        { label: 'residual Δ at horizon', value: r.residual, unit: m.unit },
        { label: '∫Δ dt (susceptibility)', value: r.integral },
      ],
      curves: [
        { label: 'baseline', x: r.t, y: r.baseline, xLabel: 'time since intervention', yLabel: m.label },
        { label: 'perturbed', x: r.t, y: r.perturbed },
      ],
      note: r.recoveryTime < 0 ? `did not return within ${(horizon * world.dt).toFixed(0)} time units: a new attractor, or slower recovery than the horizon` : undefined,
    };
  },
});

registerAnalysis({
  id: 'topology.field',
  label: 'Field topology',
  doc: 'Betti numbers of the super-level set {field > threshold}: β₀ islands and β₁ holes (cubical complex, Euler characteristic), swept over thresholds.',
  params: [{ key: 'field', label: 'field', default: '' }],
  applies: (w) => !!fieldsOf(w),
  run({ world, params }) {
    const fs = fieldsOf(world)!;
    const name = params.field || fs.names()[0];
    const f = fs.fields.get(name);
    if (!f) return { values: [], note: `no field "${name}"` };
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < f.length; k++) { if (f[k] < lo) lo = f[k]; if (f[k] > hi) hi = f[k]; }
    const xs: number[] = [], b0: number[] = [], b1: number[] = [];
    for (let i = 1; i < 16; i++) {
      const th = lo + ((hi - lo) * i) / 16;
      const t = fieldTopology(f, fs.w, fs.h, th, fs.wrap);
      xs.push(th); b0.push(t.b0); b1.push(t.b1);
    }
    const mid = fieldTopology(f, fs.w, fs.h, (lo + hi) / 2, fs.wrap);
    return {
      values: [
        { label: 'β₀ islands at mid level', value: mid.b0 },
        { label: 'β₁ holes at mid level', value: mid.b1 },
        { label: 'area fraction above mid level', value: mid.filled },
      ],
      curves: [
        { label: 'β₀', x: xs, y: b0, xLabel: 'threshold', yLabel: 'count' },
        { label: 'β₁', x: xs, y: b1 },
      ],
    };
  },
});

// ---------------------------------------------------------------------------
// Linear algebra used by the spectral plugins
// ---------------------------------------------------------------------------
/** Eigen-decomposition of a dense symmetric n×n matrix (cyclic Jacobi). Values ascending; vectors[i] belongs to values[i]. */
export function symmetricEigen(A: ArrayLike<number>, n: number, wantVectors = false): { values: number[]; vectors: Float64Array[] } {
  const a = Float64Array.from(A as ArrayLike<number>);
  const V = wantVectors ? new Float64Array(n * n) : null;
  if (V) for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p * n + q] * a[p * n + q];
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-14) continue;
        const th = (a[q * n + q] - a[p * n + p]) / (2 * apq);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) { const x = a[k * n + p], y = a[k * n + q]; a[k * n + p] = c * x - s * y; a[k * n + q] = s * x + c * y; }
        for (let k = 0; k < n; k++) { const x = a[p * n + k], y = a[q * n + k]; a[p * n + k] = c * x - s * y; a[q * n + k] = s * x + c * y; }
        if (V) for (let k = 0; k < n; k++) { const x = V[k * n + p], y = V[k * n + q]; V[k * n + p] = c * x - s * y; V[k * n + q] = s * x + c * y; }
      }
  }
  const order = [...Array(n).keys()].sort((i, j) => a[i * n + i] - a[j * n + j]);
  return { values: order.map((i) => a[i * n + i]), vectors: V ? order.map((i) => { const v = new Float64Array(n); for (let k = 0; k < n; k++) v[k] = V[k * n + i]; return v; }) : [] };
}

// ---------------------------------------------------------------------------
// Koopman spectrum by Hankel dynamic mode decomposition
// ---------------------------------------------------------------------------
/** Complex roots of z^d − c[0] z^(d−1) − … − c[d−1] (Durand–Kerner). */
export function monicRoots(c: ArrayLike<number>): { re: Float64Array; im: Float64Array } {
  const d = c.length, zr = new Float64Array(d), zi = new Float64Array(d);
  for (let k = 0; k < d; k++) { zr[k] = 0.9 * Math.cos(0.4 + (2 * Math.PI * k) / d); zi[k] = 0.9 * Math.sin(0.4 + (2 * Math.PI * k) / d); }
  for (let it = 0; it < 500; it++) {
    let move = 0;
    for (let k = 0; k < d; k++) {
      let pr = 1, pi = 0;
      for (let j = 0; j < d; j++) { const r = pr * zr[k] - pi * zi[k] - c[j], i2 = pr * zi[k] + pi * zr[k]; pr = r; pi = i2; }
      let qr = 1, qi = 0;
      for (let j = 0; j < d; j++) if (j !== k) { const ar = zr[k] - zr[j], ai = zi[k] - zi[j]; const r = qr * ar - qi * ai; qi = qr * ai + qi * ar; qr = r; }
      const den = qr * qr + qi * qi || 1e-300, dr = (pr * qr + pi * qi) / den, di = (pi * qr - pr * qi) / den;
      zr[k] -= dr; zi[k] -= di;
      move += Math.abs(dr) + Math.abs(di);
    }
    if (move < 1e-13) break;
  }
  return { re: zr, im: zi };
}

export interface KoopmanMode { re: number; im: number; modulus: number; /** cycles per unit time */ freq: number; /** e-folding rate per unit time (negative = decaying) */ growth: number }
/**
 * Hankel DMD of one observable: delay-embed the series in `order` dimensions and fit the best
 * linear map advancing the embedding one sample. For a scalar observable that map is a companion
 * matrix, so its eigenvalues (the Koopman eigenvalue estimates) are the roots of the fitted
 * linear-prediction polynomial. `error` is the relative one-step prediction error of the fit.
 */
export function hankelDMD(v: ArrayLike<number>, dt: number, order = 8): { modes: KoopmanMode[]; error: number } {
  const n = v.length, d = Math.max(1, Math.min(order, Math.floor((n - 1) / 3)));
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  const x = Float64Array.from(v as ArrayLike<number>, (q) => q - mean);
  // normal equations for x[t] = Σ c[j] x[t-1-j]
  const G = new Float64Array(d * d), b = new Float64Array(d);
  for (let t = d; t < n; t++)
    for (let i = 0; i < d; i++) {
      b[i] += x[t] * x[t - 1 - i];
      for (let j = i; j < d; j++) G[i * d + j] += x[t - 1 - i] * x[t - 1 - j];
    }
  let tr = 0;
  for (let i = 0; i < d; i++) { tr += G[i * d + i]; for (let j = 0; j < i; j++) G[i * d + j] = G[j * d + i]; }
  if (tr <= 0) return { modes: [], error: 0 };
  for (let i = 0; i < d; i++) G[i * d + i] += 1e-10 * tr;
  // Gaussian elimination with partial pivoting
  const c = Float64Array.from(b);
  for (let k = 0; k < d; k++) {
    let p = k;
    for (let i = k + 1; i < d; i++) if (Math.abs(G[i * d + k]) > Math.abs(G[p * d + k])) p = i;
    if (p !== k) { for (let j = 0; j < d; j++) { const s = G[k * d + j]; G[k * d + j] = G[p * d + j]; G[p * d + j] = s; } const s = c[k]; c[k] = c[p]; c[p] = s; }
    for (let i = k + 1; i < d; i++) { const f = G[i * d + k] / G[k * d + k]; for (let j = k; j < d; j++) G[i * d + j] -= f * G[k * d + j]; c[i] -= f * c[k]; }
  }
  for (let k = d - 1; k >= 0; k--) { for (let j = k + 1; j < d; j++) c[k] -= G[k * d + j] * c[j]; c[k] /= G[k * d + k]; }
  let err = 0, tot = 0;
  for (let t = d; t < n; t++) { let p = 0; for (let j = 0; j < d; j++) p += c[j] * x[t - 1 - j]; err += (x[t] - p) ** 2; tot += x[t] * x[t]; }
  const { re: zr, im: zi } = monicRoots(c);
  const modes: KoopmanMode[] = [];
  for (let k = 0; k < d; k++) {
    const m = Math.hypot(zr[k], zi[k]);
    if (zi[k] < -1e-9 || m < 1e-9) continue; // keep one of each conjugate pair
    modes.push({ re: zr[k], im: zi[k], modulus: m, freq: Math.atan2(zi[k], zr[k]) / (2 * Math.PI * dt), growth: Math.log(m) / dt });
  }
  modes.sort((p, q) => q.modulus - p.modulus);
  return { modes, error: tot ? Math.sqrt(err / tot) : 0 };
}

registerAnalysis({
  id: 'spectrum.koopman',
  label: 'Koopman modes (DMD)',
  doc: 'Hankel dynamic mode decomposition of a recorded metric: the best linear map on a delay embedding of the series. Each eigenvalue is a mode with a frequency and a growth or decay rate, which the Fourier spectrum cannot separate. A linear fit: check the one-step error before trusting the modes.',
  params: [{ key: 'metric', label: 'metric', default: '' }, { key: 'order', label: 'delays', default: 8 }],
  run({ series, params, world }) {
    const id = params.metric || Object.keys(series)[0];
    const s = series[id];
    if (!s || s.v.length < 32) return { values: [], note: 'needs at least 32 recorded samples of the metric' };
    const dt = ((s.t[s.t.length - 1] - s.t[0]) / (s.t.length - 1)) * world.dt;
    const r = hankelDMD(s.v, dt, Math.max(2, Math.min(24, Math.round(Number(params.order) || 8))));
    const lead = r.modes[0], osc = r.modes.find((m) => m.freq > 0);
    const byFreq = [...r.modes].sort((p, q) => p.freq - q.freq);
    return {
      values: [
        { label: 'modes', value: r.modes.length },
        { label: 'slowest mode: growth rate', value: lead?.growth ?? 0, unit: '1/time' },
        { label: 'slowest oscillating mode: frequency', value: osc?.freq ?? 0, unit: '1/time' },
        { label: 'slowest oscillating mode: growth rate', value: osc?.growth ?? 0, unit: '1/time' },
        { label: 'one-step prediction error', value: r.error },
      ],
      curves: [{ label: `|λ| by mode frequency, ${metricById(id)?.label ?? id}`, x: byFreq.map((m) => m.freq), y: byFreq.map((m) => m.modulus), xLabel: 'frequency', yLabel: '|λ|' }],
      note: 'modes with |λ| near 1 persist; |λ| < 1 decay; |λ| > 1 grow over the recorded window',
    };
  },
});
