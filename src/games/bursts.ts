import { registerMetric } from '../kernel/tracker';
import { World } from '../kernel/world';
import { orderParameter, registerAnalysis, symmetricEigen } from '../analysis';
import { FieldSet } from '../laws/field';
import { LawSpec } from '../laws/operators';
import { lawsPlugin } from '../laws/stack';
import { registerGame } from './registry';

/**
 * Bursts: "critical resonant bridge ignition" as a world.
 *
 * Distinct modules (differently shaped chambers of Kuramoto oscillators, each with its own
 * frequency and its own graph-Laplacian modes) reach a shared gateway only through one thin
 * link each. The gateway is an excitable FitzHugh–Nagumo medium,
 *   ∂u/∂t = u − u³/3 − v + D∇²u,   ∂v/∂t = ε(u + a − 0.8v),   a = a_c + margin,
 * resting `margin` below its Hopf point a_c (margin → 0 is critical). Each link end injects
 * bridge·cos θ into the single mouth cell, so the inputs interfere: in antiphase they cancel,
 * and one module alone stays under the firing threshold. When the modules' phases at the mouth
 * transiently align, the summed swing crosses it and a wave sweeps the whole gateway: a burst
 * far larger than either input.
 * Everything reported is measured from the run.
 *
 * Kuramoto coupling and diffusion are the validated operators; the FitzHugh–Nagumo kinetics are
 * the textbook model, unvalidated here, and the synapse is fictional mathematics.
 */
export interface BurstModule { x: number; y: number; r: number; hole: number; omega: number }
export interface BurstsConfig {
  size: number;
  modules: BurstModule[];
  /** distance below the firing threshold (0 = critical, < 0 = self-oscillating) */
  margin: number;
  /** input each module's link delivers to the gateway mouth */
  bridge: number;
  gain: number;
  noise: number;
  gatewayR: number;
  /** diffusion of excitation inside the gateway */
  spread: number;
}
export interface Burst { t: number; size: number; align: number }
export interface BurstsState {
  tips: number[];
  mouth: number;
  gateway: number;
  /** order parameter of the module phases at the mouth, 0..1 */
  align: number;
  alignSum: number;
  ticks: number;
  /** gateway cells that fired this tick */
  firing: number;
  cur: number;
  curAlign: number;
  quiet: number;
  /** the most recent 400 bursts */
  bursts: Burst[];
  total: number;
  /** whole-run count of bursts that swept at least half the gateway, and their summed onset alignment */
  large: number;
  largeAlign: number;
}
const GATE = 2, LINK = 3;
const zoneOf = (i: number) => 10 + i;

/** a_c for b = 0.8, ε = 0.08: the resting state loses stability when a falls below this */
export const FHN_AC = 0.4345;

function synapse(world: World, dt: number): void {
  const fs = world.res<FieldSet>('fields'), st = world.res<BurstsState>('bursts');
  const theta = fs.get('theta'), u = fs.get('u');
  let drive = 0;
  for (const k of st.tips) drive += Math.cos(theta[k]);
  u[st.mouth] += dt * fs.scalars.bridge * drive;
}

function judge(world: World, dt: number): void {
  const fs = world.res<FieldSet>('fields');
  const st = world.res<BurstsState>('bursts');
  const theta = fs.get('theta'), u = fs.get('u'), prev = fs.get('prev'), fired = fs.get('fired'), M = fs.material;
  let firing = 0, fresh = 0;
  for (let k = 0; k < u.length; k++) {
    if (M[k] !== GATE) continue;
    if (prev[k] < 1 && u[k] >= 1) { firing++; if (!fired[k]) { fired[k] = 1; fresh++; } }
    prev[k] = u[k];
  }
  st.firing = firing;
  st.align = orderParameter(st.tips.map((k) => theta[k])).r;
  st.alignSum += st.align;
  st.ticks++;
  if (firing) {
    if (!st.cur) st.curAlign = st.align;
    st.cur += fresh; // distinct cells, so a burst's size is a true share of the gateway
    st.quiet = 0;
  } else if (st.cur) {
    st.quiet += dt;
    if (st.quiet > 1) {
      const b = { t: world.tick * world.dt, size: st.cur / st.gateway, align: st.curAlign };
      st.bursts.push(b);
      if (st.bursts.length > 400) st.bursts.shift();
      st.total++;
      if (b.size >= 0.5) { st.large++; st.largeAlign += b.align; }
      st.cur = 0;
      fired.fill(0);
      world.events.emit('burst', b);
    }
  }
}

