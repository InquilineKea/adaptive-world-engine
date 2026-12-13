import { Rng } from '../../kernel/rng';
import { decodeJSON, encodeJSON } from '../../kernel/world';
import { mutateProgram, PROGRAM_PRESETS, wildProgram } from '../../games/morpho';
import { asterias } from '../../morpho/programs';
import { Body, cellInputs, cellOutputs, DevProgram, morphology, TissueParams } from '../../morpho/tissue';
import { App, registerEditor } from '../app';
import { cppnEditor } from '../cppnEditor';
import { button, check, download, field, fmt, h, num, pickFile, put, section, select, slider, text } from '../dom';

const PARAMS: [keyof TissueParams, number, number, string][] = [
  ['vCoupling', 0, 0.5, 'gap-junction coupling of voltage between bonded cells'],
  ['vBistable', 0, 2, 'strength of the bistable voltage memory (0 = no memory)'],
  ['uptake', 0, 1, 'energy uptake per exposed surface'],
  ['upkeep', 0, 0.2, 'energy cost of staying alive'],
  ['divideCost', 0, 1, 'energy paid to divide'],
  ['decisionInterval', 1, 30, 'ticks between rule-network evaluations per cell'],
  ['divideProb', 0, 1, 'chance to divide when the rule says so'],
  ['dieProb', 0, 1, 'chance to die when the rule says so'],
  ['switchProb', 0, 1, 'chance to switch fate when the rule says so'],
  ['noise', 0, 1.5, 'noise added to rule inputs'],
  ['maxCells', 100, 1400, 'hard cap on body size'],
  ['springK', 0.5, 20, 'bond stiffness'],
];
let live = true;
let sketch = { body: 1, limb: 0.003, spacing: 1 };
let mutSeed = 1;

