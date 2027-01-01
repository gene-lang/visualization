import { $, button, clamp, disable, el, show, text } from './model.js';

const CAPACITY = 400;
const REPL_HISTORY_MAX = 128;
const REPL_ENTRIES_MAX = 120;
const captured = new Set(['enter', 'result', 'stop', 'error']);
const labels = { enter: 'Entering expression', result: 'Expression result', stop: 'Stopped', error: 'Runtime error' };
const phaseLabels = { pause: 'Pausing…', continue: 'Continuing…', stepIn: 'Stepping in…', stepOver: 'Stepping over…', stepOut: 'Stepping out…', detach: 'Detaching…' };

function isBalanced(source) {
  let depth = 0, inString = false, escaped = false, inComment = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inComment) { if (ch === '\n') inComment = false; continue; }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '#') { inComment = true; continue; }
    if (ch === '"') { inString = true; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
  }
  return !inString && depth <= 0;
}

export class Runtime {
  constructor(hooks) {
    this.hooks = hooks; this.events = []; this.breakpoints = new Map(); this.early = []; this.cursor = null; this.frame = 0; this.playTimer = null;
    this.replByFrame = new Map(); this.lastReplFrame = -1; this.replHistory = []; this.replHistoryIndex = -1; this.replDraft = ''; this.evalPending = false;
    $('runtime-toggle').onclick = () => this.setVisible($('runtime-panel').hidden);
    $('launch').onclick = () => {
      const doc = hooks.context().launchDocument;
      if (doc) this.start('debug.launch', { target: doc.target.id, revision: doc.revision });
    };
    $('attach').onclick = () => { $('attach-dialog').showModal(); this.list(); };
    $('refresh-runs').onclick = () => this.list();
    for (const id of ['pause', 'continue', 'stepIn', 'stepOver', 'stepOut', 'detach']) $(id).onclick = () => this.control(id);
    $('delay-form').onsubmit = e => {
      e.preventDefault(); const ms = $('delay').valueAsNumber;
      if (Number.isSafeInteger(ms) && ms >= 0) this.control('delay', { ms });
    };
    $('breakpoint').onclick = () => this.breakpoint();
    $('eval-selection').onclick = () => this.evalSelected();
    $('history-slider').oninput = e => { this.stopPlayback(); this.setIndex(+e.target.value); };
    $('history-prev').onclick = () => { this.stopPlayback(); this.setIndex(this.index() - 1); };
    $('history-next').onclick = () => { this.stopPlayback(); this.setIndex(this.index() + 1); };
    $('history-play').onclick = () => this.play();
    $('go-live').onclick = () => { this.stopPlayback(); this.cursor = null; this.frame = 0; this.changed(true); };
    $('repl-form').onsubmit = e => { e.preventDefault(); void this.submitRepl(); };
    $('repl-clear').onclick = () => { this.replByFrame.delete(this.activeFrameInfo().index); this.renderReplLog(); };
    $('repl-reset').onclick = () => { void this.resetRepl(); };
    $('repl-cancel').onclick = () => { void this.cancelRepl(); };
    $('repl-input').onkeydown = e => this.onReplKeydown(e);
  }
  setVisible(visible) {
    show('runtime-panel', visible); $('runtime-toggle').setAttribute('aria-expanded', String(visible));
    if (visible) $('runtime-panel').scrollIntoView({ block: 'nearest' });
    else { this.stopPlayback(); this.render(); }
  }
  async list() {
    const ticket = this.listTicket = (this.listTicket || 0) + 1;
    disable('refresh-runs', true); text('run-picker', 'Loading authorized processes…');
    try {
      const response = await this.hooks.request('debug.list');
      if (ticket !== this.listTicket || !$('attach-dialog').open) return;
      const runs = Array.isArray(response) ? response : [];
      if (!runs.length) { text('run-picker', 'No authorized debug-enabled process found.'); return; }
      $('run-picker').replaceChildren(...runs.map(run => {
        const row = button(run.label || `Run ${run.runId}`, () => this.start('debug.attach', { runId: run.runId }), 'button choice');
        row.dataset.runId = run.runId;
        row.append(el('span', `PID ${run.pid ?? 'unknown'}${run.source ? ` · ${run.source}` : ''}`, 'choice-detail'));
        return row;
      }));
    } catch (error) { if (ticket === this.listTicket) text('run-picker', error.message); }
    finally { if (ticket === this.listTicket) disable('refresh-runs', !!this.starting); }
  }
  async start(op, fields) {
    if (this.run || this.starting || !this.hooks.context().connected) return;
    const ticket = this.starting = Symbol(op); this.early = []; this.message = '';
    if ($('attach-dialog').open) { text('run-picker', 'Attaching…'); disable('refresh-runs', true); }
    this.hooks.changed();
    try {
      const run = await this.hooks.request(op, fields);
      if (this.starting !== ticket) return;
      if (run?.runId == null) throw new Error('The host did not return a runtime session.');
      this.run = run; this.status = /stopp|paus/i.test(run.status) ? 'paused' : 'running';
      this.seq = -Infinity; this.phase = null; this.truncated = false; this.frame = 0; this.displayed = null; $('delay').value = '0';
      this.replByFrame.clear(); this.lastReplFrame = -1; this.replHistoryIndex = -1; this.evalPending = false; $('repl-input').value = ''; this.renderReplLog();
      if ($('attach-dialog').open) $('attach-dialog').close();
      this.hooks.start(run);
      const early = this.early; this.early = [];
      this.receive(early);
    } catch (error) {
      if (this.starting !== ticket) return;
      if ($('attach-dialog').open) text('run-picker', error.message); else this.hooks.notice(error.message, 'error');
    } finally {
      if (this.starting === ticket) { this.starting = null; this.early = []; disable('refresh-runs', false); this.hooks.changed(); }
    }
  }
  receive(batch) {
    if (!this.run) {
      if (this.starting) this.early = this.early.concat(batch).slice(-CAPACITY);
      return;
    }
    let changed = false, urgent = false;
    for (const event of batch) {
      if (event?.runId !== this.run.runId) continue;
      if (Number.isFinite(event.seq) && event.seq < this.seq) continue;
      if (event.kind === 'finished' || event.kind === 'detached') {
        this.end(event.kind === 'finished' ? 'Run finished. Session history discarded.' : 'Detached. Session history discarded.'); return;
      }
      if (Number.isFinite(event.seq)) this.seq = event.seq;
      if (event.kind === 'running') {
        this.status = 'running'; if (this.phase?.command !== 'pause' && this.phase?.command !== 'detach') this.phase = null;
        this.displayed = null; this.frame = 0; this.replByFrame.clear(); this.lastReplFrame = -1; changed = urgent = true;
      }
      if (!captured.has(event.kind)) continue;
      if (this.events.at(-1)?.seq === event.seq && this.events.at(-1)?.kind === event.kind && Number.isFinite(event.seq)) continue;
      if (event.kind === 'stop') { this.status = 'paused'; if (this.phase?.command !== 'detach') this.phase = null; changed = urgent = true; }
      else if (event.kind === 'enter' && this.phase && ['stepIn', 'stepOver', 'stepOut', 'continue'].includes(this.phase.command)) this.status = 'running';
      this.events.push(event); this.displayed = event;
      if (this.events.length > CAPACITY) {
        const old = this.events.shift(); this.truncated = true;
        if (this.cursor === old) this.cursor = this.events[0];
      }
      changed = true;
    }
    if (!changed) return;
    if (urgent) this.changed(this.cursor === null && this.status === 'paused');
    else if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.run) this.changed(); });
  }
  async control(command, fields = {}) {
    const run = this.run;
    if (!run || this.controlPending || (this.evalPending && command !== 'detach') || !this.hooks.context().connected) return false;
    const phase = phaseLabels[command] ? { command } : null;
    if (phase) this.phase = phase;
    this.controlPending = command; this.changed();
    try {
      await this.hooks.request('debug.control', { command, ...fields });
      if (this.run !== run) return false;
      if (command === 'detach') this.end('Detached. Session history discarded.');
      if (command === 'delay') this.hooks.notice(`Delay set to ${fields.ms} ms per expression.`, 'success');
      return true;
    } catch (error) {
      if (this.run === run) { if (this.phase === phase) this.phase = null; this.hooks.notice(error.message, 'error'); }
      return false;
    } finally { if (this.run === run) { this.controlPending = null; this.changed(); } }
  }
  async breakpoint() {
    const { runDocument, selected } = this.hooks.context();
    if (!this.canBreak(runDocument, selected)) return;
    const enabled = !this.breakpoints.has(selected.start), run = this.run;
    if (!await this.control('breakpoint', { start: selected.start, enabled }) || run !== this.run) return;
    if (enabled) this.breakpoints.set(selected.start, { start: selected.start, end: selected.end, kind: 'breakpoint' });
    else this.breakpoints.delete(selected.start);
    this.changed();
  }
  canBreak(doc, node) { return !!(this.run && doc?.tree && node?.parent && Number.isInteger(node.start) && node.end > node.start && node.end <= doc.source.length); }
  canEvalNow() { return !!(this.run?.canEval && this.hooks.context().connected && this.status === 'paused' && !this.cursor && !this.evalPending && !this.phase && !this.controlPending); }
  canEvalSelected(doc, node) { return !!(this.canEvalNow() && doc?.source && node && Number.isInteger(node.start) && node.end > node.start && node.end <= doc.source.length); }
  activeFrameInfo() {
    const event = this.cursor || this.displayed;
    const frames = Array.isArray(event?.frames) ? event.frames : [];
    const index = clamp(this.frame, 0, Math.max(0, frames.length - 1));
    return { index, frame: frames[index] || null, count: frames.length };
  }
  replEntriesFor(frameIndex = this.activeFrameInfo().index) {
    return this.replByFrame.get(frameIndex) || [];
  }
  pushReplEntry(entry, frameIndex = this.activeFrameInfo().index) {
    let list = this.replByFrame.get(frameIndex);
    if (!list) { list = []; this.replByFrame.set(frameIndex, list); }
    list.push(entry);
    if (list.length > REPL_ENTRIES_MAX) list.shift();
    this.renderReplLog();
  }
  onReplKeydown(e) {
    const input = $('repl-input');
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault(); void this.submitRepl(); return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      const value = input.value;
      if (value.trim() && (value.trim().startsWith(':') || isBalanced(value))) {
        e.preventDefault(); void this.submitRepl();
      }
      return;
    }
    if (e.key === 'ArrowUp' && !e.shiftKey && this.replHistory.length) {
      const before = input.value.slice(0, input.selectionStart);
      if (before.includes('\n')) return;
      e.preventDefault();
      if (this.replHistoryIndex === -1) this.replDraft = input.value;
      this.replHistoryIndex = Math.min(this.replHistory.length - 1, this.replHistoryIndex + 1);
      input.value = this.replHistory[this.replHistory.length - 1 - this.replHistoryIndex];
      input.selectionStart = input.selectionEnd = input.value.length;
    } else if (e.key === 'ArrowDown' && !e.shiftKey && this.replHistoryIndex !== -1) {
      const after = input.value.slice(input.selectionEnd);
      if (after.includes('\n')) return;
      e.preventDefault();
      this.replHistoryIndex--;
      input.value = this.replHistoryIndex === -1 ? this.replDraft : this.replHistory[this.replHistory.length - 1 - this.replHistoryIndex];
      input.selectionStart = input.selectionEnd = input.value.length;
    }
  }
  insertLocal(name) {
    const input = $('repl-input');
    if (!input || input.disabled) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const prefix = start > 0 && !/[\s([{]/.test(input.value[start - 1]) ? ' ' : '';
    input.value = input.value.slice(0, start) + prefix + name + input.value.slice(end);
    const pos = start + prefix.length + name.length;
    input.focus(); input.setSelectionRange(pos, pos);
  }
  async evalSelected() {
    const { runDocument, selected } = this.hooks.context();
    if (!this.canEvalSelected(runDocument, selected)) return;
    this.setVisible(true);
    const code = runDocument.source.slice(selected.start, selected.end).trim();
    if (!code) return;
    await this.evaluate(code);
    $('repl-panel').scrollIntoView({ block: 'nearest' });
  }
  async submitRepl() {
    const input = $('repl-input');
    const code = input.value.trim();
    if (!code) return;
    if (this.replHistory.at(-1) !== code) {
      this.replHistory.push(code);
      if (this.replHistory.length > REPL_HISTORY_MAX) this.replHistory.shift();
    }
    this.replHistoryIndex = -1; this.replDraft = '';
    if (code === ':clear') { input.value = ''; this.replByFrame.delete(this.activeFrameInfo().index); this.renderReplLog(); return; }
    if (code === ':reset') { input.value = ''; await this.resetRepl(); return; }
    if (code === ':help') {
      input.value = '';
      this.pushReplEntry({ kind: 'note', text: 'Enter evaluates balanced Gene forms in a child env of the selected paused frame (Shift+Enter for newline, Cmd/Ctrl+Enter to force run, ↑/↓ history). Each stack frame level has its own REPL session that resets on step/continue. Results bind to _ and _1, _2, …. Writes to paused var locals, module vars, and mutable data are live. Commands: :locals, :reset, :clear, :help.' });
      return;
    }
    if (code === ':locals') {
      input.value = '';
      const { index, frame } = this.activeFrameInfo();
      const entries = Object.entries(frame?.locals || {});
      const summary = entries.length ? entries.map(([k, v]) => `${k} = ${v}`).join('\n') : '(no recorded locals in this frame)';
      this.pushReplEntry({ kind: 'note', text: `Frame #${index + 1} ${frame?.name || 'frame'}:\n${summary}` });
      return;
    }
    if (!this.canEvalNow()) return;
    input.value = '';
    await this.evaluate(code);
  }
  async evaluate(code) {
    const run = this.run;
    if (!run || !this.canEvalNow()) return;
    const { index, frame } = this.activeFrameInfo();
    const frameLabel = `#${index + 1} ${frame?.name || 'frame'}`;
    this.evalPending = true; this.render();
    try {
      const result = await this.hooks.request('debug.eval', { code, frame: index });
      if (this.run !== run) return;
      if (Array.isArray(result?.frames) && this.displayed && !this.cursor) {
        this.displayed.frames = result.frames;
        this.lastFrames = undefined;
      }
      this.pushReplEntry({ kind: 'eval', code, frameLabel, result }, index);
    } catch (error) {
      if (this.run !== run) return;
      this.pushReplEntry({ kind: 'eval', code, frameLabel, result: { ok: false, errorKind: 'Error', error: error.message, stdout: '' } }, index);
    } finally {
      if (this.run === run) {
        this.evalPending = false;
        this.render();
        if (this.canEvalNow()) $('repl-input').focus({ preventScroll: true });
      }
    }
  }
  async resetRepl() {
    const run = this.run;
    if (!run?.canEval || this.evalPending || !this.hooks.context().connected) return;
    const { index, frame } = this.activeFrameInfo();
    this.evalPending = true; this.render();
    try {
      const result = await this.hooks.request('debug.evalReset', { frame: index });
      if (this.run !== run) return;
      if (Array.isArray(result?.frames) && this.displayed && !this.cursor) {
        this.displayed.frames = result.frames;
        this.lastFrames = undefined;
      }
      this.pushReplEntry({ kind: 'note', text: `Reset REPL child environment and result history for frame #${index + 1} ${frame?.name || 'frame'}.` }, index);
    } catch (error) {
      if (this.run === run) this.hooks.notice(error.message, 'error');
    } finally {
      if (this.run === run) { this.evalPending = false; this.render(); }
    }
  }
  async cancelRepl() {
    if (!this.run || !this.evalPending || !this.hooks.context().connected) return;
    try { await this.hooks.request('debug.evalCancel'); } catch { /* ignore */ }
  }
  end(message) {
    const active = !!this.run;
    this.stopPlayback();
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.run = null; this.starting = null; this.controlPending = null; this.evalPending = false; this.phase = null; this.events = []; this.early = []; this.displayed = null; this.cursor = null;
    this.frame = 0; this.breakpoints.clear(); this.replByFrame.clear(); this.lastReplFrame = -1; this.renderReplLog(); this.message = message;
    this.lastEvent = this.lastFrames = this.lastFrame = undefined;
    if (active) this.hooks.end(message);
    this.changed();
  }
  index() { return this.cursor ? Math.max(0, this.events.indexOf(this.cursor)) : this.events.length - 1; }
  setIndex(index) {
    if (!this.events.length) return;
    this.cursor = this.events[clamp(index, 0, this.events.length - 1)]; this.frame = 0; this.changed(true);
  }
  play() {
    if (this.playTimer) { this.stopPlayback(); this.changed(); return; }
    if (!this.run || this.events.length < 2) return;
    if (!this.cursor || this.index() === this.events.length - 1) this.setIndex(0);
    this.playTimer = setInterval(() => {
      if (!this.run || this.index() >= this.events.length - 1) { this.stopPlayback(); this.changed(); }
      else {
        this.setIndex(this.index() + 1);
        if (this.index() >= this.events.length - 1) { this.stopPlayback(); this.changed(); }
      }
    }, 450);
    this.changed();
  }
  stopPlayback() { if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = null; } }
  selection() {
    const observed = this.cursor || this.displayed;
    const kind = this.cursor ? 'history' : this.status === 'paused' ? 'stopped' : 'executing';
    return { observed, kind, breakpoints: [...this.breakpoints.values()] };
  }
  changed(reveal = false) { this.render(); this.hooks.paint(reveal); }
  renderReplLog() {
    const log = $('repl-log');
    if (!log) return;
    const { index, frame } = this.activeFrameInfo();
    this.lastReplFrame = index;
    const entries = this.replEntriesFor(index);
    if (!entries.length) {
      log.replaceChildren(el('p', `Frame #${index + 1} ${frame?.name || 'frame'} console. Definitions stay in this frame's child REPL env and reset on step/continue; writes to paused var locals, module vars, and mutable data are live.`, 'repl-empty'));
      return;
    }
    const nodes = entries.map(entry => {
      const box = el('div', null, 'repl-entry');
      if (entry.kind === 'note') {
        box.append(el('pre', entry.text, 'repl-note'));
        return box;
      }
      const head = el('div', null, 'repl-entry-head');
      head.append(el('pre', entry.code, 'repl-code'), el('span', entry.frameLabel, 'repl-meta'));
      box.append(head);
      const r = entry.result || {};
      if (r.stdout) box.append(el('pre', r.stdout, 'repl-stdout'));
      if (r.ok) {
        const row = el('div', null, 'repl-result-row');
        const out = el('pre', null, 'repl-result');
        if (r.resultVar) out.append(el('span', `${r.resultVar} =`, 'repl-result-var'));
        if (r.typeName) out.append(el('span', `(${r.typeName})`, 'repl-result-type'));
        const suffix = r.fallback ? ' [preview fallback]' : r.truncated ? ' … [truncated]' : '';
        out.append(document.createTextNode(`${r.repr ?? ''}${suffix}`));
        const copy = button('Copy', async () => {
          try { await navigator.clipboard.writeText(r.repr ?? ''); this.hooks.notice('Result copied to clipboard.'); }
          catch { this.hooks.notice('Could not copy automatically.', 'error'); }
        }, 'button small');
        row.append(out, copy);
        box.append(row);
        if (r.scopeNote) box.append(el('p', r.scopeNote, 'repl-note'));
      } else {
        box.append(el('pre', `${r.errorKind || 'Error'}: ${r.error || 'evaluation failed'}`, 'repl-error'));
      }
      return box;
    });
    log.replaceChildren(...nodes);
    log.scrollTop = log.scrollHeight;
  }
  render() {
    const { connected, canDebug, launchDocument, runDocument, selected } = this.hooks.context();
    const active = !!this.run, history = !!this.cursor, busy = !!(this.phase || this.controlPending || this.evalPending), stopped = this.status === 'paused';
    show('runtime-toggle', canDebug || active); show('runtime-session', active); show('launch', !active); show('attach', !active); show('detach', active);
    disable('launch', !connected || !launchDocument || !!this.starting);
    $('launch').title = launchDocument ? 'Run this saved revision' : 'Open a saved program without pending edits to launch it';
    disable('attach', !connected || !!this.starting); disable('detach', !connected || !!this.controlPending || this.phase?.command === 'detach');
    const status = active ? (this.evalPending ? 'EVALUATING…' : this.phase ? phaseLabels[this.phase.command] : stopped ? 'PAUSED' : 'RUNNING') : this.starting ? 'CONNECTING…' : 'NOT ATTACHED';
    text('runtime-status', status); $('runtime-status').dataset.tone = active && (stopped || this.phase || this.evalPending) || this.starting ? 'warning' : active ? 'success' : '';
    const coverage = this.run?.coverage;
    const completeCoverage = typeof coverage === 'string' ? coverage : coverage?.description || coverage?.label;
    const contextual = active ? `${this.run.label || `Run ${this.run.runId}`}${this.run.pid != null ? ` · PID ${this.run.pid}` : ''} · ${completeCoverage || (coverage ? 'Observed debugger events only' : 'No coverage or provenance data supplied')}${runDocument ? '' : ' · Running source was not supplied'}` : this.message || 'Launch a saved program or attach to an opted-in process. Opening a document does not run it.';
    text('runtime-banner', contextual); $('runtime-banner').dataset.tone = active && !runDocument ? 'warning' : '';
    show('breakpoint', active && !!runDocument); disable('breakpoint', !connected || !this.canBreak(runDocument, selected) || !!this.controlPending || this.evalPending);
    const marked = this.breakpoints.has(selected?.start); text('breakpoint', marked ? 'Remove breakpoint' : 'Set breakpoint'); $('breakpoint').setAttribute('aria-pressed', String(marked));
    show('eval-selection', !!(active && this.run?.canEval && runDocument)); disable('eval-selection', !this.canEvalSelected(runDocument, selected));
    if (!active) {
      $('frames').replaceChildren(); $('locals').replaceChildren(); $('observation').replaceChildren(); $('history-slider').max = $('history-slider').value = 0;
      show('repl-panel', false);
      return;
    }
    disable('pause', !connected || stopped || busy || history);
    for (const id of ['continue', 'stepIn', 'stepOver', 'stepOut']) disable(id, !connected || !stopped || busy || history);
    disable('delay', !connected || !!this.controlPending || this.evalPending); disable('delay-apply', !connected || !!this.controlPending || this.evalPending);
    const event = this.cursor || this.displayed, count = this.events.length, pos = this.index(), latest = this.events.at(-1);
    text('timeline-mode', history ? 'HISTORY' : 'LIVE'); $('timeline-mode').dataset.tone = history ? 'history' : 'success';
    text('timeline-info', count ? `${history ? `#${event.seq ?? pos + 1} / live #${latest.seq ?? count} · ` : `Live #${latest.seq ?? count} · `}${this.truncated ? 'Buffer trimmed · ' : ''}earliest #${this.events[0].seq ?? 1}` : 'Recording starts at attachment');
    $('history-slider').max = Math.max(0, count - 1); if (+$('history-slider').value !== Math.max(0, pos)) $('history-slider').value = Math.max(0, pos);
    $('history-slider').setAttribute('aria-valuetext', history ? `History event ${event.seq ?? pos + 1}` : 'Live');
    disable('history-slider', !count || this.evalPending); disable('history-prev', pos < 1 || this.evalPending); disable('history-next', !history || pos >= count - 1 || this.evalPending);
    disable('history-play', count < 2 || this.evalPending); disable('go-live', !history || this.evalPending);
    text('history-play', this.playTimer ? 'Pause playback' : 'Play history');
    this.renderFrames(event, history);
    this.renderRepl(history, stopped);
  }
  renderRepl(history, stopped) {
    const enabled = !!this.run?.canEval;
    show('repl-panel', enabled);
    if (!enabled) return;
    const { index, frame } = this.activeFrameInfo();
    const fname = frame?.name || 'frame';
    const canEval = this.canEvalNow();
    if (this.evalPending) {
      text('repl-scope', `Evaluating in #${index + 1} ${fname}…`); $('repl-scope').dataset.tone = 'warning';
    } else if (history) {
      text('repl-scope', 'History mode is read-only — Go live while paused to evaluate'); $('repl-scope').dataset.tone = 'history';
    } else if (!stopped) {
      text('repl-scope', 'Running — pause execution to evaluate'); $('repl-scope').dataset.tone = '';
    } else {
      text('repl-scope', `frame #${index + 1} ${fname} · PAUSED`); $('repl-scope').dataset.tone = 'success';
    }
    text('repl-prompt', `${fname}>`);
    disable('repl-input', !canEval);
    disable('repl-run', !canEval);
    disable('repl-reset', !this.hooks.context().connected || this.evalPending);
    show('repl-cancel', this.evalPending);
    if (this.lastReplFrame !== index || !$('repl-log').childElementCount) this.renderReplLog();
  }
  renderFrames(event, history) {
    const frames = Array.isArray(event?.frames) ? event.frames : [];
    if (this.lastFrames === event?.frames && this.lastFrame === this.frame && this.lastHistory === history && this.lastEvent === event) return;
    const oldFrameButton = document.activeElement?.dataset.frame;
    this.lastFrames = event?.frames; this.lastFrame = this.frame; this.lastHistory = history; this.lastEvent = event;
    const index = clamp(this.frame, 0, Math.max(0, frames.length - 1));
    const target = $('frames'), locals = $('locals'), observation = $('observation');
    if (frames.length) {
      const list = el('div', null, 'frames-list');
      frames.forEach((frame, i) => {
        const b = button(`${i + 1}. ${frame.name || 'Anonymous frame'}`, () => { this.frame = i; this.render(); }, 'button small frame-button');
        b.dataset.frame = i; b.setAttribute('aria-pressed', String(index === i)); list.append(b);
      });
      target.replaceChildren(list);
      if (oldFrameButton != null) target.querySelector(`[data-frame="${oldFrameButton}"]`)?.focus({ preventScroll: true });
    } else target.replaceChildren(el('p', history ? 'No frames recorded for this event.' : 'Pause the run to inspect its stack.'));
    const entries = Object.entries(frames[index]?.locals || {});
    if (entries.length) {
      const list = el('dl', null, 'locals-list');
      for (const [name, value] of entries) {
        const dt = el('dt');
        const insert = button(name, () => this.insertLocal(name), 'local-insert');
        insert.title = `Insert ${name} into Console`;
        dt.append(insert);
        list.append(dt, el('dd', String(value)));
      }
      locals.replaceChildren(list);
    } else locals.replaceChildren(el('p', frames.length ? 'This frame has no recorded locals.' : 'No locals available.'));
    if (!event) { observation.replaceChildren(el('p', 'Waiting for a debugger observation.')); return; }
    const heading = el('p', `${labels[event.kind] || event.kind}${event.reason ? ` · ${event.reason}` : ''}`);
    const raw = event.value;
    const value = raw === undefined ? null : el('pre', typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2), 'value-box');
    observation.replaceChildren(heading, ...(value ? [value] : []));
  }
}
