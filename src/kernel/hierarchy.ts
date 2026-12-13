import { defineComponent, Entity, componentByName } from './ecs';
import type { World } from './world';

/** Local transform (relative to Parent if present, otherwise world space). Rotation is yaw about +Y. */
export const Transform = defineComponent(
  'Transform',
  { x: 'f64', y: 'f64', z: 'f64', yaw: 'f64', scale: 'f64' },
  { scale: 1 },
  'Position / heading / uniform scale. Local to Parent when the entity has one.',
);
export const Parent = defineComponent('Parent', { id: 'i32' }, { id: -1 }, 'Scene-graph parent entity id.');
export const Name = defineComponent('Name', { value: 'json' }, { value: '' }, 'Human readable label.');

interface Index {
  version: number;
  kids: Map<Entity, Entity[]>;
}
const indices = new WeakMap<World, Index>();
const NONE: readonly Entity[] = [];

function index(world: World): Index {
  let ix = indices.get(world);
  if (!ix) indices.set(world, (ix = { version: -1, kids: new Map() }));
  if (ix.version !== world.structVersion) {
    ix.kids.clear();
    const P = world.view(Parent);
    for (const e of world.query(Parent)) {
      const p = P.id[e];
      if (p < 0) continue;
      let l = ix.kids.get(p);
      if (!l) ix.kids.set(p, (l = []));
      l.push(e);
    }
    ix.version = world.structVersion;
  }
  return ix;
}

export function setParent(world: World, child: Entity, parent: Entity): void {
  world.add(child, Parent, { id: parent });
  world.structVersion++;
}
export function children(world: World, e: Entity): readonly Entity[] {
  return index(world).kids.get(e) ?? NONE;
}
export function descendants(world: World, e: Entity, out: Entity[] = []): Entity[] {
  for (const c of children(world, e)) {
    out.push(c);
    descendants(world, c, out);
  }
  return out;
}

/** World-space position of an entity (composes parent yaw/scale/translation). */
export function worldPosition(world: World, e: Entity, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  const T = world.view(Transform);
  const P = world.view(Parent);
  let x = T.x[e];
  let y = T.y[e];
  let z = T.z[e];
  let cur = e;
  let guard = 0;
  while (world.has(cur, Parent) && P.id[cur] >= 0 && guard++ < 64) {
    const p = P.id[cur];
    if (!world.has(p, Transform)) break;
    const s = T.scale[p];
    const c = Math.cos(T.yaw[p]);
    const sn = Math.sin(T.yaw[p]);
    const rx = (x * c + z * sn) * s;
    const rz = (-x * sn + z * c) * s;
    x = rx + T.x[p];
    y = y * s + T.y[p];
    z = rz + T.z[p];
    cur = p;
  }
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

/** Despawning a parent despawns its subtree. Call once per world. */
export function installHierarchy(world: World): void {
  world.despawnHooks.push((e) => {
    const kids = children(world, e);
    for (let i = 0; i < kids.length; i++) world.despawn(kids[i]);
  });
}

export interface Prefab {
  nodes: { parent: number; components: Record<string, Record<string, any>> }[];
}

/** Serialize an entity and its descendants into a world-independent prefab. */
export function serializeSubtree(world: World, root: Entity): Prefab {
  const list = [root, ...descendants(world, root)];
  const pos = new Map(list.map((e, i) => [e, i]));
  return {
    nodes: list.map((e) => {
      const components: Record<string, Record<string, any>> = {};
      for (const def of world.componentsOf(e)) {
        if (def.name === 'Parent') continue;
        components[def.name] = structuredClone(world.get(e, def)!);
      }
      const p = world.has(e, Parent) ? world.view(Parent).id[e] : -1;
      return { parent: e === root ? -1 : (pos.get(p) ?? -1), components };
    }),
  };
}

export function instantiate(world: World, prefab: Prefab, parent: Entity = -1): Entity[] {
  const made: Entity[] = [];
  for (const node of prefab.nodes) {
    const e = world.spawn();
    for (const name in node.components) {
      const def = componentByName(name);
      if (def) world.add(e, def, node.components[name]);
    }
    const p = node.parent >= 0 ? made[node.parent] : parent;
    if (p >= 0) setParent(world, e, p);
    made.push(e);
  }
  return made;
}
