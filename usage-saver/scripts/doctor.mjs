#!/usr/bin/env node
// /usage-saver:doctor (B8, PLAN §9 R5): self-test and health in one table, no model call, under 2 s.
// Served by the mod without a shell (like profile and stats): node doctor.mjs --plugin-data <dir>
// --current-session <id> --engine-version <v> --served --args-stdin, the arguments on stdin.
//
// Checks: node and Claude Code versions, the plugin's own files, the data folder (writable, owner-only,
// size, free space, the telemetry salt), config.json and policy.json, the profile and safe mode, the mod in
// this process (heartbeat) or hooks-only mode, the session switches in force against what the config asks,
// the compat table and each component's state (known good, verified, unverified, not effective, tripped,
// circuit breaker, safe, hooks-only), the breakers, the hard rule over this session's records, the
// power-on self-test, errors of the last 7 days (counts and codes only, never a message). Every finding that
// needs a hand comes with the exact line that fixes it. Exit 1 when anything is red (broken install, a
// failed self-test, the hard rule), else 0; yellow means degraded, never a broken session.
//
// Actions: (none) the table · --json · reset <component ...> | reset --all [--all-versions]: clear the
// trips and breakers that switched components off (they verify again on first use) · --live: the smoke
// commands to run by hand, with their cost (prints only) · --deep: also run the shipped unit tests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as lifecycle from '../lib/lifecycle.mjs';
import * as compat from '../lib/compat.mjs';
import * as compact from '../lib/compact.mjs';
import * as rulesLib from '../lib/rules.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as advice from '../lib/advice.mjs';
import { priceFor } from '../lib/telemetry.mjs';
import * as io from '../lib/node-io.mjs';
import { HANDLERS } from '../lib/handlers.mjs';
import { runSelfTest } from '../lib/selftest.mjs';
import * as modelcard from '../lib/modelcard.mjs';
import { splitArgs, pickDataDir, switchesView, cardConfig } from './profile.mjs';

export const USAGE = `usage: node doctor.mjs [--data <dir>] [--plugin-data <dir>] [--current-session <id>] [--engine-version <v>] [--json] [--live] [--deep] [reset <component ...> | reset --all [--all-versions]]
  (no action)        the health table; exit 1 when anything is red
  reset <component>  clear what switched a component off: its trip on this Claude Code version and the
                     circuit breaker of this session (it then verifies again on first use)
  reset --all        every component; --all-versions: the trips of every version, and every session's breakers
  --live             print the smoke commands (with their cost) to run by hand; runs nothing
  --deep             also run the shipped unit tests (about 25 s; inside a session: prints the terminal command)
  components: ${compat.COMPONENT_IDS.join(', ')}`;

const ROOT = io.PLUGIN_ROOT;
const DAY = 24 * 3600 * 1000;
const TTL_1H_MIN = 60;
const LEVELS = ['ok', 'note', 'warn', 'fail'];

export function parseArgs(argv) {
  const a = { data: null, pluginData: null, session: null, engine: null, json: false, live: false, deep: false, served: false, argsStdin: false, action: null, targets: [], all: false, allVersions: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) a.errors.push(`${k} needs a value`);
      i++;
      return v;
    };
    if (k === '--data') a.data = val();
    else if (k === '--plugin-data') a.pluginData = val();
    else if (k === '--current-session') a.session = val();
    else if (k === '--engine-version') a.engine = val();
    else if (k === '--json') a.json = true;
    else if (k === '--live') a.live = true;
    else if (k === '--deep') a.deep = true;
    else if (k === '--served') a.served = true;
    else if (k === '--args-stdin') a.argsStdin = true;
    else if (k === '--all') a.all = true;
    else if (k === '--all-versions') a.allVersions = true;
    else if (k === '--help' || k === '-h' || k === 'help') a.action = 'help';
    else if (k.startsWith('--')) a.errors.push(`unknown option: ${k}`);
    else if (!a.action) {
      if (k === 'reset') a.action = 'reset';
      else a.errors.push(`unknown action: ${k}`);
    } else if (a.action === 'reset') {
      if (compat.COMPONENTS[k]) a.targets.push(k);
      else a.errors.push(`unknown component: ${k} (one of ${compat.COMPONENT_IDS.join(', ')})`);
    } else a.errors.push(`unexpected argument: ${k}`);
  }
  for (const k of ['data', 'pluginData']) if (typeof a[k] === 'string' && /\$\{[^}]*\}/.test(a[k])) a[k] = null;
  if (a.session !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(String(a.session))) a.session = null;
  if (a.engine !== null && compat.versionKey(a.engine) !== a.engine) a.engine = null;
  if (a.action === 'reset' && !a.all && !a.targets.length) a.errors.push('reset needs a component or --all');
  return a;
}

const readText = (f) => io.readTextOrNull(f);
const readJson = (f) => {
  const p = core.parseJsonText(readText(f));
  return p.error ? null : p.value;
};
const listDir = (d) => {
  try {
    return fs.readdirSync(d);
  } catch (e) {
    return null;
  }
};
const pidOf = (env) => (typeof env.CLAUDE_PID === 'string' && /^\d{1,10}$/.test(env.CLAUDE_PID) ? env.CLAUDE_PID : null);

// The Claude Code version and where it came from.
function engineOf(args, env, dataDir) {
  if (args.engine) return { version: args.engine, source: 'the mod ($.session.version)' };
  const pid = pidOf(env);
  if (pid) {
    try {
      const v = compat.versionFromExe(fs.readlinkSync(`/proc/${pid}/exe`));
      if (v) return { version: v, source: `/proc/${pid}/exe` };
    } catch (e) {
      // not Linux, or not this process
    }
    const hb = dataDir ? lifecycle.parseHeartbeat(readText(lifecycle.processHeartbeatPath(dataDir, pid))) : null;
    if (hb && hb.engine && typeof hb.engine.version === 'string') return { version: compat.versionKey(hb.engine.version), source: 'the mod heartbeat of this process' };
  }
  return { version: null, source: 'unknown (not inside a Claude Code session, no heartbeat)' };
}

// A bounded walk of the data folder: { bytes, files, cut }.
function folderSize(dir, budgetMs = 400, maxEntries = 50000) {
  const t0 = Date.now();
  let bytes = 0;
  let files = 0;
  let cut = false;
  const stack = [dir];
  while (stack.length) {
    if (files >= maxEntries || Date.now() - t0 > budgetMs) {
      cut = true;
      break;
    }
    const d = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of ents) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else {
        try {
          bytes += fs.lstatSync(p).size;
        } catch (e) {
          // gone meanwhile
        }
        files++;
      }
    }
  }
  return { bytes, files, cut };
}

const mb = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

// The verdicts of one version: { id: { verified, 'not-effective', tripped } } (records, parsed).
export function verdictsOf(dataDir, version) {
  const out = {};
  if (!dataDir || !version) return out;
  const dir = compat.compatDir(dataDir, version);
  for (const [id, kinds] of Object.entries(compat.verdictNames(listDir(dir)))) {
    for (const [kind, name] of Object.entries(kinds)) {
      const r = compat.parseRecord(readText(path.join(dir, name)), id);
      if (r && r.verdict === kind) (out[id] = out[id] || {})[kind] = r;
    }
  }
  return out;
}

// Breaker trips of the sessions in the state folder (newest first, bounded): [{ session, id, rec, errors }].
export function breakersOf(dataDir, { session = null, maxSessions = 400 } = {}) {
  const out = [];
  if (!dataDir) return out;
  const state = path.join(dataDir, 'state');
  let sessions = (listDir(state) || []).filter((n) => !n.endsWith('.json') && n !== 'telemetry-salt');
  if (session) sessions = [core.shortId(session), ...sessions.filter((s) => s !== core.shortId(session))];
  for (const s of sessions.slice(0, maxSessions)) {
    const base = path.join(state, s, 'breaker');
    for (const id of listDir(base) || []) {
      if (!compat.COMPONENTS[id]) continue;
      const files = listDir(path.join(base, id)) || [];
      const errors = files.filter(compat.isErrorFile).length;
      const rec = files.includes('tripped.json') ? compat.parseRecord(readText(path.join(base, id, 'tripped.json')), id) : null;
      out.push({ session: s, id, rec, errors });
    }
  }
  return out;
}

