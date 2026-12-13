import { Organism, Genome } from '../alife/agents';
import { Leukocyte, Microbe } from '../games/immune';
import { registerSprite } from './fieldView';

/** Sprites for the built-in agent types. Import this module once from the app entry point. */
registerSprite({
  component: Organism,
  draw({ g, world, scale }, e, x, y) {
    const O = world.view(Organism);
    const gen = O.genome[e] as Genome;
    const r = Math.max(2, (gen?.size ?? 1) * 0.5 * scale), hd = O.heading[e], form = O.form[e];
    const hue = Math.round((gen?.hue ?? 0) * 360);
    g.save();
    g.translate(x, y); g.rotate(hd);
    g.fillStyle = `hsla(${hue}, ${form === 2 ? 95 : 70}%, ${form === 0 ? 78 : 62}%, 0.92)`;
    g.beginPath();
    if (form === 2) { g.moveTo(r * 1.9, 0); g.lineTo(-r, r * 0.9); g.lineTo(-r * 0.4, 0); g.lineTo(-r, -r * 0.9); }
    else if (form === 1) { g.ellipse(0, 0, r * 1.2, r * 0.8, 0, 0, 6.2832); }
    else g.arc(0, 0, r * 0.6, 0, 6.2832);
    g.fill();
    if (form === 1) { g.strokeStyle = `hsla(${hue}, 80%, 80%, 0.5)`; g.lineWidth = 1; g.beginPath(); g.moveTo(-r * 1.2, 0); g.quadraticCurveTo(-r * 2, r * Math.sin(O.age[e] * 3), -r * 2.6, 0); g.stroke(); }
    if (O.emit[e] > 0.3) { g.strokeStyle = 'rgba(220,140,255,0.55)'; g.lineWidth = 1; g.beginPath(); g.arc(0, 0, r * 2.2, 0, 6.2832); g.stroke(); }
    g.restore();
  },
});
registerSprite({
  component: Microbe,
  draw({ g, world, scale }, e, x, y) {
    const s = world.view(Microbe).strain[e];
    g.fillStyle = ['#d7ff3e', '#ff9a3e', '#ff5fa8'][s % 3];
    const r = Math.max(1.5, 0.32 * scale);
    g.beginPath();
    for (let i = 0; i < 6; i++) { const a = (i / 6) * 6.2832 + e, rr = i % 2 ? r : r * 1.7; g.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr); }
    g.fill();
  },
});
registerSprite({
  component: Leukocyte,
  draw({ g, world, scale, time }, e, x, y) {
    const L = world.view(Leukocyte);
    const r = Math.max(3, 0.6 * scale) * (L.player[e] ? 1.5 : 1);
    g.fillStyle = L.player[e] ? 'rgba(255,244,214,0.95)' : `rgba(150,215,255,${0.45 + 0.5 * L.stamina[e]})`;
    g.beginPath();
    for (let i = 0; i <= 16; i++) { const a = (i / 16) * 6.2832, rr = r * (1 + 0.16 * Math.sin(a * 3 + time * 2 + e)); g.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr); }
    g.fill();
    if (L.player[e]) {
      g.strokeStyle = '#ffd27a'; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x + Math.cos(L.heading[e]) * r * 1.3, y + Math.sin(L.heading[e]) * r * 1.3); g.lineTo(x + Math.cos(L.heading[e]) * r * 2.3, y + Math.sin(L.heading[e]) * r * 2.3); g.stroke();
      if (L.call[e] > 0) { g.strokeStyle = 'rgba(90,170,255,0.7)'; g.beginPath(); g.arc(x, y, r * (2 + (time % 1) * 2), 0, 6.2832); g.stroke(); }
    }
  },
});
