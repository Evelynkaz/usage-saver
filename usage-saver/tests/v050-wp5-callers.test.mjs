// 0.5.0 WP5 round 6a (WP5-PLAN section 6 "Round 6a", rev 1 Step 6; invariants I5, I7, I8): every place that prices a request
// takes the request's own prompt size and the EFFECTIVE price table (the shipped one with the user's entries and the data
// folder's validated cards), and stats shows what it cannot price as unpriced, never as $0.
// Haiku 5.5's seed: base card 0.1 / 0.5 / 0.125 / 0.2 / 0.01 (input / output / write 5m / write 1h / read, USD per MTok),
// long card (prompt strictly above 100,000) 0.5 / 2.5 / 0.625 / 1 / 0.05 (5x on every component).
// FF = fails first on the pre-round tree; REG = regression pin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as acc from '../lib/accounting.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as ledger from '../lib/ledger.mjs';
import * as tel from '../lib/telemetry.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as stats from '../scripts/stats.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write } from './helpers.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const H = 'claude-haiku-5-5';
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);
const T0 = Date.UTC(2026, 10, 27, 9, 0, 0);
const M = 60000;
// a request as the accounting reads it: in / cr / cw (the 5m part cw5) / out
const rq = (ctx, o = {}) => ({ session: 's1', agent: 'main', model: H, ts: T0, in: 1000, cr: ctx - 2000, cw: 1000, cw5: 1000, cw1: 0, out: 1000, ...o });

// ---------------------------------------------------------------- one test per caller, a request at 120,000 and one at 90,000

test('FF totalsOf: a Haiku 5.5 request of 120,000 prompt tokens costs the long card (5x), one of 90,000 the base card', () => {
  // 120k: 1000 in x 0.5 + 1000 out x 2.5 + 1000 write(5m) x 0.625 + 118000 read x 0.05 = 500 + 2500 + 625 + 5900 = 9525 -> 0.009525
  // 90k: 1000 x 0.1 + 1000 x 0.5 + 1000 x 0.125 + 88000 x 0.01 = 100 + 500 + 125 + 880 = 1605 -> 0.001605
  near(acc.totalsOf([rq(120000)], PRICES).usd, 0.009525);
  near(acc.totalsOf([rq(90000)], PRICES).usd, 0.001605);
  near(acc.totalsOf([rq(120000), rq(90000)], PRICES).usd, 0.01113);
  // 100,000 exactly is NOT above the step: 1000 x 0.1 + 1000 x 0.5 + 1000 x 0.125 + 98000 x 0.01 = 100 + 500 + 125 + 980 = 1705
  near(acc.totalsOf([rq(100000)], PRICES).usd, 0.001705);
});

test('FF carry: the write at the first later request\'s card, each later read at the card of its own prompt', () => {
  const list = [rq(50000, { ts: T0 }), rq(120000, { ts: T0 + M }), rq(90000, { ts: T0 + 2 * M }), rq(120000, { ts: T0 + 3 * M })];
  // 10,000 tokens: write 5m at the 120k card 0.625, reads 0.01 (90k) and 0.05 (120k): 10000 x (0.625 + 0.01 + 0.05) / 1e6
  const c = acc.carry(list, T0, 10000, PRICES);
  near(c.usd, 0.00685);
  assert.equal(c.later, 3);
  // all at 90k: 10000 x (0.125 + 0.01 x 2) / 1e6, the figure of today
  near(acc.carry([rq(50000, { ts: T0 }), rq(90000, { ts: T0 + M }), rq(90000, { ts: T0 + 2 * M }), rq(90000, { ts: T0 + 3 * M })], T0, 10000, PRICES).usd, 0.00145);
  // a later request on an unpriced model: no dollar, never a guess
  assert.equal(acc.carry([rq(50000), rq(120000, { ts: T0 + M }), rq(90000, { ts: T0 + 2 * M, model: 'claude-haiku-9-9' })], T0, 10000, PRICES).usd, null);
});

test('FF readBackTrip: the context re-read and the output at the card of the request\'s own prompt', () => {
  // 120k: 120000 x 0.05 + 1000 x 2.5 = 6000 + 2500 = 8500 -> 0.0085; 90k: 90000 x 0.01 + 1000 x 0.5 = 900 + 500 = 1400 -> 0.0014
  near(acc.readBackTrip({ req: rq(120000) }, PRICES), 0.0085);
  near(acc.readBackTrip({ req: rq(90000) }, PRICES), 0.0014);
});

