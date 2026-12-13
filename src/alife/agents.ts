import { defineComponent, Entity } from '../kernel/ecs';
import { Transform } from '../kernel/hierarchy';
import { SpatialHash } from '../kernel/spatial';
import { registerMetric } from '../kernel/tracker';
import { Plugin, registerPlugin, World } from '../kernel/world';
import { Rng } from '../kernel/rng';
import type { FieldSet } from '../laws/field';
import { Cppn, mutateCppn, randomCppn } from './cppn';
import { Brain, buildBrain, Substrate, SUBSTRATE_INPUTS, SUBSTRATE_OUTPUTS, thinkBrain } from './hyperneat';

/**
 * Evolvable organisms living in a FieldSet.
 *  resource budget  energy (ledger-accounted: field -> organisms -> heat/detritus)
 *  perception       stereo nutrient + signal sensors, neighbour density, kin contact, own energy
 *  memory           recurrent hidden state (6 units, serialised in the component)
 *  movement         turn + thrust with a metabolic cost
 *  communication    emits into the `signal` field, which everyone senses
 *  differentiation  juveniles irreversibly commit to a form (grazer / hunter) chosen by the brain
 *  development      the brain itself is grown from a CPPN genome over a spatial substrate (HyperNEAT)
 * FICTIONAL ecology.
 */
export const Organism = defineComponent(
  'Organism',
  {
    energy: 'f32', heading: 'f32', speed: 'f32', age: 'f32', form: 'u8', gen: 'i32', lineage: 'i32', emit: 'f32', player: 'u8',
    h0: 'f32', h1: 'f32', h2: 'f32', h3: 'f32', h4: 'f32', h5: 'f32', genome: 'json',
  },
  { energy: 1 },
  'Evolvable agent: energy budget, heading, differentiated form, recurrent memory h0..h5, CPPN genome.',
);

export interface Genome {
  cppn: Cppn;
  /** body size multiplier 0.6..1.8 (bigger = stronger hunter, costlier) */
  size: number;
  /** display hue 0..1; drifts with mutation so lineages are visible */
  hue: number;
  /** sensor reach in world units */
  reach: number;
}

export const SENSORS = ['food L', 'food R', 'signal L', 'signal R', 'crowd', 'energy', 'kin ahead', 'bias'];
export const MOTORS = ['turn', 'thrust', 'emit', 'commit hunter', 'reproduce'];
export const AGENT_SUBSTRATE: Substrate = {
  inputs: [[-1, -1], [1, -1], [-0.6, -1], [0.6, -1], [0, -0.8], [0, -1], [0, -0.6], [0, -0.4]],
  hidden: [[-1, 0], [-0.5, 0], [-0.15, 0], [0.15, 0], [0.5, 0], [1, 0]],
  outputs: [[0, 1], [0, 0.8], [-0.5, 1], [0.5, 1], [0, 0.6]],
  recurrent: true,
};

export interface AgentParams {
  maxAgents: number;
  metabolism: number;
  moveCost: number;
  maxSpeed: number;
  turnRate: number;
  eatRate: number;
  reproduceAt: number;
  commitAge: number;
  maxAge: number;
  biteRadius: number;
  emitCost: number;
  mutation: number;
  /** minimum population kept alive by immigration of random genomes (0 = none) */
  floor: number;
}
export const DEFAULT_AGENT_PARAMS: AgentParams = {
  maxAgents: 700, metabolism: 0.03, moveCost: 0.02, maxSpeed: 4, turnRate: 3, eatRate: 0.9, reproduceAt: 2.2, commitAge: 6, maxAge: 240,
  biteRadius: 1.1, emitCost: 0.004, mutation: 1, floor: 12,
};

const brains = new WeakMap<object, Brain>();
export function brainOf(g: Genome): Brain {
  let b = brains.get(g);
  if (!b) brains.set(g, (b = buildBrain(g.cppn, AGENT_SUBSTRATE)));
  return b;
}
export function randomGenome(rng: Rng): Genome {
  return { cppn: randomCppn(SUBSTRATE_INPUTS, SUBSTRATE_OUTPUTS, rng, 4, 0.6), size: rng.range(0.8, 1.2), hue: rng.next(), reach: rng.range(1.5, 3) };
}
export function mutateGenome(g: Genome, rng: Rng, amount = 1): Genome {
  const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  return {
    cppn: mutateCppn(g.cppn, rng),
    size: clamp(g.size + 0.06 * amount * rng.normal(), 0.6, 1.8),
    hue: (g.hue + 0.03 * amount * rng.normal() + 1) % 1,
    reach: clamp(g.reach + 0.15 * amount * rng.normal(), 0.8, 5),
  };
}

