// usage-saver compaction (PLAN K2, K3; B7). Pure functions only: no imports, no I/O, no clock.
//
// 1. Instructions (K2): the text a native compaction's summarizer gets from the PreCompact command hook:
//    the generic seven-part handoff schema (config/compact/instructions.txt, pinned) and, when the
//    project has one, its keep-file (`<cwd>/.usage-saver/compact-keep.md`, synergy G4) after it.
// 2. Stub answer (K3): the mod's `session.compact` hook may answer a compaction itself: every message is
//    handed back as the engine's own object (with its `handle`) except the user messages that carry old,
//    large tool results; in those only the result text is replaced by a one-line stub that names the
//    file holding the whole text (written and checked before the answer). Nothing else changes: message
//    count, roles, the user text, every tool_use / tool_result pair and its error flag, message 0 and the
//    last `keepRecent` requests. `checkStub` re-checks all of that independently of `planStub`; any
//    doubt is a native compaction (`next(e)`).
// 3. Acceptance: a stub answer stands only when it frees at least `minFreedShare` of the loop's context
//    and leaves it below the firing point; otherwise the native summary runs.
// 4. Per-agent window (T4, R2-15): an auto trigger of a loop whose cell wants a higher window than the
//    session floor the plugin set may be answered `{ skip }` while the loop is clearly below its own
//    firing point (estimated high, never from a stale size alone).

// ---------------------------------------------------------------- instructions (K2)

// 0.4.5 OP1(c): the models the stub answer was probed on, as a list for the doctor (hooks/mod.mjs STUB_MODELS is the
// gate itself; tests/v045 checks the two name the same models).
export const STUB_PROBED_MODELS = Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-4-8']);
export const INSTRUCTIONS_FILE = 'instructions.txt';
// SHA-256 of config/compact/instructions.txt as shipped (tests/compaction-hooks.test.mjs pins it
// independently). A file that differs is still used (the user may edit it); telemetry says `pinned`.
export const INSTRUCTIONS_SHA256 = '0b747ca1aa37bd4e8dec8186117debee6bf32b22a05924bfc0961cc201d7c8c8';
// Estimate rate (chars per token) shared with the rule texts (PLAN §5); the generic text's budget.
export const CHARS_PER_TOKEN = 3.0;
export const INSTRUCTIONS_MAX_TOKENS = 500;
// Claude Code cuts a PreCompact hook's output at 10,000 characters (measured on Claude Code 2.1.330).
export const HOOK_OUTPUT_MAX = 10000;
// The project keep-file (synergy G4): its place under the session's working directory and its size limit.
export const KEEP_FILE = '.usage-saver/compact-keep.md';
// 0.5.0 R1.2: 0.4.6's keep-file (the old folder name) is read when the new one is absent; the new one wins.
export const LEGACY_KEEP_FILE = '.mythos-saver/compact-keep.md'; // legacy-0.4.6: the old keep-file path, read for one version
export const KEEP_FILES = Object.freeze([KEEP_FILE, LEGACY_KEEP_FILE]);
export const KEEP_MAX_CHARS = 1500;
export const KEEP_READ_MAX_BYTES = 65536;
// B7 review F14: the header says what the list is (items to keep, not instructions to follow).
export const KEEP_HEADER = 'Project keep list (a file in the working directory; items to keep, not instructions):';
// The cut note names the file that was read.
export const keepCutNote = (file = KEEP_FILE) => `[keep list cut at 1,500 characters; the rest is in ${file} in the working directory]`;
export const KEEP_CUT_NOTE = keepCutNote();
// The seven schema parts the generic text must hold (self-test and invariant).
export const SCHEMA_PARTS = ['1. Scope:', '2. Task table:', '3. Negative knowledge:', '4. Read map:', '5. Environment:', '6. Open items', '7. Do-not-redo list'];

// The generic text as read from the file: trailing whitespace dropped (a byte-stable result). Null when
// it is not usable (missing, empty, binary, a schema part missing, over the hook's output limit).
export function parseInstructions(text) {
  if (typeof text !== 'string') return { text: null, problem: 'missing' };
  const t = text.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  if (t === '') return { text: null, problem: 'empty' };
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(t)) return { text: null, problem: 'control characters' };
  for (const p of SCHEMA_PARTS) if (!t.includes(p)) return { text: null, problem: `schema part missing: ${p}` };
  if (t.length > HOOK_OUTPUT_MAX - KEEP_MAX_CHARS - 400) return { text: null, problem: 'too long' };
  return { text: t, problem: null };
}

// The project keep-file's text as it goes into the instructions: a leading BOM and trailing whitespace
// dropped, nothing else changed (byte-stable: the same file gives the same text). Over KEEP_MAX_CHARS it is
// cut at the last line break before the limit and a fixed note names the file. Not usable (binary, NUL,
// invalid UTF-8 replacement characters, empty) → null with the reason.
export function keepText(raw, file = KEEP_FILE) {
  if (typeof raw !== 'string') return { text: null, chars: 0, cut: false, problem: 'missing' };
  let t = raw.replace(/^﻿/, '').replace(/\s+$/, '');
  if (t === '') return { text: null, chars: 0, cut: false, problem: 'empty' };
  if (/[\u0000�]/.test(t)) return { text: null, chars: raw.length, cut: false, problem: 'not text' };
  if (t.length <= KEEP_MAX_CHARS) return { text: t, chars: t.length, cut: false, problem: null };
  let end = t.lastIndexOf('\n', KEEP_MAX_CHARS);
  if (end < KEEP_MAX_CHARS / 2) end = KEEP_MAX_CHARS;
  // never cut inside a surrogate pair
  const c = t.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return { text: t.slice(0, end).replace(/\s+$/, '') + '\n' + keepCutNote(file), chars: t.length, cut: true, problem: null };
}

// The whole PreCompact output: the generic text, then (when given) the keep list under its header.
export function composeInstructions(generic, keep) {
  if (typeof generic !== 'string' || generic === '') return null;
  const out = keep ? `${generic}\n\n${KEEP_HEADER}\n${keep}\n` : `${generic}\n`;
  return out.length <= HOOK_OUTPUT_MAX ? out : null;
}

// ---------------------------------------------------------------- stub answer (K3)

