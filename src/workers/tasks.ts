import { response, ResponseResult } from '../analysis';
import { Evaluation } from '../alife/evolve';
import { Transform } from '../kernel/hierarchy';
import { metricById } from '../kernel/tracker';
import { Snapshot } from '../kernel/world';
import { develop, evaluateProgram, worldFromSnapshot, xenoDomain, XenoConfig, XenoDesign } from '../games';
import { Cell, DevProgram, Morphology } from '../morpho/tissue';
import { Mesh, splatPoints, surfaceNets } from '../morpho/sdf';

/**
 * Expensive computations, written as pure functions of plain data so the same code runs inside
 * a Web Worker (see pool.ts) or inline when workers are unavailable (tests, Node, old browsers).
 * To add a task: add an entry to TASKS; its argument and result types flow through `runTask`.
 */
export interface Phenotype { x: Float32Array; y: Float32Array; z: Float32Array; type: Uint8Array; m: Morphology; colors: string[] }

export const TASKS = {
  /** score developmental programs under an objective (evolution) */
  evaluate(a: { programs: DevProgram[]; seed: number; objective: string; ticks: number }): Evaluation[] {
    return a.programs.map((p) => {
      try { return evaluateProgram(p, a.seed, a.objective, a.ticks); } catch { return { fitness: 0, behavior: [0, 0, 0] }; }
    });
  },
  /** score xenobot body designs by the offspring they assemble (design search) */
  xenoEvaluate(a: { designs: XenoDesign[]; seed: number; ticks: number; config: Partial<XenoConfig> }): Evaluation[] {
    const d = xenoDomain(a.ticks, a.config);
    return a.designs.map((g) => d.evaluate(g, a.seed) as Evaluation);
  },
  /** grow a program and return its cells (breeding thumbnails) */
  develop(a: { program: DevProgram; seed: number; ticks: number }): Phenotype {
    const { world, m } = develop(a.program, a.seed, a.ticks);
    const cells = world.query(Cell, Transform), T = world.view(Transform), C = world.view(Cell);
    const out: Phenotype = { x: new Float32Array(cells.length), y: new Float32Array(cells.length), z: new Float32Array(cells.length), type: new Uint8Array(cells.length), m, colors: a.program.types.map((t) => t.color) };
    cells.forEach((e, i) => { out.x[i] = T.x[e]; out.y[i] = T.y[e]; out.z[i] = T.z[e]; out.type[i] = C.type[e]; });
    return out;
  },
  /** counterfactual: fork a snapshot twice, apply a command to one twin, compare a metric */
  response(a: { snapshot: Snapshot; command: { type: string; payload: any }; metric: string; horizon: number; every: number }): ResponseResult {
    const m = metricById(a.metric);
    if (!m) throw new Error(`unknown metric ${a.metric}`);
    return response(() => worldFromSnapshot(a.snapshot), a.command, (w) => m.fn(w), a.horizon, a.every);
  },
  /** run a snapshot forward and record metrics (background experiments / parameter sweeps) */
  rollout(a: { snapshot: Snapshot; ticks: number; every: number; metrics: string[]; commands?: { at: number; type: string; payload: any }[] }): { t: number[]; series: Record<string, number[]>; endHash: string } {
    const w = worldFromSnapshot(a.snapshot);
    const t: number[] = [], series: Record<string, number[]> = Object.fromEntries(a.metrics.map((id) => [id, []]));
    for (const c of a.commands ?? []) w.schedule(w.tick + c.at, c.type, c.payload);
    for (let i = 0; i <= a.ticks; i += a.every) {
      t.push(w.tick);
      for (const id of a.metrics) series[id].push(metricById(id)?.fn(w) ?? NaN);
      w.run(a.every);
    }
    return { t, series, endHash: w.hash() };
  },
  /** implicit skin of a point cloud: metaball density -> surface nets */
  skin(a: { x: Float32Array; y: Float32Array; z: Float32Array; radius: number; voxel: number }): { mesh: Mesh; owner: Int32Array } {
    const { grid, owner } = splatPoints(a.x.length, a.x, a.y, a.z, null, a.radius, a.voxel);
    return { mesh: surfaceNets(grid), owner };
  },
};
export type TaskName = keyof typeof TASKS;
export type TaskArg<K extends TaskName> = Parameters<(typeof TASKS)[K]>[0];
export type TaskResult<K extends TaskName> = ReturnType<(typeof TASKS)[K]>;
export const runTask = <K extends TaskName>(name: K, arg: TaskArg<K>): TaskResult<K> => (TASKS[name] as any)(arg);
