import { defineComponent, Entity } from '../kernel/ecs';
import { Parent, Transform, installHierarchy } from '../kernel/hierarchy';
import { SpatialHash } from '../kernel/spatial';
import { registerMetric } from '../kernel/tracker';
import { Plugin, registerPlugin, Serializable, World } from '../kernel/world';
import { CompiledCppn, compileCppn, Cppn } from '../alife/cppn';
import type { FieldSet } from '../laws/field';

/**
 * Morphogenetic tissue: bodies are not meshes but populations of cells (ECS entities) that
 * divide, differentiate, signal and die according to a developmental program.
 *
 *  - mechanics: overdamped soft body (adhesion springs + steric repulsion, bonds form and break)
 *  - signalling: three morphogens diffusing through cell-cell bonds, with decay and surface leak
 *  - bioelectric memory: a bistable membrane voltage V coupled through gap junctions
 *  - decisions: a CPPN reads the cell's local state and outputs divide / die / fate / polarity
 *
 * FICTIONAL biology: mechanisms are inspired by developmental biology (organisers, lateral
 * inhibition, positional information, bioelectric prepatterns) but are not a validated model of
 * any organism.
 */
export const Cell = defineComponent(
  'Cell',
  {
    type: 'u8', body: 'i32', age: 'f32', energy: 'f32', v: 'f32', m0: 'f32', m1: 'f32', m2: 'f32',
    surf: 'f32', nb: 'u8', vd: 'f32', nx: 'f32', ny: 'f32', nz: 'f32', w: 'f32',
  },
  { energy: 1, body: -1 },
  'One cell of a tissue: fate, energy, voltage V, morphogens m0..m2, exposure, bond count, outward normal, wound signal w.',
);
export const Body = defineComponent('Body', { program: 'json', rev: 'i32', born: 'i32' }, {}, 'An organism: owns cells (scene-graph children) and a developmental program.');

export interface CellType {
  name: string;
  color: string;
  /** secretion rate of m0, m1, m2 */
  secrete: [number, number, number];
  /** voltage this fate clamps toward (-1 = none) */
  vClamp: number;
  divisible: boolean;
  /** fate the mother takes after dividing (-1 = same); gives L-system-like "tip leaves stalk" growth */
  trail: number;
  /** fate of the daughter (-1 = same as mother); an organiser with spawn=0 is a stem-cell niche */
  spawn: number;
  /** 0 = only bonds made at division; 1 = also sticks to neighbours */
  adhesion: number;
  /** cilia-like propulsion: force along the inward normal, scaled by exposure, summed over the body (default 0) */
  thrust?: number;
  /** turning about the dish normal y per unit thrust: a body with swirl swims in arcs (default 0) */
  swirl?: number;
  /** ionic mode: membrane permeability multipliers [Na, K, Cl] this fate expresses (default 1,1,1) */
  perm?: [number, number, number];
}

/**
 * Ionic bioelectricity (see src/bio/bioelectric.ts). When a program carries this block the
 * abstract bistable voltage is replaced by membrane voltage computed from ion fluxes, and
 * Cell.v becomes a depolarisation index in [0,1] between vHyp and vDep.
 */
export interface IonicParams {
  /** temperature [K] */
  T: number;
  /** membrane capacitance [F/m2] */
  cm: number;
  /** cell radius [m] and membrane thickness [m] */
  r: number;
  tm: number;
  /** bath and initial cytosolic concentrations of Na+, K+, Cl- [mol/m3 = mM] */
  env: [number, number, number];
  cell: [number, number, number];
  /** membrane diffusion constants of Na+, K+, Cl- [m2/s] */
  Dm: [number, number, number];
  /** maximum Na/K-ATPase rate [mol/m2 s] */
  alphaNaK: number;
  /** gap-junction area as a fraction of membrane area, gating threshold and window [mV], closed-state minimum */
  gjSurface: number;
  gjVthresh: number;
  gjVgrad: number;
  gjMin: number;
  /** seconds of physiology integrated per engine tick */
  bioDt: number;
  /** multiplier on concentration drift (1 = physical; larger compresses hours of ion drift) */
  ionAccel: number;
  /** voltages [mV] mapped to depolarisation index 0 and 1 */
  vHyp: number;
  vDep: number;
  /** valence of morphogens m0..m2: non-zero ones move between cells through gap junctions by electrodiffusion */
  charge: [number, number, number];
  /** channel-expression memory: Na permeability x (1 + memGain * g), g relaxing to the depolarisation index at memRate per tick */
  memGain: number;
  memRate: number;
  /** rule-network vdrive: +1 multiplies Na permeability by (1 + vdGain), -1 multiplies K permeability by (1 + vdGain) */
  vdGain: number;
}

export interface TissueParams {
  r0: number;
  springK: number;
  diffusion: [number, number, number];
  decay: [number, number, number];
  leak: [number, number, number];
  vCoupling: number;
  vBistable: number;
  vDriveRate: number;
  vClampRate: number;
  energyDiffusion: number;
  uptake: number;
  upkeep: number;
  divideCost: number;
  decisionInterval: number;
  divideProb: number;
  dieProb: number;
  switchProb: number;
  maxCells: number;
  noise: number;
  /** >0: cells are held in a slab |y| <= dish (a culture dish) */
  dish?: number;
  /** >0: cells are held inside a circular wall of this radius in the x-z plane */
  arena?: number;
  /** decay rate of the wound signal (per unit time) */
  woundDecay?: number;
  ionic?: IonicParams;
  /** pieces severed by a cut become separate bodies (they no longer re-adhere to each other) */
  fragments?: boolean;
}

