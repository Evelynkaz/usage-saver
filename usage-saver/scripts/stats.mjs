#!/usr/bin/env node
// Stats v2: what each session cost, per agent, cell, model and rule level; what each lever of the
// plugin did and its net list-price effect; the G7 counters (read-back of saved output, repeated whole-file
// Writes, text shared between spawn prompts); the lifecycle counters (cache lapses and wakes, context
// bands, compactions and re-fetch, countdown rows, hidden forks); rate-limit readings; tripped components.
//
// Sources: the Claude Code transcripts of a session (requests deduplicated by message id; exact thinking
// tokens), the mod's telemetry records (<data>/telemetry/<session>/*.jsonl: used when a transcript is gone,
// and for each request's cell, kind and effort as sent), and the hook and mod event logs (events*.jsonl).
// It reads transcripts to count and classify; it prints counts, sizes and ids only, never their text.
// Dollars are list-price estimates from config stats.pricesPerMTok (the one price table).
//
// Served by the mod as /usage-saver:stats (no shell: the arguments arrive verbatim on stdin).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.mjs';
import * as io from '../lib/node-io.mjs';
import * as diet from '../lib/diet.mjs';
import * as tel from '../lib/telemetry.mjs';
import * as acc from '../lib/accounting.mjs';
import * as modelcard from '../lib/modelcard.mjs';
import * as advice from '../lib/advice.mjs';
import * as batch from '../lib/batch.mjs';
import { normalizeModelId } from '../lib/policy.mjs';
import { splitArgs } from './profile.mjs';
import * as cf from './counterfactual.mjs';

export const USAGE = `usage: node stats.mjs [--session <id>] [--since <7d|24h|30m|2026-11-20>] [--by-agent] [--by-cell] [--by-model] [--levers]
                      [--vs-off [--off-window <tokens>]] [--json] [--project <dir>] [--transcript <main.jsonl>] [--data <dir>]
                      [--all-events] [--legacy]
  (no view flag)  summary: totals, levers (net), thinking/output per request by rule level, G7 counters,
                  lifecycle counters, rate limits, components that failed or tripped
  --by-agent      one row per agent: kind, model, rule level, requests, tokens, cost, largest context, lapses
  --by-cell       per cell (family, price class, kind, effort): agents, requests, cost, thinking and output
                  per request, rule levels, lever net
  --by-model      per model
  --levers        each lever per agent, per cell and per model: tokens added, kept out, read-backs, net
                  (partial: the window and the compaction mode are not in it; see --vs-off)
  --vs-off        ESTIMATE of the bill without the plugin, with a range, and per lever (window, compaction
                  mode, notes, TTL split, diet, spill/outline): a replay of the usage numbers
                  (scripts/counterfactual.mjs); --off-window: the window assumed where a session recorded none (default: each model's own window, capped at it)
  --since         every session with records or events since then (a date, or a span back from now)
  --session       one session (default: this session when run as /usage-saver:stats, else
                  $CLAUDE_CODE_SESSION_ID, else the newest session of the project)
  --json          the whole report as JSON
  --project       project directory whose transcripts to read (default: the current directory)
  --transcript    the main transcript file of one session (its <session>/subagents/ folder is read too)
  --data          plugin data folder (default: $USAGE_SAVER_DATA_DIR, the plugin's own, every
                  <config>/plugins/data/usage-saver* folder)
  --legacy        also read the data folder of 0.4.6 (the old plugin name); it is read alone when no new folder exists
  --all-events    count events of every session in "Components", not only the selected ones
Dollars are list-price estimates (config stats.pricesPerMTok); lever savings are carried-token
estimates and an upper bound.`;

const VIEW_FLAGS = { '--by-agent': 'byAgent', '--by-cell': 'byCell', '--by-model': 'byModel', '--levers': 'levers', '--vs-off': 'vsOff' };
const VALUE_FLAGS = { '--session': 'session', '--project': 'project', '--transcript': 'transcript', '--data': 'data', '--plugin-data': 'pluginData', '--since': 'since', '--current-session': 'currentSession', '--off-window': 'offWindow' };

export function parseArgs(argv) {
  const a = { session: null, currentSession: null, project: null, transcript: null, data: null, pluginData: null, since: null, offWindow: null, legacy: false, views: {}, allEvents: false, json: false, help: false, argsStdin: false, fallback: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (k === '--all-events') a.allEvents = true;
    else if (k === '--legacy') a.legacy = true;
    else if (k === '--help' || k === '-h' || k === 'help') a.help = true;
    else if (k === '--args-stdin') a.argsStdin = true;
    else if (k === '--fallback') a.fallback = true;
    else if (VIEW_FLAGS[k]) a.views[VIEW_FLAGS[k]] = true;
    else if (VALUE_FLAGS[k]) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) a.errors.push(`${k} needs a value`);
      else {
        a[VALUE_FLAGS[k]] = v;
        i++;
      }
    } else if (k.trim() !== '') a.errors.push(`unknown argument: ${k}`);
  }
  // An unsubstituted ${...} placeholder means "not given".
  for (const k of Object.values(VALUE_FLAGS)) if (typeof a[k] === 'string' && /\$\{[^}]*\}/.test(a[k])) a[k] = null;
  if (a.offWindow !== null && !(/^\d{6,7}$/.test(a.offWindow) && Number(a.offWindow) >= 100000 && Number(a.offWindow) <= 2000000)) {
    a.errors.push('--off-window: a token count from 100000 to 2000000');
    a.offWindow = null;
  }
  return a;
}

// `--since`: an ISO date or time, or a span back from now (30m, 24h, 7d, 2w). Returns ms or { error }.
export function parseSince(text, nowMs = Date.now()) {
  if (typeof text !== 'string' || text.trim() === '') return { error: '--since needs a value' };
  const m = /^(\d{1,5})\s*(m|min|h|d|w)$/i.exec(text.trim());
  if (m) {
    const unit = { m: 60000, min: 60000, h: 3600000, d: 86400000, w: 604800000 }[m[2].toLowerCase()];
    return { ms: nowMs - Number(m[1]) * unit };
  }
  // 0.4.5 FS10: ISO dates only (2026-11-20, 2026-11-20T10:00, ...Z or an offset): Date.parse also takes "7" (2001)
  // and "May 3".
  const iso = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(text.trim());
  // Fix round 2: a date that does not exist (2026-02-30 would roll over to March 2) or a time out of range is refused.
  const real = iso && realIsoDate(text.trim());
  const t = real ? Date.parse(text.trim().replace(' ', 'T')) : NaN;
  return Number.isFinite(t) ? { ms: t } : { error: `--since: "${core.clip(text, 40)}" is not a date (ISO: 2026-11-20, 2026-11-20T10:00Z) or a span like 7d, 24h, 30m` };
}

function realIsoDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/i.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return false;
  if (m[4] !== undefined && !(Number(m[4]) <= 23 && Number(m[5]) <= 59 && (m[6] === undefined || Number(m[6]) <= 59))) return false;
  return true;
}

export async function forEachJsonl(file, fn) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.trim() === '') continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (e) {
        continue;
      }
      fn(rec);
    }
  } catch (e) {
    // a file that cannot be read further counts as ended
  }
}

export const priceFor = tel.priceFor;

// The valid model cards of a data folder (WP5 round 6a): `[]` for no folder, no file or any read failure; nothing of a
// file's text goes anywhere (I7).
export function cardsOf(dataDir) {
  try {
    const listDir = (d) => {
      try {
        return fs.readdirSync(d);
      } catch (e) {
        return null;
      }
    };
    return modelcard.scriptCards(dataDir, { readText: (f) => io.readTextBounded(f, 4 * modelcard.MAX_CARD_BYTES), listDir });
  } catch (e) {
    return [];
  }
}

// D13: models that have a fast mode (a request in it is priced at the standard card: not modelled). Report text only.
export const FAST_MODE_MODELS = Object.freeze(['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-5']);
export const FAST_MODE_NOTE = 'fast-mode requests are priced at the standard card (fast mode is not modelled: Fable / Mythos 5.2 $16 / $80, Opus 5.5 $8 / $40 per MTok input / output)';

