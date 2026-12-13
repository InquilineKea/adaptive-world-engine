import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createWorld } from '../src/games';

describe('reproducible configurations in configs/', () => {
  const dir = new URL('../configs/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    it(`${f} builds and runs deterministically`, () => {
      const c = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
      const a = createWorld(c.game, c.config, c.seed), b = createWorld(c.game, c.config, c.seed);
      a.run(40); b.run(40);
      expect(a.hash()).toBe(b.hash());
    });
  }
});
