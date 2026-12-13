import { describe, expect, it } from 'vitest';
import {
  World, Rng, defineComponent, SpatialHash, Transform, setParent, children, installHierarchy,
  worldPosition, serializeSubtree, instantiate, startRecording, finishRecording, replay,
  encodeJSON, decodeJSON, hashValue, Tracker, registerMetric, FixedStepper,
} from '../src/kernel';

const Pos = defineComponent('T_Pos', { x: 'f64', y: 'f64' });
const Vel = defineComponent('T_Vel', { x: 'f64', y: 'f64' });
const Tag = defineComponent('T_Tag', { data: 'json', n: 'i32' }, { data: { a: 1 } });

function makeWorld(seed = 7): World {
  const w = new World({ seed, dt: 0.1 });
  w.meta = { game: 'test', config: {} };
  w.setResource('counter', { births: 0 });
  w.onCommand('kick', (p, world) => {
    const V = world.view(Vel);
    for (const e of world.query(Vel)) V.x[e] += p.dx;
  });
  w.addSystem({
    name: 'move',
    update(world, dt) {
      const P = world.view(Pos), V = world.view(Vel);
      const r = world.rng('move');
      for (const e of world.query(Pos, Vel)) {
        P.x[e] += V.x[e] * dt + r.normal() * 0.01;
        P.y[e] += V.y[e] * dt;
      }
    },
  });
  w.addSystem({
    name: 'churn',
    update(world) {
      const r = world.rng('churn');
      const list = world.query(Pos);
      if (list.length && r.chance(0.3)) world.despawn(list[r.int(list.length)]);
      if (r.chance(0.5)) {
        const e = world.spawn();
        world.add(e, Pos, { x: r.next(), y: r.next() });
        world.add(e, Vel, { x: r.normal(), y: r.normal() });
        world.res<{ births: number }>('counter').births++;
        world.ledger.transfer('mass', '@source', 'pool', 1);
      }
    },
  });
  for (let i = 0; i < 10; i++) {
    const e = w.spawn();
    w.add(e, Pos, { x: i, y: 0 });
    w.add(e, Vel, { x: 1, y: 0.5 });
  }
  return w;
}

describe('rng', () => {
  it('is reproducible, forkable and serializable', () => {
    const a = new Rng(42), b = new Rng(42);
    for (let i = 0; i < 100; i++) expect(a.next()).toBe(b.next());
    const st = a.getState();
    const x = a.next();
    a.setState(st);
    expect(a.next()).toBe(x);
    expect(new Rng(1).fork('a').next()).not.toBe(new Rng(1).fork('b').next());
    let s = 0, s2 = 0;
    const r = new Rng(3);
    for (let i = 0; i < 20000; i++) { const n = r.normal(); s += n; s2 += n * n; }
    expect(Math.abs(s / 20000)).toBeLessThan(0.03);
    expect(Math.abs(s2 / 20000 - 1)).toBeLessThan(0.05);
  });
});

describe('ecs', () => {
  it('adds, queries in ascending order, removes and reuses ids', () => {
    const w = new World();
    const es = [0, 1, 2, 3].map(() => w.spawn());
    es.forEach((e, i) => { w.add(e, Pos, { x: i }); if (i % 2) w.add(e, Vel); });
    expect([...w.query(Pos, Vel)]).toEqual([1, 3]);
    w.despawn(1);
    expect(w.isAlive(1)).toBe(false);
    w.flush();
    expect([...w.query(Pos, Vel)]).toEqual([3]);
    expect(w.spawn()).toBe(1);
    expect(w.has(1, Pos)).toBe(false);
    w.add(1, Tag);
    w.get(1, Tag)!.data.a = 5;
    expect(Tag.defaults.data.a).toBe(1);
  });
  it('grows capacity while keeping data', () => {
    const w = new World();
    for (let i = 0; i < 1000; i++) w.add(w.spawn(), Pos, { x: i });
    expect(w.view(Pos).x[999]).toBe(999);
    expect(w.query(Pos).length).toBe(1000);
  });
});

