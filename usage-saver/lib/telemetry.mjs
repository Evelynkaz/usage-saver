// Telemetry v2: pure record builders and classifiers shared by the mod (which writes the records)
// and scripts/stats.mjs (which reads them and the transcripts). Imports only the pure core and policy.
//
// What a record may hold: ids (session, agent, load), agent type and name, model ids, token counts,
// tool names, classes of things (file kind, command class), path hashes, char counts and times. Never
// prompt or response text, tool arguments, file contents, command lines, paths or environment values.
// Every record is bounded (RECORD_MAX_BYTES); a record over the bound is cut to its core fields.
import { hashKey, normPath, reduceModelId, keptModelId } from './core.mjs';
import { modelInfo, normalizeModelId, resolveModelId, ctxBand, reqBand } from './policy.mjs';

export const SCHEMA_VERSION = 1;

// Bounds of the mod's writer: one record, one file part (each write rewrites the current part, so this
// is also the largest single write), all records of one load of the mod, and the lines held in memory
// while writes fail or hang. After WRITE_FAILURES_TRIP failed writes in a row the writer trips for the
// load (records are counted as dropped from then on).
export const LIMITS = Object.freeze({
  recordBytes: 4096,
  // B5 review F10: 32 KB (was 128 KB): each write rewrites the current part, so a smaller part means fewer
  // bytes rewritten per record; more part files per load.
  partBytes: 32 * 1024,
  loadBytes: 32 * 1024 * 1024,
  bufferLines: 2000,
  uses: 24,
  writeMs: 1500,
  writeFailuresTrip: 3,
  // spawn prompts (G7c): chars looked at, window size, windows per prompt, distinct windows kept per session
  promptChars: 200000,
  windowChars: 128,
  windowsPerPrompt: 4000,
  seenWindows: 100000,
});

// Tokens per char of a tool result (regression over a large set of cache-hit request pairs).
export const TOOL_CHARS_PER_TOKEN = 2.24;
// A successor started from a handoff, priced as PLAN §7 / Appendix A §8 do: 80k tokens written.
export const SUCCESSOR_TOKENS = 80000;
// Requests after a fresh start or a compaction whose tool intake counts as re-fetch (PLAN §6.5, §8 G).
export const REFETCH_REQUESTS = 30;
// A cache entry counts as lapsed this long after its TTL (PLAN K3b: the TTL runs from the start of the
// loop's last request; ±60 s is the uncertain zone).
export const TTL_SLACK_MS = 60000;
export const TTL_MS = Object.freeze({ '5m': 5 * 60000, '1h': 60 * 60000 });

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
// An id, a model, a type or a name as the engine gives it: kept only when it looks like one (at most
// `max` chars of letters, digits and _ . : @ / [ ] + - and spaces); anything else is not an id and is
// not kept (null), so no free text can ride in an id field.
const ID_RE = /^[A-Za-z0-9_.:@/[\]+ -]+$/;
const str = (v, max = 80) => (typeof v === 'string' && v !== '' && v.length <= max && ID_RE.test(v) ? v : null);
// B5 review F7: an agent's name or type has no spaces, slashes or brackets (a stricter filter than ids).
const NAME_RE = /^[A-Za-z0-9_.:@+-]+$/;
export const nameStr = (v, max = 80) => (typeof v === 'string' && v !== '' && v.length <= max && NAME_RE.test(v) ? v : null);
// A model id: a Bedrock ARN keeps only its model part (after the last '/'), never the account number.
// The name of a model a report shows: the normalised id (no cloud account part), null when there is none.
export const shownModel = (v) => normalizeModelId(v);
// (any id with a '/' is a path: an ARN, a `projects/<id>/...` name; the same reducer as the events use). The reduced form is kept
// only when it names the same model as the whole id (`<model>/v2` reduces to `v2`, which is not the model): else the normalised id of
// the whole is stored.
export function modelStr(v, max = 80) {
  return keptModelId(v, max); // (core.mjs: one rule for telemetry and the heartbeat)
}
const iso = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : null);
const STOPS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'compaction', 'refusal', 'model_context_window_exceeded']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------- usage

