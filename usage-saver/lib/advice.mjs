// Advice rows: what a user could still recover, worked out from their own token records and settings. Pure functions over
// request rows (the stats `requests` shape: { session, agent ('main' or an id), ts ms, model, in, cr, cw, cw5, cw1, out, stop,
// kind?, resultChars? }), event lines and the facts of the settings; nothing here reads a file, the environment or a clock.
//
// Rules of every figure: each request is priced at the card of its own prompt size (`priceFor`), a figure is an estimate that
// carries its range and what it rests on, it is null (shown "n/a", never $0) where a model has no price, and it is never added to
// a saving. A row says what could still be recovered and what the user would change; it never says the plugin saved it. The cost
// of a compaction summary comes from lib/summary.mjs only. Advice is pulled (doctor, audit, stats), never pushed into a
// conversation. No path, no text of the user and no value of a variable or setting leaves here: values go through `envValue`.
import { priceFor, costOf, ctxOf, TTL_MS, TOOL_CHARS_PER_TOKEN } from './telemetry.mjs';
import { IC_SHARE, IC_LATE_MS, IC_MIN_TOKENS_DEFAULT, IC_MIN_TOKENS_FLOOR } from './keepalive.mjs';
import { SUMMARY_IN, summaryOutRange } from './summary.mjs';
import { envValue } from './lifecycle.mjs';
import { stepPricing, requestExtra, HINT_IDS, COLD_ENDS, compactFirstUsd as coldCompactUsd, clearUsdOf } from './hints.mjs';

export const OPPORTUNITY_HEADER = 'opportunity (not saved; what you could still recover; estimates)';

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isMain = (a) => a === undefined || a === null || a === 'main';
const tok = (n) => Math.round(n).toLocaleString('en-US');
// A positive figure under half a cent is "under $0.01" (the hint code's own words), never "$0.00".
const usd = (v) => (v < 0 ? `-$${(-v).toFixed(2)}` : v > 0 && v < 0.005 ? 'under $0.01' : `$${v.toFixed(2)}`);
const about = (v) => (v > 0 && v < 0.005 ? 'under $0.01' : `about ${usd(v)}`);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const msOf = (v) => (typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN);
const idOf = (m) => String(typeof m === 'string' ? m : '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 60);

// ---------------------------------------------------------------- loops

// The requests of each loop (one session + one agent), in time order: { session, agent, kind, main, headless, rows }. A row is the
// request plus `start` (ms), `ctx` (the prompt: input + cache read + cache write), `gapMs` (start to start from the loop's
// previous request; null for the first), `prevStop` (that request's stop reason) and `ttl` ('5m' when it wrote at five minutes,
// '1h' when it wrote at one hour and not at five, else the loop's earlier one: a request that writes nothing keeps the cache
// lifetime of the one before). A request with no usage is not a row. `kinds`: Map 'session|agent' -> kind, for rows without one.
export function loopsOf(rows, kinds = null) {
  const by = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!isObj(r) || !fin(r.in) || !fin(r.cr) || !fin(r.cw) || !fin(r.ts)) continue;
    const agent = isMain(r.agent) ? 'main' : String(r.agent);
    const k = `${r.session}|${agent}`;
    if (!by.has(k)) by.set(k, { session: r.session, agent, list: [] });
    by.get(k).list.push(r);
  }
  const out = [];
  for (const [k, g] of by) {
    g.list.sort((a, b) => a.ts - b.ts);
    let ttl = null;
    let prev = null;
    const list = g.list.map((r) => {
      const cw5 = fin(r.cw5) ? r.cw5 : 0;
      const cw1 = fin(r.cw1) ? r.cw1 : 0;
      if (cw5 > 0) ttl = '5m';
      else if (cw1 > 0) ttl = '1h';
      const x = { ...r, cw5, cw1, start: r.ts, ctx: r.in + r.cr + r.cw, gapMs: prev ? r.ts - prev.ts : null, prevStop: prev ? prev.stop || null : null, ttl };
      prev = r;
      return x;
    });
    const kind = (list.find((r) => typeof r.kind === 'string') || {}).kind || (kinds && typeof kinds.get === 'function' ? kinds.get(k) : null) || null;
    out.push({ session: g.session, agent: g.agent, kind, main: g.agent === 'main', headless: kind === 'main-headless', rows: list });
  }
  return out;
}

const mainLoops = (loops) => loops.filter((L) => L.main);
const usageOf = (x) => ({ in: x.in, out: x.out || 0, cr: x.cr, cw: x.cw, cw5: x.cw5, cw1: x.cw1 });
const writeUsd = (x, p) => costOf({ in: 0, out: 0, cr: 0, cw: x.cw, cw5: x.cw5, cw1: x.cw1 }, p);
const loopsFrom = (a) => (Array.isArray(a.loops) ? a.loops : loopsOf(a.rows, a.kinds));
const noneUsd = () => ({ lo: 0, central: 0, hi: 0 });

// ---------------------------------------------------------------- idle compaction

// The three ends of the replay of one idle compaction: what follows the summary (the summary and A tokens of the start written,
// R tokens re-read and written back). `central` is the middle estimate, `hi` the figure with the cheap end of every part (the
// high figure), `lo` the dear end of every part (the low figure).
const REPLAY = { central: { s: 'central', A: 15000, R: 20000 }, hi: { s: 'cheap', A: 5000, R: 0 }, lo: { s: 'dear', A: 40000, R: 50000 } };
const SYS_TOKENS = 5500; // the start prefix when the loop's own first prompt is unknown (empty)

