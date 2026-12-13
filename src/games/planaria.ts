import { Entity } from '../kernel/ecs';
import { Transform } from '../kernel/hierarchy';
import { registerMetric } from '../kernel/tracker';
import { World } from '../kernel/world';
import { bioelectricPlugin, IONIC_ANIMAL } from '../bio/bioelectric';
import { RuleBuilder } from '../morpho/programs';
import { packPoints } from '../morpho/sdf';
import { Body, Bonds, bondNearby, Cell, CellType, DEFAULT_PARAMS, DevProgram, morphology, spawnCell, tissuePlugin } from '../morpho/tissue';
import { registerGame } from './registry';

/**
 * A digital planarian: a flat worm whose head-tail axis is held as a voltage gradient.
 *
 * MODEL, inspired by the Levin lab's planarian work (Beane 2011; Durant 2017, 2019; Pietak 2019),
 * not a fit to any data set. The mechanism, every part of which is editable in the Development and
 * Laws editors:
 *
 *  1. Ionic physics (src/bio/bioelectric.ts) gives every cell a membrane voltage. Head tissue
 *     expresses Na+ channels (depolarised), tail tissue K+ channels (hyperpolarised); gap junctions
 *     spread these into a head-to-tail voltage gradient, and slow channel expression remembers it.
 *  2. A positively charged determinant m1, made by every cell, is pulled through gap junctions
 *     toward hyperpolarised cells: it piles up at the tail end of any piece of the body.
 *  3. A wounded cell reads m1 once the wound signal has faded: low m1 founds a head organiser
 *     (which then represses other heads through m0), high m1 becomes tail.
 *
 *  4. Memory of an altered pattern: a settled wound that is still depolarised (voltage index above
 *     `headDepolarised`), with no head nearby, founds a head whatever m1 says, and does not become
 *     tail. A two-headed worm's trunk has had its channel memory depolarised throughout by its two
 *     heads, so when both are cut off in plain water both wounds read "head" again. A normal
 *     headless piece is more hyperpolarised than the threshold and keeps using m1.
 *
 * Consequences that are not coded as rules: fragments keep their polarity, and blocking gap
 * junctions during regeneration stops the transport, so both wounds of a trunk piece read "head".
 * Known gaps: a small stray tail patch sometimes forms beside a regrown head, and half of a
 * two-headed worm (one head kept) regrows a tail, not a second head.
 */
export const PLANARIA_TYPES: CellType[] = [
  { name: 'body', color: '#6fb7a8', secrete: [0, 0.04, 0], vClamp: -1, divisible: true, trail: -1, spawn: -1, adhesion: 1 },
  { name: 'brain', color: '#ffd166', secrete: [8, 0, 0], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1, perm: [30, 1, 1] },
  { name: 'tail', color: '#5a6cff', secrete: [0, 0.04, 2], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1, perm: [1, 5, 1] },
  { name: 'head', color: '#ff7f6e', secrete: [0, 0.04, 0], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1, perm: [14, 1, 1] },
];

export interface PlanarianOptions {
  /** m1 below this at a wound founds a head */
  headBelow: number;
  /** a settled wound whose voltage index is above this founds a head whatever m1 says */
  headDepolarised: number;
  /** m1 above this becomes tail */
  tailAbove: number;
  /** m0 above this is head tissue around a brain */
  headField: number;
}

export function planarian(o: Partial<PlanarianOptions> = {}): DevProgram {
  const lo = o.headBelow ?? 1.05, dep = o.headDepolarised ?? 0.715, hi = o.tailAbove ?? 1.2, H = o.headField ?? 0.6;
  const r = new RuleBuilder(4);
  const late = r.and('wound has settled', r.gt('wound', 0.04, 150), r.lt('wound', 0.3, 40));
  r.drive('fate1', r.and('found a head', r.is(0), late, r.lt('m0', 0.02, 300), r.lt('m2', 0.3, 40), r.lt('m1', lo, 30)), 0.75);
  r.drive('fate1', r.and('found a head from depolarised memory', r.is(0), late, r.lt('m0', 0.28, 80), r.lt('m2', 0.3, 40), r.gt('V', dep, 150)), 0.75);
  r.drive('fate3', r.and('head tissue', r.is(0), r.gt('m0', H, 20)));
  r.drive('fate0', r.and('head recedes', r.is(3), r.lt('m0', H * 0.6, 30)));
  r.drive('fate2', r.and('become tail', r.is(0), late, r.gt('m1', hi, 30), r.lt('m0', 0.5, 40), r.lt('V', dep, 150)));
  r.drive('fate2', r.and('become tail opposite a head', r.is(0), late, r.gt('m1', hi * 1.25, 30), r.gt('m0', 0.33, 80), r.lt('m0', 0.6, 40)));
  r.drive('fate0', r.and('tail recedes', r.is(2), r.lt('m1', hi * 0.85, 30)));
  r.drive('fate0', r.and('misplaced brain', r.is(1), r.gt('m1', hi * 1.2, 30)));
  r.drive('divide', r.and('blastema', r.is(0), r.gt('wound', 0.6, 30), r.lt('crowd', 0.5, 40)));
  r.bias('pol_out', 1);
  return {
    name: 'Planarian', note: 'voltage-gradient axis memory; head or tail decided at wounds by an electrophoresed determinant',
    cppn: r.g, types: structuredClone(PLANARIA_TYPES),
    params: {
      ...structuredClone(DEFAULT_PARAMS),
      diffusion: [3, 4, 3], decay: [0.12, 0.04, 0.4], leak: [0, 0, 0], upkeep: 0.02, maxCells: 900, switchProb: 0.2, divideProb: 0.25,
      dish: 0.5, woundDecay: 0.02, fragments: true,
      ionic: { ...IONIC_ANIMAL, gjSurface: 5e-7, charge: [0, 3, 0], memGain: 8, memRate: 0.001 },
    },
  };
}

