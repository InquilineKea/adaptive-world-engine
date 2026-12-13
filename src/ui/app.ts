import { Transform } from '../kernel/hierarchy';
import { decodeJSON, encodeJSON, finishRecording, metricById, replay, RunRecord, Snapshot, startRecording, Tracker, World } from '../kernel';
import { allGames, createWorld, GameDef, gameById, worldFromSnapshot } from '../games';
import { Body, Cell, DevProgram, morphology } from '../morpho/tissue';
import { FieldView } from '../render/fieldView';
import { createRD, RD_PRESETS, RDSim, RDSpec } from '../render/gpuField';
import { TissueView } from '../render/tissueView';
import '../render/sprites';
import { WorkerPool } from '../workers/pool';
import { button, clear, put, download, fmt, h, PALETTE, pickFile, plot, select } from './dom';

/** An editor is a panel bound to the app. Register more with `registerEditor`. */
export interface Editor {
  id: string;
  glyph: string;
  title: string;
  blurb: string;
  build(app: App): HTMLElement;
  /** called ~4×/s while visible */
  refresh?(app: App): void;
}
const editors: Editor[] = [];
export const registerEditor = (e: Editor) => void editors.push(e);

export interface Tool { id: string; label: string; hint: string; views: ('tissue' | 'field')[]; needs?: string }
export const TOOLS: Tool[] = [
  { id: 'orbit', label: 'Orbit', hint: 'Drag to orbit, wheel to zoom, click a cell to inspect it', views: ['tissue'] },
  { id: 'scalpel', label: 'Scalpel', hint: 'Drag a line across the body: the smaller side is amputated (worms and xenobots are cut in two)', views: ['tissue'] },
  { id: 'biopsy', label: 'Biopsy', hint: 'Click to remove a ball of cells', views: ['tissue'] },
  { id: 'pen', label: 'V-pen', hint: 'Click to rewrite bioelectric memory (voltage) in a ball of cells', views: ['tissue'] },
  { id: 'select', label: 'Inspect', hint: 'Click an entity to inspect its components', views: ['field'] },
  { id: 'carve', label: 'Chalk', hint: 'Drag to carve coupling channels; right-drag or Shift erases', views: ['field'], needs: 'resonance.carve' },
  { id: 'paint', label: 'Field brush', hint: 'Drag to add to the chosen field (Shift subtracts)', views: ['field'] },
  { id: 'terrain', label: 'Terrain', hint: 'Drag to paint walls / open ground / zones', views: ['field'] },
];

export class App {
  game!: GameDef;
  world!: World;
  seed = 1;
  config: any = {};
  readonly tracker = new Tracker();
  run!: RunRecord;
  readonly pool = new WorkerPool();
  playing = true;
  speed = 1;
  tool = 'orbit';
  brush = { radius: 2.5, value: 1, field: '', material: 1, penV: 0 };
  selected = -1;
  sampleEvery = 5;
  editor = 'develop';
  tissue: TissueView | null = null;
  fieldView: FieldView | null = null;
  rd: { sim: RDSim; spec: RDSpec; preset: string; steps: number; target: number } | null = null;
  rdEnabled = true;
  /** listeners notified when the world object is replaced or a structural edit happens */
  readonly onWorld: (() => void)[] = [];
  private recInit!: Snapshot;
  private last = performance.now();
  private skinBusy = false;
  private skinAt = 0;
  private uiAt = 0;
  private keys = new Set<string>();
  private steer = '';
  private el: Record<string, HTMLElement> = {};
  private stroke: { x0: number; y0: number; x1: number; y1: number } | null = null;
  toastMsg = '';
  msPerTick = 0;

  constructor(readonly root: HTMLElement) {
    this.buildShell();
    const q = new URLSearchParams(location.search);
    this.load(q.get('game') ?? 'morpho', {}, +(q.get('seed') ?? 1));
    if (q.get('editor')) this.showEditor(q.get('editor')!);
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('keydown', (e) => this.key(e, true));
    window.addEventListener('keyup', (e) => this.key(e, false));
    requestAnimationFrame(() => this.frame());
  }

