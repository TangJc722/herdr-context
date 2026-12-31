// tools/kiro-shape.mjs: the report someone runs on a machine with Kiro and sends
// back. It must show structure (tables, field names, numbers) and nothing that
// people wrote, named or logged in with. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../tools/kiro-shape.mjs', import.meta.url));

let DatabaseSync = null;
try {
  DatabaseSync = (await import('node:sqlite')).DatabaseSync;
} catch {}

test('kiro-shape: structure and numbers, never text, login data, history or logs', { skip: !DatabaseSync && 'node:sqlite not available' }, () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-shape-'));
  const local = path.join(t, 'local');
  const homeDir = path.join(t, 'home');
  const kiroData = path.join(local, 'Kiro-Cli');
  fs.mkdirSync(kiroData, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.kiro', 'settings'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.kiro', 'steering'), { recursive: true });
  fs.mkdirSync(path.join(t, 'temp', 'kiro-log'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.kiro', 'settings', 'cli.json'), JSON.stringify({ 'chat.defaultModel': 'claude-sonnet-4.5', 'chat.terminalTitle': true, userName: 'alice' }));
  fs.writeFileSync(path.join(homeDir, '.kiro', 'steering', 'acme-rules.md'), 'acme only');
  fs.writeFileSync(path.join(t, 'temp', 'kiro-log', 'kiro-chat.log'), 'confidential log line');

  const db = new DatabaseSync(path.join(kiroData, 'data.sqlite3'));
  db.exec(`CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE history (id INTEGER PRIMARY KEY, command TEXT, cwd TEXT);
    CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);
    CREATE TABLE conversations_v2 (key TEXT NOT NULL, conversation_id TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (key, conversation_id));`);
  db.prepare('INSERT INTO auth_kv VALUES (?, ?)').run('kirocli:odic:token', 'SECRET_TOKEN_VALUE');
  db.prepare('INSERT INTO history (command, cwd) VALUES (?, ?)').run('rm -rf /secret-cmd', 'C:\\Users\\alice');
  db.prepare('INSERT INTO state VALUES (?, ?)').run('chat.lastModel', Buffer.from('secret-state-value'));
  const folder = 'C:\\Users\\alice\\acme-app';
  const conv = (id, n) => JSON.stringify({
    conversation_id: id,
    title: 'Alice private plan',
    cwd: folder,
    history: Array.from({ length: n }, (_, i) => ({
      user: { content: { Prompt: { prompt: 'confidential roadmap' } }, timestamp: '2026-12-30T08:00:00Z' },
      assistant: { Response: { message_id: 'b1f0c6a2-0d6e-4c43-9a51-3d1f2b7c8e90', content: 'secret answer' } },
      request_metadata: { context_usage_percentage: 12.5 + i, input_tokens: 12345 + i, model_id: 'claude-sonnet-4.5' },
    })),
    tools: { fs_read: { enabled: true } },
    files: { 'C:\\Users\\alice\\acme-app\\plan.md': { tokens: 42 } },
  });
  const now = Date.now();
  db.prepare('INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)').run(folder, '0b7d4c1e-6f2a-4a8e-9c3d-5e1f2a3b4c5d', conv('0b7d4c1e-6f2a-4a8e-9c3d-5e1f2a3b4c5d', 3), now - 7200e3, now - 60e3);
  db.prepare('INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)').run(folder, '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', conv('9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', 1), now - 9000e3, now - 3600e3);
  db.close();

  const r = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    cwd: t,
    env: {
      KIRO_SHAPE_NO_SPAWN: '1', PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot ?? '',
      LOCALAPPDATA: local, APPDATA: path.join(t, 'roaming'), TEMP: path.join(t, 'temp'), TMPDIR: path.join(t, 'temp'),
      USERPROFILE: homeDir, HOME: homeDir, XDG_DATA_HOME: local, XDG_RUNTIME_DIR: path.join(t, 'temp'),
    },
  });
  const outText = r.stdout;
  assert.equal(r.status, 0, r.stderr);

  for (const secret of ['SECRET_TOKEN_VALUE', 'kirocli:odic', 'secret-cmd', 'alice', 'Alice', 'acme', 'confidential', 'roadmap', 'secret answer', 'secret-state-value', 'plan.md', 'private']) {
    assert.ok(!outText.includes(secret), `leaked "${secret}":\n${outText}`);
  }
  // what the report is for
  assert.match(outText, /table conversations_v2 \(2 rows\)/);
  assert.match(outText, /table auth_kv \(1 rows\)[^\n]*\n\s+\(not read: login data or shell history\)/);
  assert.match(outText, /table history \(1 rows\)[^\n]*\n\s+\(not read/);
  assert.match(outText, /keys \(values not read\): chat\.lastModel/);
  assert.match(outText, /key: 1 distinct; rows per key: 2/);
  assert.match(outText, /context_usage_percentage: number 12\.5, 13\.5, 14\.5/);
  assert.match(outText, /input_tokens: number 12345/);
  assert.match(outText, /model_id: text "claude-sonnet-4\.5"/);
  assert.match(outText, /title: text <text 18>/);
  assert.match(outText, /key: text <path C:\\ 3 parts>/);
  assert.match(outText, /Kiro-Cli[\\/]data\.sqlite3\n\s+table/); // Kiro's own file names are shown
  assert.match(outText, /~[\\/]\.kiro[\\/]settings[\\/]cli\.json\n {4}shape: \{/);
  assert.match(outText, /%TEMP%[\\/]kiro-log\//);
  assert.match(outText, /<1 keys that are paths, ids or names>: \{/);
  assert.match(outText, /updated_at: \d+ \(\d+s ago\)/);
  assert.match(outText, /"chat\.defaultModel": text "claude-sonnet-4\.5"|chat\.defaultModel: text "claude-sonnet-4\.5"/);
  assert.match(outText, /userName: text <text 5>/);
  assert.match(outText, /<file>\.md/); // a steering file's name
  assert.match(outText, /kiro-chat\.log\s+\d+ bytes/); // listed, never opened
  assert.equal(fs.readFileSync(path.join(t, 'kiro-shape.txt'), 'utf8'), outText); // the same report, as a file
  fs.rmSync(t, { recursive: true, force: true });
});