export interface PlanariaConfig {
  /** body half-length and half-width in cell diameters */
  length: number;
  width: number;
  /** 'normal' | 'two-headed': the voltage pattern the worm starts with */
  pattern: string;
}

function buildWorm(world: World, cfg: PlanariaConfig): Entity {
  const body = world.spawn();
  const program = planarian();
  world.add(body, Transform, {});
  world.add(body, Body, { program, rev: 0, born: world.tick });
  const L = cfg.length, W = cfg.width;
  // a flat stadium: two cell layers thick
  const pts = packPoints((x, y, z) => Math.max(Math.hypot(Math.max(0, Math.abs(x) - (L - W)), z) - W, Math.abs(y) - 0.6), 1, [L, 0.6, W]);
  const ids: Entity[] = [];
  for (const [x, y, z] of pts) {
    // the starting piece is a trunk with its axis memory intact and both ends freshly cut
    const u = (x + L) / (2 * L);
    const v = cfg.pattern === 'two-headed' ? 0.25 + 0.4 * Math.abs(2 * u - 1) : 0.65 - 0.4 * u;
    ids.push(spawnCell(world, body, x, y, z, { type: 0, v, m1: 1, energy: 1, w: Math.abs(x) > L - 1.6 ? 1 : 0 }));
  }
  bondNearby(world, ids, 1.2);
  world.ledger.transfer('energy', '@environment', 'tissue', ids.length);
  return body;
}

const HEAD_SPAN = 8;
export interface AxisReport { heads: number; tails: number; headX: number[]; tailX: number[] }
export interface PieceReport { body: number; cells: number; x0: number; x1: number; heads: number[]; tails: number[] }
export function axisReport(world: World): AxisReport {
  const out: AxisReport = { heads: 0, tails: 0, headX: [], tailX: [] };
  for (const p of pieceReport(world)) { out.heads += p.heads.length; out.tails += p.tails.length; out.headX.push(...p.heads); out.tailX.push(...p.tails); }
  return out;
}
/** Per body (one per severed piece): extent along x and the x positions of its heads and tails. */
export function pieceReport(world: World): PieceReport[] {
  const C = world.view(Cell), T = world.view(Transform);
    const pieces = new Map<number, PieceReport>();
  const cells = world.query(Cell, Transform);
  for (const e of cells) {
    let p = pieces.get(C.body[e]);
    if (!p) pieces.set(C.body[e], (p = { body: C.body[e], cells: 0, x0: Infinity, x1: -Infinity, heads: [], tails: [] }));
    p.cells++; p.x0 = Math.min(p.x0, T.x[e]); p.x1 = Math.max(p.x1, T.x[e]);
  }
  // heads: brain cells of one body within HEAD_SPAN of each other; tails: tail cells likewise (3 or more)
  for (const [type, min, key] of [[1, 1, 'heads'], [2, 3, 'tails']] as const) {
    const list = cells.filter((e) => C.type[e] === type);
    const root = list.map((_, i) => i);
    const find = (a: number): number => (root[a] === a ? a : (root[a] = find(root[a])));
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (C.body[a] === C.body[b] && Math.hypot(T.x[a] - T.x[b], T.z[a] - T.z[b]) < HEAD_SPAN) root[find(j)] = find(i);
    }
    const acc = new Map<number, { n: number; x: number; body: number }>();
    list.forEach((e, i) => { const r = find(i); const a = acc.get(r) ?? { n: 0, x: 0, body: C.body[e] }; a.n++; a.x += T.x[e]; acc.set(r, a); });
    for (const a of acc.values()) if (a.n >= min) pieces.get(a.body)![key].push(a.x / a.n);
  }
  return [...pieces.values()].sort((p, q) => p.x0 - q.x0);
}
registerMetric({ id: 'planaria.heads', label: 'heads', plugin: 'planaria', fn: (w) => axisReport(w).heads });
registerMetric({ id: 'planaria.tails', label: 'tails', plugin: 'planaria', fn: (w) => axisReport(w).tails });