export interface DevProgram {
  name: string;
  note?: string;
  cppn: Cppn;
  types: CellType[];
  params: TissueParams;
  /** fate of the founding cell (default 0) */
  zygote?: number;
}

export const DEFAULT_PARAMS: TissueParams = {
  r0: 1, springK: 0.8, diffusion: [1.2, 0.8, 1], decay: [0.38, 0.25, 0.1], leak: [0.05, 0.15, 0.1],
  vCoupling: 0.05, vBistable: 0.6, vDriveRate: 0.5, vClampRate: 1, energyDiffusion: 0.5, uptake: 0.25, upkeep: 0.04,
  divideCost: 0.3, decisionInterval: 6, divideProb: 0.5, dieProb: 0.15, switchProb: 0.35, maxCells: 900, noise: 0.3,
};

export const MAX_BONDS = 12;
export const cellInputs = (types: number) => ['m0', 'm1', 'm2', 'V', 'surface', 'crowd', 'age', 'energy', 'wound', ...Array.from({ length: types }, (_, i) => `is${i}`)];
export const cellOutputs = (types: number) => ['divide', 'die', ...Array.from({ length: types }, (_, i) => `fate${i}`), 'vdrive', 'pol_m0', 'pol_m1', 'pol_out'];

/** Bond every pair of the given cells closer than `reach` (used when a scaffold is placed). */
export function bondNearby(world: World, ids: readonly Entity[], reach: number, maxPerCell = MAX_BONDS): void {
  const T = world.view(Transform), bonds = world.res<Bonds>('bonds');
  const hash = new SpatialHash(reach, 4096);
  hash.build(ids as Entity[], T.x, T.y, T.z);
  const cand: number[] = [], count = new Map<number, number>();
  for (const a of ids) {
    const m = hash.query(T.x[a], T.y[a], T.z[a], reach, cand);
    const near = cand.slice(0, m).filter((b) => b > a).sort((p, q) => p - q);
    for (const b of near) {
      if ((count.get(a) ?? 0) >= maxPerCell) break;
      if ((count.get(b) ?? 0) >= maxPerCell) continue;
      if ((T.x[a] - T.x[b]) ** 2 + (T.y[a] - T.y[b]) ** 2 + (T.z[a] - T.z[b]) ** 2 > reach * reach) continue;
      bonds.add(a, b);
      count.set(a, (count.get(a) ?? 0) + 1); count.set(b, (count.get(b) ?? 0) + 1);
    }
  }
}

/** Undirected cell-cell bonds with a per-tick CSR adjacency. */
export class Bonds implements Serializable {
  a = new Int32Array(1024);
  b = new Int32Array(1024);
  n = 0;
  start = new Int32Array(1);
  adj = new Int32Array(0);

  add(i: number, j: number): void {
    if (this.n === this.a.length) {
      const na = new Int32Array(this.n * 2), nb = new Int32Array(this.n * 2);
      na.set(this.a); nb.set(this.b);
      this.a = na; this.b = nb;
    }
    this.a[this.n] = i;
    this.b[this.n++] = j;
  }
  /** keep only bonds for which keep(e) is true */
  filter(keep: (e: number) => boolean): void {
    let m = 0;
    for (let e = 0; e < this.n; e++)
      if (keep(e)) {
        this.a[m] = this.a[e];
        this.b[m++] = this.b[e];
      }
    this.n = m;
  }
  buildAdj(maxId: number): void {
    if (this.start.length < maxId + 2) this.start = new Int32Array(maxId + 2);
    else this.start.fill(0);
    if (this.adj.length < this.n * 2) this.adj = new Int32Array(this.n * 2 + 64);
    const s = this.start;
    for (let e = 0; e < this.n; e++) {
      s[this.a[e] + 1]++;
      s[this.b[e] + 1]++;
    }
    for (let i = 0; i <= maxId; i++) s[i + 1] += s[i];
    const cur = s.slice(0, maxId + 1);
    for (let e = 0; e < this.n; e++) {
      this.adj[cur[this.a[e]]++] = this.b[e];
      this.adj[cur[this.b[e]]++] = this.a[e];
    }
  }
  bonded(i: number, j: number): boolean {
    for (let k = this.start[i]; k < this.start[i + 1]; k++) if (this.adj[k] === j) return true;
    return false;
  }
  save(): any {
    return { a: this.a.slice(0, this.n), b: this.b.slice(0, this.n) };
  }
  load(d: any): void {
    this.n = d.a.length;
    this.a = new Int32Array(Math.max(1024, this.n * 2));
    this.b = new Int32Array(Math.max(1024, this.n * 2));
    this.a.set(d.a);
    this.b.set(d.b);
  }
}