// Error events of the last 7 days (hooks' events.jsonl and the mod's logs), counts by action and code;
// never a message. B8 review F12: also the command hooks' durations (`hook/duration`: name, ms, session).
// 0.4.1 item 7: the same error repeated by one session's mod (a mod older than the files it reads fails on every
// call: a 0.2.1 mod logged `c.inject.textFile` over and over and its levers were inert).
export const REPEAT_ERRORS_MIN = 20;
export const RUNNING_WITHIN_MS = DAY;
const MAX_SIGNATURES = 5000;
export function errorSignature(message) {
  return String(message || '')
    .split('\n')[0]
    .replace(/0x[0-9a-f]+/gi, '0x?')
    .replace(/\d+/g, 'N')
    .slice(0, 160);
}
// Whether a version string is older than another (numeric major.minor.patch; anything unreadable: false).
export function versionOlder(a, b) {
  const p = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v) ? v.split(/[.+-]/).slice(0, 3).map(Number) : null);
  const x = p(a);
  const y = p(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
// The sessions whose mod repeats one error (at least `min` times, the last within `within` of now).
export function repeatedErrorSessions(sigs, nowMs, { min = REPEAT_ERRORS_MIN, within = RUNNING_WITHIN_MS } = {}) {
  const best = new Map();
  for (const [key, v] of sigs) {
    if (v.count < min || !(nowMs - v.last <= within)) continue;
    const session = key.slice(0, key.indexOf('|'));
    const have = best.get(session);
    if (!have || v.count > have.count) best.set(session, { session, signature: key.slice(key.indexOf('|') + 1), ...v });
  }
  return [...best.values()].sort((a, b) => b.count - a.count);
}

function recentErrors(dataDir, nowMs, budgetMs = 300) {
  const t0 = Date.now();
  const byAction = {};
  // 0.4.4: teammate requests that wrote 5m cache under ENABLE_PROMPT_CACHING_1H (the mod's `cache-ttl` / `teammate-5m`).
  const other = { breaker: 0, canary: {}, ttl5m: { count: 0, types: {}, sessions: new Set(), last: 0, route: null } };
  const durations = [];
  // 0.4.1 item 7: "<session>|<signature>" -> { count, first, last, config, action }.
  const sigs = new Map();
  if (!dataDir) return { byAction, other, scanned: 0, durations, sigs };
  const names = (listDir(dataDir) || []).filter((n) => /^events(-mod-.+|-\d+)?\.jsonl$/.test(n));
  let scanned = 0;
  for (const n of names) {
    if (Date.now() - t0 > budgetMs) break;
    const f = path.join(dataDir, n);
    let st;
    try {
      st = fs.statSync(f);
    } catch (e) {
      continue;
    }
    if (nowMs - st.mtimeMs > 7 * DAY) continue;
    let text = '';
    try {
      const fd = fs.openSync(f, 'r');
      const len = Math.min(st.size, 4 * 1048576);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch (e) {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"component"')) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch (err) {
        continue;
      }
      if (!e || typeof e !== 'object') continue;
      const ts = Date.parse(e.ts);
      if (Number.isFinite(ts) && nowMs - ts > 7 * DAY) continue;
      scanned++;
      if (e.component === 'hook' && e.action === 'duration') {
        if (typeof e.hook === 'string' && HANDLERS[e.hook] && typeof e.ms === 'number' && Number.isFinite(e.ms) && e.ms >= 0 && durations.length < 200000) durations.push({ hook: e.hook, ms: e.ms, session: typeof e.session === 'string' ? e.session : '', at: Number.isFinite(ts) ? ts : 0 });
        continue;
      }
      if (e.component === 'error') {
        if (typeof e.session === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(e.session) && Number.isFinite(ts)) {
          const key = `${e.session}|${errorSignature(e.message || e.reason || e.action)}`;
          const act = compat.codeOf(String(e.action || 'error'));
          let v = sigs.get(key);
          if (!v && sigs.size < MAX_SIGNATURES) sigs.set(key, (v = { count: 0, first: ts, last: ts, actions: {}, config: /resolveConfig|validateConfig|getConfig|loadConfig|config/i.test(String(e.message || '')) }));
          if (v) {
            v.count++;
            v.first = Math.min(v.first, ts);
            v.last = Math.max(v.last, ts);
            if (v.actions[act] || Object.keys(v.actions).length < 20) v.actions[act] = (v.actions[act] || 0) + 1;
          }
        }
        const code = typeof e.code === 'string' ? compat.codeOf(e.code) : (/\b(E[A-Z]{2,12})\b/.exec(String(e.message || '')) || [])[1] || (/timed out/.test(String(e.message || '')) ? 'timeout' : 'error');
        const a = compat.codeOf(String(e.action || 'error'));
        byAction[a] = byAction[a] || { count: 0, codes: {} };
        byAction[a].count++;
        byAction[a].codes[code] = (byAction[a].codes[code] || 0) + 1;
      } else if (e.component === 'breaker' && e.action === 'tripped') other.breaker++;
      else if (e.component === 'cache-ttl' && e.action === 'teammate-5m') {
        const t = other.ttl5m;
        t.count++;
        const type = typeof e.type === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(e.type) ? e.type : 'unknown type';
        if (t.types[type] || Object.keys(t.types).length < 10) t.types[type] = (t.types[type] || 0) + 1;
        if (typeof e.session === 'string' && t.sessions.size < 1000) t.sessions.add(e.session);
        if (Number.isFinite(ts)) t.last = Math.max(t.last, ts);
        if (typeof e.route === 'string' && /^ENABLE_PROMPT_CACHING_1H(_BEDROCK)?$/.test(e.route)) t.route = e.route;
      }
      else if (e.component === 'canary') other.canary[e.action] = (other.canary[e.action] || 0) + 1;
    }
  }
  return { byAction, other, scanned, durations, sigs };
}

// 0.4.1 item 7: the mods of running Claude Code processes, from their heartbeats (state/mod-pid-<pid>.json and
// state/<session>/mod.json; the newest record per process). `alive(pid, procStart)`: true, false or null (cannot
// tell: not Linux; review Opus F10: then only a heartbeat of the last RUNNING_WITHIN_MS counts). Returns
// [{ pid, session, version, at, alive }].
export function runningMods(dataDir, alive, budgetMs = 300, nowMs = Date.now()) {
  const t0 = Date.now();
  const out = new Map();
  if (!dataDir) return [];
  const state = path.join(dataDir, 'state');
  const files = [];
  for (const n of listDir(state) || []) {
    if (/^mod-pid-[A-Za-z0-9_-]{1,40}\.json$/.test(n)) files.push(path.join(state, n));
    else if (/^[A-Za-z0-9_-]{1,80}$/.test(n)) files.push(path.join(state, n, 'mod.json'));
  }
  for (const f of files) {
    if (Date.now() - t0 > budgetMs) break;
    const hb = lifecycle.parseHeartbeat(readText(f));
    if (!hb || !hb.pid || typeof hb.atMs !== 'number') continue;
    const key = `${hb.pid}|${hb.procStart || ''}`;
    const have = out.get(key);
    if (have && have.atMs >= hb.atMs) continue;
    out.set(key, { pid: String(hb.pid), procStart: hb.procStart || null, session: typeof hb.session === 'string' ? hb.session : null, version: typeof hb.modVersion === 'string' ? hb.modVersion : typeof hb.pluginVersion === 'string' ? hb.pluginVersion : null, versionSource: typeof hb.modVersion === 'string' ? 'mod' : 'plugin.json at load', atMs: hb.atMs });
  }
  const list = [];
  for (const m of out.values()) {
    const a = alive(m.pid, m.procStart);
    if (a === false) continue;
    if (a !== true && !(nowMs - m.atMs <= RUNNING_WITHIN_MS)) continue;
    list.push({ ...m, alive: a });
  }
  return list.sort((a, b) => b.atMs - a.atMs);
}

// Whether a process with this pid (and start time, when known) runs now; null where /proc cannot tell.
export function procAlive(pid, procStart) {
  if (process.platform !== 'linux') return null;
  let stat = null;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (e) {
    return false;
  }
  const now = lifecycle.procStartOf(stat);
  return procStart && now ? String(now) === String(procStart) : true;
}

// The project folder of a session (its transcript under <config>/projects/<project>/<session>.jsonl), or null.
function projectOf(cfgDir, session) {
  if (!cfgDir || !session || !/^[A-Za-z0-9_-]{1,80}$/.test(session)) return null;
  const root = path.join(cfgDir, 'projects');
  for (const n of listDir(root) || []) {
    try {
      if (fs.existsSync(path.join(root, n, `${session}.jsonl`))) return n;
    } catch (e) {
      // next
    }
  }
  return null;
}

// B8 review F12: p50 / p90 of each command hook's duration over the last `sessions` sessions
// that logged one (nearest rank). `slow`: a hook the person waits on whose p90 is over `slowMs`; the async
// hooks (mod-check, subagent-stop: nobody waits on them) are shown, never flagged.
export const ASYNC_HOOKS = Object.freeze(['mod-check', 'subagent-stop']);
export const SLOW_HOOK_MS = 1000;
export const DURATION_SESSIONS = 20;
export function hookDurationStats(durations, { sessions = DURATION_SESSIONS, slowMs = SLOW_HOOK_MS } = {}) {
  const last = new Map();
  for (const d of durations || []) last.set(d.session, Math.max(last.get(d.session) || 0, d.at || 0));
  const keep = new Set([...last].sort((a, b) => b[1] - a[1]).slice(0, sessions).map(([s]) => s));
  const by = {};
  for (const d of durations || []) if (keep.has(d.session)) (by[d.hook] = by[d.hook] || []).push(d.ms);
  const rank = (xs, q) => xs[Math.min(xs.length - 1, Math.max(0, Math.ceil(q * xs.length) - 1))];
  const hooks = Object.keys(by)
    .sort()
    .map((hook) => {
      const xs = by[hook].sort((a, b) => a - b);
      return { hook, n: xs.length, p50: rank(xs, 0.5), p90: rank(xs, 0.9), async: ASYNC_HOOKS.includes(hook) };
    });
  return { sessions: keep.size, hooks, slow: hooks.filter((h) => !h.async && h.p90 > slowMs) };
}

// The hard rule over this session's records: the effort sent equals the effort asked.
function hardRuleScan(dataDir, session) {
  if (!dataDir || !session) return { checked: 0, mismatches: 0, pings: 0, pingMismatches: 0, session: null };
  const dir = path.join(dataDir, 'telemetry', core.shortId(session));
  let checked = 0;
  let mismatches = 0;
  // B9b: each keep-alive ping ran at the effort of the loop it kept warm (the engine reports the level it sent).
  let pings = 0;
  let pingMismatches = 0;
  for (const n of (listDir(dir) || []).filter((x) => x.endsWith('.jsonl')).slice(0, 200)) {
    for (const line of (readText(path.join(dir, n)) || '').split('\n')) {
      if (!line.includes('"t":"req"') && !line.includes('"t":"ping"')) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch (e) {
        continue;
      }
      if (r && r.t === 'ping') {
        pings++;
        if (typeof r.effortLoop === 'string' && typeof r.effortSent === 'string' && r.effortLoop !== r.effortSent) pingMismatches++;
        continue;
      }
      if (!r || r.t !== 'req') continue;
      checked++;
      if ('effortAsked' in r && r.effort !== r.effortAsked) mismatches++;
    }
  }
  return { checked, mismatches, pings, pingMismatches, session: core.shortId(session) };
}

// ---------------------------------------------------------------- 0.4.0 item 11: environment notes (report only)

// The `env` blocks (and the subagentPromptCacheTtl key) of Claude Code's settings files that can put a variable into the process outside the shell,
// highest precedence first: managed, project local, project, user. Read only; a file that is missing or not a
// JSON object is skipped. Returns [{ label, env, subagentPromptCacheTtl? }].
export function settingsEnvSources(env, cwd, platform = process.platform) {
  const files = [];
  files.push(['managed', platform === 'win32' ? 'C:/Program Files/ClaudeCode/managed-settings.json' : platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json' : '/etc/claude-code/managed-settings.json']);
  const proj = typeof env.CLAUDE_PROJECT_DIR === 'string' && path.isAbsolute(env.CLAUDE_PROJECT_DIR) ? env.CLAUDE_PROJECT_DIR : typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null;
  if (proj) {
    files.push(['project local', path.join(proj, '.claude', 'settings.local.json')]);
    files.push(['project', path.join(proj, '.claude', 'settings.json')]);
  }
  const cdir = core.configDirFromEnv(env, platform);
  if (cdir) files.push(['user', path.join(cdir, 'settings.json')]);
  const out = [];
  for (const [label, file] of files) {
    const v = readJson(file);
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const e = v.env && typeof v.env === 'object' && !Array.isArray(v.env) ? v.env : {};
    const ttl = typeof v.subagentPromptCacheTtl === 'string' ? v.subagentPromptCacheTtl : undefined;
    // the two settings of Claude Code the advice rows read (only when the file sets them to a boolean)
    const flags = Object.fromEntries(['idleCompaction', 'autoCompactEnabled'].filter((k) => typeof v[k] === 'boolean').map((k) => [k, v[k]]));
    if (typeof v.bashOutputMaxChars === 'number' && Number.isFinite(v.bashOutputMaxChars)) flags.bashOutputMaxChars = v.bashOutputMaxChars;
    if (typeof v.skillListingBudgetFraction === 'number' && Number.isFinite(v.skillListingBudgetFraction)) flags.skillListingBudgetFraction = v.skillListingBudgetFraction;
    if (Object.keys(e).length || ttl !== undefined || Object.keys(flags).length) out.push({ label, env: e, ...(ttl !== undefined ? { subagentPromptCacheTtl: ttl } : {}), ...flags });
  }
  return out;
}

const NOTE_TRUTHY = (v) => typeof v === 'string' && v.trim() !== '' && !/^(0|false|no|off)$/i.test(v.trim());

// Where a variable is set: { value, source } or null. The process environment holds what settings put there too
// (inside a session), so a settings block with the same value names the source; a value only the environment has
// is the shell's (or an outer process's).
function variableSource(name, env, settings) {
  const fromEnv = typeof env[name] === 'string' ? env[name] : undefined;
  for (const s of settings || []) {
    const v = s && s.env ? s.env[name] : undefined;
    if (v === undefined || v === null) continue;
    const sv = String(v);
    if (fromEnv === undefined || fromEnv === sv) return { value: sv, source: `settings env (${s.label})` };
  }
  return fromEnv === undefined ? null : { value: fromEnv, source: 'env' };
}

// The notes of SPEC 0.4.0 item 11, as doctor rows. Report only: 'note' (never warn or fail: none of these breaks a
// session or the hard rule), 'ok' for a value this plugin set itself, one 'ok' row when nothing applies.
//   env       the process environment; settings  settingsEnvSources(); hb  this process's mod heartbeat or null
//   inSession  (0.4.4) the doctor runs inside a Claude Code session (served, or CLAUDECODE=1 in its env)
export function environmentNotes({ env = {}, settings = [], hb = null, inSession = false } = {}) {
  const rows = [];
  const add = (level, check, detail) => rows.push({ level, check, detail });
  const show = (x) => `${x.value === '' ? '""' : lifecycle.safeValue(x.value)} (${x.source})`;
  const decisions = hb && hb.switches && typeof hb.switches === 'object' ? hb.switches : {};
  const inForce = hb ? lifecycle.switchesInForce(decisions) : {};
  // The plugin's own value per the heartbeat: in force there, and the environment holds it or does not show it (a
  // doctor run outside that process sees no session env).
  const ours = (name, x) => inForce[name] !== undefined && (!x || inForce[name] === x.value);
  // 1. Telemetry off (research INTL-27, verify P3).
  const off = ['DISABLE_TELEMETRY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].map((n) => [n, variableSource(n, env, settings)]).filter(([, x]) => x && NOTE_TRUTHY(x.value));
  if (off.length)
    add(
      'note',
      'telemetry off',
      `${off.map(([n, x]) => `${n}=${show(x)}`).join(', ')}: Claude Code fetches no feature flags, so a newer, cheaper path can stay off (research INTL-27, 2.1.318: agent progress summaries stayed on the whole-conversation mode, 20.6% of cost at a 145k context vs 0.5% on the new path; verify P3 on 2.1.332 with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 still saw the short mode only because the flags came from the disk cache, which can go stale); the switch CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1 (background.progressSummaries off) stops the summaries either way`,
    );
  // 2. Task / Todo tools back on (verify P11).
  const todo = variableSource('CLAUDE_CODE_ENABLE_TODO_TOOLS', env, settings);
  if (todo && NOTE_TRUTHY(todo.value)) {
    const mode = variableSource('CLAUDE_CODE_TODO_REMINDER_MODE', env, settings);
    const quiet = mode && String(mode.value).trim().toLowerCase() === 'off';
    add('note', 'todo tools', `CLAUDE_CODE_ENABLE_TODO_TOOLS=${show(todo)}: the Task / Todo tools are offered (off by default on 5.x models) ${quiet ? `and CLAUDE_CODE_TODO_REMINDER_MODE=${show(mode)} drops their reminder rows` : 'with task-reminder rows (verify P11: 2 rows, 2,266 bytes per 30 requests); CLAUDE_CODE_TODO_REMINDER_MODE=off keeps the tools and drops the rows'}`);
  }
  // 3. The hard rule's first named exception (lifecycle.HARD_RULE_EXCEPTIONS): the plugin's own value, or the user's.
  const ex = /** @type {{ name: string, value: string }} */ (lifecycle.HARD_RULE_EXCEPTIONS[0]);
  const cap = variableSource(ex.name, env, settings);
  // 0.4.0 build probes (i1, i2h, i2h331): set from the mod it comes after Claude Code read its capabilities: only a
  // process started later (a nested claude) takes it; the person sets it before the start for this one.
  if (ours(ex.name, cap)) add('note', 'capabilities', `${ex.name} set by usage-saver (${ex.value}, the opt-in knob cache.midConvSystem off): Claude Code read its capabilities before the plugin loaded, so this process is unchanged and only processes it starts inherit it; for the effect (verify P2) set the variable yourself before Claude Code starts (shell profile or settings env)`);
  else if (cap) {
    const d = decisions[ex.name];
    const seen = d && d.action === 'respect' ? '; the mod left it alone at this process start' : '';
    add('note', 'capabilities', `${ex.name}=${show(cap)} is yours${cap.value === ex.value ? ' (the value the plugin would set)' : ''}: the plugin never writes over it, so its switch cache.midConvSystem (${ex.value}) is off for that reason${seen}`);
  }
  // 3a. 0.5.0 the second named exception (`prefix.skillChars`): the row `listing caps`. Names only; no value of yours is shown.
  const capName = /** @type {string} */ (lifecycle.HARD_RULE_EXCEPTIONS[1].name);
  const capVar = variableSource(capName, env, settings);
  const fraction = (settings || []).find((s) => s && s.skillListingBudgetFraction !== undefined);
  if (ours(capName, capVar)) add('note', 'listing caps', `${capName} set by usage-saver (the opt-in knob prefix.skillChars, ${lifecycle.safeValue(inForce[capName])} characters): the model is told less about skills (skills past the cap are listed by name only or left out, as Claude Code does it); \`/usage-saver:profile set prefix.skillChars null\` turns it off`);
  else if (capVar) add('note', 'listing caps', `${capName} is yours (${capVar.source}): the plugin never writes over it, so its knob prefix.skillChars does nothing in that process`);
  else if (fraction) add('note', 'listing caps', `skillListingBudgetFraction is set in your settings (${fraction.label}): that is your skill listing budget; the plugin leaves it alone and its knob prefix.skillChars does nothing there`);
  // 3b. 0.5.0 (your values win): every switch the mod left alone because you had decided it, with where (names and
  // sources only, never a value).
  const stood = Object.entries(decisions).filter(([, d]) => d && d.action === 'respect').map(([n, d]) => `${n} (${typeof d.source === 'string' ? d.source : 'env'})`);
  if (stood.length) add('note', 'your values', `the plugin stood back for ${stood.join('; ')}: it set nothing there, and a policy rule that asks for it does not override it`);
  // The window set while the command line could not be read (a plain note on the decision).
  const unread = decisions.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (unread && unread.action === 'set' && unread.result === 'set' && typeof unread.note === 'string' && unread.note) add('note', 'your values', `${unread.note}; to fix your own window, use the variable CLAUDE_CODE_AUTO_COMPACT_WINDOW or a settings key: the plugin always sees those`);
  // 4. A global 1h subagent cache TTL (verify P1 re-pricing).
  let ttl = variableSource('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', env, settings);
  if (!ttl) {
    const s = (settings || []).find((x) => x && typeof x.subagentPromptCacheTtl === 'string');
    if (s) ttl = { value: s.subagentPromptCacheTtl, source: `settings subagentPromptCacheTtl (${s.label})` };
  }
  const ttlOurs = inForce.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL === '1h' && ours('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', ttl);
  // 0.4.4: the variable only the process environment holds (no settings file read here sets it, nor
  // subagentPromptCacheTtl, and the plugin did not set it). the probe runs of this project: a settings reload adds new variables to a
  // running process but does not remove one taken out of settings, and the process passes it to everything it starts.
  // With ENABLE_PROMPT_CACHING_1H in a settings env block (the split route) that is the stale value of a session
  // started before the change: its own row. Otherwise a 1h value gets a hint in the row below.
  const envOnly = !!ttl && ttl.source === 'env' && !ttlOurs && ttl.value.trim() !== '' && !(settings || []).some((x) => x && (typeof x.subagentPromptCacheTtl === 'string' || (x.env && x.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL !== undefined && x.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL !== null)));
  const route = ['ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK'].map((n) => [n, variableSource(n, env, settings)]).find(([, x]) => x && NOTE_TRUTHY(x.value) && x.source !== 'env');
  const where = inSession ? "this session's environment" : "this shell's environment";
  const restart = inSession
    ? 'restart it; /reload-plugins does not remove the old value'
    : 'sessions started from this shell inherit it: unset it here (or open a new shell) and restart them; /reload-plugins does not remove the old value';
  if (envOnly && route) {
    add('note', 'cache TTL', `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=${show(ttl)} is still in ${where}, but no settings file sets it any more, while ${route[0]}=${show(route[1])} does (the cache-TTL split): the process started before the change, and the variable beats every agent's experimental.cacheTtl, so this session and every agent it starts keep one TTL (the probe runs of this project: a settings reload adds new variables but keeps a removed one); ${restart}`);
  } else if (ttlOurs || (ttl && ttl.value.trim() === '1h')) {
    const who = ttlOurs ? 'set by this plugin (ttl.session, agent teams)' : ttl.source;
    const hint = envOnly ? `; no settings file read here sets it: if you took it out of settings, the value is the old one of a process started before: ${restart}` : '';
    add('note', 'cache TTL', `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h (${who}): every subagent, fork and teammate request is written at the 1h price; a different split (1h for the lead and teammates and 5m for subagents and forks) can cost a little less or more depending on your own traffic: check it against your own records; it needs a per-agent cacheTtl (agent frontmatter experimental.cacheTtl) and this global setting unset (the variable beats an agent's own cacheTtl)${hint}`);
  }
  if (!rows.length) add('ok', 'environment', 'no telemetry-off, todo-tools, capabilities or global 1h subagent TTL variable set');
  return rows;
}

// 0.5.0 WP4 (D6): the hunter pack rows. `explicit` is resolveConfig's map of the keys the user set. The pack is
// off unless the config turns it on; where it is off the row says what is found (a hunter skill or hunter-* agent
// definitions, at user level and under the project folder) and the command that turns it on. Rows: ok / note only.
export function hunterPackRows({ cfg, explicit, pol, env }) {
  const rows = [];
  const on = policy.packsEnabledOf(cfg).includes('hunter');
  const src = explicit && explicit['rules.packs.hunter.enabled'];
  let found = [];
  try {
    const projectDir = typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR.trim() !== '' ? env.CLAUDE_PROJECT_DIR.trim() : null;
    found = io.detectHunter({ cfgDir: io.configDir(env), projectDir });
  } catch (e) {
    found = [];
  }
  if (on) rows.push({ level: 'ok', check: 'hunter pack', detail: `on (${src || 'default'})` });
  else if (src) rows.push({ level: 'note', check: 'hunter pack', detail: `off (your ${src === 'config.json' ? 'config.json' : src} sets it false)` });
  else if (found.length) rows.push({ level: 'note', check: 'hunter pack', detail: `off; found ${found.slice(0, 6).join(', ')}${found.length > 6 ? ` and ${found.length - 6} more` : ''}`, fix: '/usage-saver:profile pack hunter on' });
  else rows.push({ level: 'note', check: 'hunter pack', detail: 'off' });
  const own = pol && pol.overlay && Array.isArray(pol.overlay.rules) ? pol.overlay.rules.filter((x) => x && x.set && x.set['rules.pack'] === 'hunter-v2').length : 0;
  if (!on && own > 0) rows.push({ level: 'note', check: 'hunter pack (policy.json)', detail: `policy.json sets rules.pack hunter-v2 in ${own} rule(s) while the hunter pack is off: those cells get the text (your rule); the pack's own rules, markers, src-latest and the guard do not act` });
  return rows;
}

// 0.5.0 `ttl.main`: the row `main cache lifetime` (report only). Inputs, all plain data:
//   asks         { headless, interactive }: the knob value of the two kinds of main session (null: cell inactive)
//   source       where the knob was set: 'config.json' | 'env' | ... | null (a profile or the default)
//   user         names of the user's own main-lifetime settings found (variable, setting, FORCE_PROMPT_CACHING_5M,
//                DISABLE_PROMPT_CACHING): names only
//   helperUser   the name of the user's own helper lifetime setting found, or null
//   enable1h     where ENABLE_PROMPT_CACHING_1H is set, or null
//   applied      { '5m': n, '1h': n, interactive5m: n }: sessions of the last 7 days the plugin set the lifetime for
//   headless     advice.headlessGaps() of the user's own headless runs
//   picks        { why: n } the `auto` picks of the last 7 days
// An honest description: a 5-minute main cache costs more when runs are further apart than its lifetime or when a run
// pauses longer inside; `auto` takes it only where the record shows a batch; no dollar promise.
export function mainTtlRows({ asks = {}, source = null, user = [], helperUser = null, enable1h = null, applied = {}, headless = null, picks = {} } = {}) {
  const h = asks.headless || 'keep';
  const i = asks.interactive || 'keep';
  const knob = h === i ? h : `headless ${h}, interactive ${i}`;
  const parts = [];
  const mode = (v) => v;
  const any = [h, i].filter((v) => v !== 'keep');
  if (!any.length) parts.push("ttl.main: keep (Claude Code's own cache lifetime; this plugin does not change it)");
  else {
    parts.push(`ttl.main: ${mode(knob)}${source ? ` (set in ${source})` : ''}`);
    if (any.includes('5m')) parts.push('a 5-minute main cache is cheaper to write but is paid for again when a run starts, or pauses (a long tool call), more than 5 minutes after its last request');
    if (any.includes('1h')) parts.push('a 1-hour main cache costs more to write and pays only when the session is read again after more than 5 minutes');
    if (any.includes('auto')) parts.push("auto takes 5m only for a headless run that continues a batch (this folder's last runs, same model, each starting within 4 minutes of the last request of the one before and none pausing longer inside; from a small record of earlier headless runs); an interactive session is never switched by it");
    parts.push('the main lifetime and the helpers\' (CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL) move together to one value, or neither does (a helper value that ttl.session asks for is kept as it is)');
  }
  if (user.length) parts.push(`your own main lifetime is set (${user.join(', ')}): the plugin leaves it, and the helpers', alone`);
  if (helperUser) parts.push(`your own helper lifetime is set (${helperUser}): if it differs from ttl.main the plugin sets neither`);
  if (enable1h) parts.push(`ENABLE_PROMPT_CACHING_1H is set (${enable1h}): an explicit ttl.main value is not blocked by it; auto respects it`);
  const n5 = applied['5m'] || 0;
  const n1 = applied['1h'] || 0;
  if (n5 || n1) parts.push(`the plugin set the lifetime in ${[n5 ? `${n5} session(s) at 5m` : '', n1 ? `${n1} at 1h` : ''].filter(Boolean).join(', ')} in the last 7 days`);
  if (headless && headless.runs > 0) {
    const w = headless.withPrevious > 0 ? `${headless.under4} of ${headless.withPrevious} started within 4 minutes of the end of the previous one, ${headless.from4to60} after 4 to 60 minutes, ${headless.over60} after more than an hour` : 'no two of them in one folder';
    parts.push(`your headless runs (last 7 days): ${headless.runs}; ${w}; ${headless.innerOver4} paused over 4 minutes inside`);
  }
  if (applied.differ > 0) parts.push(`${applied.differ} session(s) set the main lifetime but not the helpers': the two differ there until the session ends (an environment variable cannot be unset)`);
  const pk = Object.entries(picks).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
  if (pk.length) parts.push(`auto picks (last 7 days): ${pk.join(', ')}`);
  const warn = any.includes('5m') && (applied.interactive5m || 0) > 0;
  if (warn) parts.push(`${applied.interactive5m} interactive session(s) ran with a 5-minute main cache: a pause of more than 5 minutes there makes the next request pay the whole prompt again`);
  return [{ level: warn ? 'warn' : any.length ? 'note' : 'ok', check: 'main cache lifetime', detail: parts.join('; '), ...(warn ? { fix: '/usage-saver:profile set ttl.main keep' } : {}) }];
}

// 0.4.4: the teammate cache TTL row (report only; nothing is changed). `t`: recentErrors().other.ttl5m; `split1h`: where
// ENABLE_PROMPT_CACHING_1H is set (variableSource's source) or null. A teammate 5m write in 7 days: warn (it costs money
// every round).
// 0.4.5 FA4 / FS8: no write logged is an ok row only when the check can have run: `opts.reported` (a mod of 0.4.4 or
// later wrote a heartbeat in the last 7 days; older mods never log the event) and no `opts.suppressed` (the variable
// that asks for 5m, FORCE_PROMPT_CACHING_5M or the TTL variable at 5m, which keeps the mod's alarm off); otherwise a
// note that says why nothing is known. Without the 1h variable: no row.
export const TTL_ALARM_SINCE = '0.4.4';
export function teammateTtlRow(t, split1h, opts = {}) {
  if (t && t.count > 0) {
    const types = Object.entries(t.types || {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
    const last = t.last ? ` (last ${new Date(t.last).toISOString().slice(0, 16)}Z)` : '';
    const sessions = t.sessions instanceof Set ? t.sessions.size : 0;
    return {
      level: 'warn',
      check: 'teammate cache TTL',
      detail: `${t.count} teammate(s) in ${sessions} session(s) wrote 5m cache in the last 7 days while ${t.route || 'ENABLE_PROMPT_CACHING_1H'} is set (${types})${last}: this Claude Code applies a definition's experimental.cacheTtl to teammates too; the cache-TTL split relies on it not doing so (the probe runs of this project, 2.1.332: teammates wrote 1h from a 5m definition). A teammate pays the 5m write again after every pause over 5 minutes. Report only: nothing was changed`,
      fix: 'take experimental.cacheTtl: 5m out of the definitions spawned as teammates (their one-shot waves then write 1h, the split given up), or set CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h in settings env (every subagent 1h again) and restart the sessions',
    };
  }
  if (!split1h) return null;
  if (opts.suppressed) return { level: 'note', check: 'teammate cache TTL', detail: `not checked: ${opts.suppressed} asks for 5m cache, so the mod does not log teammate 5m writes while it is set (ENABLE_PROMPT_CACHING_1H is set: ${split1h})` };
  if (!opts.reported) return { level: 'note', check: 'teammate cache TTL', detail: `no recent session of this plugin has reported in the last 7 days (older versions do not log teammate 5m writes); the check starts after sessions restart (ENABLE_PROMPT_CACHING_1H is set: ${split1h})` };
  return { level: 'ok', check: 'teammate cache TTL', detail: `no teammate 5m write logged in the last 7 days; ENABLE_PROMPT_CACHING_1H is set (${split1h}): the cache-TTL split holds (teammates 1h)` };
}

// 0.4.5 OP1(c): the models of the recent sessions of this data folder (the state folder keeps about 3 days): the main
// model of each mod heartbeat, every loop's model of each ledger mirror. Map normalized id -> sessions it was seen in.
export function seenModels(dataDir, nowMs = Date.now(), withinMs = 7 * DAY, budgetMs = 300) {
  const out = new Map();
  if (!dataDir) return out;
  const t0 = Date.now();
  const state = path.join(dataDir, 'state');
  const note = (model, session) => {
    const id = typeof model === 'string' ? policy.normalizeModelId(model) : null;
    if (!id || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) return;
    if (!out.has(id) && out.size >= 200) return;
    const s = out.get(id) || new Set();
    if (s.size < 1000) s.add(session || '?');
    out.set(id, s);
  };
  for (const n of listDir(state) || []) {
    if (Date.now() - t0 > budgetMs) break;
    if (/^mod-pid-[A-Za-z0-9_-]{1,40}\.json$/.test(n)) {
      const hb = lifecycle.parseHeartbeat(readText(path.join(state, n)));
      if (hb && typeof hb.atMs === 'number' && nowMs - hb.atMs <= withinMs) note(hb.model, hb.session);
      continue;
    }
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(n)) continue;
    const hb = lifecycle.parseHeartbeat(readText(path.join(state, n, 'mod.json')));
    if (hb && typeof hb.atMs === 'number' && nowMs - hb.atMs <= withinMs) note(hb.model, n);
    const led = readJson(path.join(state, n, 'ledger.json'));
    if (led && Array.isArray(led.agents) && typeof led.savedAt === 'number' && nowMs - led.savedAt <= withinMs) for (const a of led.agents.slice(0, 500)) if (a && typeof a === 'object') note(a.model, n);
  }
  return out;
}

// 0.4.5 OP1(c): the row for the models seen that the stub gate or the price table does not know (report only).
// Fix round 2 (ND2): `opts.stubAsked(id)`: whether the policy asks for the stub on that model's main session cell
// (true / false; null: stubs are not opted in anywhere, nothing to say); `opts.stubRules`: the ids of the policy.json
// rules that set compaction.onAuto stub for a model list. A model in the gate that the policy does not ask the stub
// for (an id added to stubModelsExtra but missing from the overlay's stub-auto list) is named with that step.
// The valid model cards of a data folder (bounded reads; a corrupt or oversized file is skipped; never throws).
export const cardsOf = (dir) => {
  try {
    return modelcard.scriptCards(dir, { readText: (f) => io.readTextBounded(f, 4 * modelcard.MAX_CARD_BYTES), listDir });
  } catch (e) {
    return [];
  }
};

// WP5 round 6a: `cfg` is the EFFECTIVE config (the shipped tables with the user's entries and the data folder's validated
// cards: `withCards`), `opts.cards` the valid card files of the data folder (`scriptCards`), `opts.explicit` the user's own
// entries. A card's key joins the keys seen; its line says class and where it came from, price source and status, what
// Claude Code knows of the model, the observed window, firing point and offset, the stub verdict per version, the ids it
// was answered as. `warn`: a seed miss (the shipped price does not predict Claude Code's figure), a contested card, a
// learned class that differs from the seed's. A key with no card gets the texts it always got.
const cardLineOf = (card, cfg, opts, now) => {
  const cctx = { now, ccVersion: null };
  const f = modelcard.cardFacts(card, cctx);
  const info = policy.modelInfo(card.key, cfg && cfg.models);
  const src = modelcard.priceSourceOf(cfg, opts.explicit || {}, card.key);
  const head = modelcard.describeCard(card, cctx);
  // describeCard names the class and the inferred columns of a validated card itself: each is printed once.
  const classed = head.startsWith(`${card.key}: class ${info.class} (`);
  const bits = [head, ...(classed ? [] : [`class ${info.class} (${info.classSource})`]), `price ${src}`];
  if (f.offset !== null) bits.push(`offset ${f.offset}`);
  if (f.ccKnows.window === false) bits.push('Claude Code does not know this model (unknown-model)');
  if (f.ccKnows.label === false) bits.push('Claude Code has no label for it');
  if (f.ccKnows.price === false) bits.push("Claude Code priced it at another model's rates (hasUnknownPrice)");
  if (f.ccKnows.price === true) bits.push('Claude Code priced it');
  const inferred = card.card && Array.isArray(card.card.inferred) && card.card.inferred.length ? card.card.inferred.join(' ') : '';
  if (inferred && !head.includes(' inferred')) bits.push(`${inferred} inferred`);
  const stubs = Object.entries(f.stub).filter(([, e]) => e && typeof e.verdict === 'string').map(([v, e]) => `stub ${core.clip(v, 20)} ${core.clip(e.verdict, 12)}`);
  if (stubs.length) bits.push(stubs.join(', '));
  const ans = (Array.isArray(card.answeredAs) ? card.answeredAs : []).filter((x) => typeof x === 'string').map((x) => core.clip(x, 80));
  if (ans.length) bits.push(`answered as ${ans.join(', ')}: Claude Code priced ${card.key}; the bill may differ`);
  return bits.join('; ');
};
const cardWarnsOf = (card, cfg, now) => {
  const out = [];
  const cctx = { now, ccVersion: null };
  const st = modelcard.effective(card, cctx);
  if (st === 'contested') out.push(`${card.key}: the learned card is contested (its figures stopped agreeing with Claude Code's; not used until two clean intervals re-learn it)`);
  const table = cfg && cfg.stats ? cfg.stats.pricesPerMTok : null;
  const seeded = table && typeof table === 'object' ? priceFor(card.key, table) : null;
  const seedEntry = seeded && seeded.source === 'learned' ? seeded.seed || null : seeded;
  const hasSeedOk = card.seedOk && typeof card.seedOk === 'object' && Object.keys(card.seedOk).length > 0;
  // one pending interval can be noise before the learner has decided anything: a fitted card or two intervals are needed
  const spoke = !!card.card || (Array.isArray(card.pending) && card.pending.length >= 2);
  if (seedEntry && !hasSeedOk && spoke) out.push(`${card.key}: seed miss (the shipped price does not predict Claude Code's own figure; a learned card is kept beside it)`);
  const info = policy.modelInfo(card.key, cfg && cfg.models);
  const entry = cfg && cfg.models && cfg.models[card.key];
  if (info.classSource === 'learned' && entry && entry.seed && typeof entry.seed.class === 'string' && entry.seed.class !== info.class) out.push(`${card.key}: the learned class ${info.class} differs from the seed's class ${entry.seed.class}`);
  return out;
};

export function modelsRow(seen, cfg, opts = {}) {
  const cards = (Array.isArray(opts.cards) ? opts.cards : []).filter((c) => c && typeof c.key === 'string' && typeof c.v === 'number');
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  if (!(seen instanceof Map)) seen = new Map();
  if (seen.size === 0 && cards.length === 0) return null;
  const extra = core.stubModelsExtra(cfg);
  const prices = cfg && cfg.stats ? cfg.stats.pricesPerMTok : null;
  const ids = [...seen.keys()].sort();
  const label = (id) => `${id} (${seen.get(id).size} session${seen.get(id).size === 1 ? '' : 's'})`;
  const inGate = (id) => compact.STUB_PROBED_MODELS.includes(id) || extra.includes(id);
  const noStub = ids.filter((id) => !inGate(id));
  const asked = typeof opts.stubAsked === 'function' ? opts.stubAsked : () => null;
  const notAsked = ids.filter((id) => inGate(id) && asked(id) === false);
  const cardKeys = new Set(cards.map((c) => c.key));
  const unpriced = ids.filter((id) => !priceFor(id, prices));
  const noPrice = unpriced.filter((id) => !cardKeys.has(id));
  const cardUnpriced = cards.filter((c) => !priceFor(c.key, prices)).map((c) => c.key);
  const rules = Array.isArray(opts.stubRules) ? opts.stubRules.filter((x) => typeof x === 'string') : [];
  const cardLines = [...cards].sort((a, b) => (a.key < b.key ? -1 : 1)).map((c) => cardLineOf(c, cfg, opts, now));
  const warns = cards.flatMap((c) => cardWarnsOf(c, cfg, now));
  const cardPart = cardLines.length ? `model cards: ${cardLines.join(' | ')}` : '';
  if (!noStub.length && !noPrice.length && !notAsked.length && !cardUnpriced.length) {
    const lead = ids.length ? `${ids.map(label).join(', ')}: every one is in the stub gate${extra.length ? ` (compaction.stubModelsExtra: ${extra.join(', ')})` : ''}${opts.stubRules ? ', asked for by the policy where stubs are on,' : ''} and in the price table` : 'no model seen in the recent sessions';
    return { level: warns.length ? 'warn' : 'ok', check: 'models seen', detail: `${lead}${cardPart ? `. ${cardPart}` : ''}${warns.length ? `. ${warns.join('; ')}` : ''}` };
  }
  const parts = [];
  if (cardPart) parts.push(cardPart);
  if (warns.length) parts.push(warns.join('; '));
  if (noStub.length) parts.push(`outside the stub gate: ${noStub.map(label).join(', ')}: these models get normal compaction (the native summary; no stub answer, cold cut or re-stub)`);
  if (notAsked.length) parts.push(`in the stub gate but the policy does not ask for the stub on them: ${notAsked.map(label).join(', ')}: their main session cell resolves compaction.onAuto to native${rules.length ? ` (policy.json rule${rules.length === 1 ? '' : 's'} ${rules.join(', ')} list${rules.length === 1 ? 's' : ''} other models)` : ''}`);
  if (noPrice.length) parts.push(`without a price: ${noPrice.map(label).join(', ')}: no keep-alive (price-unknown) and left out of the dollar figures of stats`);
  return {
    level: warns.length ? 'warn' : 'note',
    check: 'models seen',
    detail: `in the recent sessions of this data folder: ${parts.join('; ')}. Report only: nothing was changed`,
    fix: [
      noStub.length ? `stub gate: only after a short probe on that model, add its id to config.json compaction.stubModelsExtra (the compaction-stub check still guards it)` : null,
      notAsked.length ? `policy: add ${notAsked.join(', ')} to the "when"."model" list of ${rules.length ? `policy.json rule${rules.length === 1 ? '' : 's'} ${rules.join(', ')} (and cold-cut-main for the cold cut)` : 'the policy.json rule that sets compaction.onAuto stub'}, or /usage-saver:profile set-cell --model <id> compaction.onAuto=stub` : null,
      noPrice.length || cardUnpriced.length ? `prices: /usage-saver:profile set stats.pricesPerMTok.<model> '{"input":..,"output":..,"cacheWrite5m":..,"cacheWrite1h":..,"cacheRead":..}' (USD per million tokens; one entry, the rest of the table stays)` : null,
    ].filter(Boolean).join('; '),
  };
}

// 0.4.5 FA4: whether a mod of `since` or later wrote a heartbeat (state/mod-pid-<pid>.json, state/<session>/mod.json)
// in the last `withinMs`.
export function modReportedSince(dataDir, since, nowMs = Date.now(), withinMs = 7 * DAY, budgetMs = 300) {
  if (!dataDir) return false;
  const t0 = Date.now();
  const state = path.join(dataDir, 'state');
  for (const n of listDir(state) || []) {
    if (Date.now() - t0 > budgetMs) break;
    const f = /^mod-pid-[A-Za-z0-9_-]{1,40}\.json$/.test(n) ? path.join(state, n) : /^[A-Za-z0-9_-]{1,80}$/.test(n) ? path.join(state, n, 'mod.json') : null;
    if (!f) continue;
    const hb = lifecycle.parseHeartbeat(readText(f));
    if (!hb || typeof hb.atMs !== 'number' || !(nowMs - hb.atMs <= withinMs)) continue;
    const v = typeof hb.modVersion === 'string' ? hb.modVersion : null;
    if (v && /^\d+\.\d+\.\d+/.test(v) && !versionOlder(v, since)) return true;
  }
  return false;
}

// The tail of a file (at most `max` bytes) as text, or '' (bounded; never throws).
function tailText(file, max) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(fs.fstatSync(fd).size, max);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, Math.max(0, fs.fstatSync(fd).size - len));
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return '';
  }
}

// What the advice rows read from the data folder: the request and compaction records of the last `withinMs` (`telemetry/*/*.jsonl`)
// and the events they need (`ic-seen`, `prefix/listing`, `hint/*` of `events*.jsonl`). Bounded in time, files and bytes; a
// folder that is missing or damaged gives empty lists. { rows (the stats request shape), compactions, events }.
export function adviceRecords(dataDir, nowMs = Date.now(), { withinMs = 7 * DAY, budgetMs = 500, maxFiles = 400, maxBytes = 4 * 1048576 } = {}) {
  const out = { rows: [], compactions: [], events: [], partial: false };
  if (!dataDir) return out;
  const t0 = Date.now();
  const over = () => {
    if (Date.now() - t0 <= budgetMs) return false;
    out.partial = true;
    return true;
  };
  const since = nowMs - withinMs;
  const fresh = (f) => {
    try {
      return nowMs - fs.statSync(f).mtimeMs <= withinMs + DAY;
    } catch (e) {
      return false;
    }
  };
  const tdir = path.join(dataDir, 'telemetry');
  // The fresh files only (the freshness check comes before the count), newest first, so that a cap never hides the last days.
  const cands = [];
  for (const s of listDir(tdir) || []) {
    if (over()) break;
    for (const n of (listDir(path.join(tdir, s)) || []).filter((x) => x.endsWith('.jsonl'))) {
      if (over()) break;
      const f = path.join(tdir, s, n);
      try {
        const m = fs.statSync(f).mtimeMs;
        if (nowMs - m <= withinMs + DAY) cands.push({ f, m });
      } catch (e) {
        // unreadable: not a candidate
      }
    }
  }
  cands.sort((a, b) => b.m - a.m || (a.f < b.f ? -1 : 1));
  {
    // the file cap cuts the list: that is partial too
    if (cands.length > maxFiles) out.partial = true;
    for (const { f } of cands.slice(0, maxFiles)) {
      if (over()) break;
      for (const line of tailText(f, maxBytes).split('\n')) {
        if (!line.startsWith('{') || !(line.includes('"t":"req"') || line.includes('"t":"compact"'))) continue;
        let r;
        try {
          r = JSON.parse(line);
        } catch (e) {
          continue;
        }
        if (!r || typeof r !== 'object' || typeof r.session !== 'string') continue;
        const ts = typeof r.start === 'number' ? r.start : Date.parse(r.ts);
        if (!Number.isFinite(ts) || ts < since) continue;
        const agent = r.agent === null || r.agent === undefined || r.agent === 'main' ? 'main' : String(r.agent);
        if (r.t === 'req' && r.ok !== false) out.rows.push({ session: r.session, agent, ts, model: r.model, in: r.in, cr: r.cr, cw: r.cw, cw5: r.cw5, cw1: r.cw1, out: r.out, stop: r.stop || null, kind: r.kind || null });
        else if (r.t === 'compact') out.compactions.push({ session: r.session, agent, ts, trigger: r.trigger || null });
      }
    }
  }
  for (const n of (listDir(dataDir) || []).filter((x) => /^events(-mod-.+|-\d+)?\.jsonl$/.test(x))) {
    if (over()) break;
    const f = path.join(dataDir, n);
    if (!fresh(f)) continue;
    for (const line of tailText(f, maxBytes).split('\n')) {
      if (!line.includes('"component"')) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch (err) {
        continue;
      }
      if (!e || typeof e !== 'object') continue;
      const ok = (e.component === 'keepalive' && e.action === 'ic-seen') || (e.component === 'prefix' && e.action === 'listing') || e.component === 'hint' || (e.component === 'ttl' && e.action === 'auto') || (e.component === 'lifecycle' && e.action === 'not-applied' && e.reason === 'helper not set') || (e.component === 'lifecycle' && e.action === 'applied' && ((!!e.switches && typeof e.switches === 'object' && e.switches.CLAUDE_CODE_PROMPT_CACHE_TTL !== undefined) || e.stepGuard === true));
      if (ok && Date.parse(e.ts) >= since) out.events.push(e);
    }
  }
  return out;
}

// How many idle compactions the mod saw on this Claude Code version: the count in `<data>/keepalive/ic-<version>.json`
// (`{ v: 1, fired, lastAt }`), 0 for no file, another version, or a damaged or oversized one. Bounded; never throws.
export function icFiredOf(dataDir, version) {
  try {
    if (!dataDir || typeof version !== 'string' || !/^[0-9A-Za-z._+-]{1,70}$/.test(version)) return 0;
    const f = path.join(dataDir, 'keepalive', `ic-${version}.json`);
    if (fs.statSync(f).size > 4096) return 0;
    const j = JSON.parse(tailText(f, 4096));
    return j && j.v === 1 && Number.isInteger(j.fired) && j.fired > 0 ? j.fired : 0;
  } catch (e) {
    return 0;
  }
}

// Everything, as data: { rows: [{ level, check, detail, fix? }], components: [...], overall, ... }.
// `settings` (tests): the settings env sources to use instead of reading the files (settingsEnvSources).
export function diagnose({ args = parseArgs([]), env = process.env, nowMs = Date.now(), selftest = true, settings = null } = {}) {
  const t0 = Date.now();
  const rows = [];
  const add = (level, check, detail, fix) => rows.push({ level, check, detail, ...(fix ? { fix } : {}) });
  // 1. Environment.
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add(nodeMajor >= 20 ? 'ok' : 'fail', 'node', `v${process.versions.node}${nodeMajor >= 20 ? '' : ' (the plugin needs Node 20 or newer)'}`, nodeMajor >= 20 ? null : 'install Node 20 or newer (the hooks run `node`)');
  const picked = pickDataDir(args.data, env, args.pluginData);
  const dataDir = picked.error ? null : picked.dir;
  const eng = engineOf(args, env, dataDir);
  // the settings files' env blocks and flags, read once (the keep-alive row, the environment notes and the advice rows use them)
  let settingsSrcs = Array.isArray(settings) ? settings : null;
  if (!settingsSrcs) {
    try {
      settingsSrcs = settingsEnvSources(env, typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : process.cwd());
    } catch (e) {
      settingsSrcs = [];
    }
  }
  const adviceFlags = {};
  for (const k of ['idleCompaction', 'autoCompactEnabled']) {
    const s = settingsSrcs.find((x) => x && typeof x[k] === 'boolean');
    if (s) adviceFlags[k] = s[k];
  }
  // agent teams on: the step guard does not act (the process window is shared with teammates): the `price step` row says so
  const teamsVar = variableSource('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS', env, settingsSrcs);
  if (teamsVar && core.teamsOn(teamsVar.value))adviceFlags.agentTeams = true;
  const bashCap = settingsSrcs.find((x) => x && typeof x.bashOutputMaxChars === 'number');
  if (bashCap) adviceFlags.bashOutputMaxChars = bashCap.bashOutputMaxChars;
  const adviceLookup = (name) => variableSource(name, env, settingsSrcs);
  const known = eng.version ? compat.KNOWN[eng.version] : null;
  const knownGood = !!(known && known.components.length);
  add(eng.version ? 'ok' : 'note', 'claude code', eng.version ? `${eng.version} (from ${eng.source}); ${knownGood ? `in the compat table: ${known.components.length} components known good` : `${known ? 'in the compat table without known-good components' : 'not in the compat table'}: components verify themselves on first use (reference ${compat.REFERENCE_VERSION})`}` : eng.source);
  // 2. Packaging.
  const pj = readJson(path.join(ROOT, '.claude-plugin', 'plugin.json'));
  const hj = readJson(path.join(ROOT, 'hooks', 'hooks.json'));
  const problems = [];
  if (!pj || typeof pj.version !== 'string') problems.push('.claude-plugin/plugin.json unreadable');
  let hookCount = 0;
  if (!hj || !hj.hooks) problems.push('hooks/hooks.json unreadable');
  else {
    for (const groups of Object.values(hj.hooks)) {
      for (const g of groups || []) {
        for (const h of g.hooks || []) {
          hookCount++;
          const name = Array.isArray(h.args) ? h.args[1] : null;
          if (!name || !HANDLERS[name]) problems.push(`hooks.json names a handler that does not exist: ${name}`);
        }
      }
    }
    for (const m of hj.modules || []) if (!fs.existsSync(path.join(ROOT, 'hooks', m))) problems.push(`module ${m} missing`);
  }
  for (const s of ['hook.mjs', 'profile.mjs', 'stats.mjs', 'doctor.mjs']) if (!fs.existsSync(path.join(ROOT, 'scripts', s))) problems.push(`scripts/${s} missing`);
  const commands = (listDir(path.join(ROOT, 'commands')) || []).filter((n) => n.endsWith('.md'));
  add(problems.length ? 'fail' : 'ok', 'plugin files', problems.length ? problems.join('; ') : `plugin ${pj.version}; ${hookCount} command hooks, every handler present; mod ${(hj.modules || []).join(', ')}; commands ${commands.map((c) => c.replace(/\.md$/, '')).join(', ')}`, problems.length ? `reinstall the plugin (its own files are incomplete): claude plugin validate --strict ${ROOT}` : null);
  // 3. Data folder.
  let saltOk = false;
  if (!dataDir) add('note', 'data folder', picked.error, 'start one Claude Code session with the plugin enabled (it makes the folder), or pass --data <dir>');
  else if (!fs.existsSync(dataDir)) add('note', 'data folder', `${dataDir} does not exist yet`, 'start one Claude Code session with the plugin enabled (it makes the folder)');
  else if (picked.legacy) add('note', 'data folder', `${dataDir}: the data folder of 0.4.6, read only (this plugin writes nothing into it; no write check made)`, 'start one Claude Code session with usage-saver enabled (it makes its own folder)');
  else {
    let writable = false;
    const probe = path.join(dataDir, `.doctor-probe-${process.pid}`);
    try {
      fs.writeFileSync(probe, 'x');
      fs.rmSync(probe, { force: true });
      writable = true;
    } catch (e) {
      writable = false;
    }
    let mode = null;
    try {
      mode = fs.statSync(dataDir).mode & 0o777;
    } catch (e) {
      mode = null;
    }
    const size = folderSize(dataDir);
    let free = null;
    try {
      const s = fs.statfsSync(dataDir);
      free = Number(s.bavail) * Number(s.bsize);
    } catch (e) {
      free = null;
    }
    const level = !writable ? 'warn' : mode !== null && (mode & 0o002) ? 'warn' : free !== null && free < 200 * 1048576 ? 'warn' : 'ok';
    const detail = `${dataDir}: ${writable ? 'writable' : 'NOT writable (spills, records and state are lost; every lever passes through)'}, mode ${mode === null ? '?' : mode.toString(8).padStart(3, '0')}${mode !== null && mode & 0o002 ? ' (anyone can write)' : ''}, ${mb(size.bytes)} in ${size.files}${size.cut ? '+' : ''} files, ${free === null ? 'free space unknown' : `${mb(free)} free`}`;
    const fix = !writable ? `chmod u+rwx ${dataDir}` : mode !== null && mode & 0o002 ? `chmod o-w ${dataDir}` : free !== null && free < 200 * 1048576 ? 'free disk space (spills need room; full disks make every lever pass through)' : null;
    add(level, 'data folder', detail, fix);
    const salt = readText(path.join(dataDir, 'state', 'telemetry-salt'));
    saltOk = typeof salt === 'string' && /^[0-9a-f]{32}$/.test(salt.trim());
    if (salt === null) add('note', 'telemetry salt', 'none yet (made at the next session start)');
    else add(saltOk ? 'ok' : 'warn', 'telemetry salt', saltOk ? 'present' : 'malformed (path hashes are not salted)', saltOk ? null : `rm ${path.join(dataDir, 'state', 'telemetry-salt')}   # a new one is made at the next session start; older hashes then join nothing`);
  }
  // 4. Config and policy.
  const r = io.loadConfig({ dataDir, env });
  const pol = io.loadPolicies({ dataDir });
  const cfg = r.config;
  // WP5 round 3: the cells of the checks below read a model's class through the data folder's learned cards.
  const cfgCards = cardConfig(cfg, r.explicit, dataDir);
  const cfgFile = dataDir ? path.join(dataDir, 'config.json') : null;
  if (r.readErrors && r.readErrors.length) add('warn', 'config', `${r.readErrors.map((e) => core.clip(e, 160)).join('; ')}: your settings are not in force (rules, switches and shaping hold back)`, r.readErrors.some((e) => e.startsWith('USAGE_SAVER_CONFIG:')) ? 'fix or unset USAGE_SAVER_CONFIG (the file it names, or its inline JSON)' : cfgFile ? 'fix the JSON of config.json in the data folder, or move it away (the profile defaults then apply)' : null);
  else if (r.errors.length) add('warn', 'config', `${r.errors.length} value(s) refused and replaced by defaults: ${r.errors.slice(0, 3).map((e) => core.clip(e, 120)).join('; ')}`, '/usage-saver:profile show   (lists each problem; /usage-saver:profile unset <key> removes one)');
  else add('ok', 'config', `${r.sources.join(' <- ')}${r.notes.length ? `; ${r.notes.length} note(s)` : ''}`);
  // 0.5.0: effort.* in config.json, either EFFORT variable and PROFILE=lean are read and ignored (a note, never a warning).
  const retiredEffort = r.notes.filter((n) => n.includes(core.RETIRED_EFFORT_NOTE));
  if (retiredEffort.length) add('note', 'retired settings', retiredEffort.map((n) => core.clip(n, 200)).join('; '), 'remove them: /usage-saver:profile unset effort   (the variables: unset them in your shell or settings)');
  // 0.5.0 R1.2: what 0.4.6 left that is still read for one version (names and paths only, never a value): its
  // variable names, its keep-file, its data folder. One note row, never a warning.
  const oldNames = [];
  const oldVars = core.legacyEnvUse(env, [...core.SAVER_ENV, 'EFFORT']).read;
  if (oldVars.length) oldNames.push(`old variable names read: ${oldVars.join(', ')} (use the ${core.ENV_PREFIX}* names)`);
  if (picked.legacy) oldNames.push(`data folder of 0.4.6 in use: ${picked.dir} (it is read until a ${core.DATA_PREFIX} folder exists)`);
  if (pol.errors.length) add('warn', 'policy', `${pol.errors.slice(0, 3).map((e) => core.clip(e, 140)).join('; ')}: no rules text, switch or shaping acts until it is fixed`, pol.overlayFile && fs.existsSync(pol.overlayFile) ? '/usage-saver:profile reset --all   (keeps the overlay as policy.json.bak)' : `reinstall the plugin (a shipped policy file is broken): claude plugin validate --strict ${ROOT}`);
  else add('ok', 'policy', `${policy.PROFILE_LAYERS[cfg.profile] ? policy.PROFILE_LAYERS[cfg.profile].map((n) => policy.POLICY_FILES[n]).join(' + ') || 'none (profile off)' : '?'}; overlay ${pol.overlay ? `${pol.overlay.rules.length} rule(s)` : 'none'}`);
  // 0.5.0 WP4 (R4.1, R4.5, R4.7): the optional hunter pack. Never a warning or a failure: a note says what is found.
  for (const row of hunterPackRows({ cfg, explicit: r.explicit, pol, env })) add(row.level, row.check, row.detail, row.fix || null);
  // 0.5.0 R1.5 (D9): the old plugin loaded in this session too. Read only; a read that fails is "no other saver".
  {
    let other = null;
    try {
      const cdir = core.configDirFromEnv(env, process.platform);
      const cwd = typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR !== '' ? env.CLAUDE_PROJECT_DIR : typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : process.cwd();
      other = core.otherSaverOf(io.otherSaverInputs({ env, cwd, cfgDir: cdir, osPlatform: process.platform, sessionId: args.session || null }));
    } catch (e) {
      other = null;
    }
    if (other) {
      const fix = other.via === '--plugin-dir' ? 'start Claude Code without --plugin-dir for the old plugin, then restart Claude Code' : `disable the old plugin: claude plugin disable ${other.id === core.OLD_PLUGIN_NAME ? `${core.OLD_PLUGIN_NAME}@<marketplace> (see: claude plugin list)` : other.id} (or /plugin), then restart Claude Code`;
      add('fail', 'two savers', `${other.id} is on too (${other.via}): usage-saver stays off in sessions that load both`, fix);
    }
  }
  const safe = core.safeMode(cfg);
  add('ok', 'profile', `${cfg.disabled ? 'DISABLED (fully inert)' : cfg.profile}${r.explicit.profile ? ` (from ${r.explicit.profile})` : ''}; safe mode ${safe ? 'ON: class B components off' : 'off'}`);
  // 0.5.0 WP7 W4: the code lines (rules.code) of the base cell, and whether the user's own text replaces them.
  {
    let value = null;
    let forcedOff = false;
    try {
      const res = policy.resolveCell({ cell: policy.makeCell({}, cfgCards), cfg, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
      value = res.knobs['rules.code'] ? res.knobs['rules.code'].value : null;
      forcedOff = !!(res.knobs['rules.code'] && res.knobs['rules.code'].source === 'constraint:safe');
    } catch (e) {
      value = null;
    }
    const facts = rulesLib.CODE_FACTS[value];
    if (!core.leversOn(cfg)) add('ok', 'code lines', `not acting (${cfg.disabled ? 'disabled' : 'profile off'})`);
    else if (cfg.rules && (cfg.rules.textFile || cfg.rules.text)) add(facts ? 'note' : 'ok', 'code lines', 'rules.code has no effect: rules.textFile / rules.text replaces the built-in block', facts ? 'to use the code lines, unset your own text: /usage-saver:profile unset rules.text   (and rules.textFile)' : null);
    else if (forcedOff) add('ok', 'code lines', 'off (safe mode keeps the code lines off; rules.code is not used there)');
    else if (facts) add('ok', 'code lines', `${value} (${facts.lines} lines, ${facts.chars} chars, about ${facts.tokens} tokens), sent with the rules text to main sessions and to agents that write code. The notes say that nothing in them trims input handling, error handling, security checks, accessibility, tests or anything the task asks for. Off: /usage-saver:profile set rules.code off`);
    else add('ok', 'code lines', 'off. Three notes that ask for no unrequested code and for what exists before new code; not sent. On: /usage-saver:profile set rules.code min');
  }
  // B7: the compaction instructions (the shipped text, the project keep-file of this folder) and the stub
  // answer's opt-in (an explicit compaction.onAuto, or a policy rule that sets it).
  const stubOptIn = (r.explicit && r.explicit['compaction.onAuto'] && cfg.compaction && cfg.compaction.onAuto === 'stub') || [...((pol.overlay && pol.overlay.rules) || []), ...(policy.PROFILE_LAYERS[cfg.profile] || []).flatMap((n) => ((pol.shipped && pol.shipped[n] && pol.shipped[n].rules) || []))].some((rule) => rule && rule.set && rule.set['compaction.onAuto'] === 'stub');
  {
    let text = null;
    try {
      text = fs.readFileSync(path.join(ROOT, 'config', 'compact', compact.INSTRUCTIONS_FILE), 'utf8');
    } catch (e) {
      text = null;
    }
    const g = compact.parseInstructions(text);
    // 0.5.0 R1.2: the first of the keep-files that exists (`.usage-saver/` first, 0.4.6's old folder as a fallback).
    const keepBase = typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : process.cwd();
    let keep = 'no project keep-file here';
    for (const rel of compact.KEEP_FILES) {
      const keepPath = path.join(keepBase, rel);
      let raw = null;
      try {
        raw = fs.readFileSync(keepPath, 'utf8');
      } catch (e) {
        continue;
      }
      const k = compact.keepText(raw, rel);
      if (rel !== compact.KEEP_FILE) oldNames.push(`old keep-file in use: ${keepPath} (old folder name; rename it to ${compact.KEEP_FILE})`);
      keep = k.text ? `project keep-file ${keepPath} (${k.chars} chars${k.cut ? `, over ${compact.KEEP_MAX_CHARS}: cut, the rest stays in the file` : ''})` : `project keep-file ${keepPath} not used (${k.problem})`;
      break;
    }
    // 0.5.0: a window the plugin or the user asks for (a config key, a rule of the profile or the overlay, the variable).
    const windowWanted = (r.explicit['window.tokens'] && cfg.window && cfg.window.tokens != null) || [...((pol.overlay && pol.overlay.rules) || []), ...(policy.PROFILE_LAYERS[cfg.profile] || []).flatMap((n) => ((pol.shipped && pol.shipped[n] && pol.shipped[n].rules) || []))].some((rule) => rule && rule.set && rule.set['window.tokens'] != null) || (typeof env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === 'string' && env.CLAUDE_CODE_AUTO_COMPACT_WINDOW.trim() !== '');
    const waitWord = windowWanted ? 'one-round wait after a tool round: bounded by the firing point in force' : "one-round wait after a tool round: inert at Claude Code's own window (no window is in force or wanted)";
    if (!g.text) add('warn', 'compaction', `summary instructions text unusable (${g.problem}): native compactions run with the engine's prompt alone`, `reinstall the plugin: claude plugin validate --strict ${ROOT}`);
    else add('ok', 'compaction', `summary instructions ${text && crypto.createHash('sha256').update(text).digest('hex') === compact.INSTRUCTIONS_SHA256 ? 'as shipped' : 'edited'} (${g.text.length} chars, seven parts); ${keep}; stub answer ${stubOptIn ? `opted in (compaction.onAuto stub; verified on first use; Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.2, Mythos 5.2, Opus 4.8${core.stubModelsExtra(cfg).length ? ` and compaction.stubModelsExtra ${core.stubModelsExtra(cfg).join(', ')}` : ''} only)` : 'off (native summary; opt in: /usage-saver:profile set compaction.onAuto stub)'}; ${waitWord}`);
  }
  if (oldNames.length) add('note', 'old names', oldNames.join('; '), 'move to the new names (0.5.0 reads the old ones for this version only)');
  // B9: the lifecycle advice of this profile (base cell; per-cell values: /usage-saver:profile cell) and this
  // session's ledger mirror.
  {
    const optIn = (k) => (r.explicit && r.explicit[k]) || [...((pol.overlay && pol.overlay.rules) || []), ...(policy.PROFILE_LAYERS[cfg.profile] || []).flatMap((n) => ((pol.shipped && pol.shipped[n] && pol.shipped[n].rules) || []))].some((rule) => rule && rule.set && rule.set[k] !== undefined && rule.set[k] !== null && rule.set[k] !== false);
    const sid = args.session || (typeof env.CLAUDE_CODE_SESSION_ID === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(env.CLAUDE_CODE_SESSION_ID) ? env.CLAUDE_CODE_SESSION_ID : null);
    let mirror = 'no ledger file for this session yet';
    if (dataDir && sid) {
      try {
        const v = JSON.parse(fs.readFileSync(path.join(dataDir, 'state', core.shortId(sid), 'ledger.json'), 'utf8'));
        mirror = `ledger: ${Array.isArray(v.agents) ? v.agents.length : 0} loop(s), written ${typeof v.savedAt === 'number' ? new Date(v.savedAt).toISOString().slice(11, 19) : '?'} UTC`;
      } catch (e) {
        mirror = 'no ledger file for this session yet';
      }
    } else if (!sid) mirror = 'ledger: run inside a session to see it';
    // 0.4.1 item 3: the refuse-once mode, resolved for a representative cell (review Opus F9: rule order and `when`
    // count, as for keep-alive below): a Fable teammate at 250k with agent teams on; an Opus one when it differs.
    const refuseOf = (model) => {
      try {
        const res = policy.resolveCell({ cell: policy.makeCell({ model, kind: 'teammate', kindGroup: 'teammate', ctxTokens: 250000, teams: true }, cfgCards), cfg, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
        return res.active && res.knobs['resume.refuseOnce'] ? res.knobs['resume.refuseOnce'].value : false;
      } catch (e) {
        return null;
      }
    };
    const refuseWordOf = (m) => (m === true ? 'on (never in claude -p, never for a running agent)' : m === 'with-handoff' ? 'on for agents that declared a handoff file that exists (never in claude -p, never for a running agent; always: /usage-saver:profile set resume.refuseOnce true)' : m === null ? 'unknown (the policy could not be resolved)' : 'off (opt in: /usage-saver:profile set resume.refuseOnce with-handoff)');
    // 0.5.0 R2.3: claude.ai connectors for agents, resolved for a teammate cell (kept unless an opt-in sets it).
    const connWord = (() => {
      try {
        const res = policy.resolveCell({ cell: policy.makeCell({ model: 'claude-fable-5-2', kind: 'teammate', kindGroup: 'teammate', teams: true }, cfgCards), cfg, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
        const k = res.active ? res.knobs['prefix.agentConnectors'] : null;
        if (k && k.value === 'drop-unmentioned') return `left out unless named (${k.source})`;
        const sets = (rule) => rule && rule.set && rule.set['prefix.agentConnectors'] === 'drop-unmentioned';
        const some = (cfg.prefix && cfg.prefix.agentConnectors === 'drop-unmentioned') || [...((pol.overlay && pol.overlay.rules) || []), ...(policy.PROFILE_LAYERS[cfg.profile] || []).flatMap((n) => ((pol.shipped && pol.shipped[n] && pol.shipped[n].rules) || []))].some(sets);
        return some ? 'left out unless named for some cells' : `kept (${k ? k.source : 'default'})`;
      } catch (e) {
        return 'unknown';
      }
    })();
    const refuseFable = refuseOf('claude-fable-5-2');
    const refuseOpus = refuseOf('claude-opus-5-5');
    const refuseWord = refuseFable === refuseOpus ? refuseWordOf(refuseFable) : `Fable teammates ${refuseWordOf(refuseFable)}, Opus teammates ${refuseWordOf(refuseOpus)}`;
    if (!core.leversOn(cfg)) add('ok', 'lifecycle', `advice off (${cfg.disabled ? 'disabled' : 'profile off'}); ${mirror}`);
    else add('ok', 'lifecycle', `stale-wake advice ${optIn('resume.adviceMinContext') ? 'on' : 'off'}; refuse-once ${safe ? 'off (safe mode)' : refuseWord}; rotation and before-lapse lines ${optIn('rotate.adviceAtContext') || optIn('rotate.adviceAtRequests') ? 'on for some cells' : 'off'}; notes to running agents ${optIn('rotate.noteAtContext') ? 'on for some cells' : 'off'}; spawn-size note ${optIn('spawn.noteAtFileTokens') ? 'on' : 'off'}; claude.ai connectors for agents: ${safe ? 'kept (safe mode)' : connWord}; ${mirror}`);
    // 0.4.6 item 3 (report only): the note and advice thresholds at or above the compaction point of the window in
    // force (they never fire, so they are effectively off; nothing changes them).
    if (core.leversOn(cfg)) {
      const pid0 = pidOf(env);
      const hb0 = dataDir && pid0 ? lifecycle.parseHeartbeat(readText(lifecycle.processHeartbeatPath(dataDir, pid0))) : null;
      const fromHb = hb0 && hb0.switches && typeof hb0.switches === 'object' ? lifecycle.switchesInForce(hb0.switches).CLAUDE_CODE_AUTO_COMPACT_WINDOW : undefined;
      const raw = typeof env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === 'string' && env.CLAUDE_CODE_AUTO_COMPACT_WINDOW.trim() !== '' ? env.CLAUDE_CODE_AUTO_COMPACT_WINDOW : fromHb;
      add(...contextThresholdsRow({ raw, source: raw === undefined ? null : raw === fromHb && raw !== env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ? 'heartbeat' : 'environment', cfg, explicit: r.explicit, pol }));
    }
  }
  // B9b / B9c: keep-alive and the cold-time cut of this profile (resolved for representative cells), this
  // session's pings and the data folder's measured keep-alive net.
  {
    const sid = args.session || (typeof env.CLAUDE_CODE_SESSION_ID === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(env.CLAUDE_CODE_SESSION_ID) ? env.CLAUDE_CODE_SESSION_ID : null);
    const knobsOf = (facts) => {
      try {
        const res = policy.resolveCell({ cell: policy.makeCell(facts, cfgCards), cfg, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
        return res.active ? res.knobs : null;
      } catch (e) {
        return null;
      }
    };
    const v = (k, p) => (k && k[p] ? k[p].value : null);
    const fab = knobsOf({ model: 'claude-fable-5-2', kind: 'main-interactive', kindGroup: 'main', ctxTokens: 150000 });
    const opus = knobsOf({ model: 'claude-opus-5-5', kind: 'main-interactive', kindGroup: 'main', ctxTokens: 150000 });
    const sub = knobsOf({ model: 'claude-fable-5-2', kind: 'subagent-resumed', kindGroup: 'subagent', ctxTokens: 250000 });
    const conf = ka.kaConfig(cfg);
    let mine = 'no keep-alive state for this session yet';
    if (dataDir && sid) {
      const st0 = ka.parseState(readText(path.join(dataDir, 'state', core.shortId(sid), 'keepalive.json')));
      // Fix round 5: periods settled without a price (pings on the price bound) have no dollar; they are named, never shown as $0.
      if (st0) {
        // Fix round 5b (N4): pings of an idle period that has not settled yet on the price bound (usd null, with usage) have no dollar.
        const open = st0.idles.reduce((n, i) => n + i.pings.filter((p) => p && p.usd === null && p.usage === true).length, 0);
        const noUsd = open > 0 || (st0.totals.pingUsd === 0 && st0.totals.unpriced > 0);
        mine = `this session: ${st0.totals.pings} ping(s)${open > 0 ? ` (${open} ping(s) on the price bound)` : noUsd ? '' : ` ($${st0.totals.pingUsd.toFixed(4)})`}, ${st0.totals.periods} idle period(s) settled, ${st0.totals.bridged} bridged${st0.totals.periods > 0 || (st0.totals.unpriced === 0 && open === 0) ? ` ($${st0.totals.avoidUsd.toFixed(4)} re-write avoided)` : ''}${st0.totals.unpriced > 0 ? ` (${st0.totals.unpriced} period(s) without a price)` : ''}`;
      }
    } else if (!sid) mine = 'run inside a session to see its pings';
    const kdir = dataDir ? path.join(dataDir, 'keepalive') : null;
    const texts = [];
    for (const n of ((kdir && listDir(kdir)) || []).filter((x) => x.endsWith('.json') && !x.startsWith('ic-')).slice(0, ka.NET_MAX_FILES)) {
      const t = readText(path.join(kdir, n));
      if (typeof t === 'string') texts.push(t);
    }
    const net = ka.netGuard(texts, nowMs);
    // B9b review F2: judged per class (main / agent); the agent class also pauses after 4 settled periods none of
    // which bridged a lapse.
    const classText = (c, label) => {
      const x = net[c];
      if (!x || (!x.periods && !x.unpriced)) return null;
      const unp = x.unpriced ? ` (${x.unpriced} period(s) without a price)` : '';
      const dollars = x.periods ? `${x.periods} idle period(s), ${x.bridged} bridged, pings $${x.pingUsd.toFixed(4)} vs re-writes avoided $${x.avoidUsd.toFixed(4)} (net $${x.netUsd.toFixed(4)})` : 'no priced idle period';
      return `${label} ${dollars}${unp}${x.paused ? `: PAUSED (${x.why === 'never-bridged' ? 'no idle period bridged a lapse' : 'pings cost more than they saved'})` : x.pausedUnpriced ? ': PAUSED for models without a price (no idle period bridged a lapse)' : ''}`;
    };
    const parts = [classText('main', 'main:'), classText('agent', 'subagents:')].filter(Boolean);
    const netText = parts.length ? `data folder (30 days): ${parts.join('; ')}` : net.pingUsd > 0 ? `data folder (30 days): pings $${net.pingUsd.toFixed(4)}, no idle period settled yet` : 'data folder: no settled idle period with pings yet';
    let today = null;
    if (kdir) {
      const dn = listDir(path.join(kdir, `day-${ka.dayKey(nowMs)}`));
      today = Array.isArray(dn) ? dn.filter((n) => ka.isClaim(n)).length : 0;
    }
    const mainOn = v(fab, 'keepalive.enabled') === true;
    const pings = (k) => v(k, 'keepalive.maxPings');
    const kTok = (n) => (typeof n === 'number' ? `${Math.round(n / 1000)}k` : '?');
    if (!core.leversOn(cfg)) add('ok', 'keep-alive', `off (${cfg.disabled ? 'disabled' : 'profile off'})`);
    else
      add(
        net.paused || net.pausedUnpriced ? 'warn' : 'ok',
        'keep-alive',
        `interactive main ${mainOn ? `on: up to ${pings(fab)} pings per idle period (${pings(opus)} on Opus / Sonnet 5.5) from ${kTok(v(fab, 'keepalive.minContext'))} tokens, 1h cache only${advice.idleCompactionOff({ lookup: adviceLookup, flags: adviceFlags }) ? '' : `; the first ping of a break waits until after Claude Code's idle compaction moment (${Math.round((ka.IC_SHARE * TTL_1H_MIN) + (ka.IC_LATE_MS + ka.IC_WAIT_MS) / 60000)} minutes on a 1h cache) from contexts of ${Math.round((advice.idleMinTokens({ lookup: adviceLookup }) * ka.IC_CTX_MARGIN) / 1000)}k tokens (${Math.round(ka.IC_CTX_MARGIN * 100)}% of the ${advice.idleMinTokens({ lookup: adviceLookup }).toLocaleString('en-US')} tokens idle compaction acts from)`}` : safe ? 'off (safe mode)' : 'off'}; resumed subagents ${v(sub, 'keepalive.enabled') === true ? `on from ${kTok(v(sub, 'keepalive.minContext'))} (one-shot and background subagents off)` : 'off'}; never in claude -p, never a teammate; stops at ${conf.stopAtUsagePercent}% of a rate-limit window (figures over ${conf.usageFreshMinutes} min old: at ${conf.stopAtUsagePercent - conf.usageStaleMarginPct}%; over 65 min old or none: no ping), after ${conf.maxPingsPerSession} pings per session and ${conf.maxPingsPerDay} a day in this data folder (today: ${today === null ? '?' : today}), when the person types, when a ping would cost over ${Math.round(conf.maxPingShare * 100)}% of the re-write it prevents, and never within 124k of the model's limit (near-limit)${conf.netGuard ? '' : '; net guard off'}; ${mine}; ${netText}`,
        net.paused || net.pausedUnpriced ? `the plugin pauses keep-alive itself while this holds; to stop it for good: /usage-saver:profile set keepalive.enabled false` : null,
      );
    const coldMain = v(fab, 'compaction.onCold');
    const coldSub = v(sub, 'compaction.onCold');
    if (!core.leversOn(cfg)) add('ok', 'cold cut', `off (${cfg.disabled ? 'disabled' : 'profile off'})`);
    else add('ok', 'cold cut', `interactive main ${coldMain && coldMain !== 'off' ? `on (${coldMain}: tool results stubbed when the person returns after the cache lapsed, from about 100k tokens)` : safe ? 'off (safe mode)' : 'off (STRONG turns it on: /usage-saver:profile strong)'}; resumed subagents ${coldSub && coldSub !== 'off' ? 'on (opt-in)' : 'off (opt-in: a policy rule for kind subagent-resumed sets compaction.onCold results)'}; only while the window in force is this plugin's own`);
  }
  // 5. The mod in this process.
  const pid = pidOf(env);
  const session = args.session || (typeof env.CLAUDE_CODE_SESSION_ID === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(env.CLAUDE_CODE_SESSION_ID) ? env.CLAUDE_CODE_SESSION_ID : null);
  let hooksOnly = false;
  if (!core.leversOn(cfg)) add('ok', 'mod', `not needed (${cfg.disabled ? 'disabled' : 'profile off'})`);
  else if (!pid) add('note', 'mod', 'not checked: run /usage-saver:doctor inside a Claude Code session to see the mod of that process');
  else {
    const hb = dataDir ? lifecycle.parseHeartbeat(readText(lifecycle.processHeartbeatPath(dataDir, pid))) : null;
    let procStart = null;
    try {
      procStart = lifecycle.procStartOf(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch (e) {
      procStart = null;
    }
    const alive = !!hb && lifecycle.heartbeatAlive(hb, { pid, procStart, sessionId: session });
    const marker = dataDir && session ? readText(path.join(dataDir, 'state', core.shortId(session), 'hooks-only.json')) : null;
    if (alive) {
      const events = Array.isArray(hb.events) ? hb.events : [];
      const same = JSON.stringify(events) === JSON.stringify(lifecycle.MOD_EVENTS);
      add(same ? 'ok' : 'warn', 'mod', `loaded in this process (pid ${pid}): ${events.length} hooks registered${same ? '' : ' (not this build: another copy of the mod?)'}, session start ${hb.outcome || '?'}${hb.skipReason ? ` (${hb.skipReason})` : ''}, heartbeat ${Math.round((nowMs - hb.atMs) / 1000)} s old`, same ? null : '/reload-plugins, or start a new session');
    } else {
      hooksOnly = marker !== null;
      add('warn', 'mod', `${marker !== null ? 'hooks-only mode in this session' : 'no heartbeat of the mod in this process'}: the mod did not load (an authoring rule, a policy that refuses mods, --safe-mode) or could not write. Running: rules, Bash spill${safe ? '' : (typeof cfg.spawnGuard.agentNameRegex === 'string' && cfg.spawnGuard.agentNameRegex !== '' ? ', spawn guard' : ', spawn guard (idle: no name pattern)')}${cfg.shape.read.refusalFallback === true && !safe ? ', the Read refusal fallback' : ''}. Off: ${compat.COMPONENT_IDS.filter((id) => compat.COMPONENTS[id].needsMod).join(', ')}`, `claude plugin validate --strict ${ROOT}   then start a new session (check /plugin for the mod)`);
    }
    // 6. Switches in force against what the config asks (a running process keeps its start decisions).
    if (dataDir) {
      const lines = switchesView(r, pol, dataDir, env);
      const differs = lines.find((l) => /^\s*differs:/.test(l));
      add(differs ? 'note' : 'ok', 'switches', differs ? differs.trim().slice(0, 300) : lines.filter((l) => /^\s{4}CLAUDE_/.test(l)).map((l) => l.trim().replace(/\s{2,}/g, ' ')).join('; ') || 'none');
    }
  }
  // 6b. 0.4.0 item 11: environment notes (report only; never warn or fail).
  let split1h = null;
  let ttlSuppressed = null;
  let hbForNotes = null; // this process's mod heartbeat (the environment notes and the main-lifetime row read it)
  {
    let hb = null;
    if (pid && dataDir) {
      const h = lifecycle.parseHeartbeat(readText(lifecycle.processHeartbeatPath(dataDir, pid)));
      hb = h && String(h.pid) === pid ? h : null;
    }
    hbForNotes = hb;
    const srcs = settingsSrcs;
    for (const x of environmentNotes({ env, settings: srcs, hb, inSession: !!args.served || env.CLAUDECODE === '1' })) add(x.level, x.check, x.detail);
    try {
      const r1h = ['ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK'].map((n) => variableSource(n, env, srcs)).find((x) => x && NOTE_TRUTHY(x.value));
      split1h = r1h ? r1h.source : null;
      // 0.4.5 FS8: what keeps the mod's alarm off (lifecycle.teammate5mAlarm): FORCE_PROMPT_CACHING_5M, the TTL variable at 5m.
      const force = variableSource('FORCE_PROMPT_CACHING_5M', env, srcs);
      const ttl = variableSource('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', env, srcs);
      ttlSuppressed = force && NOTE_TRUTHY(force.value) ? `FORCE_PROMPT_CACHING_5M (${force.source})` : ttl && typeof ttl.value === 'string' && ttl.value.trim().toLowerCase() === '5m' ? `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=5m (${ttl.source})` : null;
    } catch (e) {
      split1h = null;
    }
  }
  // 6c. Advice (pull only): what the last 7 days of the user's own records say could still be recovered. Never counted as a saving.
  try {
    const recs = adviceRecords(dataDir, nowMs);
    const opp = advice.opportunityOf({ rows: recs.rows, prices: cfgCards.stats.pricesPerMTok, lookup: adviceLookup, flags: adviceFlags, events: recs.events, compactions: recs.compactions, icFired: icFiredOf(dataDir, eng.version) });
    for (const x of opp.rows) rows.push({ level: x.level, check: x.check, detail: recs.partial ? `${x.detail} (partial: the time budget ended before every record was read)` : x.detail, ...(x.fix ? { fix: x.fix } : {}), ...(x.figureUsd ? { figureUsd: x.figureUsd } : {}), tier: x.tier });
    // 0.5.0 `ttl.main`: the main cache lifetime row (what the knob asks for each kind of session, what is yours, what the records say)
    try {
      const askOf = (kind) => {
        const res = policy.resolveCell({ cell: policy.makeCell({ kind }, cfgCards), cfg, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
        return res.active && res.knobs['ttl.main'] ? res.knobs['ttl.main'].value : null;
      };
      const srcs2 = settingsSrcs;
      const userNames = [];
      // a value equal to the plugin's own switch in force (this process's heartbeat) is the plugin's, not the user's
      const inForce = hbForNotes && hbForNotes.switches && typeof hbForNotes.switches === 'object' ? lifecycle.switchesInForce(hbForNotes.switches) : {};
      const isOurs = (n, x) => !!x && inForce[n] !== undefined && inForce[n] === x.value;
      for (const n of ['CLAUDE_CODE_PROMPT_CACHE_TTL', 'FORCE_PROMPT_CACHING_5M', 'DISABLE_PROMPT_CACHING']) {
        const x = variableSource(n, env, srcs2);
        if (x && !isOurs(n, x) && (n === 'CLAUDE_CODE_PROMPT_CACHE_TTL' || NOTE_TRUTHY(x.value))) userNames.push(`${n} (${x.source})`);
      }
      const ks = (srcs2 || []).find((x) => x && typeof x.promptCacheTtl === 'string');
      if (ks) userNames.push(`promptCacheTtl (settings ${ks.label})`);
      const hv = variableSource('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', env, srcs2);
      const e1h = variableSource('ENABLE_PROMPT_CACHING_1H', env, srcs2);
      const applied = { '5m': 0, '1h': 0, interactive5m: 0, differ: 0 };
      const picks = {};
      // distinct sessions (a reload writes another applied line for the same session)
      const seenApplied = new Set();
      const seenDiffer = new Set();
      for (const e of recs.events) {
        if (e.component === 'lifecycle' && e.action === 'not-applied') {
          const k = String(e.session);
          if (!seenDiffer.has(k)) {
            seenDiffer.add(k);
            applied.differ++;
          }
          continue;
        }
        if (e.component === 'ttl' && e.action === 'auto' && typeof e.why === 'string') picks[`${e.pick === '5m' ? '5m' : 'keep'}/${e.why.slice(0, 20)}`] = (picks[`${e.pick === '5m' ? '5m' : 'keep'}/${e.why.slice(0, 20)}`] || 0) + 1;
        if (e.component === 'lifecycle' && e.action === 'applied' && e.switches && ['set', 'reSet', 'kept'].some((k) => Array.isArray(e[k]) && e[k].includes('CLAUDE_CODE_PROMPT_CACHE_TTL'))) {
          const v = e.switches.CLAUDE_CODE_PROMPT_CACHE_TTL;
          const k = `${v}|${String(e.session)}`;
          if ((v === '5m' || v === '1h') && !seenApplied.has(k)) {
            seenApplied.add(k);
            applied[v]++;
            if (v === '5m' && e.interactive === true) applied.interactive5m++;
          }
        }
      }
      for (const x of mainTtlRows({ asks: { headless: askOf('main-headless'), interactive: askOf('main-interactive') }, source: r.explicit['ttl.main'] || null, user: userNames, helperUser: hv && hv.value !== undefined && !isOurs('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', hv) ?`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL (${hv.source})` : null, enable1h: e1h && NOTE_TRUTHY(e1h.value) ? e1h.source : null, applied, headless: opp.facts.headless, picks })) rows.push(x);
    } catch (e2) {
      // a report row only
    }
  } catch (e) {
    // a report row only
  }
  // 7. Components: the compat table, verdicts of this version, this session's breakers.
  const verdicts = verdictsOf(dataDir, eng.version);
  const breakers = breakersOf(dataDir, { session });
  const sessionBreakers = Object.fromEntries(breakers.filter((b) => session && b.session === core.shortId(session)).map((b) => [b.id, b]));
  const components = compat.COMPONENT_IDS.map((id) => {
    const b = sessionBreakers[id];
    const s = compat.componentState({ id, version: eng.version, verdicts: verdicts[id] || {}, breaker: b ? { tripped: b.rec } : null, safe, hooksOnly, trustNew: !!(cfg.compat && cfg.compat.trustNewVersions === true), nowMs });
    const c = compat.COMPONENTS[id];
    const relevant = core.leversOn(cfg) && (id !== 'read-fallback' || cfg.shape.read.refusalFallback === true) && (id !== 'telemetry' || (!cfg.disabled && cfg.telemetry.enabled !== false)) && (id !== 'compaction-stub' || stubOptIn);
    return { id, class: c.class, layer: c.layer, on: s.on && relevant, status: relevant ? s.status : 'not in use', reason: relevant ? s.reason : id === 'compaction-stub' ? 'opt-in (compaction.onAuto stub), not on' : id === 'read-fallback' ? 'shape.read.refusalFallback is off (default)' : 'the plugin is off or disabled', errors: b ? b.errors : 0, canary: c.canary };
  });
  const bad = components.filter((x) => ['tripped', 'breaker', 'not-effective'].includes(x.status));
  for (const x of bad) add('warn', `component ${x.id}`, `${x.status}: ${x.reason}`, x.status === 'not-effective' ? `/usage-saver:doctor reset ${x.id}   (checks it again on first use; nothing is off meanwhile)` : `/usage-saver:doctor reset ${x.id}   (back on for new agents and results; it checks itself again on first use)`);
  const unverified = components.filter((x) => x.status === 'unverified');
  // B8 review F5: the components no check can confirm stay unverified (and act); say so apart.
  const pending = unverified.filter((x) => !compat.NO_PASS_CHECK.includes(x.id));
  const noPass = unverified.filter((x) => compat.NO_PASS_CHECK.includes(x.id));
  if (unverified.length) add('note', 'verify on first use', [pending.length ? `${pending.map((x) => x.id).join(', ')}: unverified on ${eng.version || 'this version'} until a check sees them take effect (a check that cannot tell never counts as passed)` : null, noPass.length ? `${noPass.map((x) => x.id).join(', ')}: no check can see them take effect, so they stay unverified there and act (failures still switch them off)` : null].filter(Boolean).join('; '), null);
  const st = eng.version && dataDir ? readJson(compat.selftestPath(dataDir, eng.version)) : null;
  if (st && st.ok === false) add('warn', 'canary self-test', `the SessionStart self-test of ${eng.version} failed: ${(st.checks || []).filter((c) => !c.ok).map((c) => `${c.component} (${c.code})`).join(', ')}`, `reinstall the plugin, then /usage-saver:doctor reset --all`);
  const otherTrips = breakers.filter((b) => b.rec && compat.tripHolds(b.rec, nowMs) && !(session && b.session === core.shortId(session)));
  if (otherTrips.length) add('note', 'breakers (other sessions)', otherTrips.slice(0, 6).map((b) => `${b.id} in ${b.session.slice(0, 8)}… (${b.rec.reason}, ${b.rec.errors} failure(s))`).join('; '), '/usage-saver:doctor reset --all --all-versions   (clears them; each holds only for its own session)');
  // 8. Hard rule.
  const hr = hardRuleScan(dataDir, session);
  if (hr.mismatches) add('fail', 'hard rule', `${hr.mismatches} of ${hr.checked} requests of this session were sent with another effort than asked (the plugin never changes effort)`, '/usage-saver:profile disable   and report it (the hard rule is broken)');
  else if (hr.pingMismatches) add('fail', 'hard rule', `${hr.pingMismatches} of ${hr.pings} keep-alive pings of this session ran at another effort than the loop they kept warm`, '/usage-saver:profile set keepalive.enabled false   and report it (keep-alive is off for that session already)');
  else add('ok', 'hard rule', `${hr.session ? `${hr.checked} request record(s) of this session: effort sent = effort asked${hr.pings ? `; ${hr.pings} keep-alive ping(s) at the loop's own effort` : ''}` : 'no session named: nothing to scan'}; no model or thinking setting is ever written`);
  // 9. Self-test.
  if (selftest) {
    const t = runSelfTest();
    const failed = t.checks.filter((c) => !c.ok);
    add(failed.length ? 'fail' : 'ok', 'self-test', failed.length ? `${failed.length} of ${t.checks.length} golden fixtures failed: ${failed.map((c) => `${c.id} (${c.code})`).join(', ')}` : `${t.checks.length}/${t.checks.length} golden fixtures through every handler and component in ${t.ms} ms`, failed.length ? `reinstall the plugin (its shipped files fail their own fixtures): claude plugin validate --strict ${ROOT}` : null);
  }
  // 10. Health: errors of the last 7 days (codes only).
  const errs = recentErrors(dataDir, nowMs);
  const actions = Object.entries(errs.byAction).sort((a, b) => b[1].count - a[1].count);
  add(actions.length ? 'note' : 'ok', 'errors (7 days)', actions.length ? actions.slice(0, 8).map(([a, v]) => `${a} ${v.count} (${Object.entries(v.codes).map(([c, n]) => `${c} ${n}`).join(', ')})`).join('; ') + (errs.other.breaker ? `; breaker trips ${errs.other.breaker}` : '') : `none (${errs.scanned} events read); every failure passed the call through unchanged`);
  // 0.4.5 OP1(c): models outside the stub gate or the price table (report only).
  try {
    const stubRules = ((pol.overlay && !pol.overlay.rejected && pol.overlay.rules) || []).filter((x) => x && x.set && x.set['compaction.onAuto'] === 'stub' && x.when && Array.isArray(x.when.model)).map((x) => x.id);
    const st0MainKind = 'main-interactive';
    const stubAsked = (id) => {
      if (!stubOptIn) return null;
      try {
        const res = policy.resolveCell({ cell: policy.makeCell({ model: id, kind: st0MainKind }, cfgCards), cfg, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
        return res.active ? !!(res.knobs['compaction.onAuto'] && res.knobs['compaction.onAuto'].value === 'stub') : null;
      } catch (e) {
        return null;
      }
    };
    const mr = modelsRow(seenModels(dataDir, nowMs), cfgCards, { stubAsked, stubRules: stubOptIn ? stubRules : null, cards: dataDir ? cardsOf(dataDir) : [], explicit: r.explicit, now: nowMs });
    if (mr) add(mr.level, mr.check, mr.detail, mr.fix);
  } catch (e) {
    // a report row only
  }
  // 0.4.4: the teammate-5m alarm (report only).
  {
    const r = teammateTtlRow(errs.other.ttl5m, split1h, { suppressed: ttlSuppressed, reported: split1h ? modReportedSince(dataDir, TTL_ALARM_SINCE, nowMs) : false });
    if (r) add(r.level, r.check, r.detail, r.fix);
  }
  // 0.4.1 item 7: sessions that still run an older mod (a mod is loaded once per process: an install reaches a running
  // session only after its restart), and sessions whose mod repeats one error (its levers inert meanwhile).
  {
    const installed = pj && typeof pj.version === 'string' ? pj.version : null;
    const cfgDir = core.configDirFromEnv(env, process.platform);
    const alive = typeof args.procAlive === 'function' ? args.procAlive : procAlive;
    const older = installed ? runningMods(dataDir, alive, 300, nowMs).filter((m) => m.version === null || versionOlder(m.version, installed)) : [];
    if (older.length)
      add(
        'note',
        'older mods',
        older
          .slice(0, 6)
          .map((m) => `session ${m.session ? `${m.session.slice(0, 8)}…` : '?'} (pid ${m.pid}${projectOf(cfgDir, m.session) ? `, project ${projectOf(cfgDir, m.session)}` : ''}) runs mod ${m.version || 'of an unknown version'} since ${new Date(m.atMs).toISOString().slice(0, 16)}Z${m.alive === null ? ' (alive: cannot tell here)' : ''}`)
          .join('; ') + `${older.length > 6 ? `; ${older.length - 6} more` : ''}`,
        `restart those sessions to load ${installed} (a running session keeps the mod it started with; /reload-plugins reloads it in place)`,
      );
    const rep = repeatedErrorSessions(errs.sigs || new Map(), nowMs);
    if (rep.length)
      add(
        'warn',
        'repeated errors',
        rep
          .slice(0, 4)
          .map((x) => `session ${x.session.slice(0, 8)}…${projectOf(cfgDir, x.session) ? ` (project ${projectOf(cfgDir, x.session)})` : ''}: ${x.count}x ${x.config ? 'config error' : 'error'} (${Object.entries(x.actions || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a, n]) => `${a} ${n}`).join(', ')}) "${core.clip(x.signature, 100)}" from ${new Date(x.first).toISOString().slice(0, 16)}Z to ${new Date(x.last).toISOString().slice(0, 16)}Z${x.config ? ': its levers were inert all that time' : ' (each failing call passed through unchanged)'}`)
          .join('; '),
        `restart ${rep.length === 1 ? 'that session' : 'those sessions'}${installed ? ` to load ${installed}` : ''} (its mod is older than the files it reads, or broken: /usage-saver:doctor in it shows its own state)`,
      );
  }
  // B8 review F12: hook durations, p50 / p90 per hook over the last sessions; a hook waited on over 1 s at p90 is flagged.
  const hd = hookDurationStats(errs.durations);
  if (!hd.hooks.length) add('note', 'hook duration', 'no durations logged yet (each command hook logs its own from this version on)');
  else
    add(
      hd.slow.length ? 'warn' : 'ok',
      'hook duration',
      `p50 / p90 over the last ${hd.sessions} session(s): ${hd.hooks.map((h) => `${h.hook}${h.async ? ' (async)' : ''} ${h.p50} / ${h.p90} ms (${h.n})`).join('; ')}${hd.slow.length ? `; over ${SLOW_HOOK_MS} ms at p90: ${hd.slow.map((h) => h.hook).join(', ')}` : ''}`,
      hd.slow.length ? `a hook over ${SLOW_HOOK_MS} ms at p90 delays every call it runs on: check the data folder's disk (free space above, a network mount); report it with this table; /usage-saver:profile disable stops the plugin acting meanwhile` : null,
    );
  const ms = Date.now() - t0;
  add(ms < 2000 ? 'ok' : 'note', 'doctor', `ran in ${ms} ms, no model call`);
  const worst = rows.reduce((w, x) => Math.max(w, LEVELS.indexOf(x.level)), 0);
  const overall = worst >= 3 ? 'RED' : worst === 2 ? 'YELLOW' : 'GREEN';
  return { overall, rows, components, version: eng.version, dataDir, session: session ? core.shortId(session) : null, ms, hookDurations: hd };
}

// 0.4.6 item 3 (report only): the doctor row of the note and advice thresholds at or above the compaction point
// (window - 33k) of the window in force: [level, name, detail, fix]. `raw` is the window switch's value in force
// (environment or this process's heartbeat), undefined when none is set.
// 0.5.0 (WP3 S9, WP5 item 7): with no window switch in force the row describes Claude Code's own point: the figures
// the engine reported at session starts (`observed`: [{ key, threshold, window }]) or, with none, about 967k on 1M
// models and 167k on 200K models.
export function contextThresholdsRow({ raw, source = null, cfg, explicit = {}, pol, observed = [] }) {
  const window = typeof raw === 'string' && /^\d{4,7}$/.test(raw.trim()) ? Number(raw.trim()) : typeof raw === 'number' ? raw : null;
  // 0.4.6 fix 1 (FF4): the shipped profile's own thresholds above the point are its off-switches at this window (ok,
  // listed); one from the overlay (policy.json) or config.json (profile set) is the user's: a note. STRONG is
  // STANDARD plus its own file, so both are listed.
  const files = !(pol && pol.shipped && cfg) ? [] : cfg.profile === 'strong' ? [pol.shipped.standard, pol.shipped.strong] : [pol.shipped[cfg.profile]];
  const shippedRules = files.flatMap((f) => (f && Array.isArray(f.rules) ? f.rules : []));
  const overlayRules = (pol && pol.overlay && !pol.overlay.rejected && Array.isArray(pol.overlay.rules) ? pol.overlay.rules : []).map((r) => ({ ...r, id: `policy.json:${r && r.id ? r.id : '?'}` }));
  const values = {};
  if (cfg) for (const k of compact.THRESHOLD_KNOBS) if (explicit && explicit[k]) values[k] = policy.getPath(cfg, k);
  const k = (x) => (typeof x === 'number' ? `${Math.round(x / 1000)}k` : String(x));
  if (window === null) {
    if (raw !== undefined) return ['ok', 'context thresholds', `no window switch in force (CLAUDE_CODE_AUTO_COMPACT_WINDOW=${core.clip(String(raw), 20)} is not a token count): Claude Code compacts at its own point`, null];
    const seen = (Array.isArray(observed) ? observed : []).filter((x) => x && typeof x.key === 'string' && Number.isFinite(x.threshold) && x.threshold > 0 && Number.isFinite(x.window) && x.window > 0);
    const points = seen.length ? seen.map((x) => ({ label: x.key, point: x.threshold, window: x.window })) : [{ label: '1M models', point: compact.compactionPoint(1000000), window: 1000000 }, { label: '200K models', point: compact.compactionPoint(200000), window: 200000 }];
    const head = `no window switch in force: Claude Code compacts each model at its own point (${seen.length ? `observed: ${seen.map((x, i) => (i === 0 ? `${x.key} compacts at ${k(x.threshold)} (window ${k(x.window)})` : `${x.key} at ${k(x.threshold)} (window ${k(x.window)})`)).join('; ')}` : 'about 967k on 1M models, 167k on 200K models'})`;
    const shownOf = (x) => (Array.isArray(x.value) ? x.above.map(k).join('/') : k(x.value));
    const listOf = (items) => items.map((x) => `${x.rule}: ${x.knob} at ${shownOf(x)}`).join(', ');
    const per = points.map((p) => ({ p, shipped: compact.thresholdsAboveFiringPoint({ point: p.point, sources: shippedRules }).items, own: compact.thresholdsAboveFiringPoint({ point: p.point, sources: overlayRules, explicit: values }).items }));
    const shownShipped = per.filter((x) => x.shipped.length);
    const shownOwn = per.filter((x) => x.own.length);
    const parts = [...shownShipped.map((x) => `${x.p.label}: ${listOf(x.shipped)} (never fire there)`), ...shownOwn.map((x) => `${x.p.label}: ${listOf(x.own)}`)];
    if (!parts.length) return ['ok', 'context thresholds', `${head}; no note or advice threshold of this profile's rules is at or above those points`, null];
    if (!shownOwn.length) return ['ok', 'context thresholds', `${head}: ${parts.join('; ')} (all from the shipped ${cfg.profile} profile: off at that point by design, nothing to do)`, null];
    const low = Math.min(...shownOwn.map((x) => x.p.point));
    return ['note', 'context thresholds', `${head}: ${parts.join('; ')}: at or above the point they never fire (effectively off)`, `nothing to do if off is what you want; to use one: /usage-saver:profile set-cell <conditions> <knob>=<value below ${low}>`];
  }
  const shipped = compact.thresholdsAboveFiringPoint({ window, sources: shippedRules });
  const own = compact.thresholdsAboveFiringPoint({ window, sources: overlayRules, explicit: values });
  const point = shipped.point;
  const items = [...shipped.items, ...own.items];
  const head = `window ${k(window)} (CLAUDE_CODE_AUTO_COMPACT_WINDOW${source ? `, ${source}` : ''}): the engine compacts at ${k(point)}`;
  if (!items.length) return ['ok', 'context thresholds', `${head}; no note or advice threshold of this profile's rules is at or above it`, null];
  const list = items.map((x) => `${x.rule}: ${compact.aboveFiringPointLine(x.knob, x.value, point)}`).join('; ');
  if (!own.items.length) return ['ok', 'context thresholds', `${head}: ${list} (all from the shipped ${cfg.profile} profile: off at this window by design, nothing to do)`, null];
  return ['note', 'context thresholds', `${head}: ${list}`, `nothing to do if off is what you want; to use one: /usage-saver:profile set-cell <conditions> <knob>=<value below ${point}>`];
}

export function formatDoctor(d, served = false) {
  // Served in a session, Claude Code already prefixes the plugin's name.
  const L = [`${served ? 'doctor' : 'usage-saver doctor'}: ${d.overall}${d.version ? ` (Claude Code ${d.version})` : ''}`];
  const w = Math.max(...d.rows.map((x) => x.check.length));
  for (const x of d.rows) L.push(`${x.level.toUpperCase().padEnd(5)} ${x.check.padEnd(w)}  ${x.detail}`);
  L.push('components (class, state: why):');
  for (const c of d.components) L.push(`  ${c.id.padEnd(14)} ${c.class}  ${c.status}: ${c.reason}${c.errors ? ` [${c.errors} failure(s) this session]` : ''}`);
  const fixes = d.rows.filter((x) => x.fix);
  if (fixes.length) {
    L.push('to fix:');
    for (const x of fixes) L.push(`  ${x.check}: ${x.fix}`);
  }
  return L.join('\n');
}

// Clears trips and breakers. Returns the lines to print.
export function reset({ dataDir, version, session, targets, all, allVersions }) {
  const ids = all ? compat.COMPONENT_IDS : targets;
  const out = [];
  if (!dataDir) return ['no data folder: nothing to reset'];
  const versions = allVersions ? listDir(path.join(dataDir, 'compat')) || [] : version ? [version] : [];
  for (const v of versions) {
    for (const id of ids) {
      for (const kind of ['tripped', 'not-effective']) {
        const f = compat.verdictPath(dataDir, v, id, kind);
        if (fs.existsSync(f)) {
          fs.rmSync(f, { force: true });
          out.push(`removed ${kind} of ${id} on Claude Code ${v}`);
        }
      }
      // 0.4.5 FR4: the first miss a second session's miss would turn into a version verdict.
      const miss = compat.missPath(dataDir, v, id);
      if (fs.existsSync(miss)) {
        fs.rmSync(miss, { force: true });
        out.push(`removed the recorded miss of ${id} on Claude Code ${v}`);
      }
    }
  }
  const sessions = allVersions ? (listDir(path.join(dataDir, 'state')) || []).filter((n) => !n.endsWith('.json')) : session ? [core.shortId(session)] : [];
  for (const s of sessions) {
    for (const id of ids) {
      const dir = compat.breakerDir(dataDir, s, id);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        out.push(`cleared the circuit breaker of ${id} in session ${s}`);
      }
    }
  }
  if (!version && !allVersions) out.push('note: the Claude Code version is not known here, so version trips were left; use --all-versions');
  if (!session && !allVersions) out.push('note: no session named, so session breakers were left; use --all-versions for every session');
  if (!out.length) out.push(`nothing to reset for ${ids.join(', ')}`);
  out.push('a component that was off acts again for new agents and new results; running agents keep what they started with');
  return out;
}

export const DEEP_COMMAND = `cd "${ROOT}" && node --test tests/*.test.mjs`;

export const LIVE = [
  `# Smoke set for the release checklist, Haiku, run by hand; each ≈ $0.003-0.02. Data folder and workspace of your choice.`,
  `claude -p 'Run: seq 1 14000. Then grep the saved output for ^7777$. Reply DONE.' --model claude-haiku-5-5 --plugin-dir ${ROOT} --allowedTools "Bash(seq:*)" Grep Read   # rules, spill, telemetry (≈ $0.005)`,
  `claude -p 'Read GUIDE.md (a Markdown file over 24k chars) and quote the heading of section 17.' --model claude-haiku-5-5 --plugin-dir ${ROOT} --allowedTools Read   # Read shaping head + outline (≈ $0.005)`,
  `claude -p 'Call the Agent tool once (general-purpose, model haiku, prompt "Reply PONG"). Reply DONE.' --model claude-haiku-5-5 --plugin-dir ${ROOT} --allowedTools Agent   # subagent rules, names-only listing (≈ $0.007)`,
  `claude -p '/usage-saver:doctor' --plugin-dir ${ROOT}   # served by the mod: $0, no model call`,
];

export function main(argv = process.argv.slice(2), env = process.env, readStdinText = () => fs.readFileSync(0, 'utf8')) {
  let args = parseArgs(argv);
  if (args.argsStdin && !args.errors.length) {
    let words;
    try {
      words = splitArgs(readStdinText().replace(/\r?\n$/, ''));
    } catch (e) {
      console.error(`usage-saver doctor: ${e.message}\n${USAGE}`);
      return 1;
    }
    args = parseArgs([...argv.filter((x) => x !== '--args-stdin'), ...words]);
  }
  if (args.action === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (args.errors.length) {
    console.error(args.errors.join('\n') + '\n' + USAGE);
    return 1;
  }
  try {
    if (args.live) {
      console.log(LIVE.join('\n'));
      return 0;
    }
    if (args.action === 'reset') {
      const picked = pickDataDir(args.data, env, args.pluginData);
      // 0.5.0 (confirm round R1): reset deletes records; it never touches a 0.4.6 folder.
      if (picked.legacy) {
        console.error(`usage-saver: the only data folder found belongs to 0.4.6 (${path.basename(picked.dir)}); pass --data <dir>, or start one session with usage-saver first`);
        return 1;
      }
      const dataDir = picked.error ? null : picked.dir;
      const eng = engineOf(args, env, dataDir);
      const session = args.session || (typeof env.CLAUDE_CODE_SESSION_ID === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(env.CLAUDE_CODE_SESSION_ID) ? env.CLAUDE_CODE_SESSION_ID : null);
      console.log(reset({ dataDir, version: eng.version, session, targets: args.targets, all: args.all, allVersions: args.allVersions }).join('\n'));
      return 0;
    }
    const d = diagnose({ args, env });
    console.log(args.json ? JSON.stringify(d, null, 2) : formatDoctor(d, args.served));
    // B8 review F11: inside a session (served by the mod, which stops the doctor after 15 s) the tests (about
    // 25 s) are not run: the line to run them in a terminal instead.
    if (args.deep && args.served) {
      console.log(`deep: the shipped unit tests take about 25 s, longer than a command may run inside a session; in a terminal: ${DEEP_COMMAND}`);
    } else if (args.deep) {
      const tests = path.join(ROOT, 'tests');
      const files = (listDir(tests) || []).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(tests, f));
      const r = spawnSync(process.execPath, ['--test', ...files], { encoding: 'utf8', timeout: 300000 });
      const tail = String(r.stdout || '').split('\n').filter((l) => /^ℹ (tests|pass|fail)/.test(l));
      console.log(`deep: shipped unit tests ${r.status === 0 ? 'pass' : 'FAIL'}: ${tail.join(', ')}`);
      if (r.status !== 0) return 1;
    }
    return d.overall === 'RED' ? 1 : 0;
  } catch (e) {
    console.error(`usage-saver doctor: ${e && e.message ? e.message : e}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
