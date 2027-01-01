import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { startVisualizer } from '../server.mjs';

const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const executablePath = process.env.CHROME_PATH ?? (existsSync(localChrome) ? localChrome : undefined);
const browserOptions = { executablePath, headless: true, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] };
const dataSource = '# Keep this comment. 👋\n(marker ^left 3 ^top 4 (label "Position"))\n';
const pauseAfterEffect = '(breakpoint)';
const progSource = `(fn main []\n  (var n 3)\n  ($fs/write_text "effects.log" $"\${($fs/read_text "effects.log")}once\\n")\n  ${pauseAfterEffect}\n  (+ n 1))\n`;

async function fixture(t) {
  const dir = await realpath(await mkdtemp('/tmp/gvb-'));
  const data = path.join(dir, 'marker.gene'), program = path.join(dir, 'app.gene');
  const effects = path.join(dir, 'effects.log');
  await Promise.all([writeFile(data, dataSource), writeFile(program, progSource), writeFile(effects, '')]);
  const browser = await chromium.launch(browserOptions);
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const apps = [];
  t.after(async () => {
    await browser.close();
    await Promise.all(apps.map(service => service.close()));
    await rm(dir, { recursive: true, force: true });
  });
  return { browser, page, errors, data, program, effects, cache: path.join(dir, 'views.json'), async start(modes = {}) {
    const app = await startVisualizer({ ...modes, files: [[data, 'data'], [program, 'program']],
      cache: path.join(dir, 'views.json'), debugDirectory: path.join(dir, 'd') });
    apps.push(app);
    await page.goto(app.url);
    await page.waitForFunction(() => !!document.querySelector('#target-picker')?.value);
    return app;
  } };
}

async function hasText(page, selector, value) {
  await page.waitForFunction(([s, v]) => (document.querySelector(s)?.textContent ?? '').trim().includes(v), [selector, value]);
}
async function choose(page, label) {
  await page.locator('#target-picker').selectOption({ label });
  await hasText(page, '#target-title', label);
}
async function pick(page, label) {
  const card = page.locator(`#tree-svg .tree-card[aria-label="${label}"]`);
  await card.waitFor();
  await card.press('Enter');
}

// Tests exercise browser interaction through the real local host and Gene reader.
test('read-only navigation, synchronized highlighting, SVG/Three.js and restart', { timeout: 45000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  const app = await f.start();
  await hasText(page, '#target-title', 'marker.gene');
  assert.equal(await page.locator('#edit-source').isVisible(), false);
  assert.equal(await page.locator('#runtime-toggle').isVisible(), false);
  await pick(page, '^left, Int');
  await hasText(page, '#selected-value', '3');
  await hasText(page, '#source-code .source-selected', '3');
  const segment = page.locator('#breadcrumb button').filter({ hasText: /left/ }).last();
  await segment.press('F2');
  await page.locator('#path-input').fill('top');
  await page.locator('#path-input').press('Enter');
  await hasText(page, '#selected-value', '4');
  await hasText(page, '#source-code .source-selected', '4');
  assert.equal(await readFile(f.data, 'utf8'), dataSource);
  await page.locator('#pin-path').click();
  await page.locator('#zoom-in').click();
  await page.waitForFunction(() => document.querySelector('#zoom-value').textContent.trim() !== '100%');
  const zoom = await page.locator('#zoom-value').textContent();
  await page.locator('#renderer-3d').click();
  await page.locator('#scene-3d canvas').waitFor();
  assert.ok(await page.locator('#scene-3d button[data-selected="true"]').count());
  await page.locator('#renderer-2d').click();
  // Ensure the last view has actually been saved before deliberately killing the connection.
  for (let i = 0; i < 100; i++) {
    const snapshot = JSON.parse(await readFile(f.cache, 'utf8'));
    const view = snapshot.views[snapshot.lastTarget];
    if (view?.renderer === '2d' && view.pins?.length === 1 && view.zoom2d?.k) break;
    assert.notEqual(i, 99, 'View preferences were not saved.');
    await sleep(25);
  }
  await choose(page, 'app.gene');
  await app.close();
  await f.start();
  await hasText(page, '#target-title', 'app.gene');
  await choose(page, 'marker.gene');
  await hasText(page, '#selected-value', '4');
  await hasText(page, '#pin-count', '1');
  assert.equal(await page.locator('#zoom-value').textContent(), zoom);
  assert.deepEqual(f.errors, []);
});

