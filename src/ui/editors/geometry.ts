import { Rng } from '../../kernel/rng';
import { FieldSet } from '../../laws/field';
import { expandLSystem, LSYSTEM_PRESETS, turtle } from '../../morpho/lsystem';
import { emptyGraph, gAdd, graphStats, layoutGraph, REWRITE_PRESETS, rewrite } from '../../morpho/rewrite';
import { opDisplace, opSmoothUnion, sdCapsule, sdGyroid, sdSphere, sdTorus, opIntersect, Sdf } from '../../morpho/sdf';
import { Body, DevProgram, morphology } from '../../morpho/tissue';
import { App, registerEditor } from '../app';
import { button, field, fmt, h, num, put, section, select, slider } from '../dom';

/** Scaffold generators: each returns points (in tissue units) to graft as living cells. */
const SDFS: Record<string, () => Sdf> = {
  torus: () => sdTorus(6, 1.6),
  'gyroid ball': () => opIntersect(sdSphere(0, 0, 0, 7), sdGyroid(0.9, 0.35)),
  'three-lobed blob': () => opSmoothUnion(1.5, sdSphere(-4, 0, 0, 3), sdSphere(3, 3, 0, 2.6), sdSphere(2, -4, 1, 2.4)),
  'rippled capsule': () => opDisplace(sdCapsule([-7, 0, 0], [7, 0, 0], 2), (x) => 0.5 * Math.sin(x * 1.6)),
};
function sdfPoints(f: Sdf, spacing: number, max: number): number[][] {
  const pts: number[][] = [];
  // hexagonal-ish close packing so grafted cells start near mechanical rest
  for (let k = -12; k <= 12; k++) for (let j = -14; j <= 14; j++) for (let i = -14; i <= 14; i++) {
    const x = (i + 0.5 * (j & 1) + 0.5 * (k & 1)) * spacing, y = j * spacing * 0.87, z = k * spacing * 0.82;
    if (f(x, y, z) < 0) pts.push([x, y, z]);
  }
  const stride = Math.ceil(pts.length / max);
  return stride > 1 ? pts.filter((_, i) => i % stride === 0) : pts;
}

