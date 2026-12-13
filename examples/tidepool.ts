/**
 * Worked extension example (referenced by docs/EXTENDING.md and run by tests/extend.test.ts).
 * In ~80 lines it adds: a new law operator, a new agent type, a metric, an analysis plugin and a
 * game. Importing this file is all it takes for the editors, tracker, workers and replay to see them.
 */
import { registerAnalysis } from '../src/analysis';
import { registerGame } from '../src/games/registry';
import { defineComponent } from '../src/kernel/ecs';
import { Transform } from '../src/kernel/hierarchy';
import { registerMetric } from '../src/kernel/tracker';
import { World } from '../src/kernel/world';
import { FieldSet } from '../src/laws/field';
import { registerOperator } from '../src/laws/operators';
import { lawsPlugin } from '../src/laws/stack';
import { registerSprite } from '../src/render/fieldView';

// 1. A law: relaxation towards a (possibly spatially varying) set-point. Declared fictional.
registerOperator({
  type: 'relax',
  label: 'Relaxation',
  symbol: '(u*−u)/τ',
  doc: '∂u/∂t = (target − u) / tau. target is an expression of x, y, t and any field.',
  provenance: 'fictional',
  params: [{ key: 'field', kind: 'field', default: 'u' }, { key: 'target', kind: 'expr', default: '1' }, { key: 'tau', kind: 'number', default: 5, min: 0.01 }],
  build(ctx) {
    const name = ctx.str('field'), tau = ctx.num('tau'), d = ctx.deriv(name), target = ctx.cellFn(ctx.str('target'));
    const buf = new Float32Array(d.length);
    return {
      stiffness: 1 / tau,
      rate(time) {
        target(buf, false, time);
        const u = ctx.fs.get(name), m = ctx.mask;
        for (let k = 0; k < d.length; k++) if (ctx.fs.material[k] !== 1) d[k] += ((m ? m[k] : 1) * (buf[k] - u[k])) / tau;
      },
    };
  },
});

// 2. An agent type: a component + a system. Limpets crawl up the algae gradient and graze.
export const Limpet = defineComponent('Limpet', { fed: 'f32' }, { fed: 0 }, 'Grazer that climbs the algae gradient.');
function limpetSystem(world: World, dt: number): void {
  const fs = world.res<FieldSet>('fields'), algae = fs.get('algae'), T = world.view(Transform), L = world.view(Limpet);
  const g: [number, number] = [0, 0], rng = world.rng('limpets');
  for (const e of world.query(Limpet, Transform)) {
    fs.gradient(algae, T.x[e], T.y[e], g);
    const nx = T.x[e] + (g[0] * 4 + rng.normal() * 0.3) * dt, ny = T.y[e] + (g[1] * 4 + rng.normal() * 0.3) * dt;
    if (fs.inside(nx, ny) && !fs.isWall(nx, ny)) { T.x[e] = nx; T.y[e] = ny; }
    const bite = fs.take(algae, T.x[e], T.y[e], 0.5 * dt);
    L.fed[e] += bite;
    world.ledger.transfer('algae', 'pool', 'limpets', bite); // resource accounting
  }
}

// How it is drawn in 2-D views (optional; the simulation never imports a renderer).
registerSprite({ component: Limpet, draw({ g, scale }, _e, x, y) { g.fillStyle = '#ffc76a'; g.beginPath(); g.arc(x, y, Math.max(2, 0.45 * scale), 0, 6.2832); g.fill(); } });

// 3. A metric (tracked, plotted, usable in experiments) and 4. an analysis plugin.
registerMetric({ id: 'tidepool.algae', label: 'algae', plugin: 'tidepool', fn: (w) => { const fs = w.res<FieldSet>('fields'); return fs.total(fs.get('algae')); } });
registerMetric({ id: 'tidepool.fed', label: 'algae eaten', plugin: 'tidepool', fn: (w) => { let s = 0; const L = w.view(Limpet); for (const e of w.query(Limpet)) s += L.fed[e]; return s; } });
registerAnalysis({
  id: 'tidepool.inequality',
  label: 'Feeding inequality (Gini)',
  doc: 'Gini coefficient of how much each limpet has eaten.',
  applies: (w) => w.plugins.includes('tidepool'),
  run({ world }) {
    const L = world.view(Limpet), v = world.query(Limpet).map((e) => L.fed[e]).sort((a, b) => a - b);
    const n = v.length, sum = v.reduce((a, b) => a + b, 0);
    let acc = 0;
    v.forEach((x, i) => (acc += (2 * (i + 1) - n - 1) * x));
    return { values: [{ label: 'Gini', value: sum > 0 ? acc / (n * sum) : 0 }, { label: 'limpets', value: n }] };
  },
});

// 5. The game: a recipe assembling the pieces from a JSON config and a seed.
export const tidepool = registerGame({
  id: 'tidepool',
  title: 'Tidepool',
  tagline: 'limpets graze a regrowing algal film',
  brief: 'A minimal example world. Watch grazing fronts; scrape the rock to see regrowth.',
  view: 'field',
  layers: [{ field: 'algae', color: [0.2, 0.9, 0.5], gain: 1 }],
  dt: 0.1,
  defaultConfig: { size: 40, limpets: 12, regrow: 8 },
  create(world, c) {
    const fs = new FieldSet(c.size, c.size, 1, false);
    fs.add('algae', 1);
    world.use(lawsPlugin, { fields: fs, spec: { operators: [
      { id: 'regrowth', type: 'relax', params: { field: 'algae', target: '1', tau: c.regrow } },
      { id: 'spread', type: 'diffusion', params: { field: 'algae', D: 0.05 } },
    ] } });
    world.plugins.push('tidepool');
    const rng = world.rng('worldgen');
    for (let i = 0; i < c.limpets; i++) { const e = world.spawn(); world.add(e, Transform, { x: rng.range(-15, 15), y: rng.range(-15, 15) }); world.add(e, Limpet, {}); }
    world.addSystem({ name: 'limpets', order: 20, update: limpetSystem });
  },
  metrics: ['tidepool.algae', 'tidepool.fed'],
  interventions: [{ id: 'scrape', label: 'Scrape the centre', doc: 'Remove algae in a disc.', command: { type: 'field.paint', payload: { field: 'algae', x: 0, y: 0, radius: 8, value: -1 } } }],
  status: (w) => [{ label: 'limpets', value: String(w.query(Limpet).length) }],
});