test('FF dietRow: S saved at the first request\'s write price, then at each later request\'s read price, again at each compaction (w_i - r_i), each at its own card', () => {
  const S = 10000;
  const list = [rq(120000, { ts: T0 }), rq(90000, { ts: T0 + M }), rq(120000, { ts: T0 + 2 * M, compact: { ts: T0 + 2 * M } })];
  // w0 = 0.625 (long); reads: 0.01 (90k) + 0.05 (120k); the compaction at the 120k request: S x (0.625 - 0.05)
  // = 10000 x (0.625 + 0.01 + 0.05) + 10000 x 0.575 = 6850 + 5750 = 12600 -> 0.0126
  const row = acc.dietRow({ session: 's1', agent: 'main', loop: 'agent', estSavedTokens: S }, list, PRICES);
  near(row.usdSaved, 0.0126);
  // the same loop all at 90k: 10000 x (0.125 + 0.01 x 2) + 10000 x (0.125 - 0.01) = 1450 + 1150 = 2600 -> 0.0026
  near(acc.dietRow({ session: 's1', agent: 'main', loop: 'agent', estSavedTokens: S }, [rq(90000), rq(90000, { ts: T0 + M }), rq(90000, { ts: T0 + 2 * M, compact: { ts: 1 } })], PRICES).usdSaved, 0.0026);
  // request 0 under 100k, the compaction request above it: the compaction re-writes S at the compaction request's own write
  // price (0.625), not request 0's (0.125): 10000 x (0.125 + 0.05) + 10000 x (0.625 - 0.05) = 1750 + 5750 = 7500 -> 0.0075
  near(acc.dietRow({ session: 's1', agent: 'main', loop: 'agent', estSavedTokens: S }, [rq(90000, { ts: T0 }), rq(120000, { ts: T0 + M, compact: { ts: T0 + M } })], PRICES).usdSaved, 0.0075);
  // a ToolSearch round trip: the context of the searching request read again (its own card) + 80 output tokens
  const ts = rq(120000, { ts: T0, uses: [{ tool: 'ToolSearch' }] });
  const used = rq(90000, { ts: T0 + M, uses: [{ tool: 'Grep' }] });
  const ev = { session: 's1', agent: 'main', loop: 'agent', estSavedTokens: 0, pool: { deferred: ['Grep'] } };
  // 120000 x 0.05 + 80 x 2.5 = 6000 + 200 = 6200 -> 0.0062 (the 120k card, not the 90k one of the request that used the tool)
  near(acc.dietRow(ev, [ts, used], PRICES).usdCounter, 0.0062);
  // a request of the loop with no price leaves the figure unpriced
  const bad = acc.dietRow({ session: 's1', agent: 'main', loop: 'agent', estSavedTokens: S }, [rq(120000), rq(90000, { model: 'claude-haiku-9-9', ts: T0 + M })], PRICES);
  assert.equal(bad.usdSaved, null);
  assert.equal(bad.usdCounter, null);
});

test('FF lapses: the re-write at the card of the request\'s prompt, the successor at the card of its 80,000-token handoff', () => {
  const lap = (ctx) => acc.lapses([rq(ctx, { ts: T0, cr: ctx - 2000 }), { ...rq(ctx, { ts: T0 + 7 * M }), in: 0, cr: 0, cw: ctx, cw5: ctx, cw1: 0 }], PRICES)[0];
  // 120k: 120000 x (0.625 - 0.05) / 1e6 = 0.069; the successor 80000 x 0.125 (round B F10: at the loop's own lifetime, 5m here, the 5m write of
  // the base card, 80k is under the step) = 0.01 (it was 80000 x 0.2, the 1h write, = 0.016)
  near(lap(120000).usd, 0.069);
  near(lap(120000).successorUsd, 0.01);
  // 90k: 90000 x (0.125 - 0.01) / 1e6 = 0.01035
  near(lap(90000).usd, 0.01035);
});

