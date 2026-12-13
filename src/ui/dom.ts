/** Minimal DOM + plotting helpers. No framework: editors are plain functions returning elements. */
type Child = Node | string | number | null | undefined | false | Child[];
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, any> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const k in props) {
    const v = props[k];
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && k !== 'list') (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}
function append(el: Node, c: Child): void {
  if (c === null || c === undefined || c === false) return;
  if (Array.isArray(c)) c.forEach((x) => append(el, x));
  else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
}
/** replace an element's children (null/false entries are skipped) */
export function put<T extends Element>(el: T, ...children: Child[]): T { clear(el); append(el, children); return el; }
export const clear = (el: Element) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

/** Format a measured number compactly without inventing precision. */
export function fmt(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e5 || a < 1e-3) return v.toExponential(2);
  if (Number.isInteger(v)) return String(v);
  return v.toPrecision(digits).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m));
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h('label', { class: 'fld', title: hint }, h('span', { class: 'fld-l' }, label), control);
}
export function num(value: number, onChange: (v: number) => void, o: { min?: number; max?: number; step?: number } = {}): HTMLInputElement {
  return h('input', { type: 'number', class: 'num', value: String(+(+value).toPrecision(6)), min: o.min, max: o.max, step: o.step ?? 'any', onchange: (e: Event) => { const v = parseFloat((e.target as HTMLInputElement).value); if (Number.isFinite(v)) onChange(v); } });
}
export function slider(value: number, min: number, max: number, onChange: (v: number) => void, step = (max - min) / 200): HTMLElement {
  const out = h('output', { class: 'sl-o' }, fmt(value));
  const input = h('input', { type: 'range', class: 'sl', min, max, step, value, oninput: (e: Event) => { const v = parseFloat((e.target as HTMLInputElement).value); out.textContent = fmt(v); onChange(v); } });
  return h('span', { class: 'sl-w' }, input, out);
}
export function select(options: (string | [string, string])[], value: string, onChange: (v: string) => void): HTMLSelectElement {
  const s = h('select', { class: 'sel', onchange: (e: Event) => onChange((e.target as HTMLSelectElement).value) }, options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, o]; return h('option', { value: v, selected: v === value }, l); }));
  return s;
}
export function text(value: string, onChange: (v: string) => void, cls = 'txt'): HTMLInputElement {
  return h('input', { type: 'text', class: cls, value, spellcheck: false, onchange: (e: Event) => onChange((e.target as HTMLInputElement).value) });
}
export function button(label: string, onClick: () => void, cls = '', title?: string): HTMLButtonElement {
  return h('button', { class: 'btn ' + cls, title, onclick: onClick }, label);
}
export function check(value: boolean, onChange: (v: boolean) => void, label?: string): HTMLElement {
  return h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: value, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) }), label ?? '');
}
export function section(title: string, ...children: Child[]): HTMLElement {
  return h('section', { class: 'sec' }, h('h3', {}, title), children);
}
export function download(name: string, textData: string, mime = 'application/json'): void {
  const a = h('a', { href: URL.createObjectURL(new Blob([textData], { type: mime })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export function pickFile(accept = '.json'): Promise<string | null> {
  return new Promise((resolve) => {
    const i = h('input', { type: 'file', accept, onchange: async () => resolve(i.files?.[0] ? await i.files[0].text() : null) });
    i.click();
  });
}

export const PALETTE = ['#5fe3cf', '#ffc76a', '#ff7fa9', '#9aa7ff', '#c4f06a', '#ff9a5c', '#7fd4ff', '#e0a0ff'];
export interface Curve { label: string; x: ArrayLike<number>; y: ArrayLike<number>; color?: string; dashed?: boolean }
export interface PlotOptions { xLabel?: string; yLabel?: string; marks?: { x: number; label?: string }[]; zero?: boolean; height?: number; logY?: boolean }

/** Draw curves with real axes (min/max tick labels come from the data). */
export function plot(canvas: HTMLCanvasElement, curves: Curve[], o: PlotOptions = {}): void {
  const dpr = Math.min(2, devicePixelRatio || 1);
  const W = canvas.clientWidth || 300, H = o.height ?? (canvas.clientHeight || 140);
  canvas.width = W * dpr; canvas.height = H * dpr; canvas.style.height = H + 'px';
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const L = 44, R = 8, T = 8, B = 22;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  const ty = (v: number) => (o.logY ? Math.log10(Math.max(v, 1e-12)) : v);
  for (const c of curves) for (let i = 0; i < c.x.length; i++) {
    const y = ty(c.y[i]);
    if (!Number.isFinite(y) || !Number.isFinite(c.x[i])) continue;
    if (c.x[i] < x0) x0 = c.x[i]; if (c.x[i] > x1) x1 = c.x[i];
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  g.font = '10px "JetBrains Mono", ui-monospace, monospace';
  if (!Number.isFinite(x0)) { g.fillStyle = 'rgba(200,225,225,0.5)'; g.fillText('no data yet', L, H / 2); return; }
  if (o.zero) { y0 = Math.min(y0, 0); y1 = Math.max(y1, 0); }
  if (y1 === y0) { y1 += 1; y0 -= 1; }
  if (x1 === x0) x1 += 1;
  const sx = (x: number) => L + ((x - x0) / (x1 - x0)) * (W - L - R), sy = (y: number) => H - B - ((ty(y) - y0) / (y1 - y0)) * (H - T - B);
  g.strokeStyle = 'rgba(160,220,215,0.28)'; g.lineWidth = 1;
  g.beginPath(); g.moveTo(L, T); g.lineTo(L, H - B); g.lineTo(W - R, H - B); g.stroke();
  g.beginPath();
  for (let i = 0; i <= 4; i++) { const y = T + (i / 4) * (H - T - B); g.moveTo(L - 3, y); g.lineTo(L, y); const x = L + (i / 4) * (W - L - R); g.moveTo(x, H - B); g.lineTo(x, H - B + 3); }
  g.stroke();
  g.fillStyle = 'rgba(200,225,225,0.7)';
  const inv = (v: number) => (o.logY ? 10 ** v : v);
  g.textAlign = 'right'; g.fillText(fmt(inv(y1)), L - 5, T + 8); g.fillText(fmt(inv(y0)), L - 5, H - B);
  g.textAlign = 'left'; g.fillText(fmt(x0), L, H - 6); g.textAlign = 'right'; g.fillText(fmt(x1), W - R, H - 6);
  g.textAlign = 'center'; if (o.xLabel) g.fillText(o.xLabel, (L + W - R) / 2, H - 6);
  if (o.zero && y0 < 0 && y1 > 0) { g.strokeStyle = 'rgba(160,220,215,0.2)'; g.beginPath(); g.moveTo(L, sy(0)); g.lineTo(W - R, sy(0)); g.stroke(); }
  for (const m of o.marks ?? []) {
    if (m.x < x0 || m.x > x1) continue;
    g.strokeStyle = 'rgba(255,199,106,0.7)'; g.setLineDash([2, 3]); g.beginPath(); g.moveTo(sx(m.x), T); g.lineTo(sx(m.x), H - B); g.stroke(); g.setLineDash([]);
  }
  curves.forEach((c, ci) => {
    g.strokeStyle = c.color ?? PALETTE[ci % PALETTE.length]; g.lineWidth = 1.4;
    g.setLineDash(c.dashed ? [4, 3] : []);
    g.beginPath();
    const n = c.x.length, stride = Math.max(1, Math.floor(n / (W * 2)));
    let pen = false;
    for (let i = 0; i < n; i += stride) {
      const y = c.y[i];
      if (!Number.isFinite(ty(y))) { pen = false; continue; }
      if (pen) g.lineTo(sx(c.x[i]), sy(y)); else { g.moveTo(sx(c.x[i]), sy(y)); pen = true; }
    }
    g.stroke();
  });
  g.setLineDash([]);
  g.textAlign = 'left';
  let lx = L + 6;
  curves.forEach((c, ci) => { g.fillStyle = c.color ?? PALETTE[ci % PALETTE.length]; g.fillText(c.label, lx, T + 8); lx += g.measureText(c.label).width + 12; });
}
export function plotCanvas(height = 140): HTMLCanvasElement {
  return h('canvas', { class: 'plot', style: { height: height + 'px' } });
}
