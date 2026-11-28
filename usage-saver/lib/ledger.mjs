// usage-saver agent ledger and lifecycle advice (B9; PLAN K9, §7 S2/S3, A1-A8,
// synergy G2/G3). Pure functions only: the mod (hooks/mod.mjs) feeds the ledger from agent.spawn, turn.step,
// tool.call and $.agent.list(), and does every read and write; scripts/agents.mjs and scripts/audit.mjs read
// the ledger's mirror file. Nothing here stops, spawns, resumes or re-routes an agent, and nothing here
// names or sets an effort level, a thinking setting or a model: a record keeps the model and the effort a
// request CARRIED (read from the step, as telemetry does), for the table only.
//
// Texts the plugin adds (each one line, numbers and names only, well under 200 tokens):
//   stale-wake advice  context line on the SendMessage result (it arrives after the send: PLAN K9, a probe run)
//   refusal            the opt-in refuse-once answer (`{ deny }`), once per target per cache lapse
//   before-lapse       context line on the lead's next tool result while an idle agent's cache nears its end
//   rotate advice      context line on the lead's next tool result after a big agent ended its turn
//   spawn-size note    context line on an Agent result whose prompt names large existing files
//   context note (G3)  one row appended to a RUNNING agent's own conversation ($.session.append)
import { priceFor, shownModel, TTL_MS, TTL_SLACK_MS, SUCCESSOR_TOKENS } from './telemetry.mjs';

export const LEDGER_SCHEMA = 1;
// Agents kept per session (the oldest ended ones go first beyond it).
export const MAX_AGENTS = 400;
// An idle agent's cache "nears its end" this long before its TTL (at most 40% of the TTL: 2 min on a 5m cache).
export const BEFORE_LAPSE_MS = 10 * 60000;
// File bytes per token for the spawn-size estimate (the rules texts' conservative 3.0).
export const FILE_CHARS_PER_TOKEN = 3.0;
// Bounds: a handoff path, the note after it, a scanned text, a line the plugin adds.
export const MAX_PATH = 300;
export const MAX_NOTE = 160;
export const MAX_DESCRIPTION = 60;
export const MAX_SCAN = 500000;
export const MAX_LINE = 700;
// 0.4.6 item 2 (a replay of long sessions: replaced generations shown "running / in use" for hours): an agent that was
// listed and is missing from a successful $.agent.list() read is `ended (gone)` once a read at least GONE_GAP_MS
// after the first miss still misses it (two consecutive reads), or GONE_MS after the first miss; a request or tool
// round seen open for OPEN_MS (the default request timeout) with no end is `stale (no end seen)`, not "in use".
export const GONE_GAP_MS = 5000;
export const GONE_MS = 10 * 60000;
export const OPEN_MS = 10 * 60000;
// Request kinds a running loop can be in.
const RUNNING = new Set(['running', 'waiting', 'pending']);
const ENDED = new Set(['completed', 'failed', 'killed']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const str = (v, max = 120) => (typeof v === 'string' && v !== '' ? v.slice(0, max) : null);
// A model is kept by its normalised id (the price lookup normalises the same way); a cloud resource name never carries its account part in.
const modelOf = (v) => {
  const m = typeof v === 'string' && v !== '' ? shownModel(v.slice(0, 300)) : null;
  return typeof m === 'string' ? m.slice(0, 80) : null;
};
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, ' ');

// ---------------------------------------------------------------- numbers as text

export function kTokens(n) {
  const v = num(n);
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1000) return `${Math.round(v / 1000)}k`;
  return String(Math.round(v));
}
export function minutes(ms) {
  const v = num(ms);
  if (v < 60000) return `${Math.max(0, Math.round(v / 1000))} s`;
  if (v < 120 * 60000) return `${Math.round(v / 60000)} min`;
  return `${(v / 3600000).toFixed(1)} h`;
}
export function dollars(x) {
  if (typeof x !== 'number' || !Number.isFinite(x)) return 'n/a';
  return `$${x >= 10 ? x.toFixed(1) : x >= 0.1 ? x.toFixed(2) : x.toFixed(4)}`;
}

// ---------------------------------------------------------------- handoff declaration (G2)

// The last `Handoff file: <path>` line of a text (its own line; a bullet, a quote mark or bold markers may
// lead it). The path is a backquoted, quoted or plain token; what follows it on the line is kept as a note
// ("(section "Handoff" of zone z1)"). Linear: one bounded pattern per line start, the text cut to MAX_SCAN.
// B9 review F11: the last line that holds a usable path wins (an empty or placeholder `Handoff file:` line after it
// never wipes it); a `<...>` placeholder and an unquoted path with a space are no path.
// Final fix 10b (bal-life: an agent ended its last line with it): a declaration inside a line ("... saved.
// Handoff file: notes/h.md") counts too when what follows is one path-like token (a folder separator or a file
// extension); the rest of that line is no note.
export function parseHandoff(text) {
  if (typeof text !== 'string' || text.length < 14) return null;
  const t = text.length > MAX_SCAN ? text.slice(-MAX_SCAN) : text;
  const re = /^[ \t>*_+-]{0,8}handoff file\*{0,2}:\*{0,2}[ \t]*([^\n\r]*)$/gim;
  const found = [];
  for (let m = re.exec(t); m; m = re.exec(t)) {
    found.push({ at: m.index, rest: m[1], inline: false });
    if (m[0].length === 0) re.lastIndex++;
  }
  // (one literal pattern over the text, the rest of the line read through a bounded look-ahead, the line starts
  // walked forward once: linear; a match at a line start was taken above)
  const inl = /(?<![\p{L}\p{N}_])handoff file\*{0,2}:\*{0,2}(?=[ \t]*([^\n\r]{0,400}))/giu;
  let ls = 0;
  let nl = t.indexOf('\n');
  for (let m = inl.exec(t); m; m = inl.exec(t)) {
    while (nl !== -1 && nl < m.index) {
      ls = nl + 1;
      nl = t.indexOf('\n', ls);
    }
    if (m.index - ls > 8 || !/^[ \t>*_+-]*$/.test(t.slice(ls, m.index))) found.push({ at: m.index, rest: m[1], inline: true });
  }
  found.sort((a, b) => a.at - b.at);
  for (let i = found.length - 1; i >= 0; i--) {
    const h = found[i].inline ? inlineHandoffOf(found[i].rest) : handoffOf(found[i].rest);
    if (h) return h;
  }
  return null;
}
const PATH_LIKE = /[\/\\]|\.[A-Za-z0-9]{1,10}$/;
function inlineHandoffOf(rest) {
  const r = rest.trim();
  const q = r[0];
  let p;
  if (q === '`' || q === '"' || q === "'") {
    const end = r.indexOf(q, 1);
    if (end <= 1) return null;
    p = r.slice(1, end);
  } else p = r.split(/\s/, 1)[0].replace(/[.,;:)\]]+$/, '');
  p = clean(p).trim();
  if (p === '' || p.length > MAX_PATH || /\s{2,}/.test(p) || /[<>]/.test(p) || !PATH_LIKE.test(p)) return null;
  return { path: p, note: null };
}
function handoffOf(line) {
  let rest = line.trim();
  let p = null;
  const open = rest[0];
  if (open === '`' || open === '"' || open === "'") {
    const end = rest.indexOf(open, 1);
    if (end > 1) {
      p = rest.slice(1, end);
      rest = rest.slice(end + 1);
    }
  }
  if (p === null) {
    const cut = rest.search(/\s\(|\s+-\s|\s+—\s/);
    p = (cut === -1 ? rest : rest.slice(0, cut)).trim();
    rest = cut === -1 ? '' : rest.slice(cut);
    p = p.replace(/[.,;:]+$/, '');
    if (/\s/.test(p)) return null;
  }
  p = clean(p).trim();
  if (p === '' || p.length > MAX_PATH || /\s{2,}/.test(p) || /^<.*>$/.test(p) || /[<>]/.test(p)) return null;
  const note = clean(rest).trim().slice(0, MAX_NOTE);
  return { path: p, note: note || null };
}

// ---------------------------------------------------------------- records

export function emptyRecord(id) {
  return {
    id,
    name: null,
    type: null,
    kind: null,
    model: null,
    effort: null,
    parent: null,
    description: null,
    spawnedAt: null,
    requests: 0,
    ctx: 0,
    lastAt: null,
    lastEndAt: null,
    lastStop: null,
    ttl: null,
    status: null,
    inFlight: false,
    handoff: null,
    notes: [],
    resumes: 0,
    wakes: 0,
    lapsedWakes: 0,
    advised: 0,
    refused: 0,
    rotateAdvisedAt: null,
    beforeLapseFor: null,
    contextWindow: null,
    listTokens: null,
    listedAt: null,
    // Pre-release round: the start of the last keep-alive ping that renewed this loop's cache (read >= 90 %).
    renewedAt: null,
    // 0.4.0 item 10a: the idle period (its last request's start) the warm-agent advice was given for.
    warmAdvisedFor: null,
    // 0.4.6 item 2: the open request's start; the latest sign it runs (a spawn, a request start, a tool round, the
    // engine's list saying running); gone from the engine's list (ended), and since when a read missed it.
    pendingStart: null,
    runningAt: null,
    gone: false,
    missingSince: null,
  };
}

// 0.4.6 fix 1 (RL F1): a request of the agent is open (in flight) and started under OPEN_MS ago: whatever the list
// says, the agent runs (the engine may list it again; a list read can miss a loop mid-request).
function requestOpen(rec, now) {
  if (!rec || rec.inFlight !== true || typeof now !== 'number') return false;
  const t = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : -Infinity);
  return now - Math.max(t(rec.pendingStart), t(rec.runningAt)) < OPEN_MS;
}

