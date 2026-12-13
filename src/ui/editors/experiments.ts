import { analyses, AnalysisResult, ResponseResult } from '../../analysis';
import { metricById, metricsFor } from '../../kernel/tracker';
import { encodeJSON } from '../../kernel/world';
import { createWorld, worldFromSnapshot } from '../../games';
import { FieldSet } from '../../laws/field';
import { App, registerEditor } from '../app';
import { button, download, field, fmt, h, num, PALETTE, plot, plotCanvas, put, section, select } from '../dom';

const S = {
  intervention: '', metric: '', horizon: 400, busy: false,
  response: null as { r: ResponseResult; label: string; metric: string; game: string } | null,
  analysis: 'flows', params: {} as Record<string, any>, result: null as { id: string; r: AnalysisResult; tick: number } | null,
  world: null as unknown, replay: '', ensemble: null as { metric: string; t: number[]; runs: { seed: number; v: number[] }[]; game: string } | null, seeds: 6, compare: '',
};

registerEditor({
  id: 'experiments',
  glyph: '⚗',
  title: 'Experiments',
  blurb: 'Intervene, run counterfactual twins, analyse and export. Every number here is computed from simulation state.',
  build(app: App) {
    const w = app.world, g = app.game;
    // results describe one world object; never show them beside another
    if (S.world !== w) { S.world = w; S.response = null; S.result = null; S.replay = ''; S.ensemble = null; }
    const metrics = metricsFor(w);
    if (!metrics.some((m) => m.id === S.metric)) S.metric = g.metrics[0];
    if (!g.interventions.some((i) => i.id === S.intervention)) S.intervention = g.interventions[0]?.id ?? '';
    const iv = () => g.interventions.find((i) => i.id === S.intervention)!;
    const out = h('div', {});
    const respPlot = plotCanvas(150), deltaPlot = plotCanvas(110), ensPlot = plotCanvas(150), cmpPlot = plotCanvas(140);
    const R = S.response && S.response.game === g.id ? S.response : null;
    const E = S.ensemble && S.ensemble.game === g.id ? S.ensemble : null;
    requestAnimationFrame(() => {
      if (R) {
        const t = R.r.t; // already in world time units
        plot(respPlot, [{ label: 'untouched twin', x: t, y: R.r.baseline }, { label: 'perturbed twin', x: t, y: R.r.perturbed, color: PALETTE[1] }], { xLabel: 'time after intervention' });
        plot(deltaPlot, [{ label: 'response Δ(t)', x: t, y: R.r.delta, color: PALETTE[2] }], { xLabel: 'time after intervention', zero: true });
      }
      if (E) plot(ensPlot, E.runs.map((r, i) => ({ label: 's' + r.seed, x: E.t, y: r.v, color: PALETTE[i % PALETTE.length] })), { xLabel: 'tick' });
      if (S.compare) plot(cmpPlot, app.tracker.runs.filter((r) => r.series[S.compare]).slice(-6).map((r, i) => ({ label: r.id.split('-')[1], x: r.series[S.compare].t.map((t) => t - r.startTick), y: r.series[S.compare].v, color: PALETTE[i % PALETTE.length] })), { xLabel: 'ticks since run start' });
    });
    const an = analyses(w);
    if (!an.some((a) => a.id === S.analysis)) S.analysis = an[0].id;
    const A = an.find((a) => a.id === S.analysis)!;
    const fs = w.tryRes<FieldSet>('fields');
    const paramCtl = (p: { key: string; label: string; default: any; options?: string[]; only?: 'tissue' | 'field' }) => {
      if (p.only && (p.only === 'field') !== !!fs) return null;
      if (p.key === 'field' && !fs) { delete S.params.field; return null; } // tissue worlds have no named fields
      const opts = p.options ?? (p.key === 'metric' ? metrics.map((m) => m.id) : p.key === 'field' && fs ? fs.names() : null);
      if (S.params[p.key] === undefined || (opts && !opts.includes(S.params[p.key]))) S.params[p.key] = opts ? (p.key === 'metric' ? S.metric : opts[0]) : p.default;
      if (opts) return field(p.label, select(opts.map((o) => [o, metricById(o)?.label ?? o] as [string, string]), S.params[p.key], (v) => (S.params[p.key] = v)));
      return field(p.label, typeof p.default === 'number' ? num(S.params[p.key], (v) => (S.params[p.key] = v)) : h('input', { class: 'txt', value: String(S.params[p.key]), onchange: (e: Event) => (S.params[p.key] = (e.target as HTMLInputElement).value) }));
    };
    const res = S.result && S.result.id === A.id ? S.result : null;
    const curveCanvases = (res?.r.curves ?? []).map(() => plotCanvas(130));
    requestAnimationFrame(() => (res?.r.curves ?? []).forEach((c, i) => plot(curveCanvases[i], [{ label: c.label, x: c.x, y: c.y }, ...(c.ref ? [{ label: c.ref.label, x: c.x, y: c.ref.y }] : [])], { xLabel: c.xLabel, zero: true })));
    put(out,
      section('Interventions',
        h('p', { class: 'note' }, 'Applied to the live world now. Marked on the strip chart and stored with the run.'),
        g.interventions.map((i) => h('div', { class: 'iv' }, button(i.label, () => app.command(i.command.type, i.command.payload, true), 'mini'), h('span', { class: 'note' }, i.doc)))),
      section('Counterfactual twin experiment',
        h('p', { class: 'note' }, 'Forks the world as it is now into two identical twins sharing the same random numbers, perturbs one, and measures the difference. Runs in a worker; the live world is not touched.'),
        field('intervention', select(g.interventions.map((i) => [i.id, i.label] as [string, string]), S.intervention, (v) => (S.intervention = v))),
        field('measure', select(metrics.map((m) => [m.id, m.label] as [string, string]), S.metric, (v) => (S.metric = v))),
        field('horizon (ticks)', num(S.horizon, (v) => (S.horizon = Math.max(20, Math.round(v))), { min: 20, step: 20 })),
        button(S.busy ? 'running…' : 'run twins', async () => {
          if (S.busy) return;
          S.busy = true; app.rebuildEditor();
          const i = iv(), metric = S.metric;
          try {
            const r = await app.pool.run('response', { snapshot: app.world.snapshot(), command: i.command, metric, horizon: S.horizon, every: Math.max(1, Math.round(S.horizon / 80)) });
            S.response = { r, label: i.label, metric, game: g.id };
          } catch (e) { app.toast('experiment failed: ' + (e as Error).message); }
          S.busy = false; if (app.editor === 'experiments') app.rebuildEditor();
        }, 'mini go'),
        R ? [
          h('p', { class: 'sub' }, `“${R.label}” → ${metricById(R.metric)?.label}`),
          respPlot, deltaPlot,
          h('div', { class: 'kv' },
            h('div', {}, h('i', {}, 'peak response'), h('b', {}, fmt(R.r.peak))),
            h('div', {}, h('i', {}, 'time of peak'), h('b', {}, fmt(R.r.peakTime))),
            h('div', {}, h('i', {}, 'recovery time (to 10% of peak)'), h('b', {}, R.r.recoveryTime < 0 ? 'not within horizon' : fmt(R.r.recoveryTime))),
            h('div', {}, h('i', {}, 'residual at horizon'), h('b', {}, fmt(R.r.residual))),
            h('div', {}, h('i', {}, '∫ Δ dt'), h('b', {}, fmt(R.r.integral)))),
        ] : null),
      section('Analysis plugins',
        field('analysis', select(an.map((a) => [a.id, a.label] as [string, string]), S.analysis, (v) => { S.analysis = v; app.rebuildEditor(); })),
        h('p', { class: 'note' }, A.doc),
        (A.params ?? []).filter((p) => !['command'].includes(p.key)).map(paramCtl).filter((x): x is HTMLElement => !!x),
        button('compute', () => {
          try {
            const r = A.run({ world: app.world, fork: () => createWorldFork(app), series: app.run.series, params: { ...S.params, command: iv()?.command } });
            S.result = { id: A.id, r, tick: app.world.tick };
          } catch (e) { app.toast('analysis failed: ' + (e as Error).message); }
          app.rebuildEditor();
        }, 'mini go'),
        res ? [
          h('p', { class: 'sub' }, `computed at tick ${res.tick}`),
          res.r.note ? h('p', { class: 'note' }, res.r.note) : null,
          h('div', { class: 'kv' }, res.r.values.map((v) => h('div', {}, h('i', {}, v.label), h('b', {}, fmt(v.value, 4) + (v.unit ? ' ' + v.unit : ''))))),
          curveCanvases,
          res.r.flows?.length ? flowList(res.r.flows) : null,
        ] : null),
      section('Seed ensemble',
        h('p', { class: 'note' }, 'How much of what you see is this seed? Runs the same recipe from several seeds in parallel workers.'),
        h('div', { class: 'grid3' }, field('seeds', num(S.seeds, (v) => (S.seeds = Math.max(2, Math.min(12, Math.round(v)))), { min: 2, max: 12, step: 1 })), field('ticks', num(S.horizon, (v) => (S.horizon = Math.max(20, Math.round(v))), { step: 20 })), field('measure', select(metrics.map((m) => [m.id, m.label] as [string, string]), S.metric, (v) => (S.metric = v)))),
        button('run ensemble', async () => {
          const metric = S.metric, every = Math.max(1, Math.round(S.horizon / 80));
          const seeds = Array.from({ length: S.seeds }, (_, i) => app.seed + i);
          app.toast(`running ${seeds.length} worlds for ${S.horizon} ticks…`);
          const rs = await Promise.all(seeds.map((s) => app.pool.run('rollout', { snapshot: createWorld(g.id, app.config, s).snapshot(), ticks: S.horizon, every, metrics: [metric] })));
          S.ensemble = { metric, t: rs[0].t, runs: rs.map((r, i) => ({ seed: seeds[i], v: r.series[metric] })), game: g.id };
          if (app.editor === 'experiments') app.rebuildEditor();
        }, 'mini go'),
        E ? [ensPlot, (() => { const fin = E.runs.map((r) => r.v[r.v.length - 1]); const mean = fin.reduce((a, b) => a + b, 0) / fin.length; const sd = Math.sqrt(fin.reduce((a, b) => a + (b - mean) ** 2, 0) / fin.length); return h('div', { class: 'kv' }, h('div', {}, h('i', {}, `final ${metricById(E.metric)?.label}: mean over seeds`), h('b', {}, fmt(mean))), h('div', {}, h('i', {}, 'standard deviation'), h('b', {}, fmt(sd))), h('div', {}, h('i', {}, 'range'), h('b', {}, `${fmt(Math.min(...fin))} – ${fmt(Math.max(...fin))}`))); })()] : null),
      section('Runs & reproducibility',
        h('div', { class: 'row' },
          button('verify deterministic replay', () => { const t0 = performance.now(); const r = app.verifyReplay(); S.replay = `${r.ok ? '✓ identical' : '✗ DIVERGED'}: replayed ${r.ticks} ticks and ${r.commands} commands from the recording start in ${fmt(performance.now() - t0, 3)} ms; state hash ${r.hash}`; app.rebuildEditor(); }, 'mini'),
          button('export run (JSON)', () => download(`${app.run.id}.run.json`, encodeJSON(app.run, 1)), 'mini'),
          button('export series (CSV)', () => download(`${app.run.id}.csv`, app.tracker.toCSV(app.run), 'text/csv'), 'mini'),
          button('export starting recipe', () => download(`${g.id}-seed${app.seed}.config.json`, JSON.stringify({ game: g.id, seed: app.seed, config: app.config }, null, 1)), 'mini', 'seed + starting configuration. Rebuilds the world as it started; later edits are not included (save a snapshot for those)')),
        S.replay ? h('p', { class: 'note ' + (S.replay.startsWith('✓') ? 'ok' : 'err') }, S.replay) : null,
        h('table', { class: 'runs' }, h('tr', {}, ['run', 'world', 'seed', 'ticks', 'edits', 'start hash'].map((x) => h('th', {}, x))),
          app.tracker.runs.slice(-8).map((r) => h('tr', { class: r === app.run ? 'on' : '' }, [r.id.split('-').slice(0, 2).join('-'), r.game, String(r.seed), `${r.startTick}–${r.endTick}`, String(r.interventions.length), r.startHash.slice(0, 8)].map((x) => h('td', {}, x))))),
        field('compare runs on', select([['', '—'], ...metrics.map((m) => [m.id, m.label] as [string, string])], S.compare, (v) => { S.compare = v; app.rebuildEditor(); })),
        S.compare ? cmpPlot : null),
    );
    return out;
  },
});
/** analyses that probe a counterfactual get an independent rebuilt copy of the live world */
const createWorldFork = (app: App) => worldFromSnapshot(app.world.snapshot());

function flowList(flows: { from: string; to: string; total: number }[]): HTMLElement {
  const max = Math.max(...flows.map((f) => Math.abs(f.total)), 1e-12);
  return h('div', { class: 'flows' }, flows.slice().sort((a, b) => b.total - a.total).slice(0, 14).map((f) => h('div', { class: 'flow' }, h('span', { class: 'ff' }, f.from), h('span', { class: 'bar' }, h('span', { style: { width: `${(Math.abs(f.total) / max) * 100}%` } })), h('span', { class: 'ft' }, f.to), h('b', {}, fmt(f.total, 4)))));
}