test('structured and source edits show diagnostics and save a reviewed revision', { timeout: 35000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  await f.start({ edit: true });
  await pick(page, '^left, Int');
  await page.locator('#replace-node').click();
  await page.locator('#replace-input').fill('17');
  await page.locator('#replace-apply').click();
  await hasText(page, '#selected-value', '17');
  await page.locator('#diff').click();
  await hasText(page, '#diff-lines', '^left 17');
  assert.equal(await readFile(f.data, 'utf8'), dataSource);
  await page.locator('#diff-save').click();
  await page.waitForFunction(() => !document.querySelector('#diff-dialog').open);
  assert.equal(await readFile(f.data, 'utf8'), dataSource.replace('^left 3', '^left 17'));
  if (!await page.locator('#source-input').isVisible()) await page.locator('#edit-source').click();
  await page.locator('#source-input').fill('(');
  await page.waitForFunction(() => /unterminated|not closed/.test(document.querySelector('#diagnostic')?.textContent ?? ''));
  assert.ok(await page.locator('#tree-state').isVisible());
  assert.ok(await page.locator('#save').isDisabled());
  assert.deepEqual(f.errors, []);
});

test('the runtime timeline replays observations without sending execution commands', { timeout: 35000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', frame => {
    try { sent.push(JSON.parse(frame.payload.toString())); } catch { /* not a JSON request */ }
  }));
  await f.start({ debug: true });
  await choose(page, 'app.gene');
  await page.locator('#runtime-toggle').click();
  assert.equal(await page.locator('#timeline').isVisible(), false);
  await page.locator('#launch').click();
  await page.waitForFunction(() => !document.querySelector('#continue').disabled && !document.querySelector('#runtime-session').hidden);
  await page.locator('#continue').click();
  await page.waitForFunction(() => document.querySelector('#runtime-status')?.textContent?.toLowerCase().includes('paused') &&
    document.querySelector('#locals')?.textContent?.includes('3'));
  await page.waitForFunction(() => +document.querySelector('#history-slider').max >= 2);
  assert.equal(await readFile(f.effects, 'utf8'), 'once\n');
  const controlsBefore = sent.filter(x => x.op === 'debug.control').length;
  await page.locator('#history-slider').fill('0');
  await hasText(page, '#timeline-mode', 'HISTORY');
  await page.locator('#history-next').click();
  await page.locator('#go-live').click();
  await hasText(page, '#timeline-mode', 'LIVE');
  assert.equal(sent.filter(x => x.op === 'debug.control').length, controlsBefore);
  assert.equal(await readFile(f.effects, 'utf8'), 'once\n');
  await page.locator('#detach').click();
  await page.locator('#runtime-session').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#timeline').isVisible(), false);
  assert.deepEqual(f.errors, []);
});

test('debugger console evaluates in paused frame, updates locals, and disables in history mode', { timeout: 35000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  await f.start({ debug: true });
  await choose(page, 'app.gene');
  await page.locator('#runtime-toggle').click();
  await page.locator('#launch').click();
  await page.waitForFunction(() => !document.querySelector('#continue').disabled && !document.querySelector('#runtime-session').hidden);
  await page.locator('#continue').click();
  await page.waitForFunction(() => document.querySelector('#runtime-status')?.textContent?.toLowerCase().includes('paused') &&
    document.querySelector('#locals')?.textContent?.includes('3'));
  assert.equal(await page.locator('#repl-panel').isVisible(), true);
  await hasText(page, '#repl-scope', 'frame #1 main');

  // Define a variable in REPL child env and read paused local n
  await page.locator('#repl-input').fill('(let bump 7)');
  await page.locator('#repl-input').press('Enter');
  await hasText(page, '#repl-log', '_1 =');

  // Mutate live paused var n and verify Frame locals refreshes immediately
  await page.locator('#repl-input').fill('(set n (+ n bump))');
  await page.locator('#repl-input').press('Enter');
  await hasText(page, '#repl-log', '10');
  await hasText(page, '#locals', '10');

  // Scrubbing into history disables Console input; Go live re-enables it
  await page.locator('#history-slider').fill('0');
  await hasText(page, '#repl-scope', 'History mode is read-only');
  assert.equal(await page.locator('#repl-input').isDisabled(), true);
  await page.locator('#go-live').click();
  await page.waitForFunction(() => !document.querySelector('#repl-input').disabled);

  // Stepping resets REPL session env
  await page.locator('#stepOver').click();
  await page.waitForFunction(() => !document.querySelector('#repl-input').disabled && !document.querySelector('#repl-log')?.textContent?.includes('_1 ='));
  await page.locator('#repl-input').fill('bump');
  await page.locator('#repl-input').press('Enter');
  await hasText(page, '#repl-log', 'undefined symbol: bump');

  await page.locator('#detach').click();
  await page.locator('#runtime-session').waitFor({ state: 'hidden' });
  assert.deepEqual(f.errors, []);
});