const S = (w: World) => w.res<BurstsState>('bursts');
const R = (id: string, label: string, fn: (s: BurstsState) => number) => registerMetric({ id, label, plugin: 'bursts', fn: (w) => fn(S(w)) });
R('bursts.firing', 'gateway cells firing', (s) => s.firing / s.gateway);
R('bursts.align', 'phase alignment at the mouth', (s) => s.align);
R('bursts.count', 'bursts so far', (s) => s.total);
R('bursts.size', 'last burst size (share of gateway)', (s) => s.bursts[s.bursts.length - 1]?.size ?? 0);

export function burstLaws(c: BurstsConfig): LawSpec {
  return {
    substeps: 4,
    operators: [
      { id: 'coupling', type: 'kuramoto', params: { field: 'theta', omega: 'omega', K: 1, topology: 'lattice', plasticity: 0 }, mask: 'gain*k', note: 'validated Kuramoto coupling inside modules and links' },
      { id: 'jitter', type: 'stochastic', params: { field: 'theta', sigma: c.noise, multiplicative: 0 }, mask: 'k' },
      { id: 'excite', type: 'reaction', params: { field: 'u', expr: 'exc*(u - u*u*u/3 - v)' }, note: 'FitzHugh–Nagumo fast variable (gateway only)' },
      { id: 'recover', type: 'reaction', params: { field: 'v', expr: `exc*0.08*(u + ${FHN_AC} + margin - 0.8*v)` }, note: 'FitzHugh–Nagumo recovery; margin is the distance from the Hopf point' },
      { id: 'spread', type: 'diffusion', params: { field: 'u', D: c.spread } },
    ],
  };
}

