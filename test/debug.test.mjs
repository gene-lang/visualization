import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startVisualizer } from '../server.mjs';

const bin = path.resolve(process.env.GENE_EXP_DIR ?? path.join(import.meta.dirname, '../../gene-exp'), 'build/gene');

async function client(t, app) {
  const ws = new WebSocket(`${app.origin.replace('http:', 'ws:')}/ws?token=${app.token}`, { origin: app.origin });
  t.after(() => ws.terminate());
  const events = [], responses = new EventEmitter();
  ws.on('message', buffer => {
    const data = JSON.parse(buffer.toString());
    if (data.id) responses.emit(String(data.id), data);
    else if (data.event === 'debug') events.push(data);
    else if (data.event === 'debugBatch') events.push(...data.events);
  });
  await once(ws, 'open');
  let id = 0;
  return {
    events,
    async send(op, args = {}) {
      const reply = once(responses, String(++id), { signal: AbortSignal.timeout(5000) });
      ws.send(JSON.stringify({ id, op, ...args }));
      const [message] = await reply;
      if (!message.ok) throw new Error(message.error);
      return message.result;
    },
  };
}

async function until(fn, message) {
  const deadline = performance.now() + 5000;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(15);
  } while (performance.now() < deadline);
  assert.fail(message);
}

async function setup(t, source) {
  // Short canonical path for sockaddr_un on macOS.
  const dir = await realpath(await mkdtemp(path.join('/tmp', 'gv-')));
  const file = path.join(dir, 'demo.gene');
  await writeFile(file, source);
  const debugDirectory = path.join(dir, 'debug-'.repeat(18)); // exercise the Unix socket fallback
  const app = await startVisualizer({ gene: bin, debug: true, debugDirectory, cache: null, files: [[file, 'program']] });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const c = await client(t, app);
  const { targets: [target] } = await c.send('hello');
  const opened = await c.send('open', { target: target.id });
  return { app, c, target, opened, file, debugDirectory };
}

const control = (c, command, args = {}) => c.send('debug.control', { command, ...args });
const stop = (c, after = -1) => until(() => c.events.find(e => e.kind === 'stop' && e.seq > after), 'No debugger stop was delivered.');

function start(t, file, directory, debug) {
  const child = spawn(bin, ['run', ...(debug ? ['--debug'] : []), file], {
    env: { ...process.env, GENE_DEBUG_DIR: directory }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', s => { stdout += s; });
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
  });
  return { pid: child.pid, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

test('attach to the same live run, pause and inspect, then detach without termination', { timeout: 16000 }, async t => {
  const source = '(fn main []\n  (var n 0)\n  (while true\n    (set n (+ n 1))\n    (println n)\n    ($sleep 35)))\n';
  const { app, c, file, debugDirectory } = await setup(t, source);
  const ordinary = start(t, file, debugDirectory, false);
  const run = start(t, file, debugDirectory, true);
  const items = await until(async () => {
    const available = await c.send('debug.list');
    return available.some(item => item.pid === run.pid) && available;
  }, 'Debug run did not register.');
  await sleep(160);
  assert.ok(!items.some(item => item.pid === ordinary.pid));
  const selected = items.find(item => item.pid === run.pid);
  assert.ok(selected);
  await writeFile(file, `${source}# Changed after launch\n`);
  const attached = await c.send('debug.attach', { runId: selected.runId });
  assert.equal(attached.pid, run.pid);
  assert.equal(attached.document.source, source);
  assert.match(attached.coverage, /changed on disk/);
  const competing = await client(t, app);
  await assert.rejects(competing.send('debug.attach', { runId: selected.runId }));
  await control(c, 'pause');
  const paused = await stop(c);
  assert.ok(paused.frames.some(f => Number(f.locals?.n) >= 3));
  await control(c, 'stepIn');
  const stepped = await stop(c, paused.seq);
  assert.equal(stepped.runId, selected.runId);
  const before = Number(stepped.frames.find(f => f.locals?.n != null).locals.n);
  await control(c, 'detach');
  await until(() => c.events.some(e => e.kind === 'detached'), 'Missing detach event.');
  await sleep(160);
  assert.ok((await c.send('debug.list')).some(item => item.pid === run.pid));
  await c.send('debug.attach', { runId: selected.runId });
  await control(c, 'pause');
  const after = await stop(c, stepped.seq);
  assert.ok(after.frames.some(f => Number(f.locals?.n) > before), 'The same process must keep counting after detach.');
  await control(c, 'detach');
});

test('launch, code breakpoint, UI breakpoint, and adjusted expression delay', { timeout: 14000 }, async t => {
  const source = '# Unicode 👋\n(fn main []\n  (var a 0)\n  (breakpoint)\n  (set a (+ a 1))\n  (set a (+ a 10))\n  (println a))\n';
  const { c, target, opened } = await setup(t, source);
  const run = await c.send('debug.launch', { target: target.id, revision: opened.revision });
  assert.equal(run.document.source, source);
  const first = await stop(c);
  const offset = source.indexOf('(set a (+ a 10))');
  await control(c, 'breakpoint', { start: offset, enabled: true });
  await control(c, 'delay', { ms: 80 });
  await control(c, 'continue');
  const code = await stop(c, first.seq);
  assert.equal(code.start, source.indexOf('(breakpoint)'));
  const clock = performance.now();
  await control(c, 'continue');
  const ui = await stop(c, code.seq);
  assert.equal(ui.start, offset);
  assert.ok(performance.now() - clock >= 70, 'Delay did not slow down intervening expressions.');
  await control(c, 'breakpoint', { start: offset, enabled: false });
  await control(c, 'delay', { ms: 0 });
  await control(c, 'continue');
  await until(() => c.events.some(e => e.kind === 'finished'), 'Missing runtime completion event.');
  await assert.rejects(control(c, 'pause'), /No debug session|not available/);
});