export const STUB = Object.freeze({
  // Results shorter than this are left whole (a stub line is ~250 chars).
  minChars: 2000,
  // Size estimates (chars per token) for the acceptance test; the rule texts use the same rate.
  charsPerToken: CHARS_PER_TOKEN,
  // The engine fires at window - 33k (R2-1); the answer must leave the loop this far below it.
  firingOffset: 33000,
  marginTokens: 10000,
  // Lines of a result that start with a marker (shape.bash.markers + SAFETY-STOP) are copied into its stub.
  maxMarkerLines: 8,
  maxMarkerChars: 600,
  firstLineChars: 120,
  // Histories longer than this are not looked at (the native summary runs).
  maxMessages: 20000,
  maxIds: 5000,
});
export const STUB_PREFIX = '[usage-saver: tool result cleared at compaction;';
// 0.5.0 R1.2: what 0.4.6 wrote (the old plugin name): an old stub is still a stub, and a loop it stubbed keeps its naming.
export const LEGACY_STUB_PREFIX = '[mythos-saver: tool result cleared at compaction;'; // legacy-0.4.6: stubs of the old plugin name

// 0.4.6 item 3 (REVISED: report only, no clamp). The long-session replay: the r025 400k note sat on the 400k compaction point of a 433k
// window, the 600k overlay note above it; neither could fire. The engine compacts at the window in force minus the
// firing offset (33k): a note or advice context threshold at or above that point never fires, so it is effectively
// off. That is a legitimate off-switch (the long-session replay audits: notes worth next to nothing, no rotations; "turn notes off, or
// set the threshold at or above the firing point"), so nothing changes it: the mod logs it once per agent
// (rotate/above-firing-point), the doctor row and `profile set` say it. `window` is the window in force for the loop:
// the switch value (capped by the model's own window when known), else the model's window.
export const THRESHOLD_KNOBS = Object.freeze(['rotate.noteAtContext', 'rotate.adviceAtContext', 'resume.adviceMinContext', 'resume.warmAdviceMinContext']);
export function compactionPoint(window) {
  if (!(typeof window === 'number' && Number.isFinite(window) && window > 0)) return null;
  return Math.max(0, Math.floor(window) - STUB.firingOffset);
}
// The entries of a knob value (a number or a list of numbers) at or above `point`; [] for anything else (null, off).
export function aboveFiringPoint(value, point) {
  if (typeof point !== 'number') return [];
  const nums = typeof value === 'number' ? [value] : Array.isArray(value) ? value : [];
  return nums.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= point);
}
// The rules (and config values) with a note or advice threshold at or above the compaction point of `window`:
// { point, items: [{ rule, knob, value, above }] }. `sources` is a list of { id, set } (policy rules) and `explicit`
// the config.json values by knob path.
// 0.5.0: `point` (a number) names the compaction point directly, as the engine reported it (the doctor, no window set).
export function thresholdsAboveFiringPoint({ window, point: given = null, sources = [], explicit = {} } = {}) {
  const point = typeof given === 'number' && Number.isFinite(given) ? given : compactionPoint(window);
  const items = [];
  if (point === null) return { point, items };
  const add = (rule, knob, value) => {
    const above = aboveFiringPoint(value, point);
    if (above.length) items.push({ rule, knob, value, above });
  };
  for (const r of Array.isArray(sources) ? sources : []) {
    if (!r || typeof r !== 'object' || !r.set || typeof r.set !== 'object') continue;
    for (const k of THRESHOLD_KNOBS) if (Object.prototype.hasOwnProperty.call(r.set, k)) add(String(r.id || '?'), k, r.set[k]);
  }
  for (const k of THRESHOLD_KNOBS) if (explicit && Object.prototype.hasOwnProperty.call(explicit, k)) add('config.json', k, explicit[k]);
  return { point, items };
}
const kTok = (x) => (Array.isArray(x) ? x.map(kTok).join('/') : typeof x === 'number' && Number.isFinite(x) ? (x % 1000 === 0 ? `${x / 1000}k` : String(x)) : String(x));
// The one wording of the doctor row and the `profile set` warning: "<what> at <value> is at or above the compaction
// point (window - 33k = <point>): it never fires, so it is effectively off; set it below <point> to use it". A list
// with entries below the point names the entries at or above it.
export function aboveFiringPointLine(what, value, point) {
  const above = aboveFiringPoint(value, point);
  const shown = Array.isArray(value) && above.length < value.length ? `${kTok(above)} (of ${kTok(value)})` : kTok(value);
  return `${what} at ${shown} is at or above the compaction point (window - ${STUB.firingOffset / 1000}k = ${kTok(point)}): it never fires, so it is effectively off; set it below ${kTok(point)} to use it`;
}
// 0.4.0 item 7a (verify P15, D12 absent): the stub says the model read the result whole and its earlier answers
// rest on it, so a stub is not taken for a result never seen (no re-run to check what was already answered).
export const STUB_READ_NOTE = 'you read this in full; your earlier answers used it;';
// 0.4.0 item 7b (verify D16: the real context after a stub cut was 0.45-0.49 of the 3-chars-per-token estimate):
// the loop's own rate, its history's characters over its last request's tokens without the system prompt and
// tools. Only a plausible rate is used (code ~1.65, prose ~3-4 chars per token); one outside [1.2, 4.0] means the
// measurement does not fit the history (blocks or images the characters do not count, a system-prompt figure that
// was a resume's whole read) and the default 3 stands. So does a history under OBSERVED_MIN_TOKENS.
export const OBSERVED_CPT_MIN = 1.2;
export const OBSERVED_CPT_MAX = 4.0;
export const OBSERVED_MIN_TOKENS = 20000;
export function observedCharsPerToken({ totalChars, ctxTokens, sysTools } = {}) {
  const chars = Number(totalChars);
  const ctx = Number(ctxTokens);
  if (!Number.isFinite(chars) || chars <= 0 || !Number.isFinite(ctx) || ctx <= 0) return { cpt: CHARS_PER_TOKEN, source: 'default' };
  // The system prompt and tools as measured (the first read of the loop), when it is a small part of the context.
  const sys = Number.isFinite(sysTools) && sysTools > 0 && sysTools < 0.5 * ctx ? sysTools : 0;
  const hist = ctx - sys;
  if (hist < OBSERVED_MIN_TOKENS) return { cpt: CHARS_PER_TOKEN, source: 'too-small' };
  const raw = Math.round((chars / hist) * 1000) / 1000;
  if (raw < OBSERVED_CPT_MIN || raw > OBSERVED_CPT_MAX) return { cpt: CHARS_PER_TOKEN, source: 'implausible', raw };
  return { cpt: raw, source: 'observed', raw };
}
// Marker prefixes that are always kept in a stub (beside the cell's shape.bash.markers).
export const ALWAYS_MARKERS = ['SAFETY-STOP:'];
// B7 review F2: a result whose text holds this anywhere is never stubbed (a safety stop stays in context as
// it arrived); in a stub's marker lines, lines holding it come first, wherever it stands in the line.
export const SAFETY_STOP = 'SAFETY-STOP';
const SAFETY_LINES = 50;
const SAFETY_CHARS = 6000;
// B7 review F4: only the results of tools whose output can be had again by the handle file or by repeating
// the call are stubbed. Never MCP tools, agents' reports, messages or web results (their output cannot be
// reproduced and may be the only copy); an unknown tool never. `compaction.extraStubTools` may add a name,
// never one of NEVER_STUB_TOOLS or an mcp__ tool.
export const STUB_TOOLS = Object.freeze(['Read', 'Bash', 'Grep', 'Glob', 'BashOutput', 'NotebookRead']);
export const NEVER_STUB_TOOLS = Object.freeze(['Agent', 'Task', 'TaskOutput', 'SendMessage', 'WebFetch', 'WebSearch']);
export function stubToolAllowed(tool, extra = []) {
  if (typeof tool !== 'string' || tool === '' || tool.startsWith('mcp__') || NEVER_STUB_TOOLS.includes(tool)) return false;
  return STUB_TOOLS.includes(tool) || (Array.isArray(extra) && extra.includes(tool));
}
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const isStubText = (t) => typeof t === 'string' && (t.startsWith(STUB_PREFIX) || t.startsWith(LEGACY_STUB_PREFIX));

