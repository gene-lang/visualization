import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, rename, unlink, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { makeInspector, identify, publicTarget, readDocument, saveDocument, SOURCE_LIMIT } from './lib/documents.mjs';
import { DebugHost } from './lib/debug.mjs';

const project = import.meta.dirname;
const generated = path.join(project, '.generated');
const LOOPBACK = '127.0.0.1';
const tokenEqual = (value, token) => typeof value === 'string' && value.length === token.length &&
  Buffer.byteLength(value) === token.length && timingSafeEqual(Buffer.from(value), Buffer.from(token));
const THEMES = new Map([['.html', 'text/html'], ['.css', 'text/css'], ['.js', 'text/javascript'], ['.svg', 'image/svg+xml']]);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class ViewCache {
  constructor(file) {
    this.file = file;
    this.views = Object.create(null);
    this.lastTarget = null;
    this.write = Promise.resolve();
  }
  async load() {
    if (!this.file) return;
    try {
      const s = await lstat(this.file);
      if (!s.isFile() || s.size > 8 * 1024 * 1024 || s.uid !== process.getuid() || (s.mode & 0o077)) return;
      const state = JSON.parse(await readFile(this.file, 'utf8'));
      if (state.version !== 1 || !isObject(state.views)) return;
      this.views = Object.assign(Object.create(null), state.views);
      this.lastTarget = state.lastTarget;
    } catch { /* cache is optional and never alters the target */ }
  }
  remember(id) {
    if (this.lastTarget === id) return Promise.resolve();
    this.lastTarget = id;
    return this.persist();
  }
  update(id, view) {
    if (!isObject(view) || Buffer.byteLength(JSON.stringify(view)) > 32 * 1024) throw new Error('View preferences are too large or invalid.');
    const allowed = new Set(['selected', 'selection', 'selectedKey', 'anchors', 'expanded', 'pins', 'renderer', 'mode', 'zoom', 'camera',
      'scroll', 'sourceScroll', 'sourceTop', 'sourceLeft', 'layout', 'paneSizes', 'panes', 'split', 'diagram', 'transform', 'pan', 'viewport',
      'view2d', 'view3d', 'zoom2d', 'camera3d', 'revision']);
    const clean = Object.fromEntries(Object.entries(view).filter(([key]) => allowed.has(key)));
    delete this.views[id];
    this.views[id] = clean;
    const keys = Object.keys(this.views);
    for (const stale of keys.slice(0, Math.max(0, keys.length - 128))) delete this.views[stale];
    return this.persist();
  }
  reset(id) { delete this.views[id]; return this.persist(); }
  persist() {
    if (!this.file) return Promise.resolve();
    const snapshot = JSON.stringify({ version: 1, lastTarget: this.lastTarget, views: this.views });
    const store = async () => {
      const dir = path.dirname(this.file);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(file, snapshot, { flag: 'wx', mode: 0o600 });
        await rename(file, this.file);
      } finally { await unlink(file).catch(() => {}); }
    };
    this.write = this.write.then(store, store);
    return this.write;
  }
}

