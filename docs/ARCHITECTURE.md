# Architecture

```
 ui (shell + editors) ──commands──▶ World ◀── games (recipes)
        │   ▲                         │
        │   └── render (reads state)  ├─ ecs · rng · events · ledger · spatial · scene graph
        ▼                             ├─ plugins: laws · tissue · agents · game systems
   WorkerPool ── tasks (pure) ────────┴─ snapshot / replay / tracker / analysis
```

## The world

`World` (`src/kernel/world.ts`) advances in fixed ticks of `dt`. One tick: apply the commands
queued for this tick, run systems in `order`, flush events. Randomness comes from named streams
`world.rng('name')` derived from the seed, so adding a consumer does not shift other streams.

State lives in three places, all captured by `world.snapshot()`:

- **components** – struct-of-arrays (`defineComponent(name, schema, defaults, doc)`); schema types
  are numeric typed arrays or `json`.
- **resources** – `world.setResource(name, value)`; plain JSON or an object with `save()/load()`
  (e.g. `FieldSet`).
- **ledger / rng states / event counts / meta** (`meta.game`, `meta.config` identify the recipe).

`worldFromSnapshot(snap)` re-runs the game recipe and then restores state, so a snapshot file is
self-describing. `world.hash()` is a hash of the full state; tests compare hashes to prove
save/load and replay are exact.

## Commands

Anything that changes a world from outside is `world.command(type, payload)`. Plugins register
handlers with `world.onCommand`. Generic ones (`src/games/registry.ts`): `ecs.set/add/remove/spawn/despawn`,
`config.set`; laws: `laws.set`, `scalar.set`, `field.paint`, `terrain.paint`; tissue: `tissue.cut`,
`tissue.pen`, `tissue.graft`, `tissue.program`, `tissue.regrow`; agents: `agents.seed`, `agents.params`, ….
`startRecording`/`finishRecording`/`replay` turn the command log into a reproducible session.

## Laws

A `LawSpec` is a list of `OperatorSpec { id, type, params, mask?, enabled? }`. Each tick the stack
sums operator rates into per-field derivatives, picks enough explicit substeps for the stiffest
operator, integrates, then runs `post` hooks (noise, automata, controllers). `mask` is an
expression of `x, y, t, zone` and any field or scalar – this is how rules vary in space and depend
on state. Expressions are parsed to an AST (`src/laws/expr.ts`); no user text is ever `eval`-ed.

## Tissue

Cells are entities with `Transform` + `Cell`; bonds are a deterministic adjacency resource. Every
`decisionInterval` ticks each cell feeds its local senses (morphogens, voltage, surface exposure,
crowding, fate one-hot, …) to the program's CPPN and reads drives: divide, die, switch fate,
voltage drive, polarity. The body shape is whatever that produces; the renderer skins it with an
implicit surface meshed in a worker.

## Workers

`src/workers/tasks.ts` is a table of pure functions over JSON/typed-array arguments. `WorkerPool.run(name, arg)`
executes one in a worker (or inline when `Worker` is missing, as in Node). Add a task by adding a
key to `TASKS`; types flow to `pool.run` automatically.

## Rendering and UI

Renderers only read world state. `TissueView` (Three.js) and `FieldView` (2-D canvas + sprite
registry) are chosen by `GameDef.view`. `App` (`src/ui/app.ts`) owns the loop, transport, tools,
tracker and the editor registry; editors are `registerEditor({ id, glyph, title, blurb, build, refresh })`.
