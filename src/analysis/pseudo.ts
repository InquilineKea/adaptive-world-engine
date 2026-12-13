import { metricById } from '../kernel/tracker';
import { monicRoots, registerAnalysis, symmetricEigen } from './index';

/** Largest and smallest singular value of the complex n×n matrix Mr + i·Mi, via the real symmetric embedding of M*M. */
function singularRange(Mr: Float64Array, Mi: Float64Array, n: number): { max: number; min: number } {
  // H = M*M = (A + iB) with A symmetric, B antisymmetric; embed as [[A, −B], [B, A]]
  const m = 2 * n, H = new Float64Array(m * m);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      let a = 0, b = 0;
      for (let k = 0; k < n; k++) { const xr = Mr[k * n + i], xi = -Mi[k * n + i], yr = Mr[k * n + j], yi = Mi[k * n + j]; a += xr * yr - xi * yi; b += xr * yi + xi * yr; }
      H[i * m + j] = a; H[(i + n) * m + j + n] = a; H[i * m + j + n] = -b; H[(i + n) * m + j] = b;
    }
  const e = symmetricEigen(H, m).values;
  return { max: Math.sqrt(Math.max(0, e[m - 1])), min: Math.sqrt(Math.max(0, e[0])) };
}

export interface NonNormality {
  eigenvalues: { re: number; im: number }[];
  spectralRadius: number;
  norm: number;
  /** Henrici's departure from normality √(‖A‖F² − Σ|λ|²) / ‖A‖F: 0 for a normal matrix */
  departure: number;
  /** ‖Aᵏ‖₂ for k = 0..steps */
  powers: number[];
  peakGrowth: number;
  peakStep: number;
  /** ε and the ε-pseudospectral radius: the largest |z| with σmin(zI − A) ≤ ε */
  eps: number[];
  radius: number[];
  /** Kreiss constant estimate sup over ε of (ρε − 1)/ε: a lower bound on sup ‖Aᵏ‖ */
  kreiss: number;
}
/** Eigenvalues, transient growth and pseudospectral radii of a small real matrix (row-major, n ≤ ~12). */
export function nonNormality(A: ArrayLike<number>, n: number, steps = 60): NonNormality {
  // characteristic polynomial by Faddeev–LeVerrier, then its roots
  // λⁿ − c₁λⁿ⁻¹ − … − cₙ with M₁ = I, cₖ = tr(A·Mₖ)/k, Mₖ₊₁ = A·Mₖ − cₖI
  const c = new Float64Array(n);
  let M = new Float64Array(n * n);
  for (let i = 0; i < n; i++) M[i * n + i] = 1;
  for (let k = 1; k <= n; k++) {
    const AM = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { let s = 0; for (let q = 0; q < n; q++) s += A[i * n + q] * M[q * n + j]; AM[i * n + j] = s; }
    let tr = 0;
    for (let i = 0; i < n; i++) tr += AM[i * n + i];
    c[k - 1] = tr / k;
    for (let i = 0; i < n; i++) AM[i * n + i] -= c[k - 1];
    M = AM;
  }
  const roots = monicRoots(c);
  const eigenvalues = Array.from({ length: n }, (_, k) => ({ re: roots.re[k], im: roots.im[k] }));
  const rho = Math.max(0, ...eigenvalues.map((z) => Math.hypot(z.re, z.im)));
  const zero = new Float64Array(n * n), Ar = Float64Array.from(A as ArrayLike<number>);
  const norm = singularRange(Ar, zero, n).max;
  let fro = 0;
  for (let i = 0; i < n * n; i++) fro += Ar[i] * Ar[i];
  const lam = eigenvalues.reduce((s, z) => s + z.re * z.re + z.im * z.im, 0);
  const powers = [1];
  let P = Ar.slice(), peakGrowth = 1, peakStep = 0;
  for (let k = 1; k <= steps; k++) {
    if (k > 1) { const Q = new Float64Array(n * n); for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { let s = 0; for (let q = 0; q < n; q++) s += P[i * n + q] * Ar[q * n + j]; Q[i * n + j] = s; } P = Q; }
    const s = singularRange(P, zero, n).max;
    powers.push(s);
    if (s > peakGrowth) { peakGrowth = s; peakStep = k; }
    if (!Number.isFinite(s) || s > 1e12) break;
  }
  // ε-pseudospectral radius by bisection along 48 rays
  const Mr = new Float64Array(n * n), Mi = new Float64Array(n * n);
  const smin = (zr: number, zi: number) => { for (let i = 0; i < n * n; i++) { Mr[i] = -Ar[i]; Mi[i] = 0; } for (let i = 0; i < n; i++) { Mr[i * n + i] += zr; Mi[i * n + i] = zi; } return singularRange(Mr, Mi, n).min; };
  const eps = [0.01, 0.02, 0.05, 0.1, 0.2], radius = eps.map((e) => {
    let best = rho;
    for (let a = 0; a < 48; a++) {
      const cs = Math.cos((a * Math.PI) / 24), sn = Math.sin((a * Math.PI) / 24);
      let lo = 0, hi = norm + e; // σmin(z − A) ≥ |z| − ‖A‖, so the set lies inside |z| ≤ ‖A‖ + ε
      if (smin(hi * cs, hi * sn) <= e) { best = Math.max(best, hi); continue; }
      // find the outermost crossing: scan inward, then bisect
      let r = hi, found = false;
      for (let s = 1; s <= 40; s++) { const t = hi * (1 - s / 40); if (smin(t * cs, t * sn) <= e) { lo = t; hi = r; found = true; break; } r = t; }
      if (!found) continue;
      for (let it = 0; it < 30; it++) { const mid = 0.5 * (lo + hi); if (smin(mid * cs, mid * sn) <= e) lo = mid; else hi = mid; }
      best = Math.max(best, lo);
    }
    return best;
  });
  return { eigenvalues, spectralRadius: rho, norm, departure: fro > 0 ? Math.sqrt(Math.max(0, fro - lam)) / Math.sqrt(fro) : 0, powers, peakGrowth, peakStep, eps, radius, kreiss: Math.max(0, ...eps.map((e, i) => (radius[i] - 1) / e)) };
}

