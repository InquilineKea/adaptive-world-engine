import { describe, expect, it } from 'vitest';
import { createCppn } from '../src/alife/cppn';
import { bioelectricPlugin, ghkFlux, ghkVoltage, gjOpen, Ion, IONIC_ANIMAL, nernst, pumpNaK, thermalVoltage } from '../src/bio';
import { axisReport, createWorld, gameById, pieceReport, worldFromSnapshot, xenoReport } from '../src/games';
import { World } from '../src/kernel';
import { Transform } from '../src/kernel/hierarchy';
import { Body, bondNearby, Cell, cellInputs, cellOutputs, CellType, DEFAULT_PARAMS, IonicParams, spawnCell, tissuePlugin } from '../src/morpho';

const type = (perm?: [number, number, number]): CellType => ({ name: 'c', color: '#fff', secrete: [0, 0, 0], vClamp: -1, divisible: false, trail: -1, spawn: -1, adhesion: 1, perm });
/** n cells in a row, bonded, with the given fates; no development. */
function row(io: IonicParams, types: CellType[], fates: number[], params: any = {}): { w: World; ids: number[] } {
  const w = new World({ seed: 1, dt: 0.1 });
  w.use(tissuePlugin); w.use(bioelectricPlugin);
  const body = w.spawn();
  w.add(body, Transform, {});
  w.add(body, Body, { program: { name: 't', cppn: createCppn(cellInputs(types.length), cellOutputs(types.length)), types, params: { ...DEFAULT_PARAMS, upkeep: 0, uptake: 0, divideProb: 0, dieProb: 0, switchProb: 0, diffusion: [0, 0, 0], decay: [0, 0, 0], leak: [0, 0, 0], ...params, ionic: io } }, rev: 0, born: 0 });
  const ids = fates.map((f, i) => spawnCell(w, body, i, 0, 0, { type: f, v: 0.5, m1: 1 }));
  bondNearby(w, ids, 1.2);
  return { w, ids };
}
const noDrift = { ...IONIC_ANIMAL, ionAccel: 0 };

