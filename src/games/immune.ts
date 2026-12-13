import { defineComponent } from '../kernel/ecs';
import { Transform } from '../kernel/hierarchy';
import { fbm2 } from '../kernel/rng';
import { SpatialHash } from '../kernel/spatial';
import { registerMetric } from '../kernel/tracker';
import { World } from '../kernel/world';
import { FieldSet } from '../laws/field';
import { LawSpec } from '../laws/operators';
import { lawsPlugin } from '../laws/stack';
import { registerGame } from './registry';

/**
 * Navigable immune-system world. You pilot a phagocyte through tissue. Pathogens replicate by
 * consuming tissue health and shed antigen; leukocytes climb antigen + chemokine gradients, kill
 * on contact and call for help by secreting chemokine. FICTIONAL immunology: the mechanisms
 * (chemotaxis, recruitment, clonal expansion) are real motifs, the numbers are not.
 */
export const Microbe = defineComponent('Microbe', { energy: 'f32', heading: 'f32', strain: 'u8' }, { energy: 0.5 }, 'Pathogen: feeds on tissue health, replicates, sheds antigen.');
export const Leukocyte = defineComponent('Leukocyte', { heading: 'f32', stamina: 'f32', kills: 'i32', player: 'u8', turn: 'f32', thrust: 'f32', call: 'f32' }, { stamina: 1 }, 'Immune cell: chemotaxis, phagocytosis, chemokine signalling.');

export interface ImmuneConfig {
  size: number;
  pathogens: number;
  leukocytes: number;
  replication: number;
  recruitment: number;
  chemotaxis: number;
}
export interface ImmuneState { kills: number; playerKills: number; peak: number; cleared: boolean; clearedTick: number; lost: boolean }