export function spawnOrganism(world: World, genome: Genome, x: number, y: number, energy = 1, init: Record<string, number> = {}): Entity {
  const e = world.spawn();
  world.add(e, Transform, { x, y });
  world.add(e, Organism, { genome, energy, heading: world.rng('agents').range(0, Math.PI * 2), ...init });
  world.ledger.transfer('energy', '@immigration', 'organisms', energy);
  return e;
}

const sense = new Float64Array(8), motor = new Float32Array(5), hid = new Float32Array(6), tmp = new Float32Array(6);
const hashes = new WeakMap<World, SpatialHash>();
const HK = ['h0', 'h1', 'h2', 'h3', 'h4', 'h5'] as const;

function agentSystem(world: World, dt: number): void {
  const p = world.res<AgentParams>('agentParams');
  const fs = world.res<FieldSet>('fields');
  const food = fs.get('nutrient'), signal = fs.fields.get('signal'), detritus = fs.fields.get('detritus');
  const O = world.view(Organism), T = world.view(Transform);
  const list = world.query(Organism, Transform);
  const rng = world.rng('agents');
  let hash = hashes.get(world);
  if (!hash) hashes.set(world, (hash = new SpatialHash(3, 1024)));
  hash.build(list, T.x, T.y);
  const cand: number[] = [];
  let count = list.length;
  let eaten = 0, heat = 0, toDetritus = 0;
  const W = fs.w * fs.cell, H = fs.h * fs.cell, X0 = -W / 2, Y0 = -H / 2;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (world.alive[e] !== 1 || O.energy[e] <= 0) continue;
    const g = O.genome[e] as Genome;
    const x = T.x[e], y = T.y[e], hd = O.heading[e], form = O.form[e];
    // ---- perception
    const r = g.reach, a = 0.6;
    const lx = x + Math.cos(hd + a) * r, ly = y + Math.sin(hd + a) * r, rx = x + Math.cos(hd - a) * r, ry = y + Math.sin(hd - a) * r;
    let crowd = 0, kin = 0, prey = -1, preyD = Infinity;
    const m = hash.query(x, y, 0, r, cand);
    for (let q = 0; q < m; q++) {
      const o = cand[q];
      if (o === e || world.alive[o] !== 1 || O.energy[o] <= 0) continue;
      const dx = T.x[o] - x, dy = T.y[o] - y, d2 = dx * dx + dy * dy;
      if (d2 > r * r) continue;
      crowd++;
      const ahead = dx * Math.cos(hd) + dy * Math.sin(hd) > 0;
      if (ahead && O.lineage[o] === O.lineage[e]) kin++;
      if (form === 2 && O.form[o] !== 2 && d2 < preyD) { preyD = d2; prey = o; }
    }
    if (form === 2) {
      // hunters smell prey instead of nutrient: stereo cue from the nearest prey
      let l = 0, rr = 0;
      if (prey >= 0) {
        const ang = Math.atan2(T.y[prey] - y, T.x[prey] - x) - hd;
        const s = Math.sin(ang), c = 1 / (1 + Math.sqrt(preyD));
        if (s > 0) l = c; else rr = c;
        if (Math.cos(ang) > 0.9) { l = c; rr = c; }
      }
      sense[0] = l; sense[1] = rr;
    } else {
      sense[0] = fs.sample(food, lx, ly); sense[1] = fs.sample(food, rx, ry);
    }
    sense[2] = signal ? fs.sample(signal, lx, ly) : 0; sense[3] = signal ? fs.sample(signal, rx, ry) : 0;
    sense[4] = Math.min(1, crowd / 6); sense[5] = Math.min(1, O.energy[e] / p.reproduceAt); sense[6] = Math.min(1, kin / 3); sense[7] = 1;
    // ---- brain (memory = persistent hidden state)
    if (O.player[e]) {
      motor[0] = O.h0[e]; motor[1] = O.h1[e]; motor[2] = O.h2[e]; motor[3] = -1; motor[4] = 1;
    } else {
      for (let k = 0; k < 6; k++) hid[k] = (O as any)[HK[k]][e];
      thinkBrain(brainOf(g), sense, hid, 0, motor, tmp);
      for (let k = 0; k < 6; k++) (O as any)[HK[k]][e] = hid[k];
    }
    // ---- movement
    const speedMax = p.maxSpeed * (form === 2 ? 1.25 : 1) / Math.sqrt(g.size);
    const thrust = Math.max(0, motor[1] * 0.5 + 0.5);
    const nh = hd + motor[0] * p.turnRate * dt;
    const sp = thrust * speedMax;
    let nx = x + Math.cos(nh) * sp * dt, ny = y + Math.sin(nh) * sp * dt;
    let heading = nh;
    if (fs.wrap) { nx = ((((nx - X0) % W) + W) % W) + X0; ny = ((((ny - Y0) % H) + H) % H) + Y0; }
    else if (nx < X0 + 0.5 || ny < Y0 + 0.5 || nx > -X0 - 0.5 || ny > -Y0 - 0.5) { nx = Math.max(X0 + 0.5, Math.min(-X0 - 0.5, nx)); ny = Math.max(Y0 + 0.5, Math.min(-Y0 - 0.5, ny)); heading = nh + Math.PI * 0.6; }
    if (fs.isWall(nx, ny)) { nx = x; ny = y; heading = nh + Math.PI * 0.6 * (rng.chance(0.5) ? 1 : -1); }
    T.x[e] = nx; T.y[e] = ny; O.heading[e] = heading; O.speed[e] = sp;
    // ---- budget
    let en = O.energy[e];
    const cost = (p.metabolism * g.size * (form === 2 ? 3 : 1) + p.moveCost * thrust * thrust * g.size) * dt;
    en -= cost; heat += cost;
    // communication
    const em = Math.max(0, motor[2]);
    O.emit[e] = em;
    if (signal && em > 0.05) {
      fs.deposit(signal, nx, ny, em * dt * 4);
      const c = p.emitCost * em * dt;
      en -= c; heat += c;
    }
    // feeding
    if (form !== 2) {
      const got = fs.take(food, nx, ny, p.eatRate * g.size * dt * (form === 1 ? 1.4 : 1));
      en += got; eaten += got;
    } else if (prey >= 0 && preyD < (p.biteRadius * g.size) ** 2 && (O.genome[prey] as Genome).size * 0.9 < g.size + 0.4) {
      const take = O.energy[prey];
      // trophic transfer: 60% assimilated, rest to detritus
      en += take * 0.6; toDetritus += take * 0.4;
      if (detritus) fs.deposit(detritus, T.x[prey], T.y[prey], take * 0.4);
      O.energy[prey] = 0;
      world.events.emit('agent:eaten', prey);
      world.despawn(prey);
      count--;
    }
    // differentiation: irreversible commitment
    O.age[e] += dt;
    if (form === 0 && O.age[e] > p.commitAge && !O.player[e]) {
      O.form[e] = motor[3] > 0.6 ? 2 : 1;
      world.events.emit('agent:differentiate', O.form[e]);
    }
    // reproduction
    if (en > p.reproduceAt * g.size && motor[4] > -0.5 && form !== 0 && count < p.maxAgents && !O.player[e]) {
      const child = mutateGenome(g, rng, p.mutation);
      const give = en * 0.45;
      en -= give;
      const c = world.spawn();
      world.add(c, Transform, { x: nx + rng.range(-0.5, 0.5), y: ny + rng.range(-0.5, 0.5) });
      world.add(c, Organism, { genome: child, energy: give, heading: rng.range(0, Math.PI * 2), gen: O.gen[e] + 1, lineage: O.lineage[e] });
      world.view(Organism).gen[c] = O.gen[e] + 1;
      count++;
      world.events.emit('agent:birth', c);
    }
    // death
    if (en <= 0 || O.age[e] > p.maxAge * (0.8 + 0.4 * g.hue)) {
      const left = Math.max(0, en);
      // overdraft below zero was never real energy: book it back out of heat
      if (en < 0) heat += en;
      toDetritus += left;
      if (detritus && left > 0) fs.deposit(detritus, nx, ny, left);
      O.energy[e] = 0;
      world.events.emit('agent:death', e);
      world.despawn(e);
      count--;
    } else O.energy[e] = en;
  }
  world.ledger.transfer('energy', 'field:nutrient', 'organisms', eaten);
  world.ledger.transfer('energy', 'organisms', '@heat', heat);
  world.ledger.transfer('energy', 'organisms', detritus ? 'field:detritus' : '@lost', toDetritus);
  // immigration keeps the experiment alive and is accounted as an external input
  if (count < p.floor && world.tick % 10 === 0) {
    const g = randomGenome(rng);
    const e = spawnOrganism(world, g, rng.range(X0 + 1, -X0 - 1), rng.range(Y0 + 1, -Y0 - 1), 1);
    world.view(Organism).lineage[e] = e + world.tick * 4096;
  }
}

