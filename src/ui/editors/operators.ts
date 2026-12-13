import { BioState, ghkVoltage, nernst } from '../../bio/bioelectric';
import { Body, DevProgram } from '../../morpho/tissue';
import { FieldSet } from '../../laws/field';
import { defaultSpec, LawSpec, operatorType, operatorTypes, OperatorSpec, Provenance } from '../../laws/operators';
import { lawStack, stackProvenance } from '../../laws/stack';
import { RD_PRESETS, RDSpec } from '../../render/gpuField';
import { App, registerEditor } from '../app';
import { button, check, field, fmt, h, num, put, section, select, slider, text } from '../dom';

const BADGE: Record<Provenance, string> = { physical: 'validated physics', model: 'validated model', fictional: 'fictional law' };
const badge = (p: Provenance, by?: string) => h('span', { class: 'prov ' + p, title: by ? `validated by ${by}` : p === 'fictional' ? 'an invented rule: no claim that nature works this way' : '' }, BADGE[p]);
let addType = 'diffusion';

registerEditor({
  id: 'operators',
  glyph: '∇',
  title: 'Laws',
  blurb: 'Compose the mathematics the world obeys. Each operator adds a term to ∂/∂t; masks make it vary in space or depend on state.',
  build(app: App) {
    const out = h('div', {});
    const fs = app.world.tryRes<FieldSet>('fields');
    if (!fs) return skinLaw(app, out);
    const spec = structuredClone(app.world.res<LawSpec>('laws'));
    const apply = (rebuild = false) => { app.command('laws.set', { spec }, true); if (rebuild) setTimeout(() => app.rebuildEditor(), 120); };
    const prov = stackProvenance(spec);
    const fields = fs.names();
    put(out,
      h('div', { class: 'equation' }, h('span', {}, 'This world is'), badge(prov.overall), h('span', { class: 'note' }, prov.overall === 'fictional' ? '— it contains invented terms; measurements describe this world, not nature.' : '— every active term has a passing validation test.')),
      h('div', { class: 'errors' }),
      spec.operators.map((op, i) => opCard(app, spec, op, i, fields, apply)),
      h('div', { class: 'row' },
        select(operatorTypes().map((t) => [t.type, `${t.symbol}  ${t.label}`] as [string, string]), addType, (v) => (addType = v)),
        button('+ add operator', () => { let id = addType, n = 2; while (spec.operators.some((o) => o.id === id)) id = `${addType} ${n++}`; const d = defaultSpec(addType, id); for (const p of operatorType(addType)!.params) if (p.kind === 'field' && !fields.includes(String(d.params[p.key]))) d.params[p.key] = fields[0]; spec.operators.push(d); apply(true); }, 'mini')),
      section('Integration', field('substeps per tick (minimum)', num(spec.substeps ?? 1, (v) => { spec.substeps = Math.max(1, Math.round(v)); apply(); }, { min: 1, step: 1 })), h('p', { class: 'note stepinfo' })),
      section('Global scalars', Object.keys(fs.scalars).length ? Object.keys(fs.scalars).map((k) => field(k, slider(fs.scalars[k], app.game.scalarRanges?.[k]?.[0] ?? Math.min(0, fs.scalars[k] * 4), app.game.scalarRanges?.[k]?.[1] ?? Math.max(1, fs.scalars[k] * 4), (v) => app.command('scalar.set', { name: k, value: v })))) : h('p', { class: 'note' }, 'none defined'),
        h('p', { class: 'note' }, `Expressions may use: ${['x', 'y', 't', 'zone', ...fields, ...Object.keys(fs.scalars)].join(', ')}; functions sin cos tanh exp log sqrt abs min max pow step gauss clamp mix smoothstep; comparisons and  c ? a : b.`)),
    );
    return out;
  },
  refresh(app) {
    const rd = document.querySelector('.ed-body .rdstat');
    if (rd && app.rd && !rd.textContent?.startsWith('error')) rd.textContent = `backend: ${app.rd.sim.backend === 'webgpu' ? 'WebGPU compute shader' : 'CPU (JavaScript) — WebGPU not available here'} · ${fmt(Math.min(app.rd.steps, app.rd.target))} / ${fmt(app.rd.target)} steps integrated`;
    const box = document.querySelector('.ed-body .errors');
    if (!box || !app.world.tryRes('fields')) return;
    const st = lawStack(app.world);
    put(box, st.errors.map((e) => h('div', { class: 'err' }, `${e.id}: ${e.message}`)));
    const info = document.querySelector('.ed-body .stepinfo');
    if (info) info.textContent = `compiled ${st.ops.length} operators · ${st.errors.length} with errors (skipped)`;
  },
});