describe('determinism, snapshots, replay', () => {
  it('same seed -> same hash; different seed -> different hash', () => {
    const a = makeWorld(7), b = makeWorld(7), c = makeWorld(8);
    a.run(200); b.run(200); c.run(200);
    expect(a.hash()).toBe(b.hash());
    expect(a.hash()).not.toBe(c.hash());
  });
  it('snapshot -> restore -> continue equals uninterrupted run (also through JSON)', () => {
    const a = makeWorld();
    a.run(50);
    const snap = decodeJSON(encodeJSON(a.snapshot()));
    a.run(70);
    const b = makeWorld(999);
    b.restore(snap);
    b.run(70);
    expect(b.hash()).toBe(a.hash());
    expect(b.res<{ births: number }>('counter').births).toBe(a.res<{ births: number }>('counter').births);
  });
  it('replays recorded commands exactly', () => {
    const a = makeWorld();
    a.run(10);
    const init = startRecording(a);
    a.run(5); a.command('kick', { dx: 2 }); a.run(20); a.command('kick', { dx: -1 }); a.run(15);
    const rec = finishRecording(a, init);
    expect(rec.commands.length).toBe(2);
    const b = replay(() => makeWorld(1), rec);
    expect(b.hash()).toBe(rec.endHash);
    const noCmd = replay(() => makeWorld(1), { ...rec, commands: [] });
    expect(noCmd.hash()).not.toBe(rec.endHash);
  });
  it('ledger balances follow transfers', () => {
    const a = makeWorld();
    a.run(100);
    expect(a.ledger.balance('mass', 'pool')).toBe(a.res<{ births: number }>('counter').births);
    expect(a.ledger.internalTotal('mass')).toBe(-a.ledger.balance('mass', '@source'));
  });
  it('hashValue distinguishes typed array content', () => {
    expect(hashValue({ a: new Float32Array([1, 2]) })).not.toBe(hashValue({ a: new Float32Array([1, 3]) }));
  });
  it('fixed stepper performs whole steps', () => {
    const w = makeWorld();
    const s = new FixedStepper();
    expect(s.advance(w, 0.25)).toBe(2);
    expect(s.advance(w, 0.06)).toBe(1);
  });
});

describe('spatial hash', () => {
  it('finds exactly the brute-force neighbours', () => {
    const r = new Rng(5);
    const n = 500;
    const x = new Float64Array(n), y = new Float64Array(n), z = new Float64Array(n);
    const ids = Array.from({ length: n }, (_, i) => i);
    for (let i = 0; i < n; i++) { x[i] = r.range(-20, 20); y[i] = r.range(-20, 20); z[i] = r.range(-20, 20); }
    const h = new SpatialHash(2.5, 1024);
    h.build(ids, x, y, z);
    const out: number[] = [];
    for (let q = 0; q < 50; q++) {
      const px = r.range(-20, 20), py = r.range(-20, 20), pz = r.range(-20, 20), rad = 3;
      const m = h.query(px, py, pz, rad, out);
      const found = new Set<number>();
      for (let i = 0; i < m; i++) {
        const e = out[i];
        if ((x[e] - px) ** 2 + (y[e] - py) ** 2 + (z[e] - pz) ** 2 <= rad * rad) { expect(found.has(e)).toBe(false); found.add(e); }
      }
      let brute = 0;
      for (let e = 0; e < n; e++) if ((x[e] - px) ** 2 + (y[e] - py) ** 2 + (z[e] - pz) ** 2 <= rad * rad) brute++;
      expect(found.size).toBe(brute);
    }
  });
});

describe('scene graph', () => {
  it('composes transforms, cascades despawn, round-trips prefabs', () => {
    const w = new World();
    installHierarchy(w);
    const root = w.add(w.spawn(), Transform, { x: 10, yaw: Math.PI / 2, scale: 2 });
    const kid = w.add(w.spawn(), Transform, { x: 1 });
    const grand = w.add(w.spawn(), Transform, { y: 1 });
    setParent(w, kid, root); setParent(w, grand, kid);
    expect([...children(w, root)]).toEqual([kid]);
    const p = worldPosition(w, kid);
    expect(p[0]).toBeCloseTo(10); expect(p[2]).toBeCloseTo(-2);
    const prefab = serializeSubtree(w, root);
    const made = instantiate(w, JSON.parse(JSON.stringify(prefab)));
    expect(made.length).toBe(3);
    expect(worldPosition(w, made[2])[1]).toBeCloseTo(2);
    w.despawn(root); w.flush();
    expect(w.isAlive(kid)).toBe(false); expect(w.isAlive(grand)).toBe(false);
    expect(w.isAlive(made[2])).toBe(true);
  });
});

describe('tracker', () => {
  it('samples registered metrics and exports csv', () => {
    registerMetric({ id: 't.count', label: 'count', fn: (w) => w.entityCount });
    const w = makeWorld();
    const t = new Tracker();
    const run = t.start(w, 'baseline');
    for (let i = 0; i < 5; i++) { w.run(10); t.sample(run, w, ['t.count']); }
    t.finish(run, w);
    expect(run.series['t.count'].v.length).toBe(5);
    expect(run.summary['t.count.final']).toBe(w.entityCount);
    expect(t.toCSV(run).split('\n').length).toBe(6);
  });
});
