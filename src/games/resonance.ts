import { registerMetric } from '../kernel/tracker';
import { World } from '../kernel/world';
import { orderParameter } from '../analysis';
import { FieldSet } from '../laws/field';
import { LawSpec } from '../laws/operators';
import { lawsPlugin } from '../laws/stack';
import { registerGame } from './registry';

/**
 * Resonance puzzle. Chambers of Kuramoto oscillators with different natural frequencies are
 * separated by walls. The player carves coupling channels (a limited budget of cells) so that
 * the chambers named in the goal entrain to one frequency, while the "keep free" chamber keeps
 * its own. The physics is the validated Kuramoto operator; the judge
 * only reads computed order parameters.
 */
export interface Chamber { x: number; y: number; r: number; omega: number }
export interface ResonanceLevel {
  name: string;
  hint: string;
  size: number;
  chambers: Chamber[];
  /** chamber indices that must lock together */
  lock: number[];
  /** chamber indices that must NOT lock to the group */
  free: number[];
  budget: number;
  gain: number;
}
export interface ResonanceConfig {
  level: number | ResonanceLevel;
}
export const LEVELS: ResonanceLevel[] = [
  { name: 'Duet', hint: 'Two chambers a little out of tune. A thin thread will not hold them: locking needs a channel wide enough to carry the torque.', size: 40, chambers: [{ x: -9, y: 0, r: 5, omega: 1 }, { x: 9, y: 0, r: 5, omega: 1.12 }], lock: [0, 1], free: [], budget: 48, gain: 2 },
  { name: 'The Outsider', hint: 'Lock the outer pair without capturing the fast chamber between them. The short way goes through it.', size: 56, chambers: [{ x: -17, y: 0, r: 5, omega: 1 }, { x: 0, y: 4, r: 6, omega: 2.6 }, { x: 17, y: 0, r: 5, omega: 1.1 }], lock: [0, 2], free: [1], budget: 110, gain: 4 },
  { name: 'Triad', hint: 'Three detuned chambers and too little chalk for a triangle. Which two links matter?', size: 48, chambers: [{ x: -9, y: -8, r: 5, omega: 0.92 }, { x: 9, y: -8, r: 5, omega: 1.1 }, { x: 0, y: 8, r: 5, omega: 1.06 }], lock: [0, 1, 2], free: [], budget: 62, gain: 4 },
];
export interface ResonanceState {
  /** order parameter inside each chamber */
  r: number[];
  /** coherence of the lock group (order parameter of the chamber mean phases) */
  group: number;
  /** largest |frequency difference| between lock-group chambers */
  detune: number;
  /** smallest frequency gap between a keep-free chamber and the group (0 when the level has none) */
  leak: number;
  used: number;
  budget: number;
  held: number;
  solved: boolean;
  solvedTick: number;
  psi: number[];
  freq: number[];
}
const levelOf = (c: ResonanceConfig): ResonanceLevel => (typeof c.level === 'number' ? LEVELS[Math.max(0, Math.min(LEVELS.length - 1, c.level))] : c.level);
const zoneOf = (i: number) => 10 + i;
const CHANNEL = 3;

function judge(world: World): void {
  const fs = world.res<FieldSet>('fields');
  const st = world.res<ResonanceState>('resonance');
  const L = levelOf(world.meta.config);
  const theta = fs.get('theta'), M = fs.material;
  const psi: number[] = [];
  for (let i = 0; i < L.chambers.length; i++) {
    const o = orderParameter(theta, (k) => M[k] === zoneOf(i));
    st.r[i] = o.r;
    psi.push(o.psi);
  }
  const dt = world.dt, a = Math.min(1, dt / 4);
  for (let i = 0; i < psi.length; i++) {
    let d = psi[i] - (st.psi[i] ?? psi[i]);
    d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
    st.freq[i] = (st.freq[i] ?? 0) + a * (d / dt - (st.freq[i] ?? 0));
  }
  st.psi = psi;
  const g = orderParameter(L.lock.map((i) => psi[i]));
  st.group = g.r;
  let det = 0, n = 0;
  for (let i = 0; i < L.lock.length; i++) for (let j = i + 1; j < L.lock.length; j++) { det = Math.max(det, Math.abs(st.freq[L.lock[i]] - st.freq[L.lock[j]])); n++; }
  st.detune = det;
  // outsider separation: smallest frequency gap between a "keep free" chamber and the group
  let gf = 0;
  for (const i of L.lock) gf += st.freq[i];
  gf /= Math.max(1, L.lock.length);
  st.leak = L.free.length ? Infinity : 0;
  for (const f of L.free) st.leak = Math.min(st.leak, Math.abs(st.freq[f] - gf));
  let used = 0;
  for (let k = 0; k < M.length; k++) if (M[k] === CHANNEL) used++;
  st.used = used;
  const ok = st.detune < 0.015 && L.lock.every((i) => st.r[i] > 0.85) && (!L.free.length || st.leak > 0.3) && used <= st.budget && world.tick > 20;
  st.held = ok ? st.held + dt : 0;
  if (!st.solved && st.held >= 40) {
    st.solved = true;
    st.solvedTick = world.tick;
    world.events.emit('puzzle:solved', { level: L.name, used, tick: world.tick });
  }
}

