# Adaptive World Engine

A browser-based engine and scientific instrument for building worlds out of rules: alternative
physics, artificial life, morphogenesis, evolving agents and mathematical puzzles. One deterministic
kernel; games are small recipes on top of it.

```bash
npm install
npm run dev        # open the printed URL (add ?game=aquatic|resonance|immune|tidepool)
npm test           # determinism, law validation, morphogenesis, games, extension example, configs
npm run bench      # measured timings -> bench/results.json
npm run build      # typecheck + production bundle in dist/
node scripts/smoke.mjs   # optional: drive every world and editor in a Chrome with CDP on :29229
```

## What is in the box

| Layer | Directory | Contents |
|---|---|---|
| Kernel | `src/kernel` | typed-array ECS, fixed-step `World`, seeded named RNG streams, event bus, resource ledger, spatial hash, scene graph, snapshots, command log + deterministic replay, experiment tracker. No DOM. |
| Laws | `src/laws` | safe expression language (compiles to JS and WGSL), fields with terrain/zones, composable operators (diffusion, advection, reaction, exchange, Kuramoto coupling, stochastic forcing, graph coupling, adaptive feedback, cellular automata), each labelled `physical`, `model` or `fictional`. |
| Morphogenesis | `src/morpho` | cell-based tissue grown by a developmental program (CPPN rule network + cell fates + physiology), soft-body mechanics, morphogens, bioelectric memory, cutting/regeneration, L-systems, SDFs + surface nets, hierarchical graph rewriting. |
| Artificial life | `src/alife` | CPPNs, HyperNEAT brains, evolvable organisms (energy, perception, memory, signalling, differentiation), GA / novelty search / MAP-Elites over any genome. |
| Analysis | `src/analysis` | plugins: temporal and spatial spectra, response functions and perturbation recovery, resource flows, field topology (Betti numbers). |
| Games | `src/games` | registry + four worlds: Morphogenesis Sandbox (3-D), Xenopelagic (alien ocean), Resonance (oscillator puzzle), Phagocyte (immune world). |
| Workers | `src/workers` | pure tasks (evaluate programs, counterfactual twins, rollouts, skin meshing) and a pool with inline fallback. |
| Rendering | `src/render` | Three.js tissue view, canvas field view + sprite registry, reaction-diffusion on WebGPU with CPU fallback. |
| Interface | `src/ui` | the instrument shell and seven editors (Development, Evolution, Geometry, Entities, Laws, Behavior, Experiments). |

Every edit made in the interface is a **command** queued on the world. Commands are logged, so a
session replays bit-for-bit (Experiments → *verify deterministic replay*), and worlds can be forked
for counterfactual experiments.

## Honesty rules the code follows

- Every number on screen is computed from simulation state or recorded series. Nothing is mocked.
- Operators carry provenance. `physical`/`model` operators name the test that validates them; a
  stack is labelled by its weakest member. The tissue, ocean chemistry and immune parameters are
  fictional: real motifs, invented numbers.

## Known limits

- WebGPU compute path for reaction-diffusion is implemented but has only been executed on the CPU
  fallback (the development machine had no GPU).
- Resonance level 2 ("The Outsider") has not been shown solvable by the scripted path in
  `bench/games.ts`; levels 1 and 3 are.
- Field worlds render in 2-D; only tissue worlds use the 3-D view.

See `docs/ARCHITECTURE.md`, `docs/EXTENDING.md` and `AGENTS.md`.
