import { AGENT_SUBSTRATE, AgentParams, brainOf, census, DEFAULT_AGENT_PARAMS, Genome, MOTORS, mutateGenome, Organism, SENSORS } from '../../alife/agents';
import { wiringSymmetry } from '../../alife/hyperneat';
import { Transform } from '../../kernel/hierarchy';
import { Rng } from '../../kernel/rng';
import { App, registerEditor } from '../app';
import { cppnEditor } from '../cppnEditor';
import { button, field, fmt, h, put, section, slider } from '../dom';

const RANGES: Partial<Record<keyof AgentParams, [number, number]>> = {
  metabolism: [0, 0.15], moveCost: [0, 0.1], maxSpeed: [0.5, 10], turnRate: [0.5, 8], eatRate: [0.1, 3], reproduceAt: [1.2, 5], commitAge: [0, 30], maxAge: [20, 600], biteRadius: [0.3, 3], emitCost: [0, 0.05], mutation: [0, 4], maxAgents: [50, 1500], floor: [0, 60],
};
let mutSeed = 1;

registerEditor({
  id: 'behavior',
  glyph: '⚚',
  title: 'Behavior',
  blurb: 'Tune the rules agents live by, and open an individual to edit the genome that grows its brain.',
  build(app: App) {
    const out = h('div', {});
    const w = app.world;
    const live = app.game.liveParams ?? [];
    if (live.length) put(out, section('Live behaviour parameters', live.map((p) => field(p.label, slider(app.config[p.key], p.min, p.max, (v) => app.command('config.set', { key: p.key, value: v })))), h('p', { class: 'note' }, 'Read by the simulation every tick; changes are commands and replay exactly.')));
    if (w.plugins.includes('agents')) {
      const P = w.res<AgentParams>('agentParams');
      out.append(
        section('Physiology shared by all organisms', (Object.keys(DEFAULT_AGENT_PARAMS) as (keyof AgentParams)[]).map((k) => { const r = RANGES[k] ?? [0, Math.max(1, P[k] * 4)]; return field(k, slider(P[k], r[0], r[1], (v) => app.command('agents.params', { [k]: v }))); })),
        section('Census (measured)', h('div', { class: 'kv census' })),
      );
      const e = app.selected;
      if (e >= 0 && w.isAlive(e) && w.has(e, Organism)) {
        const O = w.view(Organism), T = w.view(Transform);
        const genome = structuredClone(O.genome[e]) as Genome;
        const brain = brainOf(genome);
        const canvas = h('canvas', { class: 'brain', style: { height: '190px' } });
        requestAnimationFrame(() => drawBrain(canvas, genome));
        out.append(section(`Organism #${e}`,
          h('p', { class: 'note' }, `generation ${O.gen[e]} · form ${['juvenile', 'grazer', 'hunter'][O.form[e]]} · brain: ${brain.links} expressed links, left–right wiring symmetry ${fmt(wiringSymmetry(brain, AGENT_SUBSTRATE))}`),
          h('b', { class: 'sub' }, 'Brain (HyperNEAT substrate: sensors → memory → motors)'), canvas,
          h('b', { class: 'sub' }, 'Genome: the CPPN that paints those weights'),
          cppnEditor(genome.cppn, () => { app.command('ecs.set', { entity: e, component: 'Organism', field: 'genome', value: structuredClone(genome) }); requestAnimationFrame(() => drawBrain(canvas, genome)); }, 300),
          h('div', { class: 'row' },
            button('clone ×12 here', () => app.command('agents.seed', { count: 12, genome, x: T.x[e], y: T.y[e], lineage: O.lineage[e] }, true), 'mini'),
            button('release 12 mutants', () => { const rng = new Rng(mutSeed++); for (let i = 0; i < 12; i++) app.command('agents.seed', { count: 1, genome: mutateGenome(genome, rng, 2), x: T.x[e], y: T.y[e] }, i === 0); }, 'mini')),
          h('p', { class: 'note' }, 'Editing a wire rewrites this individual\'s genome; its brain is rebuilt from the genome and its descendants inherit it.'),
        ));
      } else out.append(h('p', { class: 'note' }, 'Pick the Inspect tool and click an organism to open its brain and genome.'));
    } else if (!live.length) {
      out.append(h('p', { class: 'note' }, app.game.view === 'tissue' ? 'In a tissue world the agents are cells; their behaviour is the developmental rule network — edit it under Development.' : app.world.entityCount > 0 ? 'The agents in this world are driven by a fixed system written in code, not by an editable brain. Inspect and edit their state under Entities.' : 'This world has no agents. Its dynamics are entirely in the Laws panel.'));
    }
    return out;
  },
  refresh(app) {
    const box = document.querySelector('.ed-body .census');
    if (!box || !app.world.plugins.includes('agents')) return;
    const c = census(app.world);
    put(box, ([['organisms', c.n], ['juveniles', c.byForm[0]], ['grazers', c.byForm[1]], ['hunters', c.byForm[2]], ['distinct lineages', c.lineages], ['mean generation', c.meanGen], ['mean body size', c.meanSize], ['mean brain links', c.meanLinks], ['fraction signalling', c.signalling], ['total energy', c.energy]] as [string, number][]).map(([k, v]) => h('div', {}, h('i', {}, k), h('b', {}, fmt(v)))));
  },
});