// The requests no price covers, grouped by the model's key: [{ key, requests, ccDefault }], most requests first. A key
// whose card says Claude Code priced it at another model's rates (`cc-default`) is named apart: that price is never used.
export function unpricedKeys(requests, prices, cards) {
  const by = new Map();
  for (const r of requests) {
    if (tel.priceFor(r.model, prices, acc.ctx(r)) !== null) continue;
    const key = typeof r.model === 'string' && r.model !== '' ? core.clip(normalizeModelId(r.model) || r.model, 80) : '(no model id)';
    by.set(key, (by.get(key) || 0) + 1);
  }
  const ccd = new Set((cards || []).filter((c) => modelcard.effective(c, { now: Date.now(), ccVersion: null }) === 'cc-default').map((c) => c.key));
  return [...by.entries()].map(([key, n]) => ({ key, requests: n, ccDefault: ccd.has(key) })).sort((a, b) => b.requests - a.requests || (a.key < b.key ? -1 : 1));
}

// Claude Code's own estimate of the selection: the engine's cost counter (the `limits` records' `usd`, a per-process total
// of every priced response), the highest reading of each selected session, summed. Null unless EVERY selected session has
// a reading: a partial sum would be another selection's figure. A session resumed in a new process restarts the counter:
// the readings are walked in time order, at each drop the previous reading is added to the total, and the last segment's
// maximum at the end (the maximum for a counter that only rises, the sum of the segments for one that was reset).
// The one rule for the counter: each session's figure (the sum of the tops of its segments), for the sessions that have a reading.
export function engineBySession(records, want) {
  const out = new Map();
  for (const sid of want) {
    const xs = records.limits.filter((r) => r.session === sid && typeof r.usd === 'number' && Number.isFinite(r.usd)).sort((a, b) => String(a.ts).localeCompare(String(b.ts))).map((r) => r.usd);
    if (!xs.length) continue;
    let total = 0;
    let top = xs[0];
    for (const x of xs.slice(1)) {
      if (x < top) {
        total += top;
        top = x;
      } else top = x;
    }
    out.set(sid, total + top);
  }
  return out;
}
// The counter is a running total of the whole session: a session with any request before `--since` (`startedBefore`, a Set
// of session ids) holds spend the selection does not, so it gives no figure for the selection.
const STARTS_INSIDE = 'the selection starts inside the session: the counter holds spend from before --since';
const anyIn = (set, want) => !!set && [...want].some((s) => set.has(s));
export function engineEstimate(records, want, startedBefore = null) {
  if (anyIn(startedBefore, want)) return null;
  const by = engineBySession(records, want);
  if (!want.size || by.size < want.size) return null;
  let total = 0;
  for (const v of by.values()) total += v;
  return total;
}

// ---------------------------------------------------------------- locating sessions

function newestJsonl(dir) {
  let best = null;
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    return null;
  }
  for (const n of entries) {
    if (!n.endsWith('.jsonl')) continue;
    const p = path.join(dir, n);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { p, mtimeMs: st.mtimeMs };
    } catch (e) {
      // skip
    }
  }
  return best ? best.p : null;
}

// Finds the main transcript of a session. Returns { mainFile, sessionId } or { error }.
export function locateSession({ cfgDir, project, session, transcript }) {
  if (transcript) {
    if (!fs.existsSync(transcript)) return { error: `transcript not found: ${transcript}` };
    return { mainFile: transcript, sessionId: path.basename(transcript, '.jsonl') };
  }
  const projectsDir = path.join(cfgDir, 'projects');
  const slugDir = path.join(projectsDir, core.projectSlug(path.resolve(project || process.cwd())));
  if (session) {
    const direct = path.join(slugDir, `${session}.jsonl`);
    if (fs.existsSync(direct)) return { mainFile: direct, sessionId: session };
    const found = findTranscript(cfgDir, session);
    if (found) return { mainFile: found, sessionId: session };
    return { error: `session ${session} not found under ${projectsDir}` };
  }
  const newest = newestJsonl(slugDir);
  if (!newest) return { error: `no transcripts in ${slugDir}; pass --session or --transcript` };
  return { mainFile: newest, sessionId: path.basename(newest, '.jsonl') };
}

// The transcript of a session id in any project folder, or null.
export function findTranscript(cfgDir, session) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(session || ''))) return null;
  const projectsDir = path.join(cfgDir, 'projects');
  let dirs = [];
  try {
    dirs = fs.readdirSync(projectsDir);
  } catch (e) {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(projectsDir, d, `${session}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function listSubagents(mainFile) {
  const dir = path.join(path.dirname(mainFile), path.basename(mainFile, '.jsonl'), 'subagents');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  for (const n of names) {
    const m = /^agent-(.+)\.jsonl$/.exec(n);
    if (!m) continue;
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${m[1]}.meta.json`), 'utf8'));
    } catch (e) {
      // no meta
    }
    out.push({ id: m[1], file: path.join(dir, n), type: typeof meta.agentType === 'string' ? meta.agentType : null });
  }
  return out;
}

export function eventDirs({ data, pluginData, env, cfgDir, legacy = false }) {
  const chosen = core.preferredDataDir({ arg: data, pluginData, env });
  if (chosen) return [chosen];
  const base = path.join(cfgDir, 'plugins', 'data');
  try {
    // 0.5.0 R1.2: this plugin's folders; 0.4.6's only when there are none, or with --legacy.
    return core
      .ourDataFolders(fs.readdirSync(base).filter((n) => io.isDirectory(path.join(base, n))), { legacy })
      .map((n) => path.join(base, n));
  } catch (e) {
    return [];
  }
}

// ---------------------------------------------------------------- reading

const tsMs = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(t) ? t : 0;
};

// Hook and mod events (events*.jsonl) of the sessions `want` (a Set, or null for all) at or after `since`.
// 0.4.6 item 4b(1): `origin` (a Map, optional) counts each session's events per folder.
export async function readEvents(dirs, want, since = null, origin = null) {
  const events = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      continue;
    }
    for (const n of names.filter((x) => /^events.*\.jsonl$/.test(x)).sort()) {
      await forEachJsonl(path.join(dir, n), (ev) => {
        if (!ev || typeof ev !== 'object') return;
        if (want && !want.has(ev.session)) return;
        if (since !== null && tsMs(ev.ts) < since) return;
        if (origin && typeof ev.session === 'string') {
          if (!origin.has(ev.session)) origin.set(ev.session, new Map());
          const m = origin.get(ev.session);
          m.set(dir, (m.get(dir) || 0) + 1);
        }
        events.push(ev);
      });
    }
  }
  events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  return events;
}

// The mod's telemetry records of the sessions `want` (null: all) at or after `since`, by type.
export async function readRecords(dirs, want, since = null) {
  const out = { req: [], spawn: [], limits: [], end: [], ping: [], keepalive: [], other: 0, truncated: 0 };
  for (const dir of dirs) {
    const tdir = path.join(dir, 'telemetry');
    let sessions = [];
    try {
      sessions = fs.readdirSync(tdir);
    } catch (e) {
      continue;
    }
    for (const s of sessions) {
      if (want && ![...want].some((w) => core.shortId(w) === s)) continue;
      let files = [];
      try {
        files = fs.readdirSync(path.join(tdir, s)).filter((f) => f.endsWith('.jsonl')).sort();
      } catch (e) {
        continue;
      }
      for (const f of files) {
        await forEachJsonl(path.join(tdir, s, f), (r) => {
          if (!r || typeof r !== 'object') return;
          if (since !== null && tsMs(r.ts) < since) return;
          if (want && r.session && !want.has(r.session)) return;
          if (r.truncated) out.truncated++;
          if (out[r.t]) out[r.t].push(r);
          else out.other++;
        });
      }
    }
  }
  return out;
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.reduce((s, b) => s + (b && typeof b.text === 'string' ? b.text : ''), '') : '');
const SAVED_RE = /Full output saved to:\s*(\S+)/;

