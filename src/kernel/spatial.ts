/**
 * Uniform spatial hash rebuilt by counting sort. Deterministic: candidates are returned in a
 * fixed order for a fixed insertion order. Works for 2D (z omitted) and 3D.
 */
export class SpatialHash {
  private starts: Int32Array;
  private items = new Int32Array(0);
  private keys = new Int32Array(0);
  private mask: number;
  private inv: number;
  private visited = new Int32Array(64);
  count = 0;

  constructor(
    public cellSize: number,
    tableSize = 4096,
  ) {
    let n = 16;
    while (n < tableSize) n <<= 1;
    this.mask = n - 1;
    this.starts = new Int32Array(n + 1);
    this.inv = 1 / cellSize;
  }

  private key(ix: number, iy: number, iz: number): number {
    return (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) & this.mask;
  }

  build(ids: ArrayLike<number>, x: ArrayLike<number>, y: ArrayLike<number>, z?: ArrayLike<number>): void {
    const n = ids.length;
    this.count = n;
    this.inv = 1 / this.cellSize;
    if (this.items.length < n) {
      this.items = new Int32Array(Math.max(n, this.items.length * 2));
      this.keys = new Int32Array(this.items.length);
    }
    const starts = this.starts;
    starts.fill(0);
    const inv = this.inv;
    for (let i = 0; i < n; i++) {
      const e = ids[i];
      const k = this.key(Math.floor(x[e] * inv), Math.floor(y[e] * inv), z ? Math.floor(z[e] * inv) : 0);
      this.keys[i] = k;
      starts[k + 1]++;
    }
    for (let k = 0; k < this.mask + 1; k++) starts[k + 1] += starts[k];
    // stable fill (reverse iteration keeps ascending order inside each bucket)
    const cursor = starts.slice(1);
    for (let i = n - 1; i >= 0; i--) this.items[--cursor[this.keys[i]]] = ids[i];
  }

  /**
   * Collect candidates whose cell overlaps the sphere/disk of radius r. Callers must still do the
   * exact distance test. Returns the number of ids written to `out`.
   */
  query(px: number, py: number, pz: number, r: number, out: number[]): number {
    const inv = this.inv;
    const x0 = Math.floor((px - r) * inv);
    const x1 = Math.floor((px + r) * inv);
    const y0 = Math.floor((py - r) * inv);
    const y1 = Math.floor((py + r) * inv);
    const z0 = Math.floor((pz - r) * inv);
    const z1 = Math.floor((pz + r) * inv);
    let n = 0;
    let nv = 0;
    const cells = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
    if (this.visited.length < cells) this.visited = new Int32Array(cells * 2);
    const visited = this.visited;
    for (let iz = z0; iz <= z1; iz++)
      for (let iy = y0; iy <= y1; iy++)
        for (let ix = x0; ix <= x1; ix++) {
          const k = this.key(ix, iy, iz);
          let seen = false;
          for (let v = 0; v < nv; v++)
            if (visited[v] === k) {
              seen = true;
              break;
            }
          if (seen) continue;
          visited[nv++] = k;
          const end = this.starts[k + 1];
          for (let i = this.starts[k]; i < end; i++) out[n++] = this.items[i];
        }
    return n;
  }
}
