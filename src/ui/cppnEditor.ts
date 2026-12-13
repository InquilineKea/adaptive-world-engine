import { ACTS, AGGS, addNode, connect, Cppn } from '../alife/cppn';
import { button, clear, field, h, num, put, select, slider } from './dom';

/**
 * Node-link editor for a CPPN (used for developmental rule networks and for HyperNEAT brain
 * genomes). Drag from one node to another to connect; click a node or a wire to edit it.
 * `onChange` receives the mutated genome after every edit.
 */
export function cppnEditor(g: Cppn, onChange: (g: Cppn) => void, height = 380): HTMLElement {
  const canvas = h('canvas', { class: 'cppn', style: { height: height + 'px' } });
  const form = h('div', { class: 'cppn-form' });
  const stats = h('div', { class: 'note' });
  let sel: { node?: number; conn?: number } = {};
  let drag: { from: number; x: number; y: number } | null = null;
  const pos = new Map<number, [number, number]>();

  function layout(W: number, H: number): void {
    pos.clear();
    const depth = new Map<number, number>();
    for (const n of g.nodes) depth.set(n.id, n.kind === 'in' ? 0 : 1);
    for (let it = 0; it < g.nodes.length; it++) {
      let ch = false;
      for (const c of g.conns) {
        const d = (depth.get(c.from) ?? 0) + 1;
        const to = g.nodes.find((n) => n.id === c.to);
        if (to && to.kind === 'hid' && d > (depth.get(c.to) ?? 0)) { depth.set(c.to, d); ch = true; }
      }
      if (!ch) break;
    }
    let maxD = 1;
    for (const n of g.nodes) if (n.kind === 'hid') maxD = Math.max(maxD, depth.get(n.id)!);
    const cols = new Map<number, number[]>();
    for (const n of g.nodes) {
      const col = n.kind === 'in' ? 0 : n.kind === 'out' ? maxD + 1 : depth.get(n.id)!;
      (cols.get(col) ?? cols.set(col, []).get(col)!).push(n.id);
    }
    const L = 62, R = 62;
    for (const [col, ids] of cols) ids.forEach((id, i) => pos.set(id, [L + (col / (maxD + 1)) * (W - L - R), ((i + 0.5) / ids.length) * (H - 16) + 8 + (col > 0 && col <= maxD ? ((col % 2) * 2 - 1) * 5 : 0)]));
  }
  function draw(): void {
    const dpr = Math.min(2, devicePixelRatio || 1), W = canvas.clientWidth || 380, H = height;
    canvas.width = W * dpr; canvas.height = H * dpr;
    const c = canvas.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    layout(W, H);
    c.font = '9.5px "JetBrains Mono", ui-monospace, monospace';
    g.conns.forEach((k, i) => {
      const a = pos.get(k.from), b = pos.get(k.to);
      if (!a || !b) return;
      c.strokeStyle = !k.on ? 'rgba(150,160,170,0.18)' : k.w >= 0 ? `rgba(95,227,207,${0.25 + Math.min(0.7, Math.abs(k.w) / 6)})` : `rgba(255,127,169,${0.25 + Math.min(0.7, Math.abs(k.w) / 6)})`;
      c.lineWidth = sel.conn === i ? 3 : Math.min(3, 0.6 + Math.abs(k.w) / 5);
      c.beginPath(); c.moveTo(a[0], a[1]); c.bezierCurveTo((a[0] + b[0]) / 2, a[1], (a[0] + b[0]) / 2, b[1], b[0], b[1]); c.stroke();
    });
    if (drag) { const a = pos.get(drag.from)!; c.strokeStyle = '#ffc76a'; c.setLineDash([3, 3]); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(drag.x, drag.y); c.stroke(); c.setLineDash([]); }
    for (const n of g.nodes) {
      const p = pos.get(n.id)!;
      c.fillStyle = n.kind === 'in' ? '#0d2a33' : n.kind === 'out' ? '#33240d' : '#1c1838';
      c.strokeStyle = sel.node === n.id ? '#ffc76a' : n.kind === 'in' ? '#5fe3cf' : n.kind === 'out' ? '#ffc76a' : '#9aa7ff';
      c.lineWidth = sel.node === n.id ? 2 : 1;
      c.beginPath(); c.arc(p[0], p[1], n.kind === 'hid' ? 9 : 5, 0, 6.2832); c.fill(); c.stroke();
      c.fillStyle = 'rgba(215,235,235,0.85)';
      if (n.kind === 'in') { c.textAlign = 'right'; c.fillText(n.label ?? String(n.id), p[0] - 8, p[1] + 3); }
      else if (n.kind === 'out') { c.textAlign = 'left'; c.fillText(n.label ?? String(n.id), p[0] + 8, p[1] + 3); }
      else { c.textAlign = 'center'; c.fillText(n.act.slice(0, 3), p[0], p[1] + 3); if (n.label) { c.fillStyle = 'rgba(180,190,255,0.7)'; c.fillText(n.label.slice(0, 18), p[0], p[1] - 12); } }
    }
    stats.textContent = `${g.nodes.filter((n) => n.kind === 'hid').length} hidden nodes · ${g.conns.filter((k) => k.on).length} active wires · drag node→node to wire, click to edit`;
  }
  const at = (ev: PointerEvent): [number, number] => { const r = canvas.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  const nodeAt = (x: number, y: number): number => { let best = -1, bd = 14 * 14; for (const [id, p] of pos) { const d = (p[0] - x) ** 2 + (p[1] - y) ** 2; if (d < bd) { bd = d; best = id; } } return best; };
  const connAt = (x: number, y: number): number => {
    let best = -1, bd = 7;
    g.conns.forEach((k, i) => {
      const a = pos.get(k.from), b = pos.get(k.to);
      if (!a || !b) return;
      for (let t = 0.1; t <= 0.9; t += 0.05) {
        const u = 1 - t, mx = (a[0] + b[0]) / 2;
        const px = u * u * u * a[0] + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * b[0], py = u * u * u * a[1] + 3 * u * u * t * a[1] + 3 * u * t * t * b[1] + t * t * t * b[1];
        const d = Math.hypot(px - x, py - y);
        if (d < bd) { bd = d; best = i; }
      }
    });
    return best;
  };
  const changed = () => { onChange(g); draw(); renderForm(); };
  function renderForm(): void {
    clear(form);
    if (sel.node !== undefined) {
      const n = g.nodes.find((x) => x.id === sel.node);
      if (!n) return;
      put(form,
        h('b', {}, `${n.kind === 'in' ? 'input' : n.kind === 'out' ? 'output' : 'hidden'} node ${n.label ?? '#' + n.id}`),
        n.kind !== 'in' ? field('activation', select(ACTS, n.act, (v) => { n.act = v as any; changed(); })) : null,
        n.kind !== 'in' ? field('aggregate', select(AGGS, n.agg, (v) => { n.agg = v as any; changed(); })) : null,
        n.kind !== 'in' ? field('bias', num(n.bias, (v) => { n.bias = v; changed(); })) : null,
        n.kind === 'hid' ? button('delete node', () => { g.nodes = g.nodes.filter((x) => x.id !== n.id); g.conns = g.conns.filter((k) => k.from !== n.id && k.to !== n.id); sel = {}; changed(); }, 'mini warn') : null,
      );
    } else if (sel.conn !== undefined) {
      const k = g.conns[sel.conn];
      if (!k) return;
      const name = (id: number) => { const n = g.nodes.find((x) => x.id === id); return n?.label ?? `#${id}`; };
      put(form,
        h('b', {}, `wire ${name(k.from)} → ${name(k.to)}`),
        field('weight', slider(k.w, -20, 20, (v) => { k.w = v; onChange(g); draw(); }, 0.05)),
        field('enabled', h('input', { type: 'checkbox', checked: k.on, onchange: (e: Event) => { k.on = (e.target as HTMLInputElement).checked; changed(); } })),
        button('delete wire', () => { g.conns.splice(sel.conn!, 1); sel = {}; changed(); }, 'mini warn'),
      );
    } else form.append(h('span', { class: 'note' }, 'nothing selected'));
  }
  canvas.addEventListener('pointerdown', (ev) => { const [x, y] = at(ev); const n = nodeAt(x, y); if (n >= 0) { drag = { from: n, x, y }; canvas.setPointerCapture(ev.pointerId); } });
  canvas.addEventListener('pointermove', (ev) => { if (drag) { [drag.x, drag.y] = at(ev); draw(); } });
  canvas.addEventListener('pointerup', (ev) => {
    const [x, y] = at(ev);
    const n = nodeAt(x, y);
    if (drag && n >= 0 && n !== drag.from) {
      const ok = connect(g, drag.from, n, 1);
      drag = null;
      if (ok) { sel = { conn: g.conns.length - 1 }; changed(); }
      else { stats.textContent = 'that wire would create a cycle or ends at an input — rejected'; draw(); }
      return;
    }
    drag = null;
    if (n >= 0) sel = { node: n };
    else { const k = connAt(x, y); sel = k >= 0 ? { conn: k } : {}; }
    draw(); renderForm();
  });
  const bar = h('div', { class: 'row' },
    button('+ hidden node', () => { const n = addNode(g, { act: 'tanh', agg: 'sum', bias: 0 }); sel = { node: n.id }; changed(); }, 'mini'),
    button('prune disabled wires', () => { g.conns = g.conns.filter((k) => k.on); sel = {}; changed(); }, 'mini'),
  );
  requestAnimationFrame(() => { draw(); renderForm(); });
  return h('div', { class: 'cppn-wrap' }, bar, canvas, stats, form);
}