// The cost of compacting a context of `pre` tokens before the return: the summary request (the context read from the cache,
// 7,300 uncached tokens, the summary written) and the request after it (the start prefix read, the summary and A tokens written,
// R tokens written back), each at the card of its own prompt size. Null where the model has no price.
function compactFirstUsd(model, prices, pre, sys, v) {
  const s = summaryOutRange(pre)[v.s];
  const p1 = priceFor(model, prices, pre + SUMMARY_IN);
  const size = sys + s + v.A + v.R;
  const p2 = priceFor(model, prices, size);
  if (!p1 || !p2) return null;
  const summary = (pre * p1.cacheRead + SUMMARY_IN * p1.input + s * p1.output) / 1e6;
  const post = (sys * p2.cacheRead + (s + v.A) * p2.cacheWrite1h + v.R * p2.cacheWrite1h) / 1e6;
  return summary + post;
}

// The long breaks of the main loops (not headless runs): the request after a gap of 55 minutes or more (0.9 of the 1h cache
// lifetime plus a minute: Claude Code's idle compaction moment) on a 1h cache, after the person's turn ended, from a context of
// `minTokens` or more. `fired`: a main auto or precompute compaction (a record, or the plugin's `ic-seen` event) inside the gap.
// For each unfired break the replay is the re-write the return paid minus the cost of compacting first and what follows it.
// { qualifying, fired, unfired, unpriced, minTokens, lapsedRewriteUsd, replayUsd: { lo, central, hi } } (the two figures null with
// no priced unfired break; never 0 for a model without a price).
export function idleCompactionFacts({ prices, minTokens, compactions = [], icSeen = [], ...rest } = {}) {
  const min = fin(minTokens) ? Math.max(IC_MIN_TOKENS_FLOOR, minTokens) : IC_MIN_TOKENS_DEFAULT;
  const gapMin = IC_SHARE * TTL_MS['1h'] + IC_LATE_MS;
  const marks = [];
  for (const c of Array.isArray(compactions) ? compactions : []) {
    if (isObj(c) && isMain(c.agent) && (c.trigger === 'auto' || c.trigger === 'precompute')) marks.push({ session: c.session, ts: msOf(c.ts) });
  }
  for (const e of Array.isArray(icSeen) ? icSeen : []) if (isObj(e) && e.component === 'keepalive' && e.action === 'ic-seen' && isMain(e.agent)) marks.push({ session: e.session, ts: msOf(e.ts) });
  const f = { qualifying: 0, fired: 0, unfired: 0, unpriced: 0, minTokens: min, lapsedRewriteUsd: null, replayUsd: null };
  let priced = 0;
  let rewrite = 0;
  const sums = noneUsd();
  for (const L of mainLoops(loopsFrom(rest))) {
    if (L.headless) continue;
    const sys = L.rows[0].ctx > 0 ? L.rows[0].ctx : SYS_TOKENS;
    for (let i = 1; i < L.rows.length; i++) {
      const prev = L.rows[i - 1];
      const x = L.rows[i];
      if (x.ttl !== '1h' || prev.stop !== 'end_turn' || x.gapMs < gapMin || prev.ctx < min) continue;
      f.qualifying++;
      if (marks.some((m) => m.session === L.session && fin(m.ts) && m.ts > prev.start && m.ts <= x.start)) {
        f.fired++;
        continue;
      }
      f.unfired++;
      const px = priceFor(x.model, prices, x.ctx);
      const costs = px ? Object.fromEntries(Object.entries(REPLAY).map(([k, v]) => [k, compactFirstUsd(prev.model, prices, prev.ctx, sys, v)])) : null;
      if (!px || Object.values(costs).some((c) => c === null)) {
        f.unpriced++;
        continue;
      }
      const w = writeUsd(x, px);
      priced++;
      rewrite += w;
      for (const k of Object.keys(sums)) sums[k] += w - costs[k];
    }
  }
  if (priced > 0) {
    f.lapsedRewriteUsd = rewrite;
    f.replayUsd = sums;
  }
  return f;
}

// ---------------------------------------------------------------- cache lifetime and long tool calls

// A request that came back after the cache lifetime and did not read the cache it left (it read under half of the previous
// prompt): the cache lapsed. A ping that kept it alive shows as a read.
const missed = (prev, x) => x.cr < prev.ctx * 0.5;

