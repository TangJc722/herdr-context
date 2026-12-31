#!/usr/bin/env node
// Kiro CLI on this computer, as structure only: which files it keeps, the
// tables and fields of its databases, field names, types and numbers.
// Every piece of text (titles, messages, paths, names) is replaced by its
// shape, e.g. <text 42> or <path C:\ 5 parts>. Login tables (auth_kv, ...)
// and the shell history table are never read, only counted. Log files are
// listed, never opened.
//
// Used to add Kiro to herdr-context without a Kiro login on the dev machine.
// Run it in a Herdr terminal while a Kiro session is open in another one
// (two Kiro sessions in one folder is even better):
//   node kiro-shape.mjs
// It prints the report and saves it as kiro-shape.txt in the current folder.
// Read it before sending it on.
//
// Extra folders to scan can be given as arguments.
// KIRO_SHAPE_NO_SPAWN=1 skips running kiro-cli, hc and tasklist (tests).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const out = [];
const say = (s = '') => out.push(s);
const NO_SPAWN = process.env.KIRO_SHAPE_NO_SPAWN === '1';
const NOW = Date.now();
const WIN = process.platform === 'win32';

// ---------- redaction ----------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const PATHLIKE = /^([a-zA-Z]:[\\/]|\\\\|\/[^\s/]|~[\\/]|file:)/;
// keys whose values are people's words or names: never shown, even when short
const CONTENT_KEY = /title|name|content|text|prompt|summary|message|path|cwd|dir|file|query|command|desc|url|uri|user|email|account|arn|profile|org|token|secret|key|arg|input|output|body|label|tag|note|branch|repo|host/i;
// short single words (model ids, roles, enum values, tool names) under other keys
const SAFE_WORD = /^[A-Za-z][A-Za-z0-9_.:-]{0,39}$/;
// login data and the shell's command history: counted, never read
const DENY_TABLE = /auth|token|cred|secret|password|history|keychain|keyring/i;
const CONV_TABLE = /conversation|session|chat|message|transcript|thread/i;
// folders whose file names people choose
const USER_NAMED = /^(steering|prompts?|skills?|agents?|powers?|knowledge|kb|specs?|hooks?|todos?)$/i;
const KNOWN_DIR = /^(settings|sessions?|logs?|cache|run-receipts|conversations?|chats?|data|bin|tmp|temp|mcp|cli|checkpoints?|snapshots?|backups?|state|telemetry|plugins?|extensions?|models?|workspaces?|projects?|history|presence|locks?|\.?[a-z]+-?lock)$/i;

function pathShape(s) {
  if (s.startsWith('file:')) return `<file-uri ${s.replace(/^file:\/*/, '').split('/').filter(Boolean).length} parts>`;
  const sep = s.includes('\\') ? '\\' : '/';
  const root = /^[a-zA-Z]:/.test(s) ? s.slice(0, 2) : s.startsWith('\\\\') ? '\\\\' : s.startsWith('~') ? '~' : '';
  const segs = s.split(/[\\/]+/).filter(Boolean);
  const n = segs.length - (root && root !== '\\\\' ? 1 : 0);
  const notes = [];
  if (/[\\/]$/.test(s)) notes.push('trailing sep');
  if (/^[a-z]:/.test(s)) notes.push('lowercase drive');
  if (/^\\\\\?\\/.test(s)) notes.push('verbatim \\\\?\\');
  return `<path ${root}${sep} ${n} parts${notes.length ? ', ' + notes.join(', ') : ''}>`;
}

function textShape(s, key = '') {
  if (UUID.test(s)) return '<uuid>';
  if (/^sess_[\w-]+$/.test(s)) return '<sess_id>';
  if (ISO.test(s) && s.length <= 40) return '<time>';
  if (/^\d+$/.test(s) && s.length <= 20) return `<digits ${s.length}>`;
  if (PATHLIKE.test(s) && !s.includes('\n') && s.length < 1000) return pathShape(s);
  if (SAFE_WORD.test(s) && !CONTENT_KEY.test(key)) return JSON.stringify(s);
  return `<text ${s.length}>`;
}

