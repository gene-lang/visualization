import { $, button, chain, clamp, diagnostic, disable, el, indexTree, initialView, lineDiff, lineStarts, locate, near, pathOf, segment, show, text, Transport } from './model.js';
import { SourcePane } from './source.js';
import { Graph } from './graph.js';
import { Runtime } from './runtime.js';

const fragment = new URLSearchParams(location.hash.slice(1));
const requested = fragment.get('target') || new URLSearchParams(location.search).get('target');
const targets = new Map(), pendingViews = new Map();
let base = null, runDoc = null, connected = false, canEdit = false, canDebug = false;
let opening = false, openTicket = 0, connecting = false, query = '', filtered = null, previewKey = null;
let crumbStamp, pinStamp, viewTimer, parseTimer, rendererTicket = 0, switchingRenderer = false, discardAction;
let graphNeedsRestore = false, viewEpoch = 0, interactivePaint = 0;

const active = () => runtime.run ? runDoc : base;
const selected = (doc = active()) => doc?.nodes.get(doc.view.selected);
const dirty = (doc = base) => !!doc && doc.source !== doc.saved;
const stale = doc => !!doc?.tree && doc.valid !== doc.source;
const editable = doc => !!doc && doc === base && canEdit && !runtime.run;
const locked = doc => !connected || opening || !!runtime.starting || !!doc?.saving || !!doc?.structuring;
const announce = message => text('announcer', message);
function notice(message, tone = 'success', reload = false) {
  text('notice-text', message); $('notice').dataset.tone = tone;
  show('reload-target', reload); show('notice', !!message);
}
const request = (op, args) => transport.request(op, args);
const sourcePane = new SourcePane({
  scroll(top, left) {
    const doc = active(); if (!doc || doc.restoring) return;
    if (doc.view.sourceTop === top && doc.view.sourceLeft === left) return;
    doc.view.sourceTop = top; doc.view.sourceLeft = left; remember(doc);
  },
  select(offset) { const node = atOffset(offset); if (node) selectNode(node.key, false); },
  preview(offset) { setPreview(atOffset(offset)?.key); },
  input: editInput, undo,
});
const graph = new Graph({
  select: selectNode, preview: setPreview, toggle: toggleNode,
  transform(mode, transform) {
    const doc = active(); if (!doc || doc.restoring) return;
    doc.view[mode === '3d' ? 'camera3d' : 'zoom2d'] = transform; remember(doc);
  },
});
const runtime = new Runtime({
  request, notice,
  context: () => ({ connected, canDebug, launchDocument: !runtime.run && !opening && !locked(base) && !dirty() && !base?.conflict && base?.target.kind === 'program' && base.tree ? base : null, runDocument: runDoc, selected: selected() }),
  start(run) {
    flushViews(); runDoc = validDocument(run.document) ? makeDocument(run.document, null) : null;
    if (runDoc && base && (base.target.id === runDoc.target.id || base.target.label === runDoc.target.label) && (base.saved !== runDoc.source || base.conflict)) {
      notice('The running source differs from disk. Breakpoints apply to the running revision only.', 'error');
    }
    activate();
  },
  end() {
    runDoc = null; activate();
    if (base?.conflict) diskWarning(base);
  },
  changed: renderUI,
  paint: reveal => paintHighlights(reveal),
});
const transport = new Transport(onEvent, status => {
  if (status !== 'offline') return;
  connected = false; setConnection('offline', 'Disconnected');
  if (runtime.run || runtime.starting) runtime.end('Connection lost. Session history discarded. Reconnect and attach explicitly.');
  renderUI();
});