// Main-loop requests on a 5-minute cache (`requests5m`), those that came back after more than 5 minutes and missed (`count`),
// of those the ones a 1-hour cache would have held (`held`: the gap is at most the 1-hour lifetime; after longer a 1-hour cache
// lapses too), their re-write in dollars (`rewriteUsd`), and the net of a 1-hour cache for the whole stretch (`netUsd`: the held
// part read instead of written, minus the 1h premium on every 5m write that would still be written; `lo` counts half of the
// held part; `hi` is the central). `longToolCalls`: requests after a tool call whose wait outlasted the cache lifetime in force
// and missed (any lifetime), with their re-write.
export function ttlMismatchFacts({ prices, ...rest } = {}) {
  const f = { requests5m: 0, count: 0, held: 0, rewriteUsd: null, netUsd: null, longToolCalls: { count: 0, rewriteUsd: null } };
  let unpriced = false;
  let rewrite = 0;
  let savings = 0;
  let premium = 0;
  let longUnpriced = false;
  let longRewrite = 0;
  for (const L of mainLoops(loopsFrom(rest))) {
    for (let i = 0; i < L.rows.length; i++) {
      const x = L.rows[i];
      const prev = i ? L.rows[i - 1] : null;
      const p = priceFor(x.model, prices, x.ctx);
      const lapsed = !!prev && prev.ttl !== null && x.gapMs > TTL_MS[prev.ttl] && missed(prev, x);
      if (x.ttl === '5m') {
        f.requests5m++;
        const is5 = !!prev && prev.ttl === '5m' && lapsed;
        if (is5) f.count++;
        if (!p) unpriced = true;
        else {
          const within = is5 && x.gapMs <= TTL_MS['1h'];
          const held = within ? Math.max(0, Math.min(x.cw5, prev.ctx - x.cr)) : 0;
          if (within) f.held++;
          if (is5) {
            rewrite += writeUsd(x, p);
            savings += (held * (p.cacheWrite5m - p.cacheRead)) / 1e6;
          }
          premium += ((x.cw5 - held) * (p.cacheWrite1h - p.cacheWrite5m)) / 1e6;
        }
      }
      if (lapsed && prev.stop === 'tool_use') {
        f.longToolCalls.count++;
        if (!p) longUnpriced = true;
        else longRewrite += writeUsd(x, p);
      }
    }
  }
  if (f.count > 0 && !unpriced) f.rewriteUsd = rewrite;
  if (f.requests5m > 0 && !unpriced) f.netUsd = { lo: savings / 2 - premium, central: savings - premium, hi: savings - premium };
  if (f.longToolCalls.count > 0 && !longUnpriced) f.longToolCalls.rewriteUsd = longRewrite;
  return f;
}

// ---------------------------------------------------------------- settings that cost money

const TRUTHY = (v) => typeof v === 'string' && v.trim() !== '' && !/^(0|false|no|off)$/i.test(v.trim());
const FALSY = (v) => typeof v === 'string' && /^(0|false|no|off)$/i.test(v.trim());
const CACHING_OFF = ['DISABLE_PROMPT_CACHING', 'DISABLE_PROMPT_CACHING_HAIKU', 'DISABLE_PROMPT_CACHING_SONNET', 'DISABLE_PROMPT_CACHING_OPUS'];
const CAPS = [
  ['BASH_MAX_OUTPUT_LENGTH', 30000],
  ['MAX_MCP_OUTPUT_TOKENS', 25000],
  ['CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS', 25000],
];
const BASH_DEFAULT_CHARS = 30000; // the default of the setting bashOutputMaxChars (Claude Code's settings reference)
const RESULT_CHARS = 8000;
const look = (lookup, name) => {
  try {
    const x = typeof lookup === 'function' ? lookup(name) : null;
    return x && typeof x.value === 'string' ? x : null;
  } catch (err) {
    return null;
  }
};
const named = (lookup, name) => {
  const x = look(lookup, name);
  return x ? `${name}=${envValue(name, x.value)}` : null;
};