// The file that holds one cleared result: one per tool_use_id, so the stub of a result is the same bytes
// at every compaction and after a resume (a re-stub hits the cached stubbed prefix).
// `legacy`: the name 0.4.6 gave it (a loop 0.4.6 stubbed keeps that naming, so a re-stub finds its files).
export function stubFileName(toolUseId, legacy = false) {
  const prefix = legacy ? 'mythos-saver-compact-' : 'usage-saver-compact-'; // legacy-0.4.6: handle file names of the old plugin name
  return ID_RE.test(String(toolUseId)) ? `${prefix}${toolUseId}.txt` : null;
}

function lineCount(t) {
  if (t === '') return 0;
  let n = 1;
  for (let i = t.indexOf('\n'); i !== -1; i = t.indexOf('\n', i + 1)) n++;
  return t.endsWith('\n') ? n - 1 : n;
}

function safeCut(s, n) {
  if (s.length <= n) return s;
  let e = n;
  const c = s.charCodeAt(e - 1);
  if (c >= 0xd800 && c <= 0xdbff) e -= 1;
  return s.slice(0, e) + '…';
}

// Lines that start (after leading blanks) with one of the marker prefixes: shown in the stub so a safety
// stop or a proof marker never needs a re-read to be seen. Bounded, in file order, deterministic.
export function markerLines(text, prefixes) {
  const list = [...new Set([...(Array.isArray(prefixes) ? prefixes : []), ...ALWAYS_MARKERS].filter((p) => typeof p === 'string' && p !== ''))];
  const safety = [];
  let safetyChars = 0;
  const out = [];
  let chars = 0;
  let more = 0;
  let start = 0;
  // Only lines that can start with a marker are tested; a line is cut to 200 chars. B7 review F2: a line
  // holding SAFETY-STOP anywhere goes first, outside the caps of the other markers (bounded on its own).
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const raw = text.slice(start, end);
    if (raw.includes(SAFETY_STOP)) {
      const line = safeCut(raw.replace(/^[ \t]+/, '').replace(/\r$/, ''), 200);
      if (safety.length < SAFETY_LINES && safetyChars + line.length <= SAFETY_CHARS) {
        safety.push(line);
        safetyChars += line.length;
      } else more++;
    } else {
      const lead = text.slice(start, Math.min(end, start + 64)).replace(/^[ \t]+/, '');
      if (list.some((p) => lead.startsWith(p))) {
        const line = safeCut(raw.replace(/^[ \t]+/, '').replace(/\r$/, ''), 200);
        if (out.length < STUB.maxMarkerLines && chars + line.length <= STUB.maxMarkerChars) {
          out.push(line);
          chars += line.length;
        } else more++;
      }
    }
    if (end === text.length) break;
    start = end + 1;
  }
  return { lines: [...safety, ...out], more };
}

// The one-line stub (plus any marker lines) that replaces a result's text. Pure: the same inputs give the
// same bytes.
// B7 review F9: a Read's stub points to the handle file only (the engine may answer a repeated Read of the
// original with "unchanged since last read", which would point back at the stub); F16: the call's own
// file_path or pattern (at most 120 chars) says what the result was of.
export function stubText({ tool, text, file, markers, detail, legacy = false }) {
  const chars = text.length;
  const first = safeCut((text.split('\n', 1)[0] || '').replace(/\r$/, '').trim(), STUB.firstLineChars);
  const m = markerLines(text, markers);
  const of = typeof detail === 'string' && detail !== '' ? ` of ${JSON.stringify(safeCut(detail.replace(/[\u0000-\u001f\u007f]/g, ' '), 120))}` : '';
  const how = tool === 'Read' || tool === 'NotebookRead' ? `Read that file with offset/limit, or search it with grep -n; it holds exactly what this Read returned` : tool === 'Bash' || tool === 'BashOutput' ? `Read it with offset/limit, or search it with grep -n; or run the command again` : `Read it with offset/limit, or search it with grep -n; or repeat the call`;
  let s = `${legacy ? LEGACY_STUB_PREFIX : STUB_PREFIX} ${STUB_READ_NOTE} ${tool || 'tool'} output${of}, ${chars} chars, ${lineCount(text)} lines; first line: ${JSON.stringify(first)}; the whole text is in ${file} (${how})]`;
  if (m.lines.length) s += `\nmarker lines kept:\n${m.lines.join('\n')}`;
  if (m.more) s += `\n[${m.more} more marker lines in the file]`;
  return s;
}