// 0.4.6 item 2: the agent left the engine's list (two reads without it, or GONE_MS since the first miss); never while
// a request of it is open under OPEN_MS old (fix 1, RL F1).
export function goneNow(rec, now) {
  if (!rec || rec.id === 'main') return false;
  return rec.gone === true || (typeof rec.missingSince === 'number' && typeof now === 'number' && now - rec.missingSince >= GONE_MS && !requestOpen(rec, now));
}

function markGone(rec) {
  rec.gone = true;
  rec.status = 'ended';
  rec.inFlight = false;
  rec.pendingStart = null;
}

function markLive(rec, now) {
  rec.gone = false;
  rec.missingSince = null;
  rec.runningAt = now;
}

// 0.4.6 item 2: what a record that says it runs (a request in flight, or status running) is now: 'in-use' while the
// latest sign it runs is under OPEN_MS old, 'stale' past it (no end seen); null for a record that does not say so.
export function openState(rec, now) {
  if (!rec || goneNow(rec, now) || !(rec.inFlight || rec.status === 'running')) return null;
  const t = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : -Infinity);
  const since = typeof rec.runningAt === 'number' ? rec.runningAt : Math.max(t(rec.pendingStart), t(rec.lastEndAt), t(rec.listedAt), t(rec.spawnedAt), t(rec.lastAt));
  if (typeof now !== 'number' || !Number.isFinite(since)) return 'in-use';
  return now - since < OPEN_MS ? 'in-use' : 'stale';
}

export function createLedger() {
  return { agents: new Map(), session: null };
}

export function recordOf(ledger, id) {
  if (!ledger.agents.has(id)) {
    if (ledger.agents.size >= MAX_AGENTS) prune(ledger);
    ledger.agents.set(id, emptyRecord(id));
  }
  return ledger.agents.get(id);
}

function prune(ledger) {
  const ended = [...ledger.agents.values()].filter((r) => r.id !== 'main' && r.status === 'ended').sort((a, b) => (a.lastAt || 0) - (b.lastAt || 0));
  const drop = ended.length ? ended : [...ledger.agents.values()].filter((r) => r.id !== 'main').sort((a, b) => (a.lastAt || 0) - (b.lastAt || 0));
  for (const r of drop.slice(0, Math.max(1, Math.ceil(MAX_AGENTS / 10)))) ledger.agents.delete(r.id);
}

// agent.spawn (after `next`): names, kind, model, parent, the handoff the prompt declares. A resume keeps the
// record and counts the resume.
export function noteSpawn(ledger, e, r, kind, now) {
  if (!isObj(r) || typeof r.agentId !== 'string' || r.agentId === '') return null;
  const rec = recordOf(ledger, r.agentId);
  const ev = isObj(e) ? e : {};
  if (ev.resume) {
    rec.resumes++;
    rec.kind = rec.kind === 'teammate' ? 'teammate' : 'subagent-resumed';
  } else {
    rec.kind = kind || rec.kind;
    rec.spawnedAt = rec.spawnedAt || now;
  }
  // B9 review F13: a teammate whose name the team already had gets a suffix (`scout-2`): the engine's answer names it.
  const tid = typeof r.teammateId === 'string' && r.teammateId.includes('@') ? r.teammateId.slice(0, r.teammateId.indexOf('@')) : null;
  rec.name = str(tid, 80) || str(ev.name, 80) || rec.name;
  rec.type = str(ev.subagentType, 80) || rec.type;
  rec.model = modelOf(r.model) || rec.model;
  rec.parent = str(ev.parentAgentId, 80) || rec.parent || (ev.resume ? rec.parent : 'main');
  // B9 review F15: a short description only (the mirror file keeps it in plain text).
  rec.description = str(ev.description, MAX_DESCRIPTION) || rec.description;
  rec.status = 'running';
  markLive(rec, now);
  const h = typeof ev.prompt === 'string' ? parseHandoff(ev.prompt) : null;
  if (h) rec.handoff = { ...h, source: ev.resume ? 'resume' : 'spawn', at: now };
  return rec;
}