describe('ionic bioelectricity (BETSE-derived physics)', () => {
  it('a membrane permeable to one ion rests at its Nernst potential', () => {
    const { w, ids } = row({ ...noDrift, alphaNaK: 0, Dm: [0, 1e-17, 0] }, [type()], [0]);
    w.run(600);
    expect(w.view(Ion).vm[ids[0]]).toBeCloseTo(nernst(1, 5, 139, 310), 2);
    expect(nernst(1, 5, 139, 310)).toBeCloseTo(-88.82, 1);
  });
  it('with Na, K and Cl permeabilities it rests at the Goldman-Hodgkin-Katz voltage', () => {
    const { w, ids } = row({ ...noDrift, alphaNaK: 0 }, [type()], [0]);
    w.run(600);
    expect(w.view(Ion).vm[ids[0]]).toBeCloseTo(ghkVoltage(IONIC_ANIMAL.Dm, IONIC_ANIMAL.env, IONIC_ANIMAL.cell, 310), 2);
  });
  it('GHK flux vanishes at the Nernst potential and reduces to Fick diffusion at 0 V', () => {
    const Vt = thermalVoltage(310);
    expect(Math.abs(ghkFlux(5, 139, 1e-9, 1, nernst(1, 5, 139, 310) / Vt))).toBeLessThan(1e-18);
    expect(ghkFlux(5, 139, 1e-9, 1, 0)).toBeCloseTo(-1e-9 * (139 - 5), 12);
    expect(ghkFlux(5, 139, 1e-9, 1, 1e-8)).toBeCloseTo(ghkFlux(5, 139, 1e-9, 1, 0), 12);
  });
  it('the Na/K-ATPase exports Na+, is electrogenic, and stalls when ATP hydrolysis cannot pay for it', () => {
    expect(pumpNaK(12, 145, 139, 5, -0.07, 310, 1e-7)).toBeLessThan(0);
    // at an absurdly hyperpolarised membrane the reaction runs backwards
    expect(pumpNaK(12, 145, 139, 5, -0.5, 310, 1e-7)).toBeGreaterThan(0);
    const on = row(noDrift, [type()], [0]), off = row({ ...noDrift, alphaNaK: 0 }, [type()], [0]);
    on.w.run(600); off.w.run(600);
    const dV = on.w.view(Ion).vm[on.ids[0]] - off.w.view(Ion).vm[off.ids[0]];
    expect(dV).toBeLessThan(-3);
    // blocking the pump (ouabain) removes exactly that component
    on.w.command('bio.set', { key: 'pumpBlock', value: 1 });
    on.w.run(600);
    expect(on.w.view(Ion).vm[on.ids[0]]).toBeCloseTo(off.w.view(Ion).vm[off.ids[0]], 1);
  });
  it('raising bath K+ depolarises the cell', () => {
    const { w, ids } = row(noDrift, [type()], [0]);
    w.run(300);
    const v0 = w.view(Ion).vm[ids[0]];
    w.command('bio.set', { key: 'env', value: [145, 40, 115] });
    w.run(300);
    expect(w.view(Ion).vm[ids[0]]).toBeGreaterThan(v0 + 20);
  });
  it('with ion drift on, concentrations settle to a pump-leak steady state', () => {
    const { w, ids } = row({ ...IONIC_ANIMAL, ionAccel: 500 }, [type()], [0]);
    w.run(4000);
    const I = w.view(Ion), e = ids[0];
    const a = [I.vm[e], I.na[e], I.k[e]];
    w.run(2000);
    expect(I.vm[e]).toBeCloseTo(a[0], 1);
    expect(I.na[e]).toBeCloseTo(a[1], 1);
    expect(I.vm[e]).toBeLessThan(-50);
    expect(I.k[e]).toBeGreaterThan(100);
  });
  it('gap junctions are fully open at zero trans-junctional voltage and close to the minimum beyond threshold', () => {
    expect(gjOpen(0, 40, 10, 0.1)).toBeCloseTo(1, 6);
    expect(gjOpen(200, 40, 10, 0.1)).toBeCloseTo(0.1, 3);
    expect(gjOpen(-30, 40, 10, 0.1)).toBeCloseTo(gjOpen(30, 40, 10, 0.1), 9);
  });
  it('gap junctions pull neighbours toward a common voltage; blocking them lets cells differ', () => {
    const types = [type(), type([30, 1, 1])];
    const open = row({ ...noDrift, gjSurface: 5e-6 }, types, [0, 1]), shut = row({ ...noDrift, gjSurface: 5e-6 }, types, [0, 1]);
    shut.w.command('bio.set', { key: 'gjBlock', value: 1 });
    open.w.run(600); shut.w.run(600);
    const d = (r: typeof open) => Math.abs(r.w.view(Ion).vm[r.ids[0]] - r.w.view(Ion).vm[r.ids[1]]);
    expect(d(shut)).toBeGreaterThan(40);
    expect(d(open)).toBeLessThan(d(shut) * 0.5);
  });
  it('a charged morphogen distributes across a junction by the Boltzmann factor', () => {
    const { w, ids } = row({ ...noDrift, gjSurface: 2e-8, charge: [0, 1, 0] }, [type(), type([6, 1, 1])], [0, 1], { diffusion: [0, 1, 0] });
    w.run(3000);
    const I = w.view(Ion), C = w.view(Cell);
    const dV = I.vm[ids[0]] - I.vm[ids[1]];
    expect(Math.abs(dV)).toBeGreaterThan(5);
    expect(C.m1[ids[0]] / C.m1[ids[1]]).toBeCloseTo(Math.exp(-dV / thermalVoltage(310)), 2);
    // and it is conserved
    expect(C.m1[ids[0]] + C.m1[ids[1]]).toBeCloseTo(2, 3);
  });
});