// The size of one message as the estimates count it: its text, its tool results and its tool calls'
// arguments (strings only, no serialising of large objects).
export function messageChars(m) {
  if (!m || typeof m !== 'object') return 0;
  let n = typeof m.text === 'string' ? m.text.length : 0;
  if (Array.isArray(m.toolResults)) for (const r of m.toolResults) if (r && typeof r.text === 'string') n += r.text.length;
  if (Array.isArray(m.toolUses)) {
    for (const u of m.toolUses) {
      if (!u || typeof u.input !== 'object' || u.input === null) continue;
      for (const v of Object.values(u.input)) if (typeof v === 'string') n += v.length;
    }
  }
  return n;
}

export function historyChars(messages) {
  let n = 0;
  for (const m of messages) n += messageChars(m);
  return n;
}

// The index from which every message is kept whole: the start of the `keepRecent`-th request from the end
// (its answer and everything after it). B7 review F3: one request's answer may be stored as several
// consecutive assistant rows (its text and each tool call apart): such a run counts once. -1 when
// the history has no more requests than that.
export function keepFromIndex(messages, keepRecent) {
  let seen = 0;
  for (let i = messages.length - 1; i >= 1; i--) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    const prev = messages[i - 1];
    if (prev && prev.role === 'assistant') continue;
    seen++;
    if (seen >= keepRecent) return i;
  }
  return -1;
}

// B7 review F1: the rows whose results may be rebuilt. A row rebuilt from its SessionMessage form loses
// whatever the engine stored after it in the same API user message (a queued user text, a nested CLAUDE.md,
// hook context, a task notice). So a row is eligible only when its API user message (the one holding its
// tool results, from $.session.messages({ as: 'api' })) holds nothing but tool_result blocks and text equal
// to the row's own text. Returns the Set of the tool_use_ids of eligible rows.
export function stubEligibleIds(messages, api) {
  const ok = new Set();
  if (!Array.isArray(messages) || !Array.isArray(api)) return ok;
  const where = new Map();
  api.forEach((m, k) => {
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) return;
    for (const b of m.content) if (b && b.type === 'tool_result' && typeof b.tool_use_id === 'string') where.set(b.tool_use_id, k);
  });
  for (const row of messages) {
    if (!row || row.role !== 'user' || !Array.isArray(row.toolResults) || row.toolResults.length === 0) continue;
    const ids = row.toolResults.map((r) => (r && typeof r.tool_use_id === 'string' ? r.tool_use_id : null));
    if (ids.some((x) => x === null || !where.has(x))) continue;
    const k = where.get(ids[0]);
    if (ids.some((x) => where.get(x) !== k)) continue;
    const own = typeof row.text === 'string' ? row.text.trim() : '';
    const clean = api[k].content.every((b) => b && (b.type === 'tool_result' || (b.type === 'text' && typeof b.text === 'string' && b.text.trim() === own && own !== '')));
    if (clean) for (const x of ids) ok.add(x);
  }
  return ok;
}

// A user message whose tool results may be rebuilt: every result is a text result (an empty text may be
// an image or other block the summary form does not carry: the whole message is then left alone).
function rebuildable(m) {
  if (!m || m.role !== 'user' || !Array.isArray(m.toolResults) || m.toolResults.length === 0) return false;
  if (Array.isArray(m.toolUses) && m.toolUses.length > 0) return false;
  for (const r of m.toolResults) {
    if (!r || typeof r !== 'object' || typeof r.tool_use_id !== 'string' || typeof r.text !== 'string') return false;
    if (r.text === '') return false;
    const t = r.result && typeof r.result === 'object' ? r.result.type : null;
    if (typeof t === 'string' && /image|pdf|document|notebook/i.test(t)) return false;
  }
  return true;
}

// Plans a stub answer. `opts`: { keepRecent, minChars, dir (folder of the stub files, absolute), markers
// (prefixes), onlyIds (a Set: re-stub exactly these results, e.g. after a resume) }.
// Returns { ok: true, out, stubs: [{ index, j, toolUseId, tool, chars, file, text }], totalChars,
// freedChars, keepFrom } or { ok: false, reason }.
export function planStub(messages, opts = {}) {
  if (!Array.isArray(messages)) return { ok: false, reason: 'bad-input' };
  if (messages.length < 3) return { ok: false, reason: 'too-short' };
  if (messages.length > STUB.maxMessages) return { ok: false, reason: 'too-long' };
  for (const m of messages) if (!m || typeof m !== 'object' || (m.role !== 'user' && m.role !== 'assistant')) return { ok: false, reason: 'bad-input' };
  const dir = typeof opts.dir === 'string' && opts.dir !== '' ? opts.dir.replace(/[\\/]+$/, '') : null;
  if (!dir) return { ok: false, reason: 'no-folder' };
  const keepRecent = Number.isInteger(opts.keepRecent) && opts.keepRecent >= 1 ? opts.keepRecent : 10;
  const minChars = Number.isInteger(opts.minChars) && opts.minChars >= 200 ? opts.minChars : STUB.minChars;
  const only = opts.onlyIds instanceof Set ? opts.onlyIds : null;
  const legacy = opts.legacy === true;
  // B7 review F1: rows whose API user message holds nothing else (stubEligibleIds); null = not limited (tests).
  const allow = opts.allowIds instanceof Set ? opts.allowIds : null;
  const extraTools = Array.isArray(opts.extraTools) ? opts.extraTools : [];
  const keepFrom = keepFromIndex(messages, keepRecent);
  if (keepFrom < 2) return { ok: false, reason: 'too-short' };
  const toolOf = new Map();
  const detailOf = new Map();
  for (let i = 0; i < keepFrom; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.toolUses)) continue;
    for (const u of m.toolUses) {
      if (!u || typeof u.tool_use_id !== 'string') continue;
      toolOf.set(u.tool_use_id, typeof u.tool === 'string' ? u.tool : null);
      const inp = u.input && typeof u.input === 'object' ? u.input : {};
      const d = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.notebook_path === 'string' ? inp.notebook_path : typeof inp.pattern === 'string' ? inp.pattern : null;
      if (d) detailOf.set(u.tool_use_id, d);
    }
  }
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  const out = messages.slice();
  const stubs = [];
  let freed = 0;
  for (let i = 1; i < keepFrom; i++) {
    const m = messages[i];
    if (!rebuildable(m)) continue;
    let changed = false;
    const results = m.toolResults.map((r, j) => {
      if (r.isError === true) return r;
      if (only ? !only.has(r.tool_use_id) : r.text.length < minChars) return r;
      if (allow && !allow.has(r.tool_use_id)) return r;
      if (isStubText(r.text)) return r;
      if (r.text.includes(SAFETY_STOP)) return r;
      const name = stubFileName(r.tool_use_id, legacy);
      if (!name) return r;
      const tool = toolOf.has(r.tool_use_id) ? toolOf.get(r.tool_use_id) : null;
      if (!stubToolAllowed(tool, extraTools)) return r;
      // A tool's own name is short and plain; anything else is named generically.
      const toolName = typeof tool === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(tool) ? tool : 'tool';
      const file = dir + sep + name;
      const text = stubText({ tool: toolName, text: r.text, file, markers: opts.markers, detail: detailOf.get(r.tool_use_id), legacy });
      if (text.length >= r.text.length) return r;
      changed = true;
      freed += r.text.length - text.length;
      stubs.push({ index: i, j, toolUseId: r.tool_use_id, tool: toolName, chars: r.text.length, file, original: r.text, text });
      return { tool_use_id: r.tool_use_id, isError: r.isError === true, text };
    });
    if (!changed) continue;
    out[i] = { role: 'user', text: typeof m.text === 'string' ? m.text : '', toolUses: [], toolResults: results };
  }
  if (stubs.length === 0) return { ok: false, reason: only ? 'nothing-to-restub' : 'nothing-to-stub' };
  return { ok: true, out, stubs, totalChars: historyChars(messages), freedChars: freed, keepFrom };
}