/** A terminal title with every word replaced by its length, glyphs and separators kept. */
function titleShape(t) {
  return String(t ?? '').replace(/[\p{L}\p{N}_]+/gu, (w) => (/^(kiro|cli|kiro-cli)$/i.test(w) ? w : `<w${w.length}>`));
}

const plainKey = (k) => /^[A-Za-z_$][\w$.-]{0,40}$/.test(k) && !PATHLIKE.test(k) && !UUID.test(k)
  && !/\.(md|txt|js|ts|tsx|json|py|rs|go|java|ya?ml|toml|sh|ps1|html|css)$/i.test(k);

function nameShape(name, isDir, parentUserNamed) {
  const ext = isDir ? '' : path.extname(name);
  const base = isDir ? name : name.slice(0, name.length - ext.length);
  if (UUID.test(base)) return `<uuid>${ext}`;
  if (/^\d+$/.test(base)) return `<digits ${base.length}>${ext}`;
  if (parentUserNamed) return `<${isDir ? 'dir' : 'file'}>${ext}`;
  if (isDir) return KNOWN_DIR.test(name) || USER_NAMED.test(name) ? name : '<dir>';
  return /^\.?[a-z][a-z0-9_-]{0,30}$/.test(base) ? name : `<file>${ext}`;
}

// ---------- shapes of JSON values ----------

const cap = (set, n = 4) => {
  const a = [...set];
  return { set: new Set(a.slice(0, n)), more: a.length > n };
};

function shapeOf(v, key = '', depth = 0) {
  if (v === null || v === undefined) return { t: 'null' };
  if (typeof v === 'boolean') return { t: 'bool', ex: new Set([String(v)]), more: false };
  if (typeof v === 'number' || typeof v === 'bigint') return { t: 'num', ex: new Set([Number(v)]), more: false };
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.length >= 2 && /^[[{]/.test(s) && depth < 14) {
      try {
        return { t: 'json', inner: shapeOf(JSON.parse(s), key, depth + 1) };
      } catch {}
    }
    return { t: 'str', ex: new Set([textShape(v, key)]), more: false };
  }
  if (depth >= 14) return { t: 'deep' };
  if (Array.isArray(v)) {
    const pick = v.length <= 8 ? v : [...v.slice(0, 4), ...v.slice(-4)];
    let item = null;
    for (const x of pick) item = merge(item, shapeOf(x, key, depth + 1));
    return { t: 'arr', n: new Set([v.length]), nmore: false, item };
  }
  if (typeof v === 'object') {
    const keys = new Map();
    let odd = 0;
    let oddShape = null;
    for (const [k, x] of Object.entries(v)) {
      if (plainKey(k)) keys.set(k, { s: shapeOf(x, k, depth + 1), c: 1 });
      else {
        odd++;
        oddShape = merge(oddShape, shapeOf(x, '', depth + 1));
      }
    }
    return { t: 'obj', keys, odd, oddShape, seen: 1 };
  }
  return { t: typeof v };
}

function merge(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.t !== b.t || a.t === 'mix') {
    const list = a.t === 'mix' ? [...a.list] : [a];
    for (const y of b.t === 'mix' ? b.list : [b]) {
      const i = list.findIndex((x) => x.t === y.t);
      if (i === -1) list.push(y);
      else list[i] = merge(list[i], y);
    }
    return list.length === 1 ? list[0] : { t: 'mix', list };
  }
  switch (a.t) {
    case 'num':
    case 'bool':
    case 'str': {
      const c = cap(new Set([...a.ex, ...b.ex]));
      return { t: a.t, ex: c.set, more: a.more || b.more || c.more };
    }
    case 'arr': {
      const c = cap(new Set([...a.n, ...b.n]));
      return { t: 'arr', n: c.set, nmore: a.nmore || b.nmore || c.more, item: merge(a.item, b.item) };
    }
    case 'json':
      return { t: 'json', inner: merge(a.inner, b.inner) };
    case 'obj': {
      const keys = new Map([...a.keys].map(([k, e]) => [k, { ...e }]));
      for (const [k, e] of b.keys) {
        const h = keys.get(k);
        keys.set(k, h ? { s: merge(h.s, e.s), c: h.c + e.c } : { ...e });
      }
      return { t: 'obj', keys, odd: a.odd + b.odd, oddShape: merge(a.oddShape, b.oddShape), seen: a.seen + b.seen };
    }
    default:
      return a;
  }
}

