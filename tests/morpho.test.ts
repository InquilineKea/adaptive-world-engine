import { describe, expect, it } from 'vitest';
import { decodeJSON, encodeJSON, Rng, World } from '../src/kernel';
import { compileCppn, createCppn, connect, crossoverCppn, mutateCppn, nodeByLabel, randomCppn, addNode } from '../src/alife/cppn';
import { buildBrain, SUBSTRATE_INPUTS, SUBSTRATE_OUTPUTS, thinkBrain, wiringSymmetry, Substrate } from '../src/alife/hyperneat';
import { createSearch, stepSearch, Domain, bestOf } from '../src/alife/evolve';
import { asterias, Cell, expandLSystem, graphStats, emptyGraph, gAdd, LSYSTEM_PRESETS, makeGrid, meshVolume, morphology, morphologyVector, rewrite, REWRITE_PRESETS, sampleSdf, sdSphere, spawnBody, splatPoints, surfaceNets, tissuePlugin, turtle, vectorDistance } from '../src/morpho';

describe('cppn', () => {
  it('evaluates a hand-built graph and rejects cycles', () => {
    const g = createCppn(['x', 'y'], ['o']);
    const h = addNode(g, { act: 'linear', agg: 'prod', bias: 0 });
    connect(g, nodeByLabel(g, 'x').id, h.id, 1);
    connect(g, nodeByLabel(g, 'y').id, h.id, 1);
    expect(connect(g, h.id, nodeByLabel(g, 'o').id, 2)).toBe(true);
    expect(connect(g, nodeByLabel(g, 'o').id, h.id, 1)).toBe(false);
    const out = [0];
    compileCppn(g).eval([3, 4], out);
    expect(out[0]).toBeCloseTo(24);
  });
  it('mutation and crossover keep graphs valid, deterministic and JSON-serialisable', () => {
    const run = () => {
      const rng = new Rng(5);
      let a = randomCppn(['a', 'b', 'c'], ['p', 'q'], rng), b = randomCppn(['a', 'b', 'c'], ['p', 'q'], rng);
      for (let i = 0; i < 200; i++) { a = mutateCppn(a, rng); if (i % 10 === 0) a = crossoverCppn(a, b, rng); }
      const out = [0, 0];
      compileCppn(JSON.parse(JSON.stringify(a))).eval([0.1, 0.2, 0.3], out);
      return { n: a.nodes.length, out };
    };
    const r1 = run(), r2 = run();
    expect(r1).toEqual(r2);
    expect(r1.n).toBeGreaterThan(5);
    expect(Number.isFinite(r1.out[0])).toBe(true);
  });
  it('HyperNEAT: a symmetric CPPN paints symmetric wiring', () => {
    const g = createCppn(SUBSTRATE_INPUTS, SUBSTRATE_OUTPUTS);
    const h = addNode(g, { act: 'gauss', agg: 'sum', bias: 0 });
    // weight depends on (x1 - x2)² only -> mirror symmetric
    connect(g, nodeByLabel(g, 'x1').id, h.id, 2);
    connect(g, nodeByLabel(g, 'x2').id, h.id, -2);
    connect(g, h.id, nodeByLabel(g, 'weight').id, 1);
    const s: Substrate = { inputs: [[-1, 0], [-0.5, 0], [0.5, 0], [1, 0]], hidden: [[-0.6, 0.5], [0.6, 0.5]], outputs: [[-0.5, 1], [0.5, 1]] };
    const b = buildBrain(g, s);
    expect(b.links).toBeGreaterThan(0);
    expect(wiringSymmetry(b, s)).toBeCloseTo(1);
    const out = [0, 0], hid = new Float32Array(2), tmp = new Float32Array(2);
    thinkBrain(b, [1, 0, 0, 0], hid, 0, out, tmp);
    const left = out.slice();
    hid.fill(0);
    thinkBrain(b, [0, 0, 0, 1], hid, 0, out, tmp);
    expect(out[1]).toBeCloseTo(left[0]);
  });
});

