import { createCppn } from '../alife/cppn';
import { Domain, Evaluation } from '../alife/evolve';
import { Entity } from '../kernel/ecs';
import { Parent, Transform } from '../kernel/hierarchy';
import { Rng } from '../kernel/rng';
import { registerMetric } from '../kernel/tracker';
import { World } from '../kernel/world';
import { bioelectricPlugin, IONIC_XENOPUS } from '../bio/bioelectric';
import { packPoints } from '../morpho/sdf';
import { Body, Bonds, bondNearby, Cell, CellType, cellInputs, cellOutputs, DEFAULT_PARAMS, DevProgram, spawnCell, tissuePlugin } from '../morpho/tissue';
import { createWorld, registerGame } from './registry';

/**
 * Digital xenobots: clumps of cells with no rule network at all, only a shape and a patch of
 * ciliated cells. They swim in a dish of loose cells, push the loose cells into piles, and piles
 * that grow large enough round up, ciliate and swim off as offspring: kinematic self-replication.
 *
 * MODEL, after Kriegman, Blackiston, Levin & Bongard (PNAS 2020, 2021). Not a physical
 * simulation of Xenopus tissue: cilia are a force on exposed cells, the dish is a slab, loose
 * cells stick on contact, and "maturation" is a size threshold. Membrane voltage is computed by
 * the ionic plugin with the amphibian ion profile but does not steer behaviour here.
 */
export const XENO_TYPES: CellType[] = [
  { name: 'loose', color: '#7d8aa0', secrete: [0, 0, 0], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1 },
  { name: 'epidermis', color: '#58c7a0', secrete: [0, 0, 0], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1 },
  { name: 'ciliated', color: '#ff9f43', secrete: [0, 0, 0], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1, thrust: 3, swirl: 2, perm: [4, 1, 1] },
];

/** The body design: what evolution searches over. All lengths in cell diameters. */
export interface XenoDesign {
  /** body radius */
  radius: number;
  /** half-angle of the mouth cut out of the disc [rad]; 0 = sphere, about 0.6 = the "Pac-Man" */
  mouth: number;
  /** half-angle of the ciliated patch, centred opposite the mouth [rad] */
  cilia: number;
  /** thrust and turning of ciliated cells */
  thrust: number;
  swirl: number;
}
export const XENO_DESIGNS: Record<string, XenoDesign> = {
  spheroid: { radius: 2.6, mouth: 0, cilia: 1.0, thrust: 3, swirl: 2 },
  'c-shape': { radius: 3.0, mouth: 0.65, cilia: 1.0, thrust: 3, swirl: 2 },
};

export interface XenoConfig {
  design: string | XenoDesign;
  parents: number;
  /** loose cells scattered in the dish */
  loose: number;
  /** dish radius */
  dish: number;
  /** a pile of at least this many loose cells matures into an offspring */
  pile: number;
  /** ticks a pile must hold together before it matures */
  mature: number;
}
/** World state of the replication process (serialised with the world). */
export interface XenoState { pool: Entity; pile: number; mature: number; since: Record<number, number>; born: number; generation: Record<number, number> }

function xenoProgram(d: XenoDesign, dish: number): DevProgram {
  const types = structuredClone(XENO_TYPES);
  types[2].thrust = d.thrust; types[2].swirl = d.swirl;
  return {
    name: 'Xenobot', note: 'no developmental rules: shape + cilia only',
    cppn: createCppn(cellInputs(3), cellOutputs(3)), types,
    params: {
      ...structuredClone(DEFAULT_PARAMS), upkeep: 0, uptake: 0, divideProb: 0, dieProb: 0, switchProb: 0, decisionInterval: 1000, maxCells: 4000,
      dish: 0.9, arena: dish, fragments: true, ionic: { ...IONIC_XENOPUS, vHyp: -110, vDep: -40 },
    },
  };
}