// One row per setting of the user's that can cost money, named, with what the records show; the value of a variable is printed
// only when it is a number or a flag word (`envValue`), else `<set>`. `lookup(name)` -> { value, source } | null (the process
// environment and the settings files, as the caller reads them); `flags`: { autoCompactEnabled } from the settings files.
export function costlySettings({ lookup, flags = {}, prices, ...rest } = {}) {
  const rows = [];
  const add = (check, detail, fix) => rows.push({ level: 'note', check, detail, fix, tier: 'opportunity' });
  const start = startPrefixFacts({ prices, ...rest });
  const ts = look(lookup, 'ENABLE_TOOL_SEARCH');
  const noBetas = TRUTHY((look(lookup, 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS') || {}).value);
  const searchOff = [...(ts && FALSY(ts.value) ? ['ENABLE_TOOL_SEARCH'] : []), ...(noBetas ? ['CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'] : [])];
  if (searchOff.length) {
    add(
      'tool search',
      `${searchOff.map((n) => named(lookup, n)).join(', ')} keeps tool search off: every tool definition is sent at the start of each session instead of searching for the ones a task needs; ${start.medianTokens !== null ? `the first request of your main sessions was a median of ${tok(start.medianTokens)} tokens (measured)` : 'no main session in your records yet to measure the first request'}. Tool search usually shortens that start; it adds a search step the first time a deferred tool is needed, so it can cost a little more in a session that uses most of its tools.`,
      `${ts && FALSY(ts.value) ? `remove ${searchOff.join(' and ')} (or set ENABLE_TOOL_SEARCH to true)` : 'unset CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'} if your sessions use only some of their tools${noBetas ? ' and your gateway accepts beta features (CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS also turns those off)' : ''}`,
    );
  }
  const force = look(lookup, 'FORCE_PROMPT_CACHING_5M');
  const off = CACHING_OFF.filter((n) => TRUTHY((look(lookup, n) || {}).value));
  if (force && TRUTHY(force.value)) {
    add(
      'prompt caching',
      `${named(lookup, 'FORCE_PROMPT_CACHING_5M')} makes cache writes last 5 minutes instead of 1 hour. A 5-minute write costs less per token (1.25x the input price against 2x), so it is cheaper when requests follow each other within 5 minutes, and dearer when you are away longer and the context has to be written again.`,
      'if you are often away from a session for more than 5 minutes, remove FORCE_PROMPT_CACHING_5M (1-hour writes cost more per token and pay only on such breaks)',
    );
  } else if (off.length) {
    add(
      'prompt caching',
      `${off.map((n) => named(lookup, n)).join(', ')}: ${off.includes('DISABLE_PROMPT_CACHING') ? 'requests are sent without the cache, so every request pays the full input price for the whole context instead of the cache read price (a fraction of it)' : 'requests of that model family are sent without the cache, so each of them pays the full input price for the whole context instead of the cache read price (a fraction of it)'}.`,
      `remove ${off.join(', ')} unless the cache must stay off (a cache write costs more than one uncached request, so a one-shot request can cost a little more with it)`,
    );
  }
  const noCompact = ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT'].filter((n) => TRUTHY((look(lookup, n) || {}).value));
  if (noCompact.length || flags.autoCompactEnabled === false) {
    const bits = [...noCompact.map((n) => named(lookup, n)), ...(flags.autoCompactEnabled === false ? ['the setting autoCompactEnabled is false'] : [])];
    add(
      'auto-compaction',
      `${bits.join(', ')}: Claude Code does not compact the conversation by itself, so it grows until you compact it by hand or the window is full, and every request reads all of it${start.maxContext ? ` (largest context in your records: ${tok(start.maxContext)} tokens)` : ''}.`,
      'remove the setting if you want Claude Code to compact before the window fills (a compaction costs one summary request and drops detail of earlier turns)',
    );
  }
  // Claude Code ignores BASH_MAX_OUTPUT_LENGTH when the setting bashOutputMaxChars is set, so the variable is then no cause
  const bashSettingSet = fin(flags.bashOutputMaxChars);
  const raised = CAPS.filter(([n, dflt]) => {
    if (n === 'BASH_MAX_OUTPUT_LENGTH' && bashSettingSet) return false;
    const x = look(lookup, n);
    if (!x || x.value.trim() === '') return false;
    const v = Number(x.value);
    return !(Number.isFinite(v) && v <= dflt);
  });
  // the setting bashOutputMaxChars (a number from the settings files; its value is never printed)
  const bashSetting = fin(flags.bashOutputMaxChars) && flags.bashOutputMaxChars > BASH_DEFAULT_CHARS;
  if (raised.length || bashSetting) {
    const big = [];
    let sized = false;
    for (const r of Array.isArray(rest.rows) ? rest.rows : []) {
      if (!isObj(r) || !isObj(r.resultChars)) continue;
      sized = true;
      for (const c of Object.values(r.resultChars)) if (fin(c) && c > RESULT_CHARS) big.push(c);
    }
    const chars = big.reduce((n, c) => n + c, 0);
    const seen = big.length ? `your records show ${big.length} tool result${big.length === 1 ? '' : 's'} over ${tok(RESULT_CHARS)} characters, about ${tok(chars / TOOL_CHARS_PER_TOKEN)} tokens (estimate at ${TOOL_CHARS_PER_TOKEN} characters per token), each read again by every later request of its session` : sized ? 'your records show no tool result over 8,000 characters' : "the records here hold no result sizes; /usage-saver:stats counts them";
    const names = [...raised.map(([n]) => named(lookup, n)), ...(bashSetting ? ['the setting bashOutputMaxChars is raised'] : [])];
    add(
      'output caps',
      `${names.join(', ')}: ${names.length === 1 ? 'this raises' : 'these raise'} how much of one tool result stays in the conversation; ${seen}.`,
      `lower ${[...raised.map(([n]) => n), ...(bashSetting ? ['bashOutputMaxChars'] : [])].join(' and ')} (the defaults are 30,000 characters for a command's output, 25,000 tokens for a tool result and 25,000 tokens for one file read) where results are long and mostly noise; a cap that cuts a result you need costs a second call`,
    );
  }
  return rows;
}

// ---------------------------------------------------------------- start prefix, cold returns, session length, headless runs

// The first request of each main session (not an agent's): its size, and what its prompt cost at the card of its own size, each
// part (input, cache read, cache write at its lifetime) at its own rate. `listings`: `prefix/listing` events (the latest wins): token counts of the skills, agents, commands, tools and memory
// files in the start prefix. `writeUsd`: { total, median } or null (any model without a price).
export function startPrefixFacts({ prices, listings = [], ...rest } = {}) {
  const loops = mainLoops(loopsFrom(rest));
  const sizes = [];
  const costs = [];
  let unpriced = false;
  let maxContext = 0;
  for (const L of loops) {
    const x = L.rows[0];
    sizes.push(x.ctx);
    for (const r of L.rows) maxContext = Math.max(maxContext, r.ctx);
    const p = priceFor(x.model, prices, x.ctx);
    if (!p) unpriced = true;
    else costs.push(costOf({ in: x.in, out: 0, cr: x.cr, cw: x.cw, cw5: x.cw5, cw1: x.cw1 }, p));
  }
  let listing = null;
  const evs = (Array.isArray(listings) ? listings : []).filter((e) => isObj(e) && (e.action === 'listing' || e.action === undefined)).sort((a, b) => (msOf(a.ts) || 0) - (msOf(b.ts) || 0));
  const last = evs.length ? evs[evs.length - 1] : null;
  if (last) {
    listing = {};
    for (const k of ['skills', 'agents', 'slashCommands', 'mcpTools', 'memoryFiles']) if (isObj(last[k]) && fin(last[k].tokens)) listing[k] = fin(last[k].n) ? { n: last[k].n, tokens: last[k].tokens } : { tokens: last[k].tokens };
    if (isObj(last.attachments)) listing.attachments = Object.fromEntries(Object.entries(last.attachments).filter(([, v]) => fin(v)));
    if (fin(last.total)) listing.total = last.total;
    if (!Object.keys(listing).length) listing = null;
  }
  return {
    sessions: loops.length,
    medianTokens: median(sizes),
    maxTokens: sizes.length ? Math.max(...sizes) : null,
    maxContext: maxContext || null,
    writeUsd: loops.length && !unpriced ? { total: costs.reduce((n, c) => n + c, 0), median: median(costs) } : null,
    listing,
  };
}

// The returns of the main loops after the cache lapsed on a pause after the person's turn (the gap over the lifetime of the
// previous request, the request before ended its turn, the cache was not read): what the return paid to write the context again
// (`continueUsd`) against compacting first (the cold-return cost model: the context sent uncached, 7,300 tokens, the summary written, then POST tokens
// written: 40k, range 20k to 80k). `savesUsd` counts, for each end of the range, only the returns where compacting first is
// cheaper; `cheaperAtOnce` is the count of those at the central figure. `clearUsd`: what starting fresh instead would have written
// less, where the earlier conversation is not needed: per return what it paid to write minus the start prefix written instead
// (`clearUsdOf`, the loop's first whole prompt (input, read and write: the status line's figure) or 5,500 tokens when unknown, at the lifetime in force), counted only where positive (one figure, no range).
export function coldReturnFacts({ prices, ...rest } = {}) {
  const f = { returns: 0, unpriced: 0, cheaperAtOnce: 0, continueUsd: null, savesUsd: null, clearUsd: null };
  const saves = noneUsd();
  let cont = 0;
  let clear = 0;
  let priced = 0;
  for (const L of mainLoops(loopsFrom(rest))) {
    const sys = L.rows[0].ctx > 0 ? L.rows[0].ctx : SYS_TOKENS;
    for (let i = 1; i < L.rows.length; i++) {
      const prev = L.rows[i - 1];
      const x = L.rows[i];
      if (prev.ttl === null || prev.stop !== 'end_turn' || !(x.gapMs > TTL_MS[prev.ttl]) || !missed(prev, x)) continue;
      f.returns++;
      const N = x.ctx;
      const px = priceFor(x.model, prices, N);
      // the compact-first figures of the status line are this same computation (lib/hints.mjs)
      const cf = coldCompactUsd({ model: x.model, ctx: N, ttl: x.ttl, prices });
      if (!px || !cf) {
        f.unpriced++;
        continue;
      }
      priced++;
      const w = writeUsd(x, px);
      cont += w;
      // starting over writes the start prefix instead (the one shared figure of lib/hints.mjs); a gain only where it is positive
      const fresh = clearUsdOf({ model: x.model, startCtx: sys, ttl: x.ttl, prices });
      if (fresh !== null && w - fresh > 0) clear += w - fresh;
      for (const k of Object.keys(COLD_ENDS)) {
        const gain = w - cf[k];
        if (gain > 0) {
          saves[k] += gain;
          if (k === 'central') f.cheaperAtOnce++;
        }
      }
    }
  }
  if (priced > 0) {
    f.continueUsd = cont;
    f.savesUsd = saves;
    f.clearUsd = clear;
  }
  return f;
}

// One sentence on the size of the longest session: the largest context of a main loop, what one request there reads from the
// cache, and what that session cost so far (estimates). Null without a main loop or a price.
export function sessionLengthText({ prices, ...rest } = {}) {
  let best = null;
  for (const L of mainLoops(loopsFrom(rest))) {
    const big = L.rows.reduce((m, r) => (r.ctx > m.ctx ? r : m), L.rows[0]);
    if (!best || big.ctx > best.big.ctx) best = { L, big };
  }
  if (!best || best.big.ctx <= 0) return null;
  const p = priceFor(best.big.model, prices, best.big.ctx);
  if (!p) return null;
  let total = 0;
  for (const r of best.L.rows) {
    const c = costOf(usageOf(r), priceFor(r.model, prices, r.ctx));
    if (c === null) return null;
    total += c;
  }
  const read = (best.big.ctx * p.cacheRead) / 1e6;
  return `largest context ${tok(best.big.ctx)} tokens: one more request there reads it for ${about(read)} (the cache read price); this session's main loop cost ${usd(total)} so far (estimate at list prices)`;
}

// The headless runs (claude -p) as runs: { project, startMs, endMs, innerGapMs }; `projects`: Map session -> project id, given by
// the caller (none: one pool).
export function headlessSessionsOf({ projects = null, ...rest } = {}) {
  const out = [];
  for (const L of loopsFrom(rest)) {
    if (!L.main || !L.headless) continue;
    const gaps = L.rows.map((r) => r.gapMs).filter(fin);
    out.push({ project: projects && typeof projects.get === 'function' && projects.get(L.session) !== undefined ? projects.get(L.session) : null, startMs: L.rows[0].start, endMs: L.rows[L.rows.length - 1].start, innerGapMs: gaps.length ? Math.max(...gaps) : 0 });
  }
  return out;
}

// For each headless run, the gap from the end of the previous run of the same project: under 4 minutes, 4 to 60 (both ends
// inside), over 60; runs whose own longest gap is over 4 minutes. Overlapping runs are 0 apart.
export function headlessGaps({ sessions = [] } = {}) {
  const g = { runs: 0, withPrevious: 0, under4: 0, from4to60: 0, over60: 0, innerOver4: 0, shares: null };
  const by = new Map();
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!isObj(s) || !fin(s.startMs) || !fin(s.endMs)) continue;
    g.runs++;
    if (fin(s.innerGapMs) && s.innerGapMs > 4 * 60000) g.innerOver4++;
    const k = s.project === undefined || s.project === null ? '' : String(s.project);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(s);
  }
  for (const list of by.values()) {
    list.sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < list.length; i++) {
      const gap = Math.max(0, list[i].startMs - list[i - 1].endMs);
      g.withPrevious++;
      if (gap < 4 * 60000) g.under4++;
      else if (gap <= 60 * 60000) g.from4to60++;
      else g.over60++;
    }
  }
  if (g.withPrevious > 0) g.shares = { under4: g.under4 / g.withPrevious, from4to60: g.from4to60 / g.withPrevious, over60: g.over60 / g.withPrevious };
  return g;
}