export const agentsPlugin: Plugin<Partial<AgentParams>> = registerPlugin({
  id: 'agents',
  description: 'Evolvable organisms: budgets, perception, memory, movement, signalling, differentiation, HyperNEAT brains.',
  install(world, options = {}) {
    world.setResource('agentParams', { ...DEFAULT_AGENT_PARAMS, ...options });
    world.addSystem({ name: 'agents', order: 20, update: agentSystem });
    world.onCommand('agents.params', (p) => Object.assign(world.res<AgentParams>('agentParams'), p));
    world.onCommand('agents.seed', (p) => {
      const rng = world.rng('agents');
      const fs = world.res<FieldSet>('fields');
      for (let i = 0; i < (p.count ?? 10); i++) {
        const e = spawnOrganism(world, p.genome ? structuredClone(p.genome) : randomGenome(rng), p.x ?? rng.range(-fs.width / 2 + 1, fs.width / 2 - 1), p.y ?? rng.range(-fs.height / 2 + 1, fs.height / 2 - 1), p.energy ?? 1);
        world.view(Organism).lineage[e] = p.lineage ?? e + world.tick * 4096;
      }
    });
    /** remove organisms in a disc, or all of one form: an ecological perturbation */
    world.onCommand('agents.cull', (p) => {
      const O = world.view(Organism), T = world.view(Transform);
      for (const e of world.query(Organism, Transform)) {
        if (O.player[e]) continue;
        const hit = p.form !== undefined ? O.form[e] === p.form : (T.x[e] - p.x) ** 2 + (T.y[e] - p.y) ** 2 < p.r * p.r;
        if (hit && (p.fraction === undefined || world.rng('agents').chance(p.fraction))) {
          world.ledger.transfer('energy', 'organisms', '@removed', O.energy[e]);
          O.energy[e] = 0;
          world.despawn(e);
        }
      }
    });
    /** steer the player-controlled organism: {turn, thrust, emit} */
    world.onCommand('agents.steer', (p) => {
      const O = world.view(Organism);
      for (const e of world.query(Organism)) if (O.player[e]) { O.h0[e] = p.turn ?? 0; O.h1[e] = p.thrust ?? 0; O.h2[e] = p.emit ?? 0; }
    });
  },
});

