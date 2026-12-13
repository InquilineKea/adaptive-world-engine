import { allComponents, ComponentDef } from '../../kernel/ecs';
import { Parent } from '../../kernel/hierarchy';
import { App, registerEditor } from '../app';
import { button, field, fmt, h, num, put, section, select } from '../dom';

let filter = '';
let addName = '';

registerEditor({
  id: 'entities',
  glyph: '⌬',
  title: 'Entities',
  blurb: 'Inspect and edit any entity: its components, their fields, and its place in the scene graph.',
  build(app: App) {
    const w = app.world;
    const comps = allComponents().filter((c) => w.query(c).length > 0);
    if (!filter || !comps.some((c) => c.name === filter)) filter = comps[0]?.name ?? '';
    const def = comps.find((c) => c.name === filter);
    const list = def ? w.query(def) : [];
    const e = app.selected;
    const out = h('div', {});
    out.append(section('Population',
      h('div', { class: 'kv' }, comps.map((c) => h('div', { title: c.doc }, h('i', {}, c.name), h('b', {}, String(w.query(c).length))))),
      field('browse', select(comps.map((c) => c.name), filter, (v) => { filter = v; app.rebuildEditor(); })),
      h('div', { class: 'chips' }, (list as number[]).slice(0, 60).map((id) => h('button', { class: 'chip' + (id === e ? ' on' : ''), onclick: () => { app.selected = id; app.rebuildEditor(); } }, '#' + id)), list.length > 60 ? h('span', { class: 'note' }, ` +${list.length - 60} more — click one in the view`) : null),
    ));
    if (e < 0 || !w.isAlive(e)) {
      out.append(h('p', { class: 'note' }, 'Select an entity: click a chip above, or click it in the view with the Inspect / Orbit tool.'));
      return out;
    }
    const mine = w.componentsOf(e);
    const parent = w.has(e, Parent) ? w.view(Parent).id[e] : -1;
    const kids = w.query(Parent).filter((c) => w.view(Parent).id[c] === e).length;
    out.append(section(`Entity #${e}`,
      h('p', { class: 'note' }, `scene graph: parent ${parent >= 0 ? '#' + parent : 'none'} · ${kids} children`),
      parent >= 0 ? button('select parent', () => { app.selected = parent; app.rebuildEditor(); }, 'mini') : null,
      mine.map((c) => componentCard(app, e, c)),
      h('div', { class: 'row' },
        select([['', 'add component…'], ...allComponents().filter((c) => !mine.includes(c)).map((c) => c.name)], addName, (v) => (addName = v)),
        button('add', () => { if (addName) { app.command('ecs.add', { entity: e, component: addName }); app.step(0); setTimeout(() => app.rebuildEditor(), 150); } }, 'mini'),
        button('despawn', () => { app.command('ecs.despawn', { entity: e }, true); app.selected = -1; setTimeout(() => app.rebuildEditor(), 150); }, 'mini warn')),
      h('p', { class: 'note' }, 'Edits are queued as commands and applied at the next tick boundary (step once if paused).'),
    ));
    return out;
  },
  refresh(app) {
    // live values: update inputs that are not focused
    const w = app.world, e = app.selected;
    if (e < 0 || !w.isAlive(e)) return;
    document.querySelectorAll<HTMLInputElement>('.ed-body input[data-comp]').forEach((inp) => {
      if (inp === document.activeElement) return;
      const def = allComponents().find((c) => c.name === inp.dataset.comp);
      if (!def || !w.has(e, def)) return;
      const v = (w.view(def) as any)[inp.dataset.field!][e];
      inp.value = String(+(+v).toPrecision(6));
    });
  },
});

function componentCard(app: App, e: number, c: ComponentDef): HTMLElement {
  const view = app.world.view(c) as any;
  return h('div', { class: 'card' },
    h('div', { class: 'card-h' }, h('b', {}, c.name), h('span', { class: 'note' }, c.doc), button('×', () => { app.command('ecs.remove', { entity: e, component: c.name }); setTimeout(() => app.rebuildEditor(), 150); }, 'mini warn', 'remove component')),
    h('div', { class: 'grid2' }, c.fields.map((f) => {
      if (c.schema[f] === 'json') {
        const v = view[f][e];
        const s = JSON.stringify(v) ?? 'null';
        return h('div', { class: 'fld wide' }, h('span', { class: 'fld-l' }, f), h('code', { class: 'json' }, s.length > 90 ? `${s.slice(0, 90)}… (${fmt(s.length)} chars)` : s));
      }
      const inp = num(view[f][e], (v) => app.command('ecs.set', { entity: e, component: c.name, field: f, value: v }));
      inp.dataset.comp = c.name; inp.dataset.field = f;
      return field(f, inp);
    })),
  );
}