const OCTANOL_TICKS = 1800;
export const planariaGame = registerGame<PlanariaConfig>({
  id: 'planaria',
  title: 'Planarian',
  tagline: 'A flatworm whose body plan is remembered as a voltage pattern',
  brief: 'A trunk fragment regenerates a head and a tail from its voltage-gradient memory. Cut it anywhere and each piece rebuilds the missing end. Block gap junctions while a trunk piece regenerates and it grows two heads, and it stays two-headed when its heads are cut off again in plain water.',
  view: 'tissue',
  dt: 0.1,
  defaultConfig: { length: 15, width: 3.2, pattern: 'normal' },
  presets: { normal: { pattern: 'normal' }, 'mirrored voltage': { pattern: 'two-headed' }, 'short fragment': { length: 7 } },
  create(world, config) {
    world.use(tissuePlugin);
    world.use(bioelectricPlugin);
    buildWorm(world, config);
  },
  metrics: ['tissue.cells', 'planaria.heads', 'planaria.tails', 'bio.vmem', 'bio.vspread', 'bio.gj', 'tissue.components'],
  interventions: [
    { id: 'bisect', label: 'Cut in half', doc: 'Remove a two-cell-wide slice across the middle, leaving a head piece and a tail piece.', command: { type: 'tissue.cut', payload: { slab: [1, 0, 0, -1, 1] } } },
    { id: 'trisect', label: 'Cut into three', doc: 'Two transverse cuts: head piece, trunk piece, tail piece.', command: { type: 'tissue.cut', payload: { slabs: [[1, 0, 0, -6, -4.4], [1, 0, 0, 4.4, 6]] } } },
    { id: 'both-ends', label: 'Amputate head and tail', doc: 'Remove both ends, leaving the trunk between x = -8 and x = 8.', command: { type: 'tissue.cut', payload: { slabs: [[1, 0, 0, -1e3, -8], [1, 0, 0, 8, 1e3]] } } },
    { id: 'both-heads', label: 'Amputate both ends (short)', doc: 'Remove everything beyond x = ±6: cuts both heads off a two-headed worm. In plain water its trunk regrows a head at each end.', command: { type: 'tissue.cut', payload: { slabs: [[1, 0, 0, -1e3, -6], [1, 0, 0, 6, 1e3]] } } },
    { id: 'decapitate', label: 'Amputate head', doc: 'Remove everything in front of x = -8.', command: { type: 'tissue.cut', payload: { plane: [-1, 0, 0, 8] } } },
    { id: 'octanol', label: 'Octanol (gap-junction block)', doc: `Block 97% of gap-junction conductance for ${OCTANOL_TICKS} ticks, then wash out. Apply right after cutting.`, command: { type: 'bio.gjPulse', payload: { value: 0.97, ticks: OCTANOL_TICKS } } },
    { id: 'ouabain', label: 'Ouabain (pump block)', doc: 'Block the Na/K-ATPase: the electrogenic pump current is lost and cells depolarise by about 10 mV.', command: { type: 'bio.set', payload: { key: 'pumpBlock', value: 1 } } },
    { id: 'high-k', label: 'High-K+ bath', doc: 'Raise bath K+ from 5 to 40 mM: every cell depolarises and the voltage gradient flattens.', command: { type: 'bio.set', payload: { key: 'env', value: [145, 40, 115] } } },
    { id: 'washout', label: 'Wash out all drugs', doc: 'Restore pumps, gap junctions, channels and the bath.', command: { type: 'bio.reset', payload: {} } },
    { id: 'erase', label: 'Flatten voltage memory', doc: 'Set every cell to the same voltage and channel memory: the axis information is erased.', command: { type: 'tissue.pen', payload: { channel: 'v', value: 0.45, x: 0, y: 0, z: 0, r: 1e3 } } },
  ],
  status(world) {
    const a = axisReport(world), m = morphology(world);
    return [
      { label: 'heads', value: String(a.heads) },
      { label: 'tails', value: String(a.tails) },
      { label: 'pieces', value: String(m.components) },
    ];
  },
});
