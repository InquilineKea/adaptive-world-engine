import { allStrategies, bestOf, createSearch, DEFAULT_SEARCH, Individual, SearchState, stepSearch } from '../../alife/evolve';
import { census } from '../../alife/agents';
import { Rng } from '../../kernel/rng';
import { allObjectives, mutateProgram, OBJECTIVE_VARS, programDomain, resolveObjective } from '../../games/morpho';
import { Body, DevProgram } from '../../morpho/tissue';
import { xenoDomain, XenoDesign } from '../../games/xenobots';
import { Phenotype } from '../../workers/tasks';
import { App, registerEditor } from '../app';
import { button, field, fmt, h, num, plot, plotCanvas, put, section, select, text } from '../dom';

/** Evolution state lives outside the panel so a search keeps running while you use other editors. */
const S = {
  objective: 'limbs', custom: 'limb / cells * (components == 1)', strategy: 'map-elites', pop: 12, ticks: 500, gens: 8,
  search: null as SearchState<DevProgram> | null, running: false, stop: false, status: '', picked: null as Individual<DevProgram> | null,
  litter: [] as { program: DevProgram; pheno: Phenotype | null }[], parent: null as DevProgram | null, breedGen: 0, breedSeed: 1, strength: 2,
};
const objectiveId = () => (S.objective === 'custom' ? 'expr:' + S.custom : S.objective);
const current = (app: App): DevProgram => structuredClone(app.world.view(Body).program[app.world.query(Body)[0]]) as DevProgram;

async function runSearch(app: App): Promise<void> {
  try { resolveObjective(objectiveId()); } catch (e) { S.status = 'objective error: ' + (e as Error).message; return; }
  const base = current(app);
  if (!S.search || S.search.strategy !== S.strategy) S.search = createSearch<DevProgram>(S.strategy, app.seed);
  const obj = objectiveId(), domain = programDomain(obj, () => structuredClone(base), S.ticks);
  S.running = true; S.stop = false;
  for (let g = 0; g < S.gens && !S.stop; g++) {
    S.status = `generation ${S.search.generation + 1}: evaluating ${S.pop} developmental programs on ${app.pool.mode === 'workers' ? app.pool.size + ' workers' : 'the main thread'}…`;
    await stepSearch(S.search, domain, { populationSize: S.pop, bins: 6 }, (genomes, seed) => app.pool.map(genomes, (chunk) => app.pool.run('evaluate', { programs: chunk, seed, objective: obj, ticks: S.ticks })));
    if (app.editor === 'evolve') app.rebuildEditor();
  }
  S.running = false;
  S.status = `stopped after ${S.search.generation} generations, ${S.search.evaluations} bodies grown and measured`;
  if (app.editor === 'evolve') app.rebuildEditor();
}
async function breed(app: App, parent: DevProgram): Promise<void> {
  const rng = new Rng(S.breedSeed * 7919 + S.breedGen);
  S.parent = parent;
  S.litter = [{ program: parent, pheno: null }, ...Array.from({ length: 8 }, () => ({ program: mutateProgram(parent, rng, S.strength), pheno: null }))];
  S.breedGen++;
  if (app.editor === 'evolve') app.rebuildEditor();
  await Promise.all(S.litter.map(async (kid) => { kid.pheno = await app.pool.run('develop', { program: kid.program, seed: app.seed, ticks: S.ticks }).catch(() => null); if (app.editor === 'evolve') drawLitter(app); }));
}
function thumb(c: HTMLCanvasElement, p: Phenotype | null): void {
  const dpr = Math.min(2, devicePixelRatio || 1), W = c.clientWidth || 110, H = W;
  c.width = W * dpr; c.height = H * dpr;
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  if (!p) { g.fillStyle = 'rgba(200,225,225,0.5)'; g.font = '10px ui-monospace, monospace'; g.fillText('growing…', 8, H / 2); return; }
  let R = 4;
  for (let i = 0; i < p.x.length; i++) R = Math.max(R, Math.hypot(p.x[i], p.y[i]));
  const s = (W / 2 - 6) / R;
  const order = Array.from(p.x, (_, i) => i).sort((a, b) => p.z[a] - p.z[b]);
  for (const i of order) { g.fillStyle = p.colors[p.type[i]] ?? '#888'; g.globalAlpha = 0.85; g.beginPath(); g.arc(W / 2 + p.x[i] * s, H / 2 - p.y[i] * s, Math.max(1, 0.5 * s), 0, 6.2832); g.fill(); }
  g.globalAlpha = 1;
}
function drawLitter(app: App): void {
  document.querySelectorAll<HTMLElement>('.ed-body .kid').forEach((el, i) => {
    const k = S.litter[i];
    if (!k) return;
    thumb(el.querySelector('canvas')!, k.pheno);
    el.querySelector('i')!.textContent = k.pheno ? `${k.pheno.m.cells} cells · ${k.pheno.m.byType[3] ?? 0} limb · ${k.pheno.m.components} pc` : '…';
  });
  void app;
}