test('FF ttlReplay: each request\'s prefix and rest at the card of its own prompt', () => {
  const list = [rq(120000, { ts: T0 }), rq(90000, { ts: T0 + M })];
  const r = acc.ttlReplay(list, PRICES);
  // 5m: request 1 writes all 120000 at 0.625 = 75000; request 2 is warm: prefix min(120000, 90000) = 90000 read at 0.01 = 900
  near(r['5m'], (75000 + 900) / 1e6);
  // 1h: request 1 writes 120000 at 1.0 = 120000; request 2 as above
  near(r['1h'], (120000 + 900) / 1e6);
});

test('FF compactionBlock: the tokens written again at the card of the request\'s prompt', () => {
  const at = (ctx) => acc.compactionBlock({ requests: [rq(ctx, { in: 0, cr: 0, cw: ctx, cw5: ctx, cw1: 0, compact: { ts: T0, trigger: 'auto', preTokens: 400000 } })], events: [], prices: PRICES }).list[0].usd;
  near(at(120000), 0.075, '120000 x 0.625 / 1e6');
  near(at(90000), 0.01125, '90000 x 0.125 / 1e6');
});

test('FF wakeCosts: wake and warm at the card of the context, the successor at the card of its 80,000 tokens', () => {
  const rec = (ctx) => ({ model: H, ctx, ttl: '1h' });
  // 120k: wake 120000 x 1.0 = 0.12, warm 120000 x 0.05 = 0.006; successor 80000 x 0.2 = 0.016
  const w = ledger.wakeCosts(rec(120000), PRICES);
  near(w.wakeUsd, 0.12);
  near(w.warmUsd, 0.006);
  near(w.successorUsd, 0.016);
  // 90k: wake 90000 x 0.2 = 0.018, warm 90000 x 0.01 = 0.0009
  const v = ledger.wakeCosts(rec(90000), PRICES);
  near(v.wakeUsd, 0.018);
  near(v.warmUsd, 0.0009);
  assert.deepEqual(ledger.wakeCosts({ model: 'claude-haiku-9-9', ctx: 120000, ttl: '1h' }, PRICES), { wakeUsd: null, successorUsd: null, warmUsd: null });
});

test('FF pingCosts: the ping at the card of its own prompt (ctx + its tail), the re-write and the avoided cost at the card of the context', () => {
  const p = ka.pingCosts({ ctx: 120000, model: H, ttl: '1h', outTokens: 60, prices: PRICES });
  // rewrite 120000 x 1.0 = 0.12; avoid 120000 x (1.0 - 0.05) = 0.114; ping (long card at 120,080): 120000 x 0.05 + 80 x 0.5 + 60 x 2.5 = 6190 -> 0.00619
  near(p.rewriteUsd, 0.12);
  near(p.avoidUsd, 0.114);
  near(p.pingUsd, 0.00619);
  assert.equal(p.share, Math.round((0.00619 / 0.114) * 1e4) / 1e4, 'the share, rounded to four places as before');
  // 90k: ping 90000 x 0.01 + 80 x 0.1 + 60 x 0.5 = 938 -> 0.000938; rewrite 90000 x 0.2 = 0.018
  const q = ka.pingCosts({ ctx: 90000, model: H, ttl: '1h', outTokens: 60, prices: PRICES });
  near(q.pingUsd, 0.000938);
  near(q.rewriteUsd, 0.018);
  // the context is under the step but the ping's own prompt (ctx + 80) is over it: the ping at the long card, the re-write at the base card
  const r = ka.pingCosts({ ctx: 99950, model: H, ttl: '1h', outTokens: 60, prices: PRICES });
  // 99950 x 0.05 + 80 x 0.5 + 60 x 2.5 = 4997.5 + 40 + 150 = 5187.5 -> 0.0051875, logged to six places
  assert.equal(r.pingUsd, 0.005188);
  near(r.rewriteUsd, (99950 * 0.2) / 1e6);
});

test('FF pingOutcome: the logged dollar of a ping on Haiku 5.5 above 100,000 prompt tokens is the long card\'s', () => {
  const ans = (cr) => ({ isAnswered: true, usage: { input_tokens: 80, cache_read_input_tokens: cr, cache_creation_input_tokens: 0, output_tokens: 60 } });
  // 120,000 prompt: 80 x 0.5 + 60 x 2.5 + 119920 x 0.05 = 40 + 150 + 5996 = 6186 -> 0.006186 (the base card would give 0.001237)
  near(ka.pingOutcome({ answer: ans(119920), ctx: 120000, ttl: '1h', model: H, prices: PRICES, at: T0, ms: 100 }).usd, 0.006186);
  // 90,000 prompt: 80 x 0.1 + 60 x 0.5 + 89920 x 0.01 = 8 + 30 + 899.2 = 937.2 -> 0.000937
  near(ka.pingOutcome({ answer: ans(89920), ctx: 90000, ttl: '1h', model: H, prices: PRICES, at: T0, ms: 100 }).usd, 0.000937);
});