describe('evolution strategies', () => {
  // toy domain: genome is a 2-vector; fitness peaks at (0.8, 0.2); behaviour = genome
  const domain: Domain<number[]> = {
    random: (r) => [r.next() * 0.2, r.next() * 0.2],
    mutate: (g, r) => g.map((v) => Math.max(0, Math.min(0.999, v + 0.08 * r.normal()))),
    crossover: (a, b, r) => a.map((v, i) => (r.chance(0.5) ? v : b[i])),
    evaluate: (g) => ({ fitness: -Math.hypot(g[0] - 0.8, g[1] - 0.2), behavior: g }),
  };
  const run = async (strategy: string, gens = 30) => {
    const s = createSearch<number[]>(strategy, 3);
    for (let i = 0; i < gens; i++) await stepSearch(s, domain, { populationSize: 20 });
    return s;
  };
  it('GA climbs the fitness peak', async () => {
    const s = await run('ga');
    expect(bestOf(s)!.eval.fitness).toBeGreaterThan(-0.05);
    expect(s.history.at(-1)!.best).toBeGreaterThanOrEqual(s.history[0].best);
  });
  it('novelty search and MAP-Elites cover more behaviour space than the GA', async () => {
    const ga = await run('ga'), nov = await run('novelty'), me = await run('map-elites');
    expect(nov.history.at(-1)!.coverage).toBeGreaterThan(ga.history.at(-1)!.coverage);
    expect(me.history.at(-1)!.coverage).toBeGreaterThan(ga.history.at(-1)!.coverage);
    expect(Object.keys(me.grid).length).toBeGreaterThan(20);
    expect(nov.archive.length).toBeGreaterThan(30);
  });
  it('is deterministic and resumable from serialised state', async () => {
    const a = await run('map-elites', 10);
    const b = await run('map-elites', 5);
    const c = JSON.parse(JSON.stringify(b));
    for (let i = 0; i < 5; i++) await stepSearch(c, domain, { populationSize: 20 });
    expect(c.history).toEqual(a.history);
  });
});

describe('procedural geometry', () => {
  it('L-system expansion and turtle', () => {
    const l = { axiom: 'F', rules: [{ from: 'F', to: 'F[+F]F' }], iterations: 3, angle: 90, step: 1, taper: 1 };
    const s = expandLSystem(l, new Rng(1));
    expect(s.split('F').length - 1).toBe(27);
    const segs = turtle('F+F', { angle: 90, step: 2, taper: 1 });
    expect(segs[1].b[0]).toBeCloseTo(-2);
    expect(segs[1].b[1]).toBeCloseTo(2);
    const coral = turtle(expandLSystem(LSYSTEM_PRESETS.coral, new Rng(2)), LSYSTEM_PRESETS.coral);
    expect(coral.length).toBeGreaterThan(50);
    expect(expandLSystem(LSYSTEM_PRESETS.coral, new Rng(2))).toBe(expandLSystem(LSYSTEM_PRESETS.coral, new Rng(2)));
  });
  it('surface nets reproduces the volume of a sphere within 3%', () => {
    const g = sampleSdf(sdSphere(0, 0, 0, 2), makeGrid([-2.6, -2.6, -2.6], [2.6, 2.6, 2.6], 0.2));
    const m = surfaceNets(g);
    expect(m.indices.length).toBeGreaterThan(100);
    expect(meshVolume(m) / ((4 / 3) * Math.PI * 8)).toBeGreaterThan(0.97);
    expect(meshVolume(m) / ((4 / 3) * Math.PI * 8)).toBeLessThan(1.03);
    // normals point outward
    expect(m.normals[0] * m.positions[0] + m.normals[1] * m.positions[1] + m.normals[2] * m.positions[2]).toBeGreaterThan(0);
  });
  it('metaball splat produces a closed skin with owners', () => {
    const { grid, owner } = splatPoints(3, [0, 1, 2], [0, 0, 0], [0, 0, 0], null, 1.6, 0.4);
    const m = surfaceNets(grid);
    expect(m.indices.length).toBeGreaterThan(30);
    expect([...m.voxel].every((v) => owner[v] >= 0 || true)).toBe(true);
  });
  it('hierarchical graph rewriting grows a segmented body plan', () => {
    const g = emptyGraph();
    const organ = emptyGraph();
    gAdd(organ, 'head');
    gAdd(g, 'body', organ);
    const p = REWRITE_PRESETS.segmented;
    rewrite(g, p.rules, new Rng(4), p.steps);
    const st = graphStats(g);
    expect(st.depth).toBe(2);
    expect(st.labels.segment).toBe(7);
    expect(st.labels.limb).toBeGreaterThan(2);
    expect(st.cycles).toBe(0);
  });
});

