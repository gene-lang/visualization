export const $ = id => document.getElementById(id);
export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
export const finite = (v, fallback = 0) => Number.isFinite(v) ? v : fallback;
export const text = (id, value) => { if ($(id).textContent !== String(value)) $(id).textContent = value; };
export const show = (id, visible) => { $(id).toggleAttribute('hidden', !visible); };
export const disable = (id, disabled) => { $(id).disabled = !!disabled; };
export function el(tag, value, className) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (className) node.className = className;
  return node;
}
export function button(label, click, className = 'button small') {
  const b = el('button', label, className); b.type = 'button'; b.addEventListener('click', click); return b;
}
export function diagnostic(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return value.message || value.error || 'Gene could not parse this source.';
}
export function indexTree(root) {
  const nodes = new Map(), spans = [];
  const visit = (node, parent) => {
    if (!node || typeof node.key !== 'string' || nodes.has(node.key)) return;
    const item = { ...node, parent, label: String(node.label ?? node.kind ?? 'Form'), kind: String(node.kind ?? 'form'), children: [] };
    nodes.set(item.key, item);
    if (item.end > item.start) spans.push(item);
    for (const child of node.children || []) {
      const record = visit(child, item); if (record) item.children.push(record);
    }
    return item;
  };
  const tree = visit(root, null);
  spans.sort((a, b) => a.end - a.start - (b.end - b.start) || Number(!a.parent) - Number(!b.parent));
  return { tree, nodes, spans };
}
export function chain(node) {
  const list = [];
  for (; node; node = node.parent) list.unshift(node);
  return list;
}
export function near(nodes, key) {
  if (typeof key !== 'string') key = '';
  while (key && !nodes.has(key)) key = key.slice(0, Math.max(0, key.lastIndexOf('/')));
  return nodes.get(key) || nodes.values().next().value;
}
export const segment = node => (node?.key?.split('/').pop() || '').replace(/~1/g, '/').replace(/~0/g, '~');
export const pathOf = (node, kind) => kind === 'program' ? chain(node).map(n => n.label).join(' / ') : node?.key || '/';
export function initialView(view, tree) {
  view = view && typeof view === 'object' && !Array.isArray(view) ? view : {};
  const transform = view.zoom2d;
  const camera = view.camera3d;
  return {
    selected: typeof view.selected === 'string' ? view.selected : '',
    expanded: new Set(Array.isArray(view.expanded) ? view.expanded.filter(x => typeof x === 'string') : [tree?.key, ...tree?.children?.slice(0, 4).map(n => n.key) || []].filter(x => typeof x === 'string')),
    pins: [...new Set(Array.isArray(view.pins) ? view.pins.filter(x => typeof x === 'string').slice(0, 128) : [])],
    split: clamp(finite(view.split, .48), .28, .72), renderer: view.renderer === '3d' ? '3d' : '2d',
    sourceTop: Math.max(0, finite(view.sourceTop)), sourceLeft: Math.max(0, finite(view.sourceLeft)),
    zoom2d: transform && Number.isFinite(transform.k) ? { x: finite(transform.x), y: finite(transform.y), k: clamp(transform.k, .2, 3) } : null,
    camera3d: camera && Number.isFinite(camera.k) ? { x: finite(camera.x), y: finite(camera.y), k: clamp(camera.k, .25, 3), yaw: clamp(finite(camera.yaw), -1.3, 1.3), pitch: clamp(finite(camera.pitch), -.9, .9) } : null,
  };
}
export function lineStarts(source) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}
export function locate(starts, offset) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1 };
}
export function lineDiff(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  let lead = 0, tail = 0;
  while (lead < Math.min(a.length, b.length) && a[lead] === b[lead]) lead++;
  while (tail < Math.min(a.length, b.length) - lead && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const left = a.slice(lead, a.length - tail), right = b.slice(lead, b.length - tail);
  const rows = a.slice(0, lead).map(s => ['same', s]);
  if (left.length * right.length <= 100000 && left.length + right.length < 4000) {
    const table = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
    for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--) {
      table[i][j] = left[i] === right[j] ? 1 + table[i + 1][j + 1] : Math.max(table[i + 1][j], table[i][j + 1]);
    }
    let i = 0, j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) { rows.push(['same', left[i++]]); j++; }
      else if (j === right.length || (i < left.length && table[i + 1][j] >= table[i][j + 1])) rows.push(['removed', left[i++]]);
      else rows.push(['added', right[j++]]);
    }
  } else {
    for (const line of left) rows.push(['removed', line]);
    for (const line of right) rows.push(['added', line]);
  }
  for (const line of a.slice(a.length - tail)) rows.push(['same', line]);
  const output = [];
  for (let i = 0; i < rows.length;) {
    if (rows[i][0] !== 'same') { output.push(rows[i++]); continue; }
    let j = i + 1; while (j < rows.length && rows[j][0] === 'same') j++;
    if (j - i > 7) output.push(...rows.slice(i, i + 3), ['skip', `${j - i - 6} unchanged lines`], ...rows.slice(j - 3, j));
    else output.push(...rows.slice(i, j));
    i = j;
  }
  return output;
}

// One authenticated transport; request IDs never get reused across reconnects.
export class Transport {
  constructor(onEvent, onStatus) { this.onEvent = onEvent; this.onStatus = onStatus; this.pending = new Map(); this.id = 0; }
  connect(token) {
    const url = new URL('/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('token', token);
    const socket = new WebSocket(url);
    this.socket = socket;
    return new Promise((resolve, reject) => {
      const opening = setTimeout(() => socket.close(), 8000);
      socket.addEventListener('open', () => { clearTimeout(opening); resolve(); });
      socket.addEventListener('message', ({ data }) => {
        if (socket !== this.socket) return;
        let msg; try { msg = JSON.parse(data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.event) { this.onEvent(msg); return; }
        const request = this.pending.get(msg.id);
        if (!request) return;
        this.pending.delete(msg.id); clearTimeout(request.timer);
        if (msg.ok) request.resolve(msg.result); else request.reject(new Error(String(msg.error || 'The host rejected the request.')));
      });
      socket.addEventListener('close', () => {
        clearTimeout(opening); reject(new Error('Could not connect to the Gene host.'));
        if (socket !== this.socket) return;
        for (const req of this.pending.values()) { clearTimeout(req.timer); req.reject(new Error('Host connection closed.')); }
        this.pending.clear(); this.onStatus('offline');
      });
    });
  }
  request(op, fields = {}) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Not connected to the Gene host.'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${op} did not respond.`)); }, 12000);
      this.pending.set(id, { timer, resolve, reject });
      try { this.socket.send(JSON.stringify({ id, op, ...fields })); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }
}
