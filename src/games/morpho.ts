import { compileScalar } from '../laws/expr';
import { World } from '../kernel/world';
import { Rng } from '../kernel/rng';
import { mutateCppn, randomCppn } from '../alife/cppn';
import { Domain, Evaluation } from '../alife/evolve';
import { asterias, AsteriasOptions } from '../morpho/programs';
import { cellInputs, cellOutputs, DevProgram, morphology, Morphology, morphologyVector, spawnBody, tissuePlugin, vectorDistance } from '../morpho/tissue';
import { registerGame } from './registry';

export interface MorphoConfig {
  /** preset name or a full program */
  program: string | DevProgram;
}

export const PROGRAM_PRESETS: Record<string, { doc: string; make: () => DevProgram }> = {
  asterias: { doc: 'Round body, a ring of limbs spaced by lateral inhibition.', make: () => asterias() },
  medusa: { doc: 'Small bell with a few very long tentacles.', make: () => named('Medusa', asterias({ body: 2.2, limb: 0.0004, spacing: 0.35 })) },
  urchin: { doc: 'Large body bristling with many short spines.', make: () => named('Urchin', asterias({ body: 0.45, limb: 0.03, spacing: 6 })) },
  morula: { doc: 'Limbless ball: growth control only.', make: () => named('Morula', asterias({ body: 0.5, limb: 1e9, spacing: -1 })) },
};
function named(name: string, p: DevProgram): DevProgram {
  p.name = name;
  return p;
}
export function resolveProgram(p: string | DevProgram): DevProgram {
  if (typeof p !== 'string') return structuredClone(p);
  return (PROGRAM_PRESETS[p] ?? PROGRAM_PRESETS.asterias).make();
}

/** A program whose rule network is random: most are duds, a few are strange. Starting material for breeding. */
export function wildProgram(rng: Rng): DevProgram {
  const base = asterias();
  base.name = 'Wild';
  base.cppn = randomCppn(cellInputs(4), cellOutputs(4), rng, 5, 0.25);
  return base;
}

/** Mutate a developmental program: rule-network structure/weights, and occasionally physiology. */
export function mutateProgram(p: DevProgram, rng: Rng, strength = 1): DevProgram {
  const q = structuredClone(p);
  q.cppn = mutateCppn(q.cppn, rng, { weight: 0.25 * strength, weightSigma: 0.25, bias: 0.35 * strength, addConn: 0.1 * strength, addNode: 0.04 * strength, toggle: 0.03 * strength, act: 0.02 * strength });
  const jitter = (v: number, s: number) => v * Math.exp(s * strength * rng.normal());
  if (rng.chance(0.35)) { const t = q.types[rng.int(q.types.length)]; const k = rng.int(3); if (t.secrete[k] > 0) t.secrete[k] = jitter(t.secrete[k], 0.3); }
  if (rng.chance(0.3)) { const k = rng.int(3); q.params.decay[k] = jitter(q.params.decay[k], 0.2); }
  if (rng.chance(0.2)) { const k = rng.int(3); q.params.diffusion[k] = Math.min(3, jitter(q.params.diffusion[k], 0.2)); }
  if (rng.chance(0.1)) q.params.noise = Math.min(1.5, jitter(q.params.noise, 0.3));
  return q;
}

/** Grow a program headless and measure it. */
export function develop(program: DevProgram, seed: number, ticks = 700): { world: World; m: Morphology } {
  const world = new World({ seed, dt: 0.1 });
  world.profiling = false;
  world.use(tissuePlugin);
  spawnBody(world, program);
  world.run(ticks);
  return { world, m: morphology(world) };
}

/**
 * Evolutionary objectives for developmental programs. Each returns a fitness from measured
 * development (and, for regeneration, from an actual amputation experiment).
 */
export interface Objective {
  id: string;
  label: string;
  doc: string;
  score(program: DevProgram, seed: number, m: Morphology, world: World): number;
}
const objectives = new Map<string, Objective>();
export function registerObjective(o: Objective): Objective {
  objectives.set(o.id, o);
  return o;
}
export const allObjectives = () => [...objectives.values()];
export const objectiveById = (id: string) => objectives.get(id);

registerObjective({ id: 'limbs', label: 'Limb mass', doc: 'Fraction of cells that are limb tissue, for bodies that stay in one piece.', score: (_p, _s, m) => (m.cells > 20 && m.components === 1 ? m.byType[3] / m.cells : 0) });
registerObjective({ id: 'reach', label: 'Reach', doc: 'Maximum radius per cell spent: long thin structures on a budget.', score: (_p, _s, m) => (m.cells > 20 ? m.maxRadius / Math.sqrt(m.cells) : 0) });
registerObjective({ id: 'elongation', label: 'Elongation', doc: 'Anisotropy of the body (0 sphere, 1 line): breaks radial symmetry.', score: (_p, _s, m) => (m.cells > 40 ? m.anisotropy : 0) });
registerObjective({ id: 'compact', label: 'Size control', doc: 'Stops growing near 150 cells without hitting the cell cap: homeostasis.', score: (_p, _s, m) => Math.exp(-(((m.cells - 150) / 60) ** 2)) });
registerObjective({
  id: 'regeneration',
  label: 'Regeneration',
  doc: 'Half the body is amputated; fitness is how closely the morphology vector returns to the pre-injury one (1 = perfect).',
  score(_p, _s, m, world) {
    if (m.cells < 40) return 0;
    const before = morphologyVector(m);
    world.command('tissue.cut', { plane: [1, 0, 0, m.centroid[0]] });
    world.step();
    const cut = vectorDistance(morphologyVector(morphology(world)), before);
    world.run(500);
    const after = vectorDistance(morphologyVector(morphology(world)), before);
    return cut > 1e-6 ? Math.max(0, 1 - after / cut) : 0;
  },
});

