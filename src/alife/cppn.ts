import { clone } from '../kernel/ecs';
import { hashInts, Rng } from '../kernel/rng';

/**
 * Compositional pattern-producing network: a feed-forward graph of heterogeneous activation
 * functions with NEAT-style structural mutation. Used as (a) developmental programs for tissue,
 * (b) HyperNEAT weight generators for agent brains, (c) pattern generators.
 * Plain JSON data: safe to snapshot, send to workers and edit in the node-graph editor.
 */
export type Act = 'sigmoid' | 'tanh' | 'gauss' | 'sin' | 'abs' | 'relu' | 'linear' | 'step';
export type Agg = 'sum' | 'prod' | 'min' | 'max';
export const ACTS: Act[] = ['sigmoid', 'tanh', 'gauss', 'sin', 'abs', 'relu', 'linear', 'step'];
export const AGGS: Agg[] = ['sum', 'prod', 'min', 'max'];

export interface NodeGene {
  id: number;
  kind: 'in' | 'hid' | 'out';
  act: Act;
  agg: Agg;
  bias: number;
  label?: string;
}
export interface ConnGene {
  from: number;
  to: number;
  w: number;
  on: boolean;
}
export interface Cppn {
  nodes: NodeGene[];
  conns: ConnGene[];
}

export function activate(act: Act, x: number): number {
  switch (act) {
    case 'sigmoid':
      return 1 / (1 + Math.exp(-x));
    case 'tanh':
      return Math.tanh(x);
    case 'gauss':
      return Math.exp(-x * x);
    case 'sin':
      return Math.sin(x);
    case 'abs':
      return Math.abs(x);
    case 'relu':
      return x > 0 ? x : 0;
    case 'step':
      return x > 0 ? 1 : 0;
    default:
      return x;
  }
}

export function createCppn(inputs: string[], outputs: string[], outAct: Act = 'linear'): Cppn {
  const nodes: NodeGene[] = [];
  inputs.forEach((label, i) => nodes.push({ id: i, kind: 'in', act: 'linear', agg: 'sum', bias: 0, label }));
  outputs.forEach((label, i) => nodes.push({ id: inputs.length + i, kind: 'out', act: outAct, agg: 'sum', bias: 0, label }));
  return { nodes, conns: [] };
}

export function nodeByLabel(g: Cppn, label: string): NodeGene {
  const n = g.nodes.find((x) => x.label === label);
  if (!n) throw new Error(`no node labelled "${label}"`);
  return n;
}

export function addNode(g: Cppn, node: Omit<NodeGene, 'id' | 'kind'> & { id?: number }): NodeGene {
  let id = node.id ?? 1000;
  const used = new Set(g.nodes.map((n) => n.id));
  while (used.has(id)) id++;
  const n: NodeGene = { ...node, id, kind: 'hid' };
  g.nodes.push(n);
  return n;
}

export function connect(g: Cppn, from: number, to: number, w: number): boolean {
  if (from === to) return false;
  const a = g.nodes.find((n) => n.id === from);
  const b = g.nodes.find((n) => n.id === to);
  if (!a || !b || b.kind === 'in' || a.kind === 'out') return false;
  const ex = g.conns.find((c) => c.from === from && c.to === to);
  if (ex) {
    ex.w = w;
    ex.on = true;
    return true;
  }
  if (reaches(g, to, from)) return false; // would create a cycle
  g.conns.push({ from, to, w, on: true });
  return true;
}

function reaches(g: Cppn, start: number, goal: number): boolean {
  const stack = [start];
  const seen = new Set<number>();
  while (stack.length) {
    const n = stack.pop()!;
    if (n === goal) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const c of g.conns) if (c.from === n) stack.push(c.to);
  }
  return false;
}

export interface CompiledCppn {
  nIn: number;
  nOut: number;
  /** evaluate; `out` receives output node values in declaration order */
  eval(input: ArrayLike<number>, out: Float64Array | number[]): void;
  /** value of every node after the last eval, by node id (for editors) */
  values(): Map<number, number>;
}

