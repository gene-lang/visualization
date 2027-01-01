import { spawn } from 'node:child_process';
import { readdir, lstat, readFile, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SOURCE_LIMIT, byteOffsets, revisionOf, readDocument, publicTarget } from './documents.mjs';

const uid = process.getuid();
const privateEntry = s => s.uid === uid && (s.mode & 0o077) === 0;
const display = ({ runId, pid, source }) => ({ runId, pid, source, label: path.basename(source) });
const COMMANDS = new Set(['pause', 'continue', 'stepIn', 'stepOver', 'stepOut', 'delay', 'breakpoint', 'detach']);
const EVENTS = new Set(['enter', 'result', 'stop', 'error', 'finished', 'running', 'gap']);

export class DebugHost {
  constructor({ directory = process.env.GENE_DEBUG_DIR ?? path.join(homedir(), '.gene-debug'), binary, inspect, targets }) {
    this.directory = path.resolve(directory);
    this.binary = binary;
    this.inspect = inspect;
    this.targets = targets;
  }

  async discovery() {
    if (!await lstat(this.directory).then(s => s.isDirectory() && privateEntry(s), () => false)) return [];
    const directory = await realpath(this.directory);
    const results = [];
    for (const name of (await readdir(directory)).filter(name => /^[a-zA-Z0-9_-]+\.json$/.test(name)).slice(0, 512)) {
      try {
        const file = path.join(directory, name);
        const st = await lstat(file);
        if (!st.isFile() || !privateEntry(st) || st.size > 8192) continue;
        const m = JSON.parse(await readFile(file, 'utf8'));
        if (!m || m.runId !== name.slice(0, -5) || !Number.isSafeInteger(m.pid) || m.pid < 1 ||
            typeof m.source !== 'string' || !path.isAbsolute(m.source) || typeof m.socket !== 'string' ||
            !path.isAbsolute(m.socket)) continue;
        const parent = path.dirname(m.socket);
        const fallback = /^\/tmp\/gene-debug\.[a-zA-Z0-9]{6}\/s$/.test(m.socket);
        if (parent !== directory && (!fallback || !await lstat(parent).then(s => s.isDirectory() && privateEntry(s), () => false))) continue;
        process.kill(m.pid, 0);
        if (!await lstat(m.socket).then(s => s.isSocket() && privateEntry(s), () => false)) continue;
        results.push(m);
      } catch { /* private stale or incomplete registration */ }
    }
    return results;
  }

  async list() { return (await this.discovery()).map(display); }

  async launch(target, expectedRevision, publish) {
    if (target.kind !== 'program') throw new Error('Only program targets can be launched.');
    const expected = await readDocument(target);
    if (expected.revision !== expectedRevision) throw new Error('Program changed on disk. Reopen it before launching.');
    if (!(await this.inspect(expected.source, 'program')).tree) throw new Error('Program has a parse error.');
    const child = spawn(this.binary, ['run', '--debug-wait', target.path], {
      cwd: path.dirname(target.path), env: { ...process.env, GENE_DEBUG_DIR: this.directory },
      stdio: 'inherit',
    });
    let failed;
    child.on('error', e => { failed = e.message; });
    child.on('exit', code => { failed = `Gene exited (${code ?? 'signal'}).`; });
    try {
      for (let tries = 0; tries < 50; tries++) {
        if (failed) throw new Error(failed);
        const run = (await this.discovery()).find(m => m.pid === child.pid && m.source === target.path);
        if (run) return await this.connect(run, publish, expected);
        await sleep(60);
      }
      throw new Error('The program did not register a debug endpoint. Verify Gene debug support.');
    } catch (error) {
      if (child.pid && !failed) child.kill(); // only a new run that never handed off
      throw error;
    }
  }

  async attach(runId, publish) {
    const run = (await this.discovery()).find(m => m.runId === runId);
    if (!run) throw new Error('Debug run is no longer available.');
    return this.connect(run, publish);
  }