interface Scratch {
  hash: SpatialHash;
  fx: Float64Array; fy: Float64Array; fz: Float64Array;
  d0: Float32Array; d1: Float32Array; d2: Float32Array; dv: Float32Array; de: Float32Array;
  programs: Map<Entity, { rev: number; epoch: number; net: CompiledCppn; program: DevProgram }>;
  cand: number[];
}
const scratchOf = new WeakMap<World, Scratch>();
function scratch(world: World): Scratch {
  let s = scratchOf.get(world);
  if (!s) {
    const z = () => new Float64Array(0);
    const f = () => new Float32Array(0);
    s = { hash: new SpatialHash(1.3, 4096), fx: z(), fy: z(), fz: z(), d0: f(), d1: f(), d2: f(), dv: f(), de: f(), programs: new Map(), cand: [] };
    scratchOf.set(world, s);
  }
  const n = world.capacity;
  if (s.fx.length < n) {
    s.fx = new Float64Array(n); s.fy = new Float64Array(n); s.fz = new Float64Array(n);
    s.d0 = new Float32Array(n); s.d1 = new Float32Array(n); s.d2 = new Float32Array(n); s.dv = new Float32Array(n); s.de = new Float32Array(n);
  }
  return s;
}

export function programOf(world: World, body: Entity): { net: CompiledCppn; program: DevProgram } {
  const s = scratch(world);
  const B = world.view(Body);
  let c = s.programs.get(body);
  if (!c || c.rev !== B.rev[body] || c.epoch !== world.epoch) {
    const program = B.program[body] as DevProgram;
    c = { rev: B.rev[body], epoch: world.epoch, net: compileCppn(program.cppn), program };
    s.programs.set(body, c);
  }
  return c;
}

export function bodies(world: World): readonly Entity[] {
  return world.query(Body);
}

export function spawnCell(world: World, body: Entity, x: number, y: number, z: number, init: Partial<Record<string, number>> = {}): Entity {
  const e = world.spawn();
  world.add(e, Transform, { x, y, z });
  world.add(e, Cell, { body, ...init });
  world.add(e, Parent, { id: body });
  return e;
}

const zygoteType = (p: DevProgram) => Math.max(0, Math.min(p.types.length - 1, p.zygote ?? 0));

export function spawnBody(world: World, program: DevProgram, x = 0, y = 0, z = 0): Entity {
  const body = world.spawn();
  world.add(body, Transform, { x, y, z });
  world.add(body, Body, { program, rev: 0, born: world.tick });
  spawnCell(world, body, 0, 0, 0, { type: zygoteType(program), v: 1, energy: 1 });
  world.ledger.transfer('energy', '@environment', 'tissue', 1);
  return body;
}

function removeCell(world: World, e: Entity, reason: string): void {
  if (!world.isAlive(e)) return;
  const C = world.view(Cell);
  world.ledger.transfer('energy', 'tissue', reason === 'cut' ? '@removed' : '@detritus', C.energy[e]);
  C.energy[e] = 0;
  if (reason === 'cut') {
    // neighbours that lose a bond to an injury carry a wound signal
    const bonds = world.res<Bonds>('bonds');
    if (e + 1 < bonds.start.length) for (let k = bonds.start[e]; k < bonds.start[e + 1]; k++) { const j = bonds.adj[k]; if (world.alive[j] === 1 && world.has(j, Cell)) C.w[j] = 1; }
  }
  world.despawn(e);
}