// Token counts of one response, from either shape: the API's (`cache_creation.ephemeral_5m/1h_input_tokens`,
// `output_tokens_details.thinking_tokens`; transcripts) or the engine's TurnUsage (`ephemeral_5m_input_tokens`
// at the top). `think` is null where the response does not report it.
export function usageOf(u) {
  if (!isObj(u)) return null;
  const cc = isObj(u.cache_creation) ? u.cache_creation : {};
  const cw = num(u.cache_creation_input_tokens);
  const cw5 = num(u.ephemeral_5m_input_tokens !== undefined ? u.ephemeral_5m_input_tokens : cc.ephemeral_5m_input_tokens);
  const cw1 = num(u.ephemeral_1h_input_tokens !== undefined ? u.ephemeral_1h_input_tokens : cc.ephemeral_1h_input_tokens);
  const det = isObj(u.output_tokens_details) ? u.output_tokens_details : null;
  const think = det && typeof det.thinking_tokens === 'number' && Number.isFinite(det.thinking_tokens) && det.thinking_tokens >= 0 ? det.thinking_tokens : null;
  return { in: num(u.input_tokens), cr: num(u.cache_read_input_tokens), cw: Math.max(cw, cw5 + cw1), cw5, cw1, out: num(u.output_tokens), think };
}

// The prompt size of a request: everything it sent, read or written to the cache included.
export const ctxOf = (u) => (u ? u.in + u.cr + u.cw : 0);

// ---------------------------------------------------------------- prices

const PRICE_KEYS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'];
const priceNum = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
// A usable prompt-size card (WP5 D4): { abovePromptTokens: integer > 0, input, output, cacheWrite5m, cacheWrite1h, cacheRead }.
const longCardOk = (lp) => isObj(lp) && Number.isInteger(lp.abovePromptTokens) && lp.abovePromptTokens > 0 && PRICE_KEYS.every((k) => priceNum(lp[k]));

// The price of a model per million tokens from the one price table (config/defaults.json
// stats.pricesPerMTok, user-overridable per model), by the same resolution the policy uses for classes (a date
// suffix, a `[1m]`, a gateway path or a Bedrock/Vertex spelling reach the table's id). Null when unpriced.
// `promptTokens` (input + cache read + cache write of the request, `ctxOf`): an entry with a valid `longPrompt` card
// is priced on it, for EVERY component, when the prompt is strictly above its `abovePromptTokens` (Haiku 5.5: 5x
// above 100,000); no size (or an invalid long card) gives the base card, a lower bound.
export function priceFor(model, table, promptTokens) {
  if (!isObj(table)) return null;
  const id = resolveModelId(model, table);
  let p = id && Object.prototype.hasOwnProperty.call(table, id) ? table[id] : null;
  // a learned price is the exact key's: another id that merely contains the key gets the seed price it replaced, else none
  if (isObj(p) && p.source === 'learned' && id !== normalizeModelId(model)) p = isObj(p.seed) ? p.seed : null;
  if (!isObj(p)) return null;
  for (const k of PRICE_KEYS) if (!priceNum(p[k])) return null;
  const lp = p.longPrompt;
  if (typeof promptTokens === 'number' && Number.isFinite(promptTokens) && longCardOk(lp) && promptTokens > lp.abovePromptTokens) {
    return { input: lp.input, output: lp.output, cacheWrite5m: lp.cacheWrite5m, cacheWrite1h: lp.cacheWrite1h, cacheRead: lp.cacheRead, long: true };
  }
  return p;
}

// List-price USD of one request. A write with no lifetime split is priced at five minutes, as /cost does.
export function costOf(u, p) {
  if (!u || !p) return null;
  const split = u.cw5 + u.cw1;
  const cw5 = split > 0 ? u.cw5 : u.cw;
  const cw1 = split > 0 ? u.cw1 : 0;
  return (u.in * p.input + u.out * p.output + cw5 * p.cacheWrite5m + cw1 * p.cacheWrite1h + u.cr * p.cacheRead) / 1e6;
}

// List-price USD of one request at the card of its own prompt size: `costOf` on `priceFor(model, table, ctxOf(u))`.
export function costAt(u, model, table) {
  if (!u) return null;
  return costOf(u, priceFor(model, table, ctxOf(u)));
}