// ---------------------------------------------------------------- the effective table: a learned card prices what the shipped one cannot

const NEWK = 'claude-newmodel-1';
const R05 = { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 };
function card(raw, prices, over = {}) {
  const c = mc.emptyCard(raw, { now: T0, ccVersion: '2.1.330' });
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: [], validatedAt: Date.now(), ccVersion: '2.1.330', fitMaxPrompt: 40000, ...(over.card || {}) };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: T0 };
  c.ccKnows = { window: true, price: true, label: true };
  const { card: _drop, ...rest } = over;
  return Object.assign(c, rest);
}

// A data folder (events file, telemetry salt) with one transcript of `rows`; cards as given.
const SID = 'c5a00000-0000-4000-8000-000000000001';
const iso = (ms) => new Date(ms).toISOString();
let mid = 0;
function row(ms, model, { cr, cw = 1000, inp = 10, out = 100 }) {
  mid++;
  return { type: 'assistant', timestamp: iso(ms), message: { id: `msg_${mid}`, model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: inp, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw }, output_tokens: out, output_tokens_details: { thinking_tokens: 5 } } } };
}
function fixture({ rows, cards = [], config = null, limits = [], events = [] }) {
  const base = tmpDir();
  const cfg = path.join(base, 'cfg');
  const own = path.join(cfg, 'plugins', 'data', 'usage-saver-usage-saver');
  fs.mkdirSync(path.join(own, 'state'), { recursive: true });
  fs.writeFileSync(path.join(own, 'state', 'telemetry-salt'), 'c'.repeat(32));
  fs.writeFileSync(path.join(own, 'events.jsonl'), events.map((e) => JSON.stringify({ session: SID, agent: null, ...e })).join('\n') + (events.length ? '\n' : ''));
  const tdir = path.join(own, 'telemetry', SID);
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, 'load1-0.jsonl'), limits.map((r) => JSON.stringify({ t: 'limits', v: 2, session: SID, load: 'load1', rate: [], ...r })).join('\n') + (limits.length ? '\n' : ''));
  for (const c of cards) write(path.join(own, 'models', mc.cardFileName(c.key)), mc.serializeCard(c));
  if (config) write(path.join(own, 'config.json'), JSON.stringify(config));
  const proj = path.join(cfg, 'projects', '-work');
  fs.mkdirSync(proj, { recursive: true });
  const main = path.join(proj, `${SID}.jsonl`);
  fs.writeFileSync(main, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { base, own, main, env: { CLAUDE_CONFIG_DIR: cfg, USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '', HOME: base } };
}
const report = (fx, argv = []) => stats.buildReport(stats.parseArgs(['--session', SID, '--transcript', fx.main, '--data', fx.own, ...argv]), fx.env);

test('FF point 1, stats total: a Haiku 5.5 request of 120,000 prompt tokens is totalled at the long card, one of 99,000 at the base card', async () => {
  // 120,000 prompt (10 in + 118,990 read + 1,000 1h write), 100 out: 10 x 0.5 + 100 x 2.5 + 1000 x 1.0 + 118990 x 0.05 = 5 + 250 + 1000 + 5949.5 = 7204.5 -> 0.0072045
  // 99,000 prompt (10 + 97,990 + 1,000): 10 x 0.1 + 100 x 0.5 + 1000 x 0.2 + 97990 x 0.01 = 1 + 50 + 200 + 979.9 = 1230.9 -> 0.0012309
  const fx = fixture({ rows: [row(T0, H, { cr: 118990 }), row(T0 + M, H, { cr: 97990 })] });
  try {
    const rep = await report(fx);
    assert.ok(!rep.error, rep.error);
    assert.ok(Math.abs(rep.totals.usd - 0.0084354) < 5e-7, String(rep.totals.usd));
    assert.equal(rep.totals.unpriced, 0);
    assert.match(stats.formatReport(rep), /est \$0\.0084 list price/);
  } finally {
    rm(fx.base);
  }
});