// ---------------------------------------------------------------------------
function mechanics(world: World, dt: number): void {
  const cells = world.query(Cell, Transform);
  if (!cells.length) return;
  const bonds = world.res<Bonds>('bonds');
  const s = scratch(world);
  const T = world.view(Transform), C = world.view(Cell);
  const x = T.x, y = T.y, z = T.z;
  const { fx, fy, fz } = s;
  // one program's mechanics params are used for all bodies in a world (bodies share a medium)
  const P = programOf(world, C.body[cells[0]]).program;
  const p = P.params;
  const r0 = p.r0, rBreak = r0 * 1.9, rBond = r0 * 1.2;
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    fx[e] = fy[e] = fz[e] = 0;
  }
  // springs; drop over-stretched or dangling bonds
  bonds.filter((k) => {
    const a = bonds.a[k], b = bonds.b[k];
    if (world.alive[a] !== 1 || world.alive[b] !== 1) return false;
    const dx = x[b] - x[a], dy = y[b] - y[a], dz = z[b] - z[a];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
    if (d > rBreak) return false;
    const f = (d - r0) / d;
    fx[a] += dx * f; fy[a] += dy * f; fz[a] += dz * f;
    fx[b] -= dx * f; fy[b] -= dy * f; fz[b] -= dz * f;
    return true;
  });
  bonds.buildAdj(world.nextId);
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    C.nb[e] = bonds.start[e + 1] - bonds.start[e];
  }
  // steric repulsion + adhesion (new bonds)
  s.hash.cellSize = r0 * 1.3;
  s.hash.build(cells, x, y, z);
  const cand = s.cand;
  const types = P.types;
  for (let i = 0; i < cells.length; i++) {
    const a = cells[i];
    const m = s.hash.query(x[a], y[a], z[a], rBond, cand);
    for (let q = 0; q < m; q++) {
      const b = cand[q];
      if (b <= a) continue;
      const dx = x[b] - x[a], dy = y[b] - y[a], dz = z[b] - z[a];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= rBond * rBond || bonds.bonded(a, b)) continue;
      const d = Math.sqrt(d2) || 1e-6;
      if (d < r0) {
        const f = (d - r0) / d;
        fx[a] += dx * f; fy[a] += dy * f; fz[a] += dz * f;
        fx[b] -= dx * f; fy[b] -= dy * f; fz[b] -= dz * f;
      }
      if (C.nb[a] < MAX_BONDS && C.nb[b] < MAX_BONDS && C.body[a] === C.body[b] && (types[C.type[a]]?.adhesion ?? 1) > 0 && (types[C.type[b]]?.adhesion ?? 1) > 0) {
        bonds.add(a, b);
        C.nb[a]++;
        C.nb[b]++;
      }
    }
  }
  const dish = p.dish ?? 0, arena = p.arena ?? 0;
  // cilia: each ciliated cell pushes along its inward normal; the body takes the sum as a whole
  // (translation) and turns about the dish normal in proportion to swirl
  if (types.some((t) => t.thrust)) {
    const acc = new Map<number, number[]>(); // body -> [Fx, Fy, Fz, torque, n, cx, cz]
    for (let i = 0; i < cells.length; i++) {
      const e = cells[i];
      let a = acc.get(C.body[e]);
      if (!a) acc.set(C.body[e], (a = [0, 0, 0, 0, 0, 0, 0]));
      a[4]++; a[5] += x[e]; a[6] += z[e];
      const t = types[C.type[e]];
      if (!t?.thrust) continue;
      const k = t.thrust * C.surf[e];
      a[0] -= C.nx[e] * k; a[1] -= C.ny[e] * k; a[2] -= C.nz[e] * k; a[3] += (t.swirl ?? 0) * k;
    }
    for (let i = 0; i < cells.length; i++) {
      const e = cells[i], a = acc.get(C.body[e])!;
      if (a[0] === 0 && a[2] === 0 && a[3] === 0) continue;
      const n = a[4], w = a[3] / (n * n);
      fx[e] += a[0] / n - w * (z[e] - a[6] / n); fy[e] += a[1] / n; fz[e] += a[2] / n + w * (x[e] - a[5] / n);
    }
  }
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    if (arena > 0) { const rr = Math.hypot(x[e], z[e]); if (rr > arena) { const k = (4 * (rr - arena)) / rr; fx[e] -= x[e] * k; fz[e] -= z[e] * k; } }
    if (dish > 0) { if (y[e] > dish) fy[e] -= (y[e] - dish) * 4; else if (y[e] < -dish) fy[e] -= (y[e] + dish) * 4; }
  }
  const mu = Math.min(0.12, p.springK * dt);
  const maxStep = 0.3 * r0;
  const fs = world.tryRes<FieldSet>('fields');
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    let dx = fx[e] * mu, dy = fy[e] * mu, dz = fz[e] * mu;
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (l > maxStep) { const k = maxStep / l; dx *= k; dy *= k; dz *= k; }
    if (fs && fs.isWall(x[e] + dx, z[e] + dz)) { dx = 0; dz = 0; }
    x[e] += dx; y[e] += dy; z[e] += dz;
  }
  // adjacency again (new bonds) + exposure and outward normal
  bonds.buildAdj(world.nextId);
  const adj = bonds.adj, st = bonds.start;
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    let nx = 0, ny = 0, nz = 0;
    const k0 = st[e], k1 = st[e + 1];
    for (let k = k0; k < k1; k++) {
      const j = adj[k];
      const dx = x[j] - x[e], dy = y[j] - y[e], dz = z[j] - z[e];
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
      nx -= dx / d; ny -= dy / d; nz -= dz / d;
    }
    const n = k1 - k0;
    C.nb[e] = n;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    C.surf[e] = n === 0 ? 1 : l / n;
    if (l > 1e-6) { C.nx[e] = nx / l; C.ny[e] = ny / l; C.nz[e] = nz / l; }
  }
}