export function compileCppn(g: Cppn): CompiledCppn {
  const ins = g.nodes.filter((n) => n.kind === 'in');
  const outs = g.nodes.filter((n) => n.kind === 'out');
  const slot = new Map<number, number>();
  ins.forEach((n, i) => slot.set(n.id, i));
  // topological order of non-input nodes (Kahn); disabled connections ignored
  const rest = g.nodes.filter((n) => n.kind !== 'in');
  const incoming = new Map<number, ConnGene[]>();
  for (const n of rest) incoming.set(n.id, []);
  for (const c of g.conns) if (c.on && incoming.has(c.to) && (slot.has(c.from) || incoming.has(c.from))) incoming.get(c.to)!.push(c);
  const order: NodeGene[] = [];
  const done = new Set<number>(ins.map((n) => n.id));
  let pending = rest.slice();
  while (pending.length) {
    const next: NodeGene[] = [];
    let progressed = false;
    for (const n of pending) {
      if (incoming.get(n.id)!.every((c) => done.has(c.from))) {
        order.push(n);
        progressed = true;
      } else next.push(n);
    }
    for (const n of order) done.add(n.id);
    if (!progressed) break; // cycle: remaining nodes are ignored (cannot happen via connect())
    pending = next;
  }
  order.forEach((n, i) => slot.set(n.id, ins.length + i));
  const N = ins.length + order.length;
  const val = new Float64Array(N);
  const srcs: Int32Array[] = [];
  const ws: Float64Array[] = [];
  for (const n of order) {
    const inc = incoming.get(n.id)!;
    srcs.push(Int32Array.from(inc, (c) => slot.get(c.from)!));
    ws.push(Float64Array.from(inc, (c) => c.w));
  }
  const outSlots = outs.map((n) => slot.get(n.id) ?? -1);
  const nIn = ins.length;
  return {
    nIn,
    nOut: outs.length,
    eval(input, out) {
      for (let i = 0; i < nIn; i++) val[i] = input[i];
      for (let k = 0; k < order.length; k++) {
        const n = order[k];
        const s = srcs[k];
        const w = ws[k];
        let acc = 0;
        if (s.length) {
          switch (n.agg) {
            case 'sum':
              for (let j = 0; j < s.length; j++) acc += w[j] * val[s[j]];
              break;
            case 'prod':
              acc = 1;
              for (let j = 0; j < s.length; j++) acc *= w[j] * val[s[j]];
              break;
            case 'min':
              acc = Infinity;
              for (let j = 0; j < s.length; j++) acc = Math.min(acc, w[j] * val[s[j]]);
              break;
            case 'max':
              acc = -Infinity;
              for (let j = 0; j < s.length; j++) acc = Math.max(acc, w[j] * val[s[j]]);
              break;
          }
        }
        val[nIn + k] = activate(n.act, acc + n.bias);
      }
      for (let i = 0; i < outSlots.length; i++) out[i] = outSlots[i] >= 0 ? val[outSlots[i]] : 0;
    },
    values() {
      const m = new Map<number, number>();
      for (const [id, s] of slot) m.set(id, val[s]);
      return m;
    },
  };
}

export interface MutationRates {
  weight: number;
  weightSigma: number;
  bias: number;
  addConn: number;
  addNode: number;
  toggle: number;
  act: number;
}
export const DEFAULT_RATES: MutationRates = { weight: 0.5, weightSigma: 0.4, bias: 0.3, addConn: 0.15, addNode: 0.08, toggle: 0.03, act: 0.05 };

/** Returns a mutated copy. Structural mutations keep the graph acyclic. */
export function mutateCppn(src: Cppn, rng: Rng, rates: MutationRates = DEFAULT_RATES): Cppn {
  const g: Cppn = clone(src);
  for (const c of g.conns) {
    if (rng.chance(rates.weight)) c.w += rng.normal() * rates.weightSigma * Math.max(0.25, Math.min(4, Math.abs(c.w)));
    if (rng.chance(rates.toggle)) c.on = !c.on;
  }
  for (const n of g.nodes) {
    if (n.kind === 'in') continue;
    if (rng.chance(rates.bias)) n.bias += rng.normal() * rates.weightSigma * Math.max(0.25, Math.min(4, Math.abs(n.bias)));
    if (n.kind === 'hid' && rng.chance(rates.act)) n.act = rng.pick(ACTS);
  }
  if (rng.chance(rates.addConn)) {
    for (let t = 0; t < 12; t++) {
      const a = rng.pick(g.nodes);
      const b = rng.pick(g.nodes);
      if (a.kind === 'out' || b.kind === 'in' || a.id === b.id) continue;
      if (g.conns.some((c) => c.from === a.id && c.to === b.id)) continue;
      if (connect(g, a.id, b.id, rng.normal())) break;
    }
  }
  if (rng.chance(rates.addNode) && g.conns.length) {
    const c = rng.pick(g.conns);
    if (c.on) {
      c.on = false;
      const n = addNode(g, { id: 1000 + (hashInts(c.from, c.to) % 100000), act: rng.pick(ACTS), agg: 'sum', bias: 0 });
      g.conns.push({ from: c.from, to: n.id, w: 1, on: true });
      g.conns.push({ from: n.id, to: c.to, w: c.w, on: true });
    }
  }
  return g;
}

/** Structure from `a` (the fitter parent); matching genes are mixed with `b`. */
export function crossoverCppn(a: Cppn, b: Cppn, rng: Rng): Cppn {
  const g: Cppn = clone(a);
  const bc = new Map(b.conns.map((c) => [c.from + '>' + c.to, c]));
  const bn = new Map(b.nodes.map((n) => [n.id, n]));
  for (const c of g.conns) {
    const o = bc.get(c.from + '>' + c.to);
    if (o && rng.chance(0.5)) c.w = o.w;
  }
  for (const n of g.nodes) {
    const o = bn.get(n.id);
    if (o && n.kind !== 'in' && rng.chance(0.5)) n.bias = o.bias;
  }
  return g;
}

export function randomCppn(inputs: string[], outputs: string[], rng: Rng, hidden = 3, density = 0.4): Cppn {
  const g = createCppn(inputs, outputs);
  const hid: NodeGene[] = [];
  for (let i = 0; i < hidden; i++) hid.push(addNode(g, { act: rng.pick(ACTS), agg: 'sum', bias: rng.normal() * 0.5 }));
  const ins = g.nodes.filter((n) => n.kind === 'in');
  const outs = g.nodes.filter((n) => n.kind === 'out');
  for (const h of hid) for (const i of ins) if (rng.chance(density)) connect(g, i.id, h.id, rng.normal() * 1.5);
  for (const o of outs) {
    for (const h of hid) if (rng.chance(density + 0.2)) connect(g, h.id, o.id, rng.normal() * 1.5);
    for (const i of ins) if (rng.chance(density * 0.3)) connect(g, i.id, o.id, rng.normal());
  }
  return g;
}
