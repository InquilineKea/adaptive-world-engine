import { World } from '../src/kernel';
import { tissuePlugin, spawnBody, morphology, Cell } from '../src/morpho/tissue';
import * as P from '../src/morpho/programs';
const name = process.argv[2] ?? 'asterias';
const w = new World({ seed: +(process.argv[3] ?? 1), dt: 0.1 });
w.use(tissuePlugin);
spawnBody(w, (P as any)[name](JSON.parse(process.env.O ?? '{}')));
const report = () => {
  const m = morphology(w);
  const C = w.view(Cell);
  let mx = 0, surfm = 0, ns = 0, tipm0 = 0, nt = 0;
  for (const e of w.query(Cell)) { mx = Math.max(mx, C.m0[e]); if (C.type[e] === 0 && C.surf[e] > 0.3) { surfm += C.m0[e]; ns++; } if (C.type[e] === 2) { tipm0 += C.m0[e]; nt++; } }
  console.log(w.tick, 'N', m.cells, 'types', m.byType.slice(0, 4).join('/'), 'rg', m.rg.toFixed(2), 'maxR', m.maxRadius.toFixed(1), 'comp', m.components, 'm0max', mx.toFixed(3), 'surf m0', (surfm / ns).toFixed(3), 'tip m0', (tipm0 / nt).toFixed(4), 'E', (m.energy / m.cells).toFixed(2), 'V', m.meanV.toFixed(2));
};
const t0 = performance.now();
for (let i = 0; i < 12; i++) { w.run(100); if (i % 3 === 2) report(); }
console.log('ms/tick', ((performance.now() - t0) / 1200).toFixed(3));
if (process.argv[4]) {
  w.command('tissue.cut', { plane: [1, 0, 0, +process.argv[4]] }); w.step(); console.log('CUT'); report();
  for (let i = 0; i < 10; i++) { w.run(100); if (i % 3 === 0) report(); }
}
