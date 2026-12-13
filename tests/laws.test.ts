import { describe, expect, it } from 'vitest';
import { World, Rng } from '../src/kernel';
import { FieldSet, LawStack, LawSpec, lawsPlugin, compileScalar, parse, toWGSL, stackProvenance, lawStack } from '../src/laws';

const mk = (fs: FieldSet, spec: LawSpec, seed = 1) => {
  const r = new Rng(seed);
  return new LawStack(fs, spec, () => r);
};
const op = (type: string, params: any, extra: any = {}) => ({ id: type + Math.random(), type, params, ...extra });

describe('expression language', () => {
  it('parses precedence, functions, comparisons, ternaries', () => {
    expect(compileScalar('1 + 2 * 3 ^ 2', [])()).toBe(19);
    expect(compileScalar('-a^2', ['a'])(3)).toBe(-9);
    expect(compileScalar('a > 2 && b < 1 ? 10 : 20', ['a', 'b'])(3, 0)).toBe(10);
    expect(compileScalar('clamp(a, 0, 1) + step(a) + gauss(0)', ['a'])(5)).toBe(3);
    expect(compileScalar('2e-1 + .5', [])()).toBeCloseTo(0.7);
  });
  it('rejects unknown identifiers, functions and injection attempts', () => {
    expect(() => compileScalar('foo + 1', [])).toThrow(/unknown identifier/);
    expect(() => compileScalar('alert(1)', [])).toThrow(/unknown function/);
    expect(() => compileScalar('1; process.exit()', [])).toThrow();
    expect(() => compileScalar('a.b', ['a'])).toThrow();
  });
  it('emits WGSL', () => {
    expect(toWGSL(parse('u*v^2 + (x > 0.5 ? 1 : 0)'), (n) => n)).toBe('((u * pow(v, (2.0))) + select((0.0), (1.0), (select(0.0, 1.0, (x > (0.5))) != 0.0)))');
  });
});

describe('physical validation', () => {
  it('diffusion: sine mode decays as exp(-D k^2 t), mass conserved', () => {
    const N = 64, D = 0.8, dt = 0.05;
    const fs = new FieldSet(N, 4, 1, true);
    const u = fs.add('u');
    const k = (2 * Math.PI) / N;
    for (let j = 0; j < 4; j++) for (let i = 0; i < N; i++) u[j * N + i] = 1 + Math.sin(k * (i + 0.5));
    const m0 = fs.total(u);
    const st = mk(fs, { operators: [op('diffusion', { field: 'u', D })] });
    const T = 200;
    for (let s = 0; s < T / dt; s++) st.step(dt, s * dt);
    let amp = 0;
    for (let i = 0; i < N; i++) amp = Math.max(amp, u[i] - 1);
    const exact = Math.exp(-D * k * k * T);
    expect(Math.abs(amp - exact) / exact).toBeLessThan(0.01);
    expect(Math.abs(fs.total(u) - m0) / m0).toBeLessThan(1e-5);
  });
  it('diffusion: no flux through walls, auto-substeps keep stiff D stable', () => {
    const fs = new FieldSet(32, 32, 1, false);
    const u = fs.add('u');
    for (let j = 0; j < 32; j++) fs.material[j * 32 + 16] = 1;
    u[16 * 32 + 5] = 100;
    const st = mk(fs, { operators: [op('diffusion', { field: 'u', D: 4 })] });
    for (let s = 0; s < 400; s++) st.step(0.2, s * 0.2);
    expect(st.substeps).toBeGreaterThan(1);
    let right = 0, left = 0;
    for (let j = 0; j < 32; j++) for (let i = 0; i < 32; i++) (i > 16 ? (right += u[j * 32 + i]) : i < 16 ? (left += u[j * 32 + i]) : 0);
    expect(right).toBe(0);
    expect(left).toBeCloseTo(100, 2);
    expect(Math.max(...u)).toBeLessThan(0.3);
  });
  it('advection: pulse centroid moves at v, mass conserved', () => {
    const N = 128, v = 0.6, dt = 0.1;
    const fs = new FieldSet(N, 2, 1, true);
    const u = fs.add('u');
    for (let j = 0; j < 2; j++) for (let i = 0; i < N; i++) u[j * N + i] = Math.exp(-((i - 30) ** 2) / 30);
    const centroid = () => { let a = 0, b = 0; for (let i = 0; i < N; i++) { a += i * u[i]; b += u[i]; } return a / b; };
    const c0 = centroid(), m0 = fs.total(u);
    const st = mk(fs, { operators: [op('advection', { field: 'u', vx: String(v), vy: '0' })] });
    for (let s = 0; s < 500; s++) st.step(dt, s * dt);
    expect(centroid() - c0).toBeCloseTo(v * 50, 1);
    expect(fs.total(u)).toBeCloseTo(m0, 3);
  });
  it('kuramoto: two oscillators lock iff |dw| <= 2K with lag asin(dw/2K)', () => {
    const run = (dw: number, K: number) => {
      const fs = new FieldSet(2, 1, 1, false);
      const th = fs.add('theta');
      fs.add('w'); fs.get('w')[1] = dw;
      const st = mk(fs, { operators: [op('kuramoto', { field: 'theta', omega: 'w', K, topology: 'lattice' })] });
      for (let s = 0; s < 40000; s++) st.step(0.005, s * 0.005);
      const before = th[1] - th[0];
      for (let s = 0; s < 4000; s++) st.step(0.005, s * 0.005);
      return { lag: th[1] - th[0], drift: Math.abs(th[1] - th[0] - before) };
    };
    const locked = run(0.6, 0.5);
    expect(locked.drift).toBeLessThan(1e-3);
    expect(locked.lag).toBeCloseTo(Math.asin(0.6), 2);
    expect(run(1.2, 0.5).drift).toBeGreaterThan(1);
  });
  it('stochastic forcing: variance = sigma^2 t', () => {
    const fs = new FieldSet(100, 100, 1, true);
    const u = fs.add('u');
    const st = mk(fs, { operators: [op('stochastic', { field: 'u', sigma: 0.3 })] }, 9);
    for (let s = 0; s < 100; s++) st.step(0.1, s * 0.1);
    let v = 0; for (const x of u) v += x * x;
    expect(v / u.length).toBeCloseTo(0.09 * 10, 1);
  });
  it('automaton: Life blinker oscillates with period 2', () => {
    const fs = new FieldSet(5, 5, 1, false);
    const u = fs.add('u');
    u[7] = u[12] = u[17] = 1;
    const st = mk(fs, { operators: [op('automaton', { field: 'u', rule: 'B3/S23', period: 1 })] });
    st.step(1, 0);
    expect([u[11], u[12], u[13], u[7], u[17]]).toEqual([1, 1, 1, 0, 0]);
    st.step(1, 1);
    expect([u[7], u[12], u[17], u[11]]).toEqual([1, 1, 1, 0]);
  });
});