export interface Census { n: number; byForm: number[]; energy: number; meanGen: number; lineages: number; meanSize: number; meanLinks: number; signalling: number }
export function census(world: World): Census {
  const O = world.view(Organism);
  const c: Census = { n: 0, byForm: [0, 0, 0], energy: 0, meanGen: 0, lineages: 0, meanSize: 0, meanLinks: 0, signalling: 0 };
  const lin = new Set<number>();
  for (const e of world.query(Organism)) {
    c.n++; c.byForm[O.form[e]]++; c.energy += O.energy[e]; c.meanGen += O.gen[e]; lin.add(O.lineage[e]);
    const g = O.genome[e] as Genome;
    c.meanSize += g.size; c.meanLinks += brainOf(g).links; if (O.emit[e] > 0.05) c.signalling++;
  }
  if (c.n) { c.meanGen /= c.n; c.meanSize /= c.n; c.meanLinks /= c.n; c.signalling /= c.n; }
  c.lineages = lin.size;
  return c;
}
const M = (id: string, label: string, fn: (c: Census) => number) => registerMetric({ id, label, plugin: 'agents', fn: (w) => fn(census(w)) });
M('agents.n', 'organisms', (c) => c.n);
M('agents.juvenile', 'juveniles', (c) => c.byForm[0]);
M('agents.grazers', 'grazers', (c) => c.byForm[1]);
M('agents.hunters', 'hunters', (c) => c.byForm[2]);
M('agents.energy', 'organism energy', (c) => c.energy);
M('agents.generation', 'mean generation', (c) => c.meanGen);
M('agents.lineages', 'lineages', (c) => c.lineages);
M('agents.size', 'mean body size', (c) => c.meanSize);
M('agents.links', 'mean brain links', (c) => c.meanLinks);
M('agents.signalling', 'fraction signalling', (c) => c.signalling);
