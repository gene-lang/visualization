import * as d3 from 'd3';
import { $, button, clamp, el, show, text } from './model.js';

const CARD = 126, LEVEL = 158, ROW = 49;
const short = (s, len = 14) => s.length > len ? `${s.slice(0, len - 1)}…` : s;
const enterKey = (event, action) => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); action(); }
};

export class Graph {
  constructor(hooks) {
    this.hooks = hooks; this.svg = d3.select('#tree-svg'); this.viewport = d3.select('#tree-viewport');
    this.container = $('graph'); this.mode = '2d'; this.points = new Map();
    this.edges = this.viewport.append('g').attr('aria-hidden', 'true');
    this.cards = this.viewport.append('g');
    this.zoom = d3.zoom().scaleExtent([.2, 3]).extent(() => { const { width, height } = this.size(); return [[0, 0], [width, height]]; }).filter(e => e.type === 'wheel' || (!e.button && !e.target.closest('.tree-card, .tree-disclosure')))
      .on('zoom', e => {
        this.viewport.attr('transform', e.transform); this.updateZoom(e.transform.k);
        if (!this.restoring && e.sourceEvent) { this.hasTransform = true; this.hooks.transform('2d', { x: e.transform.x, y: e.transform.y, k: e.transform.k }); }
      });
    this.svg.call(this.zoom).on('dblclick.zoom', null);
    this.resize = new ResizeObserver(() => {
      if (this.mode === '3d') this.scene?.draw();
      else if (this.points.size && !this.hasTransform) this.fit();
    });
    this.resize.observe(this.container);
    $('zoom-in').onclick = () => this.scale(1.25);
    $('zoom-out').onclick = () => this.scale(.8);
    $('zoom-reset').onclick = () => this.fit(true);
  }
  reset() { this.hasTransform = false; }
  updateZoom(k) { text('zoom-value', `${Math.round(k * 100)}%`); }
  set transform(value) {
    if (!value) return;
    this.hasTransform = true; this.restoring = true;
    this.svg.call(this.zoom.transform, d3.zoomIdentity.translate(value.x, value.y).scale(value.k));
    this.restoring = false;
  }
  saveTransform() {
    const { x, y, k } = d3.zoomTransform(this.svg.node()); this.hooks.transform('2d', { x, y, k });
  }
  size() { return { width: this.container.clientWidth, height: this.container.clientHeight }; }
  fit(remember = false) {
    if (!this.points.size) return;
    const { width, height } = this.size(); if (!width || !height) return;
    const { maxX, minY, maxY } = this.bounds;
    if (this.mode === '3d') {
      const k = clamp(Math.min((width - 38) / (maxX + CARD), (height - 52) / (maxY - minY + ROW), 1), .25, 3);
      this.scene?.setCamera({ x: -maxX * .5, y: (minY + maxY) * .5, k, yaw: .18, pitch: .05 }, remember);
      return;
    }
    const optimal = Math.min((width - 36) / (maxX + CARD + 16), (height - 48) / (maxY - minY + ROW), 1);
    const k = clamp(optimal, remember ? .2 : .62, 3);
    const offset = optimal < .62 && !remember ? 20 : Math.max(14, (width - (maxX + CARD) * k) / 2);
    this.transform = { x: offset, y: height / 2 - k * (minY + maxY) / 2 - 10, k };
    if (!remember) this.hasTransform = false; else this.saveTransform();
  }
  scale(factor) {
    if (this.mode === '3d') { this.scene?.zoom(factor); return; }
    this.svg.call(this.zoom.scaleBy, factor); this.hasTransform = true; this.saveTransform();
  }
  render({ tree, expanded, filtered, restore, selected, focus }) {
    const root = tree && (!filtered || filtered.has(tree.key)) ? d3.hierarchy(tree, n => {
      if (!filtered && !expanded.has(n.key)) return null;
      return filtered ? n.children.filter(c => filtered.has(c.key)) : n.children;
    }) : null;
    show('graph-empty', !root); show('tree-svg', !!root && this.mode === '2d'); show('scene-3d', !!root && this.mode === '3d'); show('graph-controls', !!root);
    if (!root) { this.points.clear(); this.cards.selectAll('*').remove(); this.edges.selectAll('*').remove(); return 0; }
    d3.tree().nodeSize([ROW, LEVEL])(root);
    const nodes = root.descendants(), links = root.links();
    this.points = new Map(nodes.map(n => [n.data.key, n]));
    this.bounds = nodes.reduce((b, n) => ({ maxX: Math.max(b.maxX, n.y), minY: Math.min(b.minY, n.x), maxY: Math.max(b.maxY, n.x) }), { maxX: 0, minY: 0, maxY: 0 });
    const link = d3.linkHorizontal().x(d => d[0]).y(d => d[1]);
    this.edges.selectAll('path').data(links, d => d.target.data.key).join('path').attr('class', 'tree-edge')
      .attr('d', d => link({ source: [d.source.y + CARD + 7, d.source.x], target: [d.target.y, d.target.x] }));
    const cards = this.cards.selectAll('g.tree-node').data(nodes, d => d.data.key).join(
      enter => {
        const outer = enter.append('g').attr('class', 'tree-node entering').style('--i', (_, i) => i);
        outer.on('animationend', function () { this.classList.remove('entering'); });
        const card = outer.append('g').attr('class', 'tree-card').attr('role', 'button').attr('tabindex', 0);
        card.append('rect').attr('class', 'node-box').attr('x', 0).attr('y', -18).attr('width', CARD).attr('height', 36).attr('rx', 7);
        card.append('circle').attr('class', 'node-dot').attr('cx', 10).attr('r', 2.4);
        card.append('text').attr('class', 'node-label').attr('x', 18).attr('y', -1);
        card.append('text').attr('class', 'node-kind').attr('x', 18).attr('y', 11);
        card.append('text').attr('class', 'node-runtime').attr('x', 114).attr('y', 11);
        card.append('text').attr('class', 'node-pin').attr('x', 114).attr('y', -3);
        card.append('title');
        const toggle = outer.append('g').attr('class', 'tree-disclosure').attr('role', 'button').attr('transform', `translate(${CARD + 7},0)`);
        toggle.append('circle').attr('r', 7);
        toggle.append('text').attr('text-anchor', 'middle').attr('dy', '0.33em');
        return outer;
      }
    ).attr('transform', d => `translate(${d.y},${d.x})`);
    cards.select('.tree-card').attr('data-key', d => d.data.key).attr('aria-label', d => `${d.data.label}, ${d.data.kind}`)
      .on('click', (e, d) => { e.stopPropagation(); this.hooks.select(d.data.key); })
      .on('keydown', (e, d) => {
        enterKey(e, () => this.hooks.select(d.data.key));
        if (e.key === 'ArrowRight' && d.data.children.length && !expanded.has(d.data.key)) { e.preventDefault(); this.hooks.toggle(d.data.key); }
        if (e.key === 'ArrowLeft' && expanded.has(d.data.key) && d.data.children.length) { e.preventDefault(); this.hooks.toggle(d.data.key); }
      })
      .on('pointerenter focus', (e, d) => { this.hooks.preview(d.data.key); if (e.type === 'focus') this.reveal(d.data.key); })
      .on('pointerleave blur', () => this.hooks.preview(null));
    cards.select('.node-label').text(d => short(d.data.label));
    cards.select('.node-kind').text(d => short(d.data.kind, 17));
    cards.select('title').text(d => `${d.data.label} · ${d.data.kind}`);
    cards.select('.tree-disclosure').attr('data-expand', d => d.data.key)
      .style('display', d => d.data.children.length && !filtered ? null : 'none')
      .attr('tabindex', d => d.data.children.length && !filtered ? 0 : -1)
      .attr('aria-label', d => `${expanded.has(d.data.key) ? 'Collapse' : 'Expand'} ${d.data.label}`)
      .attr('aria-expanded', d => String(expanded.has(d.data.key)))
      .on('click', (e, d) => { e.stopPropagation(); this.hooks.toggle(d.data.key); })
      .on('keydown', (e, d) => enterKey(e, () => this.hooks.toggle(d.data.key)))
      .on('focus', (_, d) => this.reveal(d.data.key))
      .select('text').text(d => expanded.has(d.data.key) ? '−' : '+');
    if (restore) this.transform = restore;
    else if (!this.hasTransform && this.mode === '2d') this.fit();
    if (this.mode === '3d') this.scene?.layout(nodes, links);
    if (focus) this.reveal(selected);
    return nodes.length;
  }
  paint({ selected, preview, pins, runtimeKey, runtimeKind }) {
    this.cards.selectAll('.tree-card').attr('data-selected', d => String(d.data.key === selected)).attr('aria-pressed', d => String(d.data.key === selected))
      .attr('data-preview', d => String(d.data.key === preview)).attr('data-execution', d => d.data.key === runtimeKey ? runtimeKind : null);
    this.cards.selectAll('.node-runtime').text(d => d.data.key === runtimeKey ? (runtimeKind === 'history' ? '↶' : '▶') : '');
    this.cards.selectAll('.node-pin').text(d => pins.has(d.data.key) ? '◇' : '');
    if (this.mode === '3d') this.scene?.paint({ selected, preview, pins, runtimeKey, runtimeKind });
  }
  reveal(key) {
    const node = this.points.get(key); if (!node) return;
    if (this.mode === '3d') { this.scene?.reveal(key); return; }
    const { x, y, k } = d3.zoomTransform(this.svg.node()), { width, height } = this.size();
    if (!width || !height) return;
    const left = x + k * node.y, right = left + CARD * k, top = y + k * node.x - 18 * k, bottom = top + 36 * k;
    const dx = left < 10 ? 18 - left : right > width - 10 ? Math.max(10 - left, width - 18 - right) : 0;
    const dy = top < 10 ? 18 - top : bottom > height - 37 ? height - 42 - bottom : 0;
    if (dx || dy) { this.transform = { x: x + dx, y: y + dy, k }; this.saveTransform(); }
  }
  async setMode(mode, camera, stillCurrent = () => true) {
    if (mode === '3d' && !this.scene) {
      const THREE = await import('three');
      if (stillCurrent() && !this.scene) this.scene = new DepthScene(THREE, this.hooks, k => this.updateZoom(k));
    }
    if (!stillCurrent()) return;
    this.mode = mode;
    if (mode === '3d') {
      if (camera) this.scene.setCamera(camera);
      else this.fit();
    } else this.updateZoom(d3.zoomTransform(this.svg.node()).k);
  }
}

