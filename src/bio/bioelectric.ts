import { defineComponent } from '../kernel/ecs';
import { Transform } from '../kernel/hierarchy';
import { registerMetric } from '../kernel/tracker';
import { Plugin, registerPlugin, World } from '../kernel/world';
import { Bonds, Cell, IonicParams, MAX_BONDS, programOf } from '../morpho/tissue';

/**
 * Ionic bioelectricity for tissues.
 *
 * A port of the core single-cell and gap-junction physics of BETSE, the BioElectric Tissue
 * Simulation Engine (Pietak & Levin 2016, Front. Bioeng. Biotechnol. 4:55; source at
 * github.com/betsee/betse, BSD 2-clause, (c) Alexis Pietak & Cecil Curry). The equations below
 * follow betse/science/sim_toolbox.py and channels/gap_junction.py:
 *
 *   membrane flux     Goldman-Hodgkin-Katz flux equation          (electroflux)
 *   Na/K-ATPase       3 Na+ out : 2 K+ in, thermodynamically limited (pumpNaKATP)
 *   membrane voltage  net charge on the membrane capacitance      (get_charge / get_volt)
 *   gap junctions     electrodiffusion between cytosols, gated by the trans-junctional voltage
 *   charged morphogens  the same electrodiffusion through gap junctions (molecule_mover)
 *
 * PHYSICAL at the level of one cell and one junction: tests check the Nernst and GHK voltages,
 * pump stoichiometry and reversal, and the Boltzmann distribution of a charged morphogen.
 * It is NOT BETSE: there is no extracellular space or finite-volume mesh (the bath is well
 * mixed), no Ca2+/ER dynamics, and cells are point compartments on the engine's bond graph.
 * The integration is also different: voltage is the state variable and is advanced with a
 * linearly implicit step (BETSE integrates concentrations explicitly at millisecond steps).
 * What organisms do with the voltage (fates, memory, regeneration) is a MODEL, not validated.
 */
export const Ion = defineComponent(
  'Ion',
  { vm: 'f32', na: 'f32', k: 'f32', cl: 'f32', g: 'f32', vi: 'f32', gj: 'f32' },
  {},
  'Ionic state of a cell: membrane voltage vm [mV], cytosolic Na+/K+/Cl- [mM], channel-expression memory g, mean gap-junction open fraction gj.',
);

export const F = 96485;
export const R = 8.314;
const Z = [1, 1, -1];
/** free diffusion constants of Na+, K+, Cl- in cytosol [m2/s] (BETSE parameters.py) */
export const D_FREE = [1.33e-9, 1.96e-9, 2.03e-9];
/** Na/K-ATPase constants (BETSE parameters.py) */
const PUMP = { dG: -37000, cATP: 1.5, cADP: 0.1, cPi: 0.1, KmNa: 12, KmK: 0.2, KmATP: 0.5 };
const CELL_SPACE = 26e-9;

/** BETSE's 'animal' ion profile with Cl-, a K+-dominated resting membrane. */
export const IONIC_ANIMAL: IonicParams = {
  T: 310, cm: 0.05, r: 5e-6, tm: 7.5e-9,
  env: [145, 5, 115], cell: [12, 139, 4], Dm: [1e-18, 1.5e-17, 5e-18],
  alphaNaK: 1e-7, gjSurface: 5e-7, gjVthresh: 40, gjVgrad: 10, gjMin: 0.1,
  bioDt: 0.05, ionAccel: 1, vHyp: -80, vDep: -10, charge: [0, 0, 0], memGain: 0, memRate: 0, vdGain: 0,
};
/** BETSE's 'xenopus' profile: amphibian cells in dilute pond-like medium. */
export const IONIC_XENOPUS: IonicParams = { ...IONIC_ANIMAL, T: 295, env: [14.5, 0.5, 10.5], cell: [8, 125, 20] };

