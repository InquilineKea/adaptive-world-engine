import { compileCppn, Cppn } from './cppn';

/**
 * HyperNEAT: a CPPN paints the weights of a larger network laid out in space.
 * weight(i -> j) = cppn(x_i, y_i, x_j, y_j, dist, 1), expressed only if |w| > threshold.
 * Geometry of the substrate (sensors on the left, motors on the right...) becomes
 * regularity in the wiring (symmetry, repetition, locality).
 */
export interface Substrate {
  inputs: [number, number][];
  hidden: [number, number][];
  outputs: [number, number][];
  recurrent?: boolean;
}
export const SUBSTRATE_INPUTS = ['x1', 'y1', 'x2', 'y2', 'dist', 'bias'];
export const SUBSTRATE_OUTPUTS = ['weight', 'nodeBias'];

export interface Brain {
  nIn: number;
  nHid: number;
  nOut: number;
  /** dense row-major weights */
  wIH: Float32Array;
  wHH: Float32Array | null;
  wHO: Float32Array;
  bH: Float32Array;
  bO: Float32Array;
  /** number of expressed connections */
  links: number;
}

export function buildBrain(cppn: Cppn, s: Substrate, threshold = 0.2, scale = 3): Brain {
  const net = compileCppn(cppn);
  const inp = new Float64Array(6), out = new Float64Array(2);
  let links = 0;
  const q = (a: [number, number], b: [number, number], k: number): number => {
    inp[0] = a[0]; inp[1] = a[1]; inp[2] = b[0]; inp[3] = b[1];
    inp[4] = Math.hypot(a[0] - b[0], a[1] - b[1]); inp[5] = 1;
    net.eval(inp, out);
    const v = out[k];
    if (k === 1) return Number.isFinite(v) ? Math.max(-scale, Math.min(scale, v)) : 0;
    if (!(Math.abs(v) > threshold)) return 0;
    links++;
    return Math.max(-scale, Math.min(scale, (v - Math.sign(v) * threshold) * scale));
  };
  const nIn = s.inputs.length, nHid = s.hidden.length, nOut = s.outputs.length;
  const b: Brain = { nIn, nHid, nOut, wIH: new Float32Array(nIn * nHid), wHH: s.recurrent ? new Float32Array(nHid * nHid) : null, wHO: new Float32Array(nHid * nOut), bH: new Float32Array(nHid), bO: new Float32Array(nOut), links: 0 };
  for (let h = 0; h < nHid; h++) {
    for (let i = 0; i < nIn; i++) b.wIH[h * nIn + i] = q(s.inputs[i], s.hidden[h], 0);
    if (b.wHH) for (let g = 0; g < nHid; g++) b.wHH[h * nHid + g] = q(s.hidden[g], s.hidden[h], 0);
    b.bH[h] = q(s.hidden[h], s.hidden[h], 1);
  }
  for (let o = 0; o < nOut; o++) {
    for (let h = 0; h < nHid; h++) b.wHO[o * nHid + h] = q(s.hidden[h], s.outputs[o], 0);
    b.bO[o] = q(s.outputs[o], s.outputs[o], 1);
  }
  b.links = links;
  return b;
}

/** One brain tick. `hid` is persistent hidden state (memory when the substrate is recurrent). */
export function thinkBrain(b: Brain, input: ArrayLike<number>, hid: Float32Array, hidOff: number, out: Float32Array | number[], tmp: Float32Array): void {
  const { nIn, nHid, nOut } = b;
  for (let h = 0; h < nHid; h++) {
    let s = b.bH[h];
    const r = h * nIn;
    for (let i = 0; i < nIn; i++) s += b.wIH[r + i] * input[i];
    if (b.wHH) {
      const rr = h * nHid;
      for (let g = 0; g < nHid; g++) s += b.wHH[rr + g] * hid[hidOff + g];
    }
    tmp[h] = Math.tanh(s);
  }
  for (let h = 0; h < nHid; h++) hid[hidOff + h] = tmp[h];
  for (let o = 0; o < nOut; o++) {
    let s = b.bO[o];
    const r = o * nHid;
    for (let h = 0; h < nHid; h++) s += b.wHO[r + h] * tmp[h];
    out[o] = Math.tanh(s);
  }
}

/** Left/right mirror symmetry of the input->hidden wiring, in [0,1]; 1 = perfectly symmetric. */
export function wiringSymmetry(b: Brain, s: Substrate): number {
  const mirror = (pts: [number, number][], i: number) => pts.findIndex((p) => Math.abs(p[0] + pts[i][0]) < 1e-6 && Math.abs(p[1] - pts[i][1]) < 1e-6);
  let diff = 0, norm = 0;
  for (let h = 0; h < b.nHid; h++) {
    const hm = mirror(s.hidden, h);
    if (hm < 0) continue;
    for (let i = 0; i < b.nIn; i++) {
      const im = mirror(s.inputs, i);
      if (im < 0) continue;
      const a = b.wIH[h * b.nIn + i], c = b.wIH[hm * b.nIn + im];
      diff += Math.abs(a - c);
      norm += Math.abs(a) + Math.abs(c);
    }
  }
  return norm > 0 ? 1 - diff / norm : 1;
}
