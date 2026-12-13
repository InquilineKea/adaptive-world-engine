import type { Command, Snapshot, World } from './world';

export interface Recording {
  initial: Snapshot;
  commands: Command[];
  endTick: number;
  endHash: string;
}

export function startRecording(world: World): Snapshot {
  world.commandLog.length = 0;
  world.recording = true;
  return world.snapshot();
}

/** Package the recording so far. Recording continues unless `stop` is true. */
export function finishRecording(world: World, initial: Snapshot, stop = false): Recording {
  if (stop) world.recording = false;
  return { initial, commands: structuredClone(world.commandLog), endTick: world.tick, endHash: world.hash() };
}

/**
 * Re-run a recording on a fresh world built by `factory` (same plugins/systems as the original).
 * Returns the world at endTick; `world.hash() === recording.endHash` iff the replay is exact.
 */
export function replay(factory: (snap: Snapshot) => World, rec: Recording, untilTick = rec.endTick): World {
  const world = factory(rec.initial);
  world.restore(rec.initial);
  for (const c of rec.commands) world.schedule(c.tick, c.type, c.payload);
  while (world.tick < untilTick) world.step();
  return world;
}