const TWO: BurstModule[] = [
  { x: -15, y: 12, r: 6, hole: 0, omega: 1 },
  { x: -15, y: -12, r: 7.5, hole: 3.5, omega: 1.13 },
];
export const burstsGame = registerGame<BurstsConfig>({
  id: 'bursts',
  title: 'Bursts',
  tagline: 'Critical resonant bridge ignition',
  brief: 'Two unlike modules oscillate at their own frequencies and each reaches the resting gateway through one thin link. Their inputs interfere at the mouth: alone or out of phase they do nothing, but when their phases align the gateway fires as a whole. Change how close the gateway sits to its threshold (margin) and the bridge strength, then run the Bridge ignition analysis to see when bursts began.',
  view: 'field',
  layers: [{ field: 'theta', color: [1, 1, 1], gain: 1, mode: 'phase' }, { field: 'u', color: [1, 0.85, 0.55], gain: 0.9 }, { field: 'v', color: [0.1, 0.35, 0.6], gain: 0.5 }],
  dt: 0.2,
  scalarRanges: { margin: [-0.2, 0.8], bridge: [0, 6], gain: [0, 5] },
  defaultConfig: { size: 64, modules: TWO, margin: 0.15, bridge: 1, gain: 1.6, noise: 0.03, gatewayR: 11, spread: 0.5 },
  presets: {
    'critical bridge': {},
    'far from threshold': { margin: 0.5 },
    'past threshold': { margin: -0.05 },
    'dense bridge': { bridge: 4 },
    'one module': { modules: [TWO[0]] },
    'three modules': { modules: [...TWO, { x: -24, y: 0, r: 4.5, hole: 0, omega: 0.9 }] },
  },
  create(world, c) {
    const fs = new FieldSet(c.size, c.size, 1, false);
    const theta = fs.add('theta'), omega = fs.add('omega'), exc = fs.add('exc'), k = fs.add('k'), u = fs.add('u'), v = fs.add('v');
    fs.add('prev'); fs.add('fired');
    fs.material.fill(1);
    const rng = world.rng('worldgen');
    const W = fs.w, at = (x: number, y: number) => fs.iy(y) * W + fs.ix(x);
    const gx = 15, mx = gx - c.gatewayR - 9;
    // gateway: an excitable disc; the narrow end of its horn is the mouth
    fs.brush(gx, 0, c.gatewayR, (i) => { fs.material[i] = GATE; });
    for (let x = mx; x <= gx - c.gatewayR + 2; x++) { const hw = Math.floor((x - mx) / 2); for (let y = -hw; y <= hw; y++) fs.material[at(x, y)] = GATE; }
    const mouth = at(mx, 0);
    // resting state of the kinetics at this margin (Newton on u − u³/3 − (u + a)/0.8 = 0)
    const a0 = FHN_AC + c.margin;
    let u0 = -1.2;
    for (let i = 0; i < 30; i++) u0 -= (u0 - (u0 * u0 * u0) / 3 - (u0 + a0) / 0.8) / (1 - u0 * u0 - 1.25);
    let gateway = 0;
    for (let i = 0; i < theta.length; i++) if (fs.material[i] === GATE) { gateway++; exc[i] = 1; u[i] = u0; v[i] = (u0 + a0) / 0.8; }
    const tips: number[] = [];
    c.modules.forEach((m, i) => {
      fs.brush(m.x, m.y, m.r, (q) => {
        const qx = (q % W) - W / 2 + 0.5, qy = Math.floor(q / W) - fs.h / 2 + 0.5;
        if (Math.hypot(qx - m.x, qy - m.y) < m.hole) return;
        fs.material[q] = zoneOf(i); omega[q] = m.omega + 0.02 * rng.normal(); theta[q] = i * 2.1 + 0.3 * rng.normal(); k[q] = 1;
      });
      // one-cell-wide link from the module to a cell one wall away from the mouth
      const side = i === 0 ? 1 : i === 1 ? -1 : 0;
      const end: [number, number] = side ? [mx, 2 * side] : [mx - 2, 0];
      const cells: number[] = [];
      let x = Math.round(m.x), y = Math.round(m.y);
      const push = () => { const q = at(x, y); if (fs.material[q] === 1) cells.push(q); };
      if (side) { while (x !== end[0]) { x += Math.sign(end[0] - x); push(); } while (y !== end[1]) { y += Math.sign(end[1] - y); push(); } }
      else { while (y !== end[1]) { y += Math.sign(end[1] - y); push(); } while (x !== end[0]) { x += Math.sign(end[0] - x); push(); } }
      for (const q of cells) { fs.material[q] = LINK; omega[q] = m.omega; theta[q] = i * 2.1; k[q] = 1; }
      tips.push(at(end[0], end[1]));
    });
    fs.get('prev').set(u);
    Object.assign(fs.scalars, { gain: c.gain, margin: c.margin, bridge: c.bridge });
    world.use(lawsPlugin, { fields: fs, spec: burstLaws(c) });
    world.plugins.push('bursts');
    world.setResource<BurstsState>('bursts', { tips, mouth, gateway, align: 0, alignSum: 0, ticks: 0, firing: 0, cur: 0, curAlign: 0, quiet: 0, bursts: [], total: 0, large: 0, largeAlign: 0 });
    world.addSystem({ name: 'bursts.synapse', order: -5, update: synapse });
    world.addSystem({ name: 'bursts.judge', order: 50, update: judge });
    /** wind the phase of every ring-shaped module once around its hole: a rotating wave that coupling cannot unwind */
    world.onCommand('bursts.twist', (p) => {
      const f = world.res<FieldSet>('fields'), th = f.get('theta'), n = p?.winding ?? 1;
      c.modules.forEach((m, i) => {
        if (!m.hole) return;
        for (let q = 0; q < th.length; q++) if (f.material[q] === zoneOf(i)) th[q] = n * Math.atan2(Math.floor(q / f.w) - f.h / 2 + 0.5 - m.y, (q % f.w) - f.w / 2 + 0.5 - m.x);
      });
    });
    /** a small push on the mouth: the same input ignites or dies depending on when it lands */
    world.onCommand('bursts.nudge', (p) => { world.res<FieldSet>('fields').get('u')[S(world).mouth] += p?.value ?? 1; });
  },
  metrics: ['bursts.firing', 'bursts.align', 'bursts.count', 'bursts.size'],
  interventions: [
    { id: 'nudge', label: 'Nudge the mouth', doc: 'Add 1 to u in the single mouth cell: one small input whose effect depends on when it lands.', command: { type: 'bursts.nudge', payload: { value: 1 } } },
    { id: 'twist', label: 'Twist the ring', doc: 'Wind the ring module\'s phase once around its hole. The result is a rotating wave: topologically protected, visible as harmonic flow in the Hodge analysis.', command: { type: 'bursts.twist', payload: { winding: 1 } } },
    { id: 'critical', label: 'Margin → 0.05', doc: 'Bring the gateway almost to its Hopf point: bursts become frequent.', command: { type: 'scalar.set', payload: { name: 'margin', value: 0.05 } } },
    { id: 'damped', label: 'Margin → 0.5', doc: 'Move the gateway far below threshold.', command: { type: 'scalar.set', payload: { name: 'margin', value: 0.5 } } },
    { id: 'cut', label: 'Bridge → 0.3', doc: 'Weaken every link.', command: { type: 'scalar.set', payload: { name: 'bridge', value: 0.3 } } },
    { id: 'dense', label: 'Bridge → 4', doc: 'Strong links: the mouth is driven hard every cycle. In the measured runs the gateway ignited once at the start and then stopped igniting as a whole.', command: { type: 'scalar.set', payload: { name: 'bridge', value: 4 } } },
  ],
  status(world) {
    const s = S(world), last = s.bursts[s.bursts.length - 1]?.size;
    return [
      { label: 'alignment', value: s.align.toFixed(2) },
      { label: 'bursts', value: `${s.large} large / ${s.total}` },
      { label: 'last', value: last === undefined ? '–' : `${last < 0.01 ? '<1' : (100 * last).toFixed(0)}% of gateway` },
    ];
  },
});

