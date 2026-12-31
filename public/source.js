import { $, el, lineStarts, locate, show, text, clamp } from './model.js';

const lexical = /(?:;|#(?![\w{]))[^\r\n]*|"(?:\\.|[^"\\])*"|\^[\w.-]+|%[\w.-]+|(?<![\w/.-])-?\d+(?:\.\d+)?(?![\w/.-])|\b(?:do|let|var|fn|def|type|match|when|else|if|nil|true|false|loop|while|return|breakpoint)\b/g;
function tokenClass(token) {
  if (/^[;#]/.test(token)) return 'comment';
  if (token[0] === '"') return 'string';
  if (token[0] === '^') return 'key';
  return /^-?\d/.test(token) ? 'number' : 'word';
}

export class SourcePane {
  constructor(hooks) {
    this.hooks = hooks; this.scroll = $('source-scroll'); this.input = $('source-input');
    this.lines = []; this.source = null; this.editing = false; this.marked = new Set();
    this.scroll.addEventListener('scroll', () => {
      if (!this.editing) this.hooks.scroll(this.scroll.scrollTop, this.scroll.scrollLeft);
    });
    this.input.addEventListener('scroll', () => {
      if (!this.editing) return;
      this.scroll.scrollTo(this.input.scrollLeft, this.input.scrollTop);
      this.hooks.scroll(this.input.scrollTop, this.input.scrollLeft);
    });
    this.input.addEventListener('input', () => {
      const source = this.input.value.replace(/\n/g, this.eol);
      this.hooks.input(source, this.offset());
      this.syncPosition();
    });
    for (const type of ['click', 'keyup', 'select']) this.input.addEventListener(type, e => {
      this.syncPosition();
      if (type === 'click' || (type === 'keyup' && /^(Arrow|Home|End|Page)/.test(e.key))) this.hooks.select(this.offset());
    });
    this.input.addEventListener('keydown', e => {
      if (e.key.toLowerCase() === 'z' && (e.metaKey || e.ctrlKey) && !e.shiftKey) { e.preventDefault(); this.hooks.undo(); }
    });
    $('source-code').addEventListener('pointermove', e => this.hooks.preview(this.eventOffset(e)));
    $('source-code').addEventListener('pointerleave', () => this.hooks.preview(null));
    $('source-code').addEventListener('click', e => {
      if (window.getSelection()?.type === 'Range') return;
      const offset = this.eventOffset(e);
      if (offset != null) this.hooks.select(offset);
    });
  }
  display(source, editing) {
    show('source-empty', source == null); show('source-body', source != null); show('source-input', !!editing);
    $('source-body').classList.toggle('editing', !!editing);
    if (editing !== this.editing) {
      const from = this.editing ? this.input : this.scroll;
      const to = editing ? this.input : this.scroll;
      const top = from.scrollTop, left = from.scrollLeft;
      requestAnimationFrame(() => to.scrollTo(left, top));
    }
    this.editing = !!editing;
    this.scroll.tabIndex = this.editing ? -1 : 0;
    this.scroll.setAttribute('aria-hidden', String(this.editing));
    if (source == null || source === this.source) return;
    this.source = source; this.eol = source.includes('\r\n') ? '\r\n' : '\n';
    const normalized = source.replace(/\r\n?/g, '\n');
    if (this.input.value !== normalized) this.input.value = normalized;
    this.starts = lineStarts(source); this.lines = []; this.marked.clear();
    const sourceFrag = document.createDocumentFragment(), gutters = document.createDocumentFragment();
    for (let i = 0; i < this.starts.length; i++) {
      const start = this.starts[i], rawEnd = i + 1 < this.starts.length ? this.starts[i + 1] - 1 : source.length;
      const end = source[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
      const row = el('span', null, 'source-line'); row.dataset.line = i + 1;
      const gutter = el('span', i + 1, 'gutter-line'); gutter.dataset.line = i + 1;
      const tokens = Array.from(source.slice(start, end).matchAll(lexical), match => ({ start: start + match.index, end: start + match.index + match[0].length, kind: tokenClass(match[0]) }));
      this.lines.push({ row, gutter, start, end, tokens, signature: '' });
      this.drawLine(this.lines[i], []);
      sourceFrag.append(row);
      if (i + 1 < this.starts.length) sourceFrag.append('\n');
      gutters.append(gutter);
    }
    $('source-code').replaceChildren(sourceFrag); $('source-gutter').replaceChildren(gutters);
  }
  drawLine(line, marks) {
    const { row, start, end, tokens } = line;
    const bounds = new Set([start, end]);
    for (const m of [...tokens, ...marks]) { bounds.add(clamp(m.start, start, end)); bounds.add(clamp(m.end, start, end)); }
    const edges = [...bounds].sort((a, b) => a - b), frag = document.createDocumentFragment();
    let t = 0;
    for (let i = 1; i < edges.length; i++) {
      const from = edges[i - 1], to = edges[i];
      while (tokens[t]?.end <= from) t++;
      const classes = marks.filter(m => m.start < to && m.end > from).map(m => `source-${m.kind}`);
      if (tokens[t]?.start <= from && tokens[t]?.end >= to) classes.push(`token-${tokens[t].kind}`);
      const span = el('span', this.source.slice(from, to), classes.join(' ')); span.dataset.start = from; span.dataset.end = to;
      frag.append(span);
    }
    row.replaceChildren(frag);
  }
  paint(marks, selected) {
    if (!this.starts) return;
    const painted = new Map();
    for (const mark of marks) {
      if (!Number.isInteger(mark.start) || !Number.isInteger(mark.end) || mark.start < 0 || mark.end > this.source.length || mark.end <= mark.start) continue;
      const first = locate(this.starts, mark.start).line - 1, last = locate(this.starts, mark.end - 1).line - 1;
      for (let i = first; i <= last; i++) {
        if (!painted.has(i)) painted.set(i, []);
        painted.get(i).push(mark);
      }
    }
    const affected = new Set([...this.marked, ...painted.keys()]); this.marked = new Set(painted.keys());
    for (const i of affected) {
      const line = this.lines[i], list = painted.get(i) || [];
      const signature = list.map(m => `${m.kind}:${m.start}:${m.end}`).join('|');
      if (signature === line.signature) continue;
      if (window.getSelection()?.type !== 'Range' || !line.row.contains(window.getSelection()?.anchorNode)) this.drawLine(line, list);
      else continue;
      line.signature = signature;
      const marker = list.find(m => m.kind === 'breakpoint' && m.start >= line.start);
      const active = list.find(m => ['executing', 'history', 'stopped'].includes(m.kind) && m.start >= line.start);
      line.gutter.dataset.stopped = active?.kind === 'stopped'; line.gutter.dataset.history = active?.kind === 'history';
      line.gutter.replaceChildren(String(i + 1));
      if (marker) line.gutter.prepend(el('span', '●', 'gutter-marker'));
      if (active) line.gutter.prepend(el('span', active.kind === 'history' ? '↶' : '▶', 'gutter-arrow'));
    }
    if (!this.editing) {
      if (selected?.start >= 0 && selected.start <= this.source.length) {
        const { line, column } = locate(this.starts, selected.start); text('source-position', `Ln ${line}, Col ${column}`);
      } else text('source-position', `${this.starts.length} ${this.starts.length === 1 ? 'line' : 'lines'}`);
    }
  }
  eventOffset(e) {
    const span = e.target.closest('[data-start]');
    if (!span) return null;
    const p = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const range = p ? null : document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const container = p?.offsetNode ?? range?.startContainer;
    const offset = p?.offset ?? range?.startOffset ?? 0;
    return span.contains(container) ? Math.min(+span.dataset.end - 1, +span.dataset.start + offset) : +span.dataset.start;
  }
  offset() { return this.input.value.slice(0, this.input.selectionStart).replace(/\n/g, this.eol).length; }
  syncPosition() {
    const { line, column } = locate(lineStarts(this.input.value), this.input.selectionStart);
    text('source-position', `Ln ${line}, Col ${column}`);
  }
  reveal(offset) {
    if (this.editing || !this.starts || !Number.isInteger(offset)) return;
    const i = locate(this.starts, offset).line - 1, row = this.lines[i]?.row;
    if (!row) return;
    const scroller = this.scroll, rect = scroller.getBoundingClientRect(), target = row.getBoundingClientRect();
    if (target.top < rect.top || target.bottom > rect.bottom) scroller.scrollTop += target.top - rect.top - 38;
    const span = [...row.children].find(node => +node.dataset.start <= offset && +node.dataset.end > offset);
    if (span) {
      const r = span.getBoundingClientRect();
      if (r.left < rect.left + $('source-gutter').offsetWidth || r.right > rect.right) scroller.scrollLeft += r.left - rect.left - $('source-gutter').offsetWidth - 14;
    }
  }
  restore(top, left) { (this.editing ? this.input : this.scroll).scrollTo(left, top); }
  focus(offset = 0) {
    this.input.focus({ preventScroll: true });
    const local = this.source.slice(0, offset).replace(/\r\n?/g, '\n').length;
    this.input.setSelectionRange(local, local); this.syncPosition();
  }
}