// One transcript file of one loop (main or a subagent) into normalised requests. Also collects Claude
// Code's saved tool results (a `saved:persisted` entry per file, by path hash) and the Agent-call prompts
// (only their window hashes are kept, by the caller).
export async function readTranscript(file, { session, agent }, sink) {
  const byId = new Map();
  const byUse = new Map();
  const resultSeen = new Set();
  let intake = 0;
  let compact = null;
  let countdown = 0;
  await forEachJsonl(file, (row) => {
    if (!row || typeof row !== 'object') return;
    if (row.type === 'assistant' && row.message && typeof row.message === 'object') {
      const m = row.message;
      if (!m.id || !m.usage || m.model === '<synthetic>') return;
      const u = tel.usageOf(m.usage);
      let r = byId.get(m.id);
      if (!r) {
        if (sink.seenIds.has(m.id)) return;
        sink.seenIds.add(m.id);
        r = { session, agent, ts: tsMs(row.timestamp), model: m.model || null, ...u, stop: m.stop_reason || null, effort: row.effort || row.perTurnEffort || null, uses: [], resultChars: {}, intakeChars: intake, compact, countdown, src: 'transcript' };
        intake = 0;
        compact = null;
        countdown = 0;
        byId.set(m.id, r);
        sink.requests.push(r);
      } else {
        for (const k of ['in', 'cr', 'cw', 'cw5', 'cw1', 'out']) r[k] = Math.max(r[k], u[k]);
        if (typeof u.think === 'number') r.think = Math.max(r.think || 0, u.think);
        if (m.stop_reason) r.stop = m.stop_reason;
        if (!r.effort && (row.effort || row.perTurnEffort)) r.effort = row.effort || row.perTurnEffort;
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (!b || b.type !== 'tool_use') continue;
        // 0.4.6 item 4b(1) (the long-session replay): Claude Code writes one row per content block, and a row can repeat blocks
        // of its message: a tool call is counted once (by its id), or every read-back, Write and use counts 2-3x.
        if (typeof b.id === 'string' && byUse.has(b.id)) continue;
        if (r.uses.length < 64) r.uses.push({ ...tel.toolUseRecord(b.name, b.input, sink.spillDirs || [], sink.salt || ''), id: typeof b.id === 'string' ? b.id : null });
        if (typeof b.id === 'string') byUse.set(b.id, r);
        if ((b.name === 'Agent' || b.name === 'Task') && b.input && typeof b.input.prompt === 'string' && !b.input.resume) sink.prompts.push({ session, ts: r.ts, text: b.input.prompt });
      }
    } else if (row.type === 'user' && row.isCompactSummary === true) {
      // 0.4.6 item 4b(2): the engine's summary row (a native compaction); its text is never read.
      if (compact) compact.summaryRow = true;
    } else if (row.type === 'user' && row.message && Array.isArray(row.message.content)) {
      for (const b of row.message.content) {
        if (!b || b.type !== 'tool_result') continue;
        if (typeof b.tool_use_id === 'string') {
          if (resultSeen.has(b.tool_use_id)) continue;
          resultSeen.add(b.tool_use_id);
        }
        const text = textOf(b.content);
        intake += text.length;
        const r = byUse.get(b.tool_use_id);
        if (r) r.resultChars[b.tool_use_id] = text.length;
        const tr = row.toolUseResult && typeof row.toolUseResult === 'object' ? row.toolUseResult : null;
        const saved = (tr && typeof tr.persistedOutputPath === 'string' && tr.persistedOutputPath) || (SAVED_RE.exec(text.slice(0, 4000)) || [])[1];
        if (saved) sink.saved.push({ component: 'saved', action: 'persisted', session, agent, ts: tsMs(row.timestamp), pathHash: tel.pathHash(saved, sink.salt || '') });
      }
    } else if (row.type === 'system' && row.subtype === 'compact_boundary') {
      const cm = row.compactMetadata && typeof row.compactMetadata === 'object' ? row.compactMetadata : {};
      compact = { trigger: typeof cm.trigger === 'string' ? cm.trigger : null, preTokens: typeof cm.preTokens === 'number' ? cm.preTokens : null, postTokens: typeof cm.postTokens === 'number' ? cm.postTokens : null, ts: tsMs(row.timestamp), durationMs: typeof cm.durationMs === 'number' ? cm.durationMs : null, precomputed: cm.precomputed === true };
      // Results that arrived before the compaction are not what the agent fetched after it.
      intake = 0;
      sink.compactions++;
    } else if (row.type === 'attachment' && row.attachment && row.attachment.type === 'total_tokens_reminder') countdown++;
  });
}

// ---------------------------------------------------------------- the report

// The telemetry salt of the first data folder that has one (read only: stats never creates it), or ''.
function saltOf(dirs) {
  for (const d of dirs) {
    const s = folderSalt(d);
    if (s) return s;
  }
  return '';
}

function folderSalt(d) {
  const t = io.readTextOrNull(path.join(d, 'state', tel.SALT_FILE));
  return typeof t === 'string' && tel.SALT_RE.test(t.trim()) ? t.trim() : '';
}

// 0.4.6 item 4b(1) (the long-session replay: `stats --levers` showed 0 read-backs): the salt of a session is the salt of the data
// folder that holds its records, else the one with most of its events; the first folder with a salt only when
// neither tells. Two installs (an inline --plugin-dir folder sorts first) have two salts, and a path hashed with
// the other one never matches.
export function sessionSalts(dirs, sessions, origin) {
  const out = new Map();
  const fallback = saltOf(dirs);
  for (const sid of sessions) {
    let pick = null;
    for (const d of dirs) if (!pick && folderSalt(d) && io.isDirectory(path.join(d, 'telemetry', String(sid)))) pick = d;
    if (!pick && origin && origin.has(sid)) {
      const ranked = [...origin.get(sid).entries()].filter(([d]) => folderSalt(d)).sort((a, b) => b[1] - a[1]);
      if (ranked.length) pick = ranked[0][0];
    }
    out.set(sid, pick ? folderSalt(pick) : fallback);
  }
  return out;
}

const isMain = (a) => a === null || a === undefined || a === '' || a === 'main';

// 0.4.6 item 4b(3): the engine's cost counter of the selected sessions (`engineBySession`: the same figure as the header's "Claude
// Code's estimate"; a list-price estimate that counts every priced response, summary requests and the
// plugin's own $.model calls among them), less the transcript sum and the plugin's keep-alive pings. n/a when no
// reading has a counter, when a session's figures come from the mod's records, or when the counter covers
// clearly less than the transcripts (a process without readings).
export function hiddenRequests({ records, want, transcriptUsd, fromRecords = false, unpriced = 0, startedBefore = null }) {
  const loads = new Map();
  for (const r of records.limits) {
    if (!want.has(r.session) || typeof r.usd !== 'number' || !Number.isFinite(r.usd)) continue;
    const k = `${r.session}|${r.load || '-'}`;
    if (!loads.has(k)) loads.set(k, []);
    loads.get(k).push(r);
  }
  const pingsUsd = records.ping.filter((x) => want.has(x.session) && typeof x.usd === 'number' && Number.isFinite(x.usd)).reduce((n, x) => n + x.usd, 0);
  const out = { usd: null, engineUsd: null, transcriptUsd, pingsUsd, loads: loads.size, note: null };
  if (!loads.size) return { ...out, note: 'no reading of the engine cost counter' };
  if (anyIn(startedBefore, want)) return { ...out, note: STARTS_INSIDE };
  if (fromRecords) return { ...out, note: 'a session without its transcript' };
  if (unpriced > 0) return { ...out, note: `${unpriced} request(s) without a price are in the selection: the transcripts' dollar sum leaves them out` };
  // the counter's own figure by the one rule the header uses (the sum of the tops: the first reading already holds the first turn's cost)
  let engine = 0;
  for (const v of engineBySession(records, want).values()) engine += v;
  out.engineUsd = engine;
  const h = engine - (transcriptUsd || 0) - pingsUsd;
  if (h < -Math.max(0.01, 0.02 * (transcriptUsd || 0))) return { ...out, note: `the engine counter covers less than the transcripts (${loads.size} process(es) with readings)` };
  return { ...out, usd: Math.max(0, h) };
}
// 0.4.6 fix 2 (CO N3): each selected session's own bill for the counterfactual's calibration per session: its
// transcripts (the agents' totals), its hidden requests and its pings (hiddenRequests over that session alone).
// Map session -> { actualUsd, transcriptUsd, hiddenUsd, pingsUsd }.
export function sessionBills({ sessions, model, records, source = {}, startedBefore = null }) {
  const out = new Map();
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  for (const sid of sessions) {
    const transcriptUsd = r6((model.agents || []).filter((a) => a.session === sid).reduce((n, a) => n + (a.totals && Number.isFinite(a.totals.usd) ? a.totals.usd : 0), 0));
    const unpriced = (model.agents || []).filter((a) => a.session === sid).reduce((n, a) => n + ((a.totals && a.totals.unpriced) || 0), 0);
    const h = hiddenRequests({ records, want: new Set([sid]), transcriptUsd, fromRecords: source[sid] === 'records', unpriced, startedBefore });
    const hiddenUsd = h.usd === null ? null : r6(h.usd);
    const pingsUsd = r6(h.pingsUsd);
    out.set(sid, { actualUsd: hiddenUsd === null ? transcriptUsd : r6(transcriptUsd + hiddenUsd + pingsUsd), transcriptUsd, hiddenUsd, pingsUsd });
  }
  return out;
}
const agentKey = (session, agent) => `${session || '-'}|${isMain(agent) ? 'main' : agent}`;