/** Graph Laplacian eigenvalues of one zone of the lattice (4-neighbour links inside the zone). */
export function zoneSpectrum(fs: FieldSet, zone: number, modes = 12): { n: number; values: number[] } {
  const idx: number[] = [], where = new Int32Array(fs.material.length).fill(-1);
  for (let k = 0; k < fs.material.length; k++) if (fs.material[k] === zone) { where[k] = idx.length; idx.push(k); }
  const n = idx.length, L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const k = idx[i], x = k % fs.w;
    for (const q of [x + 1 < fs.w ? k + 1 : -1, k + fs.w < where.length ? k + fs.w : -1]) {
      const j = q >= 0 ? where[q] : -1;
      if (j < 0) continue;
      L[i * n + i]++; L[j * n + j]++; L[i * n + j]--; L[j * n + i]--;
    }
  }
  return { n, values: symmetricEigen(L, n).values.slice(0, modes) };
}

registerAnalysis({
  id: 'bursts.ignition',
  label: 'Bridge ignition',
  doc: 'Tests the mechanism on the recorded run: Laplacian spectra of each module and of the gateway (their internal modes differ), the size of every burst, and the phase alignment at the mouth when large bursts began compared with its average over the whole run.',
  applies: (w) => w.plugins.includes('bursts'),
  run({ world }) {
    const fs = world.res<FieldSet>('fields'), s = S(world), c = world.meta.config as BurstsConfig;
    const zones = [...c.modules.map((_, i) => ({ label: `module ${i + 1}`, zone: zoneOf(i) })), { label: 'gateway', zone: GATE }];
    const spectra = zones.map((z) => ({ ...z, ...zoneSpectrum(fs, z.zone) }));
    const sizes = s.bursts.map((x) => x.size).sort((p, q) => q - p);
    return {
      values: [
        ...spectra.map((z) => ({ label: `${z.label}: cells`, value: z.n })),
        ...spectra.map((z) => ({ label: `${z.label}: spectral gap λ₁`, value: z.values[1] ?? 0 })),
        { label: 'bursts so far', value: s.total },
        { label: 'large bursts (≥ half the gateway)', value: s.large },
        ...(s.large ? [{ label: 'alignment when large bursts began', value: s.largeAlign / s.large }] : []),
        { label: 'alignment averaged over the run', value: s.ticks ? s.alignSum / s.ticks : 0 },
      ],
      curves: [
        ...spectra.map((z) => ({ label: `Laplacian modes, ${z.label}`, x: z.values.map((_, i) => i), y: z.values, xLabel: 'mode', yLabel: 'eigenvalue' })),
        { label: `burst size by rank (last ${s.bursts.length})`, x: sizes.map((_, i) => i + 1), y: sizes, xLabel: 'rank', yLabel: 'share of gateway' },
      ],
      note: s.large ? undefined : 'no large burst recorded yet: let it run, or move the margin towards 0',
    };
  },
});
