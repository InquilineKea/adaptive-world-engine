import { fbm2 } from '../kernel/rng';
import { registerMetric } from '../kernel/tracker';
import { agentsPlugin, AgentParams, census } from '../alife/agents';
import { FieldSet } from '../laws/field';
import { LawSpec } from '../laws/operators';
import { lawsPlugin } from '../laws/stack';
import { registerGame } from './registry';

export interface AquaticConfig {
  size: number;
  founders: number;
  /** nutrient upwelling rate */
  light: number;
  current: number;
  reefs: number;
  agents: Partial<AgentParams>;
  laws?: LawSpec;
}

/** Fictional ocean chemistry: light-driven blooms, detritus recycling, a drifting signal medium. */
export function aquaticLaws(c: AquaticConfig): LawSpec {
  return {
    substeps: 1,
    clamp: { nutrient: [0, 4], detritus: [0, 8], signal: [0, 4] },
    operators: [
      { id: 'bloom', type: 'reaction', params: { field: 'nutrient', expr: 'light * (0.35 + 0.65*sin(6.283*(x*2 + 0.02*t))*sin(6.283*y*2)) * nutrient * (1 - nutrient/1.6) + 0.02*light' }, note: 'logistic plankton bloom under travelling light bands', mask: 'zone == 2 ? 2.5 : 1' },
      { id: 'recycle', type: 'exchange', params: { from: 'detritus', to: 'nutrient', rate: '0.05*detritus', yield: 1 }, note: 'detritus remineralises into nutrient (conservative)' },
      { id: 'mix', type: 'diffusion', params: { field: 'nutrient', D: 0.25 } },
      { id: 'sink', type: 'diffusion', params: { field: 'detritus', D: 0.1 } },
      { id: 'gyre', type: 'advection', params: { field: 'nutrient', vx: 'current*(y-0.5)*2', vy: '-current*(x-0.5)*2' }, note: 'a slow gyre stirs the bloom' },
      { id: 'voice', type: 'diffusion', params: { field: 'signal', D: 1.2 } },
      { id: 'fade', type: 'reaction', params: { field: 'signal', expr: '-0.6*signal' } },
      { id: 'shimmer', type: 'stochastic', params: { field: 'nutrient', sigma: 0.02, multiplicative: 1 } },
    ],
  };
}

registerMetric({ id: 'field.nutrient', label: 'free nutrient', plugin: 'laws', fn: (w) => { const fs = w.res<FieldSet>('fields'); const f = fs.fields.get('nutrient'); return f ? fs.total(f) : 0; } });
registerMetric({ id: 'field.detritus', label: 'detritus', plugin: 'laws', fn: (w) => { const fs = w.res<FieldSet>('fields'); const f = fs.fields.get('detritus'); return f ? fs.total(f) : 0; } });
registerMetric({ id: 'field.signal', label: 'signal in water', plugin: 'laws', fn: (w) => { const fs = w.res<FieldSet>('fields'); const f = fs.fields.get('signal'); return f ? fs.total(f) : 0; } });

export const aquaticGame = registerGame<AquaticConfig>({
  id: 'aquatic',
  title: 'Xenopelagic',
  tagline: 'An extraterrestrial sea of evolving, signalling swimmers',
  brief: 'Organisms with CPPN-grown brains graze travelling blooms, signal through the water, commit to grazer or hunter forms and evolve. Rewrite the ocean chemistry, cull a guild, and watch the food web respond.',
  view: 'field',
  layers: [
    { field: 'nutrient', color: [0.05, 0.75, 0.6], gain: 0.55 },
    { field: 'detritus', color: [0.75, 0.25, 0.1], gain: 0.5 },
    { field: 'signal', color: [0.8, 0.3, 1], gain: 1.2 },
  ],
  dt: 0.1,
  defaultConfig: { size: 96, founders: 60, light: 0.05, current: 0.6, reefs: 5, agents: {} },
  presets: {
    'calm lagoon': { light: 0.05, current: 0.1, reefs: 9 },
    'storm gyre': { light: 0.07, current: 2, reefs: 2 },
    'famine': { light: 0.02, current: 0.5 },
  },
  create(world, c) {
    const fs = new FieldSet(c.size, c.size, 1, false);
    const n = fs.add('nutrient'), d = fs.add('detritus');
    fs.add('signal');
    void d;
    fs.scalars.light = c.light;
    fs.scalars.current = c.current;
    const rng = world.rng('worldgen');
    for (let k = 0; k < n.length; k++) n[k] = 0.3 + 0.9 * fbm2(world.seed, (k % c.size) * 0.07, Math.floor(k / c.size) * 0.07);
    // reefs: walls ringed by a fertile zone (spatially heterogeneous law via the bloom mask)
    for (let i = 0; i < c.reefs; i++) {
      const x = rng.range(-c.size * 0.4, c.size * 0.4), y = rng.range(-c.size * 0.4, c.size * 0.4), r = rng.range(2, 5);
      fs.brush(x, y, r + 3, (k) => { fs.material[k] = 2; });
      fs.brush(x, y, r, (k) => { fs.material[k] = 1; n[k] = 0; });
    }
    world.use(lawsPlugin, { fields: fs, spec: c.laws ?? aquaticLaws(c) });
    world.use(agentsPlugin, c.agents);
    world.ledger.transfer('energy', '@primordial', 'field:nutrient', fs.total(n));
    world.command('agents.seed', { count: c.founders });
  },
  metrics: ['agents.n', 'agents.grazers', 'agents.hunters', 'agents.generation', 'agents.signalling', 'field.nutrient', 'field.detritus'],
  interventions: [
    { id: 'cull-hunters', label: 'Remove all hunters', doc: 'Trophic release experiment.', command: { type: 'agents.cull', payload: { form: 2 } } },
    { id: 'cull-grazers', label: 'Remove 80% of grazers', doc: 'Bottom-up collapse experiment.', command: { type: 'agents.cull', payload: { form: 1, fraction: 0.8 } } },
    { id: 'eclipse', label: 'Eclipse (light × 0.25)', doc: 'Cut the bloom rate to a quarter.', command: { type: 'scalar.set', payload: { name: 'light', value: 0.0125 } } },
    { id: 'bloom', label: 'Nutrient pulse', doc: 'Dump nutrient in the centre.', command: { type: 'field.paint', payload: { field: 'nutrient', x: 0, y: 0, radius: 14, value: 1.5 } } },
    { id: 'invade', label: 'Invasion of 40 random genomes', doc: 'Immigration shock.', command: { type: 'agents.seed', payload: { count: 40 } } },
  ],
  status(world) {
    const c = census(world);
    return [
      { label: 'swimmers', value: String(c.n) },
      { label: 'hunters', value: String(c.byForm[2]) },
      { label: 'generation', value: c.meanGen.toFixed(1) },
    ];
  },
});
