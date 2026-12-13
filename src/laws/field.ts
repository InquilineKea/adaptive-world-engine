import type { Serializable } from '../kernel/world';

export interface GraphLinks {
  a: number[];
  b: number[];
  w: number[];
}

/**
 * A set of scalar fields on one shared 2D grid, plus the world geometry (`material`: 0 open,
 * 1 wall, 2.. user zones), named global scalars and an optional graph over cells.
 * World coordinates are centred: x in [-W/2, W/2], y in [-H/2, H/2].
 */
export class FieldSet implements Serializable {
  fields = new Map<string, Float32Array>();
  material: Uint8Array;
  scalars: Record<string, number> = {};
  graph: GraphLinks = { a: [], b: [], w: [] };
  /** bumps when geometry or graph is edited (compiled stacks cache static masks) */
  version = 0;

  constructor(
    public w: number,
    public h: number,
    public cell = 1,
    public wrap = false,
  ) {
    this.material = new Uint8Array(w * h);
  }

  get width(): number {
    return this.w * this.cell;
  }
  get height(): number {
    return this.h * this.cell;
  }

  add(name: string, fill = 0): Float32Array {
    let f = this.fields.get(name);
    if (!f) {
      f = new Float32Array(this.w * this.h);
      this.fields.set(name, f);
    }
    if (fill !== 0) f.fill(fill);
    return f;
  }
  get(name: string): Float32Array {
    const f = this.fields.get(name);
    if (!f) throw new Error(`field "${name}" not found`);
    return f;
  }
  names(): string[] {
    return [...this.fields.keys()];
  }

  ix(x: number): number {
    const i = Math.floor((x + this.width * 0.5) / this.cell);
    return this.wrap ? ((i % this.w) + this.w) % this.w : i < 0 ? 0 : i >= this.w ? this.w - 1 : i;
  }
  iy(y: number): number {
    const j = Math.floor((y + this.height * 0.5) / this.cell);
    return this.wrap ? ((j % this.h) + this.h) % this.h : j < 0 ? 0 : j >= this.h ? this.h - 1 : j;
  }
  index(x: number, y: number): number {
    return this.iy(y) * this.w + this.ix(x);
  }
  cellX(i: number): number {
    return (i + 0.5) * this.cell - this.width * 0.5;
  }
  cellY(j: number): number {
    return (j + 0.5) * this.cell - this.height * 0.5;
  }
  inside(x: number, y: number): boolean {
    return Math.abs(x) <= this.width * 0.5 && Math.abs(y) <= this.height * 0.5;
  }
  materialAt(x: number, y: number): number {
    return this.material[this.index(x, y)];
  }
  isWall(x: number, y: number): boolean {
    if (!this.wrap && !this.inside(x, y)) return true;
    return this.material[this.index(x, y)] === 1;
  }

  private cl(i: number, n: number): number {
    return this.wrap ? ((i % n) + n) % n : i < 0 ? 0 : i >= n ? n - 1 : i;
  }
  /** Bilinear sample at world coordinates. */
  sample(f: Float32Array, x: number, y: number): number {
    const gx = (x + this.width * 0.5) / this.cell - 0.5;
    const gy = (y + this.height * 0.5) / this.cell - 0.5;
    const i0 = Math.floor(gx);
    const j0 = Math.floor(gy);
    const fx = gx - i0;
    const fy = gy - j0;
    const a = this.cl(i0, this.w);
    const b = this.cl(i0 + 1, this.w);
    const c = this.cl(j0, this.h) * this.w;
    const d = this.cl(j0 + 1, this.h) * this.w;
    return (f[c + a] * (1 - fx) + f[c + b] * fx) * (1 - fy) + (f[d + a] * (1 - fx) + f[d + b] * fx) * fy;
  }
  /** Central-difference gradient at world coordinates. */
  gradient(f: Float32Array, x: number, y: number, out: [number, number]): [number, number] {
    const h = this.cell;
    out[0] = (this.sample(f, x + h, y) - this.sample(f, x - h, y)) / (2 * h);
    out[1] = (this.sample(f, x, y + h) - this.sample(f, x, y - h)) / (2 * h);
    return out;
  }
  /** Add `amount` (an integrated quantity) to the cell containing (x,y). */
  deposit(f: Float32Array, x: number, y: number, amount: number): void {
    f[this.index(x, y)] += amount / (this.cell * this.cell);
  }
  /** Remove up to `want` (integrated quantity) from the cell; returns what was actually taken. */
  take(f: Float32Array, x: number, y: number, want: number): number {
    const k = this.index(x, y);
    const a = this.cell * this.cell;
    const got = Math.min(want, Math.max(0, f[k]) * a);
    f[k] -= got / a;
    return got;
  }
  /** Integral of a field over open cells. */
  total(f: Float32Array): number {
    let s = 0;
    const m = this.material;
    for (let k = 0; k < f.length; k++) if (m[k] !== 1) s += f[k];
    return s * this.cell * this.cell;
  }
  /** Apply fn to every cell within radius r of (x,y). */
  brush(x: number, y: number, r: number, fn: (k: number, falloff: number) => void): void {
    const i0 = Math.floor((x - r + this.width * 0.5) / this.cell);
    const i1 = Math.floor((x + r + this.width * 0.5) / this.cell);
    const j0 = Math.floor((y - r + this.height * 0.5) / this.cell);
    const j1 = Math.floor((y + r + this.height * 0.5) / this.cell);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        if (!this.wrap && (i < 0 || j < 0 || i >= this.w || j >= this.h)) continue;
        const dx = this.cellX(i) - x;
        const dy = this.cellY(j) - y;
        const d2 = dx * dx + dy * dy;
        if (d2 > r * r) continue;
        fn(this.cl(j, this.h) * this.w + this.cl(i, this.w), 1 - Math.sqrt(d2) / Math.max(r, 1e-9));
      }
  }

  save(): any {
    return {
      w: this.w,
      h: this.h,
      cell: this.cell,
      wrap: this.wrap,
      fields: Object.fromEntries(this.fields),
      material: this.material,
      scalars: this.scalars,
      graph: this.graph,
    };
  }
  load(d: any): void {
    this.w = d.w;
    this.h = d.h;
    this.cell = d.cell;
    this.wrap = d.wrap;
    this.fields = new Map(Object.entries(d.fields as Record<string, Float32Array>));
    this.material = d.material;
    this.scalars = d.scalars;
    this.graph = d.graph;
    this.version++;
  }
}