const list = (set, more, sep = ', ') => [...set].join(sep) + (more ? sep + '…' : '');

function render(s, ind = '') {
  const pad = ind + '  ';
  switch (s?.t) {
    case 'null':
      return ['null'];
    case 'deep':
      return ['… (too deep)'];
    case 'num':
      return [`number ${list(s.ex, s.more)}`];
    case 'bool':
      return [`bool ${list(s.ex, s.more)}`];
    case 'str':
      return [`text ${list(s.ex, s.more, ' | ')}`];
    case 'json': {
      const r = render(s.inner, ind);
      return [`JSON text ${r[0]}`, ...r.slice(1)];
    }
    case 'arr': {
      if (!s.item) return [`[${list(s.n, s.nmore, '/')}]`];
      const r = render(s.item, ind);
      return [`[${list(s.n, s.nmore, '/')}] of ${r[0]}`, ...r.slice(1)];
    }
    case 'obj': {
      const lines = ['{'];
      let shown = 0;
      for (const [k, { s: v, c }] of s.keys) {
        if (++shown > 80) {
          lines.push(`${pad}(+${s.keys.size - 80} more keys)`);
          break;
        }
        const r = render(v, pad);
        lines.push(`${pad}${k}${c < s.seen ? ` (in ${c} of ${s.seen})` : ''}: ${r[0]}`, ...r.slice(1));
      }
      if (s.odd) {
        const r = render(s.oddShape, pad);
        lines.push(`${pad}<${s.odd} keys that are paths, ids or names>: ${r[0]}`, ...r.slice(1));
      }
      lines.push(`${ind}}`);
      return lines.length === 2 ? ['{}'] : lines;
    }
    case 'mix': {
      const lines = ['one of:'];
      for (const x of s.list) {
        const r = render(x, pad);
        lines.push(`${pad}- ${r[0]}`, ...r.slice(1));
      }
      return lines;
    }
    default:
      return [String(s?.t ?? '?')];
  }
}

const showShape = (label, shape, ind) => {
  const r = render(shape, ind);
  say(`${ind}${label}: ${r[0]}`);
  for (const l of r.slice(1)) say(l);
};

function age(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '?';
  if (ms < 1e12) ms *= 1000; // seconds
  const d = (NOW - ms) / 1000;
  if (d < 0) return 'in the future';
  if (d < 120) return `${Math.round(d)}s ago`;
  if (d < 7200) return `${Math.round(d / 60)}m ago`;
  if (d < 172800) return `${Math.round(d / 3600)}h ago`;
  return `${Math.round(d / 86400)}d ago`;
}

// ---------- where Kiro lives ----------

const home = os.homedir();
const env = process.env;

/** A path under a known root (%LOCALAPPDATA%, ~, ...), each part shown or shaped as in the folder listing. */
function underKnown(p, isDir = false) {
  const roots = [['%LOCALAPPDATA%', env.LOCALAPPDATA], ['%APPDATA%', env.APPDATA], ['%ProgramFiles%', env.ProgramFiles], ['%TEMP%', env.TEMP || env.TMPDIR], ['~', home]];
  for (const [name, r] of roots) {
    if (!r) continue;
    const rel = path.relative(r, p);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const parts = rel.split(/[\\/]/);
      let userNamed = false;
      const shown = parts.map((x, i) => {
        const dir = isDir || i < parts.length - 1;
        const s = /^(\.kiro|kiro-cli|kiro|kiro-log|\.local|share|Library|Application Support|kiro-cli\.exe)$/i.test(x) ? x : nameShape(x, dir, userNamed);
        userNamed ||= USER_NAMED.test(x);
        return s;
      });
      return [name, ...shown].join(path.sep);
    }
  }
  return pathShape(p);
}

