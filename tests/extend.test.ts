import { describe, expect, it } from 'vitest';
import '../examples/tidepool';
import { analysisById } from '../src/analysis';
import { createWorld, forkWorld, gameById, worldFromSnapshot } from '../src/games';
import { decodeJSON, encodeJSON, finishRecording, metricById, replay, startRecording } from '../src/kernel';
import { clone } from '../src/kernel/ecs';
import { operatorType } from '../src/laws/operators';
import { runTask } from '../src/workers/tasks';
import { WorkerPool } from '../src/workers/pool';
import { asterias } from '../src/morpho/programs';

describe('extension example (docs/EXTENDING.md)', () => {
  it('registers a law, agent, metric, analysis and game through the public registries', () => {
    expect(operatorType('relax')?.provenance).toBe('fictional');
    expect(gameById('tidepool')).toBeTruthy();
    const w = createWorld('tidepool', {}, 3);
    const a0 = metricById('tidepool.algae')!.fn(w);
    w.run(300);
    expect(metricById('tidepool.fed')!.fn(w)).toBeGreaterThan(0);
    expect(metricById('tidepool.algae')!.fn(w)).toBeLessThan(a0);
    const r = analysisById('tidepool.inequality')!.run({ world: w, fork: () => forkWorld(w), series: {}, params: {} });
    expect(r.values[0].value).toBeGreaterThanOrEqual(0);
    expect(r.values[0].value).toBeLessThan(1);
  });
  it('new game is deterministic and survives save/load', () => {
    const a = createWorld('tidepool', {}, 3), b = createWorld('tidepool', {}, 3);
    a.run(120); b.run(60);
    const c = worldFromSnapshot(decodeJSON(encodeJSON(b.snapshot())));
    c.run(60);
    expect(c.hash()).toBe(a.hash());
  });
});

describe('recording', () => {
  it('can be verified repeatedly: packaging a recording does not stop it', () => {
    const w = createWorld('tidepool', {}, 2), cmd = gameById('tidepool')!.interventions[0].command;
    const init = startRecording(w);
    for (let round = 1; round <= 3; round++) {
      w.command(cmd.type, { ...cmd.payload, x: round * 3 });
      w.run(5);
      const rec = decodeJSON<any>(encodeJSON(finishRecording(w, init)));
      expect(rec.commands.length).toBe(round);
      expect(replay(worldFromSnapshot, rec).hash()).toBe(w.hash());
    }
  });
  it('clone deep-copies JSON-like values including typed arrays', () => {
    const a = { n: 1, s: 'x', arr: [1, { k: new Float32Array([1, 2]) }], nul: null };
    const b = clone(a);
    expect(b).toEqual(a);
    (b.arr[1] as any).k[0] = 9;
    expect((a.arr[1] as any).k[0]).toBe(1);
  });
});

describe('worker tasks', () => {
  it('response task measures a counterfactual without touching the source snapshot', () => {
    const w = createWorld('tidepool', {}, 1);
    w.run(50);
    const snap = w.snapshot(), h = w.hash();
    const r = runTask('response', { snapshot: snap, command: gameById('tidepool')!.interventions[0].command, metric: 'tidepool.algae', horizon: 100, every: 5 });
    expect(r.peak).not.toBe(0);
    expect(r.baseline.length).toBe(r.perturbed.length);
    expect(w.hash()).toBe(h);
  });
  it('pool falls back inline where Worker is unavailable and preserves order in map', async () => {
    const pool = new WorkerPool();
    expect(pool.mode).toBe('inline');
    const progs = [asterias(), asterias({ body: 0.5, limb: 1e9, spacing: -1 })];
    const out = await pool.map(progs, (chunk) => pool.run('evaluate', { programs: chunk, seed: 1, objective: 'limbs', ticks: 250 }));
    expect(out.length).toBe(2);
    expect(out[0].fitness).toBeGreaterThan(out[1].fitness);
  });
});
