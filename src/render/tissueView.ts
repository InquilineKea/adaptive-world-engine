import { Ion } from '../bio/bioelectric';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Transform } from '../kernel/hierarchy';
import { World } from '../kernel/world';
import { Bonds, Body, Cell, DevProgram } from '../morpho/tissue';
import { Mesh } from '../morpho/sdf';

export type CellChannel = 'fate' | 'voltage' | 'm0' | 'm1' | 'm2' | 'energy' | 'vmem' | 'gj' | 'wound';
export interface TissueViewOptions { channel: CellChannel; cells: boolean; bonds: boolean; skin: boolean }

const RAMP = (t: number, out: THREE.Color) => {
  // ink -> teal -> amber -> white: perceptually ordered instrument ramp
  t = Math.max(0, Math.min(1, t));
  if (t < 0.5) out.setRGB(0.05 + 0.1 * t, 0.12 + 1.3 * t, 0.25 + 0.9 * t);
  else out.setRGB(0.1 + 1.8 * (t - 0.5), 0.77 + 0.3 * (t - 0.5), 0.7 - 1.0 * (t - 0.5));
  return out;
};

/**
 * Three.js view of a tissue world. It only reads world state; all edits go back through
 * world.command(...) from the tools in the UI. Bodies are drawn from cells (instanced spheres),
 * bonds, and an optional implicit skin (surface nets computed in a worker).
 */
export class TissueView {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(42, 1, 0.1, 500);
  readonly controls: OrbitControls;
  options: TissueViewOptions = { channel: 'fate', cells: true, bonds: false, skin: true };
  private cells: THREE.InstancedMesh;
  private bondLines: THREE.LineSegments;
  private skin: THREE.Mesh;
  private skinMat: THREE.MeshStandardMaterial;
  private ids: number[] = [];
  private cap = 2048;
  private tmpM = new THREE.Matrix4();
  private tmpC = new THREE.Color();
  private ray = new THREE.Raycaster();
  private marker: THREE.Mesh;
  private pattern: THREE.DataTexture | null = null;
  selected = -1;