describe('planarian', () => {
  const grown = (seed = 1) => { const w = createWorld('planaria', {}, seed); w.run(1500); return w; };
  const cut = (w: World, id: string) => { const c = gameById('planaria')!.interventions.find((i) => i.id === id)!.command; w.command(c.type, c.payload); };
  it('a trunk piece develops one head at the depolarised end and a tail at the other', () => {
    const w = grown();
    const a = axisReport(w);
    expect(a.heads).toBe(1);
    expect(a.tails).toBe(1);
    expect(a.headX[0]).toBeLessThan(-8);
    expect(a.tailX[0]).toBeGreaterThan(8);
  });
  it('cut in half, each piece regrows the missing end with the original polarity', () => {
    const w = grown();
    cut(w, 'bisect');
    w.run(2000);
    const p = pieceReport(w);
    expect(p.length).toBe(2);
    for (const piece of p) {
      expect(piece.heads.length).toBeGreaterThanOrEqual(1);
      expect(piece.tails.length).toBeGreaterThanOrEqual(1);
      expect(Math.min(...piece.heads)).toBeLessThan(Math.max(...piece.tails));
    }
  }, 30000);
  it('a trunk regenerating under gap-junction block grows a head at both ends and no tail', () => {
    const w = grown();
    cut(w, 'both-ends'); cut(w, 'octanol');
    w.run(2500);
    const [p] = pieceReport(w);
    expect(p.tails.length).toBe(0);
    expect(Math.min(...p.heads)).toBeLessThan(-5);
    expect(Math.max(...p.heads)).toBeGreaterThan(5);
    // control: the same cut in plain water
    const c = grown();
    cut(c, 'both-ends');
    c.run(2500);
    const [q] = pieceReport(c);
    expect(q.heads.length).toBe(1);
    expect(q.tails.length).toBeGreaterThanOrEqual(1);
  }, 40000);
  it('a two-headed worm stays two-headed when both heads are cut off in plain water, twice', () => {
    const w = grown();
    cut(w, 'both-ends'); cut(w, 'octanol');
    w.run(3000);
    for (let k = 0; k < 2; k++) {
      cut(w, 'both-heads');
      w.run(300);
      expect(axisReport(w).heads).toBe(0);
      w.run(2700);
      const p = pieceReport(w).reduce((a, b) => (b.cells > a.cells ? b : a));
      expect(Math.min(...p.heads)).toBeLessThan(-3);
      expect(Math.max(...p.heads)).toBeGreaterThan(3);
      expect(p.tails.length).toBe(0);
    }
  }, 60000);
  it('is deterministic and survives a snapshot round trip', () => {
    const a = createWorld('planaria', {}, 3), b = createWorld('planaria', {}, 3);
    a.run(150); b.run(150);
    expect(a.hash()).toBe(b.hash());
    const c = worldFromSnapshot(a.snapshot());
    a.run(100); c.run(100);
    expect(c.hash()).toBe(a.hash());
  });
});

describe('xenobots', () => {
  it('swimmers pile loose cells into offspring, and stop when their cilia are removed', () => {
    const w = createWorld('xenobots', {}, 1);
    const still = createWorld('xenobots', {}, 1);
    still.command('tissue.ablate', { type: 2 });
    w.run(3000); still.run(3000);
    const r = xenoReport(w);
    expect(r.offspring).toBeGreaterThanOrEqual(1);
    expect(r.bots).toBe(3 + r.offspring);
    expect(r.loose).toBeLessThan(420);
    expect(xenoReport(still).offspring).toBe(0);
  }, 60000);
  it('is deterministic', () => {
    const a = createWorld('xenobots', {}, 2), b = createWorld('xenobots', {}, 2);
    a.run(200); b.run(200);
    expect(a.hash()).toBe(b.hash());
  });
});

describe('slicing cuts keep both pieces', () => {
  it('a sliced xenobot becomes two swimmers, the loose-cell pool is untouched, and the run stays deterministic', () => {
    const w = createWorld('xenobots', {}, 1);
    w.run(200);
    const before = xenoReport(w);
    w.command('tissue.cut', { slab: [1, 0, 0, 11, 12.4] });
    w.run(5);
    const after = xenoReport(w);
    expect(after.bots).toBe(before.bots + 1);
    expect(after.loose).toBe(before.loose);
    const twin = worldFromSnapshot(w.snapshot());
    w.run(300); twin.run(300);
    expect(twin.hash()).toBe(w.hash());
    expect(xenoReport(w).bots).toBeGreaterThanOrEqual(after.bots);
  });
});
