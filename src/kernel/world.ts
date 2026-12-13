import { Ecs, EcsSnapshot } from './ecs';
import { EventBus } from './events';
import { Ledger, LedgerData } from './ledger';
import { Rng, RngState } from './rng';

export interface System {
  name: string;
  /** lower runs first; ties keep insertion order */
  order?: number;
  /** run every n ticks (dt passed is scaled accordingly) */
  every?: number;
  enabled?: boolean;
  update(world: World, dt: number): void;
}

export interface Plugin<O = any> {
  id: string;
  description?: string;
  install(world: World, options?: O): void;
}

export interface Serializable {
  save(): any;
  load(data: any): void;
}
const isSerializable = (v: any): v is Serializable =>
  v && typeof v === 'object' && typeof v.save === 'function' && typeof v.load === 'function';

export interface Command {
  tick: number;
  type: string;
  payload: any;
}

export interface WorldMeta {
  game: string;
  config: any;
  [k: string]: any;
}

export interface Snapshot {
  v: 1;
  meta: WorldMeta;
  tick: number;
  dt: number;
  seed: number;
  rng: Record<string, RngState>;
  ecs: EcsSnapshot;
  resources: Record<string, any>;
  ledger: LedgerData;
  scheduled: Command[];
  eventCounts: Record<string, number>;
}

/**
 * The simulation kernel: ECS + fixed-step system schedule + events + ledger + seeded RNG streams
 * + serializable resources + a command queue (the only way the outside world may mutate state).
 * No DOM / renderer imports: it runs unchanged in Node, Web Workers and the browser main thread.
 */
export class World extends Ecs {
  tick = 0;
  dt: number;
  seed: number;
  meta: WorldMeta = { game: '', config: {} };
  readonly events = new EventBus();
  readonly ledger = new Ledger();
  readonly systems: System[] = [];
  readonly plugins: string[] = [];
  /** bumps on restore(); caches derived from world state should key on it */
  epoch = 0;
  /** wall-clock ms per system (EMA) - diagnostics only, never read by the simulation */
  readonly profile = new Map<string, number>();
  profiling = true;
  /** commands applied so far, in order (enable with recording = true) */
  recording = false;
  readonly commandLog: Command[] = [];

  private rngs = new Map<string, Rng>();
  private resources = new Map<string, any>();
  private transient = new Set<string>();
  private pending: { type: string; payload: any }[] = [];
  private scheduled: Command[] = [];
  private handlers = new Map<string, (payload: any, world: World) => void>();

  constructor(opts: { seed?: number; dt?: number } = {}) {
    super();
    this.seed = (opts.seed ?? 1) >>> 0;
    this.dt = opts.dt ?? 1 / 30;
  }

  // ---- randomness -------------------------------------------------------
  /** Named, independent, serialized random stream. */
  rng(name = 'main'): Rng {
    let r = this.rngs.get(name);
    if (!r) {
      r = new Rng(this.seed).fork(name);
      this.rngs.set(name, r);
    }
    return r;
  }

  // ---- resources --------------------------------------------------------
  setResource<T>(name: string, value: T, opts: { transient?: boolean } = {}): T {
    this.resources.set(name, value);
    if (opts.transient) this.transient.add(name);
    else this.transient.delete(name);
    return value;
  }
  res<T>(name: string): T {
    const r = this.resources.get(name);
    if (r === undefined) throw new Error(`resource "${name}" not found`);
    return r as T;
  }
  tryRes<T>(name: string): T | undefined {
    return this.resources.get(name) as T | undefined;
  }
  resourceNames(): string[] {
    return [...this.resources.keys()];
  }