function findKiro() {
  const exe = WIN ? 'kiro-cli.exe' : 'kiro-cli';
  const cands = (env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, exe));
  if (WIN) {
    if (env.LOCALAPPDATA) cands.push(path.join(env.LOCALAPPDATA, 'Kiro-Cli', exe));
    if (env.ProgramFiles) cands.push(path.join(env.ProgramFiles, 'Kiro-Cli', exe));
  } else {
    cands.push(path.join(home, '.local', 'bin', exe), '/usr/local/bin/kiro-cli', '/opt/homebrew/bin/kiro-cli', '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli');
  }
  const seen = new Set();
  return cands.filter((f) => {
    const k = f.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    try {
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  });
}

function scanRoots() {
  const r = [];
  if (WIN) {
    for (const base of [env.LOCALAPPDATA, env.APPDATA]) if (base) r.push(path.join(base, 'Kiro-Cli'), path.join(base, 'kiro'));
    if (env.TEMP) r.push(path.join(env.TEMP, 'kiro-log'));
  } else if (process.platform === 'darwin') {
    r.push(path.join(home, 'Library', 'Application Support', 'kiro-cli'), path.join(env.TMPDIR || '/tmp', 'kiro-log'));
  } else {
    r.push(path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'kiro-cli'), path.join(env.XDG_RUNTIME_DIR || '/tmp', 'kiro-log'), '/tmp/kiro-log');
  }
  r.push(path.join(home, '.kiro'));
  if (env.KIRO_HOME) r.push(path.resolve(env.KIRO_HOME));
  r.push(...process.argv.slice(2).map((p) => path.resolve(p)));
  const seen = new Set();
  return r.filter((p) => {
    const k = (WIN ? p.toLowerCase() : p);
    if (seen.has(k)) return false;
    seen.add(k);
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  });
}

// ---------- files ----------

const dbFiles = [];
const jsonFiles = [];

function tree(dir, depth, ind, userNamed) {
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    say(`${ind}(cannot list: ${e.code})`);
    return;
  }
  const withStat = ents.map((d) => {
    const p = path.join(dir, d.name);
    let st = null;
    try {
      st = fs.statSync(p);
    } catch {}
    return { d, p, st };
  }).sort((a, b) => (b.st?.mtimeMs ?? 0) - (a.st?.mtimeMs ?? 0));
  const SHOW = 40;
  for (const { d, p, st } of withStat.slice(0, SHOW)) {
    const isDir = d.isDirectory();
    const shown = nameShape(d.name, isDir, userNamed);
    if (isDir) {
      say(`${ind}${shown}/  (${age(st?.mtimeMs)})`);
      if (depth > 0) tree(p, depth - 1, ind + '  ', userNamed || USER_NAMED.test(d.name));
      else say(`${ind}  …`);
      continue;
    }
    say(`${ind}${shown}  ${st?.size ?? '?'} bytes, ${age(st?.mtimeMs)}`);
    const ext = path.extname(d.name).toLowerCase();
    if (userNamed || /\.(log|txt|md)$/i.test(ext) || /log/i.test(path.basename(dir))) continue; // never opened
    if (/^\.(sqlite3?|db)$/.test(ext)) dbFiles.push(p);
    else if ((ext === '.json' || ext === '.jsonl' || ext === '') && st && st.size > 0 && st.size < 20e6) jsonFiles.push(p);
  }
  if (withStat.length > SHOW) say(`${ind}(+${withStat.length - SHOW} more, older)`);
}

