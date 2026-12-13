/**
 * Tiny safe expression language for user-programmable laws.
 *   numbers, identifiers, + - * / ^, unary -, comparisons (-> 0/1), && ||, cond ? a : b, calls.
 * Expressions are parsed to an AST, identifiers are checked against a whitelist, and code is
 * emitted from the AST (never from user text), for JavaScript and for WGSL.
 */
export type Node =
  | { k: 'num'; v: number }
  | { k: 'id'; name: string }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'cond'; c: Node; a: Node; b: Node }
  | { k: 'call'; fn: string; args: Node[] };

export const FUNCTIONS: Record<string, { arity: number; js: string; wgsl: string }> = {
  sin: { arity: 1, js: 'Math.sin', wgsl: 'sin' },
  cos: { arity: 1, js: 'Math.cos', wgsl: 'cos' },
  tan: { arity: 1, js: 'Math.tan', wgsl: 'tan' },
  tanh: { arity: 1, js: 'Math.tanh', wgsl: 'tanh' },
  exp: { arity: 1, js: 'Math.exp', wgsl: 'exp' },
  log: { arity: 1, js: 'Math.log', wgsl: 'log' },
  sqrt: { arity: 1, js: 'Math.sqrt', wgsl: 'sqrt' },
  abs: { arity: 1, js: 'Math.abs', wgsl: 'abs' },
  floor: { arity: 1, js: 'Math.floor', wgsl: 'floor' },
  sign: { arity: 1, js: 'Math.sign', wgsl: 'sign' },
  min: { arity: 2, js: 'Math.min', wgsl: 'min' },
  max: { arity: 2, js: 'Math.max', wgsl: 'max' },
  pow: { arity: 2, js: 'Math.pow', wgsl: 'pow' },
  atan2: { arity: 2, js: 'Math.atan2', wgsl: 'atan2' },
  step: { arity: 1, js: '__step', wgsl: 'e_step' },
  gauss: { arity: 1, js: '__gauss', wgsl: 'e_gauss' },
  clamp: { arity: 3, js: '__clamp', wgsl: 'clamp' },
  mix: { arity: 3, js: '__mix', wgsl: 'mix' },
  smoothstep: { arity: 3, js: '__smooth', wgsl: 'smoothstep' },
};

export const JS_PRELUDE = `
const __step=(x)=>x>0?1:0, __gauss=(x)=>Math.exp(-x*x), __clamp=(x,a,b)=>x<a?a:x>b?b:x,
__mix=(a,b,t)=>a+(b-a)*t, __smooth=(a,b,x)=>{const t=__clamp((x-a)/(b-a),0,1);return t*t*(3-2*t);};
`;
export const WGSL_PRELUDE = `
fn e_step(x: f32) -> f32 { return select(0.0, 1.0, x > 0.0); }
fn e_gauss(x: f32) -> f32 { return exp(-x * x); }
`;

export class ExprError extends Error {}

export function parse(src: string): Node {
  const toks: string[] = [];
  const re = /\s*(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+|[A-Za-z_][A-Za-z_0-9]*|<=|>=|==|!=|&&|\|\||[-+*/^()<>,?:!])/y;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) throw new ExprError(`unexpected "${src.slice(pos, pos + 8)}" at ${pos}`);
    toks.push(m[1]);
    pos = re.lastIndex;
  }
  let i = 0;
  const peek = () => toks[i];
  const eat = (t?: string) => {
    if (t !== undefined && toks[i] !== t) throw new ExprError(`expected "${t}" but found "${toks[i] ?? 'end'}"`);
    return toks[i++];
  };
  const binary = (next: () => Node, ops: string[]) => (): Node => {
    let a = next();
    while (ops.includes(peek())) a = { k: 'bin', op: eat(), a, b: next() };
    return a;
  };
  const primary = (): Node => {
    const t = eat();
    if (t === undefined) throw new ExprError('unexpected end of expression');
    if (t === '(') {
      const e = ternary();
      eat(')');
      return e;
    }
    if (/^[\d.]/.test(t)) return { k: 'num', v: parseFloat(t) };
    if (/^[A-Za-z_]/.test(t)) {
      if (peek() === '(') {
        eat('(');
        const args: Node[] = [];
        if (peek() !== ')')
          do args.push(ternary());
          while (peek() === ',' && eat());
        eat(')');
        const f = FUNCTIONS[t];
        if (!f) throw new ExprError(`unknown function "${t}"`);
        if (f.arity !== args.length) throw new ExprError(`${t}() takes ${f.arity} argument(s)`);
        return { k: 'call', fn: t, args };
      }
      return { k: 'id', name: t };
    }
    throw new ExprError(`unexpected "${t}"`);
  };
  const power = (): Node => {
    const a = primary();
    if (peek() === '^') {
      eat();
      return { k: 'bin', op: '^', a, b: unary() };
    }
    return a;
  };
  const unary = (): Node => {
    if (peek() === '-' || peek() === '!') return { k: 'un', op: eat(), a: unary() };
    if (peek() === '+') {
      eat();
      return unary();
    }
    return power();
  };
  const mul = binary(unary, ['*', '/']);
  const add = binary(mul, ['+', '-']);
  const cmp = binary(add, ['<', '>', '<=', '>=', '==', '!=']);
  const and = binary(cmp, ['&&']);
  const or = binary(and, ['||']);
  const ternary = (): Node => {
    const c = or();
    if (peek() === '?') {
      eat();
      const a = ternary();
      eat(':');
      return { k: 'cond', c, a, b: ternary() };
    }
    return c;
  };
  const out = ternary();
  if (i < toks.length) throw new ExprError(`unexpected "${toks[i]}"`);
  return out;
}

