import { describe, expect, it } from 'vitest';
import { decodeJSON, encodeJSON, finishRecording, metricById, replay, startRecording } from '../src/kernel';
import { allGames, zoneSpectrum, createWorld, evaluateProgram, forkWorld, gameById, mutateProgram, PROGRAM_PRESETS, worldFromSnapshot } from '../src/games';
import { analyses, analysisById, hankelDMD, symmetricEigen, fieldTopology, orderParameter, powerSpectrum, radialSpectrum, response } from '../src/analysis';
import { Rng } from '../src/kernel';
import { divergences, normalise, sinkhornDistance } from '../src/analysis/transport';
import '../src/analysis/geometry';
import { sitePercolation, bondPercolation } from '../src/analysis/percolation';
import { nonNormality, fitLinearMap } from '../src/analysis/pseudo';
import { hodge, betti1, phaseComplex } from '../src/analysis/hodge';
import { Organism } from '../src/alife';
import { FieldSet } from '../src/laws';

describe('every registered game', () => {
  for (const g of allGames()) {
    it(`${g.id}: runs, snapshots through JSON, and continues deterministically`, () => {
      const a = createWorld(g.id, {}, 5);
      a.run(120);
      const snap = decodeJSON<any>(encodeJSON(a.snapshot()));
      const b = worldFromSnapshot(snap);
      expect(b.hash()).toBe(a.hash());
      a.run(60);
      b.run(60);
      expect(b.hash()).toBe(a.hash());
      for (const m of g.metrics) expect(Number.isFinite(metricById(m)!.fn(a))).toBe(true);
    });
    it(`${g.id}: interventions replay exactly`, () => {
      const w = createWorld(g.id, {}, 9);
      w.run(40);
      const init = startRecording(w);
      w.run(20);
      for (const iv of g.interventions) { w.command(iv.command.type, iv.command.payload); w.run(15); }
      const rec = decodeJSON<any>(encodeJSON(finishRecording(w, init)));
      expect(replay(worldFromSnapshot, rec).hash()).toBe(rec.endHash);
    });
  }
  it('presets are valid configs', () => {
    for (const g of allGames()) for (const k in g.presets ?? {}) createWorld(g.id, g.presets![k], 2).run(5);
  });
});

describe('aquatic ecosystem', () => {
  it('conserves ledger-tracked organism energy and evolves past the founders', () => {
    const w = createWorld('aquatic', {}, 3);
    w.run(1500);
    const O = w.view(Organism);
    let e = 0, gen = 0;
    for (const o of w.query(Organism)) { e += O.energy[o]; gen = Math.max(gen, O.gen[o]); }
    expect(w.query(Organism).length).toBeGreaterThan(20);
    expect(gen).toBeGreaterThan(3);
    expect(Math.abs(w.ledger.balance('energy', 'organisms') - e)).toBeLessThan(0.02 * e + 0.5);
  }, 30000);
});

describe('resonance puzzle', () => {
  const carve = (w: any, x0: number, x1: number, r: number) => { for (let x = x0; x <= x1; x += 0.5) w.command('resonance.carve', { x, y: 0, radius: r }); };
  it('a thin thread fails, a wide channel solves, the budget is enforced', () => {
    const thin = createWorld('resonance', { level: 0 }, 1), wide = createWorld('resonance', { level: 0 }, 1), greedy = createWorld('resonance', { level: 0 }, 1);
    carve(thin, -5, 5, 0.6); carve(wide, -5, 5, 2.4); carve(greedy, -5, 5, 6);
    thin.run(700); wide.run(700); greedy.run(2);
    expect(thin.res<any>('resonance').solved).toBe(false);
    expect(wide.res<any>('resonance').solved).toBe(true);
    expect(greedy.res<any>('resonance').used).toBeLessThanOrEqual(48);
  });
});

describe('immune world', () => {
  it('the innate response clears a mild infection; without leukocytes it spreads', () => {
    const a = createWorld('immune', { pathogens: 8 }, 2);
    const b = createWorld('immune', { pathogens: 8, leukocytes: 0, recruitment: 0 }, 2);
    a.run(2500); b.run(2500);
    expect(metricById('immune.pathogens')!.fn(b)).toBeGreaterThan(200);
    expect(metricById('immune.pathogens')!.fn(a)).toBeLessThan(metricById('immune.pathogens')!.fn(b) / 4);
  });
});

