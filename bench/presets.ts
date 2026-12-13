import { PROGRAM_PRESETS, develop } from '../src/games/morpho';
import { morphology } from '../src/morpho';
for (const k in PROGRAM_PRESETS) {
  const { world, m } = develop(PROGRAM_PRESETS[k].make(), 1, 900);
  const c0 = m.cells; world.run(200); const m2 = morphology(world);
  console.log(k, 'N', c0, '->', m2.cells, 'types', m2.byType.slice(0, 4).join('/'), 'maxR', m2.maxRadius.toFixed(1), 'aniso', m2.anisotropy.toFixed(2), 'comp', m2.components);
  world.command('tissue.ablate', { type: 1 }); world.run(400); const m3 = morphology(world);
  console.log('   organiser ablated ->', m3.cells, m3.byType.slice(0, 4).join('/'));
}
