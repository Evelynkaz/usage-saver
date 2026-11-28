// Stats v2 accounting: pure functions over normalised requests, agents, events and spawns, used by
// scripts/stats.mjs. Nothing here reads files or prints; every figure is a list-price estimate built from
// the one price table (config stats.pricesPerMTok) and labelled as such by the caller.
//
// Normalised inputs (built by stats.mjs from transcripts, else from the mod's `req` records):
//   request { session, agent ('main' | id), ts (ms), model, in, cr, cw, cw5, cw1, out, think (null when
//             unknown), stop, uses [toolUseRecord + { id? }], resultChars { toolUseId: chars }?, intakeChars?,
//             compact? { trigger, preTokens, postTokens }, countdown? (reminder rows before it), src }
//   agent   { session, agent, kind, agentType, name, model, effort, rules { level, chars, tokensEst,
//             savedOutput, ts } | null }
//   events  the hook and mod event lines (component/action/... as logged), and `saved` entries
//           { session, agent, ts, pathHash, chars, source: 'persisted' } found in transcripts
//   spawns  { session, agent, parent, kind, promptChars, sharedChars, windows, sharedWindows, src }
import { priceFor, costOf, pathHash, savedReadMode, TOOL_CHARS_PER_TOKEN, SUCCESSOR_TOKENS, REFETCH_REQUESTS, TTL_MS, TTL_SLACK_MS } from './telemetry.mjs';
import { modelInfo, normalizeModelId, ctxBand, CTX_BANDS } from './policy.mjs';
import { TOOLSEARCH_OUTPUT_TOKENS } from './diet.mjs';