/** Thermal voltage RT/F [mV]. */
export const thermalVoltage = (T: number) => (1e3 * R * T) / F;
/** Nernst potential [mV] of an ion of valence z. */
export const nernst = (z: number, cOut: number, cIn: number, T: number) => (thermalVoltage(T) / z) * Math.log(cOut / cIn);
/** Goldman-Hodgkin-Katz voltage [mV] for Na+, K+, Cl- with permeabilities P. */
export function ghkVoltage(P: ArrayLike<number>, env: ArrayLike<number>, cell: ArrayLike<number>, T: number): number {
  return thermalVoltage(T) * Math.log((P[0] * env[0] + P[1] * env[1] + P[2] * cell[2]) / (P[0] * cell[0] + P[1] * cell[1] + P[2] * env[2]));
}
/**
 * GHK flux into the cell [mol/m2 s] (BETSE electroflux with A = outside, B = inside).
 * P = D/d [m/s], v = membrane voltage in units of RT/F.
 */
export function ghkFlux(cOut: number, cIn: number, P: number, z: number, v: number): number {
  const a = z * v;
  if (Math.abs(a) < 1e-6) return -P * (cIn - cOut) * (1 - a / 2) - P * a * 0.5 * (cIn + cOut);
  const ex = Math.exp(-a);
  return (-P * a * (cIn - cOut * ex)) / (1 - ex);
}
/** Na/K-ATPase: returns Na+ flux into the cell [mol/m2 s] (negative); K+ flux is -2/3 of it. */
export function pumpNaK(naIn: number, naOut: number, kIn: number, kOut: number, vmVolts: number, T: number, alpha: number): number {
  const Q = (PUMP.cADP * 1e-3 * PUMP.cPi * 1e-3 * (naOut * 1e-3) ** 3 * (kIn * 1e-3) ** 2) / Math.max(1e-30, PUMP.cATP * 1e-3 * (naIn * 1e-3) ** 3 * (kOut * 1e-3) ** 2);
  const Keq = Math.exp(-(PUMP.dG / (R * T) - (F * vmVolts) / (R * T)));
  const a = (naIn / PUMP.KmNa) ** 3, b = (kOut / PUMP.KmK) ** 2, c = PUMP.cATP / PUMP.KmATP;
  return -3 * alpha * ((a * b * c) / ((1 + a) * (1 + b) * (1 + c))) * (1 - Q / Keq);
}
/** Voltage gating of a gap junction: 1 at zero trans-junctional voltage, gjMin when far beyond the threshold. */
export function gjOpen(dV: number, vth: number, vgrad: number, min: number): number {
  const bell = 1 / (1 + Math.exp((dV - vth) / vgrad)) - 1 / (1 + Math.exp((dV + vth) / vgrad));
  const bell0 = 1 / (1 + Math.exp(-vth / vgrad)) - 1 / (1 + Math.exp(vth / vgrad));
  return min + (1 - min) * (bell / bell0);
}
/** Bernoulli function x / (e^x - 1): exponentially fitted electrodiffusion between two compartments. */
const bern = (x: number) => (Math.abs(x) < 1e-5 ? 1 - x / 2 : x / Math.expm1(x));

/** Pharmacology and bath state: serialised with the world, edited only through `bio.set`. */
export interface BioState {
  /** 0..1 fraction of Na/K-ATPase blocked (ouabain-like) */
  pumpBlock: number;
  /** 0..1 fraction of gap-junction conductance blocked (octanol-like) */
  gjBlock: number;
  /** global multipliers on membrane permeability to Na+, K+, Cl- (channel openers / blockers) */
  perm: [number, number, number];
  /** bath concentrations overriding the program's (null = use program) */
  env: [number, number, number] | null;
  /** tick at which a timed gap-junction block washes out (0 = none) */
  gjUntil: number;
}
export const bioState = (world: World): BioState => world.res<BioState>('bioelectric');

interface Scratch { f: Float64Array; s: Float64Array; v: Float64Array; q: Float64Array; open: Float32Array; bp: Float32Array; bm: Float32Array }
const scratchOf = new WeakMap<World, Scratch>();
function scratch(world: World, nBonds: number): Scratch {
  let s = scratchOf.get(world);
  if (!s) scratchOf.set(world, (s = { f: new Float64Array(0), s: new Float64Array(0), v: new Float64Array(0), q: new Float64Array(0), open: new Float32Array(0), bp: new Float32Array(0), bm: new Float32Array(0) }));
  if (s.f.length < world.capacity) { s.f = new Float64Array(world.capacity); s.s = new Float64Array(world.capacity); s.v = new Float64Array(world.capacity); s.q = new Float64Array(world.capacity); }
  if (s.open.length < nBonds) { s.open = new Float32Array(nBonds * 2 + 64); s.bp = new Float32Array(nBonds * 2 + 64); s.bm = new Float32Array(nBonds * 2 + 64); }
  return s;
}