  // ---- world lifecycle ---------------------------------------------------
  load(gameId: string, config: any = {}, seed = this.seed): void {
    const game = gameById(gameId);
    if (!game) return this.toast(`unknown world "${gameId}"`);
    this.install(createWorld(gameId, config, seed), `${game.title} · seed ${seed}`);
  }
  /** adopt a world (new, loaded or restored) and restart recording + tracking */
  install(world: World, name: string): void {
    if (this.run && this.world) this.tracker.finish(this.run, this.world);
    this.world = world;
    this.game = gameById(world.meta.game)!;
    this.seed = world.seed;
    this.config = world.meta.config;
    this.recInit = startRecording(world);
    this.run = this.tracker.start(world, name);
    this.tracker.sample(this.run, world, this.metricIds());
    this.selected = -1;
    this.setupView();
    const tools = this.tools();
    if (!tools.some((t) => t.id === this.tool)) this.tool = tools[0].id;
    this.brush.field = this.game.layers?.[0]?.field ?? '';
    this.renderChrome();
    this.onWorld.forEach((f) => f());
    this.showEditor(this.editor);
  }
  reset(seed = this.seed): void { this.load(this.game.id, this.config, seed); }
  metricIds(): string[] { return this.game.metrics.filter((m) => metricById(m)); }
  tools(): Tool[] { return TOOLS.filter((t) => t.views.includes(this.game.view) && (!t.needs || this.world.commandTypes().includes(t.needs))); }

