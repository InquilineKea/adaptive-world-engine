import type { World } from './world';

/** A named scalar observable computed from world state. */
export interface Metric {
  id: string;
  label: string;
  unit?: string;
  /** restrict to worlds having this plugin id */
  plugin?: string;
  fn(world: World): number;
}
const metrics = new Map<string, Metric>();
export function registerMetric(m: Metric): Metric {
  metrics.set(m.id, m);
  return m;
}
export function metricById(id: string): Metric | undefined {
  return metrics.get(id);
}
export function metricsFor(world: World): Metric[] {
  return [...metrics.values()].filter((m) => !m.plugin || world.plugins.includes(m.plugin));
}

export interface Series {
  t: number[];
  v: number[];
}
export interface RunRecord {
  id: string;
  name: string;
  game: string;
  seed: number;
  config: any;
  startTick: number;
  endTick: number;
  startHash: string;
  endHash?: string;
  notes: string;
  interventions: { tick: number; type: string; payload: any }[];
  series: Record<string, Series>;
  summary: Record<string, number>;
}

/** Numerical experiment log: every run keeps its seed, config, interventions and measured series. */
export class Tracker {
  runs: RunRecord[] = [];
  private counter = 0;

  start(world: World, name: string, notes = ''): RunRecord {
    const run: RunRecord = {
      id: `run-${++this.counter}-${world.hash().slice(0, 6)}`,
      name,
      game: world.meta.game,
      seed: world.seed,
      config: structuredClone(world.meta.config),
      startTick: world.tick,
      endTick: world.tick,
      startHash: world.hash(),
      notes,
      interventions: [],
      series: {},
      summary: {},
    };
    this.runs.push(run);
    return run;
  }

  sample(run: RunRecord, world: World, metricIds: string[]): void {
    for (const id of metricIds) {
      const m = metrics.get(id);
      if (!m) continue;
      const s = (run.series[id] ??= { t: [], v: [] });
      s.t.push(world.tick);
      s.v.push(m.fn(world));
    }
    run.endTick = world.tick;
  }

  finish(run: RunRecord, world: World): void {
    run.endTick = world.tick;
    run.endHash = world.hash();
    for (const id in run.series) {
      const v = run.series[id].v;
      if (!v.length) continue;
      let sum = 0;
      for (const x of v) sum += x;
      run.summary[id + '.mean'] = sum / v.length;
      run.summary[id + '.final'] = v[v.length - 1];
    }
  }

  add(run: RunRecord): void {
    this.runs.push(run);
  }
  remove(id: string): void {
    this.runs = this.runs.filter((r) => r.id !== id);
  }

  toCSV(run: RunRecord): string {
    const ids = Object.keys(run.series);
    if (!ids.length) return '';
    const n = Math.max(...ids.map((i) => run.series[i].t.length));
    const rows = ['tick,' + ids.join(',')];
    for (let i = 0; i < n; i++) {
      rows.push([run.series[ids[0]].t[i], ...ids.map((id) => run.series[id].v[i] ?? '')].join(','));
    }
    return rows.join('\n');
  }
  save(): any {
    return { runs: this.runs, counter: this.counter };
  }
  load(d: any): void {
    this.runs = d?.runs ?? [];
    this.counter = d?.counter ?? this.runs.length;
  }
}