// Problems of a price table: every entry complete, writes at 1.25x (5m) and 2x (1h) of input; a `longPrompt` card
// (WP5 D4) a positive integer threshold, five numbers, the same write ratios, and no field below the base card's.
export function priceTableProblems(table) {
  const out = [];
  if (!isObj(table)) return ['not an object'];
  const close = (a, b) => Math.abs(a - b) < 1e-9;
  for (const [id, p] of Object.entries(table)) {
    if (!priceFor(id, { [normalizeModelId(id)]: p })) {
      out.push(`${id}: incomplete`);
      continue;
    }
    if (!close(p.cacheWrite5m, p.input * 1.25)) out.push(`${id}: cacheWrite5m is not 1.25 x input`);
    if (!close(p.cacheWrite1h, p.input * 2)) out.push(`${id}: cacheWrite1h is not 2 x input`);
    if (p.longPrompt === undefined) continue;
    const lp = p.longPrompt;
    if (!isObj(lp)) out.push(`${id}: longPrompt is not an object`);
    else if (!Number.isInteger(lp.abovePromptTokens) || lp.abovePromptTokens <= 0) out.push(`${id}: longPrompt abovePromptTokens must be a positive integer`);
    else if (!PRICE_KEYS.every((k) => priceNum(lp[k]))) out.push(`${id}: longPrompt incomplete`);
    else {
      if (!close(lp.cacheWrite5m, lp.input * 1.25)) out.push(`${id}: longPrompt cacheWrite5m is not 1.25 x its input`);
      if (!close(lp.cacheWrite1h, lp.input * 2)) out.push(`${id}: longPrompt cacheWrite1h is not 2 x its input`);
      for (const k of PRICE_KEYS) if (lp[k] < p[k] - 1e-12) out.push(`${id}: longPrompt ${k} is below the base card's`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- tool calls (G2, G7a, G7b)

// Path markers of saved output: this plugin's spill files and Claude Code's own saved tool results.
const SPILL_RE = /(?:^|\/)(?:usage-saver|mythos-saver)-spill\/|\/plugins\/data\/(?:usage-saver|mythos-saver)[^/]*\/spill\//; // legacy-0.4.6: the old plugin name's spill folders are still saved output
const PERSISTED_RE = /\/tool-results\//;
const CODE_RE = /\.(?:c|cc|cpp|cxx|h|hh|hpp|rs|go|py|js|mjs|cjs|ts|tsx|jsx|java|kt|kts|scala|rb|php|cs|swift|m|mm|sol|move|cairo|vy|clar|tz|sh|bash|zsh|ps1|lua|pl|r|jl|ex|exs|erl|hs|ml|zig|nim|dart|vue|svelte|sql|asm|s|dis)$/i;
const DOC_RE = /\.(?:md|markdown|txt|rst|adoc|org|html?|pdf|tex)$/i;
const DATA_RE = /\.(?:json|jsonl|ya?ml|toml|csv|tsv|xml|ini|cfg|conf|lock|log|ndjson)$/i;

// The kind of a file by its path alone: 'spill' (this plugin's saved output), 'persisted' (Claude Code's
// saved tool result), 'code', 'doc', 'data', 'other'. `spillDirs`: extra spill folders (the data folder's).
export function fileKind(p, spillDirs = []) {
  if (typeof p !== 'string' || p === '') return 'other';
  const n = normPath(p);
  if (SPILL_RE.test(n) || spillDirs.some((d) => typeof d === 'string' && d !== '' && n.startsWith(normPath(d) + '/'))) return 'spill';
  if (PERSISTED_RE.test(n)) return 'persisted';
  if (CODE_RE.test(n)) return 'code';
  if (DOC_RE.test(n)) return 'doc';
  if (DATA_RE.test(n)) return 'data';
  return 'other';
}

export const isSavedKind = (k) => k === 'spill' || k === 'persisted';

// A path's hash: equality joins only (the same file read again, written again, or read back after a
// spill event that named it). Never the path itself. B5 review F8: salted with the data folder's random
// salt (<data>/state/telemetry-salt, never logged), so a hash cannot be matched against guessed paths;
// every producer (mod records, hook events, stats over transcripts) passes the same salt.
// (No salt: the 0.3 B5 hash, as the recorded fixtures hold it.)
export function pathHash(p, salt = '') {
  if (typeof p !== 'string' || p === '') return null;
  return typeof salt === 'string' && salt !== '' ? hashKey(`${salt}\u0000${normPath(p)}`) : hashKey(normPath(p));
}

// A command's hash, salted the same way (hook spill events: equal commands join, the text is never kept).
export function commandHash(command, salt = '') {
  if (typeof command !== 'string' || command === '') return null;
  return typeof salt === 'string' && salt !== '' ? hashKey(`${salt}\u0000${command}`) : hashKey(command);
}

export const SALT_RE = /^[0-9a-f]{32}$/;
export const SALT_FILE = 'telemetry-salt';

const FILE_VIEW = new Set(['cat', 'less', 'more', 'bat', 'nl', 'tac', 'xxd', 'od', 'hexdump', 'strings', 'type']);
const RANGE_VIEW = new Set(['head', 'tail', 'sed', 'awk', 'cut', 'wc', 'jq', 'column', 'sort', 'uniq']);
const SEARCH = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'find', 'fd', 'zgrep', 'git-grep']);
const BUILD = new Set(['make', 'cmake', 'ninja', 'npm', 'npx', 'pnpm', 'yarn', 'node', 'bun', 'deno', 'python', 'python3', 'pip', 'pytest', 'cargo', 'rustc', 'go', 'gcc', 'g++', 'clang', 'javac', 'java', 'mvn', 'gradle', 'dotnet', 'forge', 'hardhat', 'anchor', 'tsc', 'jest', 'mocha', 'vitest', 'ruby', 'bundle', 'php', 'composer', 'swift', 'zig', 'docker']);

// The first command word of one shell segment, after env assignments, `sudo`, `time`, `timeout N`, `cd x &&`.
function firstWord(segment) {
  const words = segment.trim().split(/\s+/);
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === 'sudo' || w === 'time' || w === 'nice' || w === 'command' || w === 'exec') i++;
    else if (w === 'timeout') i += 2;
    else break;
  }
  const w = (words[i] || '').replace(/^.*\//, '').toLowerCase();
  if (w === 'git' && (words[i + 1] || '') === 'grep') return 'git-grep';
  return w;
}

// The class of a Bash command (PLAN §8 G2): file-view | search | build/test | git | other, by the first
// word of its last pipeline stage before `|`-free text, `cd` prefixes skipped. Only the class is kept.
export function bashClass(command) {
  if (typeof command !== 'string' || command.trim() === '') return 'other';
  const segs = command.slice(0, 2000).split(/&&|\|\||;|\n/).map((s) => s.trim()).filter((s) => s !== '' && !/^cd(\s|$)/.test(s));
  const seg = segs[0] || '';
  const w = firstWord(seg.split('|')[0]);
  if (w === 'git-grep' || SEARCH.has(w)) return 'search';
  if (FILE_VIEW.has(w) || RANGE_VIEW.has(w)) return 'file-view';
  if (w === 'git') return 'git';
  if (BUILD.has(w)) return 'build/test';
  return 'other';
}

// The first path in `s` that names saved output (this plugin's spill files, Claude Code's saved tool
// results), or null. Linear: the markers are found with indexOf, the path is the token around them.
const PATH_STOP = /[\s'"`|;&<>()]/;
function savedPathIn(s, spillDirs = []) {
  let idx = -1;
  // (B3: the data folder's own spill folder, when the caller knows it: a custom USAGE_SAVER_DATA_DIR.)
  const extra = spillDirs.filter((d) => typeof d === 'string' && d.length > 1).map((d) => normPath(d) + '/');
  for (const m of ['usage-saver-spill/', 'mythos-saver-spill/', '/tool-results/', ...extra]) { // legacy-0.4.6: the old spill folder name
    const i = s.indexOf(m);
    if (i >= 0 && (idx < 0 || i < idx)) idx = i;
  }
  if (idx < 0) {
    for (const prefix of ['/plugins/data/usage-saver', '/plugins/data/mythos-saver']) { // legacy-0.4.6: the old data folder prefix
      const i = s.indexOf(prefix);
      if (i >= 0 && /^\/plugins\/data\/(?:usage-saver|mythos-saver)[^/\s]{0,80}\/spill\//.test(s.slice(i, i + 200))) {  // legacy-0.4.6: both prefixes
        idx = i;
        break;
      }
    }
  }
  if (idx < 0) return null;
  let a = idx;
  while (a > 0 && !PATH_STOP.test(s[a - 1])) a--;
  let b = idx;
  while (b < s.length && !PATH_STOP.test(s[b])) b++;
  return s.slice(a, b);
}

// Whether a Bash command reads saved output, and how: 'whole' (cat & co. of the whole file), 'search'
// (grep & co.) or 'ranged' (head, tail, sed -n, awk ..., or a whole view piped on): { mode, pathHash } of
// the first such path, or null. Commands over 20,000 chars are not looked at.
export function bashSavedRef(command, salt = '', spillDirs = []) {
  if (typeof command !== 'string' || command === '' || command.length > 20000) return null;
  let other = null;
  for (const seg of command.split(/&&|\|\||;|\n/)) {
    const stages = seg.split('|');
    for (const stage of stages) {
      const p = savedPathIn(stage, spillDirs);
      if (!p) continue;
      const w = firstWord(stage);
      const piped = stages.length > 1;
      const mode = SEARCH.has(w) || w === 'git-grep' ? 'search' : RANGE_VIEW.has(w) ? 'ranged' : FILE_VIEW.has(w) ? (piped ? 'ranged' : 'whole') : 'other';
      // A command that writes the file (echo > it) is not a read: look on for one that reads it.
      if (mode !== 'other') return { mode, pathHash: pathHash(p, salt) };
      if (!other) other = { mode, pathHash: pathHash(p, salt) };
    }
  }
  return other;
}

// One tool call the response asked for, reduced to what telemetry keeps (never its arguments):
// { tool, fileKind?, pathHash?, ranged?, chars?, cls?, saved? }.
export function toolUseRecord(name, input, spillDirs = [], salt = '') {
  const tool = str(name, 64) || 'unknown';
  const x = isObj(input) ? input : {};
  const rec = { tool };
  const file = typeof x.file_path === 'string' ? x.file_path : typeof x.notebook_path === 'string' ? x.notebook_path : null;
  if (tool === 'Read' && file) {
    rec.fileKind = fileKind(file, spillDirs);
    rec.pathHash = pathHash(file, salt);
    rec.ranged = x.offset !== undefined || x.limit !== undefined || x.pages !== undefined;
  } else if ((tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') && file) {
    rec.fileKind = fileKind(file, spillDirs);
    rec.pathHash = pathHash(file, salt);
    if (tool === 'Write') rec.chars = typeof x.content === 'string' ? x.content.length : 0;
  } else if (tool === 'Grep') {
    const p = typeof x.path === 'string' ? x.path : null;
    if (p) {
      rec.fileKind = fileKind(p, spillDirs);
      rec.pathHash = pathHash(p, salt);
    }
  } else if (tool === 'Bash') {
    rec.cls = bashClass(x.command);
    const s = bashSavedRef(x.command, salt, spillDirs);
    if (s) rec.saved = s;
  }
  return rec;
}

// The tool calls of one response: the first LIMITS.uses as records, and the count of all.
export function toolUsesOf(list, spillDirs = [], salt = '') {
  if (!Array.isArray(list)) return { uses: [], count: 0 };
  const uses = [];
  for (const u of list.slice(0, LIMITS.uses)) uses.push(toolUseRecord(u && u.name, u && u.input, spillDirs, salt));
  return { uses, count: list.length };
}

// How a tool call reads saved output: 'whole' | 'ranged' | 'search', or null when it does not.
export function savedReadMode(use) {
  if (!use) return null;
  if (use.tool === 'Read' && isSavedKind(use.fileKind)) return use.ranged ? 'ranged' : 'whole';
  if (use.tool === 'Grep' && isSavedKind(use.fileKind)) return 'search';
  if (use.tool === 'Bash' && use.saved && use.saved.mode !== 'other') return use.saved.mode;
  return null;
}

// ---------------------------------------------------------------- per-request record (G1)

// The TTL a request's cache entry lives under: '1h' or '5m' from its own write split, else the agent's
// earlier one. 0.4.5 FL4: a request that wrote any 5m entry lapses at the shorter TTL (as the ledger has it,
// lib/ledger.mjs noteRequestEnd: the engine's rule, shorter wins), also when it wrote 1h too.
export function ttlOf(u, prevTtl) {
  if (u && u.cw5 > 0) return '5m';
  if (u && u.cw1 > 0) return '1h';
  return prevTtl || null;
}

// Whether a request missed the cache its loop had (PLAN §8 G1: cache read under 80% of the previous
// prompt) and why: the model changed, the context shrank (compaction), the TTL lapsed, else other.
export function missOf(u, prev, model, startMs) {
  if (!u || !prev || !(prev.ctx > 0)) return { miss: null, missCause: null };
  if (u.cr >= 0.8 * prev.ctx) return { miss: false, missCause: null };
  let cause = 'other';
  if (prev.model && model && normalizeModelId(prev.model) !== normalizeModelId(model)) cause = 'model';
  else if (ctxOf(u) < 0.8 * prev.ctx) cause = 'compaction';
  else if (typeof startMs === 'number' && typeof prev.start === 'number') {
    const gap = startMs - prev.start;
    const ttl = prev.ttl === '1h' ? TTL_MS['1h'] : TTL_MS['5m'];
    if (gap > ttl + TTL_SLACK_MS) cause = prev.ttl === '1h' ? 'ttl>1h' : 'ttl>5m';
  }
  return { miss: true, missCause: cause };
}

// The cell fields of a request (PLAN T6), cheap: no regexes, no rule lookup.
export function cellOf({ model, effort, kind, ctx, requests, models }) {
  const info = modelInfo(model, models);
  return { family: info.family, class: info.class, kind: kind || null, effort: typeof effort === 'string' ? effort : null, ctxBand: ctxBand(ctx), reqBand: reqBand(requests) };
}

// Builds the `req` record of one model request (mod turn.step, after the response) and the loop's next
// state. `e` is the step's input, `result` what `next` resolved (null when the request failed),
// `agent` { kind, type, name } as the mod knows the loop, `prev` the loop's state after its previous
// request (or null), `models` the config's price-class table, `spillDirs` the data folder's spill folder.
export function reqRecord({ e, result, startMs, endMs, session, load, agent, prev, models, profile, spillDirs = [], effortAsked, salt = '' }) {
  const ev = isObj(e) ? e : {};
  const r = isObj(result) ? result : null;
  const u = r ? usageOf(r.usage) : null;
  const answered = r && isObj(r.usage) && typeof r.usage.model === 'string' ? r.usage.model : null;
  const model = answered || (typeof ev.model === 'string' ? ev.model : null);
  const index = prev ? prev.n : 0;
  const ctx = u ? ctxOf(u) : null;
  const { miss, missCause } = missOf(u, prev, model, startMs);
  const ttl = ttlOf(u, prev && prev.ttl);
  const tu = toolUsesOf(r && r.toolUses, spillDirs, salt);
  const a = agent || {};
  const kind = a.kind || null;
  const rec = {
    t: 'req',
    v: SCHEMA_VERSION,
    ts: iso(startMs),
    start: typeof startMs === 'number' ? startMs : null,
    durMs: typeof startMs === 'number' && typeof endMs === 'number' ? Math.max(0, endMs - startMs) : null,
    session: str(session, 80),
    load: str(load, 40),
    agent: str(ev.agentId, 80),
    kind,
    agentType: nameStr(a.type, 80),
    name: nameStr(a.name, 80),
    profile: str(profile, 20),
    model: modelStr(model, 80),
    modelSent: modelStr(ev.model, 80),
    // The effort the request went out with, and the one it asked for (B5 review F3; the two are always equal: the plugin never changes effort).
    effort: typeof ev.effort === 'string' || typeof ev.effort === 'number' ? ev.effort : null,
    effortAsked: typeof effortAsked === 'string' || typeof effortAsked === 'number' ? effortAsked : effortAsked === undefined ? (typeof ev.effort === 'string' || typeof ev.effort === 'number' ? ev.effort : null) : null,
    turn: str(ev.turnId, 80),
    step: typeof ev.index === 'number' ? ev.index : null,
    msgs: typeof ev.messageCount === 'number' ? ev.messageCount : null,
    reqIndex: index,
    ok: !!(r && r.usage),
    in: u ? u.in : null,
    cr: u ? u.cr : null,
    cw: u ? u.cw : null,
    cw5: u ? u.cw5 : null,
    cw1: u ? u.cw1 : null,
    out: u ? u.out : null,
    think: u ? u.think : null,
    ctx,
    stop: r && typeof r.stopReason === 'string' ? (STOPS.has(r.stopReason) ? r.stopReason : 'other') : null,
    tools: tu.count,
    uses: tu.uses,
    gapMs: prev && typeof prev.start === 'number' && typeof startMs === 'number' ? Math.max(0, startMs - prev.start) : null,
    prevStop: prev ? prev.stop || null : null,
    ttl,
    miss,
    missCause,
    cell: cellOf({ model, effort: ev.effort, kind, ctx, requests: index + 1, models }),
  };
  const next = {
    n: index + 1,
    start: typeof startMs === 'number' ? startMs : prev ? prev.start : null,
    ctx: u ? ctx : prev ? prev.ctx : 0,
    model: model || (prev ? prev.model : null),
    ttl,
    stop: rec.stop,
  };
  return { rec, next };
}

// ---------------------------------------------------------------- spawn prompts (G7c)

// Hashes of fixed windows of a text: each line is tiled from its start in windows of LIMITS.windowChars
// (a text copied into two prompts at a line start lines up in both). Returns [{ start, end, h }].
export function promptWindows(text) {
  if (typeof text !== 'string' || text === '') return [];
  const W = LIMITS.windowChars;
  const t = text.length > LIMITS.promptChars ? text.slice(0, LIMITS.promptChars) : text;
  const out = [];
  let lineStart = 0;
  while (lineStart < t.length && out.length < LIMITS.windowsPerPrompt) {
    let nl = t.indexOf('\n', lineStart);
    if (nl < 0) nl = t.length;
    for (let s = lineStart; s + W <= nl + 1 && s + W <= t.length && out.length < LIMITS.windowsPerPrompt; s += W) out.push({ start: s, end: s + W, h: hashKey(t.slice(s, s + W)) });
    lineStart = nl + 1;
  }
  return out;
}

// Chars of `text` inside windows already seen in earlier prompts of the session (`seen`: a Set of window
// hashes, kept in memory only); adds this prompt's windows to it (up to LIMITS.seenWindows).
export function sharedPromptChars(text, seen) {
  const wins = promptWindows(text);
  const hits = wins.filter((w) => seen.has(w.h));
  let shared = 0;
  let end = -1;
  for (const w of hits) {
    const s = Math.max(w.start, end);
    if (w.end > s) shared += w.end - s;
    end = Math.max(end, w.end);
  }
  for (const w of wins) {
    if (seen.size >= LIMITS.seenWindows) break;
    seen.add(w.h);
  }
  return { promptChars: typeof text === 'string' ? text.length : 0, windows: wins.length, sharedWindows: hits.length, sharedChars: shared };
}

export function spawnRecord({ e, result, ts, session, load, kind, shared, parentModel }) {
  const ev = isObj(e) ? e : {};
  const r = isObj(result) ? result : {};
  return {
    t: 'spawn',
    v: SCHEMA_VERSION,
    ts: iso(ts),
    session: str(session, 80),
    load: str(load, 40),
    agent: str(r.agentId, 80),
    parent: str(ev.parentAgentId, 80),
    kind: kind || null,
    agentType: nameStr(ev.subagentType, 80),
    name: nameStr(ev.name, 80),
    model: modelStr(r.model, 80),
    parentModel: modelStr(parentModel || ev.parentModel, 80),
    resume: !!ev.resume,
    background: ev.background === true,
    fork: !!ev.fork,
    promptChars: shared ? shared.promptChars : null,
    windows: shared ? shared.windows : null,
    sharedWindows: shared ? shared.sharedWindows : null,
    sharedChars: shared ? shared.sharedChars : null,
  };
}

// ---------------------------------------------------------------- limits (G5) and the end of a session

export function limitsRecord({ e, ts, session, load }) {
  const ev = isObj(e) ? e : {};
  const rate = Array.isArray(ev.rateLimits)
    ? ev.rateLimits
        .filter((x) => isObj(x) && typeof x.percentUsed === 'number' && Number.isFinite(x.percentUsed))
        .slice(0, 8)
        .map((x) => ({ kind: str(x.kind, 40), pct: x.percentUsed }))
    : [];
  const ctx = isObj(ev.context) ? ev.context : {};
  return {
    t: 'limits',
    v: SCHEMA_VERSION,
    ts: iso(ts),
    session: str(session, 80),
    load: str(load, 40),
    rate,
    usd: isObj(ev.cost) && typeof ev.cost.usd === 'number' && Number.isFinite(ev.cost.usd) ? ev.cost.usd : null,
    ctxPercent: typeof ctx.percent === 'number' && Number.isFinite(ctx.percent) ? ctx.percent : null,
    changed: Array.isArray(ev.changed) ? ev.changed.map((x) => str(x, 20)).filter(Boolean).slice(0, 5) : [],
  };
}

// ---------------------------------------------------------------- bounding and the writer's sink

// One JSON line of at most `max` bytes: the record as is, else without `uses`, else its core fields.
// B7: one record per compaction the mod's session.compact hook decided (PLAN §8 G4): what it did (stub,
// native, skip, restub, precompute-skip), why (a code), the share of the context the stubs freed (an
// estimate) and the loop's last known size. Counts and codes only.
export function compactRecord({ ts, session, load, agent, kind, trigger, action, reason, msgs, stubbed, freedShare, ctx, freedTokens, after, generation, cell }) {
  const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const code = (x) => (typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(x) ? x : x === null || x === undefined ? null : 'other');
  return {
    t: 'compact',
    v: SCHEMA_VERSION,
    ts: iso(ts),
    session: str(session, 80),
    load: str(load, 40),
    agent: str(agent, 80),
    kind: code(kind),
    trigger: code(trigger),
    action: code(action),
    reason: code(reason),
    msgs: n(msgs),
    stubbed: n(stubbed),
    freedShare: n(freedShare),
    ctx: n(ctx),
    freedTokens: n(freedTokens),
    after: n(after),
    generation: n(generation),
    cell: typeof cell === 'string' ? cell.slice(0, 120) : null,
  };
}

export function boundLine(rec, max = LIMITS.recordBytes) {
  let line;
  try {
    line = JSON.stringify(rec);
  } catch (e) {
    line = null;
  }
  if (typeof line === 'string' && byteLength(line) <= max) return line;
  const core = {};
  for (const k of ['t', 'v', 'ts', 'start', 'session', 'load', 'agent', 'kind', 'model', 'reqIndex', 'in', 'cr', 'cw', 'cw5', 'cw1', 'out', 'think', 'ctx', 'tools']) if (rec && rec[k] !== undefined) core[k] = typeof rec[k] === 'string' ? rec[k].slice(0, 80) : rec[k];
  core.truncated = true;
  try {
    line = JSON.stringify(core);
  } catch (e) {
    line = JSON.stringify({ t: 'invalid', truncated: true });
  }
  return byteLength(line) <= max ? line : JSON.stringify({ t: String((rec && rec.t) || 'invalid').slice(0, 20), truncated: true });
}

export function byteLength(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

// The writer's state, kept by the mod per load. Parts are files <data>/telemetry/<session>/<load>-<seq>.jsonl;
// a part is rewritten whole as it grows (the engine has no append) up to LIMITS.partBytes, then the next
// part starts: append-only at the file level, every write bounded.
export function createSink(load) {
  return { load: String(load || 'load'), seq: 0, parts: [], unwritten: 0, bytes: 0, records: 0, dropped: 0, failures: 0, failedWrites: 0, tripped: false, tripReason: null, writing: null, dirty: false };
}

// Adds one line for `session`. Returns 'ok' or why it was dropped ('tripped', 'load-cap', 'buffer-full').
export function sinkPush(sink, session, line) {
  if (sink.tripped) return drop(sink, 'tripped');
  const size = byteLength(line) + 1;
  if (sink.bytes + size > LIMITS.loadBytes) return drop(sink, 'load-cap');
  if (sink.unwritten >= LIMITS.bufferLines) return drop(sink, 'buffer-full');
  const sid = typeof session === 'string' && session !== '' ? session : 'none';
  let part = sink.parts[sink.parts.length - 1];
  if (!part || part.session !== sid || part.bytes + size > LIMITS.partBytes) {
    if (part) part.closed = true;
    part = { session: sid, seq: sink.seq++, lines: [], bytes: 0, written: 0, closed: false };
    sink.parts.push(part);
  }
  part.lines.push(line);
  part.bytes += size;
  sink.bytes += size;
  sink.records++;
  sink.unwritten++;
  return 'ok';
}

function drop(sink, why) {
  sink.dropped++;
  return why;
}

// The parts that need a write now: { part, text }.
export function sinkPending(sink) {
  return sink.parts.filter((p) => p.lines.length > p.written).map((p) => ({ part: p, text: p.lines.join('\n') + '\n' }));
}

// After a write of `part` with `count` lines: closed parts fully written leave memory.
export function sinkWritten(sink, part, count) {
  const was = part.written;
  part.written = Math.max(part.written, count);
  sink.unwritten = Math.max(0, sink.unwritten - (part.written - was));
  sink.failures = 0;
  sink.parts = sink.parts.filter((p) => !(p.closed && p.written >= p.lines.length));
}

export function sinkFailed(sink, reason) {
  sink.failures++;
  sink.failedWrites++;
  if (sink.failures >= LIMITS.writeFailuresTrip && !sink.tripped) {
    sink.tripped = true;
    // B5 review F6: a code only (an error code, 'timeout' or 'write-failed'), never a message or a path.
    sink.tripReason = failureCode(reason);
    // What was not written is dropped: the writer stops for this load.
    sink.dropped += sink.unwritten;
    sink.unwritten = 0;
    sink.parts = [];
    return true;
  }
  return false;
}

// The code of a failed write: an error's own code (EACCES, ENOSPC ...), 'timeout', else 'write-failed'.
export function failureCode(x) {
  const c = x && typeof x === 'object' ? x.code : x;
  if (c === 'timeout') return 'timeout';
  return typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,23}$/.test(c) ? c : 'write-failed';
}

export function partFile(dataDir, part, load, join, shortId) {
  return join(dataDir, 'telemetry', shortId(part.session), `${shortId(load)}-${part.seq}.jsonl`);
}
