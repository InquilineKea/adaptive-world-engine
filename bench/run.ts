/**
 * Performance benchmarks. `npm run bench` prints a table and writes bench/results.json.
 * All timings are measured on this machine in this run; nothing is hard-coded.
 */
import { writeFileSync } from 'node:fs';
import { createWorld, allGames, worldFromSnapshot } from '../src/games';
import { decodeJSON, encodeJSON } from '../src/kernel';
import { SpatialHash } from '../src/kernel/spatial';
import { Rng } from '../src/kernel/rng';
import { evaluateProgram } from '../src/games/morpho';
import { asterias } from '../src/morpho/programs';
import { morphology } from '../src/morpho/tissue';
import { runTask } from '../src/workers/tasks';
import { fft } from '../src/analysis';

const rows: { name: string; value: number; unit: string; note: string }[] = [];
const add = (name: string, value: number, unit: string, note = '') => { rows.push({ name, value: +value.toPrecision(4), unit, note }); console.log(name.padEnd(44), String(+value.toPrecision(4)).padStart(10), unit.padEnd(10), note); };
const time = (f: () => void) => { const t = performance.now(); f(); return performance.now() - t; };

for (const g of allGames()) {
  const w = createWorld(g.id, {}, 1);
  w.profiling = false;
  w.run(200); // warm-up and growth
  const n = 400;
  const ms = time(() => w.run(n));
  add(`step: ${g.id}`, ms / n, 'ms/tick', `${w.entityCount} entities at tick ${w.tick}`);
  let snap = '';
  add(`snapshot+encode: ${g.id}`, time(() => (snap = encodeJSON(w.snapshot()))), 'ms', `${(snap.length / 1024).toFixed(0)} kB`);
  let twin = w;
  add(`decode+restore: ${g.id}`, time(() => (twin = worldFromSnapshot(decodeJSON(snap)))), 'ms', twin.hash() === w.hash() ? 'hash identical' : 'HASH MISMATCH');
}
{
  const rng = new Rng(1), n = 20000, x = new Float32Array(n), y = new Float32Array(n);
  for (let i = 0; i < n; i++) { x[i] = rng.range(-100, 100); y[i] = rng.range(-100, 100); }
  const sh = new SpatialHash(4);
  const ids = Int32Array.from({ length: n }, (_, i) => i), out: number[] = [];
  add('spatial hash: rebuild 20k points', time(() => sh.build(ids, x, y)), 'ms');
  let hits = 0;
  const ms = time(() => { for (let i = 0; i < n; i++) hits += sh.query(x[i], y[i], 0, 4, out); });
  add('spatial hash: 20k radius queries', ms, 'ms', `${(hits / n).toFixed(1)} candidates each (before exact distance test)`);
}
{
  const w = createWorld('morpho', {}, 1);
  w.run(600);
  const m = morphology(w);
  const p = runTask('develop', { program: asterias(), seed: 1, ticks: 600 });
  let tris = 0;
  add('skin: splat + surface nets', time(() => { tris = runTask('skin', { x: p.x, y: p.y, z: p.z, radius: 1.15, voxel: 0.5 }).mesh.indices.length / 3; }), 'ms', `${p.x.length} cells -> ${tris} triangles`);
  add('evaluate one developmental program', time(() => evaluateProgram(asterias(), 1, 'limbs', 500)), 'ms', `500 ticks; live body has ${m.cells} cells`);
}
{
  const n = 1 << 16, re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = Math.sin(i * 0.1);
  add('fft 65536', time(() => fft(re, im)), 'ms');
}
writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify({ node: process.version, date: new Date().toISOString(), rows }, null, 1));
