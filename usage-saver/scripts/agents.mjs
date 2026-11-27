#!/usr/bin/env node
// /usage-saver:agents and /usage-saver:handoff outside the mod: the agent ledger as the mod mirrors it
// (<data>/state/<session>/ledger.json), formatted with the same code the mod serves the commands with
// (lib/ledger.mjs). Used by the commands' markdown fallback (a session where the mod is not loaded, and a
// command the model invokes through the Skill tool: that path runs the markdown, not the mod's command.run
// hook - measured on 2.1.330), and from a terminal. Reads only; prints names, sizes, times and the declared
// handoff paths; starts, stops and wakes no agent.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.mjs';
import * as io from '../lib/node-io.mjs';
import * as ledger from '../lib/ledger.mjs';
import { splitArgs, cardConfig } from './profile.mjs';

export const USAGE = `usage: node agents.mjs [--session <id>] [--data <dir>] [--json]
       node agents.mjs handoff <agent> [--session <id>] [--data <dir>]
       node agents.mjs handoff --all            (every agent that has not ended, lapsed caches first, an index line first)
  The agent ledger of a session as the plugin's mod last wrote it: per agent its kind, model, effort as sent,
  context, requests, last request, idle time, cache state, status, the cost of waking it against a successor,
  and its declared handoff file ("Handoff file: <path>" in a spawn prompt or a message).
  --session   the session (default: the newest ledger in the data folder)
  --data      plugin data folder (default: $USAGE_SAVER_DATA_DIR, the plugin's own, every
              <config>/plugins/data/usage-saver* folder)
  --legacy    also read the data folder of 0.4.6 (the old plugin name); it is read alone when no new folder exists`;

const VALUE_FLAGS = { '--session': 'session', '--data': 'data', '--plugin-data': 'pluginData', '--current-session': 'currentSession' };

export function parseArgs(argv) {
  const a = { action: 'agents', agent: null, all: false, legacy: false, session: null, currentSession: null, data: null, pluginData: null, json: false, help: false, fallback: false, argsStdin: false, errors: [] };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (k === '--all') a.all = true;
    else if (k === '--legacy') a.legacy = true;
    else if (k === '--help' || k === '-h' || k === 'help') a.help = true;
    else if (k === '--fallback') a.fallback = true;
    else if (k === '--args-stdin') a.argsStdin = true;
    else if (VALUE_FLAGS[k]) {
      const v = argv[i + 1];
      if (v === undefined) a.errors.push(`${k} needs a value`);
      else a[VALUE_FLAGS[k]] = v;
      i++;
    } else if (k.startsWith('--')) a.errors.push(`unknown option ${k}`);
    else words.push(k);
  }
  if (words[0] === 'handoff') {
    a.action = 'handoff';
    a.agent = words[1] || null;
    if (words.length > 2) a.errors.push(`unexpected words: ${words.slice(2).join(' ')}`);
  } else if (words[0] === 'agents' || words.length === 0) {
    if (words.length > 1) a.errors.push(`unexpected words: ${words.slice(1).join(' ')}`);
  } else a.errors.push(`unknown action: ${words[0]}`);
  // A placeholder the engine did not fill (a fallback line outside a session) names no session.
  for (const k of ['session', 'currentSession']) if (typeof a[k] === 'string' && !/^[A-Za-z0-9_-]{1,80}$/.test(a[k])) a[k] = null;
  return a;
}

function dataDirs({ data, pluginData, env, legacy = false }) {
  const chosen = core.preferredDataDir({ arg: data, pluginData, env });
  if (chosen) return [chosen];
  const base = path.join(io.configDir(env), 'plugins', 'data');
  try {
    // 0.5.0 R1.2: this plugin's folders; 0.4.6's only when there are none, or with --legacy.
    return core
      .ourDataFolders(fs.readdirSync(base).filter((n) => io.isDirectory(path.join(base, n))), { legacy })
      .map((n) => path.join(base, n));
  } catch (e) {
    return [];
  }
}

// The mirror of the session (or the newest one): { file, value } or null.
export function findLedger(dirs, session) {
  let best = null;
  for (const dir of dirs) {
    const state = path.join(dir, 'state');
    if (session) {
      const f = path.join(state, core.shortId(session), 'ledger.json');
      try {
        return { file: f, value: JSON.parse(fs.readFileSync(f, 'utf8')) };
      } catch (e) {
        continue;
      }
    }
    let names = [];
    try {
      names = fs.readdirSync(state);
    } catch (e) {
      continue;
    }
    for (const n of names) {
      const f = path.join(state, n, 'ledger.json');
      let st = null;
      try {
        st = fs.statSync(f);
      } catch (e) {
        continue;
      }
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: f, mtimeMs: st.mtimeMs };
    }
  }
  if (!best) return null;
  try {
    return { file: best.file, value: JSON.parse(fs.readFileSync(best.file, 'utf8')) };
  } catch (e) {
    return null;
  }
}