const key = (session, agent) => `${session || '-'}|${agent || 'main'}`;
const sum = (a, f) => a.reduce((n, x) => n + (Number(f(x)) || 0), 0);
const round = (v, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const tokensOfChars = (c) => (Number(c) || 0) / TOOL_CHARS_PER_TOKEN;
export const ctx = (r) => (r.in || 0) + (r.cr || 0) + (r.cw || 0);

// Requests grouped per agent, each list sorted by time.
export function byAgentRequests(requests) {
  const m = new Map();
  for (const r of requests) {
    const k = key(r.session, r.agent);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  for (const list of m.values()) list.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return m;
}

// Totals of a list of requests with its list-price cost (usd null when any request is unpriced).
export function totalsOf(list, prices) {
  const t = { requests: list.length, in: 0, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 0, think: 0, thinkRequests: 0, usd: 0, unpriced: 0, maxCtx: 0 };
  for (const r of list) {
    for (const k of ['in', 'cr', 'cw', 'cw5', 'cw1', 'out']) t[k] += Number(r[k]) || 0;
    if (typeof r.think === 'number') {
      t.think += r.think;
      t.thinkRequests++;
    }
    t.maxCtx = Math.max(t.maxCtx, ctx(r));
    // WP5 round 6a: each request at the card of its own prompt size (Haiku 5.5 is 5x above 100,000)
    const c = costOf(r, priceFor(r.model, prices, ctx(r)));
    if (c === null) t.unpriced++;
    else t.usd += c;
  }
  t.usd = round(t.usd, 6);
  t.thinkPerReq = t.thinkRequests ? round(t.think / t.thinkRequests, 1) : null;
  t.outPerReq = list.length ? round(t.out / list.length, 1) : null;
  return t;
}

// The cache bucket an agent writes in: '1h' when its writes are mostly one-hour ones, else '5m'.
export function ttlBucket(list) {
  const h = sum(list, (r) => r.cw1);
  const f = sum(list, (r) => r.cw5);
  return h > f ? '1h' : '5m';
}

// The list-price cost of carrying `tokens` that entered an agent's context at `ts`: written once by the
// first later request, then read by every later request up to the agent's next compaction (B5 review F1:
// a compaction removes it; a text sent again after it is its own carry). `compact` marks the first request
// after a compaction. Returns { usd, later }.
// B3 review F13: a tool result (spill, fold, outline, a read-back) is cut at a compaction from the first later
// request on (`cutFrom` 0: a compaction right after it removed it before any request carried it); a rules text
// keeps 1 (it is re-sent after the compaction, and its first request is the one that wrote it).
export function carry(list, ts, tokens, prices, cutFrom = 1) {
  const all = list.filter((r) => (r.ts || 0) > (ts || 0));
  const cut = all.findIndex((r, i) => i >= cutFrom && r.compact);
  const later = cut >= 0 ? all.slice(0, cut) : all;
  if (!later.length || !(tokens > 0)) return { usd: 0, later: later.length };
  // WP5 round 6a: the write at the card of the first later request's prompt, each later read at the card of its own
  const p = priceFor(later[0].model, prices, ctx(later[0]));
  if (!p) return { usd: null, later: later.length };
  // (reads at the first card's rate are counted as `same x rate`, so a loop on one card gives today's figure to the bit)
  let same = 0;
  let other = 0;
  for (let i = 1; i < later.length; i++) {
    const q = priceFor(later[i].model, prices, ctx(later[i]));
    if (!q) return { usd: null, later: later.length };
    if (q.cacheRead === p.cacheRead) same++;
    else other += q.cacheRead;
  }
  const write = ttlBucket(list) === '1h' ? p.cacheWrite1h : p.cacheWrite5m;
  return { usd: (tokens * (write + p.cacheRead * same + other)) / 1e6, later: later.length };
}

// The agent facts used for grouping: cell (family, class, kind, effort), model and rule level.
export function agentFacts(a, list, models) {
  const counts = {};
  for (const r of list) if (r.model) counts[r.model] = (counts[r.model] || 0) + 1;
  const model = (a && a.model) || Object.entries(counts).sort((x, y) => y[1] - x[1]).map((x) => x[0])[0] || null;
  const info = modelInfo(model, models);
  // The effort its requests carried (as sent) wins over the spawn-time guess (the parent's, PLAN K7).
  const effort = (list.find((r) => typeof r.effort === 'string') || {}).effort || (a && a.effort) || null;
  const kind = (a && a.kind) || (list.find((r) => r.kind) || {}).kind || null;
  const level = a && a.rules ? a.rules.level || 'custom' : 'none';
  // the name a report shows is the normalised id (the one the counterfactual and `profile` print): a cloud resource name carries an
  // account identifier; the lookups above and the prices keep using the id as it came
  return { model: normalizeModelId(model), family: info.family || 'unknown', class: info.class, kind: kind || 'unknown', effort: effort || 'unknown', level, savedOutputLine: !!(a && a.rules && a.rules.savedOutput) };
}

// ---------------------------------------------------------------- levers: net accounting

// Read-backs of a saved file by an agent after `ts`: uses whose pathHash matches, with their mode and the
// chars that came back (they enter the context after the request that asked, so they are carried from
// the next request on) (from the transcript's tool result, else estimated: whole = the file's chars,
// ranged or searched = at most 4,000 chars).
// B3 review F7: each read-back is a request of its own the agent would not have made: the context at that
// time read again (cache-read price) plus that request's output.
export function readBackTrip(x, prices) {
  const r = x && x.req;
  if (!r) return 0;
  const p = priceFor(r.model, prices, ctx(r));
  if (!p) return 0;
  return (ctx(r) * p.cacheRead + (Number(r.out) || 0) * p.output) / 1e6;
}

// 0.4.6 item 4b(1): `until` (the next saved event of the same file and agent, see savedOwners): a read-back
// belongs to the latest saved event before it only, so a file outlined twice, or a spill file that was outlined,
// counts each read once (the long-session replay: the analysts' join counted fewer than the per-event count without it).
function readBacks(list, ts, hash, fileChars, until = Infinity) {
  const out = [];
  for (const r of list) {
    if ((r.ts || 0) <= (ts || 0)) continue;
    if ((r.ts || 0) >= until) continue;
    for (const u of r.uses || []) {
      const mode = savedReadMode(u) || (u.tool === 'Read' && u.pathHash ? (u.ranged ? 'ranged' : 'whole') : null);
      const h = u.saved ? u.saved.pathHash : u.pathHash;
      if (!mode || h !== hash) continue;
      const known = u.id && r.resultChars && typeof r.resultChars[u.id] === 'number';
      const chars = known ? r.resultChars[u.id] : mode === 'whole' ? Number(fileChars) || 0 : Math.min(Number(fileChars) || 0, 4000);
      out.push({ mode, chars, estimated: !known, ts: r.ts, list, req: r });
    }
  }
  return out;
}

const LEVERS = ['rules', 'spill', 'fold', 'enrich-persisted', 'outline', 'guard', 'switches', 'diet'];

// 0.4.6 fix 1 (review RS F1): each counted read-back as [the asking request's time (ms), the characters that came
// back]: the counterfactual takes them out of the no-plugin world (where the content is in context once, as the
// result the plugin kept out, and no read-back happens).
const readBackAt = (rb) => rb.map((x) => [typeof x.ts === 'number' ? x.ts : Date.parse(x.ts) || 0, Number(x.chars) || 0]);

// 0.4.6 item 4b(1): a salt per session (a string, or a function of the session id): every producer of a
// session salts with its own data folder's salt, and two installs (an inline --plugin-dir folder and the
// marketplace one) have two salts.
export const saltFn = (salt) => (typeof salt === 'function' ? salt : () => (typeof salt === 'string' ? salt : ''));

const SAVED_KEYS = new Set(['spill:spill', 'spill:fold', 'spill:enrich-persisted', 'outline:outline']);
const evTs = (ev) => (typeof ev.ts === 'number' ? ev.ts : Date.parse(ev.ts) || 0);

// The saved events (spill, fold, outline) per session, agent and file hash, in time order, and for each event the
// time of the next one of the same file and agent (Infinity for the last): the read-backs between them are its own.
export function savedOwners(events, salt = '') {
  const sf = saltFn(salt);
  const by = new Map();
  for (const ev of events) {
    if (!SAVED_KEYS.has(`${ev.component}:${ev.action}`)) continue;
    const h = ev.pathHash || pathHash(ev.file, sf(ev.session));
    if (!h) continue;
    const k = `${key(ev.session, ev.agent || 'main')}|${h}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(ev);
  }
  const until = new Map();
  for (const list of by.values()) {
    const sorted = list.map((ev, i) => ({ ev, i, ts: evTs(ev) })).sort((a, b) => a.ts - b.ts || a.i - b.i);
    sorted.forEach((x, j) => until.set(x.ev, j + 1 < sorted.length ? sorted[j + 1].ts : Infinity));
  }
  return until;
}

// B6 tool-pool diet, one row per loop from its `prefix/diet` event: S = the prefix tokens the diet kept out
// (estSavedTokens), in every request of the loop. An agent's first request writes its whole prefix (no shared
// prefix; measured), so S is saved at the write price once, then at the read price by every later request,
// and again at each compaction (the prefix is written again). A main session whose tools the plugin deferred
// loses the global shared-prefix hit on its first request: that difference is the counter-cost
// ((crA - crBase) x read + (crBase - S - crA) x write, crBase = the measured shared prefix of its kind, crA =
// what the first request did read), and its later requests save S at the read price. Each tool the plugin
// deferred and the loop then used costs one ToolSearch round trip: the context of the request that searched
// read again, plus its output. Net = saved - counter.
export function dietRow(ev, list, prices) {
  const S = Math.max(0, Number(ev.estSavedTokens) || 0);
  const deferred = ev.pool && Array.isArray(ev.pool.deferred) ? ev.pool.deferred : [];
  const row = { lever: 'diet', session: ev.session, agent: ev.agent || 'main', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: S, usdSaved: 0, readBacks: 0, usdCounter: 0, roundTrips: 0 };
  if (!list.length) return row;
  // ToolSearch round trips for the tools the plugin deferred: the request that searched (the nearest one at or before the first
  // use of the tool). Counted first: a row whose dollars are n/a below still says how many there were.
  const counted = new Set();
  for (const tool of deferred) {
    const i = list.findIndex((x) => (x.uses || []).some((u) => u.tool === tool));
    if (i < 0) continue;
    for (let j = i; j >= 0; j--) {
      if (!(list[j].uses || []).some((u) => u.tool === 'ToolSearch')) continue;
      counted.add(j);
      break;
    }
  }
  row.roundTrips = counted.size;
  // WP5 round 6a: each request at the card of its own prompt size: the first request writes S at its write price,
  // each later one reads it at its own read price, each compaction writes it again (w_i - r_i); a card missing for
  // any request leaves the figure unpriced. Requests on the first card's rates are counted `same x rate` so a loop on
  // one card gives today's figure to the bit.
  const cards = list.map((x) => priceFor(x.model || list[0].model, prices, ctx(x)));
  if (cards.some((c) => !c)) return { ...row, usdSaved: null, usdCounter: null };
  const p = cards[0];
  const bucket1h = ttlBucket(list) === '1h';
  const wOf = (c) => (bucket1h ? c.cacheWrite1h : c.cacheWrite5m);
  const w = wOf(p);
  const r = p.cacheRead;
  let same = 0;
  let other = 0;
  let compSame = 0;
  let compOther = 0;
  for (let i = 1; i < list.length; i++) {
    const c = cards[i];
    if (c.cacheRead === r) same++;
    else other += c.cacheRead;
    if (!list[i].compact) continue;
    if (c.cacheRead === r && wOf(c) === w) compSame++;
    else compOther += wOf(c) - c.cacheRead;
  }
  let saved;
  let counter = 0;
  if (ev.loop === 'main' && Number(ev.sharedPrefixBase) > 0 && deferred.length) {
    const crBase = Number(ev.sharedPrefixBase);
    const crA = Number(list[0].cr) || 0;
    // The first request read more than the shared base: the run hit a cache an earlier run wrote (its own predecessor's
    // whole prefix), so what the deferral changed cannot be told: the measured difference stays, the dollars are n/a.
    if (crA > crBase) return { ...row, usdSaved: null, usdCounter: null, readOverBase: crA - crBase };
    // The counter-cost is never negative: a lever is not credited with a cache hit it did not cause.
    counter += Math.max(0, ((crA - crBase) * r + (crBase - S - crA) * w) / 1e6);
    saved = (S * r * same + S * other + compSame * S * (w - r) + S * compOther) / 1e6;
  } else saved = (S * (w + r * same + other) + compSame * S * (w - r) + S * compOther) / 1e6;
  // each round trip: the context of the request that searched read again, plus its output
  for (const j of counted) counter += (ctx(list[j]) * cards[j].cacheRead + TOOLSEARCH_OUTPUT_TOKENS * cards[j].output) / 1e6;
  row.usdSaved = saved;
  row.usdCounter = counter;
  return row;
}

// One row per lever action, priced: tokens the plugin added (rules text, a larger preview), tokens it kept
// out of the context (spill, outline), the counter-cost it can see (read-backs of the spill, reads of the
// outlined file), net = saved - added - counter. Rows carry the agent, so callers group them by agent,
// cell or model.
export function leverRows({ requests, agents, events, prices, salt = '' }) {
  const per = byAgentRequests(requests);
  const rows = [];
  const sf = saltFn(salt);
  const owners = savedOwners(events, sf);
  const listOf = (ev) => per.get(key(ev.session, ev.agent || 'main')) || [];
  const tsOf = (ev) => (typeof ev.ts === 'number' ? ev.ts : Date.parse(ev.ts) || 0);
  void agents;
  for (const ev of events) {
    const k = `${ev.component}:${ev.action}`;
    const list = listOf(ev);
    const ts = tsOf(ev);
    if (k === 'rules:injected' || k === 'inject:rules') {
      // Each text sent (first text, add-on, re-send after a compaction) is carried from where it landed.
      const tokens = Number(ev.tokensEst) || Math.ceil((Number(ev.chars) || 0) / 3);
      const c = carry(list, ts, tokens, prices);
      rows.push({ lever: 'rules', session: ev.session, agent: ev.agent || 'main', events: 1, tokensAdded: tokens, usdAdded: c.usd, tokensKeptOut: 0, usdSaved: 0, readBacks: 0, usdCounter: 0 });
    } else if (k === 'spill:spill' || k === 'spill:fold') {
      // B3: `spill:fold` is a noise fold (nothing cut but noise; the original in the file), priced the same way.
      const kept = tokensOfChars(ev.savedChars);
      const s = carry(list, ts, kept, prices, 0);
      const rb = readBacks(list, ts, ev.pathHash || pathHash(ev.file, sf(ev.session)), ev.chars, owners.has(ev) ? owners.get(ev) : Infinity);
      let counter = 0;
      let trips = 0;
      for (const x of rb) {
        const c = carry(list, x.ts, tokensOfChars(x.chars), prices, 0);
        const trip = readBackTrip(x, prices);
        trips += trip;
        counter += (c.usd || 0) + trip;
      }
      rows.push({ lever: k === 'spill:fold' ? 'fold' : 'spill', session: ev.session, agent: ev.agent || 'main', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: kept, usdSaved: s.usd, readBacks: rb.length, readBackChars: sum(rb, (x) => x.chars), readBackAt: readBackAt(rb), estimated: rb.some((x) => x.estimated), usdCounter: counter, usdTrips: trips });
    } else if (k === 'spill:enrich-persisted') {
      const delta = tokensOfChars((Number(ev.summaryChars) || 0) - (Number(ev.previewChars) || 0));
      const c = carry(list, ts, Math.abs(delta), prices, 0);
      // 0.4.6 item 4b(1): reads of the saved file after it, counted as for a spill; they are a counter-cost only
      // when the summary kept more out than Claude Code's preview did.
      const rb = readBacks(list, ts, ev.pathHash || pathHash(ev.file, sf(ev.session)), ev.chars, owners.has(ev) ? owners.get(ev) : Infinity);
      let counter = 0;
      let trips = 0;
      if (delta < 0) {
        for (const x of rb) {
          const trip = readBackTrip(x, prices);
          trips += trip;
          counter += (carry(list, x.ts, tokensOfChars(x.chars), prices, 0).usd || 0) + trip;
        }
      }
      rows.push({ lever: 'enrich-persisted', session: ev.session, agent: ev.agent || 'main', events: 1, tokensAdded: delta > 0 ? delta : 0, usdAdded: delta > 0 ? c.usd : 0, tokensKeptOut: delta < 0 ? -delta : 0, usdSaved: delta < 0 ? c.usd : 0, readBacks: rb.length, readBackChars: sum(rb, (x) => x.chars), readBackAt: delta < 0 ? readBackAt(rb) : [], estimated: rb.some((x) => x.estimated), usdCounter: counter, usdTrips: trips });
    } else if (k === 'outline:outline') {
      // B3: the mod's head + outline names what it kept out (`savedChars`: the file less the head and the
      // outline); a hook refusal (0.2.x) kept out the file less the outline.
      const kept = tokensOfChars(Number.isFinite(Number(ev.savedChars)) && ev.savedChars !== null && ev.savedChars !== undefined ? Math.max(0, Number(ev.savedChars)) : Math.max(0, (Number(ev.chars) || 0) - (Number(ev.outlineChars) || 0)));
      const s = carry(list, ts, kept, prices, 0);
      const rb = readBacks(list, ts, ev.pathHash || pathHash(ev.file, sf(ev.session)), ev.chars, owners.has(ev) ? owners.get(ev) : Infinity);
      let counter = 0;
      let trips = 0;
      for (const x of rb) {
        const trip = readBackTrip(x, prices);
        trips += trip;
        counter += (carry(list, x.ts, tokensOfChars(x.chars), prices, 0).usd || 0) + trip;
      }
      rows.push({ lever: 'outline', session: ev.session, agent: ev.agent || 'main', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: kept, usdSaved: s.usd, readBacks: rb.length, readBackChars: sum(rb, (x) => x.chars), readBackAt: readBackAt(rb), estimated: rb.some((x) => x.estimated), usdCounter: counter, usdTrips: trips });
    } else if (k === 'guard:deny') {
      rows.push({ lever: 'guard', session: ev.session, agent: ev.agent || 'main', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: 0, usdSaved: 0, readBacks: 0, usdCounter: 0 });
    } else if (k === 'prefix:diet') {
      rows.push(dietRow(ev, list, prices));
    } else if (k === 'lifecycle:applied') {
      rows.push({ lever: 'switches', session: ev.session, agent: 'main', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: 0, usdSaved: 0, readBacks: 0, usdCounter: 0, switches: ev.switches || null });
    }
  }
  for (const r of rows) r.usdNet = r.usdSaved === null || r.usdAdded === null ? null : (r.usdSaved || 0) - (r.usdAdded || 0) - (r.usdCounter || 0);
  return rows;
}

// Lever rows summed under `groupKey(row)`.
export function sumLevers(rows, groupKey) {
  const m = new Map();
  for (const r of rows) {
    const g = groupKey(r);
    const k = JSON.stringify(g);
    if (!m.has(k)) m.set(k, { ...g, events: 0, tokensAdded: 0, usdAdded: 0, tokensKeptOut: 0, usdSaved: 0, readBacks: 0, roundTrips: 0, usdCounter: 0, usdNet: 0, unpriced: 0 });
    const t = m.get(k);
    for (const f of ['events', 'tokensAdded', 'tokensKeptOut', 'readBacks', 'roundTrips']) t[f] += Number(r[f]) || 0;
    // `unpriced` counts only rows with no price; a priced row whose dollars cannot be told (it read a cache an earlier run wrote)
    // is counted in `unclear` alone.
    if (Number(r.readOverBase) > 0) {
      t.unclear = (t.unclear || 0) + 1;
      t.readOverBase = (t.readOverBase || 0) + Number(r.readOverBase);
    } else if (r.usdNet === null) t.unpriced++;
    for (const f of ['usdAdded', 'usdSaved', 'usdCounter', 'usdNet']) t[f] += Number(r[f]) || 0;
  }
  // A group in which every event is unpriced or cannot be told has no dollar figure: null in all four (never 0). Tokens are still counted.
  return [...m.values()].map((t) => {
    const none = t.unpriced + (t.unclear || 0) > 0 && t.unpriced + (t.unclear || 0) === t.events;
    return { ...t, tokensAdded: Math.round(t.tokensAdded), tokensKeptOut: Math.round(t.tokensKeptOut), usdAdded: none ? null : round(t.usdAdded, 6), usdSaved: none ? null : round(t.usdSaved, 6), usdCounter: none ? null : round(t.usdCounter, 6), usdNet: none ? null : round(t.usdNet, 6) };
  });
}

// ---------------------------------------------------------------- grouping helpers

export function group(items, keyFn, valueFn) {
  const m = new Map();
  for (const it of items) {
    const g = keyFn(it);
    const k = JSON.stringify(g);
    if (!m.has(k)) m.set(k, { key: g, items: [] });
    m.get(k).items.push(it);
  }
  return [...m.values()].map((x) => ({ ...x.key, ...valueFn(x.items) }));
}

// ---------------------------------------------------------------- G7

// (a) Reads of saved output (spill files, Claude Code's saved tool results): whole vs ranged vs searched,
// per agent; callers group by cell and rule level. (b) Repeated whole-file Writes of one path per agent.
export function g7PerAgent(list) {
  const read = { whole: 0, ranged: 0, search: 0 };
  const writes = new Map();
  for (const r of list) {
    for (const u of r.uses || []) {
      const mode = savedReadMode(u);
      if (mode && read[mode] !== undefined) read[mode]++;
      if (u.tool === 'Write' && u.pathHash) {
        if (!writes.has(u.pathHash)) writes.set(u.pathHash, []);
        writes.get(u.pathHash).push(Number(u.chars) || 0);
      }
    }
  }
  let repeats = 0;
  let repeatChars = 0;
  let repeatedPaths = 0;
  for (const w of writes.values()) {
    if (w.length < 2) continue;
    repeatedPaths++;
    repeats += w.length - 1;
    repeatChars += sum(w.slice(1), (x) => x);
  }
  return { read, writes: { paths: writes.size, repeatedPaths, repeats, repeatChars } };
}

// Spill read-back share: of the saved files an agent got (plugin spills, enriched or plain saved tool
// results), how many it read back at least once, and how.
export function spillShare({ requests, events, salt = '' }) {
  const per = byAgentRequests(requests);
  const saved = [];
  const sf = saltFn(salt);
  for (const ev of events) {
    const k = `${ev.component}:${ev.action}`;
    if (k === 'spill:spill' || k === 'spill:fold' || k === 'spill:enrich-persisted' || k === 'saved:persisted') {
      const h = ev.pathHash || pathHash(ev.file, sf(ev.session));
      if (!h) continue;
      saved.push({ session: ev.session, agent: ev.agent || 'main', ts: typeof ev.ts === 'number' ? ev.ts : Date.parse(ev.ts) || 0, hash: h, kind: k === 'spill:spill' || k === 'spill:fold' ? 'spill' : 'persisted' });
    }
  }
  const seen = new Set();
  let back = 0;
  const modes = { whole: 0, ranged: 0, search: 0 };
  const byKind = { spill: { saved: 0, readBack: 0 }, persisted: { saved: 0, readBack: 0 } };
  for (const s of saved) {
    const id = `${s.session}|${s.agent}|${s.hash}`;
    if (seen.has(id)) continue;
    seen.add(id);
    byKind[s.kind].saved++;
    const list = per.get(key(s.session, s.agent)) || [];
    const rb = [];
    for (const r of list) {
      if ((r.ts || 0) < s.ts) continue;
      for (const u of r.uses || []) {
        const mode = savedReadMode(u);
        const h = u.saved ? u.saved.pathHash : u.pathHash;
        if (mode && h === s.hash) rb.push(mode);
      }
    }
    if (rb.length) {
      back++;
      byKind[s.kind].readBack++;
      for (const m of rb) if (modes[m] !== undefined) modes[m]++;
    }
  }
  return { saved: seen.size, readBack: back, share: seen.size ? round(back / seen.size, 3) : null, modes, byKind };
}

// (c) Chars shared between spawn prompts of a session (from the spawn records or the transcript's Agent
// calls, windows hashed the same way).
export function spawnShare(spawns) {
  const promptChars = sum(spawns, (s) => s.promptChars);
  const sharedChars = sum(spawns, (s) => s.sharedChars);
  return { spawns: spawns.length, promptChars, sharedChars, share: promptChars ? round(sharedChars / promptChars, 3) : null };
}

// ---------------------------------------------------------------- lifecycle counters (PLAN §7 S2/S6, §6.5)

// Cache lapses: a request whose loop's previous request started more than its TTL (+60 s) earlier and that
// read less than half of the previous context back. A lapse after the previous turn ended (stop end_turn)
// is a lapsed WAKE (the agent was idle and was woken). Cost: the re-written tokens at (write - read)
// price, the extra over a cache hit; beside it the cost of a successor started from a handoff (80k written).
export function lapses(list, prices) {
  const ttl = ttlBucket(list);
  const ttlMs = TTL_MS[ttl];
  const out = [];
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1];
    const r = list[i];
    const gap = (r.ts || 0) - (prev.ts || 0);
    const pctx = ctx(prev);
    if (!(pctx > 0) || gap <= ttlMs + TTL_SLACK_MS || (r.cr || 0) >= 0.5 * pctx) continue;
    // WP5 round 6a: the re-write at the card of the request's own prompt; the successor at the card of its 80k handoff
    const p = priceFor(r.model, prices, ctx(r));
    const sp = priceFor(r.model, prices, SUCCESSOR_TOKENS);
    const write = p ? (ttl === '1h' ? p.cacheWrite1h : p.cacheWrite5m) : null;
    out.push({
      ts: r.ts,
      gapMs: gap,
      ctx: pctx,
      wake: prev.stop === 'end_turn',
      rewritten: r.cw || 0,
      usd: p ? ((r.cw || 0) * (write - p.cacheRead)) / 1e6 : null,
      successorUsd: sp ? (SUCCESSOR_TOKENS * (ttl === '1h' ? sp.cacheWrite1h : sp.cacheWrite5m)) / 1e6 : null,
    });
  }
  return out;
}

// B9 (PLAN K8, §8 D.2; a probe run): one loop's requests (time order) re-priced as if every cache entry
// lived 5 minutes, and as if it lived 1 hour. A request whose start is within the TTL of the previous one reads
// the previous context and writes the rest; past the TTL it writes everything again. Input and output are the
// same under both and left out. An estimate: request times are starts (records) or row times (transcripts).
export function ttlReplay(list, prices) {
  const out = { '5m': 0, '1h': 0, misses: { '5m': 0, '1h': 0 }, requests: 0, unpriced: 0 };
  let prevCtx = 0;
  let prevTs = null;
  for (const r of list) {
    const c = ctx(r);
    const p = priceFor(r.model, prices, c);
    if (!p) {
      out.unpriced++;
    } else {
      out.requests++;
      for (const T of ['5m', '1h']) {
        const write = T === '1h' ? p.cacheWrite1h : p.cacheWrite5m;
        const warm = prevTs !== null && typeof r.ts === 'number' && r.ts - prevTs <= TTL_MS[T];
        const prefix = warm ? Math.min(prevCtx, c) : 0;
        out[T] += (prefix * p.cacheRead + (c - prefix) * write) / 1e6;
        if (prevTs !== null && !warm) out.misses[T]++;
      }
    }
    prevCtx = c;
    prevTs = typeof r.ts === 'number' ? r.ts : prevTs;
  }
  return out;
}

// B9 counters (PLAN §7 S2): the advice the mod gave and what followed, from its `advice/*` events.
// B9b / B9c (PLAN §6.5 "is keep-alive worth its pings?"): pings (cost, the share of the context they read, output
// tokens), how each idle period with pings ended (bridged: the re-write avoided), why pinging stopped, the net;
// the cold cut's arming, answers and window restores. From the mod's events (written under every profile).
export function keepaliveCounters(events) {
  const ev = events.filter((e) => e && e.component === 'keepalive');
  const pings = ev.filter((e) => e.action === 'ping');
  const settled = ev.filter((e) => e.action === 'settled');
  // Fix round 5: a missing dollar is never 0. Only pings whose `usd` is a number add to the ping dollars; a settled
  // period is priced only when its pingUsd AND avoidUsd are numbers, and only those give periods / outcomes / avoided / net.
  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const pricedPings = pings.filter((p) => isNum(p.usd));
  const pricedSet = settled.filter((s) => isNum(s.pingUsd) && isNum(s.avoidUsd));
  const byOutcome = {};
  for (const e of pricedSet) byOutcome[e.outcome || 'unknown'] = (byOutcome[e.outcome || 'unknown'] || 0) + 1;
  const stops = {};
  for (const e of ev.filter((x) => x.action === 'stop')) stops[e.reason || 'unknown'] = (stops[e.reason || 'unknown'] || 0) + 1;
  const measured = pings.filter((p) => typeof p.out === 'number');
  const shares = pings.filter((p) => typeof p.share === 'number');
  // Fix round 5b (N1): a ping is unpriced only when it ran on the price bound or came back with usage but no dollar; one
  // that errored or timed out (no usage) is neither priced nor unpriced (a known model's failed ping is not "on the bound").
  const unpricedPings = pings.filter((p) => !isNum(p.usd) && (p.priceSource === 'bound' || (p.usd === null && (p.outcome === 'answered' || p.outcome === 'empty-reply')))).length;
  const pingUsd = pricedPings.length ? round(sum(pricedPings, (p) => p.usd), 6) : unpricedPings > 0 ? null : 0;
  const avoidUsd = pricedSet.length ? round(sum(pricedSet, (s) => s.avoidUsd), 6) : null;
  return {
    pings: pings.length,
    answered: pings.filter((p) => p.outcome === 'answered').length,
    renewed: pings.filter((p) => p.renewed === true).length,
    effortDiffers: pings.filter((p) => p.sameEffort === false).length,
    pingUsd,
    outMean: measured.length ? round(sum(measured, (p) => p.out) / measured.length, 1) : null,
    shareMean: shares.length ? round(sum(shares, (p) => p.share) / shares.length, 3) : null,
    unpricedPings,
    periods: pricedSet.length,
    unpriced: settled.length - pricedSet.length,
    byOutcome,
    avoidUsd,
    // Fix round 5b (N3): the settles' own figures (a settle's pings may lie outside the selection).
    netUsd: pricedSet.length ? round(sum(pricedSet, (s) => (isNum(s.netUsd) ? s.netUsd : s.avoidUsd - s.pingUsd)), 6) : null,
    stops,
  };
}
export function coldCutCounters(events) {
  const ev = events.filter((e) => e && e.component === 'compaction');
  const n = (a) => ev.filter((e) => e.action === a).length;
  const cuts = ev.filter((e) => e.action === 'cold-stub' && typeof e.freedShare === 'number');
  const skips = {};
  for (const e of ev.filter((x) => x.action === 'cold-skip' && x.reason !== 'other-loop' && x.reason !== 'precompute')) skips[e.reason || 'unknown'] = (skips[e.reason || 'unknown'] || 0) + 1;
  const notArmed = {};
  for (const e of ev.filter((x) => x.action === 'cold-not-armed')) notArmed[e.reason || 'unknown'] = (notArmed[e.reason || 'unknown'] || 0) + 1;
  return {
    armed: n('cold-armed'),
    cut: n('cold-stub'),
    freedShareMean: cuts.length ? round(sum(cuts, (e) => e.freedShare) / cuts.length, 3) : null,
    freedTokens: sum(cuts, (e) => (typeof e.freedTokens === 'number' ? e.freedTokens : 0)),
    notTaken: skips,
    notArmed,
    otherLoopsSkipped: ev.filter((x) => x.action === 'cold-skip' && x.reason === 'other-loop').length,
    restored: n('cold-restored'),
    restoreFailed: ev.filter((x) => x.action === 'cold-restored' && x.ok === false).length,
  };
}

export function adviceCounters(events) {
  const ev = events.filter((e) => e && e.component === 'advice');
  const n = (a) => ev.filter((e) => e.action === a).length;
  const byFollow = {};
  for (const e of ev.filter((x) => x.action === 'refuse-followup' && typeof x.followed === 'string')) byFollow[e.followed] = (byFollow[e.followed] || 0) + 1;
  // the mod also logs the user's own returns in the main conversation (agent null); a wake is an idle agent loop's
  const lapsed = ev.filter((e) => e.action === 'lapsed-wake' && e.agent !== null && e.agent !== '' && e.agent !== 'main');
  return {
    staleWake: n('stale-wake'),
    refused: n('refused'),
    repeatPassed: n('repeat-passed'),
    followups: byFollow,
    notes: n('note'),
    notesQueued: ev.filter((e) => e.action === 'note' && e.delivered === 'queued').length,
    beforeLapse: n('before-lapse'),
    rotate: n('rotate'),
    spawnSize: n('spawn-size'),
    handoffDeclared: n('handoff-declared'),
    handoffCommand: n('handoff-command'),
    lapsedWakes: lapsed.length,
    lapsedWakeUsd: lapsed.reduce((s, e) => s + (typeof e.wakeUsd === 'number' ? e.wakeUsd : 0), 0),
    lapsedAdvised: lapsed.filter((e) => e.advised).length,
  };
}

// Context bands of requests, and the share above 400k (PLAN §7 S2 counters).
export function ctxBands(list) {
  const bands = Object.fromEntries(CTX_BANDS.map((b) => [b.id, 0]));
  for (const r of list) {
    const b = ctxBand(ctx(r));
    if (b) bands[b]++;
  }
  return bands;
}

// Tool-result tokens that arrived in the REFETCH_REQUESTS requests after a fresh start (the agent's first
// requests) and after each compaction (PLAN §6.5 / §8 G: baseline 20k mean). Transcript sources only.
export function refetch(list) {
  const known = list.some((r) => typeof r.intakeChars === 'number');
  if (!known) return null;
  const window = (from) => tokensOfChars(sum(list.slice(from, from + REFETCH_REQUESTS), (r) => r.intakeChars));
  const compactions = [];
  list.forEach((r, i) => {
    if (r.compact) compactions.push({ trigger: r.compact.trigger || null, preTokens: r.compact.preTokens ?? null, postTokens: r.compact.postTokens ?? ctx(r), refetchTokens: Math.round(window(i)) });
  });
  return { freshStart: Math.round(window(0)), compactions };
}

// ---------------------------------------------------------------- compactions (0.4.6 item 4b(2))

// The plugin's stub answers (its compaction events) matched to the boundaries of the transcripts: each event
// to the first boundary of its loop at or after it (5 s slack for the clocks, within 5 min).
const STUB_ACTIONS = new Set(['stub', 'restub', 'cold-stub']);
const MATCH_SLACK_MS = 5000;
const MATCH_WINDOW_MS = 300000;
// A native summary request runs for seconds; a stub answer is local (the long-session replay: stubs under 1 s, natives 9-80 s).
export const NATIVE_DURATION_MS = 5000;

// One row per compaction (a transcript boundary, attached to the first request after it): its type (stub, re-stub
// = a stub of a loop stubbed before or a resume's re-stub, native, or unknown when neither the plugin's events nor
// the boundary tell), the context before, the rewrite (cache write tokens of the first request after) and its
// list price, the context after. Usage numbers and event fields only.
export function compactionBlock({ requests, events, prices }) {
  const per = byAgentRequests(requests);
  const stubEvents = new Map();
  const logged = new Set();
  for (const ev of events) {
    if (ev.component !== 'compaction' || typeof ev.action !== 'string') continue;
    logged.add(ev.session || '-');
    if (!STUB_ACTIONS.has(ev.action)) continue;
    const k = key(ev.session, ev.agent || 'main');
    if (!stubEvents.has(k)) stubEvents.set(k, []);
    stubEvents.get(k).push({ ts: evTs(ev), ev, used: false });
  }
  const list = [];
  for (const [k, reqs] of per) {
    const evs = (stubEvents.get(k) || []).sort((a, b) => a.ts - b.ts);
    let stubsSeen = 0;
    for (let i = 0; i < reqs.length; i++) {
      const r = reqs[i];
      if (!r.compact) continue;
      const bts = Number.isFinite(r.compact.ts) && r.compact.ts > 0 ? r.compact.ts : r.ts;
      const m = evs.find((x) => !x.used && x.ts <= bts + MATCH_SLACK_MS && bts - x.ts <= MATCH_WINDOW_MS);
      let type;
      if (m) {
        m.used = true;
        type = m.ev.action === 'restub' || Number(m.ev.generation) > 1 || stubsSeen > 0 ? 're-stub' : 'stub';
        stubsSeen++;
      } else if (Number(r.compact.durationMs) > NATIVE_DURATION_MS || r.compact.precomputed === true || r.compact.summaryRow === true || logged.has(r.session || '-')) type = 'native';
      else type = 'unknown';
      const p = priceFor(r.model, prices, ctx(r));
      const cw = Number(r.cw) || 0;
      const cw5 = Number(r.cw5) || 0;
      const cw1 = Number(r.cw1) || 0;
      const rest = Math.max(0, cw - cw5 - cw1);
      const usd = p ? (cw5 * p.cacheWrite5m + cw1 * p.cacheWrite1h + rest * (cw1 >= cw5 && cw1 > 0 ? p.cacheWrite1h : p.cacheWrite5m)) / 1e6 : null;
      const prev = i > 0 ? reqs[i - 1] : null;
      list.push({ session: r.session, agent: r.agent || 'main', ts: bts, reqTs: r.ts, type, trigger: r.compact.trigger || null, preTokens: Number.isFinite(r.compact.preTokens) ? r.compact.preTokens : null, ctxBefore: prev ? ctx(prev) : null, rewrite: cw, usd: round(usd, 6), ctxAfter: ctx(r), crAfter: Number(r.cr) || 0 });
    }
  }
  list.sort((a, b) => a.ts - b.ts);
  const byType = {};
  for (const x of list) {
    const t = (byType[x.type] = byType[x.type] || { n: 0, rewrite: 0, usd: 0, ctxAfter: 0, unpriced: 0 });
    t.n++;
    t.rewrite += x.rewrite;
    if (x.usd === null) t.unpriced++;
    else t.usd += x.usd;
    t.ctxAfter += x.ctxAfter;
  }
  for (const t of Object.values(byType)) {
    t.usd = round(t.usd, 6);
    t.ctxAfterMean = Math.round(t.ctxAfter / t.n);
    delete t.ctxAfter;
  }
  return { list, byType };
}

// ---------------------------------------------------------------- the whole model

export function buildModel({ requests, agents, events, spawns, prices, models, salt = '' }) {
  const per = byAgentRequests(requests);
  // Every agent that made a request has an entry; facts from the agents map where known.
  const agentRows = [];
  for (const [k, list] of per) {
    const [session, agent] = k.split('|');
    const a = agents.get(k) || { session, agent, rules: null };
    const f = agentFacts(a, list, models);
    const t = totalsOf(list, prices);
    const g = g7PerAgent(list);
    const lp = lapses(list, prices);
    const rf = refetch(list);
    agentRows.push({ session, agent, agentType: a.agentType || null, name: a.name || null, ...f, totals: t, g7: g, lapses: lp, bands: ctxBands(list), refetch: rf, ttl: ttlBucket(list), countdown: sum(list, (r) => r.countdown) });
  }
  const levers = leverRows({ requests, agents, events, prices, salt });
  const factsOf = new Map(agentRows.map((a) => [key(a.session, a.agent), a]));
  const leverWithFacts = levers.map((r) => {
    const a = factsOf.get(key(r.session, r.agent)) || { model: null, family: 'unknown', class: null, kind: 'unknown', effort: 'unknown', level: 'none' };
    return { ...r, model: a.model, family: a.family, class: a.class, kind: a.kind, effort: a.effort, level: a.level };
  });
  const leverNetOf = (rows) => {
    const t = sumLevers(rows, () => ({}))[0];
    return t ? (t.unpriced + (t.unclear || 0) > 0 && t.unpriced + (t.unclear || 0) === t.events ? null : t.usdNet) : 0;
  };
  const totals = totalsOf(requests, prices);
  const aggregate = (keyFn) =>
    group(agentRows, keyFn, (items) => {
      const reqs = items.flatMap((a) => per.get(key(a.session, a.agent)) || []);
      const t = totalsOf(reqs, prices);
      const keys = new Set(items.map((a) => key(a.session, a.agent)));
      const levels = {};
      for (const a of items) levels[a.level] = (levels[a.level] || 0) + 1;
      return { agents: items.length, requests: t.requests, usd: t.usd, unpriced: t.unpriced, out: t.out, think: t.think, thinkPerReq: t.thinkPerReq, outPerReq: t.outPerReq, thinkRequests: t.thinkRequests, maxCtx: t.maxCtx, levels, leverNet: round(leverNetOf(leverWithFacts.filter((r) => keys.has(key(r.session, r.agent)))), 6) };
    });
  const byModel = aggregate((a) => ({ model: a.model || 'unknown' }));
  const byCell = aggregate((a) => ({ family: a.family, class: a.class, kind: a.kind, effort: a.effort }));
  const byLevel = aggregate((a) => ({ family: a.family, kind: a.kind, effort: a.effort, level: a.level }));
  // G7
  const readGroup = (keyFn) =>
    group(agentRows, keyFn, (items) => {
      const r = { whole: 0, ranged: 0, search: 0 };
      for (const a of items) for (const m of Object.keys(r)) r[m] += a.g7.read[m];
      const n = r.whole + r.ranged + r.search;
      return { agents: items.length, ...r, wholeShare: n ? round(r.whole / n, 3) : null };
    });
  const writes = { paths: 0, repeatedPaths: 0, repeats: 0, repeatChars: 0 };
  for (const a of agentRows) for (const f of Object.keys(writes)) writes[f] += a.g7.writes[f];
  const g7 = {
    readBack: { byCell: readGroup((a) => ({ family: a.family, kind: a.kind })), byLevel: readGroup((a) => ({ level: a.level, savedOutputLine: a.savedOutputLine })) },
    spill: spillShare({ requests, events, salt }),
    // 0.4.6 item 4b(1): outlined reads that the agent read again (each read-back under its latest outline).
    outline: { outlined: levers.filter((r) => r.lever === 'outline').length, readAgain: levers.filter((r) => r.lever === 'outline' && r.readBacks > 0).length },
    writes: { ...writes, byAgent: agentRows.filter((a) => a.g7.writes.repeats > 0).map((a) => ({ session: a.session, agent: a.agent, ...a.g7.writes })) },
    spawnPrompts: spawnShare(spawns),
  };
  // Lifecycle
  const allLapses = agentRows.flatMap((a) => a.lapses.map((l) => ({ ...l, kind: a.kind, agent: a.agent, session: a.session })));
  // A wake is an idle AGENT woken; a lapse of the main conversation after the person's turn is the person's own return (no successor is
  // comparable for it): counted apart as `returns`.
  const isMainAgent = (l) => l.agent === 'main';
  const wakes = allLapses.filter((l) => l.wake && !isMainAgent(l));
  const returns = allLapses.filter((l) => l.wake && isMainAgent(l));
  const sumUsd = (xs, f) => (xs.some((x) => x[f] === null) ? null : round(sum(xs, (x) => x[f]), 6));
  const bandsByKind = {};
  let above400 = 0;
  for (const a of agentRows) {
    const b = (bandsByKind[a.kind] = bandsByKind[a.kind] || Object.fromEntries(CTX_BANDS.map((x) => [x.id, 0])));
    for (const [id, n] of Object.entries(a.bands)) b[id] += n;
    above400 += (a.bands['400-700k'] || 0) + (a.bands['700k+'] || 0);
  }
  const comp = agentRows.flatMap((a) => (a.refetch ? a.refetch.compactions : []));
  const fresh = agentRows.filter((a) => a.agent !== 'main' && a.refetch);
  const compactEvents = events.filter((e) => e.component === 'telemetry' && e.action === 'compact').length;
  // B7: what the mod's session.compact hook decided per compaction, and the PreCompact instructions sent.
  const modComp = events.filter((e) => e.component === 'compaction' && typeof e.action === 'string' && e.action !== 'instructions');
  const byAction = modComp.reduce((m, e) => ((m[e.action] = (m[e.action] || 0) + 1), m), {});
  const byReason = modComp.filter((e) => e.reason).reduce((m, e) => ((m[`${e.action}:${e.reason}`] = (m[`${e.action}:${e.reason}`] || 0) + 1), m), {});
  const stubbed = modComp.filter((e) => (e.action === 'stub' || e.action === 'restub' || e.action === 'cold-stub') && typeof e.freedShare === 'number');
  const compactionDecisions = { byAction, byReason, freedShareMean: stubbed.length ? round(sum(stubbed, (e) => e.freedShare) / stubbed.length, 3) : null, instructions: events.filter((e) => e.component === 'compaction' && e.action === 'instructions').length, keepFile: events.filter((e) => e.component === 'compaction' && e.action === 'instructions' && e.keepFile && e.keepFile.used).length };
  const hiddenForks = events.filter((e) => e.component === 'telemetry' && e.action === 'hidden-fork').length;
  const mainTurns = sum(requests.filter((r) => r.agent === 'main'), (r) => (r.stop === 'end_turn' ? 1 : 0));
  const lifecycle = {
    lapses: { count: allLapses.length, wakes: wakes.length, rewritten: sum(allLapses, (l) => l.rewritten), usd: sumUsd(allLapses, 'usd'), wakeUsd: sumUsd(wakes, 'usd'), successorUsd: sumUsd(wakes, 'successorUsd'), wakeRewritten: sum(wakes, (l) => l.rewritten), returns: returns.length, returnUsd: sumUsd(returns, 'usd'), list: allLapses.slice(0, 50).map(({ ts, gapMs, ctx: c, wake, rewritten, usd, successorUsd, kind, agent, session }) => ({ ts, gapMs, ctx: c, wake: wake && agent !== 'main', rewritten, usd: round(usd, 6), successorUsd: round(successorUsd, 6), kind, agent, session })) },
    ctxBands: { byKind: bandsByKind, above400kShare: requests.length ? round(above400 / requests.length, 4) : null },
    compactions: { transcript: comp.length, hookRecords: compactEvents, byTrigger: comp.reduce((m, c) => ((m[c.trigger || 'unknown'] = (m[c.trigger || 'unknown'] || 0) + 1), m), {}), refetchTokensMean: comp.length ? Math.round(sum(comp, (c) => c.refetchTokens) / comp.length) : null, list: comp.slice(0, 50), decisions: compactionDecisions },
    freshStarts: { agents: fresh.length, refetchTokensMean: fresh.length ? Math.round(sum(fresh, (a) => a.refetch.freshStart) / fresh.length) : null },
    countdownRows: sum(agentRows, (a) => a.countdown),
    hiddenForks,
    mainTurns,
    forksPerMainTurn: mainTurns ? round(hiddenForks / mainTurns, 3) : null,
  };
  return {
    totals,
    agents: agentRows,
    byModel,
    byCell,
    byLevel,
    levers: { rows: leverWithFacts, byLever: sumLevers(leverWithFacts, (r) => ({ lever: r.lever })).sort((a, b) => LEVERS.indexOf(a.lever) - LEVERS.indexOf(b.lever)), byAgent: sumLevers(leverWithFacts, (r) => ({ session: r.session, agent: r.agent, lever: r.lever })), byCell: sumLevers(leverWithFacts, (r) => ({ family: r.family, kind: r.kind, effort: r.effort, lever: r.lever })), byModel: sumLevers(leverWithFacts, (r) => ({ model: r.model || 'unknown', lever: r.lever })) },
    g7,
    lifecycle,
    compaction: compactionBlock({ requests, events, prices }),
  };
}

// Components that tripped or failed, from the event lines and the writer's `end` records.
export function componentHealth(events, ends) {
  const errors = {};
  const tripped = [];
  for (const e of events) {
    if (e.component === 'error') errors[e.action] = (errors[e.action] || 0) + 1;
    // B8: a circuit breaker (`breaker/tripped`) or a failed verify-on-first-use check (`canary/tripped`,
    // `canary/not-effective`) names its component in `componentId`.
    // B8 review F1: `scope: session` = a check failed on a version the component is known good on: it says
    // something about that session only.
    const where = e.scope === 'session' ? `in that session (Claude Code ${e.version || '?'}, known good there)` : `on Claude Code ${e.version || '?'}`;
    if (e.action === 'tripped') tripped.push({ component: e.componentId || e.component, session: e.session || null, reason: e.component === 'breaker' ? `circuit breaker: ${e.reason || 'errors'}` : e.component === 'canary' ? `check failed ${where}: ${e.check || '?'}` : e.reason || null });
    if (e.component === 'canary' && e.action === 'not-effective') tripped.push({ component: e.componentId || 'unknown', session: e.session || null, reason: `not taking effect ${where} (${e.check || '?'}): no saving counted for it` });
    if (e.component === 'lifecycle' && e.action === 'mod-missing') tripped.push({ component: 'mod', session: e.session || null, reason: 'the mod did not load (hooks only)' });
  }
  const writer = { records: sum(ends, (x) => x.records), dropped: sum(ends, (x) => x.dropped), failedWrites: sum(ends, (x) => x.failedWrites), trippedLoads: ends.filter((x) => x.tripped).length };
  return { errors, tripped, writer };
}

// Rate-limit readings of the sessions (PLAN §8 G5): the first and last reading per window kind.
export function limitsSummary(records) {
  const out = {};
  const list = records.filter((r) => r && r.t === 'limits').sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  for (const r of list) {
    for (const x of r.rate || []) {
      if (!x.kind) continue;
      if (!out[x.kind]) out[x.kind] = { first: x.pct, last: x.pct, readings: 0 };
      out[x.kind].last = x.pct;
      out[x.kind].readings++;
    }
  }
  const usd = list.filter((r) => typeof r.usd === 'number');
  return { windows: out, sessionUsd: usd.length ? usd[usd.length - 1].usd : null, readings: list.length };
}
