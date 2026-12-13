import { addNode, connect, Cppn, createCppn, nodeByLabel, NodeGene } from '../alife/cppn';
import { cellInputs, cellOutputs, CellType, DEFAULT_PARAMS, DevProgram } from './tissue';

/**
 * Helpers for writing developmental programs as readable rule graphs:
 *   condition nodes (x > θ, x < θ, x ≈ c)  ->  AND nodes (min)  ->  output drives (sum).
 * The result is an ordinary CPPN, so hand-written rules and evolved networks share one format,
 * one editor and one set of mutation operators.
 */
export class RuleBuilder {
  g: Cppn;
  constructor(types: number) {
    this.g = createCppn(cellInputs(types), cellOutputs(types));
  }
  private input(label: string): NodeGene {
    return nodeByLabel(this.g, label);
  }
  gt(input: string, theta: number, k = 8 / Math.max(1e-6, Math.abs(theta))): NodeGene {
    const n = addNode(this.g, { act: 'sigmoid', agg: 'sum', bias: -k * theta, label: `${input}>${theta}` });
    connect(this.g, this.input(input).id, n.id, k);
    return n;
  }
  lt(input: string, theta: number, k = 8 / Math.max(1e-6, Math.abs(theta))): NodeGene {
    const n = addNode(this.g, { act: 'sigmoid', agg: 'sum', bias: k * theta, label: `${input}<${theta}` });
    connect(this.g, this.input(input).id, n.id, -k);
    return n;
  }
  near(input: string, center: number, width: number): NodeGene {
    const n = addNode(this.g, { act: 'gauss', agg: 'sum', bias: -center / width, label: `${input}≈${center}` });
    connect(this.g, this.input(input).id, n.id, 1 / width);
    return n;
  }
  is(type: number): NodeGene {
    return this.input(`is${type}`);
  }
  and(label: string, ...nodes: NodeGene[]): NodeGene {
    const n = addNode(this.g, { act: 'linear', agg: 'min', bias: 0, label });
    for (const s of nodes) connect(this.g, s.id, n.id, 1);
    return n;
  }
  or(label: string, ...nodes: NodeGene[]): NodeGene {
    const n = addNode(this.g, { act: 'linear', agg: 'max', bias: 0, label });
    for (const s of nodes) connect(this.g, s.id, n.id, 1);
    return n;
  }
  drive(output: string, node: NodeGene, w = 1): this {
    connect(this.g, node.id, nodeByLabel(this.g, output).id, w);
    return this;
  }
  bias(output: string, b: number): this {
    nodeByLabel(this.g, output).bias = b;
    return this;
  }
}

export const STAR_TYPES: CellType[] = [
  { name: 'stem', color: '#5fd4c4', secrete: [0, 0, 0], vClamp: -1, divisible: true, trail: -1, spawn: -1, adhesion: 1 },
  { name: 'organiser', color: '#ffb347', secrete: [60, 0, 0], vClamp: 1, divisible: true, trail: -1, spawn: 0, adhesion: 1 },
  { name: 'tip', color: '#ff5fa2', secrete: [0, 10, 0], vClamp: 0, divisible: true, trail: 3, spawn: -1, adhesion: 0 },
  { name: 'limb', color: '#8f7bff', secrete: [0, 3, 0], vClamp: 0, divisible: false, trail: -1, spawn: -1, adhesion: 0 },
];

export interface AsteriasOptions {
  /** organiser-signal level at which body growth stops (lower = bigger body) */
  body: number;
  /** organiser-signal level at which limb tips stop (lower = longer limbs) */
  limb: number;
  /** tip-inhibitor level that suppresses budding (higher = more limbs) */
  spacing: number;
}

/**
 * "Asterias": a core organiser (a stem-cell niche) emits a positional signal m0. The body grows
 * at its surface while m0 is strong enough; surface cells at the edge of the gradient bud growing
 * tips that inhibit each other through m1 and lay down limbs until m0 fades. Tissue that loses its
 * organiser founds a new one where the bioelectric memory V is high.
 */
export function asterias(o: Partial<AsteriasOptions> = {}): DevProgram {
  const body = o.body ?? 1, limb = o.limb ?? 0.003, spacing = o.spacing ?? 1;
  const r = new RuleBuilder(4);
  // fates
  r.drive('fate1', r.and('found organiser', r.is(0), r.lt('m0', body * 0.2), r.gt('V', 0.5, 12)), 0.502);
  r.drive('fate0', r.and('limb reawakens', r.is(3), r.gt('V', 0.6, 12), r.lt('m0', limb)));
  r.drive('fate2', r.and('bud a limb', r.is(0), r.gt('surface', 0.35, 20), r.lt('m0', body * 1.6), r.gt('m0', body * 0.5), r.lt('m1', spacing)), 0.6);
  r.drive('fate2', r.and('stump regrows', r.is(3), r.lt('crowd', 0.13, 100), r.gt('m0', limb)));
  // growth
  r.drive('divide', r.and('body grows', r.or('stem|organiser', r.is(0), r.is(1)), r.gt('surface', 0.22, 20), r.gt('m0', body)));
  r.drive('divide', r.and('tip extends', r.is(2), r.gt('m0', limb)));
  // death of tissue whose memory says "not body"
  r.drive('die', r.and('orphan dies', r.is(0), r.lt('m0', body * 0.05), r.lt('V', 0.4, 12)));
  r.bias('pol_out', 1);
  return {
    name: 'Asterias', note: 'organiser gradient + lateral-inhibition limbs + bioelectric founding memory',
    cppn: r.g, types: structuredClone(STAR_TYPES), params: structuredClone(DEFAULT_PARAMS), zygote: 1,
  };
}
