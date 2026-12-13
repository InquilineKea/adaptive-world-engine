/**
 * Signed distance fields / implicit surfaces and a surface-nets mesher.
 * Bodies become meshes only at the last moment, for display: geometry is a function.
 */
export type Sdf = (x: number, y: number, z: number) => number;

export const sdSphere = (cx: number, cy: number, cz: number, r: number): Sdf => (x, y, z) => Math.hypot(x - cx, y - cy, z - cz) - r;
export function sdCapsule(a: [number, number, number], b: [number, number, number], r: number): Sdf {
  const bx = b[0] - a[0], by = b[1] - a[1], bz = b[2] - a[2];
  const bb = bx * bx + by * by + bz * bz || 1e-12;
  return (x, y, z) => {
    const px = x - a[0], py = y - a[1], pz = z - a[2];
    const h = Math.max(0, Math.min(1, (px * bx + py * by + pz * bz) / bb));
    return Math.hypot(px - bx * h, py - by * h, pz - bz * h) - r;
  };
}
export const sdTorus = (R: number, r: number): Sdf => (x, y, z) => Math.hypot(Math.hypot(x, z) - R, y) - r;
/** triply periodic minimal surface (approximate distance) */
export const sdGyroid = (scale: number, thickness: number): Sdf => (x, y, z) =>
  (Math.abs(Math.sin(x * scale) * Math.cos(y * scale) + Math.sin(y * scale) * Math.cos(z * scale) + Math.sin(z * scale) * Math.cos(x * scale)) - thickness) / scale;
export const opUnion = (...f: Sdf[]): Sdf => (x, y, z) => { let m = Infinity; for (const g of f) { const d = g(x, y, z); if (d < m) m = d; } return m; };
export const opSmoothUnion = (k: number, ...f: Sdf[]): Sdf => (x, y, z) => {
  let m = f[0](x, y, z);
  for (let i = 1; i < f.length; i++) {
    const d = f[i](x, y, z);
    const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (d - m)) / k));
    m = d + (m - d) * h - k * h * (1 - h);
  }
  return m;
};
export const opIntersect = (a: Sdf, b: Sdf): Sdf => (x, y, z) => Math.max(a(x, y, z), b(x, y, z));
export const opSubtract = (a: Sdf, b: Sdf): Sdf => (x, y, z) => Math.max(a(x, y, z), -b(x, y, z));
export const opDisplace = (a: Sdf, f: Sdf): Sdf => (x, y, z) => a(x, y, z) + f(x, y, z);

export interface Grid3 {
  data: Float32Array;
  nx: number; ny: number; nz: number;
  min: [number, number, number];
  h: number;
}
export function makeGrid(min: [number, number, number], max: [number, number, number], h: number, fill = 0): Grid3 {
  const nx = Math.max(2, Math.ceil((max[0] - min[0]) / h) + 1), ny = Math.max(2, Math.ceil((max[1] - min[1]) / h) + 1), nz = Math.max(2, Math.ceil((max[2] - min[2]) / h) + 1);
  const data = new Float32Array(nx * ny * nz);
  if (fill) data.fill(fill);
  return { data, nx, ny, nz, min, h };
}
export function sampleSdf(f: Sdf, g: Grid3): Grid3 {
  let i = 0;
  for (let z = 0; z < g.nz; z++) for (let y = 0; y < g.ny; y++) for (let x = 0; x < g.nx; x++) g.data[i++] = f(g.min[0] + x * g.h, g.min[1] + y * g.h, g.min[2] + z * g.h);
  return g;
}

/**
 * Metaball density of points (cells): rho = sum (1 - d²/R²)³ for d < R. Returns iso - rho so the
 * surface is the zero set (negative inside), plus the index of the dominant point per voxel so
 * vertex attributes (cell fate, voltage...) can be looked up when shading.
 */
export function splatPoints(n: number, px: ArrayLike<number>, py: ArrayLike<number>, pz: ArrayLike<number>, ids: ArrayLike<number> | null, R: number, h: number, iso = 0.3, pad = 1): { grid: Grid3; owner: Int32Array } {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const e = ids ? ids[i] : i;
    if (px[e] < x0) x0 = px[e]; if (px[e] > x1) x1 = px[e];
    if (py[e] < y0) y0 = py[e]; if (py[e] > y1) y1 = py[e];
    if (pz[e] < z0) z0 = pz[e]; if (pz[e] > z1) z1 = pz[e];
  }
  if (!n) x0 = y0 = z0 = x1 = y1 = z1 = 0;
  const m = R + pad * h;
  const grid = makeGrid([x0 - m, y0 - m, z0 - m], [x1 + m, y1 + m, z1 + m], h);
  const { nx, ny, nz, data } = grid;
  const owner = new Int32Array(data.length).fill(-1);
  const best = new Float32Array(data.length);
  const r = Math.ceil(R / h), R2 = R * R;
  for (let i = 0; i < n; i++) {
    const e = ids ? ids[i] : i;
    const gx = (px[e] - grid.min[0]) / h, gy = (py[e] - grid.min[1]) / h, gz = (pz[e] - grid.min[2]) / h;
    const ix = Math.round(gx), iy = Math.round(gy), iz = Math.round(gz);
    for (let z = Math.max(0, iz - r); z <= Math.min(nz - 1, iz + r); z++)
      for (let y = Math.max(0, iy - r); y <= Math.min(ny - 1, iy + r); y++)
        for (let x = Math.max(0, ix - r); x <= Math.min(nx - 1, ix + r); x++) {
          const dx = (x - gx) * h, dy = (y - gy) * h, dz = (z - gz) * h;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= R2) continue;
          const w = 1 - d2 / R2, w3 = w * w * w;
          const k = x + nx * (y + ny * z);
          data[k] += w3;
          if (w3 > best[k]) { best[k] = w3; owner[k] = e; }
        }
  }
  for (let k = 0; k < data.length; k++) data[k] = iso - data[k];
  return { grid, owner };
}