/** Net membrane current as dV/dt [mV/s] plus the three ion fluxes into the cell [mol/m2 s]. */
const flux = [0, 0, 0];
function membrane(io: IonicParams, env: ArrayLike<number>, na: number, k: number, cl: number, vm: number, pNa: number, pK: number, pCl: number, pump: number, Vt: number): number {
  const v = vm / Vt;
  const fp = pump > 0 ? pump * pumpNaK(na, env[0], k, env[1], vm * 1e-3, io.T, io.alphaNaK) : 0;
  flux[0] = ghkFlux(env[0], na, pNa, 1, v) + fp;
  flux[1] = ghkFlux(env[1], k, pK, 1, v) - (2 / 3) * fp;
  flux[2] = ghkFlux(env[2], cl, pCl, -1, v);
  return ((1e3 * F) / io.cm) * (flux[0] + flux[1] - flux[2]);
}

function electric(world: World, dt: number): void {
  let cells = world.query(Cell, Transform);
  if (!cells.length) return;
  const P = programOf(world, world.view(Cell).body[cells[0]]).program;
  const io = P.params.ionic;
  if (!io) return;
  const bonds = world.res<Bonds>('bonds');
  const adj = bonds.adj, st = bonds.start;
  const st8 = bioState(world);
  if (st8.gjUntil && world.tick >= st8.gjUntil) { st8.gjBlock = 0; st8.gjUntil = 0; world.events.emit('bio:set', 'gjBlock'); }
  const env = st8.env ?? io.env;
  const Vt = thermalVoltage(io.T);
  const span = io.vDep - io.vHyp;
  // new cells: voltage from Cell.v; ion concentrations and channel memory from bonded cells that
  // already have an ionic state (the mother, for a daughter), else the program's defaults
  let fresh: number[][] | null = null;
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    if (world.has(e, Ion)) continue;
    const I0 = world.view(Ion);
    let n = 0, na = 0, k = 0, cl = 0, g = 0;
    for (let q = st[e]; q < st[e + 1]; q++) { const j = adj[q]; if (world.alive[j] === 1 && world.has(j, Ion)) { n++; na += I0.na[j]; k += I0.k[j]; cl += I0.cl[j]; g += I0.g[j]; } }
    const v = world.view(Cell).v[e];
    (fresh ??= []).push(n ? [e, v, na / n, k / n, cl / n, g / n] : [e, v, io.cell[0], io.cell[1], io.cell[2], v]);
  }
  if (fresh) for (const [e, v, na, k, cl, g] of fresh) world.add(e, Ion, { vm: io.vHyp + v * span, na, k, cl, g, vi: v, gj: 1 });
  cells = world.query(Cell, Transform);
  const C = world.view(Cell), I = world.view(Ion);
  const sc = scratch(world, bonds.n);
  const { f, s, v: V, q: Q } = sc;
  const types = P.types;
  const h = io.bioDt;
  const pump = 1 - st8.pumpBlock;
  const pm = [(io.Dm[0] / io.tm) * st8.perm[0], (io.Dm[1] / io.tm) * st8.perm[1], (io.Dm[2] / io.tm) * st8.perm[2]];
  const conc = h * io.ionAccel * (3 / io.r);
  // membrane: fluxes at the current voltage and their slope (finite difference), then concentrations
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    // a voltage painted from outside (tissue.pen) is taken over, and written into the memory too
    if (Math.abs(C.v[e] - I.vi[e]) > 1e-4) { I.vm[e] = io.vHyp + C.v[e] * span; I.g[e] = C.v[e]; }
    const t = types[C.type[e]] ?? types[0];
    const tp = t.perm;
    const vd = C.vd[e];
    const pNa = pm[0] * (tp ? tp[0] : 1) * (1 + io.memGain * I.g[e]) * (vd > 0 ? 1 + io.vdGain * vd : 1);
    const pK = pm[1] * (tp ? tp[1] : 1) * (vd < 0 ? 1 - io.vdGain * vd : 1);
    const pCl = pm[2] * (tp ? tp[2] : 1);
    const vm = I.vm[e];
    const f1 = membrane(io, env, I.na[e], I.k[e], I.cl[e], vm + 1, pNa, pK, pCl, pump, Vt);
    const f0 = membrane(io, env, I.na[e], I.k[e], I.cl[e], vm, pNa, pK, pCl, pump, Vt);
    f[e] = f0;
    s[e] = Math.min(0, f1 - f0);
    V[e] = vm;
    I.na[e] = Math.max(1e-3, I.na[e] + conc * flux[0]);
    I.k[e] = Math.max(1e-3, I.k[e] + conc * flux[1]);
    I.cl[e] = Math.max(1e-3, I.cl[e] + conc * flux[2]);
  }
  // gap junctions: conductance per bond from the ionic conductivity of the junction (BETSE get_conductivity)
  const gjl = 2 * io.tm + CELL_SPACE;
  const kgj = ((F * F) / (R * io.T * io.cm)) * (io.gjSurface / 6) / gjl;
  const block = 1 - st8.gjBlock;
  const gOf = (a: number, b: number) =>
    kgj * 0.5 * (D_FREE[0] * (I.na[a] + I.na[b]) + D_FREE[1] * (I.k[a] + I.k[b]) + D_FREE[2] * (I.cl[a] + I.cl[b]));
  // linearly implicit voltage step, Gauss-Seidel over the bond graph (unconditionally stable)
  if (block > 0 && bonds.n) {
    for (let sweep = 0; sweep < 4; sweep++) {
      for (let i = 0; i < cells.length; i++) {
        const a = cells[i];
        let G = 0, GV = 0;
        for (let q = st[a]; q < st[a + 1]; q++) {
          const b = adj[q];
          if (world.alive[b] !== 1) continue;
          const g = gOf(a, b) * block * gjOpen(V[a] - V[b], io.gjVthresh, io.gjVgrad, io.gjMin);
          G += g; GV += g * V[b];
        }
        V[a] = (I.vm[a] * (1 - h * s[a]) + h * f[a] + h * GV) / (1 - h * s[a] + h * G);
      }
    }
  } else {
    for (let i = 0; i < cells.length; i++) { const a = cells[i]; V[a] = I.vm[a] + (h * f[a]) / (1 - h * s[a]); }
  }
  for (let i = 0; i < cells.length; i++) { const e = cells[i]; I.vm[e] = V[e]; Q[e] = 0; I.gj[e] = 0; }
  // per bond: open fraction, ion exchange (Nernst-Planck), and Bernoulli weights for charged morphogens
  const { open, bp, bm } = sc;
  const cgj = conc * (io.gjSurface / 6) / gjl;
  for (let k = 0; k < bonds.n; k++) {
    const a = bonds.a[k], b = bonds.b[k];
    const dV = V[b] - V[a];
    const o = block * gjOpen(dV, io.gjVthresh, io.gjVgrad, io.gjMin);
    open[k] = o;
    I.gj[a] += o; I.gj[b] += o;
    if (o <= 0) continue;
    const u = dV / Vt;
    // flux into a: diffusion down the concentration difference + drift of cations toward the lower voltage
    let j = cgj * o * D_FREE[0] * (I.na[b] - I.na[a] + 0.5 * (I.na[a] + I.na[b]) * u);
    I.na[a] += j; I.na[b] -= j;
    j = cgj * o * D_FREE[1] * (I.k[b] - I.k[a] + 0.5 * (I.k[a] + I.k[b]) * u);
    I.k[a] += j; I.k[b] -= j;
    j = cgj * o * D_FREE[2] * (I.cl[b] - I.cl[a] - 0.5 * (I.cl[a] + I.cl[b]) * u);
    I.cl[a] += j; I.cl[b] -= j;
  }
  // charged morphogens: electrodiffusion through the same junctions, exact Boltzmann steady state
  const p = P.params;
  for (let m = 0; m < 3; m++) {
    const z = io.charge[m];
    if (!z || p.diffusion[m] <= 0) continue;
    const col = m === 0 ? C.m0 : m === 1 ? C.m1 : C.m2;
    let bmax = 1;
    for (let k = 0; k < bonds.n; k++) {
      // flux into a = D (B(u) c_b - B(-u) c_a), u = z (Va - Vb) / Vt
      const u = (z * (V[bonds.a[k]] - V[bonds.b[k]])) / Vt;
      bp[k] = bern(u) * open[k]; bm[k] = bern(-u) * open[k];
      if (bp[k] > bmax) bmax = bp[k];
      if (bm[k] > bmax) bmax = bm[k];
    }
    const sub = Math.max(1, Math.ceil((dt * p.diffusion[m] * MAX_BONDS * bmax) / 0.8));
    const hd = (dt * p.diffusion[m]) / sub;
    for (let it = 0; it < sub; it++) {
      for (let k = 0; k < bonds.n; k++) {
        const a = bonds.a[k], b = bonds.b[k];
        const j = bp[k] * col[b] - bm[k] * col[a];
        Q[a] += j; Q[b] -= j;
      }
      for (let i = 0; i < cells.length; i++) { const e = cells[i]; col[e] = Math.max(0, col[e] + hd * Q[e]); Q[e] = 0; }
    }
  }
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    const idx = (I.vm[e] - io.vHyp) / span;
    const vi = idx < 0 ? 0 : idx > 1 ? 1 : idx;
    C.v[e] = vi;
    I.vi[e] = C.v[e];
    I.g[e] += io.memRate * (vi - I.g[e]);
    I.gj[e] = C.nb[e] ? I.gj[e] / C.nb[e] : 0;
  }
}