// The start of a model request of a loop ('main' or an agent id): it runs now, with this model and effort.
export function noteRequestStart(ledger, id, e, now) {
  const rec = recordOf(ledger, id);
  rec.inFlight = true;
  rec.status = 'running';
  rec.pendingStart = now;
  markLive(rec, now);
  if (isObj(e)) {
    if (typeof e.model === 'string') rec.model = rec.model || modelOf(e.model);
    if (typeof e.effort === 'string' || typeof e.effort === 'number') rec.effort = e.effort;
  }
  return rec;
}

// The end of a model request: context, TTL, stop, and whether it was a wake of a lapsed cache (the gap since
// the previous request's start is over the TTL and it read under half of the previous context). `u` is the
// request's usage as telemetry.usageOf gives it (null for a failed request).
export function noteRequestEnd(ledger, id, { u, model, stop, startMs, now, isTeammate }) {
  const rec = recordOf(ledger, id);
  const prev = { lastAt: rec.lastAt, ctx: rec.ctx, ttl: rec.ttl, stop: rec.lastStop };
  rec.inFlight = false;
  rec.pendingStart = null;
  if (typeof model === 'string' && model !== '') rec.model = modelOf(model) || rec.model;
  if (!u) {
    rec.status = 'idle';
    return { rec, lapsedWake: null };
  }
  const ctx = u.in + u.cr + u.cw;
  rec.requests++;
  rec.ctx = ctx;
  rec.lastAt = typeof startMs === 'number' ? startMs : now;
  rec.lastEndAt = now;
  rec.lastStop = typeof stop === 'string' ? stop : null;
  // 0.4.5 FR4: what the last request read from the cache (keep-alive: a ping that misses after a warm request is the
  // mechanism failing; one after a cold request may be the server's eviction).
  rec.lastCr = u.cr;
  // B9 review F4: a request that wrote any 5m entry lapses at the shorter TTL (the engine's rule: shorter wins).
  if (u.cw5 > 0) rec.ttl = '5m';
  else if (u.cw1 > 0) rec.ttl = '1h';
  rec.status = rec.lastStop === 'end_turn' ? (id === 'main' || isTeammate || rec.kind === 'teammate' ? 'idle' : 'ended') : rec.lastStop === 'tool_use' ? 'running' : 'idle';
  if (rec.status === 'running') rec.runningAt = now;
  let lapsedWake = null;
  if (typeof prev.lastAt === 'number' && prev.ctx > 0 && (prev.ttl === '1h' || prev.ttl === '5m') && typeof startMs === 'number') {
    const gap = startMs - prev.lastAt;
    if (gap > TTL_MS[prev.ttl] + TTL_SLACK_MS && u.cr < 0.5 * prev.ctx) {
      rec.lapsedWakes++;
      lapsedWake = { ctx: prev.ctx, idleMs: gap, ttl: prev.ttl, rewritten: u.cw, wake: prev.stop === 'end_turn' };
    }
    if (prev.stop === 'end_turn') rec.wakes++;
  }
  return { rec, lapsedWake };
}

// What $.agent.list() says (status, context, the last request's start and TTL, names): it wins over the
// ledger's own view for the fields it carries.
export function statusOf(listed) {
  const s = isObj(listed) ? listed.status : null;
  if (RUNNING.has(s)) return 'running';
  if (s === 'idle') return 'idle';
  if (ENDED.has(s)) return 'ended';
  return null;
}
export function noteList(ledger, list, now) {
  if (!Array.isArray(list)) return 0;
  let n = 0;
  const seen = new Set();
  for (const a of list.slice(0, MAX_AGENTS)) {
    if (!isObj(a) || typeof a.id !== 'string' || a.id === '') continue;
    const rec = recordOf(ledger, a.id);
    n++;
    seen.add(a.id);
    rec.gone = false;
    rec.missingSince = null;
    // B9 review F13: the engine's (possibly suffixed) name of the list entry wins.
    const tid = typeof a.teammateId === 'string' && a.teammateId.includes('@') ? a.teammateId.slice(0, a.teammateId.indexOf('@')) : null;
    rec.name = str(a.name, 80) || str(tid, 80) || rec.name;
    rec.type = str(a.type, 80) || rec.type;
    if (!rec.kind) rec.kind = a.kind === 'in_process_teammate' ? 'teammate' : null;
    if (a.kind === 'in_process_teammate') rec.kind = 'teammate';
    rec.model = modelOf(a.model) || rec.model;
    rec.description = rec.description || str(a.description, MAX_DESCRIPTION);
    rec.parent = rec.parent || str(a.parentId, 80) || null;
    const st = statusOf(a);
    if (st) rec.status = st;
    if (st && st !== 'running') rec.inFlight = false;
    if (st === 'running') rec.runningAt = now;
    if (typeof a.tokenCount === 'number' && a.tokenCount > 0) rec.listTokens = a.tokenCount;
    if (typeof a.contextWindowSize === 'number' && a.contextWindowSize > 0) rec.contextWindow = a.contextWindowSize;
    const lr = isObj(a.lastRequest) ? a.lastRequest : null;
    if (lr && typeof lr.at === 'number' && Number.isFinite(lr.at)) rec.lastAt = Math.max(rec.lastAt || 0, lr.at);
    if (lr && (lr.cacheTtl === '1h' || lr.cacheTtl === '5m')) rec.ttl = lr.cacheTtl;
    if (lr && (typeof lr.effort === 'string' || typeof lr.effort === 'number')) rec.effort = lr.effort;
    rec.listedAt = now;
  }
  // 0.4.6 item 2: an agent this ledger saw listed that the list no longer holds (a teammate that ended, a subagent
  // whose task the engine dropped). Never listed (a workflow's loop): it cannot leave; only the OPEN_MS rule applies.
  if (list.length <= MAX_AGENTS) {
    for (const rec of ledger.agents.values()) {
      if (rec.id === 'main' || seen.has(rec.id) || rec.gone || typeof rec.listedAt !== 'number') continue;
      if (typeof rec.missingSince !== 'number') rec.missingSince = now;
      else if (now - rec.missingSince >= GONE_GAP_MS && !requestOpen(rec, now)) markGone(rec);
    }
  }
  return n;
}

// The context of an agent as best known: the ledger's last request, else the engine's count.
export const contextOf = (rec) => (rec ? Math.max(num(rec.ctx), rec.ctx > 0 ? 0 : num(rec.listTokens)) : 0);

// ---------------------------------------------------------------- cache state