describe('developmental programs as genomes', () => {
  it('presets develop into measurably different bodies', () => {
    const e = (k: string) => evaluateProgram(PROGRAM_PRESETS[k].make(), 1, 'limbs', 700);
    const medusa = e('medusa'), morula = e('morula'), urchin = e('urchin');
    expect(morula.fitness).toBe(0);
    expect(medusa.fitness).toBeGreaterThan(0.3);
    expect(urchin.info!.cells).toBeGreaterThan(medusa.info!.cells);
  });
  it('mutation is deterministic and yields viable variants', () => {
    const rng = new Rng(3);
    let p = PROGRAM_PRESETS.asterias.make();
    for (let i = 0; i < 5; i++) p = mutateProgram(p, rng);
    expect(evaluateProgram(decodeJSON(encodeJSON(p)), 1, 'compact', 300).behavior.every(Number.isFinite)).toBe(true);
  });
});

describe('analysis plugins', () => {
  it('power spectrum finds a known frequency', () => {
    const v = Array.from({ length: 256 }, (_, i) => 3 + Math.sin(2 * Math.PI * 0.8 * i * 0.1) + 0.2 * Math.sin(2 * Math.PI * 2.1 * i * 0.1));
    const p = powerSpectrum(v, 0.1);
    expect(p.peakFreq).toBeCloseTo(0.8, 1);
  });
  it('radial spectrum finds a known wavelength', () => {
    const f = new Float32Array(64 * 64);
    for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) f[j * 64 + i] = Math.sin((2 * Math.PI * i) / 8);
    expect(radialSpectrum(f, 64, 64).peakWavelength).toBeCloseTo(8);
  });
  it('field topology counts islands and holes', () => {
    const w = 12, f = new Float32Array(w * w);
    const set = (i: number, j: number) => (f[j * w + i] = 1);
    for (let i = 1; i <= 5; i++) for (let j = 1; j <= 5; j++) if (i === 1 || i === 5 || j === 1 || j === 5) set(i, j); // ring: 1 island, 1 hole
    set(8, 8); set(9, 8); // bar
    set(10, 2); // dot
    expect(fieldTopology(f, w, w, 0.5)).toMatchObject({ b0: 3, b1: 1 });
  });
  it('order parameter', () => {
    expect(orderParameter([1, 1, 1]).r).toBeCloseTo(1);
    expect(orderParameter([0, Math.PI]).r).toBeCloseTo(0);
  });
  it('response function: amputation response peaks at the cut and recovers; baseline twin is untouched', () => {
    const w = createWorld('morpho', {}, 1);
    w.run(800);
    const h = w.hash();
    const m = metricById('tissue.cells')!;
    const r = response(() => forkWorld(w), { type: 'tissue.cut', payload: { plane: [1, 0, 0, 2] } }, (x) => m.fn(x), 500, 10);
    expect(w.hash()).toBe(h);
    expect(r.peak).toBeLessThan(-40);
    expect(r.peakTime).toBeLessThan(2);
    expect(Math.abs(r.residual)).toBeLessThan(Math.abs(r.peak) * 0.6);
    expect(Math.max(...r.baseline) - Math.min(...r.baseline)).toBeLessThan(10);
  });
  it('registered analyses run on every game without throwing', { timeout: 20000 }, () => {
    for (const g of allGames()) {
      const w = createWorld(g.id, {}, 1);
      w.run(30);
      const fs = w.tryRes<FieldSet>('fields');
      for (const a of analyses(w)) {
        const r = a.run({ world: w, fork: () => forkWorld(w), series: {}, params: { field: fs?.names()[0], metric: g.metrics[0], command: g.interventions[0].command, horizon: 20 } });
        expect(Array.isArray(r.values)).toBe(true);
        for (const v of r.values) expect(Number.isNaN(v.value)).toBe(false);
      }
    }
    expect(analysisById('flows')).toBeDefined();
    expect(gameById('morpho')).toBeDefined();
  });
});

describe('bursts: critical resonant bridge ignition', () => {
  const run = (cfg: any) => { const w = createWorld('bursts', cfg, 1); w.run(4000); return w.res<any>('bursts'); };
  it('two modules ignite the gateway only when their phases align at the mouth', { timeout: 30000 }, () => {
    const s = run({});
    expect(s.large).toBeGreaterThanOrEqual(3);
    expect(Math.max(...s.bursts.map((b: any) => b.size))).toBeLessThanOrEqual(1);
    const atBursts = s.largeAlign / s.large;
    expect(atBursts).toBeGreaterThan(0.85);
    expect(atBursts).toBeGreaterThan(s.alignSum / s.ticks + 0.2);
  });
  it('one module alone, or a gateway far from threshold, never ignites', { timeout: 30000 }, () => {
    expect(run({ modules: [{ x: -15, y: 12, r: 6, hole: 0, omega: 1 }], bridge: 2 }).large).toBe(0);
    expect(run({ margin: 0.5 }).large).toBe(0);
  });
  it('modules of different shape have different Laplacian spectra', () => {
    const w = createWorld('bursts', {}, 1), fs = w.res<any>('fields');
    const a = zoneSpectrum(fs, 10, 6), b = zoneSpectrum(fs, 11, 6);
    expect(a.values[0]).toBeCloseTo(0, 6);
    expect(a.values[1]).toBeGreaterThan(0);
    expect(Math.abs(a.values[1] - b.values[1])).toBeGreaterThan(0.01);
  });
});

