import { createWorld, gameById } from '../src/games';
import { metricById } from '../src/kernel';
const which = process.argv[2] ?? 'all';
for (const id of ['aquatic', 'immune']) {
  if (which !== 'all' && which !== id) continue;
  const w = createWorld(id, {}, +(process.argv[3] ?? 1));
  const g = gameById(id)!;
  const t0 = performance.now();
  for (let i = 0; i < 8; i++) {
    w.run(400);
    console.log(id, w.tick, g.metrics.map((m) => `${m.split('.')[1]}=${metricById(m)!.fn(w).toFixed(2)}`).join(' '));
  }
  console.log('  ms/tick', ((performance.now() - t0) / 3200).toFixed(3));
}
if (which === 'all' || which === 'resonance') {
  const line = (w: any, x0: number, y0: number, x1: number, y1: number, r: number) => {
    const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2);
    for (let i = 0; i <= n; i++) w.command('resonance.carve', { x: x0 + ((x1 - x0) * i) / n, y: y0 + ((y1 - y0) * i) / n, radius: r });
  };
  const tryIt = (level: number, name: string, segs: number[][]) => {
    const w = createWorld('resonance', { level }, 1);
    for (const s of segs) line(w, s[0], s[1], s[2], s[3], s[4]);
    w.run(700);
    console.log(level, name, JSON.stringify(gameById('resonance')!.status!(w)), 'leak', w.res<any>('resonance').leak.toFixed(2), 'detune', w.res<any>('resonance').detune.toFixed(3));
  };
  tryIt(0, 'none', []);
  tryIt(0, 'thin', [[-5, 0, 5, 0, 0.6]]);
  tryIt(0, 'wide', [[-5, 0, 5, 0, 2.4]]);
  tryIt(1, 'through', [[-13, 0, -5, 3, 1.6], [5, 3, 13, 0, 1.6]]);
  tryIt(1, 'around', [[-14, -4, -8, -9, 1.6], [-8, -9, 8, -9, 1.6], [8, -9, 14, -4, 1.6]]);
  tryIt(2, 'extremes', [[-5, -8, 5, -8, 2.4]]);
  tryIt(2, 'via-middle', [[-7, -4, -2, 4, 1.5], [7, -4, 2, 4, 1.5]]);
}