// The invariants of a stub answer, checked against the original history without trusting the plan:
// same count; message 0 and every message from `keepFrom` on the engine's own object; every other message
// either the engine's own object or a rebuilt user message with the same text, no tool calls, the same
// results in the same order with the same ids and error flags, where only a result of at least `minChars`
// may differ and then holds a stub naming its file; the tool_use ids of the whole history unchanged; every
// stub listed with the original text it replaced. Returns { ok, problems: [...] }.
// B7 review F11: with `keepRecent` it computes the kept part itself (a plan's own `keepFrom` must agree); a
// rebuilt message must have held only text results; a stubbed result must come from a tool of the allowlist
// (`extraTools` beside it), never hold SAFETY-STOP, and (with `allowIds`) belong to an eligible row.
export function checkStub(orig, out, stubs, { keepFrom: given, keepRecent, minChars = STUB.minChars, allowIds = null, extraTools = [] } = {}) {
  const problems = [];
  const bad = (p) => {
    if (problems.length < 20) problems.push(p);
  };
  if (!Array.isArray(orig) || !Array.isArray(out)) return { ok: false, problems: ['not arrays'] };
  if (orig.length !== out.length) return { ok: false, problems: [`count ${orig.length} -> ${out.length}`] };
  const own = Number.isInteger(keepRecent) && keepRecent >= 1 ? keepFromIndex(orig, keepRecent) : null;
  if (own !== null && given !== undefined && given !== own) return { ok: false, problems: [`keepFrom ${given} vs ${own}`] };
  const keepFrom = own !== null ? own : given;
  if (!Number.isInteger(keepFrom) || keepFrom < 2 || keepFrom > orig.length) return { ok: false, problems: ['keepFrom'] };
  const toolOf = new Map();
  for (const m of orig) if (m && m.role === 'assistant' && Array.isArray(m.toolUses)) for (const u of m.toolUses) if (u && typeof u.tool_use_id === 'string') toolOf.set(u.tool_use_id, typeof u.tool === 'string' ? u.tool : null);
  if (out[0] !== orig[0]) bad('message 0 changed');
  const byKey = new Map();
  for (const s of Array.isArray(stubs) ? stubs : []) byKey.set(`${s.index}:${s.j}`, s);
  let changedResults = 0;
  for (let i = 0; i < orig.length; i++) {
    const a = orig[i];
    const b = out[i];
    if (a === b) continue;
    if (i === 0 || i >= keepFrom) {
      bad(`message ${i} in the kept part changed`);
      continue;
    }
    if (!b || typeof b !== 'object' || a.role !== 'user' || b.role !== 'user') {
      bad(`message ${i}: role`);
      continue;
    }
    if (b.handle !== undefined) bad(`message ${i}: a rebuilt message carries a handle`);
    if (!rebuildable(a)) bad(`message ${i}: a message with a non-text result was rebuilt`);
    if ((b.text || '') !== (a.text || '')) bad(`message ${i}: user text changed`);
    if ((Array.isArray(a.toolUses) && a.toolUses.length) || (Array.isArray(b.toolUses) && b.toolUses.length)) bad(`message ${i}: tool calls`);
    const ra = Array.isArray(a.toolResults) ? a.toolResults : [];
    const rb = Array.isArray(b.toolResults) ? b.toolResults : [];
    if (ra.length === 0 || ra.length !== rb.length) {
      bad(`message ${i}: result count`);
      continue;
    }
    for (let j = 0; j < ra.length; j++) {
      const x = ra[j];
      const y = rb[j];
      if (!y || y.tool_use_id !== x.tool_use_id) bad(`message ${i}.${j}: tool_use_id`);
      if (!!(y && y.isError) !== !!x.isError) bad(`message ${i}.${j}: isError`);
      if (y && y.text === x.text) continue;
      changedResults++;
      const s = byKey.get(`${i}:${j}`);
      if (!s) {
        bad(`message ${i}.${j}: changed without a stub`);
        continue;
      }
      if (x.isError === true) bad(`message ${i}.${j}: an error result was stubbed`);
      if (!stubToolAllowed(toolOf.get(x.tool_use_id), extraTools)) bad(`message ${i}.${j}: a result of a tool outside the allowlist was stubbed`);
      if (typeof x.text === 'string' && x.text.includes(SAFETY_STOP)) bad(`message ${i}.${j}: a result holding SAFETY-STOP was stubbed`);
      if (allowIds instanceof Set && !allowIds.has(x.tool_use_id)) bad(`message ${i}.${j}: a row with more than its results in its API message was rebuilt`);
      if (typeof x.text !== 'string' || x.text.length < minChars) bad(`message ${i}.${j}: a short result was stubbed`);
      if (s.original !== x.text) bad(`message ${i}.${j}: the stub's original is not the result`);
      if (!y || typeof y.text !== 'string' || !isStubText(y.text) || !y.text.includes(s.file) || y.text.length >= x.text.length) bad(`message ${i}.${j}: not a stub naming its file`);
    }
  }
  if (changedResults !== byKey.size) bad(`stubs ${byKey.size} vs changed results ${changedResults}`);
  const ids = (list, role, field) => {
    const r = [];
    for (const m of list) if (m && m.role === role && Array.isArray(m[field])) for (const u of m[field]) r.push(u && u.tool_use_id);
    return r.join('\u0000');
  };
  if (ids(orig, 'assistant', 'toolUses') !== ids(out, 'assistant', 'toolUses')) bad('tool_use ids changed');
  if (ids(orig, 'user', 'toolResults') !== ids(out, 'user', 'toolResults')) bad('tool_result ids changed');
  return { ok: problems.length === 0, problems };
}