// The agent's prompt cache now: `in-use` (a request runs), `warm`, `expiring` (within the before-lapse window,
// or past the TTL by less than the uncertain zone), `lapsed` (past TTL + TTL_SLACK_MS), `unknown` (no TTL or
// no request seen). The TTL runs from the START of the agent's last request (AgentRequest.at), or from a later
// keep-alive ping that renewed it (`renewedAt`, pre-release round: an agent the plugin kept warm is not lapsed,
// so it gets no stale-wake line and no refuse-once). `idleMs` stays the time since the agent's own last request.
// 0.4.6 item 2: "in use" only while openState says so; a stale record's cache is judged as an idle one's, from the
// last completed request's start and TTL (`stale: true` says the record claims a run it no longer shows).
export function cacheState(rec, now) {
  if (!rec) return { state: 'unknown', ttl: null, idleMs: null, leftMs: null };
  const ttl = rec.ttl === '1h' || rec.ttl === '5m' ? rec.ttl : null;
  const idle = typeof rec.lastAt === 'number' ? Math.max(0, now - rec.lastAt) : null;
  const open = openState(rec, now);
  if (open === 'in-use') return { state: 'in-use', ttl, idleMs: 0, leftMs: ttl ? TTL_MS[ttl] : null };
  const out = cacheStateIdle(rec, now, ttl, idle);
  return open === 'stale' ? { ...out, stale: true } : out;
}

function cacheStateIdle(rec, now, ttl, idle) {
  if (!ttl || idle === null) return { state: 'unknown', ttl, idleMs: idle, leftMs: null };
  const from = typeof rec.renewedAt === 'number' && rec.renewedAt > rec.lastAt ? rec.renewedAt : rec.lastAt;
  const age = Math.max(0, now - from);
  const ttlMs = TTL_MS[ttl];
  const windowMs = Math.min(BEFORE_LAPSE_MS, Math.round(ttlMs * 0.4));
  const renewed = from !== rec.lastAt ? { renewedAt: from } : {};
  if (age > ttlMs + TTL_SLACK_MS) return { state: 'lapsed', ttl, idleMs: idle, leftMs: 0, lapsedForMs: age - ttlMs, ...renewed };
  if (age >= ttlMs - windowMs) return { state: 'expiring', ttl, idleMs: idle, leftMs: Math.max(0, ttlMs - age), ...renewed };
  return { state: 'warm', ttl, idleMs: idle, leftMs: ttlMs - age, ...renewed };
}

// The cost of waking the agent now (its whole context written to the cache again at its TTL's price) and of a
// successor started from a handoff (B5's figure: 80k tokens written at the agent's own cache lifetime, as the wake is), from the one price table.
export function wakeCosts(rec, prices) {
  // WP5 round 6a: wake and warm at the card of the context's size, the successor at the card of its 80k handoff
  const ctx = rec ? contextOf(rec) : 0;
  const p = rec ? priceFor(rec.model, prices, ctx) : null;
  if (!p) return { wakeUsd: null, successorUsd: null, warmUsd: null };
  const sp = priceFor(rec.model, prices, SUCCESSOR_TOKENS);
  const write = rec.ttl === '5m' ? p.cacheWrite5m : p.cacheWrite1h;
  return { wakeUsd: (ctx * write) / 1e6, successorUsd: (SUCCESSOR_TOKENS * (rec.ttl === '5m' ? sp.cacheWrite5m : sp.cacheWrite1h)) / 1e6, warmUsd: (ctx * p.cacheRead) / 1e6 };
}

// The kind a target's cell is evaluated with when the lead messages it: an ended subagent is resumed by the
// message; a teammate stays a teammate.
export function targetKind(rec) {
  if (!rec) return null;
  if (rec.kind === 'teammate') return 'teammate';
  if (rec.id === 'main') return rec.kind || null;
  if (rec.status === 'ended' || rec.kind === 'subagent-oneshot' || rec.kind === 'subagent-background' || rec.kind === 'subagent-resumed') return 'subagent-resumed';
  return rec.kind || null;
}

// The record a SendMessage `to` names: an agent id, a name, or a teammate's `name@team` address; the newest
// of several holding one name.
export function findTarget(ledger, to) {
  // B9 review F13: a trailing " [ref]" the model copies from a listing is not part of the name.
  const t = typeof to === 'string' ? to.trim().replace(/\s*\[[^\]\n]{1,40}\]$/, '') : '';
  if (!t || t === 'main' || t === '*') return null;
  if (ledger.agents.has(t)) return ledger.agents.get(t);
  const name = t.includes('@') ? t.slice(0, t.indexOf('@')) : t;
  const hits = [...ledger.agents.values()].filter((r) => r.id !== 'main' && (r.name === name || r.name === t));
  if (!hits.length) return null;
  return hits.sort((a, b) => (b.spawnedAt || b.lastAt || 0) - (a.spawnedAt || a.lastAt || 0))[0];
}

export const displayName = (rec) => (rec ? rec.name || (rec.id === 'main' ? 'main' : rec.type ? `${rec.type}:${String(rec.id).slice(0, 10)}` : String(rec.id).slice(0, 18)) : '?');

// ---------------------------------------------------------------- decisions

// The stale-wake decision for a message to `rec` (PLAN K9, D8). `knobs`: the target cell's
// resume.adviceMinContext / resume.refuseOnce / resume.refuseMinContext; `running`: what the engine says
// now (true, false, or null when it could not tell); `interactive`: the main session is interactive
// (refuse-once never runs in `claude -p`). Returns { stale, advise, refuse, facts, why, needsHandoffFile }.
// 0.4.1 item 3: refuseOnce `with-handoff` refuses only an agent that declared a handoff file (`skip` says
// `no-handoff` otherwise); the caller then checks that the file exists (`needsHandoffFile`) before refusing.
export function staleWakeDecision({ rec, now, knobs, running, interactive, prices }) {
  const cs = cacheState(rec ? { ...rec, status: running ? 'running' : rec.status, inFlight: running ? true : rec.inFlight, ...(running ? { runningAt: now, gone: false, missingSince: null } : {}) } : null, now);
  const ctx = contextOf(rec);
  const facts = { ctx, idleMs: cs.idleMs, ttl: cs.ttl, state: cs.state, lapsedForMs: cs.lapsedForMs || 0, ...wakeCosts(rec, prices) };
  const out = { stale: cs.state === 'lapsed' && running === false, advise: false, refuse: false, facts, why: null };
  if (!rec) return { ...out, why: 'no-target' };
  if (running !== false) return { ...out, why: running === null ? 'running-unknown' : 'running' };
  if (cs.state !== 'lapsed') return { ...out, why: `cache-${cs.state}` };
  if (!knobs) return { ...out, why: 'no-cell' };
  const refuseMode = knobs.refuseOnce === true || knobs.refuseOnce === 'with-handoff' ? knobs.refuseOnce : false;
  if (typeof knobs.refuseMin === 'number' && refuseMode && interactive === true && ctx >= knobs.refuseMin) {
    if (refuseMode === true) out.refuse = true;
    else if (rec.handoff && typeof rec.handoff.path === 'string' && rec.handoff.path.trim() !== '') {
      out.refuse = true;
      out.needsHandoffFile = rec.handoff.path.trim();
    } else out.skip = 'no-handoff';
  }
  if (typeof knobs.adviceMin === 'number' && ctx >= knobs.adviceMin) out.advise = true;
  if (!out.refuse && !out.advise) out.why = 'below-threshold';
  return out;
}