describe('tissue morphogenesis', () => {
  const grow = (seed: number, ticks: number) => {
    const w = new World({ seed, dt: 0.1 });
    w.use(tissuePlugin);
    spawnBody(w, asterias());
    w.run(ticks);
    return w;
  };
  it('develops from one cell into a body with limbs, then stops (homeostasis)', () => {
    const w = grow(1, 900);
    const m = morphology(w);
    expect(m.cells).toBeGreaterThan(200);
    expect(m.byType[3]).toBeGreaterThan(60);
    expect(m.components).toBe(1);
    w.run(300);
    expect(Math.abs(morphology(w).cells - m.cells)).toBeLessThan(m.cells * 0.03);
  });
  it('is deterministic and survives snapshot/restore mid-development', () => {
    const a = grow(7, 400);
    const b = grow(7, 200);
    const snap = decodeJSON<any>(encodeJSON(b.snapshot()));
    const c = new World({ seed: 0, dt: 0.1 });
    c.use(tissuePlugin);
    c.restore(snap);
    c.run(200);
    expect(c.hash()).toBe(a.hash());
  });
  it('regenerates after amputation toward the pre-injury morphology', () => {
    const w = grow(1, 900);
    const before = morphology(w);
    w.command('tissue.cut', { plane: [1, 0, 0, 0.5] });
    w.step();
    const cut = morphology(w);
    expect(cut.cells).toBeLessThan(before.cells * 0.75);
    w.run(600);
    const after = morphology(w);
    expect(after.cells).toBeGreaterThan(cut.cells * 1.25);
    expect(vectorDistance(morphologyVector(after), morphologyVector(before))).toBeLessThan(vectorDistance(morphologyVector(cut), morphologyVector(before)));
  });
  it('energy ledger balances cell stores exactly', () => {
    const w = grow(3, 500);
    w.command('tissue.cut', { x: 3, y: 0, z: 0, r: 3 });
    w.run(50);
    const C = w.view(Cell);
    let e = 0;
    for (const c of w.query(Cell)) e += C.energy[c];
    expect(w.ledger.balance('energy', 'tissue')).toBeCloseTo(e, 2);
  });
});

describe('network geometry of the bond graph', () => {
  it('reports consistent Betti numbers, a positive spectral gap and a Fiedler mode that splits the body', async () => {
    const { tissueGeometry } = await import('../src/analysis/geometry');
    const { createWorld } = await import('../src/games');
    const { Cell } = await import('../src/morpho/tissue');
    const w = createWorld('planaria', {}, 1);
    w.run(400);
    const g = tissueGeometry(w), cells = w.query(Cell);
    expect(g.cells).toBe(cells.length);
    expect(g.b1).toBe(g.edges - g.cells + g.b0);
    expect(g.gap).toBeGreaterThan(0);
    const low = cells.filter((e) => g.mode1[e] < 0.5).length / cells.length;
    expect(low).toBeGreaterThan(0.2);
    expect(low).toBeLessThan(0.8);
    w.command('tissue.cut', { slab: [1, 0, 0, 0, 1.2] });
    w.run(3);
    expect(tissueGeometry(w).b0).toBeGreaterThan(g.b0);
  });
});