export interface Mesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** voxel index of each vertex (for attribute lookup through `owner`) */
  voxel: Int32Array;
}

const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];

/** Naive surface nets: one vertex per sign-changing voxel, quads across sign-changing edges. */
export function surfaceNets(g: Grid3): Mesh {
  const { nx, ny, nz, data, h, min } = g;
  const vid = new Int32Array(nx * ny * nz).fill(-1);
  const pos: number[] = [], vox: number[] = [], idx: number[] = [];
  const c = new Float32Array(8);
  for (let z = 0; z < nz - 1; z++)
    for (let y = 0; y < ny - 1; y++)
      for (let x = 0; x < nx - 1; x++) {
        let mask = 0;
        for (let q = 0; q < 8; q++) {
          const v = data[x + (q & 1) + nx * (y + ((q >> 1) & 1) + ny * (z + (q >> 2)))];
          c[q] = v;
          if (v < 0) mask |= 1 << q;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, n = 0;
        for (const [a, b] of EDGES) {
          if (c[a] < 0 === c[b] < 0) continue;
          const t = c[a] / (c[a] - c[b]);
          sx += (a & 1) + t * ((b & 1) - (a & 1));
          sy += ((a >> 1) & 1) + t * (((b >> 1) & 1) - ((a >> 1) & 1));
          sz += (a >> 2) + t * ((b >> 2) - (a >> 2));
          n++;
        }
        const k = x + nx * (y + ny * z);
        vid[k] = pos.length / 3;
        pos.push(min[0] + (x + sx / n) * h, min[1] + (y + sy / n) * h, min[2] + (z + sz / n) * h);
        vox.push(k);
      }
  const quad = (a: number, b: number, c2: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c2 < 0 || d < 0) return;
    if (flip) idx.push(a, c2, b, a, d, c2);
    else idx.push(a, b, c2, a, c2, d);
  };
  for (let z = 1; z < nz - 1; z++)
    for (let y = 1; y < ny - 1; y++)
      for (let x = 1; x < nx - 1; x++) {
        const k = x + nx * (y + ny * z);
        const v = data[k] < 0;
        if (v !== data[k + 1] < 0) quad(vid[k - nx - nx * ny], vid[k - nx * ny], vid[k], vid[k - nx], v);
        if (v !== data[k + nx] < 0) quad(vid[k - 1 - nx * ny], vid[k - 1], vid[k], vid[k - nx * ny], v);
        if (v !== data[k + nx * ny] < 0) quad(vid[k - 1 - nx], vid[k - nx], vid[k], vid[k - 1], v);
      }
  // normals from the field gradient (smooth, independent of triangulation)
  const positions = new Float32Array(pos), normals = new Float32Array(pos.length);
  const S = (x: number, y: number, z: number) => data[Math.max(0, Math.min(nx - 1, x)) + nx * (Math.max(0, Math.min(ny - 1, y)) + ny * Math.max(0, Math.min(nz - 1, z)))];
  for (let i = 0; i < vox.length; i++) {
    const x = Math.round((positions[i * 3] - min[0]) / h), y = Math.round((positions[i * 3 + 1] - min[1]) / h), z = Math.round((positions[i * 3 + 2] - min[2]) / h);
    const gx = S(x + 1, y, z) - S(x - 1, y, z), gy = S(x, y + 1, z) - S(x, y - 1, z), gz = S(x, y, z + 1) - S(x, y, z - 1);
    const l = Math.hypot(gx, gy, gz) || 1;
    normals[i * 3] = gx / l; normals[i * 3 + 1] = gy / l; normals[i * 3 + 2] = gz / l;
  }
  return { positions, normals, indices: new Uint32Array(idx), voxel: new Int32Array(vox) };
}

/** Enclosed volume of a closed mesh (divergence theorem); used to validate the mesher. */
export function meshVolume(m: Mesh): number {
  const p = m.positions, ix = m.indices;
  let v = 0;
  for (let i = 0; i < ix.length; i += 3) {
    const a = ix[i] * 3, b = ix[i + 1] * 3, c = ix[i + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return Math.abs(v) / 6;
}

/**
 * Close-packed points inside an implicit surface, spaced so that grafted cells start near
 * mechanical rest. `half` is the half-extent of the box searched.
 */
export function packPoints(f: Sdf, spacing: number, half: [number, number, number], max = Infinity): number[][] {
  const pts: number[][] = [];
  const nx = Math.ceil(half[0] / spacing) + 1, ny = Math.ceil(half[1] / (spacing * 0.87)) + 1, nz = Math.ceil(half[2] / (spacing * 0.82)) + 1;
  for (let k = -nz; k <= nz; k++) for (let j = -ny; j <= ny; j++) for (let i = -nx; i <= nx; i++) {
    const x = (i + 0.5 * (j & 1) + 0.5 * (k & 1)) * spacing, y = j * spacing * 0.87, z = k * spacing * 0.82;
    if (f(x, y, z) < 0) pts.push([x, y, z]);
  }
  const stride = Math.ceil(pts.length / max);
  return stride > 1 ? pts.filter((_, i) => i % stride === 0) : pts;
}