// 0.4.0 item 10a (verify P1: cache reads above a 400k context were 9.4% of the reads, an upper bound): a message
// from the lead to an idle agent whose cache is still warm and whose context is at least
// resume.warmAdviceMinContext: one advice line (never a refusal), once per idle period, never for a structured
// message. Its next requests read the whole context again each time; a successor from its handoff starts small.
export function warmAdviceDecision({ rec, now, knobs, running, structured, sender }) {
  const cs = cacheState(rec ? { ...rec, status: running ? 'running' : rec.status, inFlight: running ? true : rec.inFlight, ...(running ? { runningAt: now, gone: false, missingSince: null } : {}) } : null, now);
  const ctx = contextOf(rec);
  const facts = { ctx, idleMs: cs.idleMs, ttl: cs.ttl, state: cs.state };
  const out = { advise: false, facts, why: null };
  if (!rec || rec.id === 'main') return { ...out, why: 'no-target' };
  if (sender !== 'main') return { ...out, why: 'not-lead' };
  if (structured) return { ...out, why: 'structured-message' };
  if (running !== false) return { ...out, why: running === null ? 'running-unknown' : 'running' };
  if (cs.state !== 'warm' && cs.state !== 'expiring') return { ...out, why: `cache-${cs.state}` };
  if (!knobs || typeof knobs.warmAdviceMin !== 'number') return { ...out, why: 'knob-off' };
  if (ctx < knobs.warmAdviceMin) return { ...out, why: 'below-threshold' };
  if (rec.warmAdvisedFor !== null && rec.warmAdvisedFor !== undefined && rec.warmAdvisedFor === rec.lastAt) return { ...out, why: 'advised-this-idle-period' };
  return { ...out, advise: true };
}

// The key of one lapse of one target: the start of the request its cache lifetime counts from.
export const lapseKey = (rec) => `${rec && rec.id}|${rec && typeof rec.lastAt === 'number' ? rec.lastAt : 'none'}`;

// The thresholds of rotate.noteAtContext: null (off), a number, or an ascending list of numbers.
export function noteThresholds(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return [v];
  if (Array.isArray(v)) return [...new Set(v.filter((x) => typeof x === 'number' && Number.isFinite(x) && x > 0))].sort((a, b) => a - b);
  return [];
}
// The highest threshold the context has passed that has no note yet (one note per threshold per agent; a
// jump over two thresholds sends one note).
export function dueNote(rec, thresholds) {
  const ctx = contextOf(rec);
  const sent = new Set(Array.isArray(rec && rec.notes) ? rec.notes : []);
  const passed = thresholds.filter((t) => ctx >= t);
  if (!passed.length) return null;
  const top = passed[passed.length - 1];
  return sent.has(top) ? null : { at: top, also: passed.filter((t) => !sent.has(t)) };
}

// Before-lapse: an idle agent at or above `rotateAt` whose cache is in its last window, once per idle period.
export function beforeLapseDue(rec, now, rotateAt) {
  if (!rec || rec.id === 'main' || typeof rotateAt !== 'number') return null;
  if (contextOf(rec) < rotateAt) return null;
  const cs = cacheState(rec, now);
  if (cs.state !== 'expiring' || !(cs.leftMs > 0)) return null;
  if (rec.beforeLapseFor === rec.lastAt) return null;
  return cs;
}

// Rotation advice at a turn end: the context reached rotate.adviceAtContext or the requests
// rotate.adviceAtRequests; once per agent and threshold.
export function rotateDue(rec, rotateAt, rotateReq) {
  if (!rec || rec.id === 'main') return null;
  const byCtx = typeof rotateAt === 'number' && contextOf(rec) >= rotateAt ? rotateAt : null;
  const byReq = typeof rotateReq === 'number' && rec.requests >= rotateReq ? rotateReq : null;
  if (byCtx === null && byReq === null) return null;
  const mark = `${byCtx || 0}|${byReq || 0}`;
  if (rec.rotateAdvisedAt === mark) return null;
  return { byCtx, byReq, mark };
}

// ---------------------------------------------------------------- texts

const handoffRef = (h) => (h && h.path ? `Handoff file: ${clean(h.path).slice(0, MAX_PATH)}` : null);
const bound = (s) => clean(s).slice(0, MAX_LINE);

// B9 review F10: a model the price table does not know gets no dollar clauses (never "n/a").
const priced = (x) => typeof x === 'number' && Number.isFinite(x);
const aboutUsd = (x) => (priced(x) ? ` (about ${dollars(x)})` : '');
const successorClause = (f, h) => (priced(f.successorUsd) ? `A successor started from its handoff costs about ${dollars(f.successorUsd)}${h ? ` (${h})` : ''}` : `A successor can start from its handoff${h ? ` (${h})` : ''}`);

export function staleWakeLine(rec, f) {
  const n = displayName(rec);
  const h = handoffRef(rec.handoff);
  const ttlHint = f.ttl === '5m' && f.idleMs < 3600000 ? ' With a 1h cache it would still be warm.' : '';
  return bound(`usage-saver: ${n} has about ${kTokens(f.ctx)} tokens of context and its ${f.ttl} cache lapsed ${minutes(f.lapsedForMs)} ago (idle ${minutes(f.idleMs)}): this message re-writes all of it${aboutUsd(f.wakeUsd)}. ${successorClause(f, h)}; /usage-saver:handoff ${n} prints its prompt.${ttlHint}`);
}

// 0.4.0 item 10b: with no handoff file declared, the successor's price alone is not the alternative (the work the
// agent did and did not save would be done again): the text says so and leaves the weighing to the lead.
export function refuseText(rec, f) {
  const n = displayName(rec);
  const h = handoffRef(rec.handoff);
  const alt = h
    ? `${successorClause(f, h)}; /usage-saver:handoff ${n} prints its prompt.`
    : `${n} declared no handoff file: a successor would redo whatever ${n} found or built and did not save, which may cost more than this re-write.`;
  return bound(`usage-saver: not sent, asked once. ${n} has about ${kTokens(f.ctx)} tokens of context and its ${f.ttl} cache lapsed ${minutes(f.lapsedForMs)} ago: this message would re-write all of it${aboutUsd(f.wakeUsd)}. ${alt} Sending the same message again wakes ${n} anyway: this is asked only once for this lapse.`);
}

// 0.4.0 item 10a: the warm-agent line.
export function warmAdviceLine(rec, f) {
  const n = displayName(rec);
  const h = handoffRef(rec.handoff);
  const succ = h ? `a successor started from its handoff (${h}; /usage-saver:handoff ${n} prints its prompt)` : `a successor (${n} declared no handoff file; /usage-saver:handoff ${n} prints a prompt)`;
  return bound(`usage-saver: ${n} has about ${kTokens(f.ctx)} tokens of context (cache warm): every request of this turn reads all of it again. For a new unit of work, ${succ} starts small.`);
}