function signals(world: World, dt: number): void {
  const cells = world.query(Cell, Transform);
  if (!cells.length) return;
  const bonds = world.res<Bonds>('bonds');
  const s = scratch(world);
  const C = world.view(Cell), T = world.view(Transform);
  const { d0, d1, d2, dv, de } = s;
  const fs = world.tryRes<FieldSet>('fields');
  const nutrient = fs?.fields.get('nutrient');
  const P = programOf(world, C.body[cells[0]]).program;
  const p = P.params;
  const types = P.types;
  const io = p.ionic;
  // charged morphogens travel through gap junctions (bio.electric); voltage comes from ion fluxes
  const D0 = io && io.charge[0] ? 0 : p.diffusion[0], D1 = io && io.charge[1] ? 0 : p.diffusion[1], D2 = io && io.charge[2] ? 0 : p.diffusion[2];
  const wk = Math.exp(-(p.woundDecay ?? 0.05) * dt);
  const maxD = Math.max(p.diffusion[0], p.diffusion[1], p.diffusion[2], p.energyDiffusion, p.vCoupling);
  const sub = Math.max(1, Math.ceil(dt * maxD * MAX_BONDS / 0.8));
  const h = dt / sub;
  const m0 = C.m0, m1 = C.m1, m2 = C.m2, V = C.v, E = C.energy;
  let uptakeSum = 0, upkeepSum = 0;
  for (let it = 0; it < sub; it++) {
    for (let i = 0; i < cells.length; i++) {
      const e = cells[i];
      d0[e] = d1[e] = d2[e] = dv[e] = de[e] = 0;
    }
    for (let k = 0; k < bonds.n; k++) {
      const a = bonds.a[k], b = bonds.b[k];
      let q = m0[b] - m0[a]; d0[a] += q; d0[b] -= q;
      q = m1[b] - m1[a]; d1[a] += q; d1[b] -= q;
      q = m2[b] - m2[a]; d2[a] += q; d2[b] -= q;
      q = V[b] - V[a]; dv[a] += q; dv[b] -= q;
      q = E[b] - E[a]; de[a] += q; de[b] -= q;
    }
    for (let i = 0; i < cells.length; i++) {
      const e = cells[i];
      const t = types[C.type[e]] ?? types[0];
      const expo = Math.max(0, 1 - C.nb[e] / 10);
      m0[e] = Math.max(0, m0[e] + h * (D0 * d0[e] - (p.decay[0] + p.leak[0] * expo) * m0[e] + t.secrete[0]));
      m1[e] = Math.max(0, m1[e] + h * (D1 * d1[e] - (p.decay[1] + p.leak[1] * expo) * m1[e] + t.secrete[1]));
      m2[e] = Math.max(0, m2[e] + h * (D2 * d2[e] - (p.decay[2] + p.leak[2] * expo) * m2[e] + t.secrete[2]));
      if (!io) {
        const v = V[e];
        let dV = p.vCoupling * dv[e] + p.vBistable * 4 * v * (1 - v) * (v - 0.5) + p.vDriveRate * C.vd[e];
        if (t.vClamp >= 0) dV += p.vClampRate * (t.vClamp - v);
        const nv = v + h * dV;
        V[e] = nv < 0 ? 0 : nv > 1 ? 1 : nv;
      }
      const food = nutrient ? fs!.sample(nutrient, T.x[e], T.z[e]) : 1;
      const up = Math.min(h * p.uptake * food * (0.15 + expo), Math.max(0, 2 - E[e]));
      const keep = h * p.upkeep;
      E[e] += h * p.energyDiffusion * de[e] + up - keep;
      uptakeSum += up;
      upkeepSum += keep;
    }
  }
  world.ledger.transfer('energy', '@environment', 'tissue', uptakeSum);
  world.ledger.transfer('energy', 'tissue', '@heat', upkeepSum);
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    C.age[e] += dt;
    C.w[e] *= wk;
    if (E[e] <= 0) {
      // starvation: the (non-positive) remainder is booked so the ledger stays exact
      world.ledger.transfer('energy', 'tissue', '@detritus', E[e]);
      E[e] = 0;
      world.events.emit('tissue:starved', e);
      world.despawn(e);
    }
  }
}

const inBuf = new Float64Array(32);
const outBuf = new Float64Array(32);

function decide(world: World): void {
  const cells = world.query(Cell, Transform);
  if (!cells.length) return;
  const bonds = world.res<Bonds>('bonds');
  const C = world.view(Cell), T = world.view(Transform);
  const rng = world.rng('tissue');
  const tick = world.tick;
  let count = cells.length;
  const adj = bonds.adj, st = bonds.start;
  for (let i = 0; i < cells.length; i++) {
    const e = cells[i];
    if (world.alive[e] !== 1) continue;
    const { net, program } = programOf(world, C.body[e]);
    const p = program.params;
    if ((tick + e * 3) % p.decisionInterval !== 0) continue;
    const nT = program.types.length;
    const type = C.type[e] < nT ? C.type[e] : 0;
    inBuf[0] = C.m0[e]; inBuf[1] = C.m1[e]; inBuf[2] = C.m2[e]; inBuf[3] = C.v[e];
    inBuf[4] = C.surf[e]; inBuf[5] = C.nb[e] / MAX_BONDS; inBuf[6] = 1 - Math.exp(-C.age[e] / 20); inBuf[7] = C.energy[e] * 0.5; inBuf[8] = C.w[e];
    for (let k = 0; k < nT; k++) inBuf[9 + k] = k === type ? 1 : 0;
    net.eval(inBuf, outBuf);
    const oV = 2 + nT;
    const vd = outBuf[oV];
    C.vd[e] = vd < -1 ? -1 : vd > 1 ? 1 : vd === vd ? vd : 0;
    // fate
    let best = -1, bestV = 0.5;
    for (let k = 0; k < nT; k++) if (outBuf[2 + k] > bestV) { bestV = outBuf[2 + k]; best = k; }
    if (best >= 0 && best !== type) {
      // rule strength above threshold sets the switching probability (weak rules = rare, spaced events)
      if (rng.chance(p.switchProb * Math.min(1, (bestV - 0.5) * 2))) {
        C.type[e] = best;
        world.events.emit('tissue:differentiate', best);
      }
      continue;
    }
    if (outBuf[1] > 0.5 && rng.chance(p.dieProb)) {
      world.events.emit('tissue:apoptosis', e);
      removeCell(world, e, 'apoptosis');
      count--;
      continue;
    }
    const t = program.types[type];
    if (outBuf[0] > 0.5 && t.divisible && count < p.maxCells && C.nb[e] < MAX_BONDS && C.energy[e] > p.divideCost + 0.25 && rng.chance(Math.min(1, outBuf[0]) * p.divideProb)) {
      // polarity: outward normal, morphogen gradients (estimated over bonds), noise
      let g0x = 0, g0y = 0, g0z = 0, g1x = 0, g1y = 0, g1z = 0;
      for (let k = st[e]; k < st[e + 1]; k++) {
        const j = adj[k];
        if (world.alive[j] !== 1) continue;
        const dx = T.x[j] - T.x[e], dy = T.y[j] - T.y[e], dz = T.z[j] - T.z[e];
        const a = C.m0[j] - C.m0[e], b = C.m1[j] - C.m1[e];
        g0x += a * dx; g0y += a * dy; g0z += a * dz;
        g1x += b * dx; g1y += b * dy; g1z += b * dz;
      }
      const l0 = Math.sqrt(g0x * g0x + g0y * g0y + g0z * g0z) || 1;
      const l1 = Math.sqrt(g1x * g1x + g1y * g1y + g1z * g1z) || 1;
      const w0 = outBuf[oV + 1], w1 = outBuf[oV + 2], wo = outBuf[oV + 3];
      let dx = wo * C.nx[e] + (w0 * g0x) / l0 + (w1 * g1x) / l1 + p.noise * rng.normal();
      let dy = wo * C.ny[e] + (w0 * g0y) / l0 + (w1 * g1y) / l1 + p.noise * rng.normal();
      let dz = wo * C.nz[e] + (w0 * g0z) / l0 + (w1 * g1z) / l1 + p.noise * rng.normal();
      let l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (!(l > 1e-6)) { dx = rng.normal(); dy = rng.normal(); dz = rng.normal(); l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1; }
      const off = (0.6 * p.r0) / l;
      const half = (C.energy[e] - p.divideCost) * 0.5;
      world.ledger.transfer('energy', 'tissue', '@heat', p.divideCost);
      const px = T.x[e], py = T.y[e], pz = T.z[e];
      const init = { type: t.spawn >= 0 && t.spawn < nT ? t.spawn : type, v: C.v[e], m0: C.m0[e], m1: C.m1[e], m2: C.m2[e], energy: half, vd: C.vd[e], w: C.w[e] * 0.85 };
      const body = C.body[e];
      const d = spawnCell(world, body, px + dx * off, py + dy * off, pz + dz * off, init);
      // (columns may have been reallocated by spawn: re-read through the view objects)
      world.view(Cell).energy[e] = half;
      world.view(Cell).age[e] *= 0.5;
      if (t.trail >= 0 && t.trail < nT) world.view(Cell).type[e] = t.trail;
      bonds.add(e, d);
      count++;
      world.events.emit('tissue:divide', type);
    }
  }
}