/** Xenobot worlds search over body designs (shape + cilia), not developmental programs. */
const X = { strategy: 'map-elites', pop: 8, ticks: 2500, gens: 4, search: null as SearchState<XenoDesign> | null, running: false, stop: false, status: '', picked: null as Individual<XenoDesign> | null };
async function runXeno(app: App): Promise<void> {
  if (!X.search || X.search.strategy !== X.strategy) X.search = createSearch<XenoDesign>(X.strategy, app.seed);
  const { design: _d, ...config } = app.config ?? {};
  const domain = xenoDomain(X.ticks, config);
  X.running = true; X.stop = false;
  for (let g = 0; g < X.gens && !X.stop; g++) {
    X.status = `generation ${X.search.generation + 1}: running ${X.pop} dishes for ${X.ticks} ticks on ${app.pool.mode === 'workers' ? app.pool.size + ' workers' : 'the main thread'}…`;
    if (app.editor === 'evolve') app.rebuildEditor();
    await stepSearch(X.search, domain, { populationSize: X.pop, bins: 6 }, (genomes, seed) => app.pool.map(genomes, (chunk) => app.pool.run('xenoEvaluate', { designs: chunk, seed, ticks: X.ticks, config })));
  }
  X.running = false;
  X.status = `stopped after ${X.search.generation} generations, ${X.search.evaluations} dishes run and measured`;
  if (app.editor === 'evolve') app.rebuildEditor();
}
function xenoPanel(app: App): HTMLElement {
  const st = X.search, out = h('div', {});
  const hist = plotCanvas(130), map = h('canvas', { class: 'elites' });
  requestAnimationFrame(() => {
    if (!st) return;
    const x = st.history.map((r) => r.generation);
    plot(hist, [{ label: 'best fitness', x, y: st.history.map((r) => r.best) }, { label: 'mean', x, y: st.history.map((r) => r.mean) }], { xLabel: 'generation', zero: true });
    drawMap(map, st, (ind) => { X.picked = ind; app.rebuildEditor(); });
  });
  const best = st ? bestOf(st) : undefined, pick = X.picked ?? best;
  put(out,
    section('Body design search',
      h('p', { class: 'note' }, 'Each candidate is a body design (radius, mouth opening, ciliated fraction, thrust, swirl). It is placed in a fresh dish of loose cells and run; fitness = offspring assembled + piled cells / 200. Every number below is measured from those runs.'),
      field('search strategy', select(allStrategies().map((s) => [s.id, s.label] as [string, string]), X.strategy, (v) => { X.strategy = v; X.search = null; app.rebuildEditor(); })),
      h('div', { class: 'grid3' }, field('population', num(X.pop, (v) => (X.pop = Math.max(2, Math.round(v))), { min: 2, max: 32, step: 1 })), field('generations', num(X.gens, (v) => (X.gens = Math.max(1, Math.round(v))), { min: 1, max: 50, step: 1 })), field('ticks per dish', num(X.ticks, (v) => (X.ticks = Math.round(v)), { min: 500, max: 6000, step: 250 }))),
      h('div', { class: 'row' },
        X.running ? button('stop after this generation', () => (X.stop = true), 'mini warn') : button(st ? 'continue search' : 'run search', () => void runXeno(app), 'mini go'),
        st && !X.running ? button('discard search', () => { X.search = null; X.picked = null; X.status = ''; app.rebuildEditor(); }, 'mini') : null),
      h('p', { class: 'note evstat xeno' }, X.status),
    ),
    st && st.history.length ? section('Search results (measured)',
      hist,
      h('p', { class: 'note' }, 'Design map: mouth opening → , cells piled ↑ . Brightness = fitness of the best design in each cell. Click a cell.'),
      map,
      pick ? h('div', { class: 'card' },
        h('div', { class: 'card-h' }, h('b', {}, pick === best ? 'best so far' : 'selected'), h('span', { class: 'note' }, `#${pick.id}, born generation ${pick.gen}`)),
        h('div', { class: 'kv' }, h('div', {}, h('i', {}, 'fitness'), h('b', {}, fmt(pick.eval.fitness))), Object.entries(pick.eval.info ?? {}).map(([k, v]) => h('div', {}, h('i', {}, k), h('b', {}, fmt(v)))), Object.entries(pick.genome).map(([k, v]) => h('div', {}, h('i', {}, k), h('b', {}, fmt(v as number))))),
        h('div', { class: 'row' }, button('run this design in the main world', () => { app.load(app.game.id, { ...app.config, design: pick.genome }); app.toast(`design #${pick.id} loaded`); }, 'mini go'))) : null,
    ) : null,
  );
  return out;
}