function immuneSystem(world: World, dt: number): void {
  const c = world.meta.config as ImmuneConfig;
  const fs = world.res<FieldSet>('fields');
  const st = world.res<ImmuneState>('immune');
  const health = fs.get('health'), antigen = fs.get('antigen'), chemo = fs.get('chemokine');
  const T = world.view(Transform), Mi = world.view(Microbe), Le = world.view(Leukocyte);
  const rng = world.rng('immune');
  const half = fs.width / 2 - 0.6;
  const move = (e: number, hd: number, sp: number): number => {
    let nx = T.x[e] + Math.cos(hd) * sp * dt, ny = T.y[e] + Math.sin(hd) * sp * dt;
    if (Math.abs(nx) > half || Math.abs(ny) > half || fs.isWall(nx, ny)) {
      // slide along obstacles
      if (!fs.isWall(nx, T.y[e]) && Math.abs(nx) <= half) ny = T.y[e];
      else if (!fs.isWall(T.x[e], ny) && Math.abs(ny) <= half) nx = T.x[e];
      else return hd + Math.PI * rng.range(0.5, 1.5);
    }
    T.x[e] = nx; T.y[e] = ny;
    return hd;
  };
  // ---- pathogens
  const microbes = world.query(Microbe, Transform);
  let nMic = microbes.length;
  let consumed = 0;
  for (let i = 0; i < microbes.length; i++) {
    const e = microbes[i];
    const got = fs.take(health, T.x[e], T.y[e], 0.25 * dt);
    consumed += got;
    Mi.energy[e] += got * c.replication;
    fs.deposit(antigen, T.x[e], T.y[e], 1.2 * dt);
    Mi.heading[e] = move(e, Mi.heading[e] + rng.normal() * 1.5 * Math.sqrt(dt), got > 0.01 * dt ? 0.3 : 1.2);
    if (Mi.energy[e] > 1 && nMic < 1500) {
      Mi.energy[e] *= 0.5;
      const d = world.spawn();
      world.add(d, Transform, { x: T.x[e], y: T.y[e] });
      world.add(d, Microbe, { energy: Mi.energy[e], heading: rng.range(0, 6.283), strain: Mi.strain[e] });
      nMic++;
    }
  }
  world.ledger.transfer('health', 'tissue', 'pathogens', consumed);
  // ---- leukocytes
  const hash = hashOf(world);
  hash.build(microbes, T.x, T.y);
  const cand: number[] = [];
  const g: [number, number] = [0, 0], g2: [number, number] = [0, 0];
  const cells = world.query(Leukocyte, Transform);
  let nLeu = cells.length;
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    const x = T.x[e], y = T.y[e];
    let hd = Le.heading[e], sp: number;
    const ag = fs.sample(antigen, x, y);
    if (Le.player[e]) {
      hd += Le.turn[e] * 3.2 * dt;
      sp = 5.5 * Math.max(-0.3, Le.thrust[e]);
      if (Le.call[e] > 0) fs.deposit(chemo, x, y, 6 * dt);
    } else {
      fs.gradient(antigen, x, y, g);
      fs.gradient(chemo, x, y, g2);
      const gx = g[0] * 3 + g2[0], gy = g[1] * 3 + g2[1];
      const gl = Math.hypot(gx, gy);
      if (gl > 1e-4) {
        let d = Math.atan2(gy, gx) - hd;
        d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
        hd += d * Math.min(1, c.chemotaxis * dt * Math.min(1, gl * 40));
      }
      hd += rng.normal() * 0.9 * Math.sqrt(dt);
      sp = 2.6;
      // inflammation: cells that smell antigen call for help
      if (ag > 0.05) fs.deposit(chemo, x, y, Math.min(1, ag) * 1.5 * dt);
    }
    Le.heading[e] = move(e, hd, sp);
    // phagocytosis
    const n = hash.query(T.x[e], T.y[e], 0, 1.1, cand);
    for (let q = 0; q < n; q++) {
      const m = cand[q];
      if (world.alive[m] !== 1 || !world.has(m, Microbe)) continue;
      if ((T.x[m] - T.x[e]) ** 2 + (T.y[m] - T.y[e]) ** 2 > 1.21 || Le.stamina[e] < 0.15) continue;
      world.despawn(m);
      nMic--;
      Le.kills[e]++; st.kills++;
      if (Le.player[e]) st.playerKills++;
      else Le.stamina[e] -= 0.12;
      world.events.emit('immune:kill', e);
      // clonal expansion: a successful killer in an inflamed site divides
      if (!Le.player[e] && Le.kills[e] % 5 === 0 && nLeu < 160) {
        const d = world.spawn();
        world.add(d, Transform, { x: T.x[e], y: T.y[e] });
        world.add(d, Leukocyte, { heading: rng.range(0, 6.283), stamina: 1 });
        nLeu++;
      }
    }
    Le.stamina[e] = Math.min(1, Le.stamina[e] + 0.03 * dt);
  }
  // ---- recruitment from vessels (map border) in proportion to total chemokine
  if (world.tick % 20 === 0 && nLeu < 160) {
    const signal = fs.total(chemo);
    if (rng.chance(Math.min(1, signal * c.recruitment * 0.002))) {
      for (let tries = 0; tries < 8; tries++) {
        const side = rng.int(4), u = rng.range(-half, half);
        const x = side === 0 ? -half : side === 1 ? half : u, y = side === 2 ? -half : side === 3 ? half : u;
        if (fs.isWall(x, y)) continue;
        const d = world.spawn();
        world.add(d, Transform, { x, y });
        world.add(d, Leukocyte, { heading: Math.atan2(-y, -x), stamina: 1 });
        world.events.emit('immune:recruit', d);
        break;
      }
    }
  }
  st.peak = Math.max(st.peak, nMic);
  if (!st.cleared && nMic === 0 && world.tick > 10) { st.cleared = true; st.clearedTick = world.tick; world.events.emit('puzzle:solved', { tick: world.tick }); }
  if (!st.lost && meanHealth(world) < 0.35) { st.lost = true; world.events.emit('immune:sepsis', { tick: world.tick }); }
}
const hashes = new WeakMap<World, SpatialHash>();
const hashOf = (w: World) => hashes.get(w) ?? (hashes.set(w, new SpatialHash(2, 2048)), hashes.get(w)!);
function meanHealth(world: World): number {
  const fs = world.res<FieldSet>('fields');
  const h = fs.get('health');
  let s = 0, n = 0;
  for (let k = 0; k < h.length; k++) if (fs.material[k] !== 1) { s += h[k]; n++; }
  return n ? s / n : 0;
}

