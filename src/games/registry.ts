import { componentByName } from '../kernel/ecs';
import { Snapshot, World } from '../kernel/world';

/**
 * A game / simulation = a recipe that assembles engine plugins into a World from a plain-JSON
 * config + seed. Everything else (editors, tracker, analysis, replay, workers) is generic and
 * works on any registered game.
 */
export interface Intervention {
  id: string;
  label: string;
  doc: string;
  command: { type: string; payload: any };
}
export interface FieldLayer {
  field: string;
  /** rgb 0..1 added per unit of (value * gain) */
  color: [number, number, number];
  gain: number;
  /** 'phase' renders the value as a hue angle */
  mode?: 'add' | 'phase';
}
export interface GameDef<C = any> {
  id: string;
  title: string;
  tagline: string;
  /** what a player does and what counts as success */
  brief: string;
  /** 'tissue' = 3D cell bodies; 'field' = 2D fields + entities */
  view: 'tissue' | 'field';
  layers?: FieldLayer[];
  dt: number;
  defaultConfig: C;
  /** slider ranges for global scalars that need something other than 0..4× their value */
  scalarRanges?: Record<string, [number, number]>;
  /** named reproducible configurations */
  presets?: Record<string, Partial<C>>;
  create(world: World, config: C): void;
  /** metric ids tracked by default */
  metrics: string[];
  interventions: Intervention[];
  /** numeric config keys that systems read every tick, so they can be edited live (config.set) */
  liveParams?: { key: string; label: string; min: number; max: number }[];
  /** computed status line for the HUD */
  status?(world: World): { label: string; value: string }[];
}

const games = new Map<string, GameDef>();
export function registerGame<C>(g: GameDef<C>): GameDef<C> {
  games.set(g.id, g);
  return g;
}
export const gameById = (id: string) => games.get(id);
export const allGames = () => [...games.values()];

export function createWorld(gameId: string, config: any = {}, seed = 1): World {
  const g = games.get(gameId);
  if (!g) throw new Error(`unknown game "${gameId}"`);
  const cfg = { ...structuredClone(g.defaultConfig), ...structuredClone(config) };
  const world = new World({ seed, dt: g.dt });
  world.meta = { game: gameId, config: cfg };
  g.create(world, cfg);
  installEditCommands(world);
  return world;
}

/** Rebuild a world (plugins + systems) from a snapshot. Used by load, replay, workers and forks. */
export function worldFromSnapshot(snap: Snapshot): World {
  const world = createWorld(snap.meta.game, snap.meta.config, snap.seed);
  world.restore(snap);
  return world;
}
export const forkWorld = (world: World): World => worldFromSnapshot(world.snapshot());

/**
 * Generic editing commands available in every world. Editors never mutate world state directly:
 * they send these, so every edit is logged, replayable and reproducible in worker forks.
 */
export function installEditCommands(world: World): void {
  world.onCommand('ecs.set', (p) => {
    const def = componentByName(p.component);
    if (!def || !world.isAlive(p.entity) || !world.has(p.entity, def) || !(p.field in def.schema)) return;
    (world.view(def) as any)[p.field][p.entity] = p.value;
  });
  world.onCommand('ecs.add', (p) => {
    const def = componentByName(p.component);
    if (def && world.isAlive(p.entity) && !world.has(p.entity, def)) world.add(p.entity, def, p.init ?? {});
  });
  world.onCommand('ecs.remove', (p) => {
    const def = componentByName(p.component);
    if (def && world.isAlive(p.entity) && world.has(p.entity, def)) world.remove(p.entity, def);
  });
  world.onCommand('ecs.despawn', (p) => {
    if (world.isAlive(p.entity)) world.despawn(p.entity);
  });
  world.onCommand('ecs.spawn', (p) => {
    const e = world.spawn();
    for (const name in p.components ?? {}) {
      const def = componentByName(name);
      if (def) world.add(e, def, p.components[name]);
    }
  });
  world.onCommand('config.set', (p) => {
    world.meta.config[p.key] = p.value;
  });
}