// ---------------------------------------------------------------- hints

// The hint events per id: { id: { shown, followed, ignored } }, ids with no event left out.
export function hintCounts(events) {
  const out = {};
  for (const e of Array.isArray(events) ? events : []) {
    if (!isObj(e) || e.component !== 'hint' || !HINT_IDS.includes(e.id)) continue;
    if (!['shown', 'followed', 'ignored'].includes(e.action)) continue;
    if (!out[e.id]) out[e.id] = { shown: 0, followed: 0, ignored: 0 };
    out[e.id][e.action]++;
  }
  return out;
}

// ---------------------------------------------------------------- the rows

const range = (u) => `estimate; range ${usd(u.lo)} to ${usd(u.hi)}`;

// The price steps the records crossed: a model whose request prompts went above its step (priced by `stepPricing`).
// `guarded`: how many `lifecycle/applied` events say the step guard chose the window (the knob `window.stepGuard`).
function priceStepRow(loops, prices, guarded = 0, teams = false) {
  const cfg = { stats: { pricesPerMTok: prices } };
  const by = new Map();
  for (const L of mainLoops(loops)) {
    for (const r of L.rows) {
      const x = by.has(r.model) ? by.get(r.model) : stepPricing(cfg, r.model);
      if (!by.has(r.model)) by.set(r.model, x ? { x, n: 0, above: 0, extra: 0 } : null);
      const e = by.get(r.model);
      if (!e) continue;
      e.n++;
      if (r.ctx > e.x.step.lo) {
        e.above++;
        e.extra += requestExtra(usageOf(r), e.x);
      }
    }
  }
  const crossed = [...by.entries()].filter(([, e]) => e && e.above > 0);
  if (!crossed.length) return null;
  const extra = crossed.reduce((n, [, e]) => n + e.extra, 0);
  const parts = crossed.map(([m, e]) => `${idOf(m)}: ${e.above} of ${e.n} main requests went above its price step (${Number(e.x.step.factor.toFixed(1))}x above ${Math.round(e.x.step.lo / 1000)}k prompt tokens)`);
  return {
    level: 'note',
    check: 'price step',
    detail: `${parts.join('; ')}; they cost ${about(extra)} more than below the step; compacting earlier recovers part of that (a summary costs one request) (estimate; each token kind at its own price, no range: the step is a published price).${guarded > 0 ? ` window.stepGuard set the window just above the step in ${guarded} of these sessions (compaction came earlier there: a summary request, and the conversation replaced by a summary).` : ''}`,
    fix: 'compacting before the context passes the step brings later requests under it (a compaction costs one summary request); window.stepGuard (STRONG profile, off elsewhere) sets the window just above the step: it compacts earlier, so the conversation is replaced by a summary sooner; the guard pays only when the session goes on for several requests after the step: a session that ends soon after crossing it pays a summary request and loses the conversation\'s detail for nothing (for the shipped stepped model the break-even is about five or six requests past the guard point: a hand estimate, not a measurement)' + (teams ? '; window.stepGuard is not applied with agent teams on: the window is shared with teammates' : ''),
    figureUsd: { lo: extra, central: extra, hi: extra },
    tier: 'opportunity',
  };
}