registerEditor({
  id: 'evolve',
  glyph: '⚘',
  title: 'Evolution',
  blurb: 'Breed bodies by eye, or state an objective and let a search explore the space of developmental programs.',
  build(app: App) {
    const w = app.world;
    if (w.tryRes('xeno')) return xenoPanel(app);
    if (!w.plugins.includes('tissue') || w.query(Body)[0] === undefined) {
      const c = w.plugins.includes('agents') ? census(w) : null;
      return h('div', {}, h('p', { class: 'note' }, c ? `Evolution in this world is open-ended and happens inside the simulation: organisms that gather enough energy reproduce with mutation (rate under Behavior → mutation). Right now: ${c.n} organisms in ${c.lineages} lineages, mean generation ${fmt(c.meanGen)}.` : 'This world has nothing to evolve.'), h('p', { class: 'note' }, 'Objective-driven search (GA, novelty search, MAP-Elites) and interactive breeding operate on developmental programs in the Morphogenesis Sandbox. The search API (src/alife/evolve.ts) is generic: give it a Domain for any genome.'));
    }
    const out = h('div', {});
    const adopt = (p: DevProgram, why: string) => { app.command('tissue.regrow', { program: p }, true); app.toast(`${why} is now developing in the main world`); };
    // ---- breeding
    const grid = h('div', { class: 'litter' }, S.litter.map((k, i) => h('button', { class: 'kid' + (i === 0 ? ' parent' : ''), title: i === 0 ? 'the parent (unchanged)' : 'click: make this the parent of the next litter', onclick: () => void breed(app, k.program) }, h('canvas', {}), h('i', {}, '…'), i === 0 ? h('b', {}, 'parent') : null, h('span', { class: 'adopt', title: 'grow this one in the main world', onclick: (e: Event) => { e.stopPropagation(); adopt(k.program, k.program.name); } }, '⤴'))));
    requestAnimationFrame(() => drawLitter(app));
    // ---- search
    const st = S.search;
    const hist = plotCanvas(130), map = h('canvas', { class: 'elites' });
    requestAnimationFrame(() => {
      if (!st) return;
      const x = st.history.map((r) => r.generation);
      plot(hist, [{ label: 'best fitness', x, y: st.history.map((r) => r.best) }, { label: 'mean', x, y: st.history.map((r) => r.mean) }, { label: 'behaviour coverage', x, y: st.history.map((r) => r.coverage) }], { xLabel: 'generation', zero: true });
      drawMap(map, st, (ind) => { S.picked = ind; app.rebuildEditor(); });
    });
    const best = st ? bestOf(st) : undefined;
    const pick = S.picked ?? best;
    put(out,
      section('Interactive breeding',
        h('p', { class: 'note' }, 'Nine bodies grown in background workers from the parent\'s rules plus mutations. Click the one you like; it parents the next litter.'),
        h('div', { class: 'row' },
          button(S.litter.length ? 'new litter from the living body' : 'start breeding from the living body', () => void breed(app, current(app)), 'mini'),
          field('mutation strength', num(S.strength, (v) => (S.strength = v), { min: 0.2, max: 6 })),
          field('grow for ticks', num(S.ticks, (v) => (S.ticks = Math.round(v)), { min: 100, max: 1500, step: 50 }))),
        grid,
        S.litter.length ? h('p', { class: 'note' }, `litter ${S.breedGen} · ⤴ adopts a body into the main world`) : null,
      ),
      section('Objective',
        field('fitness', select([...allObjectives().map((o) => [o.id, o.label] as [string, string]), ['custom', 'custom expression…']], S.objective, (v) => { S.objective = v; S.search = null; app.rebuildEditor(); })),
        S.objective === 'custom'
          ? [field('fitness =', text(S.custom, (v) => { S.custom = v; S.search = null; try { resolveObjective('expr:' + v); S.status = 'objective compiles'; } catch (e) { S.status = 'objective error: ' + (e as Error).message; } app.rebuildEditor(); }, 'txt expr')), h('p', { class: 'note' }, `measured variables: ${OBJECTIVE_VARS.join(', ')}`)]
          : h('p', { class: 'note' }, allObjectives().find((o) => o.id === S.objective)?.doc),
        field('search strategy', select(allStrategies().map((s) => [s.id, s.label] as [string, string]), S.strategy, (v) => { S.strategy = v; S.search = null; app.rebuildEditor(); })),
        h('p', { class: 'note' }, allStrategies().find((s) => s.id === S.strategy)?.description),
        h('div', { class: 'grid3' }, field('population', num(S.pop, (v) => (S.pop = Math.max(2, Math.round(v))), { min: 2, max: 64, step: 1 })), field('generations', num(S.gens, (v) => (S.gens = Math.max(1, Math.round(v))), { min: 1, max: 200, step: 1 })), field('default for population', h('span', { class: 'note' }, String(DEFAULT_SEARCH.populationSize)))),
        h('div', { class: 'row' },
          S.running ? button('stop after this generation', () => (S.stop = true), 'mini warn') : button(st ? 'continue search' : 'run search', () => void runSearch(app), 'mini go'),
          st && !S.running ? button('discard search', () => { S.search = null; S.picked = null; S.status = ''; app.rebuildEditor(); }, 'mini') : null),
        h('p', { class: 'note evstat' }, S.status),
      ),
      st ? section('Search results (measured)',
        hist,
        h('p', { class: 'note' }, 'Behaviour map: elongation → , limb fraction ↑ . Brightness = fitness of the best body found in each cell. Click a cell.'),
        map,
        pick ? h('div', { class: 'card' },
          h('div', { class: 'card-h' }, h('b', {}, pick === best ? 'best so far' : 'selected'), h('span', { class: 'note' }, `#${pick.id}, born generation ${pick.gen}`)),
          h('div', { class: 'kv' }, h('div', {}, h('i', {}, 'fitness'), h('b', {}, fmt(pick.eval.fitness))), Object.entries(pick.eval.info ?? {}).map(([k, v]) => h('div', {}, h('i', {}, k), h('b', {}, fmt(v))))),
          h('div', { class: 'row' }, button('grow in the main world', () => adopt(pick.genome, `program #${pick.id}`), 'mini go'), button('breed from it', () => void breed(app, pick.genome), 'mini'))) : null,
      ) : null,
    );
    return out;
  },
  refresh() {
    const el = document.querySelector('.ed-body .evstat');
    const status = el?.classList.contains('xeno') ? X.status : S.status;
    if (el && el.textContent !== status) el.textContent = status;
  },
});