test('FF a request of a key priced only by a learned card is priced by it; a user price entry for the same key wins (I5)', async () => {
  // 10 in x 3 + 100 out x 15 + 1000 write(1h) x 6 + 20000 read x 0.15 = 30 + 1500 + 6000 + 3000 = 10530 -> 0.01053
  const rows = [row(T0, NEWK, { cr: 20000 })];
  const fx = fixture({ rows, cards: [card(NEWK, R05)] });
  try {
    const rep = await report(fx);
    near(rep.totals.usd, 0.01053);
    assert.equal(rep.totals.unpriced, 0);
    assert.deepEqual(rep.unpricedKeys, []);
    assert.equal(rep.notes.some((n) => /price not learned|another model's rates/.test(n)), false);
  } finally {
    rm(fx.base);
  }
  // the user's own entry (input 1, read 0.1, output 5): 10 + 500 + 2000 + 2000 = 4510 -> 0.00451
  const mine = { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 };
  const fx2 = fixture({ rows, cards: [card(NEWK, R05)], config: { version: 2, stats: { pricesPerMTok: { [NEWK]: mine } } } });
  try {
    near((await report(fx2)).totals.usd, 0.00451);
  } finally {
    rm(fx2.base);
  }
});

test('FF a key with no price is counted and named: "price not learned yet (<n> requests of <keys>)", no dollar for it, the hidden figure unknown', async () => {
  const rows = [row(T0, NEWK, { cr: 20000 }), row(T0 + M, NEWK, { cr: 20000 }), row(T0 + 2 * M, H, { cr: 90000 })];
  const limits = [{ ts: iso(T0 + 3 * M), usd: 0.5 }];
  const fx = fixture({ rows, limits });
  try {
    const rep = await report(fx);
    assert.equal(rep.totals.unpriced, 2);
    assert.deepEqual(rep.unpricedKeys, [{ key: NEWK, requests: 2, ccDefault: false }]);
    assert.ok(rep.notes.some((n) => n.startsWith(`price not learned yet (2 requests of ${NEWK})`)), JSON.stringify(rep.notes));
    assert.equal(rep.hidden.usd, null, 'the transcripts\' sum leaves the unpriced out: no subtraction');
    assert.match(rep.hidden.note, /2 request\(s\) without a price/);
    const text = stats.formatReport(rep);
    assert.match(text, /list price for the 1 priced request\(s\) \(2 request\(s\) without a price left out\)/);
    assert.match(text, /hidden requests \(summaries, precomputes\): n\/a \(2 request\(s\) without a price/);
    assert.match(text, /note: price not learned yet \(2 requests of claude-newmodel-1\)/);
  } finally {
    rm(fx.base);
  }
  // every request unpriced: the total, the agent and the model show no dollar (never $0.0000)
  const fy = fixture({ rows: [row(T0, NEWK, { cr: 20000 }), row(T0 + M, NEWK, { cr: 20000 })] });
  try {
    const rep = await report(fy);
    const text = stats.formatReport(rep, { byModel: true, byAgent: true });
    assert.match(text.split('\n')[1], /est n\/a list price \(2 request\(s\) without a price left out\)/);
    const m = text.split('\n').find((l) => l.startsWith(NEWK));
    assert.match(m, /n\/a\s*$/, m);
    assert.doesNotMatch(text.split('\n').slice(0, 3).join('\n'), /\$0\.0000/);
  } finally {
    rm(fy.base);
  }
});

test('FF a key Claude Code priced at another model\'s rates (cc-default card) is named apart, never priced', async () => {
  const cc = card(NEWK, R05, { card: { source: 'cc-default', status: 'provisional' } });
  const fx = fixture({ rows: [row(T0, NEWK, { cr: 20000 })], cards: [cc] });
  try {
    const rep = await report(fx);
    assert.equal(rep.totals.unpriced, 1);
    assert.deepEqual(rep.unpricedKeys, [{ key: NEWK, requests: 1, ccDefault: true }]);
    assert.ok(rep.notes.some((n) => n.startsWith(`priced by Claude Code at another model's rates (not used): ${NEWK}`)), JSON.stringify(rep.notes));
    assert.equal(rep.notes.some((n) => /price not learned yet/.test(n)), false);
  } finally {
    rm(fx.base);
  }
});

test('FF the fast-mode note (D13) is printed once for a selection holding a model that has a fast mode, and not for a Haiku-only one', async () => {
  const fx = fixture({ rows: [row(T0, 'claude-fable-5-2', { cr: 20000 }), row(T0 + M, 'claude-fable-5-2', { cr: 20000 })] });
  const fy = fixture({ rows: [row(T0, H, { cr: 20000 })] });
  try {
    const rep = await report(fx);
    assert.equal(rep.notes.filter((n) => n === stats.FAST_MODE_NOTE).length, 1);
    assert.match(stats.FAST_MODE_NOTE, /fast mode is not modelled: Fable \/ Mythos 5\.2 \$16 \/ \$80, Opus 5\.5 \$8 \/ \$40 per MTok input \/ output/);
    assert.equal((await report(fy)).notes.some((n) => /fast/.test(n)), false);
  } finally {
    rm(fx.base);
    rm(fy.base);
  }
});

test('FF the totals line adds Claude Code\'s estimate where the limits records cover every selected session, and not otherwise', async () => {
  const rows = [row(T0, H, { cr: 20000 })];
  const fx = fixture({ rows, limits: [{ ts: iso(T0 + M), usd: 0.0123 }, { ts: iso(T0 + 2 * M), usd: 0.0456 }] });
  const fy = fixture({ rows, limits: [{ ts: iso(T0 + M), usd: null }] });
  try {
    const rep = await report(fx);
    assert.equal(rep.claudeEstimateUsd, 0.0456, 'the last (highest) reading of the session');
    assert.match(stats.formatReport(rep).split('\n')[1], /list price · Claude Code's estimate \$0\.0456$/);
    const none = await report(fy);
    assert.equal(none.claudeEstimateUsd, null);
    assert.doesNotMatch(stats.formatReport(none), /Claude Code's estimate/);
  } finally {
    rm(fx.base);
    rm(fy.base);
  }
});

test('FF point 2: the keep-alive net of stats is labelled "net of settled periods" (a killed session\'s pings are not in it)', async () => {
  const events = [
    { ts: iso(T0), component: 'keepalive', action: 'ping', usd: 0.02, outcome: 'answered', out: 5, share: 0.04 },
    { ts: iso(T0 + M), component: 'keepalive', action: 'settled', outcome: 'bridged', pingUsd: 0.02, avoidUsd: 0.5, netUsd: 0.48 },
  ];
  const fx = fixture({ rows: [row(T0, H, { cr: 20000 })], events });
  try {
    const line = stats.formatReport(await report(fx)).split('\n').find((l) => l.includes('  keep-alive: '));
    assert.match(line, /re-writes avoided \$0\.5000 · net of settled periods \$0\.4800$/);
  } finally {
    rm(fx.base);
  }
});

test('REG point 3: a known model with no card and prompts under its step: the total equals the hand-computed base-card figure, nothing is unpriced, and no engine reading gives the "no reading" note', async () => {
  const fx = fixture({ rows: [row(T0, H, { cr: 30000 }), row(T0 + M, 'claude-fable-5-2', { cr: 60000 })] });
  try {
    const rep = await report(fx);
    // Haiku 30,000 prompt... 10 x 0.1 + 100 x 0.5 + 1000 x 0.2 + 30000 x 0.01 = 1 + 50 + 200 + 300 = 551; Fable at its table card (no step)
    const fable = tel.priceFor('claude-fable-5-2', PRICES);
    const expect = (551 + 10 * fable.input + 100 * fable.output + 1000 * fable.cacheWrite1h + 60000 * fable.cacheRead) / 1e6;
    near(rep.totals.usd, Math.round(expect * 1e6) / 1e6 + 0, 'to the 6-digit rounding of totalsOf');
    assert.equal(rep.totals.unpriced, 0);
    assert.equal(rep.hidden.note, 'no reading of the engine cost counter');
  } finally {
    rm(fx.base);
  }
});

test('REG the shipped config is untouched by pricing: priceFor on the shipped table with a size gives the base card for a model with no step', () => {
  for (const id of Object.keys(PRICES)) {
    if (PRICES[id].longPrompt) continue;
    assert.equal(tel.priceFor(id, PRICES, 900000), PRICES[id], `${id}: the entry itself at any size`);
  }
  assert.ok(ROOT);
});