  // ---- systems & plugins ------------------------------------------------
  addSystem(sys: System): this {
    this.systems.push(sys);
    const idx = new Map(this.systems.map((s, i) => [s, i]));
    this.systems.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || idx.get(a)! - idx.get(b)!);
    return this;
  }
  system(name: string): System | undefined {
    return this.systems.find((s) => s.name === name);
  }
  use<O>(plugin: Plugin<O>, options?: O): this {
    if (this.plugins.includes(plugin.id)) return this;
    this.plugins.push(plugin.id);
    plugin.install(this, options);
    return this;
  }

  // ---- commands ---------------------------------------------------------
  onCommand(type: string, fn: (payload: any, world: World) => void): void {
    this.handlers.set(type, fn);
  }
  commandTypes(): string[] {
    return [...this.handlers.keys()];
  }
  /** Queue a command for the start of the next step. */
  command(type: string, payload: any = {}): void {
    this.pending.push({ type, payload });
  }
  /** Queue a command for a specific future tick (used by replay and interventions). */
  schedule(tick: number, type: string, payload: any = {}): void {
    this.scheduled.push({ tick, type, payload });
  }
  private applyCommands(): void {
    if (this.scheduled.length) {
      const due: Command[] = [];
      const rest: Command[] = [];
      for (const c of this.scheduled) (c.tick <= this.tick ? due : rest).push(c);
      this.scheduled = rest;
      for (const c of due) this.dispatch(c.type, c.payload);
    }
    if (this.pending.length) {
      const p = this.pending;
      this.pending = [];
      for (const c of p) this.dispatch(c.type, c.payload);
    }
  }
  private dispatch(type: string, payload: any): void {
    if (this.recording) this.commandLog.push({ tick: this.tick, type, payload: structuredClone(payload) });
    const h = this.handlers.get(type);
    if (!h) {
      this.events.emit('command:unknown', { type });
      return;
    }
    h(payload, this);
    this.flush();
  }

  // ---- stepping ---------------------------------------------------------
  step(): void {
    this.events.tick = this.tick;
    this.applyCommands();
    const tick = this.tick;
    for (let i = 0; i < this.systems.length; i++) {
      const s = this.systems[i];
      if (s.enabled === false) continue;
      const every = s.every ?? 1;
      if (every > 1 && tick % every !== 0) continue;
      if (this.profiling) {
        const t0 = performance.now();
        s.update(this, this.dt * every);
        const ms = performance.now() - t0;
        this.profile.set(s.name, (this.profile.get(s.name) ?? ms) * 0.95 + ms * 0.05);
      } else s.update(this, this.dt * every);
      this.flush();
    }
    this.tick = tick + 1;
  }
  run(ticks: number): void {
    for (let i = 0; i < ticks; i++) this.step();
  }

  // ---- snapshots --------------------------------------------------------
  snapshot(): Snapshot {
    const resources: Record<string, any> = {};
    for (const [name, v] of this.resources) {
      if (this.transient.has(name)) continue;
      resources[name] = isSerializable(v) ? { __s: structuredClone(v.save()) } : structuredClone(v);
    }
    const rng: Record<string, RngState> = {};
    for (const [k, r] of this.rngs) rng[k] = r.getState();
    return {
      v: 1,
      meta: structuredClone(this.meta),
      tick: this.tick,
      dt: this.dt,
      seed: this.seed,
      rng,
      ecs: this.snapshotEcs(),
      resources,
      ledger: structuredClone(this.ledger.save()),
      scheduled: structuredClone(this.scheduled),
      eventCounts: Object.fromEntries(this.events.counts),
    };
  }

  restore(snap: Snapshot): void {
    this.meta = structuredClone(snap.meta);
    this.tick = snap.tick;
    this.dt = snap.dt;
    this.seed = snap.seed;
    this.rngs.clear();
    for (const k in snap.rng) {
      const r = new Rng(0);
      r.setState(snap.rng[k]);
      this.rngs.set(k, r);
    }
    this.restoreEcs(snap.ecs);
    for (const name in snap.resources) {
      const data = snap.resources[name];
      const cur = this.resources.get(name);
      if (isSerializable(cur)) cur.load(structuredClone(data.__s));
      else this.resources.set(name, structuredClone(data));
    }
    this.ledger.load(structuredClone(snap.ledger));
    this.scheduled = structuredClone(snap.scheduled);
    this.pending = [];
    this.events.tick = this.tick;
    this.epoch++;
    this.events.emit('world:restored', { tick: this.tick });
    this.events.counts.clear();
    for (const k in snap.eventCounts) this.events.counts.set(k, snap.eventCounts[k]);
  }

  hash(): string {
    return hashValue(this.snapshot());
  }
}