  constructor(readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1));
    this.camera.position.set(0, -30, 22);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.scene.add(new THREE.HemisphereLight(0xcfeeff, 0x1a1030, 1.1));
    const key = new THREE.DirectionalLight(0xfff1d6, 1.6);
    key.position.set(10, -14, 24);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x66ffe0, 0.7);
    rim.position.set(-16, 12, -6);
    this.scene.add(rim);
    this.cells = this.makeCells();
    this.bondLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x7fd8c8, transparent: true, opacity: 0.35 }));
    this.bondLines.frustumCulled = false;
    this.scene.add(this.bondLines);
    this.skinMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.05, transparent: true, opacity: 0.86, side: THREE.DoubleSide });
    this.skin = new THREE.Mesh(new THREE.BufferGeometry(), this.skinMat);
    this.skin.frustumCulled = false;
    this.scene.add(this.skin);
    this.marker = new THREE.Mesh(new THREE.TorusGeometry(0.9, 0.05, 8, 40), new THREE.MeshBasicMaterial({ color: 0xffd27a }));
    this.marker.visible = false;
    this.scene.add(this.marker);
    // measuring rings: 5-unit graticule on the z=0 plane (a diagram, not scenery)
    const g = new THREE.Group();
    for (let r = 5; r <= 25; r += 5) {
      const pts = Array.from({ length: 97 }, (_, i) => new THREE.Vector3(Math.cos((i / 96) * 6.2832) * r, Math.sin((i / 96) * 6.2832) * r, 0));
      g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0x8fb8c8, transparent: true, opacity: r % 10 ? 0.07 : 0.15 })));
    }
    this.scene.add(g);
  }
  private makeCells(): THREE.InstancedMesh {
    const m = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 2), new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.02 }), this.cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.setColorAt(0, new THREE.Color(1, 1, 1));
    m.frustumCulled = false;
    m.count = 0;
    this.scene.add(m);
    return m;
  }
  resize(): void {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }
  /** color of a cell under the current channel; shared by spheres and skin */
  private colorOf(world: World, e: number, program: DevProgram, out: THREE.Color): THREE.Color {
    const C = world.view(Cell);
    switch (this.options.channel) {
      case 'fate': return out.set(program.types[C.type[e]]?.color ?? '#888');
      case 'voltage': return RAMP(C.v[e], out);
      case 'm0': return RAMP(C.m0[e], out);
      case 'm1': return RAMP(C.m1[e], out);
      case 'm2': return RAMP(C.m2[e], out);
      case 'energy': return RAMP(C.energy[e] / 2, out);
      case 'wound': return RAMP(C.w[e], out);
      // membrane voltage on a fixed scale, -90 mV (dark) to +30 mV (bright); worlds without ions fall back to V
      case 'vmem': return RAMP(world.has(e, Ion) ? (world.view(Ion).vm[e] + 90) / 120 : C.v[e], out);
      case 'gj': return RAMP(world.has(e, Ion) ? world.view(Ion).gj[e] : 0, out);
    }
  }
  render(world: World): void {
    const body = world.query(Body)[0];
    const program = body !== undefined ? (world.view(Body).program[body] as DevProgram) : null;
    const list = world.query(Cell, Transform);
    const T = world.view(Transform);
    if (list.length > this.cap) {
      this.scene.remove(this.cells);
      this.cells.dispose();
      this.cap = Math.max(this.cap * 2, list.length);
      this.cells = this.makeCells();
    }
    const r = (program?.params.r0 ?? 1) * 0.5;
    const showCells = this.options.cells && program;
    this.ids = showCells ? (list as number[]).slice() : [];
    if (showCells) {
      const scale = this.options.skin ? r * 0.55 : r * 1.05;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        this.tmpM.makeScale(scale, scale, scale).setPosition(T.x[e], T.y[e], T.z[e]);
        this.cells.setMatrixAt(i, this.tmpM);
        this.cells.setColorAt(i, this.colorOf(world, e, program!, this.tmpC));
      }
      this.cells.instanceMatrix.needsUpdate = true;
      if (this.cells.instanceColor) this.cells.instanceColor.needsUpdate = true;
    }
    this.cells.count = showCells ? list.length : 0;
    this.bondLines.visible = this.options.bonds;
    if (this.options.bonds) {
      const b = world.tryRes<Bonds>('bonds');
      const n = b ? b.n : 0;
      const pos = new Float32Array(n * 6);
      for (let k = 0; b && k < n; k++) {
        const i = b.a[k], j = b.b[k];
        pos.set([T.x[i], T.y[i], T.z[i], T.x[j], T.y[j], T.z[j]], k * 6);
      }
      this.bondLines.geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    }
    this.skin.visible = this.options.skin && this.skin.geometry.getAttribute('position') !== undefined;
    this.marker.visible = this.selected >= 0 && world.isAlive(this.selected) && world.has(this.selected, Transform);
    if (this.marker.visible) {
      this.marker.position.set(T.x[this.selected], T.y[this.selected], T.z[this.selected]);
      this.marker.quaternion.copy(this.camera.quaternion);
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
  /** positions of live cells for the skin worker, with the entity id of each point */
  cloud(world: World): { x: Float32Array; y: Float32Array; z: Float32Array; ids: Int32Array } {
    const list = world.query(Cell, Transform), T = world.view(Transform);
    const x = new Float32Array(list.length), y = new Float32Array(list.length), z = new Float32Array(list.length), ids = new Int32Array(list.length);
    list.forEach((e, i) => { x[i] = T.x[e]; y[i] = T.y[e]; z[i] = T.z[e]; ids[i] = e; });
    return { x, y, z, ids };
  }
  /** install a skin computed from `cloud`; vertices are colored through their owning cell */
  setSkin(world: World, mesh: Mesh, owner: Int32Array, ids: Int32Array): void {
    const body = world.query(Body)[0];
    if (body === undefined) return;
    const program = world.view(Body).program[body] as DevProgram;
    const nv = mesh.positions.length / 3;
    const col = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      const e = ids[owner[mesh.voxel[i]]];
      if (e !== undefined && e >= 0 && world.isAlive(e) && world.has(e, Cell)) this.colorOf(world, e, program, this.tmpC);
      else this.tmpC.setRGB(0.4, 0.5, 0.5);
      let k = 1;
      if (this.pattern) {
        // triplanar-free cheap lookup: wrap the pattern over (x+z, y+z)
        const d = this.pattern.image.data as Uint8Array, n = this.pattern.image.width;
        const px = Math.floor((((mesh.positions[3 * i] + mesh.positions[3 * i + 2]) * 4) % n + n) % n), py = Math.floor((((mesh.positions[3 * i + 1] - mesh.positions[3 * i + 2]) * 4) % n + n) % n);
        k = 0.55 + 0.75 * (d[py * n + px] / 255);
      }
      col[3 * i] = this.tmpC.r * k; col[3 * i + 1] = this.tmpC.g * k; col[3 * i + 2] = this.tmpC.b * k;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    this.skin.geometry.dispose();
    this.skin.geometry = g;
  }
  clearSkin(): void {
    this.skin.geometry.dispose();
    this.skin.geometry = new THREE.BufferGeometry();
  }
  /** reaction-diffusion pattern (v channel, 0..~0.4) modulating skin brightness */
  setPattern(uv: Float32Array | null, size: number): void {
    if (!uv) { this.pattern = null; return; }
    const d = new Uint8Array(size * size);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < size * size; i++) { const v = uv[2 * i + 1]; if (v < lo) lo = v; if (v > hi) hi = v; }
    const span = hi - lo || 1;
    for (let i = 0; i < size * size; i++) d[i] = Math.round(((uv[2 * i + 1] - lo) / span) * 255);
    this.pattern = new THREE.DataTexture(d, size, size, THREE.RedFormat);
  }
  private setRay(clientX: number, clientY: number): void {
    const r = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1), this.camera);
  }
  /** entity id of the cell under the pointer, or -1 */
  pick(world: World, clientX: number, clientY: number): number {
    this.setRay(clientX, clientY);
    const T = world.view(Transform);
    const o = this.ray.ray.origin, d = this.ray.ray.direction;
    let best = -1, bt = Infinity;
    for (const e of world.query(Cell, Transform)) {
      const px = T.x[e] - o.x, py = T.y[e] - o.y, pz = T.z[e] - o.z;
      const t = px * d.x + py * d.y + pz * d.z;
      if (t < 0 || t > bt) continue;
      const dist2 = px * px + py * py + pz * pz - t * t;
      if (dist2 < 0.45) { bt = t; best = e; }
    }
    return best;
  }
  /**
   * A scalpel stroke between two screen points defines the plane containing both view rays.
   * Returns [nx, ny, nz, d] oriented so that the smaller part of the body (the appendage) is on
   * the removed side n·p > d, or null if the stroke misses.
   */
  strokePlane(world: World, x0: number, y0: number, x1: number, y1: number): [number, number, number, number] | null {
    this.setRay(x0, y0);
    const a = this.ray.ray.direction.clone(), o = this.ray.ray.origin.clone();
    this.setRay(x1, y1);
    const n = new THREE.Vector3().crossVectors(a, this.ray.ray.direction);
    if (n.lengthSq() < 1e-10) return null;
    n.normalize();
    const d = n.dot(o);
    const T = world.view(Transform);
    let pos = 0, neg = 0;
    for (const e of world.query(Cell, Transform)) (n.x * T.x[e] + n.y * T.y[e] + n.z * T.z[e] > d ? pos++ : neg++);
    if (!pos || !neg) return null;
    return pos <= neg ? [n.x, n.y, n.z, d] : [-n.x, -n.y, -n.z, -d];
  }
  frame(radius: number): void {
    const d = Math.max(12, radius * 2.6);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.camera.position.copy(this.controls.target).addScaledVector(dir, d);
  }
  dispose(): void {
    this.controls.dispose();
    this.renderer.dispose();
  }
}