function drawMap<G>(c: HTMLCanvasElement, st: SearchState<G>, onPick: (i: Individual<G>) => void): void {
  const bins = 6, W = c.clientWidth || 300, H = Math.round(W * 0.6), dpr = Math.min(2, devicePixelRatio || 1);
  c.style.height = H + 'px'; c.width = W * dpr; c.height = H * dpr;
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const cell = new Map<string, Individual<G>>();
  for (const ind of [...Object.values(st.grid), ...st.archive, ...st.population]) {
    const k = `${Math.min(bins - 1, Math.floor(ind.eval.behavior[0] * bins))},${Math.min(bins - 1, Math.floor(ind.eval.behavior[1] * bins))}`;
    const cur = cell.get(k);
    if (!cur || ind.eval.fitness > cur.eval.fitness) cell.set(k, ind);
  }
  let hi = 1e-9;
  for (const i of cell.values()) hi = Math.max(hi, i.eval.fitness);
  const cw = W / bins, ch = H / bins;
  for (let i = 0; i < bins; i++) for (let j = 0; j < bins; j++) {
    const ind = cell.get(`${i},${j}`);
    g.fillStyle = ind ? `rgba(95,227,207,${0.12 + 0.88 * Math.max(0, ind.eval.fitness / hi)})` : 'rgba(255,255,255,0.03)';
    g.fillRect(i * cw + 1, H - (j + 1) * ch + 1, cw - 2, ch - 2);
    if (ind) { g.fillStyle = '#04151a'; g.font = '10px ui-monospace, monospace'; g.textAlign = 'center'; g.fillText(fmt(ind.eval.fitness, 2), i * cw + cw / 2, H - (j + 0.5) * ch + 3); }
  }
  c.onclick = (ev) => { const r = c.getBoundingClientRect(); const ind = cell.get(`${Math.floor((ev.clientX - r.left) / cw)},${Math.floor((H - (ev.clientY - r.top)) / ch)}`); if (ind) onPick(ind); };
}