function jsonReport(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  let shape = null;
  let lines = 0;
  try {
    shape = shapeOf(JSON.parse(text));
  } catch {
    const ls = text.split('\n').filter((l) => l.trim());
    lines = ls.length;
    const pick = ls.length <= 8 ? ls : [...ls.slice(0, 4), ...ls.slice(-4)];
    for (const l of pick) {
      try {
        shape = merge(shape, shapeOf(JSON.parse(l)));
      } catch {}
    }
  }
  if (!shape) return; // not JSON: nothing shown
  say(`  ${underKnown(file)}${lines ? ` (JSON lines: ${lines})` : ''}`);
  showShape('shape', shape, '    ');
  if (/session|conversation|chat/i.test(file)) records.push({ label: underKnown(file), value: JSON.parse(lines ? '[]' : text), folder: null, id: null, updated: fs.statSync(file).mtimeMs });
}

// conversation records for the title test: {label, folder, id, value, updated}
const records = [];

async function sqlite() {
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } catch {
    return null;
  }
}

function cell(v) {
  if (v instanceof Uint8Array) {
    const s = Buffer.from(v).toString('utf8');
    return /^\s*[[{]/.test(s) ? s : { blob: v.length };
  }
  return v;
}

function showCell(col, v, ind) {
  v = cell(v);
  if (v && typeof v === 'object' && 'blob' in v) return say(`${ind}${col}: <blob ${v.blob} bytes>`);
  if (typeof v === 'number' || typeof v === 'bigint') {
    const n = Number(v);
    return say(`${ind}${col}: ${n}${/(_at|time|ts)$/i.test(col) && n > 1e9 ? ` (${age(n)})` : ''}`);
  }
  if (v === null) return say(`${ind}${col}: null`);
  showShape(col, shapeOf(String(v), col), ind);
}

async function dbReport(file, DatabaseSync) {
  say(`  ${underKnown(file)}`);
  if (!DatabaseSync) return say('    (not read: node:sqlite needs Node 22.5 or later)');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (e) {
    return say(`    (cannot open: ${e.message})`);
  }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    for (const t of tables) {
      const q = `"${t.replace(/"/g, '""')}"`;
      const cols = db.prepare(`PRAGMA table_info(${q})`).all();
      let n = '?';
      try {
        n = db.prepare(`SELECT count(*) AS n FROM ${q}`).get().n;
      } catch {}
      say(`    table ${t} (${n} rows): ${cols.map((c) => `${c.name} ${c.type}`.trim()).join(', ')}`);
      if (DENY_TABLE.test(t)) {
        say('      (not read: login data or shell history)');
        continue;
      }
      if (!n) continue;
      const names = cols.map((c) => c.name);
      if (t === 'state' && names.includes('key')) {
        const keys = db.prepare(`SELECT key FROM ${q}`).all().map((r) => (plainKey(String(r.key)) ? String(r.key) : textShape(String(r.key))));
        say(`      keys (values not read): ${keys.join(', ')}`);
        continue;
      }
      const order = names.includes('updated_at') ? 'updated_at' : names.includes('created_at') ? 'created_at' : 'rowid';
      const conv = CONV_TABLE.test(t);
      const folderCol = ['key', 'cwd', 'directory', 'workspace', 'path'].find((c) => names.includes(c));
      const idCol = ['conversation_id', 'session_id', 'id'].find((c) => names.includes(c));
      if (conv && folderCol) {
        const g = db.prepare(`SELECT ${folderCol} AS f, count(*) AS n FROM ${q} GROUP BY ${folderCol} ORDER BY n DESC`).all();
        say(`      ${folderCol}: ${g.length} distinct; rows per ${folderCol}: ${g.slice(0, 20).map((r) => r.n).join(', ')}${g.length > 20 ? ', …' : ''}`);
      }
      const rows = db.prepare(`SELECT * FROM ${q} ORDER BY ${order} DESC LIMIT ${conv ? 3 : 2}`).all();
      rows.forEach((r, i) => {
        say(`      newest row ${i + 1}:`);
        for (const c of names) showCell(c, r[c], '        ');
      });
      if (conv) {
        for (const r of db.prepare(`SELECT * FROM ${q} ORDER BY ${order} DESC LIMIT 200`).all()) {
          let value = null;
          for (const c of names) {
            const v = cell(r[c]);
            if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
              try {
                value = JSON.parse(v);
                break;
              } catch {}
            }
          }
          records.push({ label: `${t} row`, folder: folderCol ? String(r[folderCol]) : null, id: idCol ? String(r[idCol]) : null, value, updated: Number(r[order]) || null });
        }
      }
    }
  } catch (e) {
    say(`    (error: ${e.message})`);
  } finally {
    try {
      db.close();
    } catch {}
  }
}