export function identifiers(n: Node, out = new Set<string>()): Set<string> {
  switch (n.k) {
    case 'id':
      out.add(n.name);
      break;
    case 'un':
      identifiers(n.a, out);
      break;
    case 'bin':
      identifiers(n.a, out);
      identifiers(n.b, out);
      break;
    case 'cond':
      identifiers(n.c, out);
      identifiers(n.a, out);
      identifiers(n.b, out);
      break;
    case 'call':
      n.args.forEach((a) => identifiers(a, out));
  }
  return out;
}

type Resolve = (name: string) => string | null;
const numLit = (v: number, wgsl: boolean) => {
  if (!wgsl) return `(${v})`;
  const s = String(v);
  return /[.e]/.test(s) ? `(${s})` : `(${s}.0)`;
};

function emit(n: Node, resolve: Resolve, wgsl: boolean): string {
  const e = (x: Node) => emit(x, resolve, wgsl);
  const bool = (x: Node) => (wgsl ? `(${e(x)} != 0.0)` : `(${e(x)} !== 0)`);
  const fromBool = (s: string) => (wgsl ? `select(0.0, 1.0, ${s})` : `(${s} ? 1 : 0)`);
  switch (n.k) {
    case 'num':
      return numLit(n.v, wgsl);
    case 'id': {
      if (n.name === 'pi') return numLit(Math.PI, wgsl);
      const r = resolve(n.name);
      if (r === null) throw new ExprError(`unknown identifier "${n.name}"`);
      return r;
    }
    case 'un':
      return n.op === '-' ? `(-${e(n.a)})` : fromBool(`!${bool(n.a)}`);
    case 'bin':
      switch (n.op) {
        case '^':
          return wgsl ? `pow(${e(n.a)}, ${e(n.b)})` : `Math.pow(${e(n.a)}, ${e(n.b)})`;
        case '&&':
        case '||':
          return fromBool(`(${bool(n.a)} ${n.op} ${bool(n.b)})`);
        case '<':
        case '>':
        case '<=':
        case '>=':
          return fromBool(`(${e(n.a)} ${n.op} ${e(n.b)})`);
        case '==':
        case '!=':
          return fromBool(`(${e(n.a)} ${n.op}${wgsl ? '' : '='} ${e(n.b)})`);
        default:
          return `(${e(n.a)} ${n.op} ${e(n.b)})`;
      }
    case 'cond':
      return wgsl ? `select(${e(n.b)}, ${e(n.a)}, ${bool(n.c)})` : `(${bool(n.c)} ? ${e(n.a)} : ${e(n.b)})`;
    case 'call': {
      const f = FUNCTIONS[n.fn];
      return `${wgsl ? f.wgsl : f.js}(${n.args.map(e).join(', ')})`;
    }
  }
}

export const toJS = (n: Node, resolve: Resolve) => emit(n, resolve, false);
export const toWGSL = (n: Node, resolve: Resolve) => emit(n, resolve, true);

/** Compile a standalone scalar function of named variables (used by editors and tests). */
export function compileScalar(src: string, vars: string[]): (...args: number[]) => number {
  const ast = parse(src);
  const body = toJS(ast, (name) => (vars.includes(name) ? `v_${name}` : null));
  return new Function(...vars.map((v) => `v_${v}`), `${JS_PRELUDE} return ${body};`) as any;
}