/**
 * Give every connected piece of a body its own Body entity (same program). The piece holding the
 * lowest cell id keeps the original body. Returns the number of new bodies.
 */
export function separatePieces(world: World): number {
  const bonds = world.res<Bonds>('bonds');
  const C = world.view(Cell);
  const cells = world.query(Cell, Transform);
  const root = new Map<number, number>();
  const find = (a: number): number => { let r = a; while (root.get(r) !== r) r = root.get(r)!; root.set(a, r); return r; };
  for (const e of cells) root.set(e, e);
  for (let k = 0; k < bonds.n; k++) {
    const a = bonds.a[k], b = bonds.b[k];
    if (!root.has(a) || !root.has(b) || C.body[a] !== C.body[b]) continue;
    const ra = find(a), rb = find(b);
    if (ra !== rb) root.set(Math.max(ra, rb), Math.min(ra, rb));
  }
  const unsplit = world.tryRes<number[]>('tissue.unsplit') ?? [];
  const from: [number, number][] = [];
  const keeper = new Map<number, number>(); // body -> root that keeps it
  const moved = new Map<number, number>(); // root -> new body
  let made = 0;
  for (const e of cells) {
    const r = find(e), body = world.view(Cell).body[e];
    if (unsplit.includes(body)) continue;
    if (!keeper.has(body)) keeper.set(body, r);
    if (keeper.get(body) === r) continue;
    let nb = moved.get(r);
    if (nb === undefined) {
      const B = world.view(Body), T = world.view(Transform);
      nb = world.spawn();
      world.add(nb, Transform, { x: T.x[body], y: T.y[body], z: T.z[body] });
      world.add(nb, Body, { program: B.program[body], rev: 0, born: world.tick });
      moved.set(r, nb);
      from.push([nb, body]);
      made++;
    }
    world.view(Cell).body[e] = nb;
    world.view(Parent).id[e] = nb;
  }
  if (made) world.events.emit('tissue:fragment', { pieces: made + 1, from });
  return made;
}
const fragmenting = (world: World): boolean => {
  const b = world.query(Body)[0];
  return b !== undefined && !!(world.view(Body).program[b] as DevProgram).params.fragments;
};

export interface TissueOptions {
  order?: number;
}