// ---------- Herdr terminals running Kiro ----------

function run(cmd, args) {
  if (NO_SPAWN) return null;
  for (const shell of [false, true]) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000, shell, windowsHide: true });
    if (!r.error && r.status === 0) return r.stdout;
  }
  return null;
}

const normFolder = (p) => {
  if (!p) return null;
  let s = String(p).replace(/^[\\/]{2}\?[\\/]/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
};
const relation = (a, b) => {
  const x = normFolder(a);
  const y = normFolder(b);
  if (!x || !y) return null;
  if (x === y) return 'same';
  if (x.startsWith(y + '/') || y.startsWith(x + '/')) return 'near';
  return null;
};

function strings(v, at, outList, depth = 0) {
  if (outList.length > 50000 || depth > 14) return;
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^[[{]/.test(s)) {
      try {
        return strings(JSON.parse(s), at + '(json)', outList, depth + 1);
      } catch {}
    }
    outList.push([at, v]);
  } else if (Array.isArray(v)) v.forEach((x) => strings(x, at + '[]', outList, depth + 1));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) strings(x, at + '.' + (plainKey(k) ? k : '<key>'), outList, depth + 1);
}

function titleTest(title, cwd) {
  const tl = String(title ?? '').toLowerCase();
  if (!tl.trim()) return say('      title is empty');
  const mine = records.filter((r) => !r.folder || relation(r.folder, cwd)).sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0)).slice(0, 12);
  if (!mine.length) return say('      no conversation record for this folder');
  mine.forEach((r, i) => {
    const hits = new Set();
    const ss = [];
    strings(r.value, 'value', ss);
    for (const [at, s] of ss) if (s.trim().length >= 3 && s.length <= 300 && !PATHLIKE.test(s) && tl.includes(s.trim().toLowerCase())) hits.add(at);
    const id = r.id ?? '';
    const idHit = id && (tl.includes(id.toLowerCase()) ? 'whole id' : tl.includes(id.slice(0, 8).toLowerCase()) ? 'first 8 chars of id' : null);
    const base = r.folder ? normFolder(r.folder).split('/').pop() : null;
    say(`      ${r.label} ${i + 1} (${r.folder ? relation(r.folder, cwd) + ' folder' : 'file'}, updated ${age(r.updated)}): title contains ${[...hits].slice(0, 8).join(', ') || 'no field value'}; id in title: ${idHit || 'no'}; folder name in title: ${base && base.length >= 3 && tl.includes(base) ? 'yes' : 'no'}`);
  });
}

