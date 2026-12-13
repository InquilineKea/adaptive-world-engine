import { Rng } from '../kernel/rng';

/**
 * Modular evolutionary search. A Domain says how to make, vary and evaluate genomes; a strategy
 * (GA, novelty search, MAP-Elites) decides who reproduces. Evaluation returns a fitness and a
 * behaviour descriptor, so the same domain works with all three strategies, and evaluation can be
 * farmed out to workers (evaluate may be async).
 */
export interface Evaluation {
  fitness: number;
  /** behaviour descriptor, each component ideally in [0,1] */
  behavior: number[];
  info?: Record<string, number>;
}
export interface Domain<G> {
  random(rng: Rng): G;
  mutate(g: G, rng: Rng): G;
  crossover?(a: G, b: G, rng: Rng): G;
  evaluate(g: G, seed: number): Evaluation | Promise<Evaluation>;
}
export interface Individual<G> {
  genome: G;
  eval: Evaluation;
  /** selection score used by the strategy (fitness, novelty, ...) */
  score: number;
  id: number;
  parents: number[];
  gen: number;
}
export interface SearchState<G> {
  strategy: string;
  generation: number;
  evaluations: number;
  population: Individual<G>[];
  /** novelty archive or MAP-Elites grid (key -> elite) */
  archive: Individual<G>[];
  grid: Record<string, Individual<G>>;
  history: { generation: number; best: number; mean: number; coverage: number; archive: number }[];
  nextId: number;
  rngState: [number, number, number, number];
  seed: number;
}
export interface SearchOptions {
  populationSize: number;
  /** GA */
  elites: number;
  tournament: number;
  crossoverRate: number;
  /** novelty */
  k: number;
  archiveAdd: number;
  /** blend: score = (1-w)*novelty + w*fitness (normalised) */
  fitnessWeight: number;
  /** MAP-Elites: bins per behaviour dimension (first `dims` components are used) */
  bins: number;
  dims: number;
  evalSeed: number;
}
export const DEFAULT_SEARCH: SearchOptions = {
  populationSize: 24, elites: 2, tournament: 3, crossoverRate: 0.3, k: 5, archiveAdd: 2, fitnessWeight: 0, bins: 8, dims: 2, evalSeed: 1,
};

export interface Strategy {
  id: string;
  label: string;
  description: string;
  /** rank the evaluated children against state; mutate state.population/archive/grid */
  select<G>(state: SearchState<G>, children: Individual<G>[], o: SearchOptions, rng: Rng): void;
  /** choose a parent */
  parent<G>(state: SearchState<G>, o: SearchOptions, rng: Rng): Individual<G>;
}
const strategies = new Map<string, Strategy>();
export function registerStrategy(s: Strategy): Strategy {
  strategies.set(s.id, s);
  return s;
}
export const strategyById = (id: string) => strategies.get(id);
export const allStrategies = () => [...strategies.values()];

function tournament<G>(pool: Individual<G>[], n: number, rng: Rng): Individual<G> {
  let best = pool[rng.int(pool.length)];
  for (let i = 1; i < n; i++) {
    const c = pool[rng.int(pool.length)];
    if (c.score > best.score) best = c;
  }
  return best;
}
export function behaviorDistance(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - (b[i] ?? 0)) ** 2;
  return Math.sqrt(s);
}
/** mean distance to the k nearest neighbours in `others` */
export function novelty(b: number[], others: number[][], k: number): number {
  const d = others.map((o) => behaviorDistance(b, o)).sort((x, y) => x - y);
  const n = Math.min(k, d.length);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += d[i];
  return s / n;
}
export function gridKey(b: number[], o: SearchOptions): string {
  const k: number[] = [];
  for (let i = 0; i < o.dims; i++) k.push(Math.max(0, Math.min(o.bins - 1, Math.floor((b[i] ?? 0) * o.bins))));
  return k.join(',');
}

export const GA = registerStrategy({
  id: 'ga',
  label: 'Genetic algorithm',
  description: 'Generational GA with elitism and tournament selection on fitness.',
  select(state, children, o) {
    for (const c of children) c.score = c.eval.fitness;
    const elites = [...state.population].sort((a, b) => b.score - a.score || a.id - b.id).slice(0, o.elites);
    state.population = [...elites, ...children].sort((a, b) => b.score - a.score || a.id - b.id).slice(0, o.populationSize);
  },
  parent: (state, o, rng) => tournament(state.population, o.tournament, rng),
});