/** Least-squares linear map advancing standardised metric vectors one sample: X₊ ≈ A X. */
export function fitLinearMap(series: number[][]): { A: Float64Array; n: number; error: number } | null {
  const n = series.length, T = Math.min(...series.map((s) => s.length));
  if (n < 2 || T < 4 * n + 8) return null;
  const X = series.map((s) => { const v = s.slice(s.length - T); const m = v.reduce((a, x) => a + x, 0) / T, sd = Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / T); return sd > 1e-12 ? v.map((x) => (x - m) / sd) : null; });
  const keep = X.filter((v): v is number[] => !!v), d = keep.length;
  if (d < 2) return null;
  const G = new Float64Array(d * d), C = new Float64Array(d * d);
  for (let t = 0; t + 1 < T; t++) for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) { G[i * d + j] += keep[i][t] * keep[j][t]; C[i * d + j] += keep[i][t + 1] * keep[j][t]; }
  // A = C G⁻¹ through the eigen-decomposition of G (ridge for collinear metrics)
  const e = symmetricEigen(G, d, true), A = new Float64Array(d * d), ridge = 1e-8 * e.values[d - 1];
  for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) { let s = 0; for (let q = 0; q < d; q++) { let cv = 0; for (let k = 0; k < d; k++) cv += C[i * d + k] * e.vectors[q][k]; s += (cv * e.vectors[q][j]) / (e.values[q] + ridge); } A[i * d + j] = s; }
  let err = 0, tot = 0;
  for (let t = 0; t + 1 < T; t++) for (let i = 0; i < d; i++) { let p = 0; for (let j = 0; j < d; j++) p += A[i * d + j] * keep[j][t]; err += (keep[i][t + 1] - p) ** 2; tot += keep[i][t + 1] ** 2; }
  return { A, n: d, error: tot ? Math.sqrt(err / tot) : 0 };
}

registerAnalysis({
  id: 'pseudospectrum',
  label: 'Pseudospectra & transients',
  doc: 'Fits one linear map to all recorded metrics together (each standardised) and asks how non-normal it is. Eigenvalues say what happens eventually; pseudospectra say what can happen first: a system whose modes all decay can still amplify a disturbance for a while. Reports the largest transient growth ‖Aᵏ‖, the departure from normality and the ε-pseudospectral radius. A linear fit: check the one-step error.',
  applies: () => true,
  run({ series }) {
    const ids = Object.keys(series).filter((k) => series[k].v.length >= 32).slice(0, 8);
    const fit = fitLinearMap(ids.map((k) => series[k].v));
    if (!fit) return { values: [], note: 'needs at least two recorded metrics that vary, with 40 or more samples each' };
    const r = nonNormality(fit.A, fit.n);
    return {
      values: [
        { label: 'metrics fitted', value: fit.n },
        { label: 'spectral radius ρ(A)', value: r.spectralRadius },
        { label: 'largest transient growth max ‖Aᵏ‖', value: r.peakGrowth },
        { label: 'at step', value: r.peakStep, unit: 'samples' },
        { label: 'departure from normality (0 = normal)', value: r.departure },
        { label: 'pseudospectral radius at ε = 0.05', value: r.radius[2] },
        { label: 'Kreiss constant (lower bound on growth)', value: r.kreiss },
        { label: 'one-step prediction error', value: fit.error },
      ],
      curves: [
        { label: 'transient growth ‖Aᵏ‖', x: r.powers.map((_, k) => k), y: r.powers, xLabel: 'steps', yLabel: 'norm' },
        { label: 'ε-pseudospectral radius', x: r.eps, y: r.radius, xLabel: 'ε', yLabel: 'radius' },
        { label: 'ρ(A) + ε (what a normal map would give)', x: r.eps, y: r.eps.map((e) => r.spectralRadius + e) },
      ],
      note: `fitted to: ${ids.map((k) => metricById(k)?.label ?? k).join(', ')}`,
    };
  },
});