const R = (id: string, label: string, fn: (s: ResonanceState) => number) => registerMetric({ id, label, plugin: 'resonance', fn: (w) => fn(w.res<ResonanceState>('resonance')) });
R('resonance.group', 'group coherence', (s) => s.group);
R('resonance.detune', 'group detuning', (s) => s.detune);
R('resonance.leak', 'outsider frequency gap', (s) => s.leak);
R('resonance.used', 'channel cells used', (s) => s.used);
R('resonance.r0', 'chamber 1 order', (s) => s.r[0] ?? 0);
R('resonance.r1', 'chamber 2 order', (s) => s.r[1] ?? 0);
R('resonance.f0', 'chamber 1 frequency', (s) => s.freq[0] ?? 0);
R('resonance.f1', 'chamber 2 frequency', (s) => s.freq[1] ?? 0);

export function resonanceLaws(): LawSpec {
  return {
    substeps: 8,
    operators: [
      { id: 'coupling', type: 'kuramoto', params: { field: 'theta', omega: 'omega', K: 1, topology: 'lattice', plasticity: 0 }, mask: 'gain', note: 'validated Kuramoto coupling scaled by the global gain' },
      { id: 'jitter', type: 'stochastic', params: { field: 'theta', sigma: 0.05, multiplicative: 0 } },
    ],
  };
}

export const resonanceGame = registerGame<ResonanceConfig>({
  id: 'resonance',
  title: 'Resonance',
  tagline: 'Carve couplings until detuned chambers sing together',
  brief: 'Paint channel cells through the rock (limited chalk) and tune the gain. Solve: the goal chambers hold a common frequency (detuning < 0.015) for 40 time units without capturing the outsider.',
  view: 'field',
  layers: [{ field: 'theta', color: [1, 1, 1], gain: 1, mode: 'phase' }],
  dt: 0.4,
  defaultConfig: { level: 0 },
  presets: Object.fromEntries(LEVELS.map((l, i) => [l.name, { level: i }])),
  create(world, c) {
    const L = levelOf(c);
    const fs = new FieldSet(L.size, L.size, 1, false);
    const theta = fs.add('theta'), omega = fs.add('omega');
    fs.material.fill(1);
    const rng = world.rng('worldgen');
    L.chambers.forEach((ch, i) => fs.brush(ch.x, ch.y, ch.r, (k) => { fs.material[k] = zoneOf(i); omega[k] = ch.omega + 0.04 * rng.normal(); theta[k] = i * 2 + 0.3 * rng.normal(); }));
    fs.scalars.gain = L.gain;
    world.use(lawsPlugin, { fields: fs, spec: resonanceLaws() });
    world.plugins.push('resonance');
    world.setResource<ResonanceState>('resonance', { r: [], group: 0, detune: 0, leak: 0, used: 0, budget: L.budget, held: 0, solved: false, solvedTick: -1, psi: [], freq: [] });
    world.addSystem({ name: 'resonance.judge', order: 50, update: judge });
    /** carve (or erase) channel cells; refuses to exceed the budget or to touch chambers */
    world.onCommand('resonance.carve', (p) => {
      const st = world.res<ResonanceState>('resonance');
      let used = 0;
      for (let k = 0; k < fs.material.length; k++) if (fs.material[k] === CHANNEL) used++;
      let changed = false;
      fs.brush(p.x, p.y, p.radius ?? 0.6, (k) => {
        const m = fs.material[k];
        if (p.erase) { if (m === CHANNEL) { fs.material[k] = 1; theta[k] = 0; omega[k] = 0; used--; changed = true; } }
        else if (m === 1 && used < st.budget) {
          fs.material[k] = CHANNEL;
          // channel cells are passive conductors: they take the mean frequency of the goal chambers
          omega[k] = L.lock.reduce((s, i) => s + L.chambers[i].omega, 0) / L.lock.length;
          theta[k] = world.rng('carve').range(0, Math.PI * 2);
          used++; changed = true;
        }
      });
      if (changed) { fs.version++; st.used = used; }
    });
  },
  metrics: ['resonance.group', 'resonance.detune', 'resonance.leak', 'resonance.used', 'resonance.f0', 'resonance.f1'],
  interventions: [
    { id: 'gain-up', label: 'Gain → 3', doc: 'Stronger coupling everywhere.', command: { type: 'scalar.set', payload: { name: 'gain', value: 3 } } },
    { id: 'gain-down', label: 'Gain → 0.4', doc: 'Weaker coupling everywhere.', command: { type: 'scalar.set', payload: { name: 'gain', value: 0.4 } } },
    { id: 'kick', label: 'Phase kick', doc: 'Add 2 rad to a disc of oscillators in chamber 1.', command: { type: 'field.paint', payload: { field: 'theta', x: -11, y: 0, radius: 4, value: 2 } } },
  ],
  status(world) {
    const s = world.res<ResonanceState>('resonance');
    return [
      { label: 'detuning', value: s.detune.toFixed(3) },
      { label: 'chalk', value: `${s.used}/${s.budget}` },
      { label: s.solved ? 'SOLVED' : 'held', value: s.solved ? `t=${(s.solvedTick * world.dt).toFixed(0)}` : `${s.held.toFixed(0)}/40` },
    ];
  },
});