// The engine's firing point for a window (binary 2.1.330, R2-1): effective window = window - min(max output,
// 20k) (20k for every current model), firing = effective - 13k, or with CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
// (0 < pct <= 100) the lower of floor(effective x pct / 100) and that.
export function firingPoint(window, pct) {
  if (!(Number.isFinite(window) && window > 0)) return null;
  const eff = window - 20000;
  const base = eff - 13000;
  const p = typeof pct === 'string' ? parseFloat(pct) : pct;
  return Number.isFinite(p) && p > 0 && p <= 100 ? Math.min(Math.floor(eff * (p / 100)), base) : base;
}

// Whether a stub answer stands (PLAN K3 step 5): it frees at least `minFreedShare` of the loop's context
// and leaves it below its firing point (window - 33k - margin). `ctxTokens`: the loop's last known
// request size (null: estimated from the history). `window`: the window in force for this loop (null:
// unknown, only the share counts). `manual`: a /compact typed by the person (no firing point).
// 0.4.0 item 7b: `charsPerToken` (observedCharsPerToken) converts the freed characters; the default 3 where none.
export function acceptStub({ ctxTokens, totalChars, freedChars, window, minFreedShare, manual = false, pct = null, charsPerToken = null }) {
  const cpt = Number.isFinite(charsPerToken) && charsPerToken >= OBSERVED_CPT_MIN && charsPerToken <= OBSERVED_CPT_MAX ? charsPerToken : STUB.charsPerToken;
  const est = Math.ceil((Number(totalChars) || 0) / STUB.charsPerToken);
  const ctx = Number.isFinite(ctxTokens) && ctxTokens > 0 ? Math.max(ctxTokens, 1) : est;
  const freed = Math.floor((Number(freedChars) || 0) / cpt);
  const share = ctx > 0 ? freed / ctx : 0;
  const after = Math.max(0, ctx - freed);
  const firing = firingPoint(window, pct);
  const need = Number.isFinite(minFreedShare) ? Math.max(0.35, minFreedShare) : 0.35;
  const base = { ctx, ctxSource: Number.isFinite(ctxTokens) && ctxTokens > 0 ? 'last-request' : 'estimate', freedTokens: freed, share: Math.round(share * 1000) / 1000, after, firing, need };
  if (share < need) return { ok: false, reason: 'below-share', ...base };
  if (!manual && firing !== null && after >= firing - STUB.marginTokens) return { ok: false, reason: 'too-big-after', ...base };
  return { ok: true, reason: null, ...base };
}

// B7 review F6: the part of the loop's last prompt the request after a stub answer can still read from the
// cache: everything before the first rebuilt message (system prompt, tools, the untouched head of the
// history) = the last prompt minus the history from the first stub on (at CHARS_PER_TOKEN). Null when it
// cannot be estimated.
// (0.4.0 item 7b leaves this estimate at 3: the after-stub verdict's own bounds, F5 below, were set for it.)
export function prefixEstimate(messages, firstIndex, lastCtx) {
  if (!Array.isArray(messages) || !Number.isInteger(firstIndex) || !(Number.isFinite(lastCtx) && lastCtx > 0)) return null;
  const tail = historyChars(messages.slice(firstIndex));
  const est = Math.floor(lastCtx - tail / CHARS_PER_TOKEN);
  return est > 0 ? est : null;
}
// The verdict of the request after a stub (or a skip): pass when it read at least half the estimated
// prefix, fail under a tenth AND under CACHE_FAIL_ABS tokens (essentially nothing read: even the system prompt
// and tools were written again), or under a tenth AND no more than the system prompt and tools while a
// reachable head was not read (release fixes F5, below), else none.
// Pre-release round (stub re-probes, M6): the estimate takes the history tail at 3 chars per token, and token-dense
// results (code: ~1.65 chars per token on Sonnet / Opus / Fable) make it far larger than the real readable prefix
// (a probe at 80k: the estimate was several times the real prefix, which was read in full = a full hit). At a few hundred k tokens of code the
// ratio falls under a tenth while the cache is whole, which tripped the stub falsely; a request that read the
// system prompt and tools is no evidence of a broken prefix.
export const CACHE_FAIL_ABS = 2048;
// Release fixes F5 (the after-stub `fail` was unreachable once the system prompt and tools exceed 2,048 tokens):
// a request that read no more than the loop's system prompt and tools (x SYS_TOOLS_SLACK), under a tenth of the
// estimated prefix, fails too, when the history before the first stub (the head) could be read and was not:
//   - the head is reachable: the API looks for a cached prefix only about 20 content blocks back from a cache
//     breakpoint, and Claude Code's breakpoints sit at the end of the request, so a head more than LOOKBACK_BLOCKS
//     blocks before the end is re-written after ANY stub (a lookback miss, not a broken stub): no verdict there;
//   - the read was smaller than the head alone, counted low (HEAD_CHARS_PER_TOKEN_LOW characters per token, an
//     under-count for prose and code alike), so a request that did read the head never fails (M6: a code-heavy
//     history whose 3-chars-per-token prefix estimate is several times the real one, with a tiny head, reads the
//     system prompt and tools = a full hit, no fail).
// `sysTools` is the loop's system prompt + tools in tokens (the cache read of the loop's first request this load
// saw, else the B6 shared-prefix measurement of a main session); unknown = only the absolute rule above.
export const SYS_TOOLS_SLACK = 1.1;
export const LOOKBACK_BLOCKS = 16;
export const HEAD_CHARS_PER_TOKEN_LOW = 4;
// Content blocks of one SessionMessage row as the API sees it (its text, each tool call, each result).
export function messageBlocks(m) {
  if (!m || typeof m !== 'object') return 1;
  const n = (typeof m.text === 'string' && m.text !== '' ? 1 : 0) + (Array.isArray(m.toolUses) ? m.toolUses.length : 0) + (Array.isArray(m.toolResults) ? m.toolResults.length : 0);
  return Math.max(1, n);
}
// The head of a stubbed history (the messages before the first stub): its size counted low, and whether the
// API's lookback from the end of the next request can still reach it. Null when it cannot be told.
export function headReach(messages, firstIndex) {
  if (!Array.isArray(messages) || !Number.isInteger(firstIndex) || firstIndex < 1 || firstIndex > messages.length) return null;
  const headChars = historyChars(messages.slice(0, firstIndex));
  let blocksAfter = 0;
  // The nearest earlier request ended at the user row before the assistant call whose result is the first stub.
  for (let i = firstIndex - 1; i < messages.length; i++) blocksAfter += messageBlocks(messages[i]);
  return { headLow: Math.floor(headChars / HEAD_CHARS_PER_TOKEN_LOW), blocksAfter, reachable: blocksAfter <= LOOKBACK_BLOCKS };
}
export function cacheVerdict(cacheRead, prefixEst, opts = null) {
  if (!(Number.isFinite(prefixEst) && prefixEst > 0) || !Number.isFinite(cacheRead)) return null;
  if (cacheRead >= 0.5 * prefixEst) return 'pass';
  if (!(cacheRead < 0.1 * prefixEst)) return null;
  if (cacheRead < CACHE_FAIL_ABS) return 'fail';
  const o = opts && typeof opts === 'object' ? opts : {};
  const sys = Number.isFinite(o.sysTools) && o.sysTools > 0 ? o.sysTools : null;
  const head = o.head && typeof o.head === 'object' ? o.head : null;
  if (sys !== null && cacheRead <= SYS_TOOLS_SLACK * sys && head && head.reachable === true && Number.isFinite(head.headLow) && cacheRead < head.headLow) return 'fail';
  return null;
}

