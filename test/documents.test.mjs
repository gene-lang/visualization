import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startVisualizer } from '../server.mjs';

export const wsURL = service => `${service.origin.replace('http:', 'ws:')}/ws?token=${service.token}`;

async function connect(t, service) {
  const ws = new WebSocket(wsURL(service), { origin: service.origin });
  t.after(() => ws.terminate());
  const pending = new Map();
  const events = [];
  ws.on('message', data => {
    const msg = JSON.parse(data);
    const next = pending.get(msg.id);
    if (next) {
      pending.delete(msg.id);
      if (msg.ok) next.resolve(msg.result); else next.reject(new Error(msg.error));
    } else if (msg.event === 'debugBatch') events.push(...msg.events);
    else if (msg.event) events.push(msg);
  });
  await once(ws, 'open');
  let id = 0;
  return {
    events,
    send(op, fields = {}) {
      return new Promise((resolve, reject) => {
        pending.set(++id, { resolve, reject });
        ws.send(JSON.stringify({ id, op, ...fields }));
      });
    },
  };
}

const nodes = root => [root, ...root.children.flatMap(nodes)];

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gene-vis-'));
  const data = path.join(dir, 'data.gene'), program = path.join(dir, 'app.gene');
  const cache = path.join(dir, 'views.json');
  const source = '# Unicode 👋 note\n(marker ^left 3 ^top 4 ^!hidden ^"tag name" "茶" #_ (ignore 12))\n';
  const code = '(fn main [] (println "DO NOT RUN WHEN OPENED"))\n';
  await Promise.all([writeFile(data, source), writeFile(program, code)]);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { files: [[data, 'data'], [program, 'program']], cache };
  return { data, program, source, code, options, cache };
}

test('auth, reader-only syntax and capability checks', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const app = await startVisualizer(f.options);
  t.after(app.close);
  const wrong = new WebSocket(wsURL(app), { origin: 'https://other.invalid' });
  const noToken = new WebSocket(`${app.origin.replace('http:', 'ws:')}/ws`, { origin: app.origin });
  await Promise.all([assert.rejects(once(wrong, 'open'), /403/), assert.rejects(once(noToken, 'open'), /403/)]);
  const client = await connect(t, app);
  const hello = await client.send('hello');
  assert.equal(hello.canEdit, false);
  assert.equal(hello.canDebug, false);
  const data = hello.targets.find(target => target.kind === 'data').id;
  const program = hello.targets.find(target => target.kind === 'program').id;
  const doc = await client.send('open', { target: data });
  const property = key => nodes(doc.tree).find(n => n.property === key);
  assert.equal(doc.source.slice(property('left').start, property('left').end), '3');
  assert.equal(doc.source.slice(property('left').keyStart, property('left').start), '^left ');
  assert.equal(doc.source.slice(property('tag name').start, property('tag name').end), '"茶"');
  assert.equal(doc.source.slice(property('hidden').start, property('hidden').end), '^!hidden');
  assert.ok(!nodes(doc.tree).some(n => n.label.includes('ignore')));
  const code = await client.send('open', { target: program });
  assert.equal(code.tree.children[0].label, 'fn main');
  await assert.rejects(client.send('open', { target: f.data }), /not shared/);
  await assert.rejects(client.send('save', { target: data, source: '(bad)', revision: doc.revision }), /read-only/);
  await assert.rejects(client.send('debug.launch', { target: program, revision: code.revision }), /read-only/);
  assert.equal(await readFile(f.data, 'utf8'), f.source);
  assert.equal(await readFile(f.program, 'utf8'), f.code);
});

test('per-target view restores across host/port restart, without runtime state', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const app = await startVisualizer(f.options);
  const client = await connect(t, app);
  const [a, b] = (await client.send('hello')).targets.map(t => t.id);
  const d = await client.send('open', { target: a });
  const key = nodes(d.tree).find(n => n.property === 'left').key;
  const v = { selection: key, pins: [key], zoom: 1.5, renderer: '2d' };
  await client.send('view.update', { target: a, view: { ...v, replay: [{ value: 'not stored' }] } });
  await client.send('open', { target: b });
  await app.close();
  const app2 = await startVisualizer(f.options);
  t.after(app2.close);
  const restarted = await connect(t, app2);
  assert.equal((await restarted.send('hello')).lastTarget, b);
  assert.equal((await restarted.send('open', { target: b })).view, null);
  assert.deepEqual((await restarted.send('open', { target: a })).view, v);
  assert.ok(!(await readFile(f.cache, 'utf8')).includes('not stored'));
  await restarted.send('view.reset', { target: a });
  assert.equal((await restarted.send('open', { target: a })).view, null);
});

test('editing validates a draft, preserves surroundings, and rejects stale saves', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const app = await startVisualizer({ ...f.options, edit: true });
  t.after(app.close);
  const client = await connect(t, app);
  const target = (await client.send('hello')).targets[0].id;
  const doc = await client.send('open', { target });
  const invalid = await client.send('parse', { target, source: '(' });
  assert.equal(invalid.tree, null);
  assert.match(invalid.diagnostic, /unterminated|not closed/);
  await assert.rejects(client.send('save', { target, source: '(', revision: doc.revision }), /unterminated|not closed/);
  const left = nodes(doc.tree).find(n => n.property === 'left');
  const source = `${doc.source.slice(0, left.start)}123${doc.source.slice(left.end)}`;
  const saved = await client.send('save', { target, source, revision: doc.revision });
  assert.notEqual(saved.revision, doc.revision);
  assert.equal(await readFile(f.data, 'utf8'), f.source.replace('^left 3', '^left 123'));
  await assert.rejects(client.send('save', { target, source: f.source, revision: doc.revision }), /changed/);
  assert.equal(await readFile(f.data, 'utf8'), source);
});