// Why a compaction before the return would not have paid back: clearly negative, the figure; else about even.
const notPaid = (central) => (central <= -0.005 ? `the summary and what follows would have cost more than the re-write (${about(-central)} more, estimate)` : 'the summary and what follows cost about as much as the re-write');

function idleRow(f, offBy, ran) {
  const row = (level, detail, fix, figure) => ({ level, check: 'idle compaction', detail, ...(fix ? { fix } : {}), ...(figure ? { figureUsd: figure } : {}), tier: 'opportunity' });
  const breaksText = `${f.qualifying} long break${f.qualifying === 1 ? '' : 's'} (55 minutes or more on a 1-hour cache, from ${tok(f.minTokens)} tokens)`;
  const thin = 'It rests on the size model of a summary (what a summary of that context costs to write) and on what follows it (5,000 to 40,000 tokens of start written again, 0 to 50,000 tokens re-read).';
  if (offBy) {
    if (f.qualifying === 0) return row('ok', `off (${offBy}); no break of an hour or more at a context of ${tok(f.minTokens)} tokens or more in your records yet`);
    if (f.replayUsd === null) return row('note', `off (${offBy}); ${breaksText} in your records re-wrote the context; compacting before the return would have cost n/a (no price for the model of ${f.unpriced} of them).`, 'set idleCompaction to true in your settings to let Claude Code compact a long idle context before you return (it replaces the conversation with a summary, so detail of earlier turns is lost)');
    if (!(f.replayUsd.central > 0)) return row('ok', `off (${offBy}); ${breaksText} in your records would not have paid back a compaction (${notPaid(f.replayUsd.central)})`);
    return row(
      'note',
      `off (${offBy}); ${f.qualifying === 1 ? 'a' : f.qualifying} ${f.qualifying === 1 ? 'long break' : 'long breaks'} in your records (55 minutes or more on a 1-hour cache, from ${tok(f.minTokens)} tokens) re-wrote the context each time. Compacting before the return would have cost ${about(f.replayUsd.central)} less (${range(f.replayUsd)}). ${thin} Idle compaction replaces the conversation with a summary, so detail of earlier turns is lost.`,
      'set idleCompaction to true in your settings (Claude Code compacts a long idle context before you return)',
      f.replayUsd,
    );
  }
  if (fin(ran) && ran > 0) return row('ok', 'ran on this Claude Code version');
  if (f.qualifying < 3) return row('ok', `not enough long breaks yet (${f.qualifying} of 3); nothing to do yet`);
  if (f.fired > 0) return row('ok', `ran on ${f.fired} of ${f.qualifying} long breaks`);
  const fig = f.replayUsd !== null && f.replayUsd.central > 0 ? ` Compacting before the return would have cost ${about(f.replayUsd.central)} less (${range(f.replayUsd)}). ${thin}` : f.replayUsd === null ? ' The figure is n/a (no price for the model).' : ` Compacting before the return would not have paid back here (${notPaid(f.replayUsd.central)}).`;
  return row(
    f.replayUsd !== null && f.replayUsd.central > 0 ? 'note' : 'ok',
    `did not run on ${f.unfired} of ${f.qualifying} long breaks (55 minutes or more on a 1-hour cache, from ${tok(f.minTokens)} tokens); the plugin cannot read whether Claude Code's idle compaction is on in your setup.${fig}`,
    f.replayUsd !== null && f.replayUsd.central > 0 ? "check that the setting idleCompaction is true and that nothing in your environment turns compaction off; if it is on and still does not run, /compact before a long break does the same" : undefined,
    f.replayUsd !== null && f.replayUsd.central > 0 ? f.replayUsd : undefined,
  );
}