// Agent facts from every source, later sources filling what earlier ones left open. Pre-release M2: the kind is
// the LATEST one any source names (by its time): an agent's kind changes over its life (a one-shot subagent
// that is resumed becomes subagent-resumed), and the first source read used to keep the first kind.
export function agentsFrom({ subagents, records, events }) {
  const m = new Map();
  const kindAt = new Map();
  const get = (session, agent) => {
    const k = agentKey(session, agent);
    if (!m.has(k)) m.set(k, { session, agent: isMain(agent) ? 'main' : agent, kind: null, agentType: null, name: null, model: null, effort: null, rules: null });
    return m.get(k);
  };
  const fill = (a, f) => {
    for (const [k, v] of Object.entries(f)) if (k !== 'kind' && (a[k] === null || a[k] === undefined) && v !== null && v !== undefined && v !== '') a[k] = v;
  };
  const kind = (a, v, ts) => {
    if (typeof v !== 'string' || v === '') return;
    const t = Number.isFinite(ts) ? ts : -Infinity;
    const k = agentKey(a.session, a.agent);
    const prev = kindAt.get(k);
    if (a.kind === null || prev === undefined || t >= prev) {
      a.kind = v;
      kindAt.set(k, t);
    }
  };
  const tsOf = (x) => (typeof x.start === 'number' ? x.start : tsMs(x.ts));
  for (const s of subagents) fill(get(s.session, s.id), { agentType: s.type });
  for (const r of records.spawn) {
    const a = get(r.session, r.agent);
    fill(a, { agentType: r.agentType, name: r.name, model: r.model });
    kind(a, r.kind, tsOf(r));
  }
  for (const r of records.req) {
    const a = get(r.session, r.agent);
    fill(a, { agentType: r.agentType, name: r.name, effort: typeof r.effort === 'string' ? r.effort : null });
    kind(a, r.kind, tsOf(r));
  }
  for (const e of events) {
    const k = `${e.component}:${e.action}`;
    if (k === 'agent:spawn') {
      const a = get(e.session, e.agent);
      fill(a, { agentType: e.subagentType, name: e.name, model: e.model });
      kind(a, e.kind, tsMs(e.ts));
    }
    if (k === 'rules:injected' || k === 'inject:rules') {
      const a = get(e.session, e.agent);
      const cell = e.cell && typeof e.cell === 'object' ? e.cell : {};
      fill(a, { effort: cell.effort, model: e.model });
      kind(a, cell.kind, tsMs(e.ts));
      if (!a.rules) a.rules = { level: e.pack && e.pack !== 'none' ? `pack:${e.pack}` : e.level || e.source || 'custom', chars: e.chars || 0, tokensEst: e.tokensEst || 0, savedOutput: !!(e.lines && e.lines.savedOutput), ts: tsMs(e.ts), count: 0 };
      a.rules.count++;
    }
  }
  return m;
}

// Requests from the mod's records (a session without a transcript).
function requestsFromRecords(reqs) {
  return reqs.map((r) => ({ session: r.session, agent: isMain(r.agent) ? 'main' : r.agent, ts: typeof r.start === 'number' ? r.start : tsMs(r.ts), model: r.model, in: r.in || 0, cr: r.cr || 0, cw: r.cw || 0, cw5: r.cw5 || 0, cw1: r.cw1 || 0, out: r.out || 0, think: typeof r.think === 'number' ? r.think : null, stop: r.stop || null, effort: r.effort, kind: r.kind, uses: Array.isArray(r.uses) ? r.uses : [], src: 'records' }));
}

export function summarizeEvents(events) {
  const counts = {};
  let spillSavedChars = 0;
  let outlineSavedChars = 0;
  for (const ev of events) {
    const k = `${ev.component}:${ev.action}`;
    counts[k] = (counts[k] || 0) + 1;
    if (k === 'spill:spill' || k === 'spill:fold') spillSavedChars += ev.savedChars || 0;
    if (k === 'outline:outline') outlineSavedChars += typeof ev.savedChars === 'number' ? Math.max(0, ev.savedChars) : Math.max(0, (ev.chars || 0) - (ev.outlineChars || 0));
  }
  return { total: events.length, counts, spillSavedChars, outlineSavedChars };
}

// B6 review F9: calls of AskUserQuestion and Artifact (diet.WATCHED_TOOLS) per session, and which of them the
// plugin defers by default.
export function watchedUses(requests, events = []) {
  const total = Object.fromEntries(diet.WATCHED_TOOLS.map((n) => [n, 0]));
  const sessions = new Set();
  for (const r of requests || []) {
    if (r && r.session) sessions.add(r.session);
    for (const u of (r && r.uses) || []) if (u && Object.prototype.hasOwnProperty.call(total, u.tool)) total[u.tool]++;
  }
  // P8: the tools the plugin deferred in these sessions, from its own `prefix/diet` events (never a constant list)
  const deferred = new Set();
  for (const e of events || []) if (e && e.component === 'prefix' && e.action === 'diet' && e.pool && Array.isArray(e.pool.deferred)) for (const t of e.pool.deferred) deferred.add(t);
  return { total, sessions: sessions.size, deferredByPlugin: diet.WATCHED_TOOLS.filter((n) => deferred.has(n)) };
}