class DepthScene {
  constructor(T, hooks, onZoom) {
    this.T = T; this.hooks = hooks; this.onZoom = onZoom; this.host = $('scene-3d'); this.labels = el('div', null, 'scene-labels');
    this.renderer = new T.WebGLRenderer({ alpha: true, antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); this.renderer.domElement.setAttribute('aria-hidden', 'true');
    this.host.append(this.renderer.domElement, this.labels);
    this.scene = new T.Scene(); this.group = new T.Group(); this.scene.add(this.group);
    this.camera = new T.OrthographicCamera(-1, 1, 1, -1, .1, 6000); this.camera.position.z = 2600;
    this.state = { x: 0, y: 0, k: 1, yaw: .18, pitch: .05 }; this.buttons = new Map(); this.coords = new Map();
    this.host.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button')) return;
      this.host.setPointerCapture(e.pointerId); this.drag = { x: e.clientX, y: e.clientY };
    });
    this.host.addEventListener('pointermove', e => {
      if (!this.drag) return;
      const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
      this.drag = { x: e.clientX, y: e.clientY };
      if (e.shiftKey) {
        this.state.yaw = clamp(this.state.yaw + dx / 130, -1.3, 1.3);
        this.state.pitch = clamp(this.state.pitch + dy / 130, -.9, .9);
      } else { this.state.x += dx / this.state.k; this.state.y -= dy / this.state.k; }
      this.draw();
    });
    this.host.addEventListener('lostpointercapture', () => { if (this.drag) this.save(); this.drag = null; });
    this.host.addEventListener('wheel', e => { e.preventDefault(); this.zoom(Math.exp(clamp(-e.deltaY * .0017, -.5, .5))); }, { passive: false });
  }
  save() { this.hooks.transform('3d', { ...this.state }); }
  setCamera(camera, remember = false) { this.state = { ...camera }; this.draw(); if (remember) this.save(); }
  zoom(factor) { this.state.k = clamp(this.state.k * factor, .25, 3); this.draw(); this.save(); }
  layout(nodes, links) {
    const T = this.T;
    for (const obj of [...this.group.children]) { obj.geometry?.dispose(); obj.material?.dispose(); this.group.remove(obj); }
    const keep = new Set(nodes.map(n => n.data.key));
    for (const [key, label] of this.buttons) if (!keep.has(key)) { label.remove(); this.buttons.delete(key); }
    this.coords = new Map(nodes.map(n => [n.data.key, new T.Vector3(n.y, -n.x, -n.depth * 46)]));
    const vertices = links.flatMap(l => [this.coords.get(l.source.data.key), this.coords.get(l.target.data.key)]);
    this.group.add(new T.LineSegments(new T.BufferGeometry().setFromPoints(vertices), new T.LineBasicMaterial({ color: 0x65859f, transparent: true, opacity: .75 })));
    this.group.add(new T.Points(new T.BufferGeometry().setFromPoints([...this.coords.values()]), new T.PointsMaterial({ color: 0x91b8ce, size: 5, sizeAttenuation: false })));
    for (const n of nodes) {
      const { key, label, kind, children } = n.data;
      let b = this.buttons.get(key);
      if (!b) {
        b = button('', () => this.hooks.select(key), 'scene-node'); b.dataset.key = key;
        b.onpointerenter = b.onfocus = () => this.hooks.preview(key);
        b.onpointerleave = b.onblur = () => this.hooks.preview(null);
        b.onkeydown = e => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); this.hooks.toggle(key, e.key === 'ArrowRight'); } };
        b.ondblclick = () => this.hooks.toggle(key);
        this.labels.append(b); this.buttons.set(key, b);
      }
      b.dataset.label = short(label, 16); b.title = `${label} · ${kind}${children.length ? ' · Double-click to expand/collapse' : ''}`;
      b.setAttribute('aria-label', `${label}, ${kind}${children.length ? ', use arrow keys to expand or collapse' : ''}`);
    }
    this.draw();
  }
  paint({ selected, preview, pins, runtimeKey, runtimeKind }) {
    for (const [key, b] of this.buttons) {
      b.dataset.selected = String(key === selected); b.dataset.preview = String(key === preview);
      b.dataset.execution = key === runtimeKey ? runtimeKind : '';
      b.setAttribute('aria-pressed', String(key === selected));
      const label = `${b.dataset.label}${pins.has(key) ? ' ◇' : ''}${key === runtimeKey ? (runtimeKind === 'history' ? ' ↶' : ' ▶') : ''}`;
      if (b.textContent !== label) b.textContent = label;
    }
  }
  reveal(key) {
    const b = this.buttons.get(key), coords = this.coords.get(key);
    if (!b || !coords) return;
    const x = parseFloat(b.style.left), y = parseFloat(b.style.top), w = this.host.clientWidth, h = this.host.clientHeight;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 48 || y < 22 || x > w - 48 || y > h - 32) {
      this.group.updateMatrixWorld(true);
      const translated = coords.clone().applyMatrix4(this.group.matrixWorld);
      this.state.x -= translated.x; this.state.y -= translated.y; this.draw(); this.save();
    }
  }
  draw() {
    const w = this.host.clientWidth, h = this.host.clientHeight; if (!w || !h) return;
    const { x, y, k, yaw, pitch } = this.state;
    if (w !== this.w || h !== this.h) { this.renderer.setSize(w, h, false); this.w = w; this.h = h; }
    this.group.rotation.set(pitch, yaw, 0); this.group.position.set(x, y, 0); this.group.updateMatrixWorld(true);
    this.camera.left = -w / 2; this.camera.right = w / 2; this.camera.top = h / 2; this.camera.bottom = -h / 2; this.camera.zoom = k; this.camera.updateProjectionMatrix();
    this.renderer.render(this.scene, this.camera);
    for (const [key, coords] of this.coords) {
      const p = coords.clone().applyMatrix4(this.group.matrixWorld).project(this.camera), b = this.buttons.get(key);
      b.style.left = `${(p.x + 1) * w / 2}px`; b.style.top = `${(1 - p.y) * h / 2}px`;
      b.hidden = p.x < -.95 || p.x > .95 || p.y < -.91 || p.y > .91 || Math.abs(p.z) > 1;
      b.style.zIndex = String(Math.round((1 - p.z) * 10) + 1);
    }
    this.onZoom(k);
  }
}
