import type { Rng } from '../kernel/rng';
import type { Plugin, World } from '../kernel/world';
import { registerPlugin } from '../kernel/world';
import { FieldSet } from './field';
import {
  BuildCtx, BuiltOperator, compileCellFn, LawSpec, OperatorSpec, operatorType, Provenance, PROVENANCE_RANK,
} from './operators';

interface Compiled {
  spec: OperatorSpec;
  built: BuiltOperator;
  mask: Float32Array | null;
  maskFn: ((out: Float32Array, add: boolean, time: number) => void) | null;
  maskDynamic: boolean;
  ctx: BuildCtx;
}

/** A composed set of operators acting on a FieldSet, integrated with explicit substeps. */
export class LawStack {
  readonly errors: { id: string; message: string }[] = [];
  readonly ops: Compiled[] = [];
  private derivs = new Map<string, Float32Array>();
  substeps = 1;
  private fsVersion: number;

  constructor(
    readonly fs: FieldSet,
    readonly spec: LawSpec,
    rng: () => Rng,
  ) {
    this.fsVersion = fs.version;
    const n = fs.w * fs.h;
    const deriv = (field: string) => {
      if (!fs.fields.has(field)) throw new Error(`unknown field "${field}"`);
      let d = this.derivs.get(field);
      if (!d) this.derivs.set(field, (d = new Float32Array(n)));
      return d;
    };
    let stiff = 0;
    for (const spec of this.spec.operators) {
      if (spec.enabled === false) continue;
      const type = operatorType(spec.type);
      try {
        if (!type) throw new Error(`unknown operator type "${spec.type}"`);
        let mask: Float32Array | null = null;
        let maskFn: Compiled['maskFn'] = null;
        let maskDynamic = false;
        if (spec.mask && spec.mask.trim()) {
          const c = compileCellFn(fs, spec.mask);
          mask = new Float32Array(n);
          maskFn = c.fn;
          maskDynamic = c.dynamic;
          maskFn(mask, false, 0);
        }
        const ctx: BuildCtx = {
          fs,
          rng,
          deriv,
          mask,
          cellFn: (expr) => compileCellFn(fs, expr).fn,
          num: (key) => {
            const v = spec.params[key] ?? type.params.find((p) => p.key === key)?.default;
            const x = typeof v === 'number' ? v : parseFloat(String(v));
            if (!(x === x)) throw new Error(`parameter "${key}" is not a number`);
            return x;
          },
          str: (key) => String(spec.params[key] ?? type.params.find((p) => p.key === key)?.default ?? ''),
        };
        const built = type.build(ctx);
        stiff = Math.max(stiff, built.stiffness ?? 0);
        this.ops.push({ spec, built, mask, maskFn, maskDynamic, ctx });
      } catch (err: any) {
        this.errors.push({ id: spec.id, message: String(err?.message ?? err) });
      }
    }
    this.stiffness = stiff;
  }
  stiffness = 0;

  stale(): boolean {
    return this.fs.version !== this.fsVersion;
  }

  step(dt: number, time: number): void {
    const fs = this.fs;
    const sub = Math.max(1, Math.floor(this.spec.substeps ?? 1), Math.ceil((dt * this.stiffness) / 0.9));
    this.substeps = sub;
    const h = dt / sub;
    const M = fs.material;
    for (let s = 0; s < sub; s++) {
      const t = time + s * h;
      for (const d of this.derivs.values()) d.fill(0);
      for (const op of this.ops) {
        if (op.maskFn && op.maskDynamic) op.maskFn(op.mask!, false, t);
        op.built.rate?.(t);
      }
      for (const [name, d] of this.derivs) {
        const f = fs.get(name);
        const cl = this.spec.clamp?.[name];
        if (cl) {
          const lo = cl[0], hi = cl[1];
          for (let k = 0; k < f.length; k++) {
            if (M[k] === 1) continue;
            const v = f[k] + h * d[k];
            f[k] = v < lo ? lo : v > hi ? hi : v;
          }
        } else for (let k = 0; k < f.length; k++) if (M[k] !== 1) f[k] += h * d[k];
      }
      for (const op of this.ops) op.built.post?.(h, t);
    }
  }
}

/** Weakest provenance among enabled operators, with the per-operator breakdown. */
export function stackProvenance(spec: LawSpec): { overall: Provenance; parts: { id: string; type: string; provenance: Provenance; validatedBy?: string }[] } {
  let overall: Provenance = 'physical';
  const parts = [];
  for (const op of spec.operators) {
    if (op.enabled === false) continue;
    const t = operatorType(op.type);
    const p: Provenance = t?.provenance ?? 'fictional';
    if (PROVENANCE_RANK[p] > PROVENANCE_RANK[overall]) overall = p;
    parts.push({ id: op.id, type: op.type, provenance: p, validatedBy: t?.validatedBy });
  }
  return { overall, parts };
}

export interface LawsOptions {
  fields: FieldSet;
  spec: LawSpec;
  order?: number;
}

const stacks = new WeakMap<World, { key: string; epoch: number; stack: LawStack }>();

/** Compiled stack for the world's current law spec (recompiled when the spec or geometry changes). */
export function lawStack(world: World): LawStack {
  const fs = world.res<FieldSet>('fields');
  const spec = world.res<LawSpec>('laws');
  const key = JSON.stringify(spec);
  let c = stacks.get(world);
  if (!c || c.key !== key || c.epoch !== world.epoch || c.stack.stale() || c.stack.fs !== fs) {
    c = { key, epoch: world.epoch, stack: new LawStack(fs, spec, () => world.rng('laws')) };
    stacks.set(world, c);
    if (c.stack.errors.length) world.events.emit('laws:error', c.stack.errors);
  }
  return c.stack;
}

/**
 * Fields + programmable laws as a world plugin.
 * Resources: 'fields' (FieldSet), 'laws' (LawSpec, plain data so it snapshots and diff-edits).
 * Commands: laws.set, field.paint, terrain.paint, scalar.set.
 */
export const lawsPlugin: Plugin<LawsOptions> = registerPlugin({
  id: 'laws',
  description: 'Composable field operators (diffusion, advection, reaction, coupling, noise, graph, feedback).',
  install(world, options) {
    if (!options) throw new Error('laws plugin needs { fields, spec }');
    world.setResource('fields', options.fields);
    world.setResource('laws', options.spec);
    world.onCommand('laws.set', (p) => {
      world.setResource('laws', structuredClone(p.spec));
      world.events.emit('laws:changed', {});
    });
    world.onCommand('scalar.set', (p) => {
      world.res<FieldSet>('fields').scalars[p.name] = p.value;
    });
    world.onCommand('field.paint', (p) => {
      const fs = world.res<FieldSet>('fields');
      const f = fs.fields.get(p.field);
      if (!f) return;
      fs.brush(p.x, p.y, p.radius, (k, fall) => {
        if (fs.material[k] === 1) return;
        if (p.mode === 'set') f[k] = p.value;
        else f[k] += p.value * (p.soft ? fall : 1);
      });
    });
    world.onCommand('terrain.paint', (p) => {
      const fs = world.res<FieldSet>('fields');
      fs.brush(p.x, p.y, p.radius, (k) => {
        fs.material[k] = p.material;
      });
      fs.version++;
      world.events.emit('terrain:changed', {});
    });
    world.addSystem({
      name: 'laws',
      order: options.order ?? 0,
      update(w, dt) {
        lawStack(w).step(dt, w.tick * w.dt);
      },
    });
  },
});
