// `ttl.main: auto` (pure): the small record of earlier headless runs and the rule that reads it.
//
// A 5-minute cache costs less to write than a 1-hour one, but it is paid again whenever the next request comes more
// than 5 minutes after the last one. So `auto` takes the 5-minute lifetime only for a headless run that continues a
// batch: the earlier runs of the same folder and model came back to back (each run started soon after the last request
// of the one before, and none of them paused longer than the margin inside). Anything else keeps Claude Code's default.
//
// The record (<data>/state/headless-runs.json) is a JSON array of entries holding numbers, a salted hash of the
// project folder, a clipped model id and a salted hash of the session id: never a path or a text. At most MAX_RUNS entries, at most
// MAX_BYTES bytes, none older than KEEP_MS, none from the future (a clock that stepped back: the entry is dropped).
// Nothing here reads or writes a file: the mod does, bounded. The file is read, merged and written without a lock: two runs
// that end at the same moment can lose one entry (the last writer wins). A lost entry makes `auto` see a shorter or
// spaced chain, which in most cases errs toward the default lifetime (keep), not toward 5m.

export const RUNS_FILE = 'state/headless-runs.json';
export const MAX_RUNS = 32;
export const MAX_BYTES = 8192;
export const KEEP_MS = 3600000;
// 4 minutes: 60 seconds under the 5-minute lifetime, for the start-up of a run and for clock differences
export const GAP_MS = 240000;
export const MIN_CHAIN = 2;
const MAX_LOOPS = 16;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const P_RE = /^[0-9a-f]{16}$/;
const SID_RE = /^[A-Za-z0-9_-]{1,16}$/;
const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,60}$/;

// One entry as the file may hold it, or null. Unknown fields are dropped.
export function cleanEntry(x) {
  if (!isObj(x)) return null;
  if (typeof x.p !== 'string' || !P_RE.test(x.p)) return null;
  if (typeof x.m !== 'string' || !MODEL_RE.test(x.m)) return null;
  if (typeof x.sid !== 'string' || !SID_RE.test(x.sid)) return null;
  if (!num(x.start) || !num(x.lastAt) || !num(x.reqs) || !num(x.maxGapMs)) return null;
  if (x.endAt !== null && x.endAt !== undefined && !num(x.endAt)) return null;
  const ttl = x.ttl === '5m' || x.ttl === '1h' ? x.ttl : null;
  return { p: x.p, m: x.m, sid: x.sid, start: x.start, lastAt: x.lastAt, endAt: x.endAt === undefined ? null : x.endAt, reqs: Math.floor(x.reqs), maxGapMs: x.maxGapMs, ttl, auto: x.auto === true };
}

// The file's text as entries; garbage, a non-array, a file over the size bound: []. Never throws.
export function parseRuns(text) {
  try {
    if (typeof text !== 'string' || text.length > MAX_BYTES) return [];
    const v = JSON.parse(text);
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const x of v.slice(0, MAX_RUNS * 4)) {
      const e = cleanEntry(x);
      if (e) out.push(e);
    }
    return out;
  } catch (err) {
    return [];
  }
}

const endOf = (e) => (e.endAt === null ? e.lastAt : e.endAt);
// An entry from the future (the clock stepped back since it was written): its end or last request more than a minute after `now`.
const FUTURE_MS = 60000;
const fromFuture = (e, now) => e.lastAt - now > FUTURE_MS || endOf(e) - now > FUTURE_MS;

// The file's text for `runs` at time `now`: entries older than KEEP_MS dropped, the newest MAX_RUNS kept, never more than
// MAX_BYTES (the oldest go first).
export function serializeRuns(runs, now) {
  const list = (Array.isArray(runs) ? runs : []).map(cleanEntry).filter((e) => e && now - endOf(e) <= KEEP_MS && !fromFuture(e, now)).sort((a, b) => endOf(b) - endOf(a)).slice(0, MAX_RUNS);
  let text = JSON.stringify(list);
  while (text.length > MAX_BYTES && list.length) {
    list.pop();
    text = JSON.stringify(list);
  }
  return text;
}

// Two lists as one, by session id: for one id the entry with the later end wins (an entry without an end loses to one with).
export function mergeRuns(a, b) {
  const by = new Map();
  for (const e of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const c = cleanEntry(e);
    if (!c) continue;
    const had = by.get(c.sid);
    if (!had || (c.endAt === null ? -1 : c.endAt) >= (had.endAt === null ? -1 : had.endAt)) by.set(c.sid, c);
  }
  return [...by.values()];
}

// The running record of this session (plain data): { start, lastAt, reqs, maxGapMs, ttl, p, m, auto, last }.
export function newRun({ start, p, m, auto = false }) {
  return { start, lastAt: start, reqs: 0, maxGapMs: 0, ttl: null, p, m, auto: auto === true, last: {} };
}

// One request of a loop (`at`: when it started). The gap of a loop is from its previous request's start to this one's;
// `lastAt` and `ttl` follow the main loop only.
export function noteRequest(hl, { loop, at, main, ttl }) {
  if (!isObj(hl) || !num(at)) return hl;
  hl.reqs += 1;
  const key = String(loop || 'main').slice(0, 24);
  const prev = hl.last[key];
  if (prev !== undefined) hl.maxGapMs = Math.max(hl.maxGapMs, Math.max(0, at - prev));
  if (prev !== undefined || Object.keys(hl.last).length < MAX_LOOPS) hl.last[key] = at;
  if (main) {
    hl.lastAt = at;
    if (ttl === '5m' || ttl === '1h') hl.ttl = ttl;
  }
  return hl;
}

// The finished record as the file's entry.
export function entryOf(hl, { sid, endAt }) {
  return cleanEntry({ p: hl.p, m: hl.m, sid, start: hl.start, lastAt: hl.lastAt, endAt, reqs: hl.reqs, maxGapMs: hl.maxGapMs, ttl: hl.ttl, auto: hl.auto });
}

// The pick for a session starting at `now` in folder `p` with model `m`.
//   { pick: '5m' | 'keep', why, chain }
//   why  warm | batch | no-record | spaced | inner-gap | other-model | short-chain
//   chain  how many earlier runs, newest first, ran back to back up to now
export function autoPick({ runs, p, m, now }) {
  const ended = (Array.isArray(runs) ? runs : []).map(cleanEntry).filter((e) => e && e.endAt !== null && now - e.endAt <= KEEP_MS && !fromFuture(e, now));
  const here = ended.filter((e) => e.p === p);
  if (!here.length) return { pick: 'keep', why: 'no-record', chain: 0 };
  const same = here.filter((e) => e.m === m).sort((a, b) => b.endAt - a.endAt);
  if (!same.length) return { pick: 'keep', why: 'other-model', chain: 0 };
  const newest = same[0];
  if (now - newest.lastAt > GAP_MS) return { pick: 'keep', why: 'spaced', chain: 0 };
  let chain = 0;
  let why = 'short-chain';
  for (let i = 0; i < same.length; i++) {
    const r = same[i];
    if (r.maxGapMs > GAP_MS) {
      why = 'inner-gap';
      break;
    }
    chain += 1;
    const older = same[i + 1];
    if (older && r.start - older.lastAt > GAP_MS) {
      why = 'spaced';
      break;
    }
  }
  // a run that is already at 5m and came back soon: continue (one earlier run is enough)
  if (newest.ttl === '5m' && newest.maxGapMs <= GAP_MS) return { pick: '5m', why: 'warm', chain: Math.max(chain, 1) };
  if (chain >= MIN_CHAIN) return { pick: '5m', why: 'batch', chain };
  return { pick: 'keep', why, chain };
}
