// Browser smoke check: loads every world and every editor through Chrome's CDP endpoint and
// reports console errors. Usage: npm run dev (port 5199) then node scripts/smoke.mjs [url] [cdp]
import { chromium } from 'playwright-core';
const url = process.argv[2] ?? 'http://localhost:5199/';
const browser = await chromium.connectOverCDP(process.argv[3] ?? 'http://localhost:29229');
const page = await browser.contexts()[0].newPage();
await page.setViewportSize({ width: 1500, height: 900 });
const errors = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message + '\n' + (e.stack ?? '').split('\n').slice(0, 4).join('\n')));
let fail = 0;
for (const game of ['morpho', 'aquatic', 'resonance', 'immune']) {
  await page.goto(`${url}?game=${game}`);
  await page.waitForTimeout(2500);
  for (const ed of ['develop', 'evolve', 'geometry', 'entities', 'operators', 'behavior', 'experiments']) {
    await page.evaluate((id) => window.awe.showEditor(id), ed);
    await page.waitForTimeout(350);
  }
  const s = await page.evaluate(() => ({ tick: awe.world.tick, hash: awe.world.hash().slice(0, 8), replay: awe.verifyReplay().ok, pool: awe.pool.mode, ms: +awe.msPerTick.toFixed(2) }));
  console.log(game, JSON.stringify(s));
  if (!s.replay || s.tick === 0) fail++;
  if (process.argv.includes('--shots')) await page.screenshot({ path: `/tmp/awe-${game}.png` });
}
console.log(errors.length ? 'ERRORS:\n' + [...new Set(errors)].join('\n') : 'no console errors');
await page.close();
await browser.close();
process.exit(errors.length || fail ? 1 : 0);
