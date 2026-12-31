import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, stat, rename, unlink, mkdtemp, rmdir } from 'node:fs/promises';
import path from 'node:path';

export const SOURCE_LIMIT = 1024 * 1024;
const SPAN_OUTPUT_LIMIT = 24 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const revisionOf = source => createHash('sha256').update(source).digest('hex');
const escapePart = s => s.replaceAll('~', '~0').replaceAll('/', '~1');
const labelText = s => s.length > 72 ? `${s.slice(0, 71)}…` : s;

export function byteOffsets(source) {
  const offsets = new Map([[0, 0]]);
  for (let byte = 0, utf16 = 0; utf16 < source.length;) {
    const cp = source.codePointAt(utf16);
    byte += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    utf16 += cp < 0x10000 ? 1 : 2;
    offsets.set(byte, utf16);
  }
  return offsets;
}

export function sourceText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > SOURCE_LIMIT || text.includes('\0') || !text.isWellFormed()) {
    throw new Error('Expected Gene source as UTF-8 text (up to 1 MiB, no NUL bytes).');
  }
  return text;
}

export function treeFromSpans(source, spans, kind) {
  const offsets = byteOffsets(source);
  const top = { key: '', label: kind === 'data' ? 'Data' : 'Program', kind: 'Document', start: 0, end: source.length, children: [] };
  const stack = [];
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    while (stack.length && stack.at(-1).depth >= s.depth) stack.pop();
    const parent = stack.at(-1)?.node ?? top;
    const start = offsets.get(s.start), end = offsets.get(s.end);
    if (start === undefined || end === undefined || start > end) throw new Error('Gene reader returned an invalid source range.');
    const raw = source.slice(start, end);
    const node = { kind: s.kind, start, end, children: [] };
    if (s.marker) {
      node.property = s.property;
      node.marker = s.marker;
      node.keyStart = offsets.get(s.keyStart);
      if (node.keyStart === undefined) throw new Error('Gene reader returned an invalid property range.');
    }
    if (s.kind === 'Node' && /^[^\s()[\]{}'`%"]*\/[^\s()[\]{}]+$/u.test(raw)) node.kind = 'Path';
    if (s.kind === 'Node' && /^[`%']/u.test(raw)) node.kind = ({ '`': 'Template', '%': 'Unquote', "'": 'Quote' })[raw[0]];
    parent.children.push(node);
    stack.push({ depth: s.depth, node });
  }

  function finish(parent) {
    parent.children.reverse();
    const counts = new Map();
    parent.children.forEach((node, i) => {
      const raw = source.slice(node.start, node.end);
      const head = node.children.at(-1);
      let label = raw;
      let part = `${i}`;
      if (Object.hasOwn(node, 'property')) {
        label = `${node.marker}${node.property}`;
        part = label;
      } else if (node.kind === 'Node' && head) {
        label = source.slice(head.start, head.end).trim();
        const next = node.children.at(-2);
        if (next?.kind === 'Symbol' && /^(fn|type|macro|class|enum|protocol)$/.test(label)) {
          label += ` ${source.slice(next.start, next.end)}`;
        }
        part = `(${labelText(label)})`;
      } else if (node.kind === 'Template') {
        label = 'template';
        part = `template:${i}`;
      } else if (node.children.length) {
        label = node.kind === 'List' ? '[list]' : `{${node.kind.toLowerCase()}}`;
      }
      const occurrence = counts.get(part) ?? 0;
      counts.set(part, occurrence + 1);
      node.key = `${parent.key}/${escapePart(part.replaceAll('#', '##'))}${occurrence ? `#${occurrence}` : ''}`;
      node.label = labelText(label.replace(/\s+/g, ' '));
      finish(node);
    });
  }
  finish(top);
  return top;
}

export function makeInspector(binary) {
  return function inspect(source, kind) {
    sourceText(source);
    return new Promise((resolve, reject) => {
      const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let size = 0, err = '', overflow = false, timedOut = false;
      const chunks = [];
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 5000);
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > SPAN_OUTPUT_LIMIT) { overflow = true; child.kill(); }
        else chunks.push(chunk);
      });
      child.stderr.setEncoding('utf8').on('data', chunk => { if (err.length < 2048) err += chunk; });
      child.stdin.on('error', () => {}); // result is reported on close
      child.on('error', error => { clearTimeout(timer); reject(new Error(`Cannot start Gene inspector: ${error.message}`)); });
      child.on('close', code => {
        clearTimeout(timer);
        if (overflow || timedOut) return reject(new Error('Gene reader inspection limit exceeded.'));
        if (code === 1) return resolve({ tree: null, diagnostic: err.trim().slice(0, 2048) || 'Invalid Gene source.' });
        if (code !== 0) return reject(new Error('Gene inspector did not complete.'));
        try {
          resolve({ tree: treeFromSpans(source, JSON.parse(Buffer.concat(chunks).toString('utf8')), kind) });
        } catch (error) { reject(error); }
      });
      child.stdin.end(source);
    });
  };
}

export async function identify(file, kind) {
  const canonical = await realpath(file);
  if (!(await stat(canonical)).isFile()) throw new Error(`Not a regular file: ${file}`);
  return { id: revisionOf(`${canonical}\0${kind}`).slice(0, 32), label: path.basename(canonical), path: canonical, kind };
}

export const publicTarget = ({ id, label, kind }) => ({ id, label, kind });

export async function readDocument(target) {
  if (await realpath(target.path) !== target.path) throw new Error('Target location has changed.');
  const handle = await open(target.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > SOURCE_LIMIT) throw new Error('Target must be a regular file up to 1 MiB.');
    const buf = Buffer.allocUnsafe(before.size + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== before.size || !sameStat(before, await handle.stat())) throw new Error('Target changed while reading. Try again.');
    const source = sourceText(decoder.decode(buf.subarray(0, total)));
    return { source, revision: revisionOf(source), stat: before };
  } finally { await handle.close(); }
}

function sameStat(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

export async function saveDocument(target, source, revision, inspect) {
  const base = await readDocument(target);
  if (base.revision !== revision) throw new Error('Save conflict: the target changed on disk. Reopen it before saving.');
  if (!(base.stat.mode & 0o200)) throw new Error('Target is read-only on disk.');
  const parsed = await inspect(sourceText(source), target.kind);
  if (!parsed.tree) throw new Error(parsed.diagnostic);
  if (base.source === source) return { source, revision, ...parsed };
  const dir = await mkdtemp(path.join(path.dirname(target.path), '.gene-visualizer-'));
  const temp = path.join(dir, 'draft');
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(source, 'utf8');
      await handle.chmod(base.stat.mode & 0o777);
      await handle.sync();
    } finally { await handle.close(); }
    const current = await readDocument(target);
    if (current.revision !== revision || !sameStat(base.stat, current.stat)) throw new Error('Save conflict: target changed during save.');
    await rename(temp, target.path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
  return { source, revision: revisionOf(source), ...parsed };
}