export const tissuePlugin: Plugin<TissueOptions> = registerPlugin({
  id: 'tissue',
  description: 'Cell-based morphogenesis: soft-body mechanics, morphogen + bioelectric signalling, CPPN developmental programs.',
  install(world, options = {}) {
    installHierarchy(world);
    world.setResource('bonds', new Bonds());
    const order = options.order ?? 10;
    world.addSystem({ name: 'tissue.mechanics', order, update: mechanics });
    world.addSystem({ name: 'tissue.signals', order: order + 1, update: signals });
    world.addSystem({ name: 'tissue.decide', order: order + 2, update: decide });

    const inRegion = (p: any, x: number, y: number, z: number) => {
      if (p.plane) {
        const [nx, ny, nz, d] = p.plane;
        return nx * x + ny * y + nz * z > d;
      }
      // slab [nx,ny,nz,d0,d1]: between two parallel planes; slabs: any of several
      const slabs: number[][] | undefined = p.slabs ?? (p.slab ? [p.slab] : undefined);
      if (slabs) return slabs.some(([nx, ny, nz, d0, d1]) => { const q = nx * x + ny * y + nz * z; return q > d0 && q < d1; });
      const dx = x - p.x, dy = y - p.y, dz = z - p.z;
      return dx * dx + dy * dy + dz * dz <= p.r * p.r;
    };
    /** remove cells inside a sphere {x,y,z,r}, beyond a plane {plane:[nx,ny,nz,d]} or inside slabs {slab:[nx,ny,nz,d0,d1]}; {body} limits the cut to one body */
    world.onCommand('tissue.cut', (p) => {
      const T = world.view(Transform);
      let n = 0;
      // a slicing cut passes through bodies registered as unsplittable (e.g. a pool of loose cells)
      const spare = p.slab || p.slabs ? world.tryRes<number[]>('tissue.unsplit') ?? [] : [];
      const C = world.view(Cell);
      for (const e of world.query(Cell, Transform)) {
        if (spare.includes(C.body[e])) continue;
        if (p.body !== undefined && C.body[e] !== p.body) continue;
        if (inRegion(p, T.x[e], T.y[e], T.z[e])) {
          removeCell(world, e, 'cut');
          n++;
        }
      }
      world.events.emit('tissue:cut', { removed: n });
      if (n && fragmenting(world)) {
        world.flush();
        // drop bonds of removed cells now: a new body entity may reuse one of their ids
        const bonds = world.res<Bonds>('bonds');
        bonds.filter((k) => world.alive[bonds.a[k]] === 1 && world.alive[bonds.b[k]] === 1);
        bonds.buildAdj(world.nextId);
        separatePieces(world);
      }
    });
    /** remove all cells of one fate */
    world.onCommand('tissue.ablate', (p) => {
      const C = world.view(Cell);
      let n = 0;
      const types: number[] = p.types ?? [p.type];
      for (const e of world.query(Cell)) if (types.includes(C.type[e])) { removeCell(world, e, 'cut'); n++; }
      world.events.emit('tissue:cut', { removed: n });
    });
    /** paint a cell channel (v, m0, m1, m2, energy) inside a region */
    world.onCommand('tissue.pen', (p) => {
      const T = world.view(Transform);
      const col = (world.view(Cell) as any)[p.channel] as Float32Array | undefined;
      if (!col || !['v', 'm0', 'm1', 'm2'].includes(p.channel)) return;
      for (const e of world.query(Cell, Transform)) if (inRegion(p, T.x[e], T.y[e], T.z[e])) col[e] = p.value;
    });
    /**
     * Graft cells at given points {points:[[x,y,z]...], type, body?}: lets L-systems, graph
     * grammars and implicit surfaces provide a scaffold that the developmental program then
     * maintains, remodels or resorbs. Points closer than 1.4 r0 are bonded.
     */
    world.onCommand('tissue.graft', (p) => {
      const list = world.query(Body);
      const body = p.body ?? list[0];
      if (body === undefined || !world.has(body, Body)) return;
      const program = world.view(Body).program[body] as DevProgram;
      const room = Math.max(0, program.params.maxCells - world.query(Cell).length);
      const pts: number[][] = (p.points ?? []).slice(0, room);
      const ids = pts.map((q) => spawnCell(world, body, q[0], q[1], q[2], { type: p.type ?? 0, v: 0, energy: 1 }));
      const lim = (1.4 * program.params.r0) ** 2;
      const bonds = world.res<Bonds>('bonds');
      for (let i = 0; i < pts.length; i++) {
        let made = 0;
        for (let j = i + 1; j < pts.length && made < 4; j++) {
          const d = (pts[i][0] - pts[j][0]) ** 2 + (pts[i][1] - pts[j][1]) ** 2 + (pts[i][2] - pts[j][2]) ** 2;
          if (d <= lim) { bonds.add(ids[i], ids[j]); made++; }
        }
      }
      world.ledger.transfer('energy', '@environment', 'tissue', ids.length);
      world.events.emit('tissue:graft', { added: ids.length });
    });
    world.onCommand('tissue.program', (p) => {
      // no body given: every body in the world takes the program
      const B = world.view(Body);
      for (const body of p.body !== undefined ? [p.body] : world.query(Body)) {
        if (!world.has(body, Body)) continue;
        B.program[body] = structuredClone(p.program);
        B.rev[body]++;
        world.events.emit('tissue:program', { body });
      }
    });
    /** restart development from a zygote (optionally with a new program) */
    world.onCommand('tissue.regrow', (p) => {
      const list = world.query(Body);
      const body = p.body ?? list[0];
      if (body === undefined || !world.has(body, Body)) return;
      for (const e of world.query(Cell)) if (world.view(Cell).body[e] === body) removeCell(world, e, 'cut');
      world.flush();
      const B = world.view(Body);
      if (p.program) B.program[body] = structuredClone(p.program);
      B.rev[body]++;
      B.born[body] = world.tick;
      spawnCell(world, body, 0, 0, 0, { type: zygoteType(B.program[body]), v: 1, energy: 1 });
      world.ledger.transfer('energy', '@environment', 'tissue', 1);
    });
  },
});

