import { Rng } from '../kernel/rng';

/**
 * Parametric-free, stochastic, bracketed L-systems + a 3D turtle. Output is a list of segments
 * that can be drawn directly, turned into an SDF (sdf.ts) or used to seed tissue.
 */
export interface LRule {
  from: string;
  to: string;
  /** relative weight among rules with the same `from` (stochastic L-system) */
  p?: number;
}
export interface LSystem {
  axiom: string;
  rules: LRule[];
  iterations: number;
  angle: number; // degrees
  step: number;
  /** length multiplier per bracket depth */
  taper: number;
}
export interface Segment {
  a: [number, number, number];
  b: [number, number, number];
  depth: number;
  radius: number;
}

export function expandLSystem(l: LSystem, rng: Rng, maxLength = 200000): string {
  const by = new Map<string, LRule[]>();
  for (const r of l.rules) if (r.from.length === 1) (by.get(r.from) ?? by.set(r.from, []).get(r.from)!).push(r);
  let s = l.axiom;
  for (let it = 0; it < l.iterations; it++) {
    let out = '';
    for (const ch of s) {
      const rs = by.get(ch);
      if (!rs) out += ch;
      else if (rs.length === 1) out += rs[0].to;
      else {
        let total = 0;
        for (const r of rs) total += r.p ?? 1;
        let x = rng.next() * total, pick = rs[rs.length - 1];
        for (const r of rs) { x -= r.p ?? 1; if (x <= 0) { pick = r; break; } }
        out += pick.to;
      }
      if (out.length > maxLength) return out.slice(0, maxLength);
    }
    s = out;
  }
  return s;
}

type V3 = [number, number, number];
const rot = (v: V3, k: V3, a: number): V3 => {
  const c = Math.cos(a), s = Math.sin(a), d = (k[0] * v[0] + k[1] * v[1] + k[2] * v[2]) * (1 - c);
  return [
    v[0] * c + (k[1] * v[2] - k[2] * v[1]) * s + k[0] * d,
    v[1] * c + (k[2] * v[0] - k[0] * v[2]) * s + k[1] * d,
    v[2] * c + (k[0] * v[1] - k[1] * v[0]) * s + k[2] * d,
  ];
};

/**
 * Turtle alphabet: F G = draw forward, f = move, + - = yaw, & ^ = pitch, \ / = roll,
 * | = turn around, [ ] = push/pop. Other symbols are ignored (usable as rewriting variables).
 */
export function turtle(s: string, l: Pick<LSystem, 'angle' | 'step' | 'taper'>): Segment[] {
  const segs: Segment[] = [];
  const a = (l.angle * Math.PI) / 180;
  let pos: V3 = [0, 0, 0], h: V3 = [0, 1, 0], left: V3 = [-1, 0, 0], up: V3 = [0, 0, 1], depth = 0;
  const stack: { pos: V3; h: V3; left: V3; up: V3; depth: number }[] = [];
  for (const ch of s) {
    switch (ch) {
      case 'F': case 'G': {
        const len = l.step * Math.pow(l.taper, depth);
        const b: V3 = [pos[0] + h[0] * len, pos[1] + h[1] * len, pos[2] + h[2] * len];
        segs.push({ a: pos, b, depth, radius: 0.25 * l.step * Math.pow(l.taper, depth) });
        pos = b;
        break;
      }
      case 'f': pos = [pos[0] + h[0] * l.step, pos[1] + h[1] * l.step, pos[2] + h[2] * l.step]; break;
      case '+': h = rot(h, up, a); left = rot(left, up, a); break;
      case '-': h = rot(h, up, -a); left = rot(left, up, -a); break;
      case '&': h = rot(h, left, a); up = rot(up, left, a); break;
      case '^': h = rot(h, left, -a); up = rot(up, left, -a); break;
      case '\\': left = rot(left, h, a); up = rot(up, h, a); break;
      case '/': left = rot(left, h, -a); up = rot(up, h, -a); break;
      case '|': h = rot(h, up, Math.PI); left = rot(left, up, Math.PI); break;
      case '[': stack.push({ pos, h, left, up, depth }); depth++; break;
      case ']': { const t = stack.pop(); if (t) ({ pos, h, left, up, depth } = t); break; }
    }
  }
  return segs;
}

export const LSYSTEM_PRESETS: Record<string, LSystem> = {
  coral: { axiom: 'X', rules: [{ from: 'X', to: 'F[+X][-X]/[&X]FX', p: 2 }, { from: 'X', to: 'F[&X]\\[+X]' }, { from: 'F', to: 'FF', p: 1 }, { from: 'F', to: 'F', p: 2 }], iterations: 5, angle: 27, step: 1, taper: 0.86 },
  fern: { axiom: 'X', rules: [{ from: 'X', to: 'F+[[X]-X]-F[-FX]+X' }, { from: 'F', to: 'FF' }], iterations: 5, angle: 25, step: 0.5, taper: 0.95 },
  radiolarian: { axiom: '[A]|[A]&[A]|[A]^^[A]|[A]', rules: [{ from: 'A', to: 'F[+A][-A][&A][^A]' }], iterations: 3, angle: 38, step: 1.6, taper: 0.62 },
};