describe('spectral tools', () => {
  it('Hankel DMD recovers the frequency and decay rate of a damped oscillation plus a steady tone', () => {
    const dt = 0.1, v = Array.from({ length: 400 }, (_, i) => Math.exp(-0.05 * i * dt) * Math.cos(2 * Math.PI * 0.7 * i * dt) + 0.5 * Math.sin(2 * Math.PI * 1.9 * i * dt + 0.3));
    const r = hankelDMD(v, dt, 5); // two conjugate pairs plus the constant left by mean removal
    expect(r.error).toBeLessThan(1e-4);
    const near = (f: number) => r.modes.reduce((a, m) => (Math.abs(m.freq - f) < Math.abs(a.freq - f) ? m : a));
    expect(near(0.7).freq).toBeCloseTo(0.7, 4);
    expect(near(0.7).growth).toBeCloseTo(-0.05, 4);
    expect(near(1.9).freq).toBeCloseTo(1.9, 4);
    expect(near(1.9).growth).toBeCloseTo(0, 4);
  });
  it('symmetricEigen gives the path-graph Laplacian spectrum 2 − 2cos(kπ/n)', () => {
    const n = 7, L = new Float64Array(n * n);
    for (let i = 0; i + 1 < n; i++) { L[i * n + i]++; L[(i + 1) * n + i + 1]++; L[i * n + i + 1]--; L[(i + 1) * n + i]--; }
    const e = symmetricEigen(L, n, true);
    e.values.forEach((x, k) => expect(x).toBeCloseTo(2 - 2 * Math.cos((k * Math.PI) / n), 8));
    expect(Math.abs(e.vectors[0][0])).toBeCloseTo(1 / Math.sqrt(n), 8);
  });
});

describe('transport and divergence', () => {
  const blob = (cx: number, cy: number) => { const n = 32, v = new Float64Array(n * n); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) v[y * n + x] = Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 8); return normalise(v, n, n, 0.5); };
  it('Sinkhorn distance between a blob and its translate is the shift, in world units', () => {
    const a = blob(10, 16);
    expect(sinkhornDistance(a, a)).toBeLessThan(1e-3);
    expect(sinkhornDistance(a, blob(18, 16))).toBeCloseTo(4, 0);
    expect(Math.abs(sinkhornDistance(a, blob(18, 16)) - 4)).toBeLessThan(0.3);
    expect(Math.abs(sinkhornDistance(a, blob(13, 20)) - 2.5)).toBeLessThan(0.3);
  });
  it('divergences: zero on identical densities, one bit of JS and π of Fisher–Rao on disjoint ones', () => {
    const p = [0.5, 0.5, 0, 0], q = [0, 0, 0.5, 0.5];
    expect(divergences(p, p)).toEqual({ kl: 0, js: 0, fisherRao: 0 });
    expect(divergences(p, q).js).toBeCloseTo(1, 10);
    expect(divergences(p, q).fisherRao).toBeCloseTo(Math.PI, 10);
    expect(divergences([0.5, 0.5], [0.25, 0.75]).kl).toBeCloseTo(0.5 * Math.log2(2) + 0.5 * Math.log2(2 / 3), 10);
  });
});

describe('percolation', () => {
  it('an uncorrelated random field first spans near the square-lattice site threshold 0.593', () => {
    const n = 96, rng = new Rng(7);
    let sum = 0;
    for (let t = 0; t < 6; t++) sum += sitePercolation(Float64Array.from({ length: n * n }, () => rng.next()), n, n).spanning;
    expect(Math.abs(sum / 6 - 0.593)).toBeLessThan(0.03);
  });
  it('a smooth gradient spans as soon as one row is full, far below the random threshold', () => {
    const n = 32, r = sitePercolation(Float64Array.from({ length: n * n }, (_, k) => Math.floor(k / n)), n, n);
    expect(r.spanning).toBeCloseTo(1 / n, 6);
  });
  it('bond percolation on a square lattice falls apart near one half', () => {
    const n = 40, ea: number[] = [], eb: number[] = [];
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { if (x + 1 < n) { ea.push(y * n + x); eb.push(y * n + x + 1); } if (y + 1 < n) { ea.push(y * n + x); eb.push((y + 1) * n + x); } }
    const r = bondPercolation(n * n, ea, eb, 12, 40);
    expect(Math.abs(r.pc - 0.5)).toBeLessThan(0.06);
    expect(r.largest[r.largest.length - 1]).toBe(1);
  });
});

