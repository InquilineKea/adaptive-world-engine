import { ComponentDef } from '../kernel/ecs';
import { Transform } from '../kernel/hierarchy';
import { World } from '../kernel/world';
import { FieldSet } from '../laws/field';
import type { FieldLayer } from '../games/registry';

/**
 * Sprite registry: how entities carrying a component are drawn in 2D field worlds. A new agent
 * type becomes visible by registering one function here; the view itself knows no game.
 */
export interface SpriteCtx { g: CanvasRenderingContext2D; world: World; scale: number; time: number }
export interface Sprite { component: ComponentDef<any>; draw(ctx: SpriteCtx, e: number, sx: number, sy: number): void }
const sprites: Sprite[] = [];
export function registerSprite(s: Sprite): void {
  const i = sprites.findIndex((x) => x.component === s.component);
  if (i >= 0) sprites[i] = s; else sprites.push(s);
}

const hsv = (h: number, s: number, v: number): [number, number, number] => {
  const i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  switch (((i % 6) + 6) % 6) { case 0: return [v, t, p]; case 1: return [q, v, p]; case 2: return [p, v, t]; case 3: return [p, q, v]; case 4: return [t, p, v]; default: return [v, p, q]; }
};
const ZONE_TINT: Record<number, [number, number, number]> = { 2: [0.02, 0.07, 0.05], 3: [0.1, 0.09, 0.05] };

/** Canvas view of a FieldSet world: additive field layers, terrain, sprites. Reads state only. */
export class FieldView {
  private g: CanvasRenderingContext2D;
  private buf = document.createElement('canvas');
  private bg: CanvasRenderingContext2D;
  private img: ImageData | null = null;
  layers: FieldLayer[] = [];
  /** world units -> css px, and the css px of world (0,0) */
  scale = 1; ox = 0; oy = 0;
  selected = -1;
  cursor: { x: number; y: number; r: number } | null = null;

  constructor(readonly canvas: HTMLCanvasElement) {
    this.g = canvas.getContext('2d')!;
    this.bg = this.buf.getContext('2d')!;
  }
  resize(): void {
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) { this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr); }
  }
  toWorld(clientX: number, clientY: number): [number, number] {
    const r = this.canvas.getBoundingClientRect();
    return [(clientX - r.left - this.ox) / this.scale, (clientY - r.top - this.oy) / this.scale];
  }
  render(world: World): void {
    const fs = world.tryRes<FieldSet>('fields');
    const g = this.g, dpr = this.canvas.width / Math.max(1, this.canvas.clientWidth);
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!fs) return;
    const w = fs.w, h = fs.h;
    if (!this.img || this.img.width !== w || this.img.height !== h) { this.buf.width = w; this.buf.height = h; this.img = this.bg.createImageData(w, h); }
    const d = this.img.data, M = fs.material;
    const L = this.layers.map((l) => ({ l, f: fs.fields.get(l.field) })).filter((x) => x.f);
    for (let k = 0; k < w * h; k++) {
      let r = 0.012, gg = 0.02, b = 0.035;
      const m = M[k];
      if (m === 1) { r = 0.075; gg = 0.085; b = 0.11; }
      else {
        const z = ZONE_TINT[m];
        if (z) { r += z[0]; gg += z[1]; b += z[2]; }
        for (const { l, f } of L) {
          const v = f![k];
          if (l.mode === 'phase') {
            if (m < 3) continue;
            const c = hsv((((v / 6.2832) % 1) + 1) % 1, m === 3 ? 0.35 : 0.75, m === 3 ? 0.6 : 0.95);
            r = c[0]; gg = c[1]; b = c[2];
          } else {
            const a = 1 - Math.exp(-Math.max(0, v) * l.gain);
            r += l.color[0] * a; gg += l.color[1] * a; b += l.color[2] * a;
          }
        }
      }
      d[4 * k] = r > 1 ? 255 : r * 255; d[4 * k + 1] = gg > 1 ? 255 : gg * 255; d[4 * k + 2] = b > 1 ? 255 : b * 255; d[4 * k + 3] = 255;
    }
    this.bg.putImageData(this.img, 0, 0);
    this.scale = Math.min(W / (w * fs.cell), H / (h * fs.cell)) * 0.96;
    this.ox = W / 2; this.oy = H / 2;
    const pw = w * fs.cell * this.scale, ph = h * fs.cell * this.scale;
    g.imageSmoothingEnabled = this.scale > 6 ? false : true;
    g.drawImage(this.buf, this.ox - pw / 2, this.oy - ph / 2, pw, ph);
    // instrument frame with tick marks every 8 world units
    g.strokeStyle = 'rgba(160,220,215,0.35)'; g.lineWidth = 1;
    g.strokeRect(this.ox - pw / 2 - 0.5, this.oy - ph / 2 - 0.5, pw + 1, ph + 1);
    g.beginPath();
    for (let x = -Math.floor(w / 16) * 8; x <= w / 2; x += 8) { const sx = this.ox + x * this.scale; g.moveTo(sx, this.oy + ph / 2); g.lineTo(sx, this.oy + ph / 2 + 5); g.moveTo(sx, this.oy - ph / 2); g.lineTo(sx, this.oy - ph / 2 - 5); }
    for (let y = -Math.floor(h / 16) * 8; y <= h / 2; y += 8) { const sy = this.oy + y * this.scale; g.moveTo(this.ox + pw / 2, sy); g.lineTo(this.ox + pw / 2 + 5, sy); g.moveTo(this.ox - pw / 2, sy); g.lineTo(this.ox - pw / 2 - 5, sy); }
    g.stroke();
    const ctx: SpriteCtx = { g, world, scale: this.scale, time: world.tick * world.dt };
    const T = world.view(Transform);
    for (const s of sprites) {
      const list = world.query(s.component, Transform);
      for (let i = 0; i < list.length; i++) s.draw(ctx, list[i], this.ox + T.x[list[i]] * this.scale, this.oy + T.y[list[i]] * this.scale);
    }
    if (this.selected >= 0 && world.isAlive(this.selected) && world.has(this.selected, Transform)) {
      const sx = this.ox + T.x[this.selected] * this.scale, sy = this.oy + T.y[this.selected] * this.scale;
      g.strokeStyle = '#ffd27a'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(sx, sy, 11, 0, 6.2832); g.moveTo(sx - 17, sy); g.lineTo(sx - 7, sy); g.moveTo(sx + 7, sy); g.lineTo(sx + 17, sy); g.moveTo(sx, sy - 17); g.lineTo(sx, sy - 7); g.moveTo(sx, sy + 7); g.lineTo(sx, sy + 17); g.stroke();
    }
    if (this.cursor) {
      g.strokeStyle = 'rgba(255,210,122,0.8)'; g.setLineDash([3, 3]);
      g.beginPath(); g.arc(this.ox + this.cursor.x * this.scale, this.oy + this.cursor.y * this.scale, Math.max(2, this.cursor.r * this.scale), 0, 6.2832); g.stroke();
      g.setLineDash([]);
    }
  }
  /** nearest entity with a Transform within `radius` world units, or -1 */
  pick(world: World, x: number, y: number, radius = 1.5): number {
    const T = world.view(Transform);
    let best = -1, bd = radius * radius;
    for (const s of sprites) for (const e of world.query(s.component, Transform)) {
      const d = (T.x[e] - x) ** 2 + (T.y[e] - y) ** 2;
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }
}