/** Variables available to a custom objective expression (all measured from the developed body). */
export const OBJECTIVE_VARS = ['cells', 'stem', 'organiser', 'tip', 'limb', 'rg', 'maxRadius', 'anisotropy', 'components', 'cycles', 'bonds', 'meanV', 'energy'];
export function objectiveVars(m: Morphology): number[] {
  return [m.cells, m.byType[0] ?? 0, m.byType[1] ?? 0, m.byType[2] ?? 0, m.byType[3] ?? 0, m.rg, m.maxRadius, m.anisotropy, m.components, m.cycles, m.bonds, m.meanV, m.energy];
}
const exprCache = new Map<string, (...a: number[]) => number>();
/**
 * Resolve an objective id. `expr:<source>` is a user-written fitness in the safe expression
 * language over OBJECTIVE_VARS, e.g. `expr:limb / cells * (components == 1)`. Being a string it
 * travels to workers unchanged.
 */
export function resolveObjective(id: string): Objective {
  if (id.startsWith('expr:')) {
    const src = id.slice(5);
    let fn = exprCache.get(src);
    if (!fn) exprCache.set(src, (fn = compileScalar(src, OBJECTIVE_VARS)));
    return { id, label: 'custom', doc: src, score: (_p, _s, m) => { const v = fn!(...objectiveVars(m)); return Number.isFinite(v) ? v : 0; } };
  }
  return objectives.get(id) ?? objectives.get('limbs')!;
}

export function evaluateProgram(program: DevProgram, seed: number, objective = 'limbs', ticks = 600): Evaluation {
  const { world, m } = develop(program, seed, ticks);
  const o = resolveObjective(objective);
  const info = { cells: m.cells, limb: m.byType[3], rg: m.rg, anisotropy: m.anisotropy, pieces: m.components };
  // behaviour space: (elongation, limb fraction, size), each in [0,1]
  const behavior = [Math.min(0.999, m.anisotropy), Math.min(0.999, m.cells ? m.byType[3] / m.cells : 0), Math.min(0.999, m.cells / 900)];
  return { fitness: o.score(program, seed, m, world), behavior, info };
}

export function programDomain(objective: string, base: () => DevProgram = () => asterias(), ticks = 600): Domain<DevProgram> {
  return {
    random: (rng) => mutateProgram(mutateProgram(base(), rng, 2), rng, 2),
    mutate: (g, rng) => mutateProgram(g, rng),
    evaluate: (g, seed) => evaluateProgram(g, seed, objective, ticks),
  };
}

export const morphoGame = registerGame<MorphoConfig>({
  id: 'morpho',
  title: 'Morphogenesis Sandbox',
  tagline: 'Creatures specified by developmental rules, not meshes',
  brief: 'A single cell develops into a body under an editable rule network. Cut it, silence its organiser, rewrite its bioelectric memory, breed its descendants, and measure whether it regenerates or reorganises.',
  view: 'tissue',
  dt: 0.1,
  defaultConfig: { program: 'asterias' },
  presets: { asterias: { program: 'asterias' }, medusa: { program: 'medusa' }, urchin: { program: 'urchin' }, morula: { program: 'morula' } },
  create(world, config) {
    world.use(tissuePlugin);
    spawnBody(world, resolveProgram(config.program));
  },
  metrics: ['tissue.cells', 'tissue.limb', 'tissue.tips', 'tissue.organizers', 'tissue.rg', 'tissue.meanV', 'tissue.components'],
  interventions: [
    { id: 'halve', label: 'Amputate half', doc: 'Remove every cell with x > 0.5.', command: { type: 'tissue.cut', payload: { plane: [1, 0, 0, 0.5] } } },
    { id: 'limbs-off', label: 'Remove all limbs', doc: 'Ablate limb and tip cells, leaving the body.', command: { type: 'tissue.ablate', payload: { types: [2, 3] } } },
    { id: 'no-organiser', label: 'Ablate organiser', doc: 'Remove the organiser cells: does the body found a new one from bioelectric memory?', command: { type: 'tissue.ablate', payload: { type: 1 } } },
    { id: 'core-out', label: 'Core biopsy', doc: 'Remove a sphere of radius 2.5 from the centre.', command: { type: 'tissue.cut', payload: { x: 0, y: 0, z: 0, r: 2.5 } } },
    { id: 'depolarise', label: 'Erase voltage memory', doc: 'Set membrane voltage to 0 everywhere (the tissue forgets where "body" is).', command: { type: 'tissue.pen', payload: { channel: 'v', value: 0, x: 0, y: 0, z: 0, r: 1e3 } } },
  ],
  status(world) {
    const m = morphology(world);
    return [
      { label: 'cells', value: String(m.cells) },
      { label: 'limb', value: String(m.byType[3]) },
      { label: 'pieces', value: String(m.components) },
    ];
  },
});