function drawBrain(canvas: HTMLCanvasElement, genome: Genome): void {
  const b = brainOf(genome);
  const dpr = Math.min(2, devicePixelRatio || 1), W = canvas.clientWidth || 360, H = 190;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const S = AGENT_SUBSTRATE;
  const col = (n: number, i: number) => 70 + ((i + 0.5) / n) * (W - 140);
  const rows = [28, 95, 162];
  const wire = (x0: number, y0: number, x1: number, y1: number, w: number) => {
    if (Math.abs(w) < 1e-6) return;
    g.strokeStyle = w > 0 ? `rgba(95,227,207,${Math.min(0.9, 0.15 + Math.abs(w) / 3)})` : `rgba(255,127,169,${Math.min(0.9, 0.15 + Math.abs(w) / 3)})`;
    g.lineWidth = Math.min(3, 0.4 + Math.abs(w));
    g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  };
  for (let h2 = 0; h2 < b.nHid; h2++) for (let i = 0; i < b.nIn; i++) wire(col(b.nIn, i), rows[0], col(b.nHid, h2), rows[1], b.wIH[h2 * b.nIn + i]);
  for (let o = 0; o < b.nOut; o++) for (let h2 = 0; h2 < b.nHid; h2++) wire(col(b.nHid, h2), rows[1], col(b.nOut, o), rows[2], b.wHO[o * b.nHid + h2]);
  if (b.wHH) for (let a = 0; a < b.nHid; a++) for (let c = 0; c < b.nHid; c++) if (a !== c && Math.abs(b.wHH[a * b.nHid + c]) > 1e-6) { g.strokeStyle = 'rgba(154,167,255,0.5)'; g.lineWidth = 1; g.beginPath(); const x0 = col(b.nHid, c), x1 = col(b.nHid, a); g.moveTo(x0, rows[1]); g.quadraticCurveTo((x0 + x1) / 2, rows[1] - 22, x1, rows[1]); g.stroke(); }
  g.font = '9px "JetBrains Mono", ui-monospace, monospace'; g.textAlign = 'center';
  const dots = (n: number, y: number, labels: string[] | null, c: string) => { for (let i = 0; i < n; i++) { g.fillStyle = c; g.beginPath(); g.arc(col(n, i), y, 4, 0, 6.2832); g.fill(); if (labels) { g.fillStyle = 'rgba(215,235,235,0.8)'; g.fillText(labels[i], col(n, i), y + (y < 60 ? -9 : 15)); } } };
  dots(b.nIn, rows[0], SENSORS, '#5fe3cf'); dots(b.nHid, rows[1], null, '#9aa7ff'); dots(b.nOut, rows[2], MOTORS, '#ffc76a');
  void S;
}