function buildBot(world: World, program: DevProgram, d: XenoDesign, cx: number, cz: number, heading: number): Entity {
  const body = world.spawn();
  world.add(body, Transform, { x: cx, z: cz });
  world.add(body, Body, { program, rev: 0, born: world.tick });
  const ch = Math.cos(heading), sh = Math.sin(heading);
  const pts = packPoints((x, y, z) => {
    const inMouth = d.mouth > 0 && x > 0 && Math.abs(Math.atan2(z, x)) < d.mouth && Math.hypot(x, z) > d.radius * 0.25;
    return inMouth ? 1 : Math.hypot(x, y * 1.6, z) - d.radius;
  }, 1, [d.radius, 1, d.radius]);
  const ids: Entity[] = [];
  for (const [x, y, z] of pts) {
    // ciliated patch on the outer shell, on the side away from the mouth (the bot swims mouth-first)
    const shell = Math.hypot(x, z) > d.radius - 1.3;
    const type = shell && Math.abs(Math.atan2(z, -x)) < d.cilia ? 2 : 1;
    ids.push(spawnCell(world, body, cx + x * ch - z * sh, y, cz + x * sh + z * ch, { type, v: 0.5, energy: 1 }));
  }
  bondNearby(world, ids, 1.2);
  world.ledger.transfer('energy', '@environment', 'tissue', ids.length);
  return body;
}

/** Piles of loose cells that have held together long enough become offspring. */
function replicate(world: World): void {
  if (world.tick % 20 !== 0) return;
  const st = world.res<XenoState>('xeno');
  const bonds = world.res<Bonds>('bonds');
  const C = world.view(Cell), T = world.view(Transform);
  const loose = world.query(Cell, Transform).filter((e) => C.body[e] === st.pool);
  const root = new Map<number, number>();
  const find = (a: number): number => { let r = a; while (root.get(r) !== r) r = root.get(r)!; root.set(a, r); return r; };
  for (const e of loose) root.set(e, e);
  for (let k = 0; k < bonds.n; k++) {
    const a = bonds.a[k], b = bonds.b[k];
    if (!root.has(a) || !root.has(b)) continue;
    const ra = find(a), rb = find(b);
    if (ra !== rb) root.set(Math.max(ra, rb), Math.min(ra, rb));
  }
  const piles = new Map<number, Entity[]>();
  for (const e of loose) { const r = find(e); let l = piles.get(r); if (!l) piles.set(r, (l = [])); l.push(e); }
  const since: Record<number, number> = {};
  const program = world.view(Body).program[st.pool];
  for (const [r, cells] of piles) {
    if (cells.length < st.pile) continue;
    since[r] = st.since[r] ?? world.tick;
    if (world.tick - since[r] < st.mature) continue;
    delete since[r];
    // the pile becomes a body; the cells on a randomly chosen side grow cilia
    let cx = 0, cz = 0;
    for (const e of cells) { cx += T.x[e]; cz += T.z[e]; }
    cx /= cells.length; cz /= cells.length;
    const heading = world.rng('xeno').range(0, 2 * Math.PI);
    const hx = Math.cos(heading), hz = Math.sin(heading);
    const body = world.spawn();
    world.add(body, Transform, { x: cx, z: cz });
    world.add(body, Body, { program, rev: 0, born: world.tick });
    // which parent is nearest decides the generation
    let gen = 1, best = Infinity;
    for (const b of world.query(Body)) {
      if (b === st.pool || b === body || st.generation[b] === undefined) continue;
      const d = Math.hypot(T.x[b] - cx, T.z[b] - cz);
      if (d < best) { best = d; gen = st.generation[b] + 1; }
    }
    st.generation[body] = gen;
    for (const e of cells) {
      const dx = T.x[e] - cx, dz = T.z[e] - cz, d = Math.hypot(dx, dz) || 1;
      world.view(Cell).type[e] = C.surf[e] > 0.25 && (dx * hx + dz * hz) / d < -0.3 ? 2 : 1;
      world.view(Cell).body[e] = body;
      world.view(Parent).id[e] = body;
    }
    st.born++;
    world.events.emit('xeno:offspring', { body, cells: cells.length, generation: gen });
  }
  st.since = since;
  // bodies drift: keep each Body's transform at its cells' centroid (used for generation lookup and the camera)
  const acc = new Map<number, [number, number, number]>();
  for (const e of world.query(Cell, Transform)) { const b = C.body[e]; if (b === st.pool) continue; let a = acc.get(b); if (!a) acc.set(b, (a = [0, 0, 0])); a[0] += T.x[e]; a[1] += T.z[e]; a[2]++; }
  for (const [b, a] of acc) { T.x[b] = a[0] / a[2]; T.z[b] = a[1] / a[2]; }
}