function ttlRow(t) {
  if (!(t.count > 0)) return null;
  const head = `${t.count} of ${t.requests5m} main-loop requests on a 5-minute cache came back after more than 5 minutes and wrote the context again${t.rewriteUsd !== null ? ` (${about(t.rewriteUsd)}, estimate)` : ''}`;
  const tool = t.longToolCalls.count > 0 ? ` ${t.longToolCalls.count} request${t.longToolCalls.count === 1 ? '' : 's'} came back after a tool call longer than the cache lifetime.` : '';
  if (t.netUsd === null) return { level: 'ok', check: 'cache lifetime', detail: `${head}; the figure for a 1-hour cache is n/a (no price for the model).${tool}`, tier: 'opportunity' };
  const held = `a 1-hour cache would have held ${t.held} of ${t.count} returns (the others came back after more than an hour, when it lapses too)`;
  if (!(t.netUsd.central > 0)) return { level: 'ok', check: 'cache lifetime', detail: `${head}; ${held}, and would not have paid back here (its writes cost more than the re-writes it avoids): no change advised.${tool}`, tier: 'opportunity' };
  const upTo = t.netUsd.hi === t.netUsd.central ? 'at most ' : '';
  return {
    level: 'note',
    check: 'cache lifetime',
    detail: `${head}; ${held}: ${upTo}${about(t.netUsd.central)} less over these requests (${range(t.netUsd)}; it reads the part the cache held and pays the dearer 1-hour write on every other write).${tool} API-key, cloud and usage-credit accounts differ and cannot be tested here.`,
    fix: 'set ENABLE_PROMPT_CACHING_1H=1 (and remove FORCE_PROMPT_CACHING_5M if set); 1-hour writes cost more per token, so this pays only if you are often away for more than 5 minutes',
    figureUsd: t.netUsd,
    tier: 'opportunity',
  };
}

