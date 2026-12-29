# Adaptive World Engine

[**Open the engine**](https://inquilinekea.github.io/adaptive-world-engine/)

A browser-based engine and scientific instrument for building worlds out of rules: alternative
physics, artificial life, morphogenesis, evolving agents and mathematical puzzles. One deterministic
kernel; games are small recipes on top of it.

```bash
npm install
npm run dev        # open the printed URL (add ?game=aquatic|resonance|immune|bursts|tidepool)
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
| Bioelectricity | `src/bio` | ionic membrane physics ported from BETSE (Pietak & Levin 2016): Na⁺/K⁺/Cl⁻ concentrations, Goldman–Hodgkin–Katz fluxes, Na/K-ATPase, voltage from membrane charge, voltage-gated gap junctions, electrophoresis of charged morphogens; drug-like interventions. |
| Artificial life | `src/alife` | CPPNs, HyperNEAT brains, evolvable organisms (energy, perception, memory, signalling, differentiation), GA / novelty search / MAP-Elites over any genome. |
| Analysis | `src/analysis` | plugins: temporal and spatial spectra, response functions and perturbation recovery, resource flows, field topology (Betti numbers), Koopman modes (Hankel DMD), optimal transport and information divergences, bond-graph geometry (Laplacian modes, Forman–Ricci curvature). |
| Games | `src/games` | registry + seven worlds: Morphogenesis Sandbox, Planarian (regeneration from a voltage-gradient memory), Xenobots (swimming cell clumps that assemble offspring) — all 3-D tissue — and Xenopelagic (alien ocean), Resonance (oscillator puzzle), Phagocyte (immune world), Bursts (oscillator modules whose aligned phases ignite an excitable gateway). |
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
- `src/bio` is `physical` at the level of one cell and one junction: `tests/bio.test.ts` checks the
  Nernst and Goldman voltages, pump behaviour, junction gating and the Boltzmann distribution of a
  charged morphogen. It is not BETSE: no extracellular space, no Ca²⁺, point cells, a different
  integrator. How the planarian and xenobots *use* voltage is a model inspired by the Levin lab's
  experiments, not fitted to data.

## Known limits

- WebGPU compute path for reaction-diffusion is implemented but has only been executed on the CPU
  fallback (the development machine had no GPU).
- Planarian: bisection, trisection and trunk regeneration keep polarity, and gap-junction block
  during trunk regeneration gives two heads (tests, seed 1; 7 seeds checked by script). Not
  reproduced: a two-headed worm staying two-headed when re-cut in plain water. Initial development
  occasionally leaves a stray second head or tail patch (2 of 7 seeds).
- Xenobots: offspring are assembled and swim, but second-generation offspring were not observed in
  6000-tick runs. `xenoDomain` (design search) exists but is not wired into the Evolution editor.
- Field worlds render in 2-D; only tissue worlds use the 3-D view.

See `docs/ARCHITECTURE.md`, `docs/EXTENDING.md` and `AGENTS.md`.