export interface XenoReport { bots: number; offspring: number; loose: number; largestPile: number; maxGeneration: number; piled: number }
export function xenoReport(world: World): XenoReport {
  const st = world.tryRes<XenoState>('xeno');
  const out: XenoReport = { bots: 0, offspring: 0, loose: 0, largestPile: 0, maxGeneration: 0, piled: 0 };
  if (!st) return out;
  const C = world.view(Cell), bonds = world.res<Bonds>('bonds');
  const loose = world.query(Cell).filter((e) => C.body[e] === st.pool);
  out.loose = loose.length;
  const root = new Map<number, number>();
  const find = (a: number): number => { let r = a; while (root.get(r) !== r) r = root.get(r)!; root.set(a, r); return r; };
  for (const e of loose) root.set(e, e);
  for (let k = 0; k < bonds.n; k++) {
    const a = bonds.a[k], b = bonds.b[k];
    if (!root.has(a) || !root.has(b)) continue;
    const ra = find(a), rb = find(b);
    if (ra !== rb) root.set(Math.max(ra, rb), Math.min(ra, rb));
  }
  const size = new Map<number, number>();
  for (const e of loose) { const r = find(e); size.set(r, (size.get(r) ?? 0) + 1); }
  for (const n of size.values()) { if (n > out.largestPile) out.largestPile = n; if (n >= 4) out.piled += n; }
  out.bots = Object.keys(st.generation).filter((b) => world.isAlive(+b)).length;
  out.offspring = st.born;
  for (const g of Object.values(st.generation)) if (g > out.maxGeneration) out.maxGeneration = g;
  return out;
}
registerMetric({ id: 'xeno.bots', label: 'swimming bodies', plugin: 'xenobots', fn: (w) => xenoReport(w).bots });
registerMetric({ id: 'xeno.offspring', label: 'offspring assembled', plugin: 'xenobots', fn: (w) => xenoReport(w).offspring });
registerMetric({ id: 'xeno.loose', label: 'loose cells', plugin: 'xenobots', fn: (w) => xenoReport(w).loose });
registerMetric({ id: 'xeno.pile', label: 'largest pile', unit: 'cells', plugin: 'xenobots', fn: (w) => xenoReport(w).largestPile });
registerMetric({ id: 'xeno.generation', label: 'deepest generation', plugin: 'xenobots', fn: (w) => xenoReport(w).maxGeneration });

function scatter(world: World, pool: Entity, n: number, dish: number, rng: Rng, clear: [number, number, number][]): void {
  let placed = 0;
  for (let tries = 0; placed < n && tries < n * 30; tries++) {
    const r = dish * Math.sqrt(rng.next()) * 0.96, a = rng.range(0, 2 * Math.PI);
    const x = r * Math.cos(a), z = r * Math.sin(a);
    if (clear.some(([cx, cz, cr]) => Math.hypot(x - cx, z - cz) < cr)) continue;
    spawnCell(world, pool, x, rng.range(-0.3, 0.3), z, { type: 0, v: 0.5, energy: 1 });
    placed++;
  }
  world.ledger.transfer('energy', '@environment', 'tissue', placed);
}

