// Fresh Claude limits from Claude Code itself: `claude -p "/usage"`.
// /usage supports non-interactive mode, needs no model call, and lets Claude
// Code use (and renew) its own login. Hardening, after CodexBar's CLI probe:
//   --no-session-persistence   writes no session log
//   --tools ""                 no built-in tools
//   --strict-mcp-config        does not start the user's MCP servers
//   --settings {...}           no hooks, no Remote Control for this process only
//   cwd = a dedicated empty directory (no project CLAUDE.md, no trust prompts)
//
// The report is text. Non-interactive /usage (read from Claude Code 2.1.330's
// own formatter) prints, for a subscription login:
//   You are currently using your subscription to power your Claude Code usage
//
//   Current session: 23% used · resets 3pm (Asia/Shanghai)
//   Current week (all models): 47% used · resets Nov 25, 9am (Asia/Shanghai)
//   Current week (Sonnet only): 8% used · resets ...
//
//   What's contributing to your usage?   ← ignored from here on
// and only session cost lines for an API-key login (verified). The interactive
// panel's layout (title line, then "N% used" / "Resets ..." below, as CodexBar
// describes it) is still accepted.
//
// 2.1.346 puts the time elapsed in between ("26% used · 4h 33m of 5h · resets 4pm",
// "8% used · day 3 of 7 · resets ..."), so anything may stand between the two. It can
// also start with "Warning: this sign-in ends between ... Run claude auth login before
// then": still signed in.
import fs from 'node:fs';
import path from 'node:path';
import { quota, runCommand, stripAnsi, quotaCacheDir } from './common.js';

const ARGS = [
  '-p', '/usage',
  '--no-session-persistence',
  '--tools', '',
  '--strict-mcp-config',
  '--settings', JSON.stringify({ disableAllHooks: true, remoteControlAtStartup: false }),
];

function windowFor(title) {
  const t = title.toLowerCase();
  if (t.includes('session')) return { id: 'five_hour', label: '5h', windowMinutes: 300 };
  const scope = t.match(/\(([^)]+)\)/)?.[1] ?? '';
  if (!scope || /all models/.test(scope)) return { id: 'seven_day', label: 'week', windowMinutes: 10080 };
  const name = scope.replace(/\s*only\s*/, '').trim();
  const pretty = name.charAt(0).toUpperCase() + name.slice(1);
  return { id: `seven_day_${name.replace(/\W+/g, '_')}`, label: `${pretty} week`, windowMinutes: 10080 };
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/**
 * Claude Code prints reset times in the machine's local time zone, e.g.
 * "3pm (Asia/Shanghai)", "2:20am (Asia/Shanghai)", "Nov 22, 2:20am (Asia/Shanghai)".
 * This CLI runs on that machine, so local time is the same zone.
 * @returns {string|null} ISO time, or null when the text isn't recognised
 */
export function parseClaudeReset(text, now = Date.now()) {
  const s = String(text ?? '').replace(/\([^)]*\)/g, '').trim();
  const m = s.match(/^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s*)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!m) return null;
  let hour = Number(m[3]) % 12;
  if (m[5].toLowerCase() === 'pm') hour += 12;
  const minute = Number(m[4] ?? 0);
  const today = new Date(now);
  let d;
  if (m[1]) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month === undefined) return null;
    d = new Date(today.getFullYear(), month, Number(m[2]), hour, minute);
    if (d.getTime() < now - 180 * 864e5) d.setFullYear(d.getFullYear() + 1); // "Jan 2" seen in December
  } else {
    d = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1); // a time already past today means tomorrow
  }
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Parses the /usage text report. Returns windows (possibly empty). */
export function parseClaudeUsage(raw, now = Date.now()) {
  let text = stripAnsi(raw).replace(/\r/g, '\n');
  const cut = text.search(/what'?s contributing/i);
  if (cut !== -1) text = text.slice(0, cut);
  const windows = [];
  let cur = null;
  const flush = () => {
    if (cur && typeof cur.usedPercent === 'number') windows.push(cur);
    cur = null;
  };
  for (const line of text.split('\n')) {
    // `claude -p /usage` (non-interactive, Claude Code 2.1.x) prints one line per limit:
    //   "Current week (all models): 47% used · resets Nov 25, 9am (Asia/Shanghai)"
    // and 2.1.346 adds the elapsed time before "resets": take the two parts we know, skip the rest.
    const one = line.match(/^\s*(Current\s+(?:session|week)(?:\s*\([^)]*\))?)\s*:\s*(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)?(.*)$/i);
    if (one) {
      flush();
      const n = Number(one[2]);
      const reset = one[4].match(/\bresets?\s+([^·•|]+)/i)?.[1].trim();
      windows.push({
        ...windowFor(one[1]),
        usedPercent: /left|remaining/i.test(one[3] || '') ? 100 - n : n,
        resetsAt: reset ? parseClaudeReset(reset, now) : null,
        detail: reset ? `resets ${reset}` : null,
      });
      continue;
    }
    // The interactive panel's layout: a title line, then "N% used" and "Resets ..." below it.
    const head = line.match(/^\s*(Current\s+(?:session|week)[^\n:]*?)\s*$/i);
    if (head) {
      flush();
      cur = { ...windowFor(head[1]), usedPercent: null, resetsAt: null, detail: null };
      continue;
    }
    if (!cur) continue;
    const pct = line.match(/(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)?/i);
    if (pct && cur.usedPercent == null) {
      const n = Number(pct[1]);
      cur.usedPercent = /left|remaining/i.test(pct[2] || '') ? 100 - n : n;
    }
    const reset = line.match(/\bResets?\b\s*(.+)$/i);
    if (reset) {
      cur.detail = `resets ${reset[1].trim()}`;
      cur.resetsAt = parseClaudeReset(reset[1], now);
    }
  }
  flush();
  return windows;
}

export function probeDir(env = process.env) {
  return path.join(quotaCacheDir(env), 'claude-probe');
}

export function claudeCliQuota({ run = runCommand, env = process.env, now = Date.now(), timeoutMs = 30000 } = {}) {
  const cwd = probeDir(env);
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {}
  const r = run('claude', ARGS, { timeoutMs, env, cwd });
  if (r.notFound) return quota('claude', 'claude /usage', { status: 'not_found', message: 'claude CLI not installed' });
  if (r.timedOut) return quota('claude', 'claude /usage', { status: 'error', message: 'claude /usage timed out' });
  const out = `${r.stdout}\n${r.stderr}`;
  const windows = parseClaudeUsage(out, now);
  if (windows.length) {
    return quota('claude', 'claude /usage', { observedAt: new Date(now).toISOString(), windows, message: 'parsed from text; reset times shown as Claude prints them' });
  }
  // limits are there but not readable: say so, rather than blame the login
  if (/^\s*Current\s+(session|week)\b/im.test(out)) {
    return quota('claude', 'claude /usage', { status: 'error', message: '/usage output not recognised (did Claude Code change its format?)' });
  }
  const signedOut = /log ?in|sign ?in|authenticat/i.test(out.replace(/^Warning: this sign-in ends.*$/im, ''));
  return quota('claude', 'claude /usage', {
    status: 'not_found',
    message: signedOut ? 'Claude Code is not signed in' : '/usage showed no plan limits (API-key login, or a plan without limits)',
  });
}
