// 0.5.0 WP5 round 6b (WP5-PLAN rev 1 Step 7, D8, section 6 Round 6b; invariants I6, I8): the counterfactual replay prices
// each request at the card of its own prompt size from the effective table (user > learned > seed), takes the loop's
// window from the card (observed), else the shipped table (seed), else the labelled fallback, and never prices a
// request whose model has no price. Also the three small items of the round-6a review: audit advice wording, a lever
// group with no price in the JSON, the lever tables' n/a test.
// FF = fails first on the pre-round tree; REG = regression pin (passes before and after, named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as cf from '../scripts/counterfactual.mjs';
import * as stats from '../scripts/stats.mjs';
import * as audit from '../scripts/audit.mjs';
import * as acc from '../lib/accounting.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as core from '../lib/core.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, isolatedEnv } from './helpers.mjs';

const T0 = Date.UTC(2026, 10, 27, 8, 0, 0);
const M = 60000;
const NOW = T0;
const CTX = { now: NOW, ccVersion: '2.1.330' };

// A model with a 5x step above 100,000 prompt tokens, and one without (round numbers, so the arithmetic below is by hand).
const BIG = 'claude-bigmodel-1';
const FLAT = 'claude-flatmodel-1';
const STEPPED = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, longPrompt: { abovePromptTokens: 100000, input: 50, output: 250, cacheWrite5m: 62.5, cacheWrite1h: 100, cacheRead: 5 } };
const PLAIN = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
const PRICES = { [BIG]: STEPPED, [FLAT]: PLAIN };
const SHIPPED = DEFAULTS.models;
const SHIPPED_PRICES = DEFAULTS.stats.pricesPerMTok;

// One request of a loop: `cr` and `cw` (1h writes) make the prompt (in 0).
const rq = (i, model, { cr = 0, cw = 0, out = 1000, session = 's1', agent = null } = {}) => ({ session, agent, ts: T0 + i * M, model, in: 0, cr, cw, cw5: 0, cw1: cw, out, think: 0, compact: null });
// A loop whose prompts grow by `grow` from `start`: `n` requests.
function grows(model, { start = 100000, grow = 20000, n = 7, session = 's1', agent = null } = {}) {
  const out = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    if (i) ctx += grow;
    out.push(rq(i, model, i ? { cr: ctx - grow, cw: grow, session, agent } : { cw: ctx, session, agent }));
  }
  return out;
}
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);

// ---------------------------------------------------------------- D8: each request at the card of its own prompt size

test('FF D8: a request above the price step is priced on the long card for every component, at the prompt of THAT request; a model without a step is the one-card arithmetic (REG I8)', () => {
  // r0: prompt 90,000 (cw 90,000 at 1h), out 1,000. r1: prompt 120,000 (cr 90,000 + cw 30,000), out 1,000. No compaction (F huge).
  const reqs = [rq(0, BIG, { cw: 90000 }), rq(1, BIG, { cr: 90000, cw: 30000 })];
  const L = cf.inputsFrom({ requests: reqs, prices: PRICES }).loops[0];
  const C = cf.simulate(L, 1e9, 'native', cf.CENTRAL, { mult: 1 });
  // r0 at the base card: write 90,000 x 20 = 1.80; out 1,000 x 50 = 0.05.
  // r1 (120,000 > 100,000: the long card): read 90,000 x 5 = 0.45; write 30,000 x 100 = 3.00; out 1,000 x 250 = 0.25.
  near(C.usd, 1.8 + 0.05 + 0.45 + 3.0 + 0.25, 'stepped model');
  // the same loop on a model with no step: r0 1.80 + 0.05; r1 read 90,000 x 1 = 0.09, write 30,000 x 20 = 0.60, out 0.05 (the old one-card figure).
  const flat = cf.inputsFrom({ requests: [rq(0, FLAT, { cw: 90000 }), rq(1, FLAT, { cr: 90000, cw: 30000 })], prices: PRICES }).loops[0];
  near(cf.simulate(flat, 1e9, 'native', cf.CENTRAL, { mult: 1 }).usd, 1.8 + 0.05 + 0.09 + 0.6 + 0.05, 'a model with no step');
  // under the step on both requests: the base card throughout (r1 prompt 100,000 is not above the step)
  const edge = cf.inputsFrom({ requests: [rq(0, BIG, { cw: 90000 }), rq(1, BIG, { cr: 90000, cw: 10000 })], prices: PRICES }).loops[0];
  near(cf.simulate(edge, 1e9, 'native', cf.CENTRAL, { mult: 1 }).usd, 1.8 + 0.05 + 0.09 + 0.2 + 0.05, 'at the step: strictly above only');
});

test('FF D8: the replay prices a request at the card of its SIMULATED prompt: a lapse and a stub change the prompt, hence the card', () => {
  // Lapse at r1 (gap 2 h over the 1h TTL): sysA = 5,500 (no cache read in r0: the default prefix) is read, the rest of the old
  // context is written again at 1h. r0 prompt 90,000 cw; r1: cr 90,000 + cw 30,000, 2 h later. Simulated prompt of r1 = 120,000 (long card):
  // read sysA 5,500 x 5 = 0.0275; rewrite (90,000 - 5,500) x 100 = 8.45; growth 30,000 x 100 = 3.0; out 0.25; r0 1.8 + 0.05.
  const reqs = [rq(0, BIG, { cw: 90000 }), { ...rq(0, BIG, { cr: 90000, cw: 30000 }), ts: T0 + 2 * 3600000 }];
  const L = cf.inputsFrom({ requests: reqs, prices: PRICES }).loops[0];
  assert.equal(L.sysPrefix, 5500);
  const C = cf.simulate(L, 1e9, 'native', cf.CENTRAL, { mult: 1 });
  near(C.usd, 1.8 + 0.05 + 0.0275 + 8.45 + 3.0 + 0.25, 'lapse at the long card');
  assert.equal(C.nLapse, 1);
});