// ---------------------------------------------------------------------------
// Measurements (all computed from live cell state)
// ---------------------------------------------------------------------------
export interface Morphology {
  cells: number;
  byType: number[];
  centroid: [number, number, number];
  rg: number;
  maxRadius: number;
  /** radial histogram of cell distance from centroid, 8 bins of width r0 * 1.5 */
  radial: number[];
  components: number;
  cycles: number;
  bonds: number;
  meanV: number;
  energy: number;
  /** principal-axis anisotropy 0 (sphere) .. 1 (line) */
  anisotropy: number;
}

export function morphology(world: World, body?: Entity): Morphology {
  const C = world.view(Cell), T = world.view(Transform);
  const cells = world.query(Cell, Transform).filter((e) => body === undefined || C.body[e] === body);
  const n = cells.length;
  const byType = [0, 0, 0, 0, 0, 0, 0, 0];
  let cx = 0, cy = 0, cz = 0, v = 0, en = 0;
  for (const e of cells) {
    byType[C.type[e]]++;
    cx += T.x[e]; cy += T.y[e]; cz += T.z[e];
    v += C.v[e]; en += C.energy[e];
  }
  if (n) { cx /= n; cy /= n; cz /= n; }
  let rg = 0, maxR = 0;
  const radial = new Array(8).fill(0);
  let xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
  for (const e of cells) {
    const dx = T.x[e] - cx, dy = T.y[e] - cy, dz = T.z[e] - cz;
    const r2 = dx * dx + dy * dy + dz * dz;
    rg += r2;
    const r = Math.sqrt(r2);
    if (r > maxR) maxR = r;
    radial[Math.min(7, Math.floor(r / 1.5))]++;
    xx += dx * dx; yy += dy * dy; zz += dz * dz; xy += dx * dy; xz += dx * dz; yz += dy * dz;
  }
  // union-find over bonds for connected components
  const parent = new Map<number, number>();
  for (const e of cells) parent.set(e, e);
  const find = (a: number): number => {
    let r = a;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(a) !== r) { const nx = parent.get(a)!; parent.set(a, r); a = nx; }
    return r;
  };
  const bonds = world.tryRes<Bonds>('bonds');
  let nb = 0, comps = n;
  if (bonds)
    for (let k = 0; k < bonds.n; k++) {
      const a = bonds.a[k], b = bonds.b[k];
      if (!parent.has(a) || !parent.has(b)) continue;
      nb++;
      const ra = find(a), rb = find(b);
      if (ra !== rb) { parent.set(ra, rb); comps--; }
    }
  // largest eigenvalue of the covariance by power iteration -> anisotropy
  let aniso = 0;
  if (n > 2) {
    let ax = 1, ay = 0.7, az = 0.3, lam = 0;
    for (let it = 0; it < 24; it++) {
      const bx = xx * ax + xy * ay + xz * az, by = xy * ax + yy * ay + yz * az, bz = xz * ax + yz * ay + zz * az;
      lam = Math.sqrt(bx * bx + by * by + bz * bz) || 1e-12;
      ax = bx / lam; ay = by / lam; az = bz / lam;
    }
    const tr = xx + yy + zz;
    aniso = tr > 0 ? Math.max(0, Math.min(1, (lam / tr - 1 / 3) * 1.5)) : 0;
  }
  return {
    cells: n, byType, centroid: [cx, cy, cz], rg: n ? Math.sqrt(rg / n) : 0, maxRadius: maxR, radial,
    components: comps, cycles: nb - n + comps, bonds: nb, meanV: n ? v / n : 0, energy: en, anisotropy: aniso,
  };
}

/** Fixed-length shape descriptor used for recovery scores and novelty search. */
export function morphologyVector(m: Morphology): number[] {
  const n = Math.max(1, m.cells);
  return [m.cells / 400, m.rg / 6, m.maxRadius / 12, m.anisotropy, m.byType[1] / 40, m.byType[2] / 10, m.byType[3] / 100, ...m.radial.map((c) => c / n)];
}

export function vectorDistance(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

const M = (id: string, label: string, fn: (m: Morphology) => number, unit?: string) =>
  registerMetric({ id, label, unit, plugin: 'tissue', fn: (w) => fn(morphology(w)) });
M('tissue.cells', 'cells', (m) => m.cells);
M('tissue.stem', 'stem cells', (m) => m.byType[0]);
M('tissue.organizers', 'organiser cells', (m) => m.byType[1]);
M('tissue.tips', 'growing tips', (m) => m.byType[2]);
M('tissue.limb', 'limb cells', (m) => m.byType[3]);
M('tissue.rg', 'radius of gyration', (m) => m.rg, 'r₀');
M('tissue.extent', 'max radius', (m) => m.maxRadius, 'r₀');
M('tissue.anisotropy', 'anisotropy', (m) => m.anisotropy);
M('tissue.components', 'connected pieces β₀', (m) => m.components);
M('tissue.cycles', 'bond cycles β₁', (m) => m.cycles);
M('tissue.meanV', 'mean voltage', (m) => m.meanV);
M('tissue.energy', 'stored energy', (m) => m.energy);