function opCard(app: App, spec: LawSpec, op: OperatorSpec, i: number, fields: string[], apply: (rebuild?: boolean) => void): HTMLElement {
  const t = operatorType(op.type);
  if (!t) return h('div', { class: 'card err' }, `unknown operator type ${op.type}`);
  const move = (d: number) => { const j = i + d; if (j < 0 || j >= spec.operators.length) return; [spec.operators[i], spec.operators[j]] = [spec.operators[j], spec.operators[i]]; apply(true); };
  return h('div', { class: 'card op' + (op.enabled === false ? ' off' : '') },
    h('div', { class: 'card-h' },
      h('span', { class: 'sym' }, t.symbol), h('b', {}, op.id), badge(t.provenance, t.validatedBy),
      check(op.enabled !== false, (v) => { op.enabled = v; apply(true); }),
      button('↑', () => move(-1), 'mini'), button('↓', () => move(1), 'mini'),
      button('×', () => { spec.operators.splice(i, 1); apply(true); }, 'mini warn', 'delete operator')),
    h('p', { class: 'note' }, t.doc),
    t.params.map((p) => {
      const v = op.params[p.key] ?? p.default;
      const set = (x: number | string) => { op.params[p.key] = x; apply(); };
      if (p.kind === 'field') return field(p.key, select(fields, String(v), set), p.doc);
      if (p.kind === 'number') return field(p.key, num(+v, set, { min: p.min, max: p.max }), p.doc);
      return field(p.key, text(String(v), (s) => set(p.kind === 'expr' || p.kind === 'text' ? s : Number.isFinite(+s) && s.trim() !== '' ? +s : s), 'txt expr'), p.doc);
    }),
    field('mask(x, y, zone, state)', text(op.mask ?? '', (s) => { if (s.trim()) op.mask = s; else delete op.mask; apply(); }, 'txt expr'), 'multiplies this operator per cell: spatial heterogeneity and state-dependent coupling'),
    op.note ? h('p', { class: 'note' }, '“' + op.note + '”') : null,
  );
}