// ---------------------------------------------------------------- D8: the native summary request

test('FF F1: the CENTRAL summary size is the fit on real compaction boundaries (160.292 x pre^0.369 chars) / 2.64 chars per token x 2 for thinking; the cheap end is the mixed fit (9.701 x pre^0.572 / 3.0, no thinking), the dear end 19,250 tokens at any size', () => {
  assert.equal(cf.SUMMARY_IN, 7300);
  assert.deepEqual([cf.CENTRAL.sumFit.a, cf.CENTRAL.sumFit.b, cf.CENTRAL.sumCpt, cf.CENTRAL.sumThink, cf.CENTRAL.summaryFixed], [160.292, 0.369, 2.64, 2, null]);
  assert.equal(cf.SUMMARY_AT, undefined);
  assert.equal(cf.SUMMARY_OUT, undefined);
  // central: round(160.292 x pre^0.369 / 2.64 x 2): 400,000 -> 14,174 tokens; 180,000 -> 10,557
  assert.equal(cf.summaryOutAt(400000, cf.CENTRAL), 14174);
  assert.equal(cf.summaryOutAt(180000, cf.CENTRAL), 10557);
  // the cheap end: round(9.701 x pre^0.572 / 3.0): 400,000 -> 5,177 (15,531 chars); 180,000 -> 3,279
  const cheap = { ...cf.CENTRAL, sumFit: cf.SUMMARY_FIT_MIXED, sumCpt: 3, sumThink: 1 };
  assert.deepEqual([cf.SUMMARY_FIT_MIXED.a, cf.SUMMARY_FIT_MIXED.b], [9.701, 0.572]);
  assert.equal(cf.summaryOutAt(400000, cheap), 5177);
  assert.equal(cf.summaryOutAt(180000, cheap), 3279);
  assert.equal(cf.summaryOutAt(400000, { ...cf.CENTRAL, summaryFixed: 19250 }), 19250);
  assert.equal(cf.summaryOutAt(1000, { ...cf.CENTRAL, summaryFixed: 19250 }), 19250, 'the dear end is the same at any size');
  const g = cf.grid();
  assert.equal(g.length, 128);
  assert.ok(g.every((P) => (P.summaryFixed === null && P.sumFit === cf.SUMMARY_FIT_MIXED && P.sumCpt === 3 && P.sumThink === 1) || P.summaryFixed === 19250), 'every point is the cheap end or the fixed 19,250 end');
  assert.ok(g.some((P) => P.summaryFixed === 19250) && g.some((P) => P.sumFit === cf.SUMMARY_FIT_MIXED && P.summaryFixed === null));
  // the central is never below the cheap end at the sizes of a real loop; the printed range always holds it (range() takes the central into its min and max)
  for (const pre of [100000, 400000, 800000]) assert.ok(cf.summaryOutAt(pre, cf.CENTRAL) >= cf.summaryOutAt(pre, cheap), `central >= cheap end at ${pre}`);
});

test('FF D8: a native summary = mult x (context read + 7,300 uncached input + the fitted output), priced at the card of (context + 7,300)', () => {
  // The loop's model window is 200,000 (shipped-style table): fires at (200,000 - 33,000) x 0.96 (no measured ratio) = 160,320.
  // Prompts: 100,000, 120,000, 140,000, 160,000, 180,000 (>= 160,320: native pending), 200,000 (the request that pays the summary).
  const models = { [BIG]: { family: 'opus', class: 'r10', window: 200000 } };
  const input = cf.inputsFrom({ requests: grows(BIG, { n: 6 }), prices: PRICES, models, shipped: models });
  const L = input.loops[0];
  assert.equal(L.window, 200000);
  const F = (200000 - cf.ENGINE_MARGIN) * L.ratio;
  near(F, 160320, 'firing point');
  const C = cf.simulate(L, F, 'native', cf.CENTRAL, { mult: 2 });
  assert.equal(C.nNative, 1);
  // context at the compaction: 180,000 -> summary prompt 187,300 (> 100,000: the long card: read 5, input 50, output 250);
  // output = round(160.292 x 180,000^0.369 / 2.64 x 2) = 10,557 tokens (the central, F1)
  near(C.summary, 2 * (180000 * 5 + 7300 * 50 + 10557 * 250) / 1e6, 'summary request');
  // the same with the cheap end (mixed fit at 3.0, no thinking: 3,279 tokens) and the fixed end
  const lo = cf.simulate(L, F, 'native', { ...cf.CENTRAL, sumFit: cf.SUMMARY_FIT_MIXED, sumCpt: 3, sumThink: 1 }, { mult: 2 });
  near(lo.summary, 2 * (180000 * 5 + 7300 * 50 + 3279 * 250) / 1e6, 'the cheap end');
  const hi = cf.simulate(L, F, 'native', { ...cf.CENTRAL, summaryFixed: 19250 }, { mult: 2 });
  near(hi.summary, 2 * (180000 * 5 + 7300 * 50 + 19250 * 250) / 1e6, 'fixed 19,250');
  // a model with no step: the one card
  const fl = cf.inputsFrom({ requests: grows(FLAT, { n: 6 }), prices: PRICES, models: { [FLAT]: { family: 'opus', class: 'r10', window: 200000 } } }).loops[0];
  near(cf.simulate(fl, F, 'native', cf.CENTRAL, { mult: 2 }).summary, 2 * (180000 * 1 + 7300 * 10 + 10557 * 50) / 1e6, 'flat card summary');
});

// ---------------------------------------------------------------- F2: the replay's central figures, pinned by hand