/** Requires the tissue plugin. Runs between tissue mechanics and tissue signalling. */
export const bioelectricPlugin: Plugin<{ order?: number }> = registerPlugin({
  id: 'bioelectric',
  description: 'Ionic bioelectricity (BETSE-derived): GHK membrane fluxes, Na/K-ATPase, gated gap junctions, electrophoresis of charged morphogens.',
  install(world, options = {}) {
    world.setResource('bioelectric', { pumpBlock: 0, gjBlock: 0, perm: [1, 1, 1], env: null, gjUntil: 0 } as BioState);
    world.addSystem({ name: 'bio.electric', order: options.order ?? 10.5, update: electric });
    /** {key: 'pumpBlock' | 'gjBlock' | 'perm' | 'env', value} */
    /** {value, ticks}: block gap junctions now and wash out after `ticks` */
    world.onCommand('bio.gjPulse', (p) => { const s = bioState(world); s.gjBlock = Math.max(0, Math.min(1, +p.value)); s.gjUntil = world.tick + Math.max(1, p.ticks | 0); world.events.emit('bio:set', 'gjBlock'); });
    world.onCommand('bio.reset', () => { world.setResource('bioelectric', { pumpBlock: 0, gjBlock: 0, perm: [1, 1, 1], env: null, gjUntil: 0 } as BioState); world.events.emit('bio:set', 'reset'); });
    world.onCommand('bio.set', (p) => {
      const s = bioState(world) as any;
      if (p.key === 'pumpBlock' || p.key === 'gjBlock') s[p.key] = Math.max(0, Math.min(1, +p.value));
      else if (p.key === 'perm' && Array.isArray(p.value) && p.value.length === 3) s.perm = p.value.map((x: number) => Math.max(0, +x));
      else if (p.key === 'env') s.env = Array.isArray(p.value) && p.value.length === 3 ? p.value.map((x: number) => Math.max(1e-3, +x)) : null;
      world.events.emit('bio:set', p.key);
    });
  },
});

function vmStats(world: World): { mean: number; sd: number; gj: number; n: number } {
  const cells = world.query(Cell, Ion);
  const I = world.view(Ion);
  let m = 0, q = 0, g = 0;
  for (const e of cells) { m += I.vm[e]; g += I.gj[e]; }
  const n = cells.length;
  if (!n) return { mean: 0, sd: 0, gj: 0, n };
  m /= n;
  for (const e of cells) q += (I.vm[e] - m) ** 2;
  return { mean: m, sd: Math.sqrt(q / n), gj: g / n, n };
}
registerMetric({ id: 'bio.vmem', label: 'mean membrane voltage', unit: 'mV', plugin: 'bioelectric', fn: (w) => vmStats(w).mean });
registerMetric({ id: 'bio.vspread', label: 'voltage pattern contrast (s.d.)', unit: 'mV', plugin: 'bioelectric', fn: (w) => vmStats(w).sd });
registerMetric({ id: 'bio.gj', label: 'gap junctions open', unit: 'fraction', plugin: 'bioelectric', fn: (w) => vmStats(w).gj });