function setConnection(state, label) {
  $('connection').dataset.status = state; text('connection-label', label);
  show('reconnect', state === 'offline' && !!fragment.get('token'));
}
async function connect() {
  if (connecting || connected) return;
  const token = fragment.get('token');
  if (!token) { setConnection('offline', 'Not connected'); notice('Open the full access URL from the Gene host. The #token=… fragment is required.', 'error'); return; }
  connecting = true; setConnection('connecting', 'Connecting'); notice('');
  try {
    await transport.connect(token);
    const result = await request('hello');
    targets.clear();
    for (const target of result?.targets || []) if (typeof target.id === 'string') targets.set(target.id, target);
    connected = true; canEdit = !!result?.canEdit; canDebug = !!result?.canDebug;
    setConnection('connected', 'Connected'); renderTargets(); renderUI();
    if (!canDebug && !runtime.run) { show('runtime-panel', false); $('runtime-toggle').setAttribute('aria-expanded', 'false'); }
    if (base && dirty()) {
      if (!targets.has(base.target.id)) notice('This target is no longer shared. Copy your unsaved draft before navigating away.', 'error');
      else if (base.valid !== base.source) queueParse(base);
    } else {
      const initial = base?.target.id || requested || result?.lastTarget || targets.keys().next().value;
      if (initial && targets.has(initial)) await openTarget(initial);
      else if (initial) notice('The requested document is no longer shared. Choose another target.', 'error');
      else if (!targets.size) notice('The Gene host has not shared any documents.');
    }
    flushViews();
  } catch (error) {
    if (transport.socket?.readyState === WebSocket.OPEN) transport.socket.close();
    setConnection('offline', 'Disconnected'); notice(error.message, 'error');
  } finally { connecting = false; renderUI(); }
}
function onEvent(event) {
  if (event.event === 'debug') runtime.receive([event]);
  else if (event.event === 'debugBatch' && Array.isArray(event.events)) runtime.receive(event.events);
  else if (event.event === 'revision' && base?.target.id === event.target && base.revision !== event.revision) {
    base.disk = event.revision;
    if (base.saving) return;
    if (runtime.run) {
      base.conflict = true;
      if (runDoc && (runDoc.target.id === base.target.id || runDoc.target.label === base.target.label)) notice('The file changed on disk. This session still uses the running source.', 'error');
    } else if (dirty() || base.structuring) { base.conflict = true; diskWarning(base); renderUI(); }
    else if (!opening && !runtime.starting) openTarget(event.target, { keepView: true, preserveEditor: true });
  }
}
function renderTargets() {
  const options = [el('option', targets.size ? 'Choose a document…' : 'No shared documents')]; options[0].value = '';
  for (const t of targets.values()) { const option = el('option', t.label || t.id); option.value = t.id; options.push(option); }
  $('target-picker').replaceChildren(...options);
}
function validDocument(doc) { return doc?.target && typeof doc.target.id === 'string' && typeof doc.source === 'string'; }
function makeDocument(doc, remembered = doc.view) {
  const indexed = indexTree(doc.tree);
  const state = { ...doc, ...indexed, saved: doc.source, valid: indexed.tree ? doc.source : null, view: initialView(remembered, indexed.tree), message: diagnostic(doc.diagnostic), undo: [], parseGeneration: 0 };
  restoreAnchors(state); return state;
}
function restoreAnchors(doc) {
  const { nodes, view } = doc;
  if (!doc.tree) return;
  const previous = view.selected;
  const node = near(nodes, previous); view.selected = node?.key ?? '';
  view.expanded = new Set([...view.expanded].filter(key => nodes.has(key)));
  for (const parent of chain(node).slice(0, -1)) view.expanded.add(parent.key);
  if (previous !== view.selected) doc.anchorMoved = previous;
}
function snapshot(doc) {
  return { ...doc.view, expanded: [...doc.view.expanded], pins: [...doc.view.pins], revision: doc.revision };
}
function remember(doc = active()) {
  if (!doc || doc !== base || runtime.run) return;
  pendingViews.set(doc.target.id, snapshot(doc)); clearTimeout(viewTimer);
  viewTimer = setTimeout(flushViews, 220);
}
function flushViews() {
  clearTimeout(viewTimer);
  if (!connected) return;
  for (const [target, view] of pendingViews) {
    pendingViews.delete(target);
    void request('view.update', { target, view }).catch(() => {
      // Only retry after a reconnect; never overwrite a newer snapshot with a late failure.
      if (!connected && !pendingViews.has(target)) pendingViews.set(target, view);
    });
  }
}
function queueDiscard(action) {
  discardAction = action; $('discard-dialog').showModal();
}
function diskWarning() { notice('The file changed on disk. Your draft was kept; reload the disk version before saving again.', 'error', true); }
async function openTarget(id, opts = {}) {
  if (!connected || runtime.run || runtime.starting || !id || base?.saving) return;
  clearTimeout(parseTimer); flushViews();
  const prior = base, ticket = ++openTicket;
  opening = true; if (!opts.keepView) notice(''); renderUI();
  try {
    const result = await request('open', { target: id });
    if (ticket !== openTicket) return;
    if (!validDocument(result)) throw new Error('The host returned an incomplete document.');
    const view = opts.keepView && prior?.target.id === id ? snapshot(prior) : result.view;
    base = makeDocument(result, view);
    if (opts.preserveEditor && prior?.editing) base.editing = true;
    if (base.anchorMoved) notice(`Saved path ${base.anchorMoved} no longer resolves. Focused the nearest available ancestor.`);
    else if (opts.keepView) notice('Loaded the latest disk revision.');
    activate();
  } catch (error) {
    if (ticket === openTicket) { notice(error.message, 'error'); if (prior && dirty(prior) && prior.valid !== prior.source) queueParse(prior); }
  } finally { if (ticket === openTicket) { opening = false; renderUI(); } }
}
function activate() {
  const doc = active(), epoch = ++viewEpoch;
  query = ''; filtered = null; $('search').value = ''; previewKey = null;
  graphNeedsRestore = true; graph.reset();
  crumbStamp = pinStamp = undefined;
  if (doc) doc.restoring = true;
  renderUI(); renderGraph();
  if (doc) {
    const top = doc.view.sourceTop, left = doc.view.sourceLeft;
    requestAnimationFrame(() => {
      if (epoch !== viewEpoch || active() !== doc) { doc.restoring = false; return; }
      sourcePane.restore(top, left); doc.restoring = false;
    });
  }
  void chooseRenderer(doc?.view.renderer || '2d', false, false);
}
function renderUI() {
  const doc = active(), node = selected(doc), temp = !!runtime.run, mode = editable(doc);
  $('target-picker').value = base && targets.has(base.target.id) ? base.target.id : '';
  disable('target-picker', !connected || !targets.size || opening || temp || !!runtime.starting || !!base?.saving || !!base?.structuring);
  text('mode-kicker', temp ? 'EXECUTION' : doc?.target.kind === 'program' ? 'PROGRAM' : doc ? 'DATA' : 'BROWSE');
  text('target-title', doc?.target.label || (temp ? runtime.run.label || 'Running process' : 'Document explorer'));
  text('target-caption', temp ? (doc ? 'Running source snapshot · read-only' : 'This process did not supply its running source.') : doc ? `${doc.target.kind === 'program' ? 'Program' : 'Data document'} · ${mode ? 'Editing available' : 'Read-only access'}` : opening ? 'Opening shared document…' : 'Open a shared document to explore its source and structure.');
  text('source-state', temp ? 'RUNNING SOURCE' : doc?.saving ? 'SAVING…' : opening ? 'OPENING…' : doc?.parsing ? 'PARSING…' : doc?.conflict ? 'DISK CHANGED' : dirty(doc) ? 'DRAFT' : mode ? 'EDITABLE' : doc ? 'READ ONLY' : 'NO DOCUMENT');
  $('source-state').dataset.tone = doc?.conflict ? 'error' : doc?.saving || doc?.parsing || dirty(doc) ? 'warning' : mode ? 'success' : '';
  const message = doc?.parsing ? 'Parsing draft…' : doc?.message;
  text('diagnostic', message ? `${message}${stale(doc) ? ' Showing the last valid structure.' : ''}` : '');
  $('diagnostic').dataset.tone = doc?.parsing ? 'warning' : 'error'; show('diagnostic', !!message);
  show('tree-state', stale(doc)); text('tree-state', doc?.parsing ? 'UPDATING' : 'STALE');
  sourcePane.display(doc?.source ?? null, !!(mode && doc?.editing));
  $('source-input').readOnly = !!(doc?.saving || doc?.structuring || opening);
  if (!doc) text('source-position', '—');
  text('source-footer', doc?.revision != null ? `Revision ${String(doc.revision).slice(0, 18)}` : 'Gene reader source');
  for (const id of ['edit-source', 'undo', 'diff', 'save']) show(id, mode);
  text('edit-source', doc?.editing ? 'View source' : 'Edit');
  disable('edit-source', locked(doc)); disable('undo', locked(doc) || !doc?.undo?.length);
  disable('diff', !doc || !dirty(doc) || !!doc?.saving); disable('save', !canSave(doc)); disable('diff-save', !canSave(doc));
  disable('copy-path', !node); disable('pin-path', !node || (!!doc && doc.view.pins.length >= 128 && !doc.view.pins.includes(node.key)));
  const pinned = !!(node && doc.view.pins.includes(node.key));
  $('pin-path').setAttribute('aria-pressed', String(pinned)); text('pin-path', pinned ? '◆ Pinned' : '◇ Pin');
  disable('reset-view', !doc || temp || !connected || opening);
  for (const id of ['renderer-2d', 'renderer-3d']) disable(id, !doc?.tree || switchingRenderer);
  $('renderer-2d').setAttribute('aria-pressed', String(graph.mode === '2d'));
  $('renderer-3d').setAttribute('aria-pressed', String(graph.mode === '3d'));
  disable('search', !doc?.tree); disable('collapse-tree', !node);
  $('document-panes').style.setProperty('--split', doc?.view.split ?? .48);
  $('pane-divider').setAttribute('aria-valuenow', Math.round((doc?.view.split ?? .48) * 100));
  $('pane-divider').tabIndex = doc ? 0 : -1;
  renderBreadcrumb(doc, node); renderInspector(doc, node, mode); renderPins(doc);
  runtime.render(); paintHighlights();
}
function renderInspector(doc, node, mode) {
  show('inspector-empty', !node); show('inspection', !!node); show('selection-badge', !!node);
  for (const id of ['replace-node', 'move-up', 'move-down']) show(id, mode && !!node);
  if (!node) return;
  text('selected-label', node.label); text('selected-kind', node.kind);
  text('selected-path-label', doc.target.kind === 'program' ? 'STRUCTURAL PATH' : 'PATH');
  text('selected-path', pathOf(node, doc.target.kind));
  const hasSpan = spanFits(node, doc.valid);
  text('selected-value', hasSpan ? doc.valid.slice(node.start, node.end) : 'No source span');
  if (hasSpan) {
    const starts = doc.startsFor === doc.valid ? doc.starts : (doc.startsFor = doc.valid, doc.starts = lineStarts(doc.valid));
    const position = locate(starts, node.start);
    text('selected-span', `Ln ${position.line}, Col ${position.column} · ${node.start}–${node.end}${stale(doc) ? ' · last valid' : ''}`);
  } else text('selected-span', 'No span reported');
  const allowed = mode && hasSpan && !stale(doc) && !locked(doc) && !doc.parsing;
  disable('replace-node', !allowed); disable('move-up', !allowed || !reorderPair(doc, -1)); disable('move-down', !allowed || !reorderPair(doc, 1));
}
const spanFits = (span, source) => typeof source === 'string' && Number.isInteger(span?.start) && Number.isInteger(span?.end) && span.start >= 0 && span.end > span.start && span.end <= source.length;
function renderGraph({ focus = false, runtimeNode } = {}) {
  const doc = active();
  const expanded = new Set(doc?.view.expanded || []);
  if (runtimeNode) for (const parent of chain(runtimeNode).slice(0, -1)) expanded.add(parent.key);
  const count = graph.render({ tree: doc?.tree, expanded, filtered, restore: graphNeedsRestore ? doc?.view.zoom2d : null, selected: doc?.view.selected, focus });
  graphNeedsRestore = false;
  text('graph-empty-title', query ? 'No matching nodes' : 'No structure to display');
  text('graph-empty-text', query ? 'Try a different label, path, or source value.' : doc ? 'A valid parse is needed before the tree can appear.' : 'The parsed tree will appear here.');
  text('graph-footer', doc?.tree ? `${count} of ${doc.nodes.size} ${doc.nodes.size === 1 ? 'node' : 'nodes'}` : 'No tree loaded');
  text('graph-guide', graph.mode === '3d' ? 'Drag to pan · Shift-drag to rotate' : 'Drag to pan · Scroll to zoom');
  paintHighlights();
}
async function chooseRenderer(mode, persist = true, focus = true) {
  const doc = active(), ticket = ++rendererTicket;
  switchingRenderer = mode === '3d' && !graph.scene;
  renderUI();
  try {
    await graph.setMode(mode, doc?.view.camera3d, () => ticket === rendererTicket);
  } catch {
    if (ticket !== rendererTicket) return;
    notice('3D is not available in this browser. Kept the SVG tree.', 'error');
    mode = '2d'; await graph.setMode(mode);
  }
  if (ticket !== rendererTicket || doc !== active()) return;
  switchingRenderer = false;
  if (doc) { doc.view.renderer = mode; if (persist) remember(doc); }
  renderUI(); renderGraph({ focus });
  if (mode === '3d' && !doc?.view.camera3d) { graph.fit(); if (focus) graph.reveal(doc?.view.selected); }
}
function atOffset(offset) {
  const doc = active();
  if (offset == null || !doc || doc.valid !== doc.source) return;
  return doc.spans.find(node => Number.isInteger(node.keyStart) && offset >= node.keyStart && offset < node.keyStart + String(node.marker || '').length + String(node.property || '').length) ||
    doc.spans.find(node => node.start <= offset && node.end > offset);
}
function setPreview(key) {
  key ??= null; if (key === previewKey) return;
  previewKey = key;
  if (!interactivePaint) interactivePaint = requestAnimationFrame(() => { interactivePaint = 0; paintHighlights(); });
}
function paintHighlights(revealRuntime = false) {
  const doc = active(), node = selected(doc), preview = doc?.nodes.get(previewKey), marks = [];
  const synced = doc && doc.valid === doc.source, { observed, kind, breakpoints } = runtime.selection();
  if (synced && spanFits(node, doc.source)) marks.push({ start: node.start, end: node.end, kind: 'selected' });
  if (synced && preview !== node && spanFits(preview, doc.source)) marks.push({ start: preview.start, end: preview.end, kind: 'preview' });
  let runtimeKey;
  if (runDoc && doc === runDoc) {
    marks.push(...breakpoints);
    if (spanFits(observed, runDoc.source)) {
      marks.push({ start: observed.start, end: observed.end, kind });
      const exact = doc.spans.find(n => n.start === observed.start && n.end === observed.end) || doc.spans.find(n => n.start <= observed.start && n.end >= observed.end);
      if (revealRuntime && exact && !filtered && !graph.points.has(exact.key)) renderGraph({ runtimeNode: exact });
      let visible = exact;
      while (visible && !graph.points.has(visible.key)) visible = visible.parent;
      runtimeKey = visible?.key;
      if (revealRuntime) { sourcePane.reveal(observed.start); if (visible) graph.reveal(visible.key); }
    }
  }
  if (doc) sourcePane.paint(marks, synced ? node : null);
  graph.paint({ selected: node?.key, preview: preview?.key, pins: new Set(doc?.view.pins || []), runtimeKey, runtimeKind: kind });
  for (const entry of $('breadcrumb').querySelectorAll('.crumb')) entry.dataset.preview = String(entry.dataset.key === preview?.key && preview !== node);
}
function selectNode(key, revealSource = true) {
  const doc = active(), node = doc?.nodes.get(key); if (!node) return;
  const changed = doc.view.selected !== key;
  doc.view.selected = key;
  let expanded = false;
  for (const ancestor of chain(node).slice(0, -1)) if (!doc.view.expanded.has(ancestor.key)) { doc.view.expanded.add(ancestor.key); expanded = true; }
  if (query && !filtered?.has(key)) clearFilter();
  if (changed || expanded) { renderUI(); if (expanded) renderGraph(); remember(doc); }
  graph.reveal(key);
  if (revealSource && doc.valid === doc.source) sourcePane.reveal(node.start);
}
function toggleNode(key, force) {
  const doc = active(), node = doc?.nodes.get(key);
  if (!node?.children.length || filtered) return;
  const expand = force ?? !doc.view.expanded.has(key);
  if (expand) doc.view.expanded.add(key);
  else {
    doc.view.expanded.delete(key);
    if (chain(selected(doc)).some(n => n.parent?.key === key)) doc.view.selected = key;
  }
  renderUI(); renderGraph({ focus: true }); remember(doc);
}
function focusChoice(node) { clearFilter(); selectNode(node.key); }
function clearFilter() {
  if (!query) return;
  $('search').value = ''; updateFilter();
}
function updateFilter() {
  query = $('search').value.trim().toLocaleLowerCase();
  const doc = active(), results = $('search-results');
  if (!query || !doc?.tree) { filtered = null; show('search-results', false); renderGraph(); return; }
  filtered = new Set(); const matches = [];
  for (const node of doc.nodes.values()) {
    const value = node.children.length || !spanFits(node, doc.valid) ? '' : doc.valid.slice(node.start, Math.min(node.end, node.start + 2048));
    if (![node.label, node.kind, node.key, value].some(part => part.toLocaleLowerCase().includes(query))) continue;
    matches.push(node); for (const ancestor of chain(node)) filtered.add(ancestor.key);
  }
  const rows = matches.slice(0, 18).map(node => {
    const b = button(`${node.label} · ${node.key || '/'}`, () => focusChoice(node), 'search-result');
    b.dataset.key = node.key; b.onpointerenter = b.onfocus = () => setPreview(node.key); b.onpointerleave = b.onblur = () => setPreview(null);
    return b;
  });
  rows.unshift(el('p', `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}${matches.length > 18 ? ' · refine for more' : ''}`));
  results.replaceChildren(...rows); show('search-results', true); renderGraph();
}
function renderBreadcrumb(doc, node) {
  const path = chain(node), stamp = JSON.stringify(path.map(n => [n.key, n.label]));
  if (stamp === crumbStamp) return; crumbStamp = stamp;
  const target = $('breadcrumb'), focus = target.contains(document.activeElement) ? document.activeElement.dataset : null;
  if (!path.length) { target.replaceChildren(el('span', doc ? 'No resolved path' : 'No document open', 'muted path-placeholder')); return; }
  const parts = [];
  path.forEach((n, index) => {
    if (index) { const slash = el('span', '/', 'crumb-sep'); slash.setAttribute('aria-hidden', 'true'); parts.push(slash); }
    const crumb = el('span', null, 'crumb'); crumb.dataset.key = n.key;
    if (n === node) crumb.setAttribute('aria-current', 'location');
    const b = button(n.label, () => selectNode(n.key), 'crumb-label'); b.dataset.key = n.key;
    b.setAttribute('aria-keyshortcuts', 'F2'); b.title = 'Select this form · F2 or double-click to edit the path segment';
    b.ondblclick = () => showPath(n.key);
    const options = button('▾', () => showPath(n.key), 'crumb-options'); options.dataset.key = n.key; options.dataset.option = '';
    options.setAttribute('aria-label', `Navigate ${n.label} segment`); options.setAttribute('aria-haspopup', 'dialog');
    for (const btn of [b, options]) btn.onkeydown = e => { if (e.key === 'F2') { e.preventDefault(); showPath(n.key); } };
    crumb.onpointerenter = crumb.onfocusin = () => setPreview(n.key);
    crumb.onpointerleave = () => setPreview(null);
    crumb.onfocusout = e => { if (!crumb.contains(e.relatedTarget)) setPreview(null); };
    crumb.append(b, options); parts.push(crumb);
  });
  target.replaceChildren(...parts);
  if (focus) [...target.querySelectorAll('button')].find(b => b.dataset.key === focus.key && b.dataset.option === focus.option)?.focus({ preventScroll: true });
}
let pathContext;
function showPath(key) {
  const doc = active(), node = doc?.nodes.get(key), dialog = $('path-dialog'); if (!node || dialog.open) return;
  const scopes = node.parent ? node.parent.children : [node, ...node.children];
  pathContext = { doc, node, scopes };
  $('path-input').value = segment(node) || node.label;
  text('path-dialog-title', `Navigate ${node.label}`); show('path-error', false); $('path-input').removeAttribute('aria-invalid');
  drawPathChoices(false); dialog.showModal(); $('path-input').focus(); $('path-input').select();
}
function pathMatch(node, typed) {
  const key = segment(node), label = node.label;
  const withoutMarker = value => value.replace(/^\^+/, '');
  return typed === node.key || typed === key || typed === label || withoutMarker(typed) === withoutMarker(key) || (node.property != null && withoutMarker(typed) === node.property);
}
function drawPathChoices(filter = true) {
  if (!pathContext) return;
  const typed = filter ? $('path-input').value.trim().toLocaleLowerCase() : '';
  const names = pathContext.scopes.filter(n => !typed || `${n.label} ${n.key} ${segment(n)}`.toLocaleLowerCase().includes(typed));
  const list = names.length ? names : pathContext.scopes;
  const rows = list.slice(0, 60).map(n => {
    const b = button(n.label, () => finishPath(n), 'button choice'); b.dataset.key = n.key;
    b.append(el('span', n.key || '/ · root', 'choice-detail')); return b;
  });
  $('path-choices').replaceChildren(...rows);
}
function finishPath(node) {
  if (active() !== pathContext?.doc) { $('path-dialog').close(); return; }
  $('path-dialog').close(); focusChoice(node);
}
$('path-input').oninput = () => { show('path-error', false); $('path-input').removeAttribute('aria-invalid'); drawPathChoices(); };
$('path-form').onsubmit = e => {
  e.preventDefault(); if (!pathContext) return;
  const typed = $('path-input').value.trim();
  const exact = pathContext.scopes.filter(n => pathMatch(n, typed));
  if (exact.length === 1) { finishPath(exact[0]); return; }
  text('path-error', exact.length ? 'This label is ambiguous. Choose an exact entry below.' : 'Segment not found. The selected path has not changed.');
  show('path-error', true); $('path-input').setAttribute('aria-invalid', 'true');
};
function renderPins(doc) {
  const pins = doc?.view.pins || [], entries = pins.map(key => [key, doc.nodes.get(key)]);
  const stamp = JSON.stringify(entries.map(([key, node]) => [key, node && pathOf(node, doc.target.kind)]));
  if (stamp === pinStamp) return; pinStamp = stamp;
  text('pin-count', pins.length);
  if (!pins.length) { $('pins').replaceChildren(el('p', 'Pin a path to return to it later.', 'side-empty')); return; }
  $('pins').replaceChildren(...entries.map(([key, node]) => {
    const row = el('div', null, 'pin-row'); row.dataset.pin = key;
    const label = node ? button(pathOf(node, doc.target.kind), () => focusChoice(node), 'button small pin-go') : el('span', `${key || '/'} · unresolved`, 'pin-missing');
    const remove = button('×', () => { doc.view.pins = doc.view.pins.filter(p => p !== key); remember(doc); renderUI(); $('pin-path').focus({ preventScroll: true }); }, 'icon-button');
    remove.setAttribute('aria-label', `Remove pin ${key || '/'}`);
    row.append(label, remove); return row;
  }));
}
function editInput(source) {
  const doc = active(); if (!editable(doc) || doc.saving || doc.structuring || opening || source === doc.source) return;
  pushUndo(doc, true); doc.source = source; queueParse(doc); renderUI();
}
function pushUndo(doc, grouped = false) {
  if (!grouped || !doc.lastInput || performance.now() - doc.lastInput > 550) {
    doc.undo.push(doc.source); if (doc.undo.length > 64) doc.undo.shift();
  }
  doc.lastInput = grouped ? performance.now() : 0;
}
function undo() {
  const doc = active(); if (!editable(doc) || locked(doc) || !doc.undo.length) return;
  doc.source = doc.undo.pop(); doc.lastInput = 0; queueParse(doc); renderUI(); announce('Draft change undone.');
}
function queueParse(doc) {
  clearTimeout(parseTimer);
  const generation = ++doc.parseGeneration, source = doc.source;
  doc.message = ''; doc.parsing = source !== doc.valid;
  if (!doc.parsing) return;
  parseTimer = setTimeout(async () => {
    if (base !== doc || doc.parseGeneration !== generation) return;
    try {
      const result = await request('parse', { target: doc.target.id, source });
      if (base !== doc || doc.parseGeneration !== generation) return;
      if (result?.tree) acceptTree(doc, result, source);
      else doc.message = diagnostic(result?.diagnostic) || 'The draft is not valid Gene source.';
    } catch (error) {
      if (base === doc && doc.parseGeneration === generation) doc.message = error.message;
    } finally {
      if (base === doc && doc.parseGeneration === generation) { doc.parsing = false; if (active() === doc) { renderUI(); updateFilter(); } }
    }
  }, 180);
}
function acceptTree(doc, result, source) {
  Object.assign(doc, indexTree(result.tree)); doc.valid = source; doc.message = diagnostic(result.diagnostic); restoreAnchors(doc);
}
const canSave = doc => editable(doc) && !locked(doc) && dirty(doc) && !doc.conflict && !doc.parsing && doc.valid === doc.source && !!doc.tree;
async function save() {
  const doc = active(); if (!canSave(doc)) return;
  doc.saving = true; renderUI();
  try {
    const result = await request('save', { target: doc.target.id, source: doc.source, revision: doc.revision });
    if (base !== doc) return;
    if (!validDocument(result)) throw new Error('The host returned an incomplete saved document.');
    const disk = doc.disk;
    base = makeDocument(result, snapshot(doc)); base.editing = doc.editing;
    $('diff-dialog').close(); activate();
    if (disk != null && disk !== base.revision) {
      base.disk = disk; base.conflict = true; diskWarning(base);
    } else notice('Saved a new revision. No code was run.');
  } catch (error) {
    if (base !== doc) return;
    doc.conflict ||= /revision|conflict|changed on disk/i.test(error.message) || (doc.disk != null && doc.disk !== doc.revision);
    notice(error.message, 'error', !!doc.conflict);
    if ($('diff-dialog').open) text('diff-caption', error.message);
  } finally { doc.saving = false; renderUI(); }
}
function openDiff() {
  const doc = active(); if (!doc || !dirty(doc)) return;
  const rows = lineDiff(doc.saved, doc.source), counts = rows.reduce((acc, [type]) => (acc[type] = (acc[type] || 0) + 1, acc), {});
  text('diff-caption', `${counts.added || 0} added · ${counts.removed || 0} removed · ${canSave(doc) ? 'Save to create a new revision.' : 'The draft cannot be saved yet.'}`);
  $('diff-lines').replaceChildren(...rows.map(([type, line]) => {
    const row = el('span', `${({ added: '+ ', removed: '− ', same: '  ', skip: '… ' })[type]}${line}`, 'diff-line'); row.dataset.type = type; return row;
  }));
  $('diff-dialog').showModal(); $('diff-lines').focus();
}
function reorderPair(doc, direction) {
  const node = selected(doc), siblings = node?.parent?.children;
  if (!siblings) return;
  const other = siblings[siblings.indexOf(node) + direction];
  if (!other || !/^\d+$/.test(segment(node)) || !/^\d+$/.test(segment(other))) return;
  // Swapping two body entries must not move the head of a callable form.
  const head = node.parent.kind === 'Node' ? siblings.find(n => n.start === node.parent.start + 1) : null;
  if (node === head || other === head) return;
  const [first, second] = node.start < other.start ? [node, other] : [other, node];
  if (!spanFits(first, doc.source) || !spanFits(second, doc.source) || first.end > second.start) return;
  return { other, first, second };
}
async function structuredChange(doc, newSource, key, replacementSpan) {
  if (locked(doc) || !editable(doc) || stale(doc)) return false;
  if (newSource === doc.source) return true;
  doc.structuring = true; renderUI(); disable('replace-apply', true);
  try {
    const result = await request('parse', { target: doc.target.id, source: newSource });
    if (active() !== doc) return false;
    if (!result?.tree) throw new Error(diagnostic(result?.diagnostic) || 'This change does not parse as Gene source.');
    if (replacementSpan) {
      const indexed = indexTree(result.tree), fits = n => n?.parent && n.start === replacementSpan.start && n.end === replacementSpan.end;
      const anchored = indexed.nodes.get(key);
      const n = fits(anchored) ? anchored : indexed.spans.find(fits);
      if (!n) throw new Error('Enter exactly one replacement for this node.');
      key = n.key;
    }
    pushUndo(doc); doc.source = newSource; doc.view.selected = key; acceptTree(doc, result, newSource);
    renderUI(); updateFilter(); remember(doc); announce('Draft updated. Review and save when ready.');
    return true;
  } catch (error) {
    if ($('replace-dialog').open) { text('replace-error', error.message); show('replace-error', true); }
    else notice(error.message, 'error');
    return false;
  } finally { doc.structuring = false; disable('replace-apply', false); renderUI(); }
}
function move(direction) {
  const doc = active(), pair = reorderPair(doc, direction); if (!pair) return;
  const { other, first, second } = pair, src = doc.source;
  const newSource = src.slice(0, first.start) + src.slice(second.start, second.end) + src.slice(first.end, second.start) + src.slice(first.start, first.end) + src.slice(second.end);
  void structuredChange(doc, newSource, other.key);
}
let replaceContext;
$('replace-node').onclick = () => {
  const doc = active(), node = selected(doc); if (!node) return;
  replaceContext = { doc, key: node.key, source: doc.source, node };
  text('replace-context', `Replace only the selected span in ${node.label}. Review the draft before saving.`);
  $('replace-input').value = doc.source.slice(node.start, node.end); show('replace-error', false);
  $('replace-dialog').showModal(); $('replace-input').focus(); $('replace-input').select();
};
$('replace-form').onsubmit = async e => {
  e.preventDefault();
  const { doc, key, source, node } = replaceContext;
  if (active() !== doc || doc.source !== source) { text('replace-error', 'The draft changed. Close and select the node again.'); show('replace-error', true); return; }
  const input = $('replace-input').value, replacement = source.includes('\r\n') ? input.replace(/\n/g, '\r\n') : input;
  if (!replacement.trim()) { text('replace-error', 'Enter a Gene form to replace this span.'); show('replace-error', true); return; }
  const from = node.start + replacement.length - replacement.trimStart().length, to = node.start + replacement.trimEnd().length;
  const changed = await structuredChange(doc, source.slice(0, node.start) + replacement + source.slice(node.end), key, node.parent ? { start: from, end: to } : null);
  if (changed) $('replace-dialog').close();
};
$('move-up').onclick = () => move(-1); $('move-down').onclick = () => move(1);
$('undo').onclick = undo; $('diff').onclick = openDiff; $('save').onclick = save; $('diff-save').onclick = save;
$('edit-source').onclick = () => {
  const doc = active(); if (!editable(doc)) return;
  doc.editing = !doc.editing; renderUI();
  if (doc.editing) sourcePane.focus(doc.valid === doc.source ? selected(doc)?.start || 0 : 0);
};
$('renderer-2d').onclick = () => chooseRenderer('2d'); $('renderer-3d').onclick = () => chooseRenderer('3d');
$('search').oninput = updateFilter;
$('search').onkeydown = e => {
  if (e.key === 'Escape') clearFilter();
  if (e.key === 'Enter') $('search-results').querySelector('button')?.click();
};
$('collapse-tree').onclick = () => {
  const doc = active(), node = selected(doc); if (!node) return;
  clearFilter(); doc.view.expanded = new Set(chain(node).map(n => n.key)); renderGraph({ focus: true }); remember(doc);
};
$('copy-path').onclick = async () => {
  const doc = active(), node = selected(doc); if (!node) return;
  const path = pathOf(node, doc.target.kind);
  try { await navigator.clipboard.writeText(path); notice('Path copied to the clipboard.'); }
  catch { notice(`Could not copy automatically. Path: ${path}`, 'error'); }
};
$('pin-path').onclick = () => {
  const doc = active(), node = selected(doc); if (!node) return;
  if (doc.view.pins.includes(node.key)) { doc.view.pins = doc.view.pins.filter(key => key !== node.key); announce('Path unpinned.'); }
  else if (doc.view.pins.length < 128) { doc.view.pins.push(node.key); announce('Path pinned.'); }
  remember(doc); renderUI();
};
$('reset-view').onclick = async () => {
  const doc = active(); if (!doc || doc !== base) return;
  pendingViews.delete(doc.target.id); disable('reset-view', true);
  try {
    await request('view.reset', { target: doc.target.id });
    if (active() !== doc) return;
    doc.view = initialView(null, doc.tree); activate(); notice('View reset for this document.');
  } catch (error) { notice(error.message, 'error'); renderUI(); }
};
$('target-picker').onchange = e => {
  const id = e.target.value;
  if (!id || id === base?.target.id) { renderUI(); return; }
  if (dirty()) { queueDiscard(() => openTarget(id)); renderUI(); }
  else openTarget(id);
};
$('reload-target').onclick = () => {
  if (!base || runtime.run) return;
  const reload = () => openTarget(base.target.id, { keepView: true, preserveEditor: true });
  if (dirty()) queueDiscard(reload); else reload();
};
$('dismiss-notice').onclick = () => notice('');
$('reconnect').onclick = connect;
$('discard-confirm').onclick = () => {
  const action = discardAction; discardAction = null; $('discard-dialog').close(); action?.();
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => $(b.dataset.close).close();
$('discard-dialog').addEventListener('close', () => { discardAction = null; });
$('path-dialog').addEventListener('close', () => { pathContext = null; });
document.querySelector('.skip').onclick = e => { e.preventDefault(); $('workbench').focus(); };
const divider = $('pane-divider');
function split(value) {
  const doc = active(); if (!doc) return;
  doc.view.split = clamp(value, .28, .72); $('document-panes').style.setProperty('--split', doc.view.split);
  divider.setAttribute('aria-valuenow', Math.round(doc.view.split * 100)); remember(doc);
}
divider.onkeydown = e => {
  const doc = active(); if (!doc) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); split(doc.view.split + (e.key === 'ArrowLeft' ? -.02 : .02)); }
  if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); split(e.key === 'Home' ? .28 : .72); }
};
divider.onpointerdown = e => { if (e.button === 0 && active()) { divider.setPointerCapture(e.pointerId); divider.dataset.dragging = ''; } };
divider.onpointermove = e => {
  if (!divider.hasPointerCapture(e.pointerId)) return;
  const rect = $('document-panes').getBoundingClientRect(); split((e.clientX - rect.left - 6) / (rect.width - 12));
};
divider.onlostpointercapture = () => { delete divider.dataset.dragging; };
window.addEventListener('visibilitychange', () => { if (document.hidden) flushViews(); });
window.addEventListener('pagehide', flushViews);
window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });
renderUI(); renderGraph(); connect();