test('FF F2 (a): the reviewer\'s small loop, term by term: the request after a compaction is priced at the BASE card, the summary at the card of (context + 7,300)', () => {
  // A stepped model (5x above 100,000 prompt tokens), window 200,000: F = (200,000 - 33,000) x 0.96 = 160,320. Six requests:
  // prompts 100,000, 120,000, 140,000, 160,000, 180,000, 200,000 (1,000 output each; writes at 1h; no gap over the TTL).
  // Base card (per MTok): write 20, read 1, output 50. Long card: write 100, read 5, input 50, output 250. mult 2 (native).
  //  r0  (100,000: base, not strictly above the step): write 100,000 x 20 = 2.00; out 1,000 x 50 = 0.05
  //  r1..r4 (prompts 120,000..180,000: long): read 100,000 + 120,000 + 140,000 + 160,000 = 520,000 x 5 = 2.60; growth 4 x 20,000 x 100 = 8.00;
  //       out 4 x 1,000 x 250 = 1.00. After r4 the context is 180,000 >= F: a native summary is pending.
  //  r5  (the request after the compaction): the context it leaves is K = 52,000 (main), its prompt 52,000 + 20,000 = 72,000: the BASE card:
  //       out 1,000 x 50 = 0.05; read of the prefix 5,500 (the default: no cache read in r0) x 1 = 0.0055;
  //       rewrite (52,000 - 5,500) x 20 = 0.93; growth 20,000 x 20 = 0.40
  //  the summary request: 2 x (180,000 x 5 + 7,300 x 50 + 10,557 x 250) / 1e6 = 2 x 3.904 = 7.8085  (the card of 187,300: long;
  //       10,557 = round(160.292 x 180,000^0.369 / 2.64 x 2))
  //  total = 2.00 + 0.05 + 2.60 + 8.00 + 1.00 + 0.05 + 0.0055 + 0.93 + 0.40 + 7.8085 = 22.844
  const models = { [BIG]: { family: 'opus', class: 'r10', window: 200000 } };
  const L = cf.inputsFrom({ requests: grows(BIG, { n: 6 }), prices: PRICES, models, shipped: models }).loops[0];
  const F = (L.window - cf.ENGINE_MARGIN) * L.ratio;
  near(F, 160320, 'firing point');
  const C = cf.simulate(L, F, 'native', cf.CENTRAL, { mult: 2 });
  assert.equal(C.nNative, 1);
  near(C.summary, 7.8085, 'summary request');
  near(C.cmp, 0.93, 'rewrite of the post-compaction context at the base card');
  near(C.out, 0.05 + 1.0 + 0.05, 'output: r5 at the base card (not 0.25)');
  near(C.usd, 22.844, 'the whole loop');
});

test('FF F2 (c): a summary whose context is under the step but whose request (context + 7,300) is above it is priced on the long card', () => {
  // window 130,000: F = 97,000 x 0.96 = 93,120. Prompts 80,000, 95,000 (>= F: native pending), 100,000. mult 2.
  //  r0 80,000 (base): write 80,000 x 20 = 1.60, out 0.05. r1 95,000 (base: not above 100,000): read 80,000 x 1 = 0.08, growth 15,000 x 20 = 0.30, out 0.05.
  //  r2 (after the compaction, prompt 52,000 + 5,000: base): out 0.05, read 5,500 x 1 = 0.0055, rewrite 46,500 x 20 = 0.93, growth 5,000 x 20 = 0.10.
  //  summary: context 95,000 (base) but the request is 95,000 + 7,300 = 102,300 > 100,000: the LONG card:
  //  2 x (95,000 x 5 + 7,300 x 50 + 8,339 x 250) / 1e6 = 5.8495   (8,339 = round(160.292 x 95,000^0.369 / 2.64 x 2));
  //  at the base card it would be 2 x (95,000 + 73,000 + 8,339 x 50) / 1e6 = 1.1699.  Total = 3.1655 + 5.8495 = 9.015
  const models = { [BIG]: { family: 'opus', class: 'r10', window: 130000 } };
  const reqs = [rq(0, BIG, { cw: 80000 }), rq(1, BIG, { cr: 80000, cw: 15000 }), rq(2, BIG, { cr: 95000, cw: 5000 })];
  const L = cf.inputsFrom({ requests: reqs, prices: PRICES, models, shipped: models }).loops[0];
  const F = (L.window - cf.ENGINE_MARGIN) * L.ratio;
  near(F, 93120, 'firing point');
  assert.equal(cf.summaryOutAt(95000, cf.CENTRAL), 8339);
  const C = cf.simulate(L, F, 'native', cf.CENTRAL, { mult: 2 });
  assert.equal(C.nNative, 1);
  near(C.summary, 5.8495, 'the summary on the long card');
  near(C.usd, 9.015, 'the whole loop');
});