// ---- hashing & (de)serialization of snapshots ------------------------------
const f64 = new Float64Array(1);
const f64b = new Uint8Array(f64.buffer);

export function hashValue(v: any): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const byte = (b: number) => {
    h1 = Math.imul(h1 ^ b, 16777619);
    h2 = Math.imul(h2 + b, 0x85ebca6b) ^ (h2 >>> 13);
  };
  const walk = (x: any): void => {
    if (x === null || x === undefined) return byte(0);
    if (typeof x === 'number') {
      f64[0] = x;
      for (let i = 0; i < 8; i++) byte(f64b[i]);
    } else if (typeof x === 'string') {
      for (let i = 0; i < x.length; i++) byte(x.charCodeAt(i) & 255);
      byte(255);
    } else if (typeof x === 'boolean') byte(x ? 1 : 2);
    else if (ArrayBuffer.isView(x)) {
      const b = new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
      for (let i = 0; i < b.length; i++) byte(b[i]);
      byte(254);
    } else if (Array.isArray(x)) {
      for (const y of x) walk(y);
      byte(253);
    } else if (typeof x === 'object') {
      for (const k of Object.keys(x).sort()) {
        walk(k);
        walk(x[k]);
      }
      byte(252);
    }
  };
  walk(v);
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

const TA: Record<string, any> = { Float64Array, Float32Array, Int32Array, Uint8Array, Uint32Array, Uint16Array, Int16Array };

function b64encode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** JSON text for any snapshot-like value (typed arrays are base64 tagged). */
export function encodeJSON(v: any, space?: number): string {
  return JSON.stringify(
    v,
    (_k, x) => {
      if (ArrayBuffer.isView(x) && !(x instanceof DataView)) {
        const name = x.constructor.name;
        return { __ta: name, b64: b64encode(new Uint8Array(x.buffer, x.byteOffset, x.byteLength)) };
      }
      return x;
    },
    space,
  );
}
export function decodeJSON<T = any>(text: string): T {
  return JSON.parse(text, (_k, x) => {
    if (x && typeof x === 'object' && typeof x.__ta === 'string' && TA[x.__ta]) {
      const bytes = b64decode(x.b64);
      return new TA[x.__ta](bytes.buffer, 0, bytes.byteLength / TA[x.__ta].BYTES_PER_ELEMENT);
    }
    return x;
  });
}

/** Converts variable real time into a whole number of fixed simulation steps. */
export class FixedStepper {
  private acc = 0;
  speed = 1;
  paused = false;
  maxStepsPerFrame = 12;
  advance(world: World, realSeconds: number): number {
    if (this.paused) return 0;
    this.acc += Math.min(realSeconds, 0.25) * this.speed;
    let n = 0;
    while (this.acc >= world.dt && n < this.maxStepsPerFrame) {
      world.step();
      this.acc -= world.dt;
      n++;
    }
    if (n === this.maxStepsPerFrame) this.acc = 0;
    return n;
  }
}

// ---- global plugin registry -------------------------------------------------
const pluginRegistry = new Map<string, Plugin>();
export function registerPlugin<O>(p: Plugin<O>): Plugin<O> {
  pluginRegistry.set(p.id, p);
  return p;
}
export function pluginById(id: string): Plugin | undefined {
  return pluginRegistry.get(id);
}
export function allPlugins(): Plugin[] {
  return [...pluginRegistry.values()];
}
