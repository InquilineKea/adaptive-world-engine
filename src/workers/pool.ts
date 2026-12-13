import { runTask, TaskArg, TaskName, TaskResult } from './tasks';

interface Job { id: number; name: TaskName; arg: any; resolve: (v: any) => void; reject: (e: Error) => void }

/**
 * Small worker pool. Falls back to running tasks inline (still async) if workers cannot start,
 * so callers never need two code paths. `mode` reports which path is in use.
 */
export class WorkerPool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: Job[] = [];
  private running = new Map<Worker, Job>();
  private nextId = 1;
  mode: 'workers' | 'inline' = 'inline';
  completed = 0;

  constructor(size = Math.max(1, Math.min(6, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1))) {
    if (typeof Worker === 'undefined') return;
    try {
      for (let i = 0; i < size; i++) {
        const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev) => this.done(w, ev.data);
        w.onerror = (ev) => this.done(w, { ok: false, error: ev.message || 'worker error' });
        this.workers.push(w);
        this.idle.push(w);
      }
      this.mode = 'workers';
    } catch {
      this.workers = [];
      this.idle = [];
    }
  }
  get size(): number { return this.workers.length; }
  get pending(): number { return this.queue.length + this.running.size; }

  run<K extends TaskName>(name: K, arg: TaskArg<K>): Promise<TaskResult<K>> {
    if (this.mode === 'inline') {
      return new Promise((resolve, reject) => setTimeout(() => {
        try { resolve(runTask(name, arg)); this.completed++; } catch (e) { reject(e as Error); }
      }, 0));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, name, arg, resolve, reject });
      this.pump();
    });
  }
  /** split a list across the pool and concatenate the results in order */
  async map<T, R>(items: T[], run: (chunk: T[]) => Promise<R[]>): Promise<R[]> {
    const n = Math.max(1, Math.min(items.length, this.size || 1));
    const chunks: T[][] = Array.from({ length: n }, () => []);
    items.forEach((it, i) => chunks[i % n].push(it));
    const parts = await Promise.all(chunks.map(run));
    return items.map((_, i) => parts[i % n][Math.floor(i / n)]);
  }
  private pump(): void {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!, job = this.queue.shift()!;
      this.running.set(w, job);
      w.postMessage({ id: job.id, name: job.name, arg: job.arg });
    }
  }
  private done(w: Worker, msg: { ok: boolean; result?: any; error?: string }): void {
    const job = this.running.get(w);
    this.running.delete(w);
    this.idle.push(w);
    this.completed++;
    if (job) msg.ok ? job.resolve(msg.result) : job.reject(new Error(msg.error));
    this.pump();
  }
  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.idle = [];
    this.mode = 'inline';
  }
}