registerEditor({
  id: 'develop',
  glyph: '❋',
  title: 'Development',
  blurb: 'Specify a creature by its developmental rules: what each cell senses, the network that decides its fate, and the tissue it becomes.',
  build(app: App) {
    const w = app.world;
    const body = w.plugins.includes('tissue') ? w.query(Body)[0] : undefined;
    if (body === undefined) return h('p', { class: 'note' }, 'This world has no developing tissue. Switch to the Morphogenesis Sandbox to edit developmental programs.');
    const program = structuredClone(w.view(Body).program[body]) as DevProgram;
    const push = () => { if (live) app.command('tissue.program', { program }); };
    const regrow = (p: DevProgram = program) => { app.command('tissue.regrow', { program: p }, true); setTimeout(() => app.rebuildEditor(), 150); };
    const out = h('div', {});
    put(out,
      section('Program',
        field('name', text(program.name, (v) => { program.name = v; push(); })),
        program.note ? h('p', { class: 'note' }, program.note) : null,
        field('start from', select([['', 'preset…'], ...Object.keys(PROGRAM_PRESETS).map((k) => [k, `${k} — ${PROGRAM_PRESETS[k].doc}`] as [string, string]), ['wild', 'wild — random rule network']], '', (v) => v && regrow(v === 'wild' ? wildProgram(new Rng(mutSeed++)) : PROGRAM_PRESETS[v].make()))),
        h('div', { class: 'row' },
          check(live, (v) => (live = v), 'edits change the living body'),
          button('regrow from one cell', () => regrow(), 'mini'),
          button('mutate', () => regrow(mutateProgram(program, new Rng(mutSeed++), 2)), 'mini', 'random mutation of rules and physiology, then regrow'),
          button('export', () => download(`${program.name.toLowerCase().replace(/\W+/g, '-')}.program.json`, encodeJSON(program, 1)), 'mini'),
          button('import', async () => { const t = await pickFile(); if (t) try { regrow(decodeJSON<DevProgram>(t)); } catch (e) { app.toast('not a program file: ' + (e as Error).message); } }, 'mini')),
        h('div', { class: 'kv devstat' }),
      ),
      section('Rule sketch (organiser-gradient family)',
        h('p', { class: 'note' }, 'Three thresholds generate a complete rule network; open the network below to see and rewire what they produced.'),
        field('body stops where organiser signal <', slider(sketch.body, 0.2, 3, (v) => (sketch.body = v))),
        field('limbs stop where signal <', slider(Math.log10(sketch.limb), -4, -1, (v) => (sketch.limb = 10 ** v))),
        field('limb spacing (inhibitor tolerance)', slider(sketch.spacing, 0.1, 8, (v) => (sketch.spacing = v))),
        button('generate rules and regrow', () => { const p = asterias(sketch); p.name = `Sketch b${fmt(sketch.body)} l${fmt(sketch.limb)} s${fmt(sketch.spacing)}`; regrow(p); }, 'mini'),
      ),
      section('Rule network (CPPN evaluated inside every cell)',
        h('p', { class: 'note' }, `inputs: ${cellInputs(program.types.length).join(', ')} → outputs: ${cellOutputs(program.types.length).join(', ')}`),
        cppnEditor(program.cppn, push, 440),
      ),
      section('Cell fates',
        program.types.map((t, i) => h('div', { class: 'card' },
          h('div', { class: 'card-h' }, h('input', { type: 'color', value: t.color, oninput: (e: Event) => { t.color = (e.target as HTMLInputElement).value; push(); } }), text(t.name, (v) => { t.name = v; push(); }), h('span', { class: 'note' }, `fate ${i}`)),
          h('div', { class: 'grid2' },
            [0, 1, 2].map((k) => field(`secretes m${k}`, num(t.secrete[k], (v) => { t.secrete[k] = v; push(); }, { min: 0 }))),
            field('clamps V to', num(t.vClamp, (v) => { t.vClamp = v; push(); }), '-1 = does not clamp voltage'),
            field('adhesion', num(t.adhesion, (v) => { t.adhesion = v; push(); }, { min: 0, max: 1 })),
            field('daughter fate', select([['-1', 'same'], ...program.types.map((x, j) => [String(j), x.name] as [string, string])], String(t.spawn), (v) => { t.spawn = +v; push(); })),
            field('mother becomes', select([['-1', 'same'], ...program.types.map((x, j) => [String(j), x.name] as [string, string])], String(t.trail), (v) => { t.trail = +v; push(); })),
            check(t.divisible, (v) => { t.divisible = v; push(); }, 'can divide'),
          ))),
        field('founding cell fate', select(program.types.map((x, j) => [String(j), x.name] as [string, string]), String(program.zygote ?? 0), (v) => { program.zygote = +v; push(); })),
      ),
      section('Tissue physiology',
        PARAMS.map(([k, lo, hi, doc]) => field(k, slider(program.params[k] as number, lo, hi, (v) => { (program.params as any)[k] = k === 'maxCells' || k === 'decisionInterval' ? Math.round(v) : v; push(); }), doc)),
        [0, 1, 2].map((k) => h('div', { class: 'grid3' }, field(`m${k} diffusion`, num(program.params.diffusion[k], (v) => { program.params.diffusion[k] = v; push(); }, { min: 0 })), field('decay', num(program.params.decay[k], (v) => { program.params.decay[k] = v; push(); }, { min: 0 })), field('surface leak', num(program.params.leak[k], (v) => { program.params.leak[k] = v; push(); }, { min: 0 })))),
      ),
    );
    return out;
  },
  refresh(app) {
    const box = document.querySelector('.ed-body .devstat');
    if (!box || !app.world.plugins.includes('tissue')) return;
    const m = morphology(app.world);
    const body = app.world.query(Body)[0];
    const types = body !== undefined ? (app.world.view(Body).program[body] as DevProgram).types : [];
    put(box, h('div', {}, h('i', {}, 'cells'), h('b', {}, String(m.cells))), types.map((t, i) => h('div', {}, h('i', { style: { color: t.color } }, t.name), h('b', {}, String(m.byType[i] ?? 0)))), h('div', {}, h('i', {}, 'mean V'), h('b', {}, fmt(m.meanV))), h('div', {}, h('i', {}, 'pieces'), h('b', {}, String(m.components))));
  },
});