  async connect(run, publish, expected) {
    const link = new DebugLink(run, publish);
    try {
      const greeting = await link.greeting;
      if (greeting.version !== 1 || greeting.offsetUnit !== 'utf8-byte' || greeting.runId !== run.runId || greeting.pid !== run.pid || greeting.source !== run.source) {
        throw new Error('Debug endpoint no longer matches the selected run.');
      }
      const shared = [...this.targets.values()].find(t => t.path === run.source && t.kind === 'program');
      const disk = shared ? await readDocument(shared).catch(() => null) : null;
      const source = typeof greeting.text === 'string' ? greeting.text : null;
      if (source !== null) {
        const revision = revisionOf(source);
        if (expected && expected.revision !== revision) throw new Error('Program changed before launch. Reopen it.');
        const target = shared ? publicTarget(shared) : { id: `run:${run.runId}`, label: path.basename(run.source), kind: 'program' };
        const parsed = await this.inspect(source, 'program');
        if (parsed.tree) {
          link.document = { target, source, revision, tree: parsed.tree, view: null };
          link.offsets = byteOffsets(source);
          link.inverse = new Map(Array.from(link.offsets, ([byte, utf16]) => [utf16, byte]));
        }
        if (disk && disk.revision !== revision) link.coverage = 'Source changed on disk; showing the running revision.';
      } else if (expected) {
        throw new Error('The runtime did not supply its running source revision.');
      }
      if (!link.document) link.coverage = 'Running source not available; offsets and UI breakpoints disabled.';
      const capabilities = Array.isArray(greeting.capabilities) ? greeting.capabilities : [];
      link.canEval = capabilities.includes('eval');
      if (link.closed) throw new Error('Debug target exited during attachment.');
      return { link, result: { ...display(run), status: greeting.status, canEval: link.canEval, document: link.document, coverage: link.coverage } };
    } catch (error) { link.detach(); throw error; }
  }
}