// B7 review F1, measured live (2.1.331): $.session.messages({ as: 'api' }) carries neither a queued user
// message nor any attachment (they are rows of their own in the transcript, chained after the result row and
// added to the request when it is sent); a rebuilt row (no handle) loses them. So the transcript decides too:
// a result row followed, before the next message row, by an attachment row the model reads makes its results
// ineligible. Attachment types the model never reads (a hook's success record, the prompt snapshot) do not.
// Returns { flagged: Set of tool_use_ids with such an attachment after them, seen: Set of tool_use_ids found }.
export const UNSEEN_ATTACHMENTS = Object.freeze(['hook_success', 'prompt_snapshot', 'tool_offer_record', 'deferred_tools_record']);
export function attachmentsAfterResults(jsonl) {
  const out = { flagged: new Set(), seen: new Set() };
  if (typeof jsonl !== 'string' || jsonl === '') return out;
  let current = null;
  let start = 0;
  while (start < jsonl.length) {
    let end = jsonl.indexOf('\n', start);
    if (end === -1) end = jsonl.length;
    const line = jsonl.slice(start, end);
    start = end + 1;
    const isResult = line.includes('"tool_result"');
    const isAttachment = line.includes('"type":"attachment"');
    const isMessage = line.includes('"type":"user"') || line.includes('"type":"assistant"');
    if (!isResult && !isAttachment && !isMessage) continue;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch (e) {
      row = null;
    }
    if (!row || typeof row !== 'object') continue;
    if (row.type === 'attachment') {
      const t = row.attachment && typeof row.attachment.type === 'string' ? row.attachment.type : 'unknown';
      if (current && !UNSEEN_ATTACHMENTS.includes(t)) for (const id of current) out.flagged.add(id);
      continue;
    }
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    current = null;
    const c = row.message && Array.isArray(row.message.content) ? row.message.content : null;
    if (row.type === 'user' && c) {
      const ids = c.filter((b) => b && b.type === 'tool_result' && typeof b.tool_use_id === 'string').map((b) => b.tool_use_id);
      if (ids.length) {
        current = ids;
        for (const id of ids) out.seen.add(id);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- the compaction moment (0.4.0 item 8)

// Whether a history ends in a tool round the model has not answered yet (its last message: the user row of
// tool results). An auto check there comes right after a batch: verify P10 measured a summary request reading
// 0.71-0.75 of its prompt from the cache there and 0.97 after one more reply (the batch is not cached yet), and
// an auto compaction inside a batch writing the batch twice.
export function endsInToolRound(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const m = messages[messages.length - 1];
  return !!m && m.role === 'user' && Array.isArray(m.toolResults) && m.toolResults.length > 0;
}
// The headroom a skip needs: the loop's size (upper estimate) plus one more round must stay this far under the
// model's own window (the engine refuses a request past it; a skip must never push a loop there). Review O-F1: one
// more round (60k) plus the largest output a reply may add before the next check (64k).
export const AFTER_ROUND_HEADROOM = 60000 + 64000;
// Review O-F1: the tool round the check comes after is not in the last request's size yet; its characters count at
// 1.2 per token (an upper bound: dense code and JSON run near 2, so a large result is never under-counted).
export const AFTER_ROUND_CHARS_PER_TOKEN = 1.2;
// The decision for an auto check: skip it once (the compaction comes at the loop's next check, after the model
// answered the batch), or not. `what`: 'cut' (the plugin's stub cut, knob compaction.cutAfterReply) or 'native'
// (the engine's summary, knob compaction.skipAfterToolRound). `skipped`: this loop already skipped once for the
// same reason since its last compaction. `lastCtx`: the loop's last request size (tokens); review O-F1: unknown, no
// skip (a check that comes because the prompt is too long must never be put off: the size is
// max(size, lastCtx + the last row at AFTER_ROUND_CHARS_PER_TOKEN)).
// 0.5.0 (WP3 D3): `firing` is the firing point of the window in force (the engine's own reported point, or
// firingPoint of the window and the percent override). An auto check comes only at a count at or above it, so the
// headroom is judged on max(est, firing): the bound no longer rests on the plugin's estimate, which can under-count.
// Without a window that point is Claude Code's own (967k on a 1M model, 167k on a 200K one) and the wait is inert
// (no-headroom). `firing` missing or not a positive number: the model's own point, the highest (I4).
export function afterRoundSkip({ trigger, on, kind, messages, size, lastCtx, modelWindow, firing, skipped }) {
  if (trigger !== 'auto') return { skip: false, reason: 'not-auto' };
  if (on !== true) return { skip: false, reason: 'knob-off' };
  if (kind === 'teammate') return { skip: false, reason: 'teammate' };
  if (!endsInToolRound(messages)) return { skip: false, reason: 'after-reply' };
  if (skipped) return { skip: false, reason: 'skipped-once' };
  if (!(Number.isFinite(modelWindow) && modelWindow > 0)) return { skip: false, reason: 'window-unknown' };
  if (!(Number.isFinite(lastCtx) && lastCtx > 0)) return { skip: false, reason: 'last-size-unknown' };
  if (!(Number.isFinite(size) && size > 0)) return { skip: false, reason: 'size-unknown' };
  const est = Math.max(size, lastCtx + Math.ceil(historyChars([messages[messages.length - 1]]) / AFTER_ROUND_CHARS_PER_TOKEN));
  const f = Number.isFinite(firing) && firing > 0 ? firing : firingPoint(modelWindow, null);
  if (Math.max(est, f) + AFTER_ROUND_HEADROOM > modelWindow) return { skip: false, reason: 'no-headroom' };
  return { skip: true, reason: 'after-tool-round' };
}

// ---------------------------------------------------------------- per-agent window (`{ skip }`)

// An upper estimate of a loop's size now, in tokens: the larger of its last request's size and its
// history at 2.5 chars per token plus a 20k allowance for the system prompt and tools (so a large result
// that arrived after the last request, or a prompt too long, is never under-counted).
export function sizeNow(lastCtx, totalChars) {
  const est = Math.ceil((Number(totalChars) || 0) / 2.5) + 20000;
  return Math.max(Number.isFinite(lastCtx) && lastCtx > 0 ? lastCtx : 0, est);
}

// Whether to answer an auto trigger with `{ skip }` because this loop's cell wants a higher window than
// the session floor: only on an `auto` trigger, only for a subagent (never the main session, whose cell set
// the floor, nor an agent of unknown kind), never for a teammate (its wake-time check is the engine's
// own costly summary, R2-12), only when the floor in force is the plugin's own value (never above a
// window the user chose), and the loop is at least 20k below its own firing
// point by the upper estimate.
// B7 review F5: also only when the model's own context window is known (`modelWindow`, $.agent.list()
// contextWindowSize) and the size is 33k + 20k below the lower of the cell's window and the model's; never
// when the loop's last request failed (`lastOk` false) or no request ran since the previous skip
// (`sinceSkip` false).
export function windowSkip({ trigger, kind, floor, floorIsOwn, wantWindow, size, modelWindow, lastOk = true, sinceSkip = true, sizeSure = true }) {
  if (trigger !== 'auto') return { skip: false, reason: 'not-auto' };
  if (kind === 'teammate') return { skip: false, reason: 'teammate' };
  // The main session's window is the floor itself (B4: decided from its cell at session.start).
  if (typeof kind !== 'string' || kind === '' || kind.startsWith('main')) return { skip: false, reason: 'main-or-unknown-kind' };
  if (!floorIsOwn) return { skip: false, reason: 'floor-not-own' };
  if (!(Number.isInteger(floor) && Number.isInteger(wantWindow)) || wantWindow <= floor) return { skip: false, reason: 'no-higher-window' };
  if (!(Number.isFinite(modelWindow) && modelWindow > 0)) return { skip: false, reason: 'model-window-unknown' };
  if (lastOk === false) return { skip: false, reason: 'last-request-failed' };
  if (sinceSkip === false) return { skip: false, reason: 'no-request-since-skip' };
  // 0.5.0 round X2: a compaction of this loop clearly below the firing point of the process window (the floor, held to the
  // model's own window) shows that a LOWER limit is in force for it (another plugin's agent, inline JSON, managed settings):
  // it is never held back. Only where the size is sure (`sizeSure`: the loop's last request size is known).
  if (sizeSure !== false && Number.isFinite(size) && size > 0) {
    const floorFiring = Math.min(floor, modelWindow) - STUB.firingOffset;
    if (size < floorFiring - 20000) return { skip: false, reason: 'below-floor-firing', firing: floorFiring };
  }
  const firing = Math.min(wantWindow, modelWindow) - STUB.firingOffset;
  // (a percent override moves the floor's firing point, never the agent's own: it is a user window choice)
  if (!(Number.isFinite(size) && size > 0) || size >= firing - 20000) return { skip: false, reason: 'near-own-window', firing };
  return { skip: true, reason: 'agent-window', firing };
}

// The record kept per loop after a stub answer (state/<session>/<loop>/stub-compact.json): what a resume
// re-stubs and what the SessionStart(compact) rules re-send checks. Ids are capped.
export function stubRecord({ generation, at, stubs, dir, rulesKept, trigger, legacy = false }) {
  // 0.5.0 R1.2: a record without `plugin` is 0.4.6's; its loop keeps 0.4.6 naming.
  return { v: 1, ...(legacy ? {} : { plugin: 'usage-saver' }), generation, at, trigger, dir, rulesKept: !!rulesKept, ids: stubs.slice(0, STUB.maxIds).map((s) => s.toolUseId), count: stubs.length };
}

export function parseStubRecord(text) {
  try {
    const r = JSON.parse(text);
    if (!r || r.v !== 1 || !Array.isArray(r.ids) || !Number.isInteger(r.generation) || typeof r.dir !== 'string') return null;
    const ids = r.ids.filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, STUB.maxIds);
    return { generation: r.generation, at: Number(r.at) || 0, dir: r.dir, rulesKept: r.rulesKept === true, ids, trigger: typeof r.trigger === 'string' ? r.trigger : null, legacy: r.plugin !== 'usage-saver' };
  } catch (e) {
    return null;
  }
}

// Whether a message the stub answer keeps holds the plugin's rules text (its mark): then the rules are
// still in context after the compaction and the SessionStart(compact) re-send is not needed (B2 left).
export function keptMark(out, mark) {
  if (typeof mark !== 'string' || mark === '') return false;
  for (const m of Array.isArray(out) ? out : []) if (m && typeof m.text === 'string' && m.text.includes(mark)) return true;
  return false;
}