export const NOVELTY = registerStrategy({
  id: 'novelty',
  label: 'Novelty search',
  description: 'Rewards behavioural distance to the k nearest neighbours in population + archive (optionally blended with fitness).',
  select(state, children, o, rng) {
    const pool = [...state.population, ...children];
    const ref = [...pool, ...state.archive].map((i) => i.eval.behavior);
    let fmin = Infinity, fmax = -Infinity;
    for (const i of pool) { fmin = Math.min(fmin, i.eval.fitness); fmax = Math.max(fmax, i.eval.fitness); }
    for (const i of pool) {
      // k+1 because the individual itself is in ref at distance 0
      const d = ref.map((b) => behaviorDistance(i.eval.behavior, b)).sort((x, y) => x - y);
      const n = Math.min(o.k, d.length - 1);
      let s = 0;
      for (let j = 1; j <= n; j++) s += d[j];
      const nov = n ? s / n : 0;
      const fit = fmax > fmin ? (i.eval.fitness - fmin) / (fmax - fmin) : 0;
      i.score = (1 - o.fitnessWeight) * nov + o.fitnessWeight * fit;
    }
    const ranked = [...children].sort((a, b) => b.score - a.score || a.id - b.id);
    for (let i = 0; i < Math.min(o.archiveAdd, ranked.length); i++) state.archive.push(ranked[i]);
    if (ranked.length && rng.chance(0.2)) state.archive.push(ranked[rng.int(ranked.length)]);
    state.population = pool.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, o.populationSize);
  },
  parent: (state, o, rng) => tournament(state.population, o.tournament, rng),
});

export const MAP_ELITES = registerStrategy({
  id: 'map-elites',
  label: 'MAP-Elites',
  description: 'Keeps the fittest individual in every cell of a behaviour grid; parents are drawn uniformly from the grid.',
  select(state, children, o) {
    for (const c of children) {
      c.score = c.eval.fitness;
      const key = gridKey(c.eval.behavior, o);
      const cur = state.grid[key];
      if (!cur || c.eval.fitness > cur.eval.fitness) state.grid[key] = c;
    }
    state.population = Object.keys(state.grid).sort().map((k) => state.grid[k]);
  },
  parent: (state, _o, rng) => state.population[rng.int(state.population.length)],
});

export function createSearch<G>(strategy: string, seed: number): SearchState<G> {
  if (!strategies.has(strategy)) throw new Error(`unknown strategy ${strategy}`);
  return { strategy, generation: 0, evaluations: 0, population: [], archive: [], grid: {}, history: [], nextId: 1, rngState: new Rng(seed).getState(), seed };
}

/** Advance one generation. Deterministic given state (rng state is stored in it). */
export async function stepSearch<G>(state: SearchState<G>, domain: Domain<G>, opts: Partial<SearchOptions> = {}, evalMany?: (genomes: G[], seed: number) => Promise<Evaluation[]>): Promise<SearchState<G>> {
  const o = { ...DEFAULT_SEARCH, ...opts };
  const strat = strategies.get(state.strategy)!;
  const rng = new Rng(1);
  rng.setState(state.rngState);
  const genomes: G[] = [];
  const parents: number[][] = [];
  for (let i = 0; i < o.populationSize; i++) {
    if (!state.population.length) {
      genomes.push(domain.random(rng));
      parents.push([]);
    } else {
      const a = strat.parent(state, o, rng);
      if (domain.crossover && rng.chance(o.crossoverRate)) {
        const b = strat.parent(state, o, rng);
        genomes.push(domain.mutate(domain.crossover(a.genome, b.genome, rng), rng));
        parents.push([a.id, b.id]);
      } else {
        genomes.push(domain.mutate(a.genome, rng));
        parents.push([a.id]);
      }
    }
  }
  const evals = evalMany ? await evalMany(genomes, o.evalSeed) : await Promise.all(genomes.map((g) => domain.evaluate(g, o.evalSeed)));
  const children: Individual<G>[] = genomes.map((genome, i) => ({ genome, eval: evals[i], score: 0, id: state.nextId++, parents: parents[i], gen: state.generation }));
  strat.select(state, children, o, rng);
  state.evaluations += children.length;
  state.generation++;
  let best = -Infinity, mean = 0;
  for (const i of state.population) { best = Math.max(best, i.eval.fitness); mean += i.eval.fitness; }
  const cells = new Set([...state.population, ...state.archive].map((i) => gridKey(i.eval.behavior, o)));
  state.history.push({ generation: state.generation, best, mean: mean / Math.max(1, state.population.length), coverage: cells.size / o.bins ** o.dims, archive: state.archive.length });
  state.rngState = rng.getState();
  return state;
}

export function bestOf<G>(state: SearchState<G>): Individual<G> | undefined {
  let b: Individual<G> | undefined;
  for (const i of state.population) if (!b || i.eval.fitness > b.eval.fitness) b = i;
  return b;
}