export async function buildReport(args, env = process.env) {
  const cfgDir = io.configDir(env);
  const notes = [];
  const dirs = eventDirs({ data: args.data, pluginData: args.pluginData, env, cfgDir, legacy: args.legacy });
  let prices = null;
  let models = null;
  let cards = [];
  let shipped = null;
  try {
    const r = io.loadConfig({ dataDir: dirs[0], env });
    shipped = r.defaults && r.defaults.models ? r.defaults.models : null;
    // WP5 round 6a: the effective tables: the shipped ones with the user's entries and the data folder's validated cards
    cards = cardsOf(dirs[0]);
    const eff = modelcard.withCards(r.config, r.explicit || {}, cards, { now: Date.now(), ccVersion: null });
    prices = eff.stats.pricesPerMTok;
    models = eff.models;
  } catch (e) {
    notes.push(`config not loaded (${e.message}); no cost estimates`);
  }
  if (dirs.length === 0) notes.push('no plugin data folder found; pass --data <dir>');
  if (args.pluginData && !dirs.includes(args.pluginData)) notes.push(`the plugin's own data folder ${args.pluginData} was not used: --data or USAGE_SAVER_DATA_DIR overrides it`);
  // Which sessions.
  let since = null;
  let sessions = [];
  const located = new Map();
  if (args.since) {
    const s = parseSince(args.since);
    if (s.error) return { error: s.error };
    since = s.ms;
    const recs = await readRecords(dirs, null, since);
    const evs = await readEvents(dirs, null, since);
    const ids = new Set([...recs.req, ...recs.spawn, ...recs.limits, ...recs.end].map((r) => r.session).concat(evs.map((e) => e.session)).filter((x) => typeof x === 'string' && x !== ''));
    sessions = [...ids].sort();
    for (const sid of sessions) {
      const f = findTranscript(cfgDir, sid);
      if (f) located.set(sid, f);
    }
    if (!sessions.length) notes.push(`no records or events since ${new Date(since).toISOString()}`);
  } else {
    const loc = locateSession({ cfgDir, project: args.project, session: args.session || args.currentSession || env.CLAUDE_CODE_SESSION_ID || null, transcript: args.transcript });
    if (loc.error) {
      const sid = args.session || args.currentSession || env.CLAUDE_CODE_SESSION_ID || null;
      // A session whose transcript is gone still has the mod's records.
      const recs = sid ? await readRecords(dirs, new Set([sid])) : null;
      if (!recs || !recs.req.length) return { error: loc.error };
      sessions = [sid];
      notes.push(`transcript of ${sid} not found: figures from the mod's records (thinking only where the engine reported it)`);
    } else {
      sessions = [loc.sessionId];
      located.set(loc.sessionId, loc.mainFile);
    }
  }
  const want = new Set(sessions);
  const records = await readRecords(dirs, want, since);
  const origin = new Map();
  const events = await readEvents(dirs, args.allEvents ? null : want, since, origin);
  // B5 review F12: the counters of the report come from the selected sessions only (--all-events widens the
  // Components counts alone).
  const selected = events.filter((e) => want.has(e.session));
  // B5 review F8: path hashes of the transcripts salted as the hooks and the mod salt theirs; 0.4.6 item 4b(1):
  // with the salt of the session's own folder.
  const salts = sessionSalts(dirs, sessions, origin);
  const salt = (sid) => (salts.has(sid) ? salts.get(sid) : saltOf(dirs));
  // Requests: transcripts where found, else records.
  const sink = { requests: [], saved: [], prompts: [], seenIds: new Set(), compactions: 0, salt: '', spillDirs: dirs.map((d) => path.join(d, 'spill')) };
  const subagents = [];
  const source = {};
  for (const sid of sessions) {
    const main = located.get(sid);
    sink.salt = salt(sid);
    if (main) {
      source[sid] = 'transcript';
      await readTranscript(main, { session: sid, agent: 'main' }, sink);
      for (const s of listSubagents(main)) {
        subagents.push({ ...s, session: sid });
        await readTranscript(s.file, { session: sid, agent: s.id }, sink);
      }
    } else source[sid] = 'records';
  }
  const fromRecords = requestsFromRecords(records.req.filter((r) => source[r.session] === 'records' || (!source[r.session] && want.has(r.session))));
  const requests = [...sink.requests, ...fromRecords];
  // R1: which sessions had any request or reading before `--since` (their counter holds spend the selection does not)
  const startedBefore = new Set();
  if (since !== null) {
    for (const r of requests) if (r.ts && r.ts < since) startedBefore.add(r.session);
    const all = await readRecords(dirs, want);
    for (const r of [...all.req, ...all.limits]) if (r.ts && tsMs(r.ts) < since) startedBefore.add(r.session);
    for (let i = requests.length - 1; i >= 0; i--) if (requests[i].ts && requests[i].ts < since) requests.splice(i, 1);
  }
  // B5 review F12: --since also bounds the transcripts' spawn prompts and saved-output entries.
  if (since !== null) {
    sink.prompts = sink.prompts.filter((p) => !p.ts || p.ts >= since);
    sink.saved = sink.saved.filter((x) => !x.ts || x.ts >= since);
  }
  // Spawn prompts: the mod's spawn records; for a session with none, the transcript's Agent calls.
  const spawns = records.spawn.filter((r) => typeof r.promptChars === 'number').map((r) => ({ ...r, src: 'records' }));
  const withRecords = new Set(spawns.map((s) => s.session));
  const seen = new Map();
  for (const p of sink.prompts.sort((a, b) => a.ts - b.ts)) {
    if (withRecords.has(p.session)) continue;
    if (!seen.has(p.session)) seen.set(p.session, new Set());
    spawns.push({ session: p.session, ...tel.sharedPromptChars(p.text, seen.get(p.session)), src: 'transcript' });
  }
  sink.prompts.length = 0;
  const agents = agentsFrom({ subagents, records, events });
  const model = acc.buildModel({ requests, agents, events: [...selected, ...sink.saved], spawns, prices, models, salt });
  const health = acc.componentHealth(events, records.end);
  // 0.4.6 item 4b(3): what the engine's own cost counter saw that no transcript shows (summary requests,
  // discarded precomputes), less the plugin's keep-alive pings (its own records).
  // WP5 round 6a: with unpriced requests in the selection the transcripts' sum leaves them out, so a figure that subtracts
  // it from the engine's counter would be wrong: the hidden-requests figure is then unknown (null), never a number.
  const hidden = hiddenRequests({ records, want, transcriptUsd: model.totals.usd, fromRecords: Object.values(source).includes('records'), unpriced: model.totals.unpriced, startedBefore });
  const unpricedBy = model.totals.unpriced ? unpricedKeys(requests, prices, cards) : [];
  const claudeEstimate = engineEstimate(records, want, startedBefore);
  // 0.4.6 item 4b(4): the counterfactual (an estimate), on request.
  let vsOff;
  if (args.views && args.views.vsOff) {
    const kinds = new Map(model.agents.map((a) => [`${a.session}|${a.agent}`, a.kind]));
    // the project's salted hash of each selected session (the same hash the headless-run records carry), never a path
    const projectsOf = new Map();
    for (const [sid, file] of located) {
      const h = tel.pathHash(path.dirname(file), salt(sid));
      if (h) projectsOf.set(sid, h);
    }
    const input = cf.inputsFrom({ projects: projectsOf, requests, events: selected, prices, models, shipped, cards, kinds, compactions: model.compaction.list, leverRows: model.levers.rows, pings: records.ping.filter((x) => want.has(x.session)), hiddenUsd: hidden.usd, offWindow: args.offWindow ? Number(args.offWindow) : null, limits: records.limits.filter((x) => want.has(x.session)), runs: dirs.flatMap((d) => batch.parseRuns(io.readTextOrNull(path.join(d, ...batch.RUNS_FILE.split('/'))) || '')), sidOf: (s) => tel.pathHash(core.shortId(s), salt(s)) });
    const bySession = sessionBills({ sessions, model, records, source, startedBefore });
    vsOff = cf.counterfactual(input, { actualUsd: hidden.usd === null ? model.totals.usd : model.totals.usd + hidden.usd + hidden.pingsUsd, transcriptUsd: model.totals.usd, pingsUsd: hidden.usd === null ? undefined : hidden.pingsUsd, bySession });
  }
  // 0.5.0: the advice (what could still be recovered), from the same requests and the process environment. Pull only; never part of a saving.
  let opportunity;
  try {
    const kinds = new Map(model.agents.map((a) => [`${a.session}|${a.agent}`, a.kind]));
    const projects = new Map();
    for (const [sid, file] of located) {
      const h = tel.pathHash(path.dirname(file), salt(sid));
      if (h) projects.set(sid, h);
    }
    const compactions = requests.filter((r) => r.compact && typeof r.compact === 'object').map((r) => ({ session: r.session, agent: r.agent, ts: r.ts, trigger: r.compact.trigger || null }));
    const lookup = (name) => (env && typeof env[name] === 'string' ? { value: env[name], source: 'env' } : null);
    opportunity = advice.opportunityOf({ rows: requests, prices, lookup, events: selected, compactions, kinds, projects });
  } catch (e) {
    opportunity = undefined;
  }
  if (records.truncated) notes.push(`${records.truncated} telemetry record(s) were cut to their core fields (over the record size bound)`);
  // A model with no price is counted and named, never priced at a guess and never summed as 0; a model Claude Code priced
  // at another model's rates keeps its own note (that price is not used).
  const notLearned = unpricedBy.filter((x) => !x.ccDefault);
  const ccDefault = unpricedBy.filter((x) => x.ccDefault);
  if (notLearned.length) notes.push(`price not learned yet (${notLearned.reduce((n, x) => n + x.requests, 0)} requests of ${notLearned.map((x) => x.key).join(', ')}): their cost is left out of the dollar figures (set stats.pricesPerMTok.<model>)`);
  if (ccDefault.length) notes.push(`priced by Claude Code at another model's rates (not used): ${ccDefault.map((x) => x.key).join(', ')} (${ccDefault.reduce((n, x) => n + x.requests, 0)} requests left out of the dollar figures)`);
  if (requests.some((r) => FAST_MODE_MODELS.includes(normalizeModelId(r.model)))) notes.push(FAST_MODE_NOTE);
  const noThink = model.totals.requests - model.totals.thinkRequests;
  if (noThink > 0) notes.push(`thinking tokens unknown for ${noThink} request(s) (records of an engine that does not report them); per-request means count only the known ones`);
  return {
    version: 2,
    sessionId: sessions.length === 1 ? sessions[0] : null,
    sessions,
    since: since !== null ? new Date(since).toISOString() : null,
    source,
    mainFile: sessions.length === 1 ? located.get(sessions[0]) || null : null,
    eventDirs: dirs,
    totals: model.totals,
    agents: model.agents.map((a) => ({ ...a, type: a.agentType })),
    byModel: model.byModel,
    byCell: model.byCell,
    byLevel: model.byLevel,
    levers: model.levers,
    g7: model.g7,
    lifecycle: model.lifecycle,
    compaction: model.compaction,
    hidden,
    claudeEstimateUsd: claudeEstimate,
    unpricedKeys: unpricedBy,
    ...(vsOff ? { vsOff } : {}),
    ...(opportunity ? { opportunity } : {}),
    limits: acc.limitsSummary(records.limits),
    components: { ...health, events: summarizeEvents(events) },
    // B6 review F9: uses of the tools whose deferral is watched (AskUserQuestion is kept in front, Artifact
    // deferred), per session, so the effect shows against a control session.
    watched: watchedUses(requests, selected),
    events: summarizeEvents(events),
    records: { req: records.req.length, spawn: records.spawn.length, limits: records.limits.length, end: records.end.length },
    // B9: the advice the mod gave and what followed (PLAN §7 S2 counters).
    advice: acc.adviceCounters(selected),
    // B9b / B9c: keep-alive pings and their net, the cold cut.
    keepalive: acc.keepaliveCounters(selected),
    coldCut: acc.coldCutCounters(selected),
    notes,
    // B9: scripts/audit.mjs replays the requests (never in the JSON of stats itself).
    ...(args.keepRequests ? { requests, selectedEvents: selected } : {}),
  };
}