function herdr() {
  say('## Herdr');
  if (NO_SPAWN) return say('(skipped)');
  const raw = run('hc', ['ls', '--json']);
  if (!raw) return say('hc not found or failed: run this inside a Herdr terminal to include the Kiro panes');
  let terms = [];
  try {
    terms = JSON.parse(raw).terminals ?? [];
  } catch {
    return say('hc ls: unexpected output');
  }
  const agents = [...new Set(terms.map((t) => String(t.agent ?? '')))].map((a) => (PATHLIKE.test(a) ? path.basename(a) : a));
  say(`agents Herdr reports: ${agents.join(', ') || 'none'}`);
  const kiro = terms.filter((t) => /kiro/i.test(String(t.agent ?? '')));
  if (!kiro.length) return say('no terminal with a Kiro agent: open a Kiro session in Herdr and run this again');
  for (const t of kiro) {
    let g = {};
    try {
      g = JSON.parse(run('hc', ['get', t.address, '--json']) ?? '{}');
    } catch {}
    say(`- ${t.address}: agent ${JSON.stringify(t.agent)}, state ${t.state}, status ${JSON.stringify(t.status ?? g.status ?? null)}, turn ${t.turn ?? '?'}`);
    say(`    title: ${titleShape(g.title ?? '')}`);
    say(`    cwd: ${pathShape(String(t.cwd ?? g.cwd ?? ''))}`);
    const fg = g.foreground ?? {};
    say(`    foreground: ${fg.name ?? '?'} pid ${fg.pid ?? '?'}; argv: ${(fg.argv ?? []).slice(1).map((a) => textShape(String(a), /^-/.test(a) ? '' : 'arg')).join(' ') || '(none)'}`);
    say(`    terminal pid ${g.pid ?? '?'}; status app ${JSON.stringify(g.status?.app ?? null)}`);
    titleTest(g.title, t.cwd ?? g.cwd);
  }
}

function processes() {
  say('## Kiro processes');
  if (NO_SPAWN) return say('(skipped)');
  const raw = WIN ? run('tasklist', ['/FO', 'CSV', '/NH']) : run('ps', ['-eo', 'pid,ppid,comm']);
  if (!raw) return say('(process list not available)');
  const rows = raw.split('\n').filter((l) => /kiro/i.test(l)).map((l) => (WIN ? l.split('","').slice(0, 2).join(' pid ').replace(/"/g, '') : l.trim().replace(/\s+\S*\/(?=[^/]*$)/, ' ')));
  say(rows.length ? rows.join('\n') : 'none running');
}

// ---------- report ----------

async function main() {
  say('# Kiro CLI shape report (structure only: text is replaced by its length; login data and shell history are not read)');
  say(`${new Date(NOW).toISOString()} · ${process.platform} ${os.release()} · node ${process.version}`);
  say();
  say('## kiro-cli');
  const bins = findKiro();
  if (!bins.length) say('kiro-cli not found');
  for (const b of bins) {
    const v = run(b, ['--version']);
    say(`${underKnown(b)}: ${v ? (v.match(/kiro-cli\s+[\w.-]+/i)?.[0] ?? '<version not recognised>') : NO_SPAWN ? '(not run)' : '(did not run)'}`);
  }
  say();
  say('## folders');
  const roots = scanRoots();
  if (!roots.length) say('no Kiro folder found');
  for (const r of roots) {
    say(`${underKnown(r, true)}/`);
    tree(r, 4, '  ', false);
  }
  say();
  say('## databases');
  const DatabaseSync = await sqlite();
  for (const f of dbFiles) await dbReport(f, DatabaseSync);
  if (!dbFiles.length) say('none');
  say();
  say('## JSON files');
  for (const f of jsonFiles) jsonReport(f);
  if (!jsonFiles.length) say('none');
  say();
  processes();
  say();
  herdr();
  say();
  say('— end —');
  const text = out.join('\n') + '\n';
  process.stdout.write(text);
  // also as a UTF-8 file: PowerShell's ">" may write UTF-16
  const file = path.resolve('kiro-shape.txt');
  try {
    fs.writeFileSync(file, text);
    process.stderr.write(`\nsaved to ${file}\n`);
  } catch (e) {
    process.stderr.write(`\nnot saved (${e.code}): copy the text above instead\n`);
  }
}

main().catch((e) => {
  process.stdout.write(out.join('\n') + `\n(stopped: ${e.message})\n`);
  process.exitCode = 1;
});