export function beforeLapseLine(rec, cs) {
  const n = displayName(rec);
  return bound(
    `usage-saver: ${n} (about ${kTokens(contextOf(rec))} tokens) has been idle ${minutes(cs.idleMs)}; its ${cs.ttl} cache lapses in about ${minutes(cs.leftMs)}. Message it before then, or let it lapse and continue its work in a successor started from its handoff (/usage-saver:handoff ${n}).`,
  );
}

export function rotateLine(rec, due) {
  const n = displayName(rec);
  const why = [due.byCtx ? `context from ${kTokens(due.byCtx)}` : null, due.byReq ? `from ${due.byReq} requests` : null].filter(Boolean).join(', ');
  return bound(
    `usage-saver: ${n} ended its turn at about ${kTokens(contextOf(rec))} tokens of context after ${rec.requests} requests (advice ${why}). Its next unit of work costs less in a successor started from its handoff (/usage-saver:handoff ${n}) than on top of this context.`,
  );
}

// G3: the neutral note to the running agent itself.
export function contextNote(rec, at) {
  const h = handoffRef(rec && rec.handoff);
  return bound(`usage-saver note: your context is about ${kTokens(Math.max(at, contextOf(rec)))} tokens; if your task defines a handoff, this is the point for it.${h ? ` (${h})` : ''}`);
}

export function spawnSizeLine(f) {
  const big = f.largest ? ` (largest: ${clean(f.largest.name).slice(0, 80)}, about ${kTokens(f.largest.tokens)})` : '';
  return bound(
    `usage-saver: this spawn prompt names ${f.files} existing file${f.files === 1 ? '' : 's'} of about ${kTokens(f.tokens)} tokens in all${big}. Read whole, they enter the new agent's context at its start; a digest of the parts it needs, or line ranges, cost less.`,
  );
}

// ---------------------------------------------------------------- spawn prompt files (A7)

// Path-like words of a spawn prompt: absolute paths, `~/...`, and relative paths with a folder and an
// extension. Bounded: the first MAX_FILES distinct ones of the first MAX_SCAN chars.
export const MAX_FILES = 40;
export function promptPaths(prompt) {
  if (typeof prompt !== 'string' || prompt.length < 3) return [];
  const t = prompt.length > MAX_SCAN ? prompt.slice(0, MAX_SCAN) : prompt;
  const out = new Set();
  const re = /(?:^|[\s`'"(<[=:,])((?:~\/|\/)[^\s`'"()<>[\]{},;]{1,400}|[A-Za-z0-9_.-]{1,80}\/[^\s`'"()<>[\]{},;]{1,300}\.[A-Za-z0-9]{1,8})/g;
  for (let m = re.exec(t); m && out.size < MAX_FILES; m = re.exec(t)) {
    const p = m[1].replace(/[.,;:!?)]+$/, '').replace(/:\d+(?:-\d+)?$/, '');
    if (p.length > 1 && !p.startsWith('//') && !/^\/[a-z]+$/i.test(p)) out.add(p);
  }
  return [...out];
}

// ---------------------------------------------------------------- views

// One row per agent (main first, then by last request, newest first): the ledger's facts and what follows
// from them now. 0.4.3 item 2: `written` (optional, a Map id -> true / false, filled by the caller's file check)
// tells whether a declared handoff file exists; a path named in the spawn (or resume) prompt whose file is not there
// yet is `handoffPending` (the declaration is kept as recorded; the views say "named in the spawn prompt, not written
// yet" until the file exists).
export const handoffPendingOf = (h, written) => !!(h && h.path && (h.source === 'spawn' || h.source === 'resume') && written === false);
export function handoffLabel(r) {
  if (!r || !r.handoff) return '-';
  const p = clean(r.handoff).slice(0, 120);
  return r.handoffPending ? `${p} (named in the ${r.handoffSource === 'resume' ? 'resume' : 'spawn'} prompt, not written yet)` : p;
}
export function agentRows(ledger, now, prices, written = null) {
  const rows = [];
  for (const rec of ledger.agents.values()) {
    const cs = cacheState(rec, now);
    const gone = goneNow(rec, now);
    // 0.4.6 item 2: the wake and successor figures follow the corrected state: none while it runs, none for a
    // teammate that left the list (it cannot be woken; a subagent that left can still be resumed by a message).
    const noWake = cs.state === 'in-use' || (gone && rec.kind === 'teammate');
    const c = noWake ? { wakeUsd: null, successorUsd: null, warmUsd: null } : wakeCosts(rec, prices);
    const w = rec.handoff && written && typeof written.get === 'function' && typeof written.get(rec.id) === 'boolean' ? written.get(rec.id) : null;
    rows.push({
      id: rec.id,
      name: displayName(rec),
      kind: rec.kind || (rec.id === 'main' ? 'main' : null),
      type: rec.type,
      model: shownModel(rec.model),
      effort: rec.effort,
      context: contextOf(rec),
      requests: rec.requests,
      lastRequestAt: rec.lastAt,
      idleMs: cs.idleMs,
      ttl: cs.ttl,
      cache: cs.state,
      cacheLeftMs: cs.leftMs,
      status: gone ? 'ended' : cs.stale ? 'stale' : rec.status || 'unknown',
      gone,
      wakeShown: !noWake,
      handoff: rec.handoff ? rec.handoff.path : null,
      handoffNote: rec.handoff ? rec.handoff.note : null,
      handoffSource: rec.handoff ? rec.handoff.source || null : null,
      handoffWritten: w,
      handoffPending: handoffPendingOf(rec.handoff, w),
      wakeUsd: c.wakeUsd,
      successorUsd: c.successorUsd,
      warmUsd: c.warmUsd,
      resumes: rec.resumes,
      lapsedWakes: rec.lapsedWakes,
      notes: rec.notes.slice(),
      advised: rec.advised,
      refused: rec.refused,
      parent: rec.parent,
    });
  }
  return rows.sort((a, b) => (a.id === 'main' ? -1 : b.id === 'main' ? 1 : (b.lastRequestAt || 0) - (a.lastRequestAt || 0)));
}

// The subagent cache TTL advice (PLAN K8: advice only; the plugin never changes it): 1h when the session has
// teammates, resumed agents or agents at max effort; 5m would do only for pure waves of one-shot agents at
// xhigh or lower.
export function ttlAdvice(rows) {
  const agents = rows.filter((r) => r.id !== 'main' && r.requests > 0);
  const ttls = [...new Set(agents.map((r) => r.ttl).filter(Boolean))];
  const long = agents.filter((r) => r.kind === 'teammate' || r.kind === 'subagent-resumed' || r.resumes > 0 || r.effort === 'max');
  if (!agents.length) return { advice: null, inForce: ttls, why: 'no agent requests yet' };
  if (long.length) {
    return {
      advice: '1h',
      inForce: ttls,
      why: `${long.length} teammate${long.length === 1 ? '' : 's'}, resumed or max-effort agent${long.length === 1 ? '' : 's'}: a lapse re-writes the whole context`,
      ok: ttls.length === 1 && ttls[0] === '1h',
    };
  }
  return { advice: '5m', inForce: ttls, why: 'only one-shot agents at xhigh or lower: each runs once and is not woken again', ok: ttls.length === 1 && ttls[0] === '5m' };
}

const pad = (s, w) => {
  const t = s === null || s === undefined || s === '' ? '-' : String(s);
  return t.length >= w ? t.slice(0, w) : t + ' '.repeat(w - t.length);
};
const clock = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString().slice(11, 19) : '-');