// ---------------------------------------------------------------- text

const num = (n) => (n === null || n === undefined ? 'n/a' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 }));
const usd = (n) => {
  if (n === null || n === undefined) return 'n/a';
  const s = Math.abs(n).toFixed(Math.abs(n) >= 100 ? 2 : 4);
  // a negative figure that rounds to zero prints without a sign (no "-$0.0000")
  return (n < 0 && Number(s) !== 0 ? '-' : '') + '$' + s;
};
// A group none of whose requests has a price shows no dollar (never $0); one with some priced requests shows their sum.
const usdOf = (x, unpriced, requests) => (requests > 0 && unpriced === requests ? 'n/a' : usd(x));
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const pad = (s, w, right) => {
  const t = String(s ?? '-');
  if (t.length >= w) return t.slice(0, w);
  return right ? ' '.repeat(w - t.length) + t : t + ' '.repeat(w - t.length);
};

function table(L, cols, rows) {
  L.push(cols.map(([h, w, r]) => pad(h, w, r)).join(' '));
  for (const row of rows) L.push(cols.map(([, w, r], i) => pad(row[i], w, r)).join(' '));
}

// 0.4.6 item 4b(5): the lever table does not hold the two levers that mattered most on the long-session replay.
const LEVERS_PARTIAL = 'partial: excludes the window and the compaction mode; see --vs-off';
// 0.4.6 fix 2 (smoke46 check 7b): the rows are point values; the ranges are the counterfactual's, per lever.
const LEVERS_POINT = "(each row a point estimate without a range; the levers' ranges are in --vs-off)";

function compactionLines(L, c) {
  if (!c || !c.list.length) return;
  const order = ['stub', 're-stub', 'native', 'unknown'];
  const types = order.filter((t) => c.byType[t]);
  L.push('', `Compactions (${c.list.length}): ${types.map((t) => `${t} ${c.byType[t].n}`).join(' · ')} (the first request after each: tokens written again, their list price, the context it sent)`);
  L.push(`  ${pad('type', 10)} ${pad('n', 4, true)} ${pad('rewrite tok', 12, true)} ${pad('rewrite $', 10, true)} ${pad('ctx after mean', 14, true)}`);
  for (const t of types) {
    const x = c.byType[t];
    L.push(`  ${pad(t, 10)} ${pad(x.n, 4, true)} ${pad(num(x.rewrite), 12, true)} ${pad(usdOf(x.usd, x.unpriced, x.n), 10, true)} ${pad(num(x.ctxAfterMean), 14, true)}`);
  }
  const shown = c.list.slice(0, 40);
  for (const x of shown) L.push(`    ${new Date(x.ts).toISOString().slice(11, 19)}Z ${pad(x.agent, 20)} ${pad(x.type, 8)} before ${pad(num(x.ctxBefore), 9, true)} · after ${pad(num(x.ctxAfter), 9, true)} · rewrite ${pad(num(x.rewrite), 9, true)} (${usd(x.usd)})`);
  if (c.list.length > shown.length) L.push(`    ... ${c.list.length - shown.length} more (--json)`);
}

// A lever row none of whose events has a price shows n/a in every dollar column (never $0); a row that is partly unpriced
// shows the figure of its priced events, and a line under the table says how many events are without a price.
export function leverTable(L, rows, keyCols) {
  const d = (r, x) => (x === null || x === undefined ? 'n/a' : usd(x));
  table(
    L,
    [...keyCols.map(([h, w]) => [h, w]), ['lever', 16], ['events', 6, true], ['tok added', 10, true], ['$ added', 10, true], ['tok kept out', 12, true], ['$ saved', 10, true], ['read-backs', 10, true], ['$ counter', 10, true], ['$ net', 10, true]],
    rows.map((r) => [...keyCols.map(([, , f]) => f(r)), r.lever, r.events, num(r.tokensAdded), d(r, r.usdAdded), num(r.tokensKeptOut), d(r, r.usdSaved), r.readBacks, d(r, r.usdCounter), d(r, r.usdNet)]),
  );
  const partly = rows.filter((r) => r.unpriced > 0 && r.unpriced + (r.unclear || 0) < r.events);
  if (partly.length) L.push(`  (${partly.reduce((n, r) => n + r.unpriced, 0)} lever event(s) without a price are left out of the dollar columns of ${partly.length} row(s); a row without any price shows n/a)`);
  for (const r of rows.filter((x) => x.unclear > 0)) L.push(`  (${r.lever}: ${r.unclear} loop(s) read ${num(r.readOverBase)} tokens more than the shared base on their first request: a cache an earlier run wrote, so what the deferral changed cannot be told and its dollars are n/a)`);
}

// The advice block: only the rows that say something (not the ok ones) and the info lines under the header, then the hints line;
// nothing at all for a user with nothing to recover (a hints line alone when hint events exist). Lines of a block hold no blank.
export function opportunityLines(opp) {
  if (!opp || !Array.isArray(opp.rows)) return [];
  const rows = opp.rows.filter((r) => r.level !== 'ok');
  const hints = Object.entries(opp.hints || {}).map(([id, h]) => `${id} shown ${h.shown}, followed ${h.followed}, ignored ${h.ignored}`);
  const hintLine = hints.length ? [`  hints: ${hints.join('; ')}`] : [];
  if (!rows.length) return hints.length ? ['', hintLine[0].trim()] : [];
  const out = ['', advice.OPPORTUNITY_HEADER];
  // stats reads the environment and not the settings files, so its idle compaction row can differ from the doctor's
  for (const r of rows) out.push(`  ${r.check}: ${r.detail}${r.check === 'idle compaction' ? ' (stats does not read your settings file; /usage-saver:doctor does)' : ''}`, ...(r.fix ? [`    to change: ${r.fix}`] : []));
  for (const r of opp.info || []) out.push(`  ${r.check}: ${r.detail}`);
  return [...out, ...hintLine];
}