// 0.4.3 item 2: whether each handoff file named in a spawn or resume prompt exists now, resolved as the mod's
// handoffFileExists does (absolute, `~/` from HOME, relative from the current folder: the session's folder when the
// command's markdown runs it; a terminal run resolves from its own folder). A file of 1 byte to 64 MB counts.
export function handoffWritten(L, { env = process.env, cwd = process.cwd() } = {}) {
  const out = new Map();
  for (const rec of L.agents.values()) {
    const h = rec.handoff;
    if (!h || typeof h.path !== 'string' || (h.source !== 'spawn' && h.source !== 'resume')) continue;
    out.set(rec.id, fileThere(h.path, env, cwd));
  }
  return out;
}
function fileThere(p, env, cwd) {
  try {
    const raw = p.trim().replace(/^["'`]+|["'`.,;:]+$/g, '');
    if (raw === '' || raw.length > 4096) return false;
    const home = env && typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : null;
    let abs = null;
    if (raw.startsWith('~/')) abs = home ? path.join(home, raw.slice(2)) : null;
    else if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) abs = raw;
    else abs = typeof cwd === 'string' && cwd !== '' ? path.join(cwd, raw) : null;
    if (!abs) return false;
    const s = fs.statSync(abs);
    return s.isFile() && s.size > 0 && s.size <= 64 * 1024 * 1024;
  } catch (e) {
    return false;
  }
}

export function report(args, env = process.env, now = Date.now(), cwd = process.cwd()) {
  const dirs = dataDirs({ data: args.data, pluginData: args.pluginData, env, legacy: args.legacy });
  const found = findLedger(dirs, args.session || args.currentSession);
  const parsed = found ? ledger.fromMirror(found.value) : null;
  if (!parsed) {
    return { code: 0, text: `usage-saver agents: no agent ledger found${args.session || args.currentSession ? ` for session ${args.session || args.currentSession}` : ''} (${dirs.length ? dirs.join(', ') : 'no data folder'}). The mod writes it once an agent has run in a session.` };
  }
  let prices = null;
  try {
    // WP5 round 6a: the effective table (the user's entries and the data folder's validated cards over the shipped one)
    const lc = io.loadConfig({ dataDir: dirs[0], env });
    prices = cardConfig(lc.config, lc.explicit, dirs[0]).stats.pricesPerMTok;
  } catch (e) {
    prices = null;
  }
  const L = parsed.ledger;
  if (args.action === 'handoff') {
    const all = [...L.agents.values()].filter((r) => r.id !== 'main');
    if (args.agent) {
      const rec = ledger.findTarget(L, args.agent) || all.find((r) => String(r.id).startsWith(args.agent));
      if (!rec) return { code: 1, text: `usage-saver: no agent "${args.agent}" in the ledger (agents: ${all.map(ledger.displayName).join(', ') || 'none'}).` };
      return { code: 0, text: ledger.formatHandoff(rec, now, handoffWritten(L, { env, cwd }).get(rec.id)) };
    }
    if (!args.all && !args.fallback) return { code: 1, text: `usage: agents.mjs handoff <agent> | --all   (agents: ${all.map(ledger.displayName).join(', ') || 'none'})` };
    // B9 review F3: the Skill-path fallback cannot know which agent was asked for: every agent that has not ended
    // (declared handoff or not), those whose cache lapsed first, then the longest idle first, with a one-line index;
    // no cap that could hide the target.
    const lapsed = (r) => (ledger.cacheState(r, now).state === 'lapsed' ? 0 : 1);
    const picks = all.filter((r) => r.status !== 'ended' && !ledger.goneNow(r, now)).sort((a, b) => lapsed(a) - lapsed(b) || (a.lastAt || 0) - (b.lastAt || 0));
    if (!picks.length) return { code: 0, text: `usage-saver: no agent of this session is still live (ended ones are resumed, not replaced). Agents: ${all.map(ledger.displayName).join(', ') || 'none'}.` };
    const index = `agents (${picks.length}, lapsed caches first): ${picks.map((r) => `${ledger.displayName(r)} [${ledger.cacheState(r, now).state}${r.handoff ? ', handoff declared' : ''}]`).join(', ')}`;
    const written = handoffWritten(L, { env, cwd });
    return { code: 0, text: `${index}\n\n${picks.map((r) => ledger.formatHandoff(r, now, written.get(r.id))).join('\n\n----\n\n')}` };
  }
  const rows = ledger.agentRows(L, now, prices, handoffWritten(L, { env, cwd }));
  if (args.json) return { code: 0, text: JSON.stringify({ v: ledger.LEDGER_SCHEMA, session: L.session, savedAt: parsed.savedAt, now, agents: rows, ttl: ledger.ttlAdvice(rows) }, null, 2) };
  return { code: 0, text: ledger.formatAgents(rows, { session: L.session, now, asOf: parsed.savedAt }) };
}

export async function main(argv = process.argv.slice(2), env = process.env, readStdinText = () => fs.readFileSync(0, 'utf8')) {
  let args = parseArgs(argv);
  if (args.argsStdin && !args.errors.length) {
    let words;
    try {
      words = splitArgs(readStdinText().replace(/\r?\n$/, ''));
    } catch (e) {
      console.error(`usage-saver agents: ${e.message}\n${USAGE}`);
      return 1;
    }
    args = parseArgs([...argv.filter((x) => x !== '--args-stdin'), ...words]);
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.errors.length) {
    console.error(args.errors.join('\n') + '\n' + USAGE);
    return 1;
  }
  const r = report(args, env);
  let text = r.text;
  if (args.fallback && !args.json) text += `\nnote: read from the ledger file the plugin's mod writes (the served command reads the live ledger). For one agent's successor prompt in a terminal: node ${path.join(io.PLUGIN_ROOT, 'scripts', 'agents.mjs')} handoff <agent>`;
  (r.code ? console.error : console.log)(text);
  return r.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => (process.exitCode = code));
}