test('FF F2 (b): the whole replay of one loop with native compactions (with the plugin / without / the saving) to 1e-4', () => {
  // A model with no step (write 20, read 1, input 10, output 50 per MTok), 40 requests from 30,000 by 20,000 (1,000 out each, 1h writes),
  // window 1,000,000; the plugin applied 333,000 (F = (333,000 - 33,000) x 0.96 = 288,000); no plugin: the model's own window
  // (F = 928,320, never reached: the last prompt is 810,000).
  // WITHOUT (no compaction): write 30,000 x 20 = 0.60; out 40 x 1,000 x 50 = 2.00; growth 39 x 20,000 x 20 = 15.60;
  //   reads 30,000 + 50,000 + ... + 790,000 (39 terms, mean 410,000) = 15,990,000 x 1 = 15.99;  total 34.19
  // WITH (central, mult 1.67): the context passes F at 290,000 after r13, again at 292,000 after r25 and r37 (each compaction leaves
  //   K = 52,000, the next request grows it by 20,000: r14, r26, r38 read nothing of the old context and pay 5,500 x 1 + 46,500 x 20 = 0.9355).
  //   fresh 0.60; out 2.00; growth 39 x 0.40 = 15.60;
  //   reads: r1..r13 30,000..270,000 = 1,950,000; r15..r25 72,000..272,000 = 1,892,000; r27..r37 the same 1,892,000; r39 72,000;
  //          sum 5,806,000 x 1 = 5.806;  post-compaction requests 3 x 0.9355 = 2.8065
  //   without summaries 0.60 + 2.00 + 15.60 + 5.806 + 2.8065 = 26.8125
  //   summaries 1.67 x (ctx x 1 + 7,300 x 10 + out x 50) / 1e6, out = round(160.292 x ctx^0.369 / 2.64 x 2):
  //   ctx 290,000, out 12,588: 1.67 x (290,000 + 73,000 + 629,400 = 992,400) / 1e6 = 1.657308;
  //   ctx 292,000, out 12,620: 1.67 x (292,000 + 73,000 + 631,000 = 996,000) / 1e6 = 1.66332, twice;  sum 4.983948
  //   with = 26.8125 + 4.983948 = 31.796448;  saving = 34.19 - 31.796448 = 2.393552
  const models = { [FLAT]: { family: 'opus', class: 'r10', window: 1000000 } };
  const ev = [{ ts: new Date(T0 - 1000).toISOString(), session: 's1', component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000' } }];
  const input = cf.inputsFrom({ requests: grows(FLAT, { start: 30000, grow: 20000, n: 40 }), events: ev, prices: PRICES, models, shipped: models });
  assert.deepEqual([input.loops[0].winOn, input.loops[0].winOff], [333000, 1000000]);
  assert.deepEqual([12588, 12620].map((p, i) => cf.summaryOutAt([290000, 292000][i], cf.CENTRAL)), [12588, 12620]);
  const e = cf.evaluate(input, cf.CENTRAL);
  assert.ok(Math.abs(e.on - 31.796448) < 1e-4, `with the plugin ${e.on}`);
  assert.ok(Math.abs(e.off - 34.19) < 1e-4, `without ${e.off}`);
  assert.ok(Math.abs(e.saving - 2.393552) < 1e-4, `saving ${e.saving}`);
  assert.equal(e.parts.on.nNative, 3);
  assert.equal(e.parts.off.nNative, 0);
});

// ---------------------------------------------------------------- D8: the window of each loop

const cardOf = (key, tokens) => {
  const c = mc.emptyCard(key, CTX);
  c.window = { tokens, at: NOW, from: 'session' };
  return c;
};
const prices3 = { ...SHIPPED_PRICES, 'claude-gw-1': PLAIN, 'claude-gw-2': PLAIN };

test('FF D8: a loop\'s window is the key\'s card window (observed), else the shipped table\'s (seed), else the labelled fallback; every window is capped at the loop\'s own', () => {
  // card beats seed; a 1M user window in both worlds is capped at the Haiku 4.5 agent's own 200,000
  const reqs = [...grows('claude-opus-5-5', { n: 4, start: 50000, grow: 1000 }), ...grows('claude-haiku-4-5', { n: 4, start: 50000, grow: 1000, agent: 'a1' })];
  const ev = [{ ts: new Date(T0).toISOString(), session: 's1', component: 'lifecycle', action: 'respected-user-value', name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: '1000000' }];
  const input = cf.inputsFrom({ requests: reqs, events: ev, prices: prices3, models: SHIPPED, shipped: SHIPPED, cards: [cardOf('claude-haiku-4-5', 200000)] });
  const by = Object.fromEntries(input.loops.map((L) => [L.agent, L]));
  assert.deepEqual([by.main.window, by.main.windowFrom, by.main.winOn, by.main.winOff], [1000000, 'seed', 1000000, 1000000]);
  assert.deepEqual([by.a1.window, by.a1.windowFrom, by.a1.winOn, by.a1.winOff], [200000, 'card', 200000, 200000], 'the agent is capped at its own window inside a 1M main session');
  // a card window that differs from the seed wins (the table is only the fallback)
  const c2 = cf.inputsFrom({ requests: grows('claude-haiku-4-5', { n: 3, start: 50000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED, cards: [cardOf('claude-haiku-4-5', 250000)] }).loops[0];
  assert.deepEqual([c2.window, c2.windowFrom], [250000, 'card']);
  // seed only
  const sd = cf.inputsFrom({ requests: grows('claude-haiku-4-5', { n: 3, start: 50000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED }).loops[0];
  assert.deepEqual([sd.window, sd.windowFrom], [200000, 'seed']);
  // the dated spelling finds the same card and seed (the key is the normalised id)
  const dated = cf.inputsFrom({ requests: grows('claude-haiku-4-5-20251001', { n: 3, start: 50000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED, cards: [cardOf('claude-haiku-4-5', 222000)] }).loops[0];
  assert.deepEqual([dated.window, dated.windowFrom], [222000, 'card']);
});

test('FF D8: a prompt above the seed window means the session ran at the 1M window (maxWindow); a user models entry with no window still gets the shipped window (the four-argument rule); no fact at all is the labelled 1M fallback', () => {
  const o46 = 'claude-opus-4-6';
  const small = cf.inputsFrom({ requests: grows(o46, { n: 3, start: 50000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED }).loops[0];
  assert.equal(small.window, 200000);
  const big = cf.inputsFrom({ requests: grows(o46, { n: 3, start: 450000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED }).loops[0];
  assert.deepEqual([big.window, big.windowFrom], [1000000, 'seed'], 'a 450,000 prompt cannot have run in 200,000');
  // the user's own entry (no window) replaces the seed entry whole: the shipped table's window stands in
  const mine = { ...SHIPPED, [o46]: { family: 'opus', class: 'r05', source: 'user' } };
  const u = cf.inputsFrom({ requests: grows(o46, { n: 3, start: 50000 }), prices: prices3, models: mine, shipped: SHIPPED }).loops[0];
  assert.deepEqual([u.window, u.windowFrom], [200000, 'seed']);
  const noShipped = cf.inputsFrom({ requests: grows(o46, { n: 3, start: 50000 }), prices: prices3, models: mine }).loops[0];
  assert.deepEqual([noShipped.window, noShipped.windowFrom], [cf.DEFAULT_WINDOW, 'assumed']);
  // a model nobody knows a window for: the fallback, named
  const g = cf.inputsFrom({ requests: grows('claude-gw-2', { n: 3, start: 50000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED });
  assert.deepEqual([g.loops[0].window, g.loops[0].windowFrom], [cf.DEFAULT_WINDOW, 'assumed']);
  assert.deepEqual(g.windowsAssumed, ['claude-gw-2']);
  // a card window below the loop's own prompts cannot be the window: the fallback, named
  const bad = cf.inputsFrom({ requests: grows('claude-gw-1', { n: 3, start: 300000 }), prices: prices3, models: SHIPPED, shipped: SHIPPED, cards: [cardOf('claude-gw-1', 200000)] }).loops[0];
  assert.deepEqual([bad.window, bad.windowFrom], [cf.DEFAULT_WINDOW, 'assumed']);
});

test('FF D8: --off-window is capped at each loop\'s own window; without it the no-plugin window is the loop\'s own', () => {
  const reqs = [...grows('claude-opus-5-5', { n: 3, start: 50000 }), ...grows('claude-haiku-4-5', { n: 3, start: 50000, agent: 'a1' })];
  const flag = cf.inputsFrom({ requests: reqs, prices: prices3, models: SHIPPED, shipped: SHIPPED, offWindow: 750000 });
  const by = (i) => Object.fromEntries(i.loops.map((L) => [L.agent, L]));
  assert.deepEqual([by(flag).main.winOff, by(flag).a1.winOff], [750000, 200000]);
  assert.equal(flag.windows.on.get('s1'), 750000, 'the nominal per-session value is unchanged');
  const none = cf.inputsFrom({ requests: reqs, prices: prices3, models: SHIPPED, shipped: SHIPPED });
  assert.deepEqual([by(none).main.winOff, by(none).a1.winOff, by(none).main.winOn, by(none).a1.winOn], [1000000, 200000, 1000000, 200000]);
  assert.equal(none.windows.on.get('s1'), cf.DEFAULT_WINDOW);
  // the 433,000 of the plugin is the Opus loop's, and the agent is held to 200,000
  const ev = [{ ts: new Date(T0 - 1000).toISOString(), session: 's1', component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } }];
  const on = cf.inputsFrom({ requests: reqs, events: ev, prices: prices3, models: SHIPPED, shipped: SHIPPED });
  assert.deepEqual([by(on).main.winOn, by(on).a1.winOn, by(on).main.winOff, by(on).a1.winOff], [433000, 200000, 1000000, 200000]);
});

// ---------------------------------------------------------------- never a figure for a request with no price

test('FF a request whose model has no price is in no figure: counted by key, never priced at a guess or at 0; a loop with nothing priced is "not estimated"', () => {
  const NOPE = 'claude-nope-9';
  const priced = grows(FLAT, { n: 4, start: 50000, grow: 1000 });
  const un = [rq(10, NOPE, { cr: 40000, cw: 100, session: 's1', agent: 'g' }), rq(11, NOPE, { cr: 40100, cw: 100, session: 's1', agent: 'g' })];
  const input = cf.inputsFrom({ requests: [...priced, ...un], prices: PRICES, models: SHIPPED, shipped: SHIPPED });
  assert.equal(input.unpriced, 2);
  assert.deepEqual(input.unpricedKeys, [{ key: NOPE, requests: 2 }]);
  assert.equal(input.loops.length, 1, 'the unpriced loop is not replayed');
  const sc = cf.scenario(input, cf.CENTRAL);
  const v = cf.counterfactual(input, { actualUsd: sc.usd - sc.parts.summary }); // the bill the replay reproduces: no calibration misfit
  assert.equal(v.notEstimated, null);
  assert.equal(v.counts.unpriced, 2);
  assert.deepEqual(v.unpricedKeys, [{ key: NOPE, requests: 2 }]);
  assert.equal(v.counts.requests, 4, 'the replay holds the priced requests only');
  const text = cf.formatCounterfactual(v).join('\n');
  assert.match(text, /left out: 2 request\(s\) on models without a price \(claude-nope-9: not estimated; set stats\.pricesPerMTok\.<model>\)/);
  // nothing priced at all: an error, no $0
  const only = cf.counterfactual(cf.inputsFrom({ requests: un, prices: PRICES, models: SHIPPED, shipped: SHIPPED }), { actualUsd: 0 });
  assert.match(only.error, /no priced requests to replay/);
  assert.deepEqual(only.unpricedKeys, [{ key: NOPE, requests: 2 }]);
  const t2 = cf.formatCounterfactual(only).join('\n');
  assert.match(t2, /not estimated: no priced requests to replay/);
  assert.match(t2, /claude-nope-9/);
  assert.doesNotMatch(t2, /\$0\.00/);
});

test('FF the effective table: a request of a key priced only by a learned card is priced by it (its step becomes the long card); a cc-default card gives no price', () => {
  const base = core.resolveConfig({ defaults: DEFAULTS, fileText: undefined, env: { USAGE_SAVER_PROFILE: 'standard' } });
  const NEW = 'claude-newmodel-1';
  const lc = mc.emptyCard(NEW, CTX);
  lc.card = { in: 3, w5: 3.75, w1: 6, cr: 0.3, out: 15, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 0, inferred: [], validatedAt: NOW, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  lc.class = { value: 'r10', readShare: 0.1, at: NOW };
  lc.step = { lo: 99000, hi: 101000, factor: 5, n: 2 };
  const dflt = mc.emptyCard('claude-sonnet-6', CTX);
  dflt.card = { in: 3, w5: 3.75, w1: 6, cr: 0.3, out: 15, fit: 'tied', status: 'validated', source: 'cc-default', n: 5, maxResidual: 0, inferred: [], validatedAt: NOW, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  const eff = mc.withCards(base.config, base.explicit, [lc, dflt], CTX);
  const reqs = [...grows(NEW, { n: 3, start: 90000, grow: 30000 }), ...grows('claude-sonnet-6', { n: 2, start: 50000, agent: 'x' })];
  const input = cf.inputsFrom({ requests: reqs, prices: eff.stats.pricesPerMTok, models: eff.models, shipped: SHIPPED, cards: [lc, dflt] });
  assert.equal(input.loops.length, 1);
  const L = input.loops[0];
  assert.deepEqual([L.cards.above, L.cards.base.input, L.cards.long.input, L.cards.long.cacheRead], [100000, 3, 15, 1.5]);
  assert.deepEqual(input.unpricedKeys, [{ key: 'claude-sonnet-6', requests: 2 }], 'a cc-default key is unpriced');
  // r0 prompt 90,000: base; r1 120,000 and r2 150,000: the long card (write 30,000 at 1h x 30 = 0.9 each, read at 1.5)
  const C = cf.simulate(L, 1e9, 'native', cf.CENTRAL, { mult: 1 });
  near(C.usd, (90000 * 6 + 1000 * 15) / 1e6 + (90000 * 1.5 + 30000 * 30 + 1000 * 75) / 1e6 + (120000 * 1.5 + 30000 * 30 + 1000 * 75) / 1e6, 'learned long card');
});

// ---------------------------------------------------------------- stats --vs-off end to end: windows by model, labels, the figures subtract

function recordsFixture() {
  const base = tmpDir('ms-wp5-cf-');
  const data = path.join(base, 'data');
  const SID = '66660000-1111-4222-8333-444444444444';
  const loop = (agent, model, { start, grow, n = 60 }) => {
    const out = [];
    let ctx = start;
    for (let i = 0; i < n; i++) {
      out.push({ t: 'req', v: 1, session: SID, agent, kind: agent ? 'subagent-oneshot' : 'main-interactive', start: T0 + i * 40000 + (agent ? 1000 : 0), model, in: 0, cr: i ? ctx : 0, cw: i ? grow : ctx, cw5: 0, cw1: i ? grow : ctx, out: 300, stop: 'end_turn' });
      if (i) ctx += grow;
    }
    return out;
  };
  const reqs = [...loop(null, 'claude-gw-1', { start: 40000, grow: 3000 }), ...loop('g2', 'claude-haiku-4-5', { start: 20000, grow: 1500 }), ...loop('g3', 'claude-gw-2', { start: 30000, grow: 2000 }), { t: 'req', v: 1, session: SID, agent: 'g4', kind: 'subagent-oneshot', start: T0 + 5000, model: 'claude-nope-9', in: 0, cr: 0, cw: 5000, cw5: 0, cw1: 5000, out: 100, stop: 'end_turn' }];
  const dir = path.join(data, 'telemetry', core.shortId(SID));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'l-0.jsonl'), reqs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(data, 'events-mod-x-0.jsonl'), '');
  write(path.join(data, 'config.json'), JSON.stringify({ version: 2, stats: { pricesPerMTok: { 'claude-gw-1': PLAIN, 'claude-gw-2': PLAIN } } }));
  const card = mc.emptyCard('claude-gw-1', { now: Date.now(), ccVersion: '2.1.330' });
  card.window = { tokens: 300000, at: Date.now(), from: 'session' };
  write(path.join(data, 'models', mc.cardFileName('claude-gw-1')), mc.serializeCard(card));
  return { base, data, SID, env: { ...isolatedEnv(base), USAGE_SAVER_DATA_DIR: '' } };
}

test('FF stats --vs-off: each loop is replayed at its card window (observed), the shipped one (seed) or the named fallback; the unpriced request is left out and named; the printed figures subtract and the share lies in its range', async () => {
  const fx = recordsFixture();
  try {
    const rep = await stats.buildReport({ ...stats.parseArgs(['--vs-off']), session: fx.SID, data: fx.data }, fx.env);
    assert.ok(!rep.error, rep.error);
    const v = rep.vsOff;
    const w = Object.fromEntries(v.windowsByModel.map((x) => [x.model, [x.window, x.from]]));
    assert.deepEqual(w, { 'claude-gw-1': [300000, 'observed'], 'claude-haiku-4-5': [200000, 'seed'], 'claude-gw-2': [1000000, 'assumed'] });
    assert.deepEqual(v.unpricedKeys, [{ key: 'claude-nope-9', requests: 1 }]);
    const text = cf.formatCounterfactual(v).join('\n');
    const line = text.split('\n').find((l) => /assumes: windows per model/.test(l));
    assert.ok(line, text);
    assert.match(line, /claude-gw-1 300,000 \(observed\)/);
    assert.match(line, /claude-haiku-4-5 200,000 \(seed\)/);
    assert.match(line, /claude-gw-2 1,000,000 \(assumed: none known\)/);
    assert.match(text, /left out: 1 request\(s\) on models without a price \(claude-nope-9: not estimated/);
    assert.doesNotMatch(text, /NaN|Infinity|undefined/);
    assert.doesNotMatch(JSON.stringify(v), /NaN|Infinity/);
    if (!v.notEstimated) {
      assert.equal(v.saving.central, Math.round((v.off.central - v.on.central) * 100) / 100, 'the printed figures subtract');
      // round B: a saving under half a cent has no share (null, and no range)
      if (v.savingShare === null) assert.equal(v.savingShareRange, null);
      else assert.ok(v.savingShareRange[0] <= v.savingShare && v.savingShare <= v.savingShareRange[1], 'the share lies inside its printed range');
      assert.ok(v.saving.lo <= v.saving.central && v.saving.central <= v.saving.hi);
    }
    assert.ok(Math.abs(v.calibration) <= cf.CALIBRATION_MAX, `the replay of what happened fits the bill: ${v.calibration}%`);
  } finally {
    rm(fx.base);
  }
});

// ---------------------------------------------------------------- fix round 6b: windows per (model, window, source), F5, F8, I8

const calibrated = (input) => {
  const sc = cf.scenario(input, cf.CENTRAL);
  return cf.counterfactual(input, { actualUsd: sc.usd - sc.parts.summary });
};

test('FF F3 + F4: each distinct (model, window, source) is printed; an assumed window is never hidden behind an observed one, and says why (none known / the known one is below its prompts)', () => {
  // one model, two sessions: s1 stays under its card window (observed 200,000); s2 has prompts of 250,000 above that same card
  // window, so its window cannot be 200,000 and no 1M window is known for the id: assumed, and the known 200,000 is named.
  // s3 and s4 are the same seed pair twice: one entry. s5: an id nobody knows a window for: none known.
  const reqs = [
    ...grows('claude-gw-1', { n: 3, start: 50000, grow: 1000, session: 's1' }),
    ...grows('claude-gw-1', { n: 3, start: 250000, grow: 1000, session: 's2' }),
    ...grows('claude-haiku-4-5', { n: 3, start: 50000, grow: 1000, session: 's3' }),
    ...grows('claude-haiku-4-5', { n: 3, start: 60000, grow: 1000, session: 's4' }),
    ...grows('claude-gw-2', { n: 3, start: 50000, grow: 1000, session: 's5' }),
  ];
  const input = cf.inputsFrom({ requests: reqs, prices: prices3, models: SHIPPED, shipped: SHIPPED, cards: [cardOf('claude-gw-1', 200000)] });
  assert.deepEqual(input.windowsByModel.map((x) => [x.model, x.window, x.from]), [
    ['claude-gw-1', 200000, 'observed'],
    ['claude-gw-1', 1000000, 'assumed'],
    ['claude-haiku-4-5', 200000, 'seed'],
    ['claude-gw-2', 1000000, 'assumed'],
  ]);
  assert.deepEqual(input.windowsAssumed, ['claude-gw-1', 'claude-gw-2'], 'each model once');
  const text = cf.formatCounterfactual(calibrated(input)).join('\n');
  const line = text.split('\n').find((l) => /assumes: windows per model/.test(l));
  assert.ok(line, text);
  assert.match(line, /claude-gw-1 200,000 \(observed\)/);
  assert.match(line, /claude-gw-1 1,000,000 \(assumed: the known 200,000 is below its prompts\)/);
  assert.match(line, /claude-gw-2 1,000,000 \(assumed: none known\)/);
  assert.equal((line.match(/claude-haiku-4-5 200,000 \(seed\)/g) || []).length, 1, 'the same pair twice is one entry');
});

test('FF F5: a loop whose window is the same in both worlds (a 200K model under a larger session window) compacts the same way in both and its saving is 0, not negative', () => {
  // Haiku 4.5 (window 200,000) under a session window of 433,000 the plugin applied: capped, so both worlds fire at
  // (200,000 - 33,000) x 0.96 = 160,320; prompts 100,000 .. 200,000 by 20,000 (the context passes 160,320 at 180,000). Before the fix the with-plugin world was charged the
  // with-plugin summary multiplier (1.67) and the no-plugin world 1.2: a negative saving for a lever the plugin did not have there.
  const ev = [{ ts: new Date(T0 - 1000).toISOString(), session: 's1', component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } }];
  const input = cf.inputsFrom({ requests: grows('claude-haiku-4-5', { n: 6 }), events: ev, prices: prices3, models: SHIPPED, shipped: SHIPPED });
  const L = input.loops[0];
  assert.deepEqual([L.winOn, L.winOff], [200000, 200000]);
  const e = cf.evaluate(input, cf.CENTRAL);
  assert.ok(e.parts.on.nNative >= 1 && e.parts.on.nNative === e.parts.off.nNative, `both worlds compact: ${e.parts.on.nNative} / ${e.parts.off.nNative}`);
  assert.ok(Math.abs(e.saving) < 1e-9, `saving ${e.saving}`);
  assert.ok(Math.abs(e.levers.window) < 1e-9, `the window lever is 0 here: ${e.levers.window}`);
  // a loop whose windows differ keeps the with-plugin multiplier (1.67 vs 1.2): the plugin's own summary costs more per compaction
  const ev2 = [{ ts: new Date(T0 - 1000).toISOString(), session: 's1', component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000' } }];
  const models = { 'claude-gw-1': { family: 'opus', class: 'r10', window: 1000000 } };
  const two = cf.inputsFrom({ requests: grows('claude-gw-1', { n: 8, start: 200000, grow: 20000 }), events: ev2, prices: prices3, models, shipped: models });
  assert.deepEqual([two.loops[0].winOn, two.loops[0].winOff], [333000, 1000000]);
  const own = cf.simulate(two.loops[0], (333000 - cf.ENGINE_MARGIN) * two.loops[0].ratio, 'native', cf.CENTRAL, { mult: cf.CENTRAL.multOn });
  assert.ok(own.nNative >= 1 && own.summary > 0);
  near(cf.scenario(two, cf.CENTRAL).parts.summary, own.summary, 'the with-plugin world keeps x1.67 where its window differs');
});

test('FF F8: the assumptions text says what the central summary assumes (the fit on 127 real compaction boundaries, 2.64 chars per token, times 2 for thinking), the two ends of the range, that the summary of a thinking-heavy model is the least certain part, that the margin was not measured on 200K models; every chars-per-token has its decimal; no internal name', () => {
  const input = cf.inputsFrom({ requests: grows(FLAT, { n: 4, start: 50000, grow: 1000 }), prices: PRICES, models: SHIPPED, shipped: SHIPPED });
  const v = calibrated(input);
  const text = cf.formatCounterfactual(v).join('\n');
  const a = v.assumptions.join('\n');
  assert.match(a, /160\.292 x context\^0\.369 characters/);
  assert.match(a, /fitted on 127 real compaction boundaries/);
  assert.match(a, /2\.64 chars per token, times 2 for thinking/);
  assert.match(a, /cheap end[^\n]*9\.701 x context\^0\.572 characters at 3\.0 chars per token[^\n]*no thinking/);
  assert.match(a, /dear end[^\n]*19,250 output tokens at any size/);
  assert.match(a, /least certain part of this estimate/);
  assert.match(a, /33,000[^\n]*was not measured on 200K models/);
  assert.match(a, /priced and windowed at its first request's model/);
  assert.doesNotMatch(text, /(^|[^\d.])\d+ chars(\/| per )token/, 'one decimal on every chars per token');
  assert.doesNotMatch(text, /research|R2C|WP\d|round 6|\.md\b|rev1/i, 'no internal name');
  assert.doesNotMatch(text, /\b317\b|\b190\b/, 'no count of runs beyond the 127 boundaries');
  assert.doesNotMatch(text, /NaN|Infinity|undefined/);
});

test('REG I8: a session with no compaction and every prompt under its step prints the figures of the one-card replay (with, without, saving), on a stepped model as on a flat one', () => {
  // 5 requests from 30,000 by 10,000, 1,000 out each, 1h writes, no gap. Flat card (write 20, read 1, output 50 per MTok):
  //  with = write 30,000 x 20 = 0.60 + 5 x 0.05 out + growth 4 x 10,000 x 20 = 0.80 + reads (30,000 + 40,000 + 50,000 + 60,000) x 1 = 0.18 = 1.83.
  //  without: a diet of 1,000 tokens back in the prefix (a prefix diet event): the first request writes 1,000 more (0.02), each of the
  //  other four reads 1,000 more (0.004): 1.854; saving 0.024. No compaction, no summary in either world; the stepped model has the
  //  same figures (no prompt above 100,000).
  const ev = [{ ts: new Date(T0).toISOString(), session: 's1', session: 's1', component: 'prefix', action: 'diet', estSavedTokens: 1000 }];
  for (const model of [FLAT, BIG]) {
    const input = cf.inputsFrom({ requests: grows(model, { n: 5, start: 30000, grow: 10000 }), events: ev, prices: PRICES, models: SHIPPED, shipped: SHIPPED });
    const e = cf.evaluate(input, cf.CENTRAL);
    assert.ok(Math.abs(e.on - 1.83) < 1e-9, `${model} with ${e.on}`);
    assert.ok(Math.abs(e.off - 1.854) < 1e-9, `${model} without ${e.off}`);
    assert.ok(Math.abs(e.saving - 0.024) < 1e-9, `${model} saving ${e.saving}`);
    assert.equal(e.parts.on.nNative + e.parts.off.nNative, 0);
  }
});

// ---------------------------------------------------------------- the three small items of the round-6a review

test('FF item 1: the audit advice for a large prefix without deferral names the cause once: "(tool search off, the safe profile or your own prefix.toolDiet)"', () => {
  // a report of the shape stats gives with keepRequests: one main loop whose first request is 50,000 tokens, no diet event
  const requests = [0, 1, 2].map((i) => ({ session: 's1', agent: 'main', ts: T0 + i * 30000, model: 'claude-opus-5-5', in: 5, cr: i ? 50000 : 0, cw: i ? 500 : 50000, cw5: 0, cw1: i ? 500 : 50000, out: 50 }));
  const a = audit.buildAudit({ sessionId: 's1', sessions: ['s1'], source: {}, totals: {}, requests, selectedEvents: [], agents: [] }, SHIPPED_PRICES);
  const adv = a.recommendations.find((x) => x.topic === 'prefix');
  assert.ok(adv, JSON.stringify(a.recommendations));
  assert.match(adv.text, /no tool deferral \(tool search off, the safe profile or your own prefix\.toolDiet\)$/);
  assert.equal((adv.text.match(/no tool deferral/g) || []).length, 1);
});

test('FF item 2: a lever group in which every event is unpriced carries null in its four dollar fields (never 0); a partly priced group keeps its priced sum; the lever tables print n/a for null', () => {
  const row = (over) => ({ lever: 'spill', session: 's', agent: 'main', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: 100, usdSaved: 0, readBacks: 0, usdCounter: 0, usdNet: 0, ...over });
  const allUn = acc.sumLevers([row({ usdNet: null, usdSaved: null }), row({ usdNet: null, usdSaved: null })], (r) => ({ lever: r.lever }))[0];
  assert.equal(allUn.unpriced, 2);
  assert.equal(allUn.events, 2);
  assert.deepEqual([allUn.usdAdded, allUn.usdSaved, allUn.usdCounter, allUn.usdNet], [null, null, null, null]);
  assert.equal(allUn.tokensKeptOut, 200, 'tokens are still counted');
  const part = acc.sumLevers([row({ usdNet: null, usdSaved: null }), row({ usdSaved: 0.5, usdNet: 0.5 })], (r) => ({ lever: r.lever }))[0];
  assert.deepEqual([part.unpriced, part.usdSaved, part.usdNet], [1, 0.5, 0.5]);
  const priced = acc.sumLevers([row({ usdSaved: 0.25, usdNet: 0.25 })], (r) => ({ lever: r.lever }))[0];
  assert.equal(priced.usdNet, 0.25);
  assert.equal(acc.sumLevers([], () => ({})).length, 0);
  // the table: n/a in every dollar column of the unpriced row, the figure of the priced one
  const lines = [];
  stats.leverTable(lines, [allUn, { ...priced, lever: 'fold' }, { ...part, lever: 'diet' }], []);
  const spill = lines.find((l) => /^spill\s/.test(l));
  assert.ok(spill, lines.join('\n'));
  assert.equal((spill.match(/n\/a/g) || []).length, 4, `$ added, $ saved, $ counter, $ net: ${spill}`);
  assert.doesNotMatch(spill, /\$0\.0000/);
  const fold = lines.find((l) => /^fold\s/.test(l));
  assert.match(fold, /\$0\.2500/);
  assert.doesNotMatch(fold, /n\/a/);
  const diet = lines.find((l) => /^diet\s/.test(l));
  assert.match(diet, /\$0\.5000/, 'a partly priced row keeps its priced figure');
  assert.match(lines.join('\n'), /1 lever event\(s\) without a price are left out of the dollar columns of 1 row\(s\)/);
});