describe('pseudospectra', () => {
  it('a normal matrix has no transient growth and pseudospectral radius ρ + ε', () => {
    const r = nonNormality([0.9, 0, 0, 0.5], 2);
    expect(r.spectralRadius).toBeCloseTo(0.9, 6);
    expect(r.departure).toBeCloseTo(0, 6);
    expect(r.peakGrowth).toBe(1);
    r.eps.forEach((e, i) => expect(r.radius[i]).toBeCloseTo(0.9 + e, 3));
  });
  it('a non-normal stable matrix amplifies before it decays, and its pseudospectra reach past the unit circle', () => {
    const A = [0.9, 5, 0, 0.8], r = nonNormality(A, 2);
    expect(r.spectralRadius).toBeCloseTo(0.9, 6);
    expect(r.peakGrowth).toBeGreaterThan(10);
    expect(r.peakStep).toBeGreaterThan(1);
    expect(r.departure).toBeGreaterThan(0.9);
    expect(r.radius[0]).toBeGreaterThan(1);
    expect(r.kreiss).toBeGreaterThan(1);
    expect(r.kreiss).toBeLessThanOrEqual(r.peakGrowth + 1e-6);
    expect(r.powers[r.powers.length - 1]).toBeLessThan(r.peakGrowth);
  });
  it('recovers a known linear map from its trajectories', () => {
    const x = [1, 0.3], a: number[] = [], b: number[] = [];
    for (let t = 0; t < 300; t++) { a.push(x[0]); b.push(x[1]); const c = Math.cos(0.3), s = Math.sin(0.3); [x[0], x[1]] = [0.995 * (c * x[0] - s * x[1]), 0.995 * (s * x[0] + c * x[1])]; }
    const fit = fitLinearMap([a, b])!, r = nonNormality(fit.A, fit.n);
    expect(fit.error).toBeLessThan(0.02);
    expect(r.spectralRadius).toBeCloseTo(0.995, 2);
    expect(Math.abs(Math.atan2(r.eigenvalues[0].im, r.eigenvalues[0].re))).toBeCloseTo(0.3, 2);
  });
});

describe('Hodge decomposition', () => {
  // a 3×3 ring of 8 vertices around a missing centre, plus one filled square attached
  const ring = () => {
    const pts = [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [0, 1]];
    return { nV: 8, ea: pts.map((_, i) => i), eb: pts.map((_, i) => (i + 1) % 8), faces: [] as any[] };
  };
  it('a potential difference is all gradient; a flow around a hole is all harmonic; around a face all curl', () => {
    const K = ring(), phi = [0, 1, 4, 2, 7, 3, 5, 1];
    const g = hodge(K, K.ea.map((a, e) => phi[K.eb[e]] - phi[a]));
    expect(g.energy.gradient / g.energy.total).toBeCloseTo(1, 8);
    const h = hodge(K, K.ea.map(() => 1));
    expect(h.energy.harmonic / h.energy.total).toBeCloseTo(1, 8);
    expect(betti1(K)).toBe(1);
    const filled = { ...K, faces: [{ e: [0, 1, 2, 3, 4, 5, 6, 7], s: [1, 1, 1, 1, 1, 1, 1, 1] }] };
    const c = hodge(filled, K.ea.map(() => 1));
    expect(c.energy.curl / c.energy.total).toBeCloseTo(1, 8);
    expect(betti1(filled)).toBe(0);
  });
  it('twisting the ring module in Bursts creates harmonic phase flow that persists, with no vortices', { timeout: 20000 }, () => {
    const w = createWorld('bursts', {}, 1);
    w.run(300);
    const fs = w.res<FieldSet>('fields');
    const before = (() => { const { K, flow } = phaseComplex(fs); return hodge(K, flow).energy; })();
    expect(before.harmonic / before.total).toBeLessThan(0.05);
    w.command('bursts.twist', { winding: 1 });
    w.run(1500);
    const { K, flow } = phaseComplex(fs), r = hodge(K, flow);
    expect(betti1(K)).toBe(1);
    expect(r.energy.harmonic / r.energy.total).toBeGreaterThan(0.5);
    expect([...r.circulation].filter((c) => Math.abs(c) > Math.PI).length).toBe(0);
  });
});