// 0.4.6 item 2: the status column's words.
export function statusText(r) {
  if (r.gone) return 'ended (gone)';
  if (r.status === 'stale') return 'stale (no end seen)';
  return r.status;
}

export function cacheText(r) {
  if (r.cache === 'in-use') return 'in use';
  if (r.cache === 'unknown') return r.ttl ? 'unknown' : 'unknown TTL';
  if (r.cache === 'lapsed') return `lapsed (${r.ttl})`;
  if (r.cache === 'expiring') return `${r.ttl}, ${minutes(r.cacheLeftMs)} left`;
  return `warm (${r.ttl}, ${minutes(r.cacheLeftMs)} left)`;
}

// The /usage-saver:agents table (plain text; seat names like m2-z1 stay whole up to 18 chars).
export function formatAgents(rows, meta = {}) {
  const L = [];
  const n = rows.filter((r) => r.id !== 'main').length;
  L.push(`usage-saver agents: ${n} agent${n === 1 ? '' : 's'}${meta.session ? ` in session ${String(meta.session).slice(0, 8)}` : ''} (now ${clock(meta.now)} UTC${meta.asOf && meta.now - meta.asOf > 60000 ? `; ledger as of ${clock(meta.asOf)}` : ''})`);
  L.push('');
  const cols = [
    ['agent', 18],
    ['kind', 18],
    ['model', 18],
    ['effort', 6],
    ['context', 8],
    ['reqs', 5],
    ['last req', 9],
    ['idle', 8],
    ['cache', 22],
    ['status', 19],
    ['wake', 7],
    ['successor', 9],
  ];
  L.push(cols.map(([h, w]) => pad(h, w)).join(' ') + ' handoff');
  for (const r of rows) {
    const wake = r.id !== 'main' && r.wakeShown !== false;
    const vals = [r.name, r.kind, r.model ? String(r.model).replace(/^claude-/, '') : null, r.effort, r.context ? kTokens(r.context) : null, r.requests, clock(r.lastRequestAt), r.cache === 'in-use' ? '-' : r.idleMs === null ? null : minutes(r.idleMs), cacheText(r), statusText(r), wake ? dollars(r.wakeUsd) : null, wake ? dollars(r.successorUsd) : null];
    L.push(cols.map(([, w], i) => pad(vals[i], w)).join(' ') + ' ' + handoffLabel(r));
  }
  L.push('');
  L.push('wake = writing the whole context to the cache again (what a message to a lapsed agent costs); successor = a fresh agent started from a handoff (80k tokens written). Estimates at list prices.');
  if (rows.some((r) => r.gone || r.status === 'stale')) L.push(`ended (gone) = no longer in the engine's agent list (a teammate that ended, a subagent whose task the engine dropped: a message resumes a subagent); stale (no end seen) = a request or tool round seen open for ${Math.round(OPEN_MS / 60000)} min or more with no end: its cache is judged from its last completed request.`);
  const lapsed = rows.filter((r) => r.id !== 'main' && r.cache === 'lapsed' && r.status !== 'running' && r.wakeShown !== false);
  if (lapsed.length) L.push(`lapsed: ${lapsed.map((r) => `${r.name} (${kTokens(r.context)}, wake ${dollars(r.wakeUsd)} vs successor ${dollars(r.successorUsd)}${r.handoff ? (r.handoffPending ? ', handoff file not written yet' : '') : ', no handoff file declared'})`).join('; ')}`);
  const t = ttlAdvice(rows);
  if (t.advice) L.push(`cache TTL of agents: ${t.inForce.length ? t.inForce.join(', ') : 'not seen yet'}; advice ${t.advice} (${t.why})${t.ok ? ' - as in force' : ''}. The plugin sets it only where a rule asks for it (ttl.session: the standard profile's rule with agent teams on; ttl.main) and never over a value you set; you set it with subagentPromptCacheTtl in settings or CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL.`);
  L.push('A handoff file is declared by a line "Handoff file: <path>" in the spawn prompt or a message; /usage-saver:handoff <agent> prints a successor prompt. The plugin starts, stops and wakes no agent.');
  return L.join('\n');
}

// The successor's spawn prompt in the seven-part handoff schema (PLAN §7 S3), quoting the declared handoff
// file. Generic: it names no workflow. Returns { text, hasHandoff }.
export const HANDOFF_PARTS = [
  'Scope: the unit of work and what "done" means for this round.',
  'Hypothesis or task table: id | claim | status | evidence path:line or artifact | next cheapest test.',
  'Negative knowledge: what was ruled out, with its citation and attempt count. Do not redo it.',
  'Read map: file:function -> one-line role. Read only the parts you need, by line range.',
  'Environment: the build/run command that works, sandbox quirks, paths of reusable scripts.',
  'Open items in priority order and the exact next step: start with the first one.',
  'Do-not-redo list, including any line of work a safety stop closed: never reopen these.',
];
export function successorPrompt(rec, now) {
  const n = displayName(rec);
  const h = rec.handoff;
  const what = [rec.kind, shownModel(rec.model)].filter(Boolean).join(', ');
  const L = [];
  L.push(`You continue the work of agent ${n}${what ? ` (${what})` : ''}, which stopped at about ${kTokens(contextOf(rec))} tokens of context. Start from its handoff, not from scratch, and do not repeat its reading.`);
  L.push('');
  if (h) {
    L.push(`Handoff file: ${clean(h.path).slice(0, MAX_PATH)}${h.note ? ` ${h.note}` : ''}`);
    L.push('Read that file first, then only what it points to. A handoff normally holds these seven parts; use what the file has:');
  } else {
    // (final fix 10a: no line here speaks to the lead; the lead's note to fill the path in stays outside the block)
    L.push('Handoff file: (none declared)');
    L.push('No handoff file was declared: start from the predecessor\'s notes and outputs on disk, then only what they point to. A handoff normally holds these seven parts:');
  }
  HANDOFF_PARTS.forEach((p, i) => L.push(`${i + 1}. ${p}`));
  L.push('');
  L.push('Before relying on a finished item, re-open the path:line or artifact it cites; a citation that does not hold reopens the item.');
  L.push('Write only within the write scope the handoff states, and keep the same handoff file current when a usage-saver note asks for a handoff, and before you stop.');
  if (rec.description) L.push(`Task of the predecessor (its spawn description): ${clean(rec.description).slice(0, MAX_DESCRIPTION)}`);
  return { text: L.join('\n'), hasHandoff: !!h };
}