export async function startVisualizer(options = {}) {
  const {
    port = 0, edit = false, debug = false,
    cache = process.env.GENE_VIS_CACHE ?? path.join(homedir(), '.gene-visualization', 'views.json'),
    debugDirectory,
    gene = path.join(process.env.GENE_EXP_DIR ?? path.resolve(project, '../gene-exp'), 'build/gene'),
    inspector = path.join(generated, 'gene-inspect'),
    files = [[path.join(project, 'examples/point.gene'), 'program'], [path.join(project, 'examples/marker.gene'), 'data']],
  } = options;
  const inspect = makeInspector(inspector);
  const targetList = await Promise.all(files.map(([file, kind]) => identify(file, kind)));
  const targets = new Map(targetList.map(target => [target.id, target]));
  const cacheStore = new ViewCache(cache);
  await cacheStore.load();
  const debuggerHost = debug ? new DebugHost({ directory: debugDirectory, binary: gene, inspect, targets }) : null;
  const token = randomBytes(32).toString('hex');
  const sockets = new WebSocketServer({ noServer: true, maxPayload: SOURCE_LIMIT * 7, perMessageDeflate: false });
  const sessions = new Set();
  const html = await readFile(path.join(project, 'public/index.html'), 'utf8').catch(() => null);
  const hashes = [...(html ?? '').matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>(.*?)<\/script>/gs)]
    .map(([, content]) => `'sha256-${createHash('sha256').update(content).digest('base64')}'`).join(' ');
  let authority, origin;

  const server = createServer(async (req, res) => {
    if (req.headers.host !== authority || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(403).end(); return;
    }
    const url = URL.parse(req.url, origin);
    if (!url || url.origin !== origin) { res.writeHead(400).end(); return; }
    const routed = url.pathname === '/' ? '/index.html' : url.pathname;
    let file;
    if (routed === '/vendor/d3.js') file = path.join(generated, 'd3.js');
    else if (routed === '/vendor/three.js' || routed === '/vendor/three.core.js') {
      file = path.join(project, 'node_modules/three/build', routed.endsWith('core.js') ? 'three.core.js' : 'three.module.js');
    } else if (/^\/[\w.-]+\.(html|js|css|svg)$/.test(routed)) file = path.join(project, 'public', routed.slice(1));
    if (!file) { res.writeHead(404).end(); return; }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'Content-Type': `${THEMES.get(path.extname(file))}; charset=utf-8`, 'Content-Length': body.length,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; script-src 'self' ${hashes}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://${authority}; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { res.writeHead(404).end('Not found'); }
  });

  server.on('upgrade', (req, socket, head) => {
    if (req.headers.host === authority && req.headers.origin === origin) {
      const url = URL.parse(req.url, origin);
      if (url?.origin === origin && url.pathname === '/ws' && tokenEqual(url.searchParams.get('token'), token)) {
        sockets.handleUpgrade(req, socket, head, client => sockets.emit('connection', client));
        return;
      }
    }
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });

  sockets.on('connection', socket => {
    let link = null, inFlight = 0, attaching = false, observed = null, dropped = false;
    function send(value) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
    }
    function publish(value) {
      const events = value.event === 'debugBatch' ? value.events : [value];
      if (events.some(e => e.kind === 'finished' || e.kind === 'detached')) link = null;
      if (socket.bufferedAmount > 2 * 1024 * 1024) {
        const important = events.filter(e => !['enter', 'result'].includes(e.kind));
        if (important.length !== events.length) dropped = true;
        if (!important.length) return;
        if (dropped) { send({ event: 'debug', kind: 'gap', runId: events[0].runId, reason: 'Display fell behind.' }); dropped = false; }
        for (const e of important) send(e);
      } else {
        if (dropped) { send({ event: 'debug', kind: 'gap', runId: events[0].runId, reason: 'Display fell behind.' }); dropped = false; }
        send(value);
      }
    }
    function target(id) {
      if (!targets.has(id)) throw new Error('Target is not shared.');
      return targets.get(id);
    }
    function requireDebug() { if (!debuggerHost) throw new Error('The host is read-only for execution. Start with --debug to opt in.'); }
    const session = {
      ping: true, socket,
      async check() {
        if (!observed || observed.checking) return;
        const current = observed;
        current.checking = true;
        const disk = await readDocument(current.target).catch(() => null);
        if (observed !== current) return;
        current.checking = false;
        const revision = disk?.revision ?? null;
        if (revision === current.revision) return;
        current.revision = revision;
        send({ event: 'revision', target: current.target.id, revision });
      },
    };
    sessions.add(session);
    socket.on('pong', () => { session.ping = true; });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => { sessions.delete(session); link?.detach(); });

    async function handle(request) {
      switch (request.op) {
        case 'hello': {
          const last = targets.get(cacheStore.lastTarget);
          const lastTarget = last && await lstat(last.path).then(s => s.isFile(), () => false) ? last.id : null;
          return { targets: [...targets.values()].map(publicTarget), lastTarget, canEdit: edit, canDebug: debug };
        }
        case 'open': {
          const entry = target(request.target);
          const doc = await readDocument(entry);
          const parsed = await inspect(doc.source, entry.kind);
          observed = { target: entry, revision: doc.revision };
          await cacheStore.remember(entry.id);
          return { target: publicTarget(entry), source: doc.source, revision: doc.revision, ...parsed, view: cacheStore.views[entry.id] ?? null };
        }
        case 'parse':
          if (!edit) throw new Error('The host is read-only.');
          return inspect(request.source, target(request.target).kind);
        case 'save': {
          if (!edit) throw new Error('The host is read-only.');
          const entry = target(request.target);
          const saved = await saveDocument(entry, request.source, request.revision, inspect);
          if (observed?.target === entry) observed = { target: entry, revision: saved.revision };
          return { target: publicTarget(entry), ...saved, view: cacheStore.views[entry.id] ?? null };
        }
        case 'view.update': await cacheStore.update(target(request.target).id, request.view); return {};
        case 'view.reset': await cacheStore.reset(target(request.target).id); return {};
        case 'debug.list': requireDebug(); return debuggerHost.list();
        case 'debug.attach':
        case 'debug.launch': {
          requireDebug();
          if (link || attaching) throw new Error('Detach from the current run first.');
          attaching = true;
          try {
            const start = request.op === 'debug.launch'
              ? await debuggerHost.launch(target(request.target), request.revision, publish)
              : await debuggerHost.attach(request.runId, publish);
            if (socket.readyState !== WebSocket.OPEN) { start.link.detach(); return {}; }
            link = start.link;
            send({ id: request.id, ok: true, result: start.result });
            link.activate(); // never send stops before the browser knows about the run
            return undefined; // response already sent
          } finally { attaching = false; }
        }
        case 'debug.control':
          requireDebug();
          if (!link) throw new Error('No debug session is attached.');
          link.control(request);
          return {};
        case 'debug.eval':
          requireDebug();
          if (!link) throw new Error('No debug session is attached.');
          return link.eval(request);
        case 'debug.evalReset':
          requireDebug();
          if (!link) throw new Error('No debug session is attached.');
          return link.evalReset(request);
        case 'debug.evalCancel':
          requireDebug();
          if (!link) throw new Error('No debug session is attached.');
          link.evalCancel();
          return {};
        default: throw new Error('Unknown operation.');
      }
    }
    socket.on('message', (bytes, binary) => {
      let request;
      try { request = JSON.parse(bytes.toString('utf8')); } catch { socket.close(1007, 'Invalid JSON'); return; }
      if (binary || !isObject(request) || (typeof request.id !== 'string' && !Number.isSafeInteger(request.id))) {
        socket.close(1008, 'Expected request object'); return;
      }
      if (inFlight >= 16) { send({ id: request.id, ok: false, error: 'Too many pending requests.' }); return; }
      inFlight++;
      void handle(request).then(result => {
        if (result !== undefined) send({ id: request.id, ok: true, result });
      }, error => send({ id: request.id, ok: false, error: error.message })).finally(() => { inFlight--; });
    });
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, LOOPBACK, resolve); });
  authority = `${LOOPBACK}:${server.address().port}`;
  origin = `http://${authority}`;
  const watch = setInterval(() => { for (const s of sessions) void s.check(); }, 950);
  const ping = setInterval(() => {
    for (const s of sessions) {
      if (!s.ping) s.socket.terminate();
      else { s.ping = false; s.socket.ping(); }
    }
  }, 5000);
  return {
    origin, token, url: `${origin}/#token=${token}`,
    async close() {
      clearInterval(watch); clearInterval(ping);
      for (const s of sessions) s.socket.terminate();
      sockets.close();
      await new Promise(resolve => server.close(resolve));
      await cacheStore.write.catch(() => {});
    },
  };
}

function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--edit' || arg === '--debug') options[arg.slice(2)] = true;
    else if (['--data', '--program', '--cache', '--port'].includes(arg)) {
      if (i + 1 === args.length) throw new Error(`${arg} requires an argument.`);
      const value = args[++i];
      if (arg === '--cache') options.cache = path.resolve(value);
      else if (arg === '--port') {
        if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error('Expected a port number from 0 to 65535.');
        options.port = Number(value);
      } else (options.files ??= []).push([value, arg.slice(2)]);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.includes('--help')) {
      console.log('Usage: npm start -- [--edit] [--debug] [--port PORT] [--data FILE] [--program FILE] [--cache FILE]');
    } else {
      await lstat(path.join(generated, 'gene-inspect'));
      const service = await startVisualizer(parseOptions(process.argv.slice(2)));
      console.log(`Open ${service.url}`);
    }
  } catch (error) {
    console.error(error.code === 'ENOENT' && error.path?.endsWith('gene-inspect') ? 'Run npm run build first.' : error.message);
    process.exitCode = 1;
  }
}