export function formatReport(rep, views = {}) {
  const L = [];
  const t = rep.totals;
  const scope = rep.sessions.length === 1 ? `session ${rep.sessions[0]} (${rep.source[rep.sessions[0]] || 'records'})` : `${rep.sessions.length} sessions${rep.since ? ` since ${rep.since}` : ''}`;
  L.push(`usage-saver stats v2 · ${scope}`);
  L.push(`requests ${num(t.requests)} · input ${num(t.in)} · cache read ${num(t.cr)} · cache write ${num(t.cw)} (5m ${num(t.cw5)}, 1h ${num(t.cw1)}) · output ${num(t.out)} · thinking ${num(t.think)} (${t.thinkRequests} of ${t.requests} requests report it) · est ${usdOf(t.usd, t.unpriced, t.requests)} list price${t.unpriced ? ` ${t.unpriced < t.requests ? `for the ${t.requests - t.unpriced} priced request(s) ` : ''}(${t.unpriced} request(s) without a price left out)` : ''}${typeof rep.claudeEstimateUsd === 'number' ? ` · Claude Code's estimate ${usd(rep.claudeEstimateUsd)}` : ''}`);
  const h = rep.hidden;
  // the counter below the transcripts (within its rounding) is not a negative hidden figure: no equation that does not hold
  if (h && h.usd === 0 && h.engineUsd !== null && h.engineUsd !== undefined && h.engineUsd - (h.transcriptUsd || 0) - (h.pingsUsd || 0) < 0) L.push(`hidden requests (summaries, precomputes): none seen (the engine cost counter ${usd(h.engineUsd)} is not above the transcripts ${usd(h.transcriptUsd)} plus keep-alive pings ${usd(h.pingsUsd)} (within its rounding): nothing it holds is missing from them)`);
  else if (h && h.usd !== null && h.usd !== undefined) L.push(`hidden requests (summaries, precomputes): ${usd(h.usd)} = engine cost counter ${usd(h.engineUsd)} - transcripts ${usd(h.transcriptUsd)} - keep-alive pings ${usd(h.pingsUsd)} (estimate: the engine's own list-price counter over ${h.loads} process(es); not in any transcript)`);
  else if (h && h.note) L.push(`hidden requests (summaries, precomputes): n/a (${h.note})`);
  const any = Object.values(views).some(Boolean);
  if (views.vsOff && rep.vsOff) L.push(...cf.formatCounterfactual(rep.vsOff));
  // 0.4.6 fix 2 (smoke46 check 7a): every view prints the bill, so every view shows the Compactions block (the
  // default view has it after its lever table).
  if (any) compactionLines(L, rep.compaction);
  if (views.byAgent) {
    L.push('', 'Per agent');
    table(
      L,
      [['agent', 20], ['kind', 19], ['type/name', 20], ['model', 18], ['level', 14], ['req', 5, true], ['output', 9, true], ['thinking', 9, true], ['cache rd', 11, true], ['cache wr', 10, true], ['max ctx', 9, true], ['lapses', 6, true], ['est $', 10, true]],
      rep.agents.map((a) => [a.agent, a.kind, a.name || a.agentType || '-', a.model || '-', a.level, a.totals.requests, num(a.totals.out), num(a.totals.think), num(a.totals.cr), num(a.totals.cw), num(a.totals.maxCtx), a.lapses.length, usdOf(a.totals.usd, a.totals.unpriced, a.totals.requests)]),
    );
  }
  if (views.byCell) {
    L.push('', 'Per cell (family · class · kind · effort)');
    table(
      L,
      [['family', 8], ['class', 5], ['kind', 19], ['effort', 7], ['agents', 6, true], ['req', 6, true], ['think/req', 9, true], ['out/req', 8, true], ['levels', 22], ['lever net', 10, true], ['est $', 10, true]],
      rep.byCell.map((c) => [c.family, c.class, c.kind, c.effort, c.agents, c.requests, num(c.thinkPerReq), num(c.outPerReq), Object.entries(c.levels).map(([k, v]) => `${k}:${v}`).join(' '), usd(c.leverNet), usdOf(c.usd, c.unpriced, c.requests)]),
    );
  }
  if (views.byModel) {
    L.push('', 'Per model');
    table(
      L,
      [['model', 24], ['agents', 6, true], ['req', 6, true], ['output', 10, true], ['thinking', 10, true], ['think/req', 9, true], ['out/req', 8, true], ['lever net', 10, true], ['est $', 10, true]],
      rep.byModel.map((m) => [m.model, m.agents, m.requests, num(m.out), num(m.think), num(m.thinkPerReq), num(m.outPerReq), usd(m.leverNet), usdOf(m.usd, m.unpriced, m.requests)]),
    );
  }
  if (views.levers) {
    L.push('', `Levers per agent (${LEVERS_PARTIAL}) ${LEVERS_POINT}`);
    leverTable(L, rep.levers.byAgent, [['agent', 20, (r) => r.agent]]);
    L.push('', `Levers per cell ${LEVERS_POINT}`);
    leverTable(L, rep.levers.byCell, [['family', 8, (r) => r.family], ['kind', 19, (r) => r.kind], ['effort', 7, (r) => r.effort]]);
    L.push('', `Levers per model ${LEVERS_POINT}`);
    leverTable(L, rep.levers.byModel, [['model', 24, (r) => r.model]]);
  }
  if (!any) {
    L.push('', `Levers (${LEVERS_PARTIAL}) ${LEVERS_POINT} (net list-price estimate: kept-out tokens carried to the end of the agent, minus tokens added, minus read-backs seen)`);
    leverTable(L, rep.levers.byLever, []);
    compactionLines(L, rep.compaction);
    L.push('', 'Thinking and output per request by rule level (compare levels on comparable cells; "none" = no rules text)');
    table(
      L,
      [['family', 8], ['kind', 19], ['effort', 7], ['level', 16], ['agents', 6, true], ['req', 6, true], ['think/req', 9, true], ['out/req', 8, true]],
      rep.byLevel.map((c) => [c.family, c.kind, c.effort, c.level, c.agents, c.requests, num(c.thinkPerReq), num(c.outPerReq)]),
    );
    const g = rep.g7;
    L.push('', 'G7 counters');
    const rb = g.readBack.byLevel.reduce((s, x) => ({ whole: s.whole + x.whole, ranged: s.ranged + x.ranged, search: s.search + x.search }), { whole: 0, ranged: 0, search: 0 });
    const rbn = rb.whole + rb.ranged + rb.search;
    L.push(`  (a) reads of saved output: whole ${rb.whole} · ranged ${rb.ranged} · searched ${rb.search}${rbn ? ` (whole ${pct(rb.whole / rbn)})` : ''}`);
    for (const x of g.readBack.byLevel) if (x.whole + x.ranged + x.search) L.push(`      level ${x.level}${x.savedOutputLine ? ' + saved-output line' : ''}: whole ${x.whole} · ranged ${x.ranged} · searched ${x.search} (${x.agents} agents)`);
    for (const x of g.readBack.byCell) if (x.whole + x.ranged + x.search) L.push(`      ${x.family} ${x.kind}: whole ${x.whole} · ranged ${x.ranged} · searched ${x.search}`);
    if (g.outline && g.outline.outlined) L.push(`      outline read-back share: ${g.outline.readAgain} of ${g.outline.outlined} outlined reads read again`);
    L.push(`      spill read-back share: ${g.spill.readBack} of ${g.spill.saved} saved files read back (${pct(g.spill.share)}); plugin spills ${g.spill.byKind.spill.readBack}/${g.spill.byKind.spill.saved}, Claude Code's saved results ${g.spill.byKind.persisted.readBack}/${g.spill.byKind.persisted.saved}`);
    L.push(`  (b) whole-file Writes of a path already written by the same agent: ${g.writes.repeats} (on ${g.writes.repeatedPaths} of ${g.writes.paths} paths), ${num(g.writes.repeatChars)} chars`);
    L.push(`  (c) spawn prompts: ${g.spawnPrompts.spawns} · ${num(g.spawnPrompts.promptChars)} chars · shared with earlier prompts of the session ${num(g.spawnPrompts.sharedChars)} (${pct(g.spawnPrompts.share)})`);
    const lc = rep.lifecycle;
    L.push('', 'Lifecycle');
    L.push(`  cache lapses ${lc.lapses.count} (wakes of an idle agent ${lc.lapses.wakes}${lc.lapses.returns > 0 ? `, your returns after the cache lapsed ${lc.lapses.returns}` : ''}): ${num(lc.lapses.rewritten)} tokens written again, ${usd(lc.lapses.usd)} over a cache hit${lc.lapses.wakes > 0 ? `; the wakes ${usd(lc.lapses.wakeUsd)} vs ${usd(lc.lapses.successorUsd)} for successors from a handoff (80k each)` : ''}${lc.lapses.returns > 0 ? `; your returns ${usd(lc.lapses.returnUsd)}` : ''}`);
    L.push(`  context: ${pct(lc.ctxBands.above400kShare)} of requests above 400k; ${Object.entries(lc.ctxBands.byKind).map(([k, b]) => `${k} ${Object.entries(b).filter(([, n]) => n).map(([id, n]) => `${id}:${n}`).join(' ') || '-'}`).join(' | ') || 'no requests'}`);
    const cd = lc.compactions.decisions;
    if (cd && (Object.keys(cd.byAction).length || cd.instructions)) L.push(`  compaction decisions (mod): ${Object.entries(cd.byAction).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}${cd.freedShareMean === null ? '' : `; stubs freed ${Math.round(cd.freedShareMean * 100)} % of the context (mean, estimate)`}${Object.keys(cd.byReason).length ? `; reasons ${Object.entries(cd.byReason).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}; summary instructions sent ${cd.instructions} (keep-file ${cd.keepFile})`);
    L.push(`  compactions ${lc.compactions.transcript} in transcripts (${Object.entries(lc.compactions.byTrigger).map(([k, v]) => `${k} ${v}`).join(', ') || '-'}), ${lc.compactions.hookRecords} PreCompact records; tool results in the ${tel.REFETCH_REQUESTS} requests after: ${lc.compactions.refetchTokensMean === null ? 'n/a' : `${num(lc.compactions.refetchTokensMean)} tokens mean`}; fresh starts: ${lc.freshStarts.refetchTokensMean === null ? 'n/a' : `${num(lc.freshStarts.refetchTokensMean)} tokens mean`} (${lc.freshStarts.agents} agents)`);
    L.push(`  countdown rows ${lc.countdownRows} · hidden forks ${lc.hiddenForks} over ${lc.mainTurns} main turns (${lc.forksPerMainTurn === null ? 'n/a' : lc.forksPerMainTurn} per turn)`);
    const ad = rep.advice;
    if (ad) L.push(`  advice: stale-wake lines ${ad.staleWake} · refusals ${ad.refused} (then: ${Object.entries(ad.followups).map(([k, v]) => `${k} ${v}`).join(', ') || '-'}; repeats passed ${ad.repeatPassed}) · notes to running agents ${ad.notesQueued}/${ad.notes} · before-lapse ${ad.beforeLapse} · rotate ${ad.rotate} · spawn-size ${ad.spawnSize} · handoff files declared ${ad.handoffDeclared}, prompts printed ${ad.handoffCommand} · lapsed wakes seen by the mod ${ad.lapsedWakes} (${usd(ad.lapsedWakeUsd)}; ${ad.lapsedAdvised} after advice)`);
    const kk = rep.keepalive;
    // Fix round 5: a missing dollar is never shown as $0: pings and periods without one are counted apart.
    const kUnp = (k) => (k.unpricedPings + k.unpriced > 0 ? ` · ${k.unpricedPings} ping(s) and ${k.unpriced} idle period(s) on the price bound (no dollar)` : '');
    const kPer = (k) => (k.periods === 0 && k.unpriced > 0 ? '' : ` · idle periods ${k.periods}: ${Object.entries(k.byOutcome).map(([o, v]) => `${o} ${v}`).join(', ') || '-'} · re-writes avoided ${usd(k.avoidUsd)} · net of settled periods ${usd(k.netUsd)}`);
    if (kk && (kk.pings || kk.periods || kk.unpriced || Object.keys(kk.stops).length)) L.push(`  keep-alive: ${kk.pings} ping(s), ${kk.answered} answered, ${kk.renewed} renewed the cache (${kk.pingUsd === null ? 'no dollar' : usd(kk.pingUsd)}${kk.outMean === null ? '' : `, ${num(kk.outMean)} output tokens mean`}${kk.shareMean === null ? '' : `, ${pct(kk.shareMean)} of the context read mean`}${kk.effortDiffers ? `; ${kk.effortDiffers} at another effort than the loop's: REPORT IT` : ''})${kPer(kk)}${kUnp(kk)}${Object.keys(kk.stops).length ? ` · stopped: ${Object.entries(kk.stops).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}`);
    const cc = rep.coldCut;
    if (cc && (cc.armed || cc.cut || Object.keys(cc.notArmed).length)) L.push(`  cold cut: armed ${cc.armed}, cut ${cc.cut}${cc.freedShareMean === null ? '' : ` (${pct(cc.freedShareMean)} of the context freed mean, ${num(cc.freedTokens)} tokens)`}${Object.keys(cc.notTaken).length ? `, not taken: ${Object.entries(cc.notTaken).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}${Object.keys(cc.notArmed).length ? ` · not armed: ${Object.entries(cc.notArmed).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''} · window restored ${cc.restored}${cc.restoreFailed ? ` (${cc.restoreFailed} failed: REPORT IT)` : ''}`);
    const lim = rep.limits;
    if (lim.readings) L.push('', `Rate limits (${lim.readings} readings): ${Object.entries(lim.windows).map(([k, w]) => `${k} ${w.first}% -> ${w.last}%`).join(' · ') || '-'}${lim.sessionUsd !== null ? ` · engine cost counter, last reading ${usd(lim.sessionUsd)}` : ''}`);
  }
  L.push(...opportunityLines(rep.opportunity));
  const c = rep.components;
  const n = (k) => c.events.counts[k] || 0;
  L.push('', `Components (${c.events.total} events from ${rep.eventDirs.length === 1 ? 'the data folder' : rep.eventDirs.length ? `${rep.eventDirs.length} data folders` : 'no data folder found'}; records: ${rep.records.req} req, ${rep.records.spawn} spawn, ${rep.records.limits} limits)`);
  L.push(`  rules ${n('rules:injected') + n('inject:rules')} sent, ${n('rules:skip-repeat') + n('inject:skip-repeat')} repeats skipped · spill ${n('spill:spill')}, noise folds ${n('spill:fold')} (${num(c.events.spillSavedChars)} chars kept out), enriched ${n('spill:enrich-persisted')} · outline ${n('outline:outline')}, repeat reads passed ${n('outline:pass-repeat')} · guard denials ${n('guard:deny')} · switches applied ${n('lifecycle:applied')}, respected ${n('lifecycle:respected-user-value')} · effort held ${n('effort:applied')}, skipped ${n('effort:skip')}`);
  if (rep.watched) L.push(`  watched tools (calls per session): ${Object.entries(rep.watched.total).map(([t, v]) => `${t} ${v}`).join(' · ')} over ${rep.watched.sessions} session(s)${rep.watched.deferredByPlugin.length ? ` (deferred by the plugin: ${rep.watched.deferredByPlugin.join(', ')})` : ''}`);
  const errs = Object.entries(c.errors);
  L.push(`  errors ${errs.length ? errs.map(([k, v]) => `${k}: ${v}`).join(', ') : 0} · tripped ${c.tripped.length ? c.tripped.map((x) => `${x.component}${x.reason ? ` (${core.clip(x.reason, 80)})` : ''}`).join(', ') : 'none'} · telemetry writer: ${c.writer.dropped} dropped, ${c.writer.failedWrites} failed writes`);
  if (rep.notes.length) {
    L.push('');
    for (const x of rep.notes) L.push(`note: ${x}`);
  }
  return L.join('\n');
}

export async function main(argv = process.argv.slice(2), env = process.env, readStdinText = () => fs.readFileSync(0, 'utf8')) {
  let args = parseArgs(argv);
  if (args.argsStdin && !args.errors.length) {
    // /usage-saver:stats served by the mod: the arguments arrive on stdin, verbatim, through no shell.
    let words;
    try {
      words = splitArgs(readStdinText().replace(/\r?\n$/, ''));
    } catch (e) {
      console.error(`usage-saver stats: ${e.message}\n${USAGE}`);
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
  const rep = await buildReport(args, env);
  if (rep.error) {
    console.error(`usage-saver stats: ${rep.error}`);
    return 1;
  }
  let text = args.json ? JSON.stringify(rep, null, 2) : formatReport(rep, args.views);
  if (args.fallback && !args.json) text += '\nnote: this is the fallback of /usage-saver:stats for a session where the plugin\'s mod is not loaded: it shows the summary only. For the other views run in a terminal: node ' + path.join(io.PLUGIN_ROOT, 'scripts', 'stats.mjs') + ' --help';
  console.log(text);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => (process.exitCode = code));
}