// Final fix 10a (bal-life: a verbatim paste of the whole output kept the lead's line "Spawn it with the Agent tool
// yourself" in the successor's prompt, and some successors started a nested agent): the prompt stands between two
// marker lines, and every line for the lead stays outside them and gives no order a successor could take as its own.
export const SUCCESSOR_BEGIN = '=== successor prompt: begin ===';
export const SUCCESSOR_END = '=== successor prompt: end ===';
// 0.4.4: `written` (optional): whether the handoff file exists now (true / false / null = not checked; the caller's
// check is the one the agents view uses: handoffWrittenMap in the mod, handoffWritten in scripts/agents.mjs). A file
// named in the spawn (or resume) prompt that is not there yet gets a line for the lead, outside the markers: the
// successor's "Read that file first" would find nothing.
export function handoffNotWrittenLine(rec, written) {
  if (!rec || !handoffPendingOf(rec.handoff, written)) return null;
  const where = rec.handoff.source === 'resume' ? 'resume' : 'spawn';
  return `For the lead, not part of the prompt: the handoff file named in the ${where} prompt has not been written yet; ask the agent to write it first (${clean(rec.handoff.path).slice(0, 120)}).`;
}
export function formatHandoff(rec, now, written = null) {
  const p = successorPrompt(rec, now);
  const cs = cacheState(rec, now);
  const status = goneNow(rec, now) ? 'ended (gone)' : cs.stale ? 'stale (no end seen)' : rec.status || 'unknown';
  const head = `usage-saver: successor prompt for ${displayName(rec)} (context about ${kTokens(contextOf(rec))}, cache ${cs.state}${cs.ttl ? ` ${cs.ttl}` : ''}, status ${status}). For the lead, not part of the prompt: the prompt is the text between the two marker lines, without them; the plugin starts no agent.${p.hasHandoff ? '' : ' No handoff file is declared for this agent: put its path on the block\'s "Handoff file:" line (a line "Handoff file: <path>" in a spawn prompt or a message declares one).'}`;
  const pending = handoffNotWrittenLine(rec, written);
  return `${head}${pending ? `\n${pending}` : ''}\n\n${SUCCESSOR_BEGIN}\n${p.text}\n${SUCCESSOR_END}`;
}

// ---------------------------------------------------------------- mirror file

// The ledger as a JSON file (state/<session>/ledger.json) for scripts/agents.mjs (the fallback of the two
// commands, a model-invoked command, a terminal) and scripts/audit.mjs. Paths of declared handoff files are
// in it (they are what the commands print); no prompt, message or result text is.
const MIRROR_KEYS = ['id', 'name', 'type', 'kind', 'model', 'effort', 'parent', 'description', 'spawnedAt', 'requests', 'ctx', 'lastAt', 'lastEndAt', 'lastStop', 'ttl', 'status', 'inFlight', 'handoff', 'notes', 'resumes', 'wakes', 'lapsedWakes', 'advised', 'refused', 'rotateAdvisedAt', 'beforeLapseFor', 'contextWindow', 'listTokens', 'listedAt', 'renewedAt', 'warmAdvisedFor', 'pendingStart', 'runningAt', 'gone', 'missingSince'];
export function toMirror(ledger, { session, now, pid, mainKind } = {}) {
  const agents = [];
  for (const rec of ledger.agents.values()) agents.push(Object.fromEntries(MIRROR_KEYS.map((k) => [k, rec[k] === undefined ? null : rec[k]])));
  return { v: LEDGER_SCHEMA, session: session || null, savedAt: now || null, pid: pid || null, mainKind: mainKind || null, agents };
}
// B9 review F7: a mirror written by another process (another CLAUDE_PID: a resumed session) has no request in
// flight and nothing running here: what ran there is idle now.
export function fromMirror(value, { pid = null } = {}) {
  const ledger = createLedger();
  if (!isObj(value) || value.v !== LEDGER_SCHEMA || !Array.isArray(value.agents)) return null;
  ledger.session = typeof value.session === 'string' ? value.session : null;
  for (const a of value.agents.slice(0, MAX_AGENTS)) {
    if (!isObj(a) || typeof a.id !== 'string' || a.id === '') continue;
    const rec = emptyRecord(a.id);
    for (const k of MIRROR_KEYS) {
      if (k === 'id' || a[k] === undefined || a[k] === null) continue;
      const want = typeof rec[k];
      if (k === 'handoff') rec.handoff = isObj(a.handoff) && typeof a.handoff.path === 'string' ? { path: a.handoff.path.slice(0, MAX_PATH), note: typeof a.handoff.note === 'string' ? a.handoff.note.slice(0, MAX_NOTE) : null, source: str(a.handoff.source, 20), at: num(a.handoff.at) || null } : null;
      else if (k === 'notes') rec.notes = Array.isArray(a.notes) ? a.notes.filter((x) => typeof x === 'number' && Number.isFinite(x)).slice(0, 20) : [];
      else if (want === 'number') rec[k] = num(a[k]);
      else if (want === 'boolean') rec[k] = a[k] === true;
      else if (rec[k] === null) rec[k] = typeof a[k] === 'string' || typeof a[k] === 'number' ? (typeof a[k] === 'string' ? a[k].slice(0, 200) : a[k]) : null;
    }
    if (pid !== null && value.pid !== null && value.pid !== undefined && String(value.pid) !== String(pid)) {
      rec.inFlight = false;
      if (rec.status === 'running') rec.status = 'idle';
    }
    ledger.agents.set(a.id, rec);
  }
  return { ledger, savedAt: num(value.savedAt) || null, mainKind: typeof value.mainKind === 'string' ? value.mainKind : null, pid: value.pid || null };
}
// Records the mirror holds and memory does not (a reload of the mod, a resumed session in a new process):
// taken in. A record memory made before the mirror was read (a resume spawn in a new process) keeps what it
// saw and takes the rest from the mirror: the last request, context, TTL and status only while it has seen no
// request of its own; names, the handoff and the notes sent always fill gaps.
export function mergeMirror(ledger, restored) {
  if (!restored) return 0;
  let n = 0;
  for (const [id, old] of restored.ledger.agents) {
    const rec = ledger.agents.get(id);
    if (!rec) {
      if (ledger.agents.size >= MAX_AGENTS) break;
      ledger.agents.set(id, old);
      n++;
      continue;
    }
    for (const k of ['name', 'type', 'kind', 'model', 'effort', 'parent', 'description', 'spawnedAt', 'handoff', 'contextWindow']) if (rec[k] === null || rec[k] === undefined) rec[k] = old[k];
    if (rec.requests === 0 && !rec.lastAt) for (const k of ['ctx', 'lastAt', 'lastEndAt', 'lastStop', 'ttl', 'status']) if (!(k === 'status' && rec.status === 'running')) rec[k] = old[k];
    rec.requests += old.requests;
    for (const k of ['resumes', 'wakes', 'lapsedWakes', 'advised', 'refused']) rec[k] += old[k];
    rec.notes = [...new Set([...old.notes, ...rec.notes])];
    n++;
  }
  return n;
}
