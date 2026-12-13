/**
 * Entity-component store. Components are struct-of-arrays columns indexed directly by entity id,
 * so hot loops are plain typed-array loops. Queries return entity ids in ascending order, which
 * (together with the seeded RNG) makes iteration order - and therefore the simulation - deterministic.
 */
export type FieldType = 'f64' | 'f32' | 'i32' | 'u8' | 'json';
export type Schema = Record<string, FieldType>;
type ArrayFor<T> = T extends 'f64'
  ? Float64Array
  : T extends 'f32'
    ? Float32Array
    : T extends 'i32'
      ? Int32Array
      : T extends 'u8'
        ? Uint8Array
        : any[];
export type View<S extends Schema> = { [K in keyof S]: ArrayFor<S[K]> };
export type Entity = number;

export interface ComponentDef<S extends Schema = Schema> {
  name: string;
  schema: S;
  fields: (keyof S & string)[];
  defaults: Record<string, any>;
  doc: string;
}

const registry = new Map<string, ComponentDef<any>>();

export function defineComponent<S extends Schema>(
  name: string,
  schema: S,
  defaults: Partial<Record<keyof S, any>> = {},
  doc = '',
): ComponentDef<S> {
  const existing = registry.get(name);
  if (existing) return existing;
  const def: ComponentDef<S> = {
    name,
    schema,
    fields: Object.keys(schema) as (keyof S & string)[],
    defaults: defaults as Record<string, any>,
    doc,
  };
  registry.set(name, def);
  return def;
}
export function componentByName(name: string): ComponentDef | undefined {
  return registry.get(name);
}
export function allComponents(): ComponentDef[] {
  return [...registry.values()];
}

function alloc(t: FieldType, n: number): any {
  switch (t) {
    case 'f64':
      return new Float64Array(n);
    case 'f32':
      return new Float32Array(n);
    case 'i32':
      return new Int32Array(n);
    case 'u8':
      return new Uint8Array(n);
    default:
      return new Array(n).fill(null);
  }
}

export class Store {
  view: Record<string, any> = {};
  has: Uint8Array;
  count = 0;
  constructor(
    readonly def: ComponentDef,
    cap: number,
  ) {
    this.has = new Uint8Array(cap);
    for (const f of def.fields) this.view[f] = alloc(def.schema[f], cap);
  }
  grow(cap: number): void {
    const h = new Uint8Array(cap);
    h.set(this.has);
    this.has = h;
    for (const f of this.def.fields) {
      const old = this.view[f];
      const t = this.def.schema[f];
      const next = alloc(t, cap);
      if (t === 'json') for (let i = 0; i < old.length; i++) next[i] = old[i];
      else next.set(old);
      this.view[f] = next;
    }
  }
}

export interface EcsSnapshot {
  nextId: number;
  free: number[];
  alive: Uint8Array;
  stores: Record<string, { has: Uint8Array; cols: Record<string, any> }>;
}

/** Deep clone for JSON-like values (plain objects, arrays, typed arrays); much faster than structuredClone. */
export function clone<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) { const a = new Array(v.length); for (let i = 0; i < v.length; i++) a[i] = clone(v[i]); return a as any; }
  if (ArrayBuffer.isView(v)) return (v as any).slice();
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return structuredClone(v);
  const o: any = {};
  for (const k in v) o[k] = clone((v as any)[k]);
  return o;
}

export class Ecs {
  capacity = 256;
  alive = new Uint8Array(this.capacity);
  nextId = 0;
  entityCount = 0;
  /** bumps whenever an entity or component is added/removed */
  structVersion = 0;
  readonly stores = new Map<string, Store>();
  private free: number[] = [];
  private doomed: number[] = [];
  private queryCache = new Map<string, { version: number; list: number[]; stores: Store[] }>();
  /** called for each entity right before it is removed during flush() */
  readonly despawnHooks: ((e: Entity) => void)[] = [];

  spawn(): Entity {
    const e = this.free.length ? this.free.pop()! : this.nextId++;
    if (e >= this.capacity) this.growTo(Math.max(this.capacity * 2, e + 1));
    this.alive[e] = 1;
    this.entityCount++;
    this.structVersion++;
    return e;
  }

  private growTo(cap: number): void {
    const a = new Uint8Array(cap);
    a.set(this.alive);
    this.alive = a;
    this.capacity = cap;
    for (const s of this.stores.values()) s.grow(cap);
  }

  isAlive(e: Entity): boolean {
    return e >= 0 && e < this.nextId && this.alive[e] === 1;
  }

  /** Deferred: the entity disappears at the next flush() (after the current system). */
  despawn(e: Entity): void {
    if (e < 0 || e >= this.nextId || this.alive[e] !== 1) return;
    this.alive[e] = 2;
    this.doomed.push(e);
  }

  flush(): void {
    if (!this.doomed.length) return;
    // hooks may doom more entities (e.g. scene-graph children)
    for (let i = 0; i < this.doomed.length; i++) {
      const e = this.doomed[i];
      for (const h of this.despawnHooks) h(e);
    }
    for (const e of this.doomed) {
      for (const s of this.stores.values()) {
        if (s.has[e]) {
          s.has[e] = 0;
          s.count--;
          for (const f of s.def.fields) if (s.def.schema[f] === 'json') s.view[f][e] = null;
        }
      }
      this.alive[e] = 0;
      this.free.push(e);
      this.entityCount--;
    }
    this.doomed.length = 0;
    this.structVersion++;
  }

