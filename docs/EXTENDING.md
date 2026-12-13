# Extending the engine

Everything below is exercised by `examples/tidepool.ts` (≈100 lines) and checked by
`tests/extend.test.ts`. Read that file alongside this page. It is imported in `src/main.ts`, so
it also appears in the app as a fifth world (`?game=tidepool`).

## Add a physical (or fictional) law

```ts
registerOperator({
  type: 'relax', label: 'Relaxation', symbol: '(u*−u)/τ',
  doc: '∂u/∂t = (target − u) / tau',
  provenance: 'fictional',            // 'physical' | 'model' require validatedBy: '<test name>'
  params: [{ key: 'field', kind: 'field', default: 'u' },
           { key: 'target', kind: 'expr', default: '1' },
           { key: 'tau', kind: 'number', default: 5, min: 0.01 }],
  build(ctx) {                        // called whenever the stack is (re)compiled
    const d = ctx.deriv(ctx.str('field')), target = ctx.cellFn(ctx.str('target'));
    return { stiffness: 1 / ctx.num('tau'), rate(time) { /* add into d[k], honour ctx.mask */ } };
  },
});
```

- `rate` adds to derivatives; `post(dt, time)` edits state directly (noise, automata).
- Report `stiffness` (1/fastest time-scale) so the integrator substeps safely.
- Multiply by `ctx.mask[k]` when present; skip cells with `fs.material[k] === 1` (walls).
- If you claim `physical` or `model`, add a test in `tests/laws.test.ts` against an analytic
  result and name it in `validatedBy`. The Laws editor shows the label and the stack inherits the
  weakest one.
- The operator appears in the Laws editor's "add operator" list automatically, with controls
  generated from `params`.

## Add an ion channel, pump or drug

Channel expression per fate is `CellType.perm` (multipliers on Na⁺/K⁺/Cl⁻ permeability); global
drugs are fields of the `bioelectric` resource set through `bio.set`. To add a new transporter,
add its flux to `membrane()` in `src/bio/bioelectric.ts` (it returns dV/dt and fills the three ion
fluxes), add its parameters to `IonicParams`, and add a test in `tests/bio.test.ts` that checks it
against a closed-form value. Expose a drug as a game intervention: `{ command: { type: 'bio.set', payload } }`.

## Add an agent type

1. `defineComponent('Limpet', { fed: 'f32' }, { fed: 0 }, 'doc')` – its state.
2. A system `(world, dt) => void` added with `world.addSystem({ name, order, update })`. Use
   `world.query(...)`, `world.view(Component)`, `world.rng('name')`, and `world.ledger.transfer`
   for anything conserved.
3. Optional `registerSprite({ component, draw })` so 2-D views can draw it.
4. Optional commands via `world.onCommand('limpet.scatter', handler)`.

The Entities editor can inspect and edit the new component immediately. For evolvable brains,
reuse `src/alife/agents.ts` (`agentsPlugin`) or build a brain from any CPPN with
`buildBrain(cppn, substrate)` in `src/alife/hyperneat.ts`.

## Add an analysis tool

```ts
registerAnalysis({
  id: 'tidepool.inequality', label: 'Feeding inequality (Gini)', doc: '…',
  applies: (w) => w.plugins.includes('tidepool'),
  params: [{ key: 'metric', label: 'metric', default: '' }],   // optional; UI builds controls
  run({ world, fork, series, params }) {
    return { values: [{ label: 'Gini', value }], curves: [/* {label,x,y,xLabel} */], note: '…' };
  },
});
```

`fork()` gives an independent copy of the world for counterfactual probes; `series` is the live
run's recorded metric history. Return only computed values. A scalar observable that should be
tracked over time is a metric instead: `registerMetric({ id, label, plugin, fn })`.

## Add a game

```ts
registerGame({
  id: 'tidepool', title: 'Tidepool', tagline: '…', brief: '…',
  view: 'field',                              // or 'tissue'
  layers: [{ field: 'algae', color: [0.2, 0.9, 0.5], gain: 1 }],
  dt: 0.1,
  defaultConfig: { size: 40, limpets: 12, regrow: 8 },   // plain JSON
  presets: { /* name: partial config */ },
  create(world, c) { /* world.use(plugin, opts); spawn entities; addSystem; onCommand */ },
  metrics: ['tidepool.algae', 'tidepool.fed'],
  interventions: [{ id, label, doc, command: { type, payload } }],
  liveParams: [/* config keys systems read each tick */],
  status: (w) => [{ label, value }],
});
```

Then import the module from `src/games/index.ts` (or `src/main.ts`) and add a determinism test.
`create` must be a pure function of `(config, seed)`: it is re-run when loading a snapshot.
Drop a `{ "game", "seed", "config" }` file in `configs/` – `tests/configs.test.ts` runs every one.

## Add an evolutionary strategy, objective or domain

- `registerStrategy({ id, label, description, select, parent })` in `src/alife/evolve.ts`.
- `registerObjective({ id, label, doc, score })` in `src/games/morpho.ts`; users can also type an
  expression over the measured morphology variables in the Evolution editor.
- A `Domain<G>` (`random`, `mutate`, `crossover?`, `evaluate`) lets `stepSearch` evolve any genome.

## Add an editor, a tool or a worker task

- `registerEditor({ id, glyph, title, blurb, build(app), refresh?(app) })`, imported from `src/main.ts`.
  Change the world only through `app.command(type, payload, mark?)`.
- Worker job: add a pure function to `TASKS` in `src/workers/tasks.ts`.