  /** every edit goes through here so that it is logged, replayable and marked on the charts */
  command(type: string, payload: any = {}, mark = false): void {
    this.world.command(type, payload);
    if (mark) this.run.interventions.push({ tick: this.world.tick, type, payload });
    if (!this.playing) this.renderViews();
  }
  /** worlds whose severed pieces live on as separate bodies: the scalpel removes a slice instead of a side */
  private keepsPieces(): boolean {
    const b = this.world.query(Body)[0];
    return b !== undefined && !!(this.world.view(Body).program[b] as DevProgram).params.fragments;
  }
  step(n = 1): void {
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      this.world.step();
      if (this.world.tick % this.sampleEvery === 0) this.tracker.sample(this.run, this.world, this.metricIds());
    }
    if (n > 0) this.msPerTick = 0.9 * this.msPerTick + 0.1 * ((performance.now() - t0) / n);
  }

  // ---- persistence -------------------------------------------------------
  saveFile(): void { download(`${this.game.id}-seed${this.seed}-t${this.world.tick}.world.json`, encodeJSON(this.world.snapshot())); }
  async loadFile(): Promise<void> {
    const t = await pickFile();
    if (!t) return;
    try {
      const snap = decodeJSON<any>(t);
      // a recipe file ({game, seed, config}) rebuilds from the seed; a snapshot restores exact state
      if (snap.game && snap.tick === undefined) return this.load(snap.game, snap.config ?? {}, snap.seed ?? 1);
      this.install(worldFromSnapshot(snap), `loaded ${snap.meta.game} t=${snap.tick}`);
      this.toast(`loaded snapshot at tick ${snap.tick}, hash ${this.world.hash().slice(0, 8)}`);
    } catch (e) { this.toast('could not load: ' + (e as Error).message); }
  }
  bookmark: Snapshot | null = null;
  setBookmark(): void { this.bookmark = this.world.snapshot(); this.toast(`bookmarked tick ${this.world.tick}`); this.renderChrome(); }
  rewind(): void {
    if (!this.bookmark) return;
    this.install(worldFromSnapshot(this.bookmark), `rewind to t=${this.bookmark.tick}`);
  }
  /** re-run the recorded commands from the recording start and compare state hashes */
  verifyReplay(): { ok: boolean; ticks: number; commands: number; hash: string } {
    const rec = decodeJSON<any>(encodeJSON(finishRecording(this.world, this.recInit)));
    const twin = replay(worldFromSnapshot, rec);
    const ok = twin.hash() === this.world.hash();
    return { ok, ticks: rec.endTick - rec.initial.tick, commands: rec.commands.length, hash: this.world.hash() };
  }

  // ---- shell -------------------------------------------------------------
  private buildShell(): void {
    const e = this.el;
    e.worlds = h('nav', { class: 'worlds' });
    e.transport = h('div', { class: 'transport' });
    e.stage = h('section', { class: 'stage' });
    e.hud = h('div', { class: 'hud' });
    e.tools = h('div', { class: 'tools' });
    e.strip = h('div', { class: 'strip' });
    e.tabs = h('nav', { class: 'tabs' });
    e.body = h('div', { class: 'ed-body' });
    e.toast = h('div', { class: 'toast' });
    e.viewopts = h('div', { class: 'viewopts' });
    e.canvasHost = h('div', { class: 'canvas-host' });
    e.stage.append(e.canvasHost, e.hud, e.tools, e.viewopts, e.strip, e.toast);
    this.root.append(
      h('header', { class: 'top' },
        h('div', { class: 'brand' }, h('span', { class: 'sigil' }, '∂'), h('div', {}, h('b', {}, 'Adaptive World Engine'), h('i', {}, 'an instrument for possible adaptive systems'))),
        e.worlds, e.transport),
      h('main', {}, e.stage, h('aside', { class: 'panel' }, e.tabs, e.body)),
    );
  }
  private setupView(): void {
    const host = clear(this.el.canvasHost);
    this.tissue?.dispose();
    this.tissue = null; this.fieldView = null;
    const canvas = h('canvas', { class: 'view', tabindex: 0 });
    host.append(canvas);
    if (this.game.view === 'tissue') {
      this.tissue = new TissueView(canvas);
      { const r = morphology(this.world).maxRadius; if (r > 14) this.tissue.frame(r * 0.75); }
      if (!this.rd && this.rdEnabled) void this.setPattern('spots (Gray–Scott)', RD_PRESETS['spots (Gray–Scott)']);
    } else {
      this.fieldView = new FieldView(canvas);
      this.fieldView.layers = this.game.layers ?? [];
    }
    canvas.addEventListener('pointerdown', (ev) => this.pointer(ev, 'down'));
    canvas.addEventListener('pointermove', (ev) => this.pointer(ev, 'move'));
    canvas.addEventListener('pointerup', (ev) => this.pointer(ev, 'up'));
    canvas.addEventListener('pointerleave', () => { if (this.fieldView) this.fieldView.cursor = null; });
    canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
    this.resize();
  }
  async setPattern(preset: string, spec: RDSpec): Promise<void> {
    // display-only pattern: seeded by its own generator so it never touches world RNG streams
    let s = 12345;
    const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    const sim = await createRD(spec, 96, rand);
    this.rd?.sim.dispose();
    this.rd = { sim, spec, preset, steps: 0, target: Math.round(4000 / Math.max(0.2, spec.dt)) };
  }
  resize(): void { this.tissue?.resize(); this.fieldView?.resize(); }

  renderChrome(): void {
    const e = this.el;
    clear(e.worlds).append(...allGames().map((g) => h('button', { class: 'world' + (g.id === this.game.id ? ' on' : ''), title: g.tagline, onclick: () => this.load(g.id, {}, this.seed) }, h('b', {}, g.title), h('i', {}, g.view === 'tissue' ? '3-D tissue' : '2-D field'))));
    const seed = h('input', { class: 'num seed', type: 'number', value: String(this.seed), title: 'seed: same seed + same edits = same world', onchange: (ev: Event) => this.reset(+(ev.target as HTMLInputElement).value || 1) });
    const presets = Object.keys(this.game.presets ?? {});
    put(e.transport,
      (e.play = button(this.playing ? '❚❚' : '▶', () => { this.playing = !this.playing; e.play.textContent = this.playing ? '❚❚' : '▶'; }, 'round', 'play / pause (P)')),
      button('▸|', () => { this.playing = false; e.play.textContent = '▶'; this.step(1); this.renderViews(); }, 'round', 'single step (.)'),
      select([['0.25', '¼×'], ['1', '1×'], ['4', '4×'], ['16', '16×']], String(this.speed), (v) => (this.speed = +v)),
      h('span', { class: 'lbl' }, 'seed'), seed,
      presets.length ? select([['', 'preset…'], ...presets], '', (v) => v && this.load(this.game.id, this.game.presets![v], this.seed)) : null,
      button('↺', () => this.reset(), 'round', 'restart from the seed'),
      button('⚑', () => this.setBookmark(), 'round', 'bookmark this instant'),
      this.bookmark ? button('⟲', () => this.rewind(), 'round', `rewind to bookmark (tick ${this.bookmark.tick})`) : null,
      button('⤓', () => this.saveFile(), 'round', 'save world snapshot to a file'),
      button('⤒', () => void this.loadFile(), 'round', 'load a world snapshot'),
      (e.clock = h('span', { class: 'clock' })),
    );
    clear(e.tools).append(...this.tools().map((t) => h('button', { class: 'tool' + (t.id === this.tool ? ' on' : ''), title: t.hint, onclick: () => { this.tool = t.id; this.renderChrome(); } }, t.label)), h('span', { class: 'tool-hint' }, this.tools().find((t) => t.id === this.tool)?.hint ?? ''));
    if (this.tissue) this.tissue.controls.enabled = this.tool === 'orbit';
    const v = this.tissue;
    clear(e.viewopts);
    if (v) {
      e.viewopts.append(
        h('span', { class: 'lbl' }, 'show'),
        select([['fate', 'cell fate'], ['voltage', 'voltage V'], ['m0', 'morphogen m0'], ['m1', 'morphogen m1'], ['m2', 'morphogen m2'], ['energy', 'energy'], ['vmem', 'membrane voltage (mV)'], ['gj', 'gap junctions open'], ['wound', 'wound signal'], ['mode1', 'Laplacian mode 1 (Fiedler)'], ['mode2', 'Laplacian mode 2'], ['curvature', 'bond curvature (Forman–Ricci)']], v.options.channel, (c) => { v.options.channel = c as any; this.skinAt = 0; }),
        ...(['skin', 'cells', 'bonds', 'motion'] as const).map((k) => h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: v.options[k], onchange: (ev: Event) => { v.options[k] = (ev.target as HTMLInputElement).checked; this.skinAt = 0; } }), k)),
        button('frame', () => v.frame(morphology(this.world).maxRadius), 'mini'),
      );
    }
    clear(e.tabs).append(...editors.map((ed) => h('button', { class: 'tab' + (ed.id === this.editor ? ' on' : ''), title: ed.title + ' — ' + ed.blurb, onclick: () => this.showEditor(ed.id) }, h('span', { class: 'glyph' }, ed.glyph), h('span', {}, ed.title))));
    this.renderHud(true);
  }
  showEditor(id: string): void {
    const ed = editors.find((x) => x.id === id) ?? editors[0];
    if (!ed) return;
    this.editor = ed.id;
    for (const b of Array.from(this.el.tabs.children)) b.classList.toggle('on', b.getAttribute('title')?.startsWith(ed.title + ' —') ?? false);
    clear(this.el.body).append(h('div', { class: 'ed-head' }, h('h2', {}, ed.title), h('p', {}, ed.blurb)), ed.build(this));
    ed.refresh?.(this);
  }
  rebuildEditor(): void { this.showEditor(this.editor); }
  toast(msg: string): void {
    this.el.toast.textContent = msg;
    this.el.toast.classList.add('on');
    clearTimeout((this as any)._tt);
    (this as any)._tt = setTimeout(() => this.el.toast.classList.remove('on'), 4200);
  }

  private renderHud(full = false): void {
    const e = this.el;
    if (full) {
      clear(e.hud).append(
        h('div', { class: 'hud-title' }, h('h1', {}, this.game.title), h('p', {}, this.game.brief)),
        (e.status = h('div', { class: 'status' })),
      );
      clear(e.strip);
      e.chart = h('canvas', { class: 'strip-chart' });
      e.read = h('div', { class: 'strip-read' });
      e.strip.append(e.read, e.chart);
    }
    const st = this.game.status?.(this.world) ?? [];
    clear(e.status).append(...st.map((s) => h('div', { class: 'dial' }, h('b', {}, s.value), h('i', {}, s.label))));
    // hashing the whole state can cost tens of ms in big worlds: refresh it at most 1% of the time
    const now = performance.now();
    if (now >= this.hashDue || this.hashWorld !== this.world || !this.playing) {
      if (this.hashTick !== this.world.tick || this.hashWorld !== this.world) {
        this.hashText = this.world.hash().slice(0, 8);
        this.hashTick = this.world.tick; this.hashWorld = this.world;
        this.hashDue = performance.now() + Math.max(1000, (performance.now() - now) * 100);
      }
    }
    e.clock.textContent = `t ${fmt(this.world.tick * this.world.dt, 4)} · tick ${this.world.tick} · ${fmt(this.msPerTick, 2)} ms/tick · #${this.hashText}@${this.hashTick}`;
    // strip chart: each metric normalised to its own observed range; the numbers shown are raw
    const ids = this.metricIds().slice(0, 6);
    const curves = ids.map((id, i) => {
      const s = this.run.series[id] ?? { t: [], v: [] };
      let lo = Infinity, hi = -Infinity;
      for (const x of s.v) { if (x < lo) lo = x; if (x > hi) hi = x; }
      const span = hi - lo || 1;
      return { label: '', x: s.t, y: s.v.map((x) => (x - lo) / span), color: PALETTE[i % PALETTE.length] };
    });
    plot(e.chart as HTMLCanvasElement, curves, { height: 74, marks: this.run.interventions.map((i) => ({ x: i.tick })) });
    clear(e.read).append(...ids.map((id, i) => {
      const s = this.run.series[id];
      return h('div', { class: 'rd', style: { color: PALETTE[i % PALETTE.length] } }, h('b', {}, s?.v.length ? fmt(s.v[s.v.length - 1]) : '—'), h('i', {}, metricById(id)!.label));
    }));
  }

  // ---- input -------------------------------------------------------------
  private key(e: KeyboardEvent, down: boolean): void {
    const t = e.target as HTMLElement;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
    const k = e.key.toLowerCase();
    if (down && k === 'p') { this.playing = !this.playing; this.el.play.textContent = this.playing ? '❚❚' : '▶'; }
    if (down && k === '.') { this.playing = false; this.el.play.textContent = '▶'; this.step(1); this.renderViews(); }
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)) {
      down ? this.keys.add(k) : this.keys.delete(k);
      if (this.world.commandTypes().includes('immune.steer')) e.preventDefault();
    }
  }
  private pilot(): void {
    if (!this.world.commandTypes().includes('immune.steer')) return;
    const K = this.keys, on = (...k: string[]) => (k.some((x) => K.has(x)) ? 1 : 0);
    const s = { turn: on('d', 'arrowright') - on('a', 'arrowleft'), thrust: on('w', 'arrowup') - on('s', 'arrowdown'), call: on(' ') };
    const key = JSON.stringify(s);
    if (key !== this.steer) { this.steer = key; this.world.command('immune.steer', s); }
  }
  private pointer(ev: PointerEvent, phase: 'down' | 'move' | 'up'): void {
    const w = this.world;
    if (this.tissue) {
      const v = this.tissue;
      if (phase === 'down') this.stroke = { x0: ev.clientX, y0: ev.clientY, x1: ev.clientX, y1: ev.clientY };
      if (phase === 'move' && this.stroke) { this.stroke.x1 = ev.clientX; this.stroke.y1 = ev.clientY; }
      if (phase !== 'up' || !this.stroke) return;
      const s = this.stroke; this.stroke = null;
      const moved = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
      if (this.tool === 'scalpel' && moved > 12) {
        const plane = v.strokePlane(w, s.x0, s.y0, s.x1, s.y1);
        if (!plane) { this.toast('the stroke missed the body'); return; }
        if (!this.keepsPieces()) { this.command('tissue.cut', { plane }, true); return; }
        // slice only the body under the stroke, so both of its halves live on
        const spare = w.tryRes<number[]>('tissue.unsplit') ?? [];
        let body = -1;
        for (let i = 0; i <= 16 && body < 0; i++) {
          const c = v.pick(w, s.x0 + ((s.x1 - s.x0) * i) / 16, s.y0 + ((s.y1 - s.y0) * i) / 16);
          if (c >= 0 && !spare.includes(w.view(Cell).body[c])) body = w.view(Cell).body[c];
        }
        if (body < 0) { this.toast('the stroke missed the body'); return; }
        this.command('tissue.cut', { slab: [plane[0], plane[1], plane[2], plane[3] - 0.7, plane[3] + 0.7], body }, true);
        return;
      }
      if (moved > 5) return;
      const e = v.pick(w, ev.clientX, ev.clientY);
      if (e < 0) return;
      const T = w.view(Transform);
      const at = { x: T.x[e], y: T.y[e], z: T.z[e], r: this.brush.radius };
      if (this.tool === 'biopsy') this.command('tissue.cut', at, true);
      else if (this.tool === 'pen') this.command('tissue.pen', { ...at, channel: 'v', value: this.brush.penV }, true);
      else { this.selected = e; v.selected = e; this.onWorld.forEach((f) => f()); if (this.editor === 'entities') this.rebuildEditor(); }
      return;
    }
    const v = this.fieldView;
    if (!v) return;
    const [x, y] = v.toWorld(ev.clientX, ev.clientY);
    const active = this.tool !== 'select';
    v.cursor = active ? { x, y, r: this.tool === 'carve' ? 0.6 : this.brush.radius } : null;
    const dragging = (ev.buttons & 3) !== 0 && phase !== 'up';
    if (phase === 'down') (ev.target as HTMLElement).setPointerCapture(ev.pointerId);
    if (this.tool === 'select') {
      if (phase === 'down') { this.selected = v.pick(w, x, y, Math.max(1.5, 12 / v.scale)); v.selected = this.selected; if (this.editor === 'entities' || this.editor === 'behavior') this.rebuildEditor(); }
      return;
    }
    if (!dragging) return;
    const erase = ev.shiftKey || (ev.buttons & 2) !== 0;
    if (this.tool === 'carve') this.command('resonance.carve', { x, y, radius: 0.6, erase });
    else if (this.tool === 'paint') this.command('field.paint', { field: this.brush.field, x, y, radius: this.brush.radius, value: (erase ? -1 : 1) * this.brush.value * 0.2, soft: true });
    else if (this.tool === 'terrain') this.command('terrain.paint', { x, y, radius: this.brush.radius, material: erase ? 0 : this.brush.material });
  }

  // ---- frame -------------------------------------------------------------
  private renderViews(): void {
    if (this.tissue) {
      this.tissue.selected = this.selected;
      this.tissue.render(this.world);
    } else if (this.fieldView) { this.fieldView.selected = this.selected; this.fieldView.render(this.world); }
  }
  private frame(): void {
    const now = performance.now();
    const real = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (this.playing) {
      this.pilot();
      // world time advances at 10 world-seconds per real second × speed, capped by a 14 ms budget
      const want = Math.max(0, Math.round((real * 10 * this.speed) / this.world.dt + this.frac));
      this.frac = (real * 10 * this.speed) / this.world.dt + this.frac - want;
      const t0 = performance.now();
      let done = 0;
      while (done < want && performance.now() - t0 < 14) { this.step(1); done++; }
      if (done < want) this.frac = 0;
    }
    if (this.rd && this.tissue && this.rd.steps < this.rd.target) {
      // display-only pattern: on the CPU fallback it gets a 3 ms slice per frame
      let n = 0;
      if (this.rd.sim.backend === 'webgpu') { n = 200; this.rd.sim.step(n); }
      else { const t0 = performance.now(); do { this.rd.sim.step(4); n += 4; } while (performance.now() - t0 < 3); }
      const before = this.rd.steps;
      this.rd.steps += n;
      if (Math.floor(this.rd.steps / 480) !== Math.floor(before / 480) || this.rd.steps >= this.rd.target) void this.rd.sim.read().then((uv) => { this.tissue?.setPattern(this.rdEnabled ? uv : null, 96); this.skinAt = 0; });
    }
    this.renderViews();
    if (this.tissue && this.tissue.options.skin && !this.skinBusy && now - this.skinAt > 350) {
      const c = this.tissue.cloud(this.world), world = this.world, view = this.tissue;
      if (c.x.length) {
        this.skinBusy = true;
        this.skinAt = now;
        this.pool.run('skin', { x: c.x, y: c.y, z: c.z, radius: 1.15, voxel: c.x.length > 500 ? 0.5 : 0.4 }).then((r) => { if (this.world === world && this.tissue === view) view.setSkin(world, r.mesh, r.owner, c.ids); }).catch(() => {}).finally(() => (this.skinBusy = false));
      } else view.clearSkin();
    }
    if (now - this.uiAt > 250) {
      this.uiAt = now;
      this.renderHud();
      editors.find((x) => x.id === this.editor)?.refresh?.(this);
    }
    requestAnimationFrame(() => this.frame());
  }
  private frac = 0;
  private hashDue = 0;
  private hashTick = -1;
  private hashText = '';
  private hashWorld: World | null = null;
}