describe('composition', () => {
  it('spatial masks make rules heterogeneous; exchange conserves', () => {
    const fs = new FieldSet(20, 20, 1, false);
    const u = fs.add('u', 1), v = fs.add('v', 0);
    const st = mk(fs, { operators: [op('exchange', { from: 'u', to: 'v', rate: '0.5*u', yield: 1 }, { mask: 'x < 0.5' })] });
    for (let s = 0; s < 50; s++) st.step(0.1, s * 0.1);
    expect(v[0]).toBeGreaterThan(0.8);
    expect(v[19]).toBe(0);
    expect(fs.total(u) + fs.total(v)).toBeCloseTo(400, 3);
  });
  it('adaptive feedback drives a scalar until the measured mean hits the setpoint', () => {
    const fs = new FieldSet(8, 8, 1, true);
    fs.add('u', 0); fs.scalars.p = 0;
    const st = mk(fs, { operators: [
      op('reaction', { field: 'u', expr: 'p - u' }),
      op('feedback', { scalar: 'p', measure: 'u', setpoint: 0.7, gain: 0.5, min: 0, max: 5 }),
    ] });
    for (let s = 0; s < 3000; s++) st.step(0.05, s * 0.05);
    expect(fs.get('u')[3]).toBeCloseTo(0.7, 2);
    expect(fs.scalars.p).toBeCloseTo(0.7, 2);
  });
  it('reports errors per operator without throwing, and provenance', () => {
    const fs = new FieldSet(4, 4); fs.add('u');
    const spec: LawSpec = { operators: [op('reaction', { field: 'u', expr: 'nope*2' }), op('diffusion', { field: 'u', D: 1 })] };
    const st = mk(fs, spec);
    expect(st.errors.length).toBe(1);
    expect(st.ops.length).toBe(1);
    expect(stackProvenance(spec).overall).toBe('fictional');
    expect(stackProvenance({ operators: [spec.operators[1]] }).overall).toBe('physical');
  });
  it('laws plugin is deterministic through snapshot/restore incl. noise, graph plasticity, automaton', () => {
    const make = () => {
      const w = new World({ seed: 3, dt: 0.1 });
      const fs = new FieldSet(24, 24, 1, true);
      fs.add('u'); fs.add('theta'); fs.add('c');
      const r = new Rng(1);
      for (let i = 0; i < 40; i++) { fs.graph.a.push(r.int(576)); fs.graph.b.push(r.int(576)); fs.graph.w.push(1); }
      for (let k = 0; k < 576; k++) { fs.get('theta')[k] = r.range(0, 6); fs.get('c')[k] = r.chance(0.3) ? 1 : 0; }
      w.use(lawsPlugin, { fields: fs, spec: { operators: [
        op('diffusion', { field: 'u', D: 0.3 }), op('stochastic', { field: 'u', sigma: 0.1 }),
        op('kuramoto', { field: 'theta', omega: '1+u', K: 0.4, topology: 'both', plasticity: 0.2 }),
        op('automaton', { field: 'c', rule: 'B3/S23', period: 3 }), op('graph', { field: 'u', strength: 0.2, links: 20, seed: 4 }),
      ] } });
      return w;
    };
    const a = make(); a.run(40);
    const snap = a.snapshot(); a.run(40);
    const b = make(); b.restore(snap); b.run(40);
    expect(b.hash()).toBe(a.hash());
    a.command('laws.set', { spec: { operators: [] } }); a.step();
    expect(lawStack(a).ops.length).toBe(0);
  });
});