export const xenobotGame = registerGame<XenoConfig>({
  id: 'xenobots',
  title: 'Xenobots',
  tagline: 'Cell clumps that swim, herd loose cells and assemble their own offspring',
  brief: 'Bodies with no developmental rules: a shape and a patch of cilia. They swim through a dish of loose cells and sweep them into piles; a pile that holds together matures into a new swimmer. Compare the spheroid with the C-shape, add more loose cells, or cut a bot and watch the pieces swim on.',
  view: 'tissue',
  dt: 0.1,
  defaultConfig: { design: 'c-shape', parents: 3, loose: 420, dish: 26, pile: 24, mature: 200 },
  presets: { 'c-shape': { design: 'c-shape' }, spheroid: { design: 'spheroid' }, 'crowded dish': { loose: 700 }, 'single parent': { parents: 1 } },
  create(world, config) {
    world.use(tissuePlugin);
    world.use(bioelectricPlugin);
    const d = typeof config.design === 'string' ? XENO_DESIGNS[config.design] ?? XENO_DESIGNS['c-shape'] : config.design;
    const program = xenoProgram(d, config.dish);
    const rng = world.rng('xeno');
    const st: XenoState = { pool: -1, pile: config.pile, mature: config.mature, since: {}, born: 0, generation: {} };
    const clear: [number, number, number][] = [];
    for (let i = 0; i < config.parents; i++) {
      const a = (i / config.parents) * 2 * Math.PI, r = config.parents > 1 ? config.dish * 0.45 : 0;
      const x = r * Math.cos(a), z = r * Math.sin(a);
      st.generation[buildBot(world, program, d, x, z, a + Math.PI / 2)] = 0;
      clear.push([x, z, d.radius + 1.5]);
    }
    // the pool owns the loose cells; it is spawned after the parents so the first cell queried belongs to a bot
    st.pool = world.spawn();
    world.add(st.pool, Transform, {});
    world.add(st.pool, Body, { program, rev: 0, born: world.tick });
    scatter(world, st.pool, config.loose, config.dish, rng, clear);
    world.setResource('xeno', st);
    world.addSystem({ name: 'xeno.replicate', order: 13, update: replicate });
    /** {n}: scatter n more loose cells */
    // the loose pool is one body made of unbonded cells: it must not be split into pieces
    world.setResource('tissue.unsplit', [st.pool]);
    // a cut bot becomes two bots of the same generation
    world.events.on('tissue:fragment', (ev: any) => { const s = world.res<XenoState>('xeno'); for (const [nb, body] of ev.from) if (s.generation[body] !== undefined) s.generation[nb] = s.generation[body]; });
    world.onCommand('xeno.feed', (p) => scatter(world, st.pool, p.n ?? 150, config.dish, world.rng('xeno'), []));
  },
  metrics: ['xeno.bots', 'xeno.offspring', 'xeno.generation', 'xeno.loose', 'xeno.pile', 'bio.vmem', 'tissue.cells'],
  interventions: [
    { id: 'feed', label: 'Add 150 loose cells', doc: 'Scatter more dissociated cells into the dish.', command: { type: 'xeno.feed', payload: { n: 150 } } },
    { id: 'halve', label: 'Cut the dish in half', doc: 'Remove a two-cell-wide strip along z: any bot on the line is cut in two.', command: { type: 'tissue.cut', payload: { slab: [1, 0, 0, -1, 1] } } },
    { id: 'no-cilia', label: 'Remove ciliated cells', doc: 'Ablate every ciliated cell: the bots stop and replication halts.', command: { type: 'tissue.ablate', payload: { type: 2 } } },
    { id: 'ouabain', label: 'Ouabain (pump block)', doc: 'Block the Na/K-ATPase; membrane voltage loses its pump component.', command: { type: 'bio.set', payload: { key: 'pumpBlock', value: 1 } } },
    { id: 'washout', label: 'Wash out all drugs', doc: 'Restore pumps, gap junctions, channels and the bath.', command: { type: 'bio.reset', payload: {} } },
  ],
  status(world) {
    const r = xenoReport(world);
    return [
      { label: 'bots', value: String(r.bots) },
      { label: 'offspring', value: String(r.offspring) },
      { label: 'loose', value: String(r.loose) },
    ];
  },
});

/** Evolutionary domain over body designs: fitness = offspring assembled (+ a little credit for piling). */
export function xenoDomain(ticks = 3000, config: Partial<XenoConfig> = {}): Domain<XenoDesign> {
  const clamp = (d: XenoDesign): XenoDesign => ({
    radius: Math.min(4, Math.max(2, d.radius)), mouth: Math.min(1.2, Math.max(0, d.mouth)), cilia: Math.min(2.6, Math.max(0.3, d.cilia)),
    thrust: Math.min(4, Math.max(0.5, d.thrust)), swirl: Math.min(6, Math.max(-6, d.swirl)),
  });
  return {
    random: (rng) => clamp({ radius: rng.range(2, 4), mouth: rng.range(0, 1.2), cilia: rng.range(0.3, 2.6), thrust: rng.range(0.5, 4), swirl: rng.range(-6, 6) }),
    mutate: (g, rng) => clamp({ radius: g.radius + rng.normal() * 0.3, mouth: g.mouth + rng.normal() * 0.15, cilia: g.cilia + rng.normal() * 0.3, thrust: g.thrust + rng.normal() * 0.4, swirl: g.swirl + rng.normal() * 0.8 }),
    crossover: (a, b, rng) => ({ radius: rng.chance(0.5) ? a.radius : b.radius, mouth: rng.chance(0.5) ? a.mouth : b.mouth, cilia: rng.chance(0.5) ? a.cilia : b.cilia, thrust: rng.chance(0.5) ? a.thrust : b.thrust, swirl: rng.chance(0.5) ? a.swirl : b.swirl }),
    evaluate(g, seed): Evaluation {
      const w = createWorld('xenobots', { ...config, design: g }, seed);
      w.run(ticks);
      const r = xenoReport(w);
      return { fitness: r.offspring + r.piled / 200, behavior: [g.mouth / 1.2, Math.min(1, r.piled / 200)], info: { offspring: r.offspring, piled: r.piled, generation: r.maxGeneration } };
    },
  };
}