/** Tissue worlds have no field stack; their programmable field law is the skin reaction-diffusion pattern. */
/** Ionic bioelectricity controls: shown when the world runs the bioelectric plugin. */
function ionicLaw(app: App): HTMLElement | null {
  const st = app.world.tryRes<BioState>('bioelectric');
  const body = app.world.query(Body)[0];
  const io = body !== undefined ? (app.world.view(Body).program[body] as DevProgram).params.ionic : undefined;
  if (!st || !io) return null;
  const env = st.env ?? io.env;
  const set = (key: string, value: any) => app.command('bio.set', { key, value }, true);
  const perm = [...st.perm];
  const bath = [...env];
  const rest = h('p', { class: 'note' });
  const showRest = () => {
    const P = io.Dm.map((d, i) => d * perm[i]);
    rest.textContent = `Resting voltage of an isolated default cell from the Goldman equation: ${fmt(ghkVoltage(P, bath, io.cell, io.T))} mV. Nernst potentials: Na⁺ ${fmt(nernst(1, bath[0], io.cell[0], io.T))}, K⁺ ${fmt(nernst(1, bath[1], io.cell[1], io.T))}, Cl⁻ ${fmt(nernst(-1, bath[2], io.cell[2], io.T))} mV.`;
  };
  showRest();
  return section('Ionic bioelectricity',
    h('div', { class: 'equation' }, h('span', {}, 'Membrane and junction physics are'), badge('physical', 'tests/bio.test.ts'), h('span', { class: 'note' }, '— ported from BETSE (Pietak & Levin 2016): Goldman–Hodgkin–Katz fluxes, Na/K-ATPase, charge on the membrane capacitance, voltage-gated gap junctions. The bath is well mixed; there is no extracellular field.')),
    h('div', { class: 'equation' }, h('span', {}, 'What cells do with voltage is a'), badge('fictional'), h('span', { class: 'note' }, '— a model of how a body could store its plan; not fitted to data.')),
    rest,
    field('Na/K-ATPase block', slider(st.pumpBlock, 0, 1, (v) => set('pumpBlock', v)), 'ouabain-like'),
    field('gap-junction block', slider(st.gjBlock, 0, 1, (v) => set('gjBlock', v)), 'octanol-like'),
    ['Na⁺', 'K⁺', 'Cl⁻'].map((n, i) => field(`${n} permeability ×`, num(perm[i], (v) => { perm[i] = v; set('perm', perm); showRest(); }, { min: 0, step: 0.5 }), 'channel opener / blocker')),
    ['Na⁺', 'K⁺', 'Cl⁻'].map((n, i) => field(`bath ${n} (mM)`, num(bath[i], (v) => { bath[i] = v; set('env', bath); showRest(); }, { min: 0.001 }))),
    button('wash out', () => { app.command('bio.reset', {}, true); setTimeout(() => app.rebuildEditor(), 120); }, 'mini'),
  );
}

function skinLaw(app: App, out: HTMLElement): HTMLElement {
  const cur = app.rd;
  const spec: RDSpec = structuredClone(cur?.spec ?? RD_PRESETS['spots (Gray–Scott)']);
  const status = h('p', { class: 'note rdstat' });
  const run = (preset: string) => app.setPattern(preset, spec).then(() => app.rebuildEditor()).catch((e) => (status.textContent = 'error: ' + e.message));
  put(out,
    ionicLaw(app),
    h('div', { class: 'equation' }, h('span', {}, 'Tissue physics is'), badge('fictional'), h('span', { class: 'note' }, '— inspired by organiser gradients, lateral inhibition and bioelectric memory; not a validated organism model. Its rules are edited under Development.')),
    section('Skin pattern law (reaction–diffusion)',
      h('p', { class: 'note' }, '∂u/∂t = Dᵤ∇²u + f,  ∂v/∂t = Dᵥ∇²v + g on a periodic 96² grid. The same expression AST compiles to a WebGPU compute shader or to JavaScript.'),
      field('preset', select(Object.keys(RD_PRESETS), cur?.preset ?? '', (v) => { Object.assign(spec, structuredClone(RD_PRESETS[v])); void run(v); })),
      field('f(u, v, x, y)', text(spec.f, (s) => { spec.f = s; void run('custom'); }, 'txt expr')),
      field('g(u, v, x, y)', text(spec.g, (s) => { spec.g = s; void run('custom'); }, 'txt expr')),
      field('Dᵤ', num(spec.Du, (v) => { spec.Du = v; void run('custom'); })),
      field('Dᵥ', num(spec.Dv, (v) => { spec.Dv = v; void run('custom'); })),
      field('Δt', num(spec.dt, (v) => { spec.dt = v; void run('custom'); })),
      Object.keys(spec.params).map((k) => field(k, num(spec.params[k], (v) => { spec.params[k] = v; void run('custom'); }))),
      check(app.rdEnabled, (v) => { app.rdEnabled = v; if (app.rd) app.rd.steps = Math.max(0, app.rd.target - 1); }, 'modulate skin brightness with v'),
      status,
    ),
  );
  return out;
}