registerMetric({ id: 'immune.pathogens', label: 'pathogens', plugin: 'immune', fn: (w) => w.query(Microbe).length });
registerMetric({ id: 'immune.leukocytes', label: 'leukocytes', plugin: 'immune', fn: (w) => w.query(Leukocyte).length });
registerMetric({ id: 'immune.health', label: 'mean tissue health', plugin: 'immune', fn: meanHealth });
registerMetric({ id: 'immune.kills', label: 'kills', plugin: 'immune', fn: (w) => w.res<ImmuneState>('immune').kills });
registerMetric({ id: 'immune.chemokine', label: 'chemokine', plugin: 'immune', fn: (w) => { const fs = w.res<FieldSet>('fields'); return fs.total(fs.get('chemokine')); } });

export function immuneLaws(): LawSpec {
  return {
    clamp: { health: [0, 1], antigen: [0, 6], chemokine: [0, 6] },
    operators: [
      { id: 'antigen spread', type: 'diffusion', params: { field: 'antigen', D: 0.8 } },
      { id: 'antigen clearance', type: 'reaction', params: { field: 'antigen', expr: '-0.25*antigen' } },
      { id: 'chemokine spread', type: 'diffusion', params: { field: 'chemokine', D: 2.2 } },
      { id: 'chemokine decay', type: 'reaction', params: { field: 'chemokine', expr: '-0.12*chemokine' } },
      { id: 'healing', type: 'reaction', params: { field: 'health', expr: '0.02*health*(1-health) - 0.01*chemokine*health' }, note: 'tissue regrows logistically; inflammation itself damages tissue' },
    ],
  };
}

