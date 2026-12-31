import { $, button, clamp, disable, el, show, text } from './model.js';

const CAPACITY = 400;
const captured = new Set(['enter', 'result', 'stop', 'error']);
const labels = { enter: 'Entering expression', result: 'Expression result', stop: 'Stopped', error: 'Runtime error' };
const phaseLabels = { pause: 'Pausing…', continue: 'Continuing…', stepIn: 'Stepping in…', stepOver: 'Stepping over…', stepOut: 'Stepping out…', detach: 'Detaching…' };

export class Runtime {
  constructor(hooks) {
    this.hooks = hooks; this.events = []; this.breakpoints = new Map(); this.early = []; this.cursor = null; this.frame = 0; this.playTimer = null;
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
    $('history-slider').oninput = e => { this.stopPlayback(); this.setIndex(+e.target.value); };
    $('history-prev').onclick = () => { this.stopPlayback(); this.setIndex(this.index() - 1); };
    $('history-next').onclick = () => { this.stopPlayback(); this.setIndex(this.index() + 1); };
    $('history-play').onclick = () => this.play();
    $('go-live').onclick = () => { this.stopPlayback(); this.cursor = null; this.frame = 0; this.changed(true); };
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
        this.displayed = null; changed = urgent = true;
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
    if (!run || this.controlPending || !this.hooks.context().connected) return false;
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
  end(message) {
    const active = !!this.run;
    this.stopPlayback();
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.run = null; this.starting = null; this.controlPending = null; this.phase = null; this.events = []; this.early = []; this.displayed = null; this.cursor = null;
    this.frame = 0; this.breakpoints.clear(); this.message = message;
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
  render() {
    const { connected, canDebug, launchDocument, runDocument, selected } = this.hooks.context();
    const active = !!this.run, history = !!this.cursor, busy = !!(this.phase || this.controlPending), stopped = this.status === 'paused';
    show('runtime-toggle', canDebug || active); show('runtime-session', active); show('launch', !active); show('attach', !active); show('detach', active);
    disable('launch', !connected || !launchDocument || !!this.starting);
    $('launch').title = launchDocument ? 'Run this saved revision' : 'Open a saved program without pending edits to launch it';
    disable('attach', !connected || !!this.starting); disable('detach', !connected || !!this.controlPending || this.phase?.command === 'detach');
    const status = active ? (this.phase ? phaseLabels[this.phase.command] : stopped ? 'PAUSED' : 'RUNNING') : this.starting ? 'CONNECTING…' : 'NOT ATTACHED';
    text('runtime-status', status); $('runtime-status').dataset.tone = active && (stopped || this.phase) || this.starting ? 'warning' : active ? 'success' : '';
    const coverage = this.run?.coverage;
    const completeCoverage = typeof coverage === 'string' ? coverage : coverage?.description || coverage?.label;
    const contextual = active ? `${this.run.label || `Run ${this.run.runId}`}${this.run.pid != null ? ` · PID ${this.run.pid}` : ''} · ${completeCoverage || (coverage ? 'Observed debugger events only' : 'No coverage or provenance data supplied')}${runDocument ? '' : ' · Running source was not supplied'}` : this.message || 'Launch a saved program or attach to an opted-in process. Opening a document does not run it.';
    text('runtime-banner', contextual); $('runtime-banner').dataset.tone = active && !runDocument ? 'warning' : '';
    show('breakpoint', active && !!runDocument); disable('breakpoint', !connected || !this.canBreak(runDocument, selected) || !!this.controlPending);
    const marked = this.breakpoints.has(selected?.start); text('breakpoint', marked ? 'Remove breakpoint' : 'Set breakpoint'); $('breakpoint').setAttribute('aria-pressed', String(marked));
    if (!active) {
      $('frames').replaceChildren(); $('locals').replaceChildren(); $('observation').replaceChildren(); $('history-slider').max = $('history-slider').value = 0;
      return;
    }
    disable('pause', !connected || stopped || busy || history);
    for (const id of ['continue', 'stepIn', 'stepOver', 'stepOut']) disable(id, !connected || !stopped || busy || history);
    disable('delay', !connected || !!this.controlPending); disable('delay-apply', !connected || !!this.controlPending);
    const event = this.cursor || this.displayed, count = this.events.length, pos = this.index(), latest = this.events.at(-1);
    text('timeline-mode', history ? 'HISTORY' : 'LIVE'); $('timeline-mode').dataset.tone = history ? 'history' : 'success';
    text('timeline-info', count ? `${history ? `#${event.seq ?? pos + 1} / live #${latest.seq ?? count} · ` : `Live #${latest.seq ?? count} · `}${this.truncated ? 'Buffer trimmed · ' : ''}earliest #${this.events[0].seq ?? 1}` : 'Recording starts at attachment');
    $('history-slider').max = Math.max(0, count - 1); if (+$('history-slider').value !== Math.max(0, pos)) $('history-slider').value = Math.max(0, pos);
    $('history-slider').setAttribute('aria-valuetext', history ? `History event ${event.seq ?? pos + 1}` : 'Live');
    disable('history-slider', !count); disable('history-prev', pos < 1); disable('history-next', !history || pos >= count - 1);
    disable('history-play', count < 2); disable('go-live', !history);
    text('history-play', this.playTimer ? 'Pause playback' : 'Play history');
    this.renderFrames(event, history);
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
      for (const [name, value] of entries) list.append(el('dt', name), el('dd', String(value)));
      locals.replaceChildren(list);
    } else locals.replaceChildren(el('p', frames.length ? 'This frame has no recorded locals.' : 'No locals available.'));
    if (!event) { observation.replaceChildren(el('p', 'Waiting for a debugger observation.')); return; }
    const heading = el('p', `${labels[event.kind] || event.kind}${event.reason ? ` · ${event.reason}` : ''}`);
    const raw = event.value;
    const value = raw === undefined ? null : el('pre', typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2), 'value-box');
    observation.replaceChildren(heading, ...(value ? [value] : []));
  }
}