  store(def: ComponentDef<any>): Store {
    let s = this.stores.get(def.name);
    if (!s) {
      s = new Store(def, this.capacity);
      this.stores.set(def.name, s);
    }
    return s;
  }

  /** Column view. Re-read `view.field` after spawning (columns are reallocated on growth). */
  view<S extends Schema>(def: ComponentDef<S>): View<S> {
    return this.store(def).view as View<S>;
  }

  add<S extends Schema>(e: Entity, def: ComponentDef<S>, init?: Partial<Record<keyof S, any>>): Entity {
    const s = this.store(def);
    if (!s.has[e]) {
      s.has[e] = 1;
      s.count++;
      this.structVersion++;
    }
    for (const f of def.fields) {
      const v = init && init[f] !== undefined ? init[f] : def.defaults[f];
      if (def.schema[f] === 'json') s.view[f][e] = v === undefined ? null : clone(v);
      else s.view[f][e] = v ?? 0;
    }
    return e;
  }

  remove(e: Entity, def: ComponentDef<any>): void {
    const s = this.stores.get(def.name);
    if (s && s.has[e]) {
      s.has[e] = 0;
      s.count--;
      this.structVersion++;
    }
  }

  has(e: Entity, def: ComponentDef<any>): boolean {
    const s = this.stores.get(def.name);
    return !!s && s.has[e] === 1;
  }

  get<S extends Schema>(e: Entity, def: ComponentDef<S>): Record<keyof S, any> | undefined {
    const s = this.stores.get(def.name);
    if (!s || !s.has[e]) return undefined;
    const o: Record<string, any> = {};
    for (const f of def.fields) o[f] = s.view[f][e];
    return o as Record<keyof S, any>;
  }

  set<S extends Schema>(e: Entity, def: ComponentDef<S>, patch: Partial<Record<keyof S, any>>): void {
    const s = this.store(def);
    if (!s.has[e]) {
      this.add(e, def, patch);
      return;
    }
    for (const f in patch) if (f in def.schema) s.view[f][e] = patch[f];
  }

  /** Entities (ascending) having all listed components. The array is cached: do not mutate it. */
  query(...defs: ComponentDef<any>[]): readonly Entity[] {
    let key = '';
    for (const d of defs) key += d.name + ',';
    let q = this.queryCache.get(key);
    if (!q) {
      q = { version: -1, list: [], stores: defs.map((d) => this.store(d)) };
      this.queryCache.set(key, q);
    }
    if (q.version !== this.structVersion) {
      const list: number[] = [];
      const st = q.stores;
      const n = this.nextId;
      const alive = this.alive;
      outer: for (let e = 0; e < n; e++) {
        if (alive[e] !== 1) continue;
        for (let k = 0; k < st.length; k++) if (!st[k].has[e]) continue outer;
        list.push(e);
      }
      q.list = list;
      q.version = this.structVersion;
    }
    return q.list;
  }

  componentsOf(e: Entity): ComponentDef[] {
    const out: ComponentDef[] = [];
    for (const s of this.stores.values()) if (s.has[e]) out.push(s.def);
    return out;
  }

  entities(): Entity[] {
    const out: number[] = [];
    for (let e = 0; e < this.nextId; e++) if (this.alive[e] === 1) out.push(e);
    return out;
  }

  snapshotEcs(): EcsSnapshot {
    this.flush();
    const n = this.nextId;
    const stores: EcsSnapshot['stores'] = {};
    for (const [name, s] of this.stores) {
      if (s.count === 0) continue;
      const cols: Record<string, any> = {};
      for (const f of s.def.fields) {
        cols[f] = s.def.schema[f] === 'json' ? structuredClone(s.view[f].slice(0, n)) : s.view[f].slice(0, n);
      }
      stores[name] = { has: s.has.slice(0, n), cols };
    }
    return { nextId: n, free: this.free.slice(), alive: this.alive.slice(0, n), stores };
  }

  restoreEcs(snap: EcsSnapshot): void {
    const n = snap.nextId;
    if (n > this.capacity) this.growTo(Math.max(this.capacity * 2, n));
    this.nextId = n;
    this.free = snap.free.slice();
    this.doomed.length = 0;
    this.alive.fill(0);
    this.alive.set(snap.alive);
    let count = 0;
    for (let i = 0; i < n; i++) if (snap.alive[i] === 1) count++;
    this.entityCount = count;
    for (const s of this.stores.values()) {
      s.has.fill(0);
      s.count = 0;
    }
    for (const name in snap.stores) {
      const def = registry.get(name);
      if (!def) throw new Error(`snapshot references unknown component "${name}"`);
      const s = this.store(def);
      const data = snap.stores[name];
      s.has.set(data.has);
      let c = 0;
      for (let i = 0; i < n; i++) c += data.has[i];
      s.count = c;
      for (const f of def.fields) {
        const col = data.cols[f];
        if (col === undefined) continue;
        if (def.schema[f] === 'json') {
          const src = structuredClone(col);
          for (let i = 0; i < n; i++) s.view[f][i] = src[i];
        } else s.view[f].set(col);
      }
    }
    this.structVersion++;
  }
}