function infoRows({ start, cold, headless, idle }) {
  const out = [];
  const info = (check, detail) => out.push({ level: 'note', check, detail, tier: 'opportunity' });
  if (start.sessions > 0) {
    const l = start.listing;
    const parts = l ? ['skills', 'agents', 'slashCommands', 'mcpTools', 'memoryFiles'].filter((k) => l[k]).map((k) => `${k === 'slashCommands' ? 'commands' : k === 'mcpTools' ? 'tool definitions' : k === 'memoryFiles' ? 'memory files' : k}${fin(l[k].n) ? ` ${l[k].n}` : ''} (${tok(l[k].tokens)} tokens)`) : [];
    info('start prefix', `${start.sessions} main session${start.sessions === 1 ? '' : 's'} started at a median of ${tok(start.medianTokens)} tokens (largest ${tok(start.maxTokens)}); the first request's prompt cost ${start.writeUsd ? `${about(start.writeUsd.median)} per session at the median, ${usd(start.writeUsd.total)} in all (estimate: each first request at the price card of its own size, each part at its own rate; no range)` : 'n/a (no price for the model)'}${parts.length ? `; listed in it: ${parts.join(', ')}; prefix.skillChars (off in every profile) sets a budget for the skill listing: with a lower budget skills keep their names and lose their descriptions` : ''}`);
  }
  if (cold.returns > 0) {
    const s = cold.savesUsd;
    const fresh = cold.clearUsd !== null && cold.clearUsd >= 0.005 ? `; starting fresh (/clear) would have written ${about(cold.clearUsd)} less where the earlier conversation is no longer needed (estimate; a new start = this session's first prompt)` : '';
    const same = idle && idle.qualifying > 0 ? '; the idle compaction and cold returns figures cover the same returns; do not add them' : '';
    info('cold returns', `${cold.returns} return${cold.returns === 1 ? '' : 's'} after the cache lapsed (you came back after its lifetime)${cold.continueUsd !== null ? ` paid ${about(cold.continueUsd)} to write the context again (estimate)` : ': n/a (no price for the model)'}${s && s.central > 0 ? `; compacting first would have cost less on ${cold.cheaperAtOnce} of them, ${about(s.central)} less in all (${range(s)}; the summary request plus 20,000 to 80,000 tokens written after it)` : s ? '; compacting first would not have paid back on these' : ''}${fresh}${same}`);
  }
  if (headless.withPrevious > 0) {
    const sh = headless.shares;
    info('headless runs', `${headless.runs} headless runs; ${headless.from4to60} of ${headless.withPrevious} run${headless.withPrevious === 1 ? '' : 's'} started 4 to 60 minutes after the previous one (${Math.round(sh.under4 * 100)}% under 4 minutes, ${Math.round(sh.over60 * 100)}% over 60; ${headless.innerOver4} had a gap over 4 minutes inside). A 5-minute cache is cheaper when runs follow each other within 5 minutes and dearer when they do not.`);
  }
  return out;
}

// The context size Claude Code's idle compaction acts from: CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS when it parses (never below
// 100,000), else 200,000. The one number the idle row and the doctor's keep-alive row both print.
export function idleMinTokens({ lookup = null } = {}) {
  const x = look(lookup, 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS');
  return x && /^\s*\d{1,9}\s*$/.test(x.value) ? Math.max(IC_MIN_TOKENS_FLOOR, Number(x.value)) : IC_MIN_TOKENS_DEFAULT;
}

// Why Claude Code's idle compaction is known to be off, in words that name the setting and never its value; null when nothing
// the plugin can read turns it off.
export function idleCompactionOff({ lookup = null, flags = {} } = {}) {
  if (flags && flags.idleCompaction === false) return 'the setting idleCompaction is false';
  if (flags && flags.autoCompactEnabled === false) return 'the setting autoCompactEnabled is false';
  const n = ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT'].find((v) => TRUTHY((look(lookup, v) || {}).value));
  return n ? `${n} is set` : null;
}

// All advice of one set of records and settings: { rows, info, facts, hints }.
//   rows, prices        the requests (stats `requests` shape) and the price table
//   lookup(name)        { value, source } | null: the environment and the settings files
//   flags               { idleCompaction, autoCompactEnabled } from the settings files (false only when set so)
//   events              event lines (ic-seen, prefix/listing, hint/*); compactions: [{ session, agent, ts, trigger }]
//   kinds, projects     Map 'session|agent' -> kind; Map session -> project id (headless runs)
//   icFired             the count in the plugin's record of idle compactions seen on this Claude Code version (a number only)
export function opportunityOf({ rows, prices, lookup = null, flags = {}, events = [], compactions = [], kinds = null, projects = null, minTokens, icFired = 0 } = {}) {
  const loops = loopsOf(rows, kinds);
  const evs = Array.isArray(events) ? events : [];
  const min = fin(minTokens) ? minTokens : idleMinTokens({ lookup });
  const idle = idleCompactionFacts({ loops, prices, minTokens: min, compactions, icSeen: evs.filter((e) => isObj(e) && e.component === 'keepalive' && e.action === 'ic-seen') });
  const ttl = ttlMismatchFacts({ loops, prices });
  const start = startPrefixFacts({ loops, prices, listings: evs.filter((e) => isObj(e) && e.component === 'prefix' && e.action === 'listing') });
  const cold = coldReturnFacts({ loops, prices });
  const headless = headlessGaps({ sessions: headlessSessionsOf({ loops, projects }) });
  const sessionLength = sessionLengthText({ loops, prices });
  const out = [idleRow(idle, idleCompactionOff({ lookup, flags }), icFired)];
  const t = ttlRow(ttl);
  if (t) out.push(t);
  const step = priceStepRow(loops, prices, evs.filter((e) => isObj(e) && e.component === 'lifecycle' && e.action === 'applied' && e.stepGuard === true).length, !!flags && flags.agentTeams === true);
  if (step) out.push(step);
  out.push(...costlySettings({ lookup, flags: flags || {}, prices, loops, rows }));
  const info = infoRows({ start, cold, headless, idle });
  // The price-step row, the cache-lifetime row and the cold-returns line can cover the same requests (the idle row and the cold-returns
  // line declare their own pair): where two of the three are present each says so.
  const coldInfo = info.find((r) => r.check === 'cold returns');
  // only a row that states a dollar figure takes part (a row of n/a has nothing to add up)
  const states = (r) => !!r && /\$\d|under \$0\.01/.test(r.detail);
  const overlap = [t, step, coldInfo].filter(states);
  if (overlap.length >= 2) for (const r of overlap) r.detail += ' (these figures can cover the same requests; do not add them)';
  return { rows: out, info, facts: { idle, ttl, start, cold, headless, sessionLength }, hints: hintCounts(evs) };
}