registerEditor({
  id: 'geometry',
  glyph: '◍',
  title: 'Geometry',
  blurb: 'Shape the world: terrain and fields in 2-D worlds; scaffolds grown from grammars and implicit surfaces in tissue worlds.',
  build(app: App) {
    const out = h('div', {});
    const stats = h('div', { class: 'kv' });
    (out as any)._stats = stats;
    const fs = app.world.tryRes<FieldSet>('fields');
    if (fs) {
      const toolSel = (id: string) => () => { app.tool = id; app.renderChrome(); };
      out.append(
        section('Brush',
          field('radius', slider(app.brush.radius, 0.5, 12, (v) => (app.brush.radius = v))),
          field('field', select(fs.names(), app.brush.field || fs.names()[0], (v) => (app.brush.field = v))),
          field('amount per stroke', slider(app.brush.value, 0, 5, (v) => (app.brush.value = v))),
          field('terrain material', select([['1', 'wall (blocks everything)'], ['0', 'open'], ['2', 'zone 2 (law masks can key on zone == 2)'], ['3', 'zone 3 (conducting channel)']], String(app.brush.material), (v) => (app.brush.material = +v))),
          h('div', { class: 'row' }, button('use field brush', toolSel('paint'), 'mini'), button('use terrain brush', toolSel('terrain'), 'mini')),
          h('p', { class: 'note' }, 'Shift or right-drag erases. Strokes are world commands: they are recorded and replay exactly.'),
        ),
        section('Measured terrain', stats),
        section('World recipe', recipe(app), h('p', { class: 'note' }, 'Structural parameters rebuild the world from the seed.')),
      );
    } else {
      let lsys = 'coral', graph = 'radial', sdf = 'torus', type = 0, seed = 1;
      const info = h('p', { class: 'note' }, 'Grafted cells join the body; the developmental program then keeps, remodels or resorbs them.');
      const program = () => app.world.view(Body).program[app.world.query(Body)[0]] as DevProgram;
      const graft = (pts: number[][], what: string) => {
        const m = morphology(app.world);
        const room = program().params.maxCells - m.cells;
        if (!pts.length) return void (info.textContent = `${what}: produced no points`);
        app.command('tissue.graft', { points: pts, type }, true);
        info.textContent = `${what}: ${pts.length} points generated, ${Math.max(0, Math.min(room, pts.length))} grafted (cell cap ${program().params.maxCells}).`;
      };
      out.append(
        section('Surgical tools',
          field('tool radius', slider(app.brush.radius, 0.8, 8, (v) => (app.brush.radius = v))),
          field('V-pen writes', select([['0', 'V = 0 (erase memory)'], ['1', 'V = 1 (write "body here")']], String(app.brush.penV), (v) => (app.brush.penV = +v))),
          h('div', { class: 'row' },
            button('amputate half', () => app.command('tissue.cut', { plane: [1, 0, 0, morphology(app.world).centroid[0]] }, true), 'mini'),
            button('restart from one cell', () => app.command('tissue.regrow', {}, true), 'mini')),
        ),
        section('Grow a scaffold',
          field('graft as fate', select(program().types.map((t, i) => [String(i), t.name] as [string, string]), '0', (v) => (type = +v))),
          field('generator seed', num(seed, (v) => (seed = v), { step: 1 })),
          h('div', { class: 'gen' }, h('b', {}, 'L-system'), select(Object.keys(LSYSTEM_PRESETS), lsys, (v) => (lsys = v)), button('graft', () => {
            const l = LSYSTEM_PRESETS[lsys];
            const segs = turtle(expandLSystem(l, new Rng(seed)), l);
            const pts: number[][] = [];
            for (const s of segs) { const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1], s.b[2] - s.a[2]), n = Math.max(1, Math.round(len)); for (let i = 1; i <= n; i++) pts.push([0, 1, 2].map((k) => s.a[k] + ((s.b[k] - s.a[k]) * i) / n)); }
            const stride = Math.ceil(pts.length / 400);
            graft(pts.filter((_, i) => i % stride === 0), `L-system "${lsys}" (${segs.length} segments)`);
          }, 'mini')),
          h('div', { class: 'gen' }, h('b', {}, 'Graph grammar'), select(Object.keys(REWRITE_PRESETS), graph, (v) => (graph = v)), button('graft', () => {
            const p = REWRITE_PRESETS[graph];
            const g = emptyGraph();
            gAdd(g, p.axiom);
            rewrite(g, p.rules, new Rng(seed), p.steps);
            const st = graphStats(g);
            graft([...layoutGraph(g, 1.05).values()], `grammar "${graph}" (${st.nodes} nodes, ${st.edges} edges)`);
          }, 'mini')),
          h('div', { class: 'gen' }, h('b', {}, 'Implicit surface'), select(Object.keys(SDFS), sdf, (v) => (sdf = v)), button('graft', () => graft(sdfPoints(SDFS[sdf](), 1.05, 500), `SDF "${sdf}"`), 'mini')),
          info,
        ),
        section('Measured body', stats),
      );
    }
    return out;
  },
  refresh(app) {
    const stats = document.querySelector('.ed-body .kv');
    if (!stats) return;
    const fs = app.world.tryRes<FieldSet>('fields');
    const rows: [string, string][] = [];
    if (fs) {
      const count: Record<number, number> = {};
      for (let k = 0; k < fs.material.length; k++) count[fs.material[k]] = (count[fs.material[k]] ?? 0) + 1;
      rows.push(['grid', `${fs.w} × ${fs.h} cells of ${fs.cell}`]);
      for (const m in count) rows.push([+m === 0 ? 'open cells' : +m === 1 ? 'wall cells' : `zone ${m} cells`, String(count[m])]);
      for (const n of fs.names()) rows.push([`∑ ${n}`, fmt(fs.total(fs.get(n)), 4)]);
    } else {
      const m = morphology(app.world);
      rows.push(['cells', String(m.cells)], ['bonds', String(m.bonds)], ['pieces', String(m.components)], ['independent loops', String(m.cycles)], ['radius of gyration', fmt(m.rg)], ['max radius', fmt(m.maxRadius)], ['anisotropy', fmt(m.anisotropy)]);
    }
    put(stats, rows.map(([k, v]) => h('div', {}, h('i', {}, k), h('b', {}, v))));
  },
});

/** numeric keys of the game config, with a rebuild button */
function recipe(app: App): HTMLElement {
  const cfg = structuredClone(app.config);
  const live = new Set((app.game.liveParams ?? []).map((p) => p.key));
  const rows = Object.keys(cfg).filter((k) => typeof cfg[k] === 'number' && !live.has(k)).map((k) => field(k, num(cfg[k], (v) => (cfg[k] = v))));
  return h('div', {}, rows, button('rebuild world', () => app.load(app.game.id, cfg, app.seed), 'mini'));
}