export const immuneGame = registerGame<ImmuneConfig>({
  id: 'immune',
  title: 'Phagocyte',
  tagline: 'Pilot an immune cell through infected tissue',
  brief: 'Steer with WASD / arrows, hold Space to secrete chemokine and call reinforcements. Clear every pathogen before mean tissue health falls below 35%. Inflammation helps you and hurts the tissue.',
  view: 'field',
  layers: [
    { field: 'health', color: [0.5, 0.1, 0.16], gain: 0.5 },
    { field: 'antigen', color: [0.7, 0.9, 0.1], gain: 0.7 },
    { field: 'chemokine', color: [0.1, 0.5, 1], gain: 0.5 },
  ],
  dt: 0.1,
  defaultConfig: { size: 72, pathogens: 14, leukocytes: 6, replication: 0.5, recruitment: 1, chemotaxis: 2.5 },
  presets: { 'mild infection': { pathogens: 8 }, 'virulent strain': { replication: 0.9, pathogens: 10 }, 'immunodeficient': { leukocytes: 1, recruitment: 0.15 } },
  create(world, c) {
    const fs = new FieldSet(c.size, c.size, 1, false);
    const health = fs.add('health', 1);
    fs.add('antigen'); fs.add('chemokine');
    // tissue architecture: fibrous septa as walls
    for (let k = 0; k < health.length; k++) {
      const i = k % c.size, j = Math.floor(k / c.size);
      const v = fbm2(world.seed + 11, i * 0.11, j * 0.11, 3);
      if (Math.abs(v - 0.5) < 0.035 && Math.hypot(i - c.size / 2, j - c.size / 2) > 5) { fs.material[k] = 1; health[k] = 0; }
    }
    world.use(lawsPlugin, { fields: fs, spec: immuneLaws() });
    world.plugins.push('immune');
    world.setResource<ImmuneState>('immune', { kills: 0, playerKills: 0, peak: 0, cleared: false, clearedTick: -1, lost: false });
    const rng = world.rng('worldgen');
    const free = (): [number, number] => {
      for (;;) { const x = rng.range(-c.size / 2 + 2, c.size / 2 - 2), y = rng.range(-c.size / 2 + 2, c.size / 2 - 2); if (!fs.isWall(x, y)) return [x, y]; }
    };
    const foci = [free(), free(), free()];
    for (let i = 0; i < c.pathogens; i++) {
      const f = foci[i % foci.length];
      const e = world.spawn();
      world.add(e, Transform, { x: f[0] + rng.normal(), y: f[1] + rng.normal() });
      world.add(e, Microbe, { energy: 0.5, heading: rng.range(0, 6.283), strain: i % foci.length });
      if (fs.isWall(world.view(Transform).x[e], world.view(Transform).y[e])) { world.view(Transform).x[e] = f[0]; world.view(Transform).y[e] = f[1]; }
    }
    for (let i = 0; i < c.leukocytes; i++) {
      const [x, y] = free();
      const e = world.spawn();
      world.add(e, Transform, { x, y });
      world.add(e, Leukocyte, { heading: rng.range(0, 6.283) });
    }
    const p = world.spawn();
    world.add(p, Transform, { x: 0, y: 0 });
    world.add(p, Leukocyte, { player: 1, heading: 0 });
    world.ledger.transfer('health', '@body', 'tissue', fs.total(health));
    world.addSystem({ name: 'immune', order: 20, update: immuneSystem });
    world.onCommand('immune.steer', (s) => {
      const L = world.view(Leukocyte);
      for (const e of world.query(Leukocyte)) if (L.player[e]) { L.turn[e] = s.turn ?? 0; L.thrust[e] = s.thrust ?? 0; L.call[e] = s.call ?? 0; }
    });
    world.onCommand('immune.infect', (s) => {
      // (look the stream up at call time: restore() replaces RNG objects)
      const rng = world.rng('immune');
      for (let i = 0; i < (s.count ?? 10); i++) {
        const e = world.spawn();
        world.add(e, Transform, { x: (s.x ?? 0) + rng.normal(), y: (s.y ?? 0) + rng.normal() });
        world.add(e, Microbe, { energy: 0.5, heading: rng.range(0, 6.283) });
      }
    });
    world.onCommand('immune.deplete', (s) => {
      const L = world.view(Leukocyte);
      for (const e of world.query(Leukocyte)) if (!L.player[e] && world.rng('immune').chance(s.fraction ?? 1)) world.despawn(e);
    });
  },
  liveParams: [
    { key: 'replication', label: 'pathogen replication yield', min: 0, max: 2 },
    { key: 'recruitment', label: 'leukocyte recruitment', min: 0, max: 4 },
    { key: 'chemotaxis', label: 'chemotactic turning', min: 0, max: 8 },
  ],
  metrics: ['immune.pathogens', 'immune.leukocytes', 'immune.health', 'immune.chemokine', 'immune.kills'],
  interventions: [
    { id: 'second-wave', label: 'Second infection', doc: '12 new pathogens at the centre.', command: { type: 'immune.infect', payload: { count: 12, x: 0, y: 0 } } },
    { id: 'deplete', label: 'Deplete leukocytes', doc: 'Remove every non-player immune cell.', command: { type: 'immune.deplete', payload: { fraction: 1 } } },
    { id: 'cytokine-storm', label: 'Cytokine storm', doc: 'Flood the centre with chemokine.', command: { type: 'field.paint', payload: { field: 'chemokine', x: 0, y: 0, radius: 20, value: 3 } } },
  ],
  status(world) {
    const s = world.res<ImmuneState>('immune');
    return [
      { label: 'pathogens', value: String(world.query(Microbe).length) },
      { label: 'tissue', value: (meanHealth(world) * 100).toFixed(0) + '%' },
      { label: s.cleared ? 'CLEARED' : s.lost ? 'SEPSIS' : 'your kills', value: s.cleared ? `t=${(s.clearedTick * world.dt).toFixed(0)}` : String(s.playerKills) },
    ];
  },
});
