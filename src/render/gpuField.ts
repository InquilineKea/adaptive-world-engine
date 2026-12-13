import { JS_PRELUDE, parse, toJS, toWGSL, WGSL_PRELUDE } from '../laws/expr';

/**
 * Two-species reaction-diffusion on a periodic grid, written once as expressions and compiled
 * to either a WebGPU compute shader or a JavaScript kernel (same AST, see laws/expr.ts).
 *   du/dt = Du ∇²u + f(u, v, x, y),   dv/dt = Dv ∇²v + g(u, v, x, y)
 * Used for procedural skin textures; `backend` reports which path is actually running.
 */
export interface RDSpec { f: string; g: string; Du: number; Dv: number; dt: number; params: Record<string, number> }
export const RD_PRESETS: Record<string, RDSpec> = {
  'spots (Gray–Scott)': { f: '-u*v*v + feed*(1-u)', g: 'u*v*v - (feed+kill)*v', Du: 0.16, Dv: 0.08, dt: 1, params: { feed: 0.035, kill: 0.065 } },
  'labyrinth (Gray–Scott)': { f: '-u*v*v + feed*(1-u)', g: 'u*v*v - (feed+kill)*v', Du: 0.16, Dv: 0.08, dt: 1, params: { feed: 0.029, kill: 0.057 } },
  'graded spots→stripes': { f: '-u*v*v + (feed+0.02*x)*(1-u)', g: 'u*v*v - (feed+0.02*x+kill)*v', Du: 0.16, Dv: 0.08, dt: 1, params: { feed: 0.026, kill: 0.059 } },
  'waves (FitzHugh–Nagumo-like)': { f: 'u - u*u*u - v + 0.02', g: 'eps*(u - a*v)', Du: 0.2, Dv: 0.02, dt: 0.2, params: { eps: 0.05, a: 0.8 } },
};

export interface RDSim {
  backend: 'webgpu' | 'cpu';
  size: number;
  /** advance n steps */
  step(n: number): void;
  /** current u,v interleaved (length 2*size*size); async because GPU readback is */
  read(): Promise<Float32Array>;
  dispose(): void;
}

function resolver(spec: RDSpec, wgsl: boolean) {
  return (name: string) => {
    if (name === 'u' || name === 'v' || name === 'x' || name === 'y') return name;
    if (name in spec.params) return wgsl ? `(${Number(spec.params[name]).toExponential()})` : `(${Number(spec.params[name])})`;
    return null;
  };
}
function seed(size: number, rand: () => number): Float32Array {
  const a = new Float32Array(size * size * 2);
  for (let i = 0; i < size * size; i++) { a[2 * i] = 1; a[2 * i + 1] = 0; }
  for (let s = 0; s < 24; s++) {
    const cx = Math.floor(rand() * size), cy = Math.floor(rand() * size);
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const k = ((cy + dy + size) % size) * size + ((cx + dx + size) % size);
      a[2 * k] = 0.5; a[2 * k + 1] = 0.25 + 0.1 * rand();
    }
  }
  return a;
}

export function createCpuRD(spec: RDSpec, size: number, rand: () => number): RDSim {
  const r = resolver(spec, false);
  const f = new Function('u', 'v', 'x', 'y', `${JS_PRELUDE} return ${toJS(parse(spec.f), r)};`) as (u: number, v: number, x: number, y: number) => number;
  const g = new Function('u', 'v', 'x', 'y', `${JS_PRELUDE} return ${toJS(parse(spec.g), r)};`) as typeof f;
  let a: Float32Array = seed(size, rand), b: Float32Array = new Float32Array(a.length);
  return {
    backend: 'cpu',
    size,
    step(n) {
      for (let s = 0; s < n; s++) {
        for (let j = 0; j < size; j++) {
          const up = ((j + size - 1) % size) * size, dn = ((j + 1) % size) * size, row = j * size, y = j / size;
          for (let i = 0; i < size; i++) {
            const l = (i + size - 1) % size, rr = (i + 1) % size, k = 2 * (row + i);
            const u = a[k], v = a[k + 1];
            const lu = a[2 * (row + l)] + a[2 * (row + rr)] + a[2 * (up + i)] + a[2 * (dn + i)] - 4 * u;
            const lv = a[2 * (row + l) + 1] + a[2 * (row + rr) + 1] + a[2 * (up + i) + 1] + a[2 * (dn + i) + 1] - 4 * v;
            const x = i / size;
            b[k] = u + spec.dt * (spec.Du * lu + f(u, v, x, y));
            b[k + 1] = v + spec.dt * (spec.Dv * lv + g(u, v, x, y));
          }
        }
        const t = a; a = b; b = t;
      }
    },
    read: async () => a,
    dispose() {},
  };
}

export async function createGpuRD(spec: RDSpec, size: number, rand: () => number): Promise<RDSim | null> {
  const gpu = (globalThis.navigator as any)?.gpu as GPU | undefined;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter();
  const device = await adapter?.requestDevice();
  if (!device) return null;
  const r = resolver(spec, true);
  const code = `${WGSL_PRELUDE}
@group(0) @binding(0) var<storage, read> src: array<vec2f>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec2f>;
const N: u32 = ${size}u;
fn at(i: u32, j: u32) -> vec2f { return src[(j % N) * N + (i % N)]; }
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= N || id.y >= N) { return; }
  let c = at(id.x, id.y);
  let lap = at(id.x + N - 1u, id.y) + at(id.x + 1u, id.y) + at(id.x, id.y + N - 1u) + at(id.x, id.y + 1u) - 4.0 * c;
  let u = c.x; let v = c.y;
  let x = f32(id.x) / f32(N); let y = f32(id.y) / f32(N);
  let du = ${spec.Du.toExponential()} * lap.x + ${toWGSL(parse(spec.f), r)};
  let dv = ${spec.Dv.toExponential()} * lap.y + ${toWGSL(parse(spec.g), r)};
  dst[id.y * N + id.x] = c + ${spec.dt.toExponential()} * vec2f(du, dv);
}`;
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ code });
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const bytes = size * size * 8;
  const bufs = [0, 1].map(() => device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
  device.queue.writeBuffer(bufs[0], 0, seed(size, rand) as Float32Array<ArrayBuffer>);
  const binds = [0, 1].map((i) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: bufs[i] } }, { binding: 1, resource: { buffer: bufs[1 - i] } }] }));
  if (await device.popErrorScope()) { device.destroy(); return null; }
  const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  let cur = 0, busy = false, last: Float32Array = new Float32Array(size * size * 2);
  return {
    backend: 'webgpu',
    size,
    step(n) {
      const enc = device.createCommandEncoder();
      for (let s = 0; s < n; s++) {
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, binds[cur]);
        pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8));
        pass.end();
        cur = 1 - cur;
      }
      device.queue.submit([enc.finish()]);
    },
    async read() {
      if (busy) return last;
      busy = true;
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(bufs[cur], 0, readback, 0, bytes);
      device.queue.submit([enc.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      last = new Float32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      busy = false;
      return last;
    },
    dispose() { device.destroy(); },
  };
}

/** WebGPU when available, otherwise the CPU kernel. Throws ExprError on a bad expression. */
export async function createRD(spec: RDSpec, size: number, rand: () => number = Math.random, prefer: 'auto' | 'cpu' = 'auto'): Promise<RDSim> {
  parse(spec.f); parse(spec.g);
  if (prefer === 'auto') {
    try {
      const g = await createGpuRD(spec, size, rand);
      if (g) return g;
    } catch { /* fall through to CPU */ }
  }
  return createCpuRD(spec, size, rand);
}
