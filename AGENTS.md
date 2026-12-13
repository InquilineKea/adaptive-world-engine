# Notes for coding agents

- Node 24 via nvm (`source ~/.nvm/nvm.sh`). `npm test`, `npm run typecheck`, `npm run build`, `npm run bench`.
- **Determinism is the contract.** Simulation code must: draw randomness only from `world.rng(name)`
  looked up at use time (never cache an Rng across snapshots), iterate entities via `world.query`
  (ascending ids), keep all state in components or resources (`world.setResource`; objects with
  `save/load` or plain JSON), and change state from outside only through `world.command`.
  Every game has a save/load + replay hash test in `tests/games.test.ts`; add one for new games.
- `src/kernel`, `src/laws`, `src/morpho`, `src/alife`, `src/analysis`, `src/games`, `src/workers/tasks.ts`
  must not touch the DOM: they run in Node tests and in workers.
- Snapshots contain typed arrays: serialise with `encodeJSON`/`decodeJSON`, not `JSON.stringify`.
- Extension is by registry, not by editing the shell: `registerOperator`, `registerGame`,
  `registerMetric`, `registerAnalysis`, `registerStrategy`, `registerObjective`, `registerSprite`,
  `registerEditor`, and `TASKS` for worker jobs. `examples/tidepool.ts` exercises most of them.
- UI numbers must be computed. If a measurement is unavailable, show nothing rather than a placeholder.
- Tuning scripts: `bench/tune.ts` (tissue programs), `bench/games.ts` (game dynamics, resonance paths).

- Tuning scripts for the organisms are not in the repo; `tests/bio.test.ts` holds the behaviours that must keep working.
  The planarian is sensitive to `headBelow`/`tailAbove`, the wound window and `ionic.gjSurface/memGain/charge` in `src/games/planaria.ts`.
- BETSE is BSD-2; equations were reimplemented from `betse/science/sim_toolbox.py`, not copied. Keep the attribution header in `src/bio/bioelectric.ts`.

## Open work

0. Bioelectric organisms: make two-headedness persist across re-cutting (needs a stronger trunk voltage memory);
   wire `xenoDomain` into the Evolution editor; add Ca²⁺ and an extracellular compartment to `src/bio`.

1. Run the WebGPU reaction-diffusion path on a GPU machine; port the field law stack to WGSL
   (`toWGSL` already emits expressions).
2. Add more Resonance levels (all three current ones were solved by hand in UI testing; only two have scripted solutions in `bench/games.ts`).
3. Evolution editor currently searches developmental programs only; add a `Domain` for agent genomes.
4. Bundle is a single 680 kB chunk; split Three.js out.
5. No lint/pre-commit configuration yet.