class DebugLink {
  constructor(run, publish) {
    this.run = run;
    this.publish = publish;
    this.batch = [];
    this.closed = false;
    this.active = false;
    this.finished = false;
    this.canEval = false;
    this.nextEvalId = 0;
    this.pendingEval = null;
    this.buffer = '';
    this.socket = createConnection(run.socket);
    this.socket.setEncoding('utf8');
    this.greeting = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Debug endpoint did not answer.')), 2500);
      this.receiveHello = data => {
        clearTimeout(timer);
        if (data.type === 'hello') resolve(data);
        else reject(new Error(data.error ?? 'Debug target already has a controller or is unavailable.'));
      };
      this.socket.on('error', error => { clearTimeout(timer); reject(error); });
      this.socket.once('close', () => { clearTimeout(timer); reject(new Error('Debug target disconnected.')); });
    });
    this.socket.on('data', chunk => {
      this.buffer += chunk;
      if (this.buffer.length > SOURCE_LIMIT * 8) return this.socket.destroy();
      let end;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        try {
          const msg = JSON.parse(line);
          if (this.receiveHello) {
            const greet = this.receiveHello;
            this.receiveHello = null;
            greet(msg);
          } else if (msg.type === 'evalResult') this.receiveEval(msg);
          else this.record(msg);
        } catch { this.socket.destroy(); break; }
      }
    });
    this.socket.on('close', () => {
      this.closed = true;
      this.failEval('Debug target disconnected.');
      this.flush();
      if (this.active && !this.finished) this.publish({ event: 'debug', kind: 'detached', runId: run.runId });
    });
  }

  activate() { this.active = true; this.flush(); }

  record(msg) {
    if (msg.type !== 'event' || !EVENTS.has(msg.kind)) return;
    if (msg.kind === 'running' || msg.kind === 'finished') this.failEval('Execution resumed before evaluation finished.');
    this.finished ||= msg.kind === 'finished';
    this.batch.push(msg);
    if (this.batch.length > 2048) { this.batch.shift(); this.dropped = (this.dropped ?? 0) + 1; }
    if (!this.active) return;
    if (msg.kind === 'stop' || msg.kind === 'finished' || msg.kind === 'error' || msg.kind === 'running' || this.batch.length >= 128) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), 25);
  }

  toBrowser(msg) {
    const { kind, seq, source, start, end, frames, value, reason, exitCode } = msg;
    const locationKnown = source === this.run.source && this.offsets;
    return {
      event: 'debug', kind, seq, source, runId: this.run.runId,
      start: locationKnown ? this.offsets.get(start) : undefined,
      end: locationKnown ? this.offsets.get(end) : undefined,
      frames, value, reason, exitCode,
    };
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.active || !this.batch.length) return;
    const batch = this.batch.splice(0);
    if (this.dropped) {
      this.publish({ event: 'debug', kind: 'gap', runId: this.run.runId, reason: `Skipped ${this.dropped} display events.` });
      this.dropped = 0;
    }
    if (batch.length === 1) this.publish(this.toBrowser(batch[0]));
    else this.publish({ event: 'debugBatch', events: batch.map(m => this.toBrowser(m)) });
  }

  control(request) {
    const { command, ms, start, enabled, source } = request;
    if (this.closed || this.finished || !COMMANDS.has(command)) throw new Error('Debug command is not available.');
    if (command !== 'detach' && this.pendingEval) throw new Error('Wait for evaluation to finish or cancel it first.');
    const message = { op: command };
    if (command === 'delay') {
      if (!Number.isInteger(ms) || ms < 0 || ms > 5000) throw new Error('Delay must be 0–5000 ms.');
      message.ms = ms;
    }
    if (command === 'breakpoint') {
      if ((source && source !== this.run.source) || !this.inverse?.has(start) || typeof enabled !== 'boolean') {
        throw new Error('Breakpoint does not match the running source.');
      }
      Object.assign(message, { enabled, start: this.inverse.get(start), source: this.run.source });
    }
    if (command === 'detach') { this.detach(); return; }
    if (this.socket.writableLength > 32768) throw new Error('Debug target is not accepting commands.');
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  failEval(reason) {
    if (!this.pendingEval) return;
    const pending = this.pendingEval;
    this.pendingEval = null;
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }

  receiveEval(msg) {
    if (!this.pendingEval || msg.id !== this.pendingEval.id) return;
    const pending = this.pendingEval;
    this.pendingEval = null;
    clearTimeout(pending.timer);
    const { ok, frame, resultVar, typeName, repr, truncated, fallback, stdout, durationMs, scopeNote, errorKind, error, reset, frames } = msg;
    pending.resolve({ ok: !!ok, frame, resultVar, typeName, repr, truncated: !!truncated, fallback: !!fallback, stdout: stdout ?? '', durationMs, scopeNote, errorKind, error, reset: !!reset, frames });
  }

  eval({ code, frame = 0, timeoutMs = 3000 }) {
    if (!this.canEval) return Promise.reject(new Error('This debug target does not support REPL evaluation.'));
    if (this.closed || this.finished || !this.active) return Promise.reject(new Error('Debug session is not active.'));
    if (this.pendingEval) return Promise.reject(new Error('Another evaluation is already running.'));
    if (typeof code !== 'string' || !code.trim() || Buffer.byteLength(code, 'utf8') > 14000) {
      return Promise.reject(new Error('Enter a non-empty Gene expression (up to 14 KB).'));
    }
    if (!Number.isInteger(frame) || frame < 0 || frame >= 24) return Promise.reject(new Error('Invalid stack frame.'));
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15000) {
      return Promise.reject(new Error('Evaluation timeout must be 100–15000 ms.'));
    }
    if (this.socket.writableLength > 32768) return Promise.reject(new Error('Debug target is not accepting commands.'));
    const id = ++this.nextEvalId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingEval?.id !== id) return;
        this.pendingEval = null;
        reject(new Error('Evaluation timed out waiting for the runtime.'));
      }, timeoutMs + 4000);
      this.pendingEval = { id, resolve, reject, timer };
      this.socket.write(`${JSON.stringify({ op: 'eval', id, frame, code, timeoutMs })}\n`);
    });
  }

  evalReset({ frame } = {}) {
    if (!this.canEval) return Promise.reject(new Error('This debug target does not support REPL evaluation.'));
    if (this.closed || this.finished || !this.active) return Promise.reject(new Error('Debug session is not active.'));
    if (this.pendingEval) return Promise.reject(new Error('Another evaluation is already running.'));
    if (frame !== undefined && (!Number.isInteger(frame) || frame < 0 || frame >= 24)) {
      return Promise.reject(new Error('Invalid stack frame.'));
    }
    const id = ++this.nextEvalId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingEval?.id !== id) return;
        this.pendingEval = null;
        reject(new Error('REPL reset timed out.'));
      }, 3000);
      this.pendingEval = { id, resolve, reject, timer };
      const message = frame === undefined ? { op: 'evalReset', id } : { op: 'evalReset', id, frame };
      this.socket.write(`${JSON.stringify(message)}\n`);
    });
  }

  evalCancel() {
    if (!this.pendingEval || this.closed || this.socket.destroyed) return;
    this.socket.write('{"op":"evalCancel"}\n');
  }

  detach() {
    this.failEval('Detached from debug session.');
    if (this.closed || this.socket.destroyed) return;
    this.socket.end('{"op":"detach"}\n');
    const deadline = setTimeout(() => this.socket.destroy(), 500);
    this.socket.once('close', () => clearTimeout(deadline));
  }
}
