// 0.5.0 WP7 fix round of the advice rows: a row never advises a change that costs money, never overstates, never hides that it is an
// estimate. Every expected figure is derived by hand in the test (token kinds x prices), never by the code's own formula (the summary
// size alone comes from the summary model, as the first round's tests do). Round prices per MTok: input 10, output 50, 5m write
// 12.5, 1h write 20, read 1; the stepped model above 100,000 prompt tokens: input 50, output 250, 5m write 62.5, 1h write 100, read 5.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as adv from '../lib/advice.mjs';
import * as sum from '../lib/summary.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as core from '../lib/core.mjs';
import { tmpDir, rm, write } from './helpers.mjs';
import { HAIKU, setup, start } from './wp7-hints-kit.mjs';

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const M = 60000;
const MODEL = 'claude-testmodel-1';
const STEPM = 'claude-stepmodel-1';
const PLAIN = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
const STEPPED = { ...PLAIN, longPrompt: { abovePromptTokens: 100000, input: 50, output: 250, cacheWrite5m: 62.5, cacheWrite1h: 100, cacheRead: 5 } };
const PRICES = { [MODEL]: PLAIN, [STEPM]: STEPPED };
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);
const lookupOf = (vars) => (name) => (Object.prototype.hasOwnProperty.call(vars, name) ? { value: vars[name], source: 'env' } : null);

function R(min, { cr = 0, cw1 = 0, cw5 = 0, inp = 0, out = 0, stop = 'end_turn', session = 's1', agent = 'main', kind = 'main-interactive', model = MODEL } = {}) {
  return { session, agent, ts: T0 + min * M, model, in: inp, cr, cw: cw1 + cw5, cw5, cw1, out, think: 0, stop, kind };
}
const rowOf = (opp, check) => opp.rows.find((r) => r.check === check);
const infoOf = (opp, check) => opp.info.find((r) => r.check === check);

// ---------------------------------------------------------------- F1: a 1-hour cache holds a return only up to one hour

test('F1: three 5m returns after 2 hours: a 1-hour cache would have lapsed too: net is minus the premium on every write, the row is ok with no advice', () => {
  const rows = [R(0, { cw5: 200000 }), R(120, { cr: 5000, cw5: 195000 }), R(240, { cr: 5000, cw5: 195000 }), R(360, { cr: 5000, cw5: 195000 })];
  const f = adv.ttlMismatchFacts({ rows, prices: PRICES });
  assert.deepEqual([f.requests5m, f.count, f.held], [4, 3, 0]);
  // the 5m writes of the loop: 200,000 + 3 x 195,000 = 785,000 tokens; none held (every gap is over 60 minutes), so no re-write is avoided:
  // net = -785,000 x (20 - 12.5) / 1e6 = -5.8875 ; the re-writes themselves: 3 x 195,000 x 12.5 / 1e6 = 7.3125
  near(f.rewriteUsd, 7.3125);
  near(f.netUsd.central, -5.8875);
  const row = rowOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'cache lifetime');
  assert.equal(row.level, 'ok');
  assert.equal(row.fix, undefined);
  assert.equal(row.figureUsd, undefined);
  assert.match(row.detail, /held 0 of 3 returns/);
  assert.match(row.detail, /no change advised/);
});

test('F1: returns after 5 to 60 minutes pay: held 2 of 2, by hand', () => {
  const rows = [R(0, { cw5: 200000 }), R(20, { cr: 5000, cw5: 195000 }), R(40, { cr: 5000, cw5: 195000 })];
  const f = adv.ttlMismatchFacts({ rows, prices: PRICES });
  assert.deepEqual([f.count, f.held], [2, 2]);
  // each return holds min(195,000 written, 200,000 previous prompt - 5,000 read) = 195,000: read at 1 instead of written at 12.5:
  // 2 x 195,000 x 11.5 / 1e6 = 4.485 ; the 1h premium is paid on what is still written: the first request's 200,000 x 7.5 / 1e6 = 1.5
  near(f.netUsd.central, 4.485 - 1.5);
  near(f.netUsd.hi, 4.485 - 1.5);
  near(f.netUsd.lo, 2.2425 - 1.5, 'half of the held part: 2.2425 - 1.5');
  const row = rowOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'cache lifetime');
  assert.equal(row.level, 'note');
  assert.match(row.detail, /held 2 of 2 returns/);
  assert.match(row.detail, /at most about \$2\.99 less/, 'F13: the upper end equals the central: at most');
});

test('F1: a gap of exactly 60 minutes is held, 61 is not; a mixed case nets the held part against the premium on every write', () => {
  const rows = [R(0, { cw5: 200000 }), R(60, { cr: 5000, cw5: 195000 }), R(131, { cr: 5000, cw5: 20000 })];
  const f = adv.ttlMismatchFacts({ rows, prices: PRICES });
  assert.deepEqual([f.count, f.held], [2, 1]);
  // held: the return after 60 minutes: 195,000 x 11.5 / 1e6 = 2.2425. Premium: 200,000 (first) + 0 (held return) + 20,000 (the return after 71
  // minutes, a lapse for a 1h cache too) = 220,000 x 7.5 / 1e6 = 1.65. Net 0.5925; lo = 1.12125 - 1.65 = -0.52875
  near(f.netUsd.central, 2.2425 - 1.65);
  near(f.netUsd.lo, 2.2425 / 2 - 1.65);
  const row = rowOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'cache lifetime');
  assert.equal(row.level, 'note');
  assert.match(row.detail, /held 1 of 2 returns/);
  // the same rows with the held return after 61 minutes: nothing held, net -(220,000 + 195,000) x 7.5 / 1e6 = -3.1125, no advice
  const late = [R(0, { cw5: 200000 }), R(61, { cr: 5000, cw5: 195000 }), R(133, { cr: 5000, cw5: 20000 })];
  const g = adv.ttlMismatchFacts({ rows: late, prices: PRICES });
  assert.equal(g.held, 0);
  near(g.netUsd.central, -(200000 + 195000 + 20000) * 7.5 / 1e6);
});

// ---------------------------------------------------------------- F19: each request priced at the card of its own prompt size

test('F19 ttlMismatchFacts: a stepped model prices the writes, the read and the premium at the long card', () => {
  const rows = [R(0, { cw5: 200000, model: STEPM }), R(20, { cr: 5000, cw5: 195000, model: STEPM })];
  const f = adv.ttlMismatchFacts({ rows, prices: PRICES });
  // both prompts are 200,000 > 100,000: long card (5m write 62.5, 1h write 100, read 5). Held 195,000 x (62.5 - 5) / 1e6 = 11.2125;
  // premium 200,000 x (100 - 62.5) / 1e6 = 7.5 ; the re-write 195,000 x 62.5 / 1e6 = 12.1875
  near(f.rewriteUsd, 12.1875);
  near(f.netUsd.central, 11.2125 - 7.5);
});

test('F19 startPrefixFacts: a stepped model prices the first request at the long card, each part at its own rate', () => {
  const rows = [R(0, { inp: 1000, cr: 60000, cw1: 100000, model: STEPM })];
  const f = adv.startPrefixFacts({ rows, prices: PRICES });
  // prompt 161,000 > 100,000: 1,000 x 50 + 60,000 x 5 + 100,000 x 100 = 50,000 + 300,000 + 10,000,000 = 10,350,000 / 1e6 = 10.35
  near(f.writeUsd.total, 10.35);
});

test('F19 coldReturnFacts: a stepped model prices the re-write, the compaction and the fresh start at the card of each size', () => {
  // round B: the start prefix is the first request's whole prompt, so the loop starts with a 5,500-token first request (its 5,500 x 20 / 1e6 = 0.11 is what the comment below uses), then reaches the same 400,000 context
  const rows = [R(0, { cw1: 5500, model: STEPM }), R(1, { cr: 5500, cw1: 394500, model: STEPM }), R(70, { cr: 5000, cw1: 396000, model: STEPM })];
  const f = adv.coldReturnFacts({ rows, prices: PRICES });
  const N = 401000;
  // the return wrote 396,000 at the 1h long write price 100 = 39.6. Compacting first: the context + 7,300 as input at the long card (50):
  // 408,300 x 50, the summary at 250 per MTok, then 40,000 (base card: 20 for a 1h write) of the new conversation
  const first = (v, post) => (N * 50 + 7300 * 50 + sum.summaryOutRange(N)[v] * 250 + post * 20) / 1e6;
  near(f.continueUsd, 39.6);
  near(f.savesUsd.central, 39.6 - first('central', 40000));
  near(f.savesUsd.hi, 39.6 - first('cheap', 20000));
  near(f.savesUsd.lo, 39.6 - first('dear', 80000));
  // starting fresh: the return's 39.6 minus the 5,500-token start prefix at the card of its own size (base, 1h write 20): 5,500 x 20 / 1e6 = 0.11
  near(f.clearUsd, 39.6 - 0.11);
});

// ---------------------------------------------------------------- F2: the start prefix, each part at its own rate

test('F2: a first request that reads part of its prompt is priced input, read and write each at its own rate', () => {
  const rows = [R(0, { inp: 1000, cr: 30000, cw1: 20000 })];
  const f = adv.startPrefixFacts({ rows, prices: PRICES });
  // 1,000 x 10 + 30,000 x 1 + 20,000 x 20 = 10,000 + 30,000 + 400,000 = 440,000 / 1e6 = 0.44 (the whole prompt at the write price would be 1.02)
  near(f.writeUsd.total, 0.44);
  near(f.writeUsd.median, 0.44);
  const info = infoOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'start prefix');
  assert.match(info.detail, /the first request's prompt cost about \$0\.44 per session at the median/);
  assert.doesNotMatch(info.detail, /writing that start cost/);
  // a 5m write is priced at the 5m price: 20,000 x 12.5 + 1,000 x 10 = 260,000 / 1e6 = 0.26
  near(adv.startPrefixFacts({ rows: [R(0, { inp: 1000, cw5: 20000 })], prices: PRICES }).writeUsd.total, 0.26);
});

// ---------------------------------------------------------------- F6: the cold-return line names starting fresh

test('F6: the start-fresh figure is what the return wrote minus the start prefix written instead (the one shared figure); the start prefix is the first request\'s whole prompt, else 5,500', () => {
  // round B: the first request's whole prompt (10,000 read + 20,000 written) is the start prefix of 30,000; then the context grows to 400,000;
  // the return after 70 minutes on a 1h cache wrote 396,000
  const rows = [R(0, { cr: 10000, cw1: 20000 }), R(1, { cr: 30000, cw1: 370000 }), R(70, { cr: 5000, cw1: 396000 })];
  const f = adv.coldReturnFacts({ rows, prices: PRICES });
  // the return: 396,000 x 20 / 1e6 = 7.92 ; the start prefix: 30,000 x 20 / 1e6 = 0.6 ; 7.92 - 0.6 = 7.32
  near(f.clearUsd, 7.32);
  // a 5m loop: the return 396,000 x 12.5 / 1e6 = 4.95 ; the start prefix 5,500 x 12.5 / 1e6 = 0.06875 ; 4.88125
  const five = [R(0, { cw5: 5500 }), R(1, { cr: 5500, cw5: 394500 }), R(70, { cr: 5000, cw5: 396000 })];
  near(adv.coldReturnFacts({ rows: five, prices: PRICES }).clearUsd, 4.88125);
  // a return that wrote only 100 tokens (prompt 400,100, a miss: 150,000 read < half of 400,000) paid 100 x 20 / 1e6 = 0.002, less than
  // the 5,500-token start prefix would cost (0.11): no gain, counted as 0 (never negative)
  const small = [R(0, { cw1: 5500 }), R(1, { cr: 5500, cw1: 394500 }), R(70, { cr: 150000, cw1: 100, inp: 250000 })];
  near(adv.coldReturnFacts({ rows: small, prices: PRICES }).clearUsd, 0);
});

test('F6: the `cold returns` line says what starting fresh would have written, as an estimate, only where the context is no longer needed', () => {
  const rows = [R(0, { cw1: 5500 }), R(1, { cr: 5500, cw1: 394500 }), R(70, { cr: 5000, cw1: 396000 })];
  const info = infoOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'cold returns');
  // the return wrote 396,000 x 20 / 1e6 = 7.92 ; the start prefix 5,500 x 20 / 1e6 = 0.11 ; 7.81
  assert.match(info.detail, /starting fresh \(\/clear\) would have written about \$7\.81 less where the earlier conversation is no longer needed \(estimate; a new start = this session's first prompt\)/);  // round B: the parenthesis now names the start
  assert.doesNotMatch(info.detail, /you should|drop the conversation|delete/i);
  // a return that compacting first does not beat still gets the option
  const small = [R(0, { cw1: 5500 }), R(1, { cr: 5500, cw1: 53500 }), R(70, { cr: 5000, cw1: 54000 })];
  const s = infoOf(adv.opportunityOf({ rows: small, prices: PRICES, lookup: lookupOf({}) }), 'cold returns');
  assert.match(s.detail, /compacting first would not have paid back on these/);
  // the return wrote 54,000 x 20 / 1e6 = 1.08 ; the start prefix 0.11 ; 0.97
  assert.match(s.detail, /starting fresh \(\/clear\) would have written about \$0\.97 less/);
  // no price: no figure, n/a
  const none = infoOf(adv.opportunityOf({ rows: [R(0, { cw1: 5500, model: 'claude-noprice-9' }), R(1, { cr: 5500, cw1: 394500, model: 'claude-noprice-9' }), R(70, { cr: 5000, cw1: 396000, model: 'claude-noprice-9' })], prices: PRICES, lookup: lookupOf({}) }), 'cold returns');
  assert.doesNotMatch(none.detail, /starting fresh/);
  assert.match(none.detail, /n\/a/);
});

// ---------------------------------------------------------------- F5: three more settings

const cheap = [R(0, { cw1: 20000 }), R(1, { cr: 20000, cw1: 100 })];
const settings = (vars, extra = {}) => adv.costlySettings({ lookup: lookupOf(vars), rows: cheap, prices: PRICES, ...extra });

test('F5: CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS (truthy) is counted in the tool search row, named, its value never printed', () => {
  const rows = settings({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' });
  assert.deepEqual(rows.map((r) => r.check), ['tool search']);
  assert.match(rows[0].detail, /CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1/);
  assert.match(rows[0].fix, /CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS/);
  assert.deepEqual(settings({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '0' }), []);
  assert.deepEqual(settings({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '' }), []);
  // both set: one row naming both
  const both = settings({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: 'true', ENABLE_TOOL_SEARCH: 'false' });
  assert.deepEqual(both.map((r) => r.check), ['tool search']);
  assert.match(both[0].detail, /ENABLE_TOOL_SEARCH=false/);
  assert.match(both[0].detail, /CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=true/);
  assert.doesNotMatch(JSON.stringify(settings({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: 'ZZSECRET-x' })), /ZZSECRET/);
});

test('F5: CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS and the setting bashOutputMaxChars are output caps; a value is printed only through the reducing helper', () => {
  const rows = settings({ CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '500000' });
  assert.deepEqual(rows.map((r) => r.check), ['output caps']);
  assert.match(rows[0].detail, /CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS=500000/);
  assert.match(rows[0].fix, /25,000 tokens/, 'the documented default of one Read call');
  assert.deepEqual(settings({ CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '25000' }), [], 'the default itself is no row');
  const odd = settings({ CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: 'ZZSECRET-9' });
  assert.match(odd[0].detail, /CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS=<set>/);
  assert.doesNotMatch(JSON.stringify(odd), /ZZSECRET/);
  const flagged = adv.costlySettings({ lookup: lookupOf({}), flags: { bashOutputMaxChars: 200000 }, rows: cheap, prices: PRICES });
  assert.deepEqual(flagged.map((r) => r.check), ['output caps']);
  assert.match(flagged[0].detail, /the setting bashOutputMaxChars is raised/);
  assert.doesNotMatch(flagged[0].detail, /200000|200,000/, 'the value of a setting is not printed');
  assert.deepEqual(adv.costlySettings({ lookup: lookupOf({}), flags: { bashOutputMaxChars: 30000 }, rows: cheap, prices: PRICES }), [], 'a value at the documented default (30,000 characters) is no row');
  assert.match(flagged[0].fix, /30,000 characters/);
});

// ---------------------------------------------------------------- F8, F9

test('F8: a records set that holds no result sizes says so instead of "no tool result over 8,000 characters"', () => {
  const rows = settings({ BASH_MAX_OUTPUT_LENGTH: '150000' });
  assert.match(rows[0].detail, /the records here hold no result sizes; \/usage-saver:stats counts them/);
  assert.doesNotMatch(rows[0].detail, /no tool result over 8,000/);
  const sized = adv.costlySettings({ lookup: lookupOf({ BASH_MAX_OUTPUT_LENGTH: '150000' }), rows: [{ ...R(0, { cw1: 9000 }), resultChars: { a: 100 } }], prices: PRICES });
  assert.match(sized[0].detail, /your records show no tool result over 8,000 characters/);
});

test('F9: a per-family caching-off variable alone says requests of that model family are sent without the cache', () => {
  const fam = settings({ DISABLE_PROMPT_CACHING_OPUS: '1' });
  assert.match(fam[0].detail, /requests of that model family are sent without the cache/);
  assert.doesNotMatch(fam[0].detail, /every request pays the full input price/);
  const all = settings({ DISABLE_PROMPT_CACHING: '1' });
  assert.match(all[0].detail, /every request pays the full input price/);
});

// ---------------------------------------------------------------- F10 - F13, F16

const breaks = (n = 3, o = {}, gap = 56) => {
  const rows = [R(0, { cw1: 250000, ...o })];
  let t = 0;
  for (let i = 0; i < n; i++) {
    t += 2;
    rows.push(R(t, { cr: 250000 + i * 1000, cw1: 1000, ...o }));
    t += gap;
    rows.push(R(t, { cr: 5000, cw1: 247000 + i * 1000 + 1000, ...o }));
  }
  return rows;
};

test('F10: where idle breaks and cold returns both have a figure, the cold returns line says the two cover the same returns and must not be added', () => {
  const opp = adv.opportunityOf({ rows: breaks(3, {}, 70), prices: PRICES, lookup: lookupOf({}), flags: { idleCompaction: false } });
  const cold = infoOf(opp, 'cold returns');
  assert.ok(cold, 'the cold returns line');
  assert.match(cold.detail, /the idle compaction and cold returns figures cover the same returns; do not add them/);
  const lone = infoOf(adv.opportunityOf({ rows: [R(0, { cw1: 60000 }), R(70, { cr: 5000, cw1: 56000 })], prices: PRICES, lookup: lookupOf({}) }), 'cold returns');
  assert.doesNotMatch(lone.detail, /do not add them/, 'no idle break in these records');
});

test('F11: a clearly negative replay says compacting would have cost more than the re-write, with the figure', () => {
  // three breaks of 56 to 59 minutes at 130,000 tokens (the minimum is lowered to the floor of 100,000), each return writing only
  // 1,000 tokens (1,000 x 20 / 1e6 = $0.02), against a summary request that reads 130,000 and writes a summary: far more
  const rows = [R(0, { cw1: 130000 }), R(56, { cr: 129000, cw1: 1000 }), R(115, { cr: 130000, cw1: 1000 }), R(174, { cr: 131000, cw1: 1000 })];
  const f = adv.idleCompactionFacts({ rows, prices: PRICES, minTokens: 100000 });
  assert.ok(f.replayUsd.central < -0.005);
  const low = lookupOf({ CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000' });
  const off = rowOf(adv.opportunityOf({ rows, prices: PRICES, lookup: low, flags: { idleCompaction: false } }), 'idle compaction');
  assert.equal(off.level, 'ok');
  assert.match(off.detail, /would have cost more than the re-write \(about \$\d+\.\d\d more, estimate\)/);
  assert.doesNotMatch(off.detail, /about as much as the re-write/);
  const on = rowOf(adv.opportunityOf({ rows, prices: PRICES, lookup: low }), 'idle compaction');
  assert.match(on.detail, /would have cost more than the re-write \(about \$\d+\.\d\d more, estimate\)/);
});

test('F12: the price step row says what the crossings cost, that compacting earlier recovers part of it, and that a summary costs one request', () => {
  const rows = [R(0, { cw1: 90000, model: STEPM }), R(1, { cr: 90000, cw1: 30000, model: STEPM })];
  const r = rowOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'price step');
  assert.match(r.detail, /they cost about \$\d+\.\d\d more than below the step; compacting earlier recovers part of that \(a summary costs one request\)/);
  assert.doesNotMatch(r.detail, /compacting before the context passes/);
});

test('F16: with idle compaction on and still not running, the row names /compact before a long break', () => {
  const r = rowOf(adv.opportunityOf({ rows: breaks(3), prices: PRICES, lookup: lookupOf({}) }), 'idle compaction');
  assert.equal(r.level, 'note');
  assert.match(r.fix, /if it is on and still does not run, \/compact before a long break does the same/);
});

test('F21: the always-on row with fewer than three breaks says there is nothing to do yet', () => {
  const r = rowOf(adv.opportunityOf({ rows: [], prices: PRICES, lookup: lookupOf({}) }), 'idle compaction');
  assert.equal(r.detail, 'not enough long breaks yet (0 of 3); nothing to do yet');
});

// ---------------------------------------------------------------- F14: the listing read does not hold the step's result

test('F14: a breakdown read that never answers does not delay the first main request\'s result; the session is marked first, so the read is not tried again', async () => {
  const s = setup({ breakdownExtra: {} });
  await start(s);
  let reads = 0;
  const $ = { ...s.f.$, session: { ...s.f.$.session, usage: async (a) => (a && a.breakdown === 'summary' && /prefixListing/.test(new Error().stack) ? (reads++, new Promise(() => {})) : s.f.$.session.usage(a)) } };
  const e = Object.freeze({ turnId: 't1', index: 0, model: HAIKU, effort: 'medium', messageCount: 3 });
  const result = { stopReason: 'end_turn', usage: { input_tokens: 20000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, toolUses: [] };
  const onceWith = async (host) => {
    const g = s.hooks['turn.step'](host, e, async function* () {
      return result;
    });
    let r;
    do r = await g.next();
    while (!r.done);
    return r.value;
  };
  // the mod's own bounded waits never expire here (a clock that never fires), so a step that waited for the read would never return
  const patient = { ...$, clock: { ...$.clock, after: () => ({ cancel() {} }) } };
  const race = async () => Promise.race([onceWith(patient), new Promise((r) => setTimeout(() => r('blocked'), 1500))]);
  assert.equal(await race(), result, 'the result came back without waiting for the read');
  assert.equal(await race(), result);
  assert.equal(reads, 1, 'once per session');
});

// ---------------------------------------------------------------- F15: one resolved number in both rows

test('F15: the keep-alive row and the idle row print the same resolved minimum (the variable, floor 100,000, else 200,000)', () => {
  const rows = breaks(3);
  const d = diag(rows, { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '120000' } });
  assert.match(drow(d, 'idle compaction').detail, /from 120,000 tokens/);
  assert.match(drow(d, 'keep-alive').detail, /from contexts of 108k tokens \(90% of the 120,000 tokens idle compaction acts from\)/);
  const plain = diag([]);
  assert.match(drow(plain, 'keep-alive').detail, /from contexts of 180k tokens \(90% of the 200,000 tokens/);
  const low = diag([], { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '50000' } });
  assert.match(drow(low, 'keep-alive').detail, /90% of the 100,000 tokens/, 'under the floor counts as 100,000');
});

// ---------------------------------------------------------------- F17: stats does not read the settings file

test('F17: the stats block says its idle compaction row does not read the settings file; the other rows do not carry the sentence', async () => {
  const stats = await import('../scripts/stats.mjs');
  const opp = adv.opportunityOf({ rows: breaks(3), prices: PRICES, lookup: lookupOf({ FORCE_PROMPT_CACHING_5M: '1' }), flags: { idleCompaction: false } });
  const lines = stats.opportunityLines(opp);
  const idle = lines.find((l) => /^ {2}idle compaction:/.test(l));
  assert.ok(idle, lines.join('\n'));
  assert.match(idle, /\(stats does not read your settings file; \/usage-saver:doctor does\)$/);
  assert.equal(lines.filter((l) => /does not read your settings file/.test(l)).length, 1);
});

// ---------------------------------------------------------------- F3: the doctor's reader of the records

function dataFolder() {
  const base = tmpDir('ms-wp7-advfix-');
  const data = path.join(base, 'data');
  fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
  return { base, data };
}
const line = (r) => JSON.stringify({ t: 'req', v: 1, ts: new Date(r.ts).toISOString(), start: r.ts, session: r.session, agent: null, kind: r.kind, model: r.model, in: r.in, cr: r.cr, cw: r.cw, cw5: r.cw5, cw1: r.cw1, out: r.out, think: 0, ctx: r.in + r.cr + r.cw, stop: r.stop, ok: true });
const DAY = 24 * 3600000;

test('F3: the file cap counts fresh files only and the newest session folders come first: many stale files do not hide the last 7 days', () => {
  const { base, data } = dataFolder();
  try {
    const NOW = T0 + 30 * DAY;
    const old = new Date(NOW - 20 * DAY);
    // 12 stale session folders (names sort before the fresh one), each with a stale part file; one fresh folder with a request
    for (let i = 0; i < 12; i++) {
      const f = path.join(data, 'telemetry', `a${String(i).padStart(2, '0')}`, 'part-1.jsonl');
      write(f, line({ ...R(0, { cw1: 1000, session: `old${i}` }), ts: NOW - 20 * DAY }) + '\n');
      fs.utimesSync(f, old, old);
    }
    const fresh = path.join(data, 'telemetry', 'zz-fresh', 'part-1.jsonl');
    write(fresh, line({ ...R(0, { cw1: 5000, session: 'fresh1' }), ts: NOW - DAY }) + '\n');
    fs.utimesSync(fresh, new Date(NOW - DAY), new Date(NOW - DAY));
    const got = doctor.adviceRecords(data, NOW, { maxFiles: 3 });
    assert.deepEqual(got.rows.map((r) => r.session), ['fresh1']);
    // newest first when the cap cuts: five fresh folders, a cap of 2, the two newest are read
    for (let i = 0; i < 5; i++) {
      const f = path.join(data, 'telemetry', `b${i}`, 'part-1.jsonl');
      write(f, line({ ...R(0, { cw1: 100, session: `b${i}` }), ts: NOW - 3 * DAY + i * 1000 }) + '\n');
      const t = new Date(NOW - 3 * DAY + i * 1000);
      fs.utimesSync(f, t, t);
    }
    const two = doctor.adviceRecords(data, NOW, { maxFiles: 2 });
    assert.deepEqual(two.rows.map((r) => r.session).sort(), ['b4', 'fresh1']);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F7: the idle-compaction record file, read by the doctor

const NOW = T0 + 10 * DAY;
function diag(rows, { icFile = null, settings = [], env = {} } = {}) {
  const { base, data } = dataFolder();
  try {
    const bySession = new Map();
    for (const r of rows) bySession.set(r.session, [...(bySession.get(r.session) || []), r]);
    const last = Math.max(...rows.map((r) => r.ts), 0);
    for (const [sid, list] of bySession) write(path.join(data, 'telemetry', core.shortId(sid), 'part-1.jsonl'), list.map((r) => line({ ...r, ts: r.ts + (NOW - DAY - last) })).join('\n') + '\n');
    if (icFile) write(path.join(data, 'keepalive', icFile.name), icFile.text);
    const cfg = { version: 2, stats: { pricesPerMTok: PRICES } };
    return doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.999']), env: { HOME: '/nonexistent-home', USAGE_SAVER_CONFIG: JSON.stringify(cfg), ...env }, nowMs: NOW, settings, selftest: false });
  } finally {
    rm(base);
  }
}
const drow = (d, check) => d.rows.find((r) => r.check === check);

test('F7 doctor: a record file with fired > 0 makes the idle compaction row ok "ran on this Claude Code version", even with fewer than three long breaks', () => {
  const none = drow(diag([]), 'idle compaction');
  assert.match(none.detail, /not enough long breaks yet/);
  // the doctor reads the file of the engine version it knows (here given by --engine-version)
  const seen = drow(diag([], { icFile: { name: 'ic-2.1.999.json', text: JSON.stringify({ v: 1, fired: 2, lastAt: T0 }) } }), 'idle compaction');
  assert.equal(seen.level, 'ok');
  assert.match(seen.detail, /ran on this Claude Code version/);
  const zero = drow(diag([], { icFile: { name: 'ic-2.1.999.json', text: JSON.stringify({ v: 1, fired: 0, lastAt: T0 }) } }), 'idle compaction');
  assert.match(zero.detail, /not enough long breaks yet/);
  const junk = drow(diag([], { icFile: { name: 'ic-2.1.999.json', text: '{{{' } }), 'idle compaction');
  assert.match(junk.detail, /not enough long breaks yet/);
  // another version's file is not this version's
  const other = drow(diag([], { icFile: { name: 'ic-2.1.1.json', text: JSON.stringify({ v: 1, fired: 2, lastAt: T0 }) } }), 'idle compaction');
  assert.match(other.detail, /not enough long breaks yet/);
});

// ---------------------------------------------------------------- three low notes (the fix texts, the budget)

test('low note: with only CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS set the fix says "unset" it, never "leave it unset"; with ENABLE_TOOL_SEARCH off it still offers to set it true', () => {
  const only = settings({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' });
  assert.match(only[0].fix, /^unset CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS if your sessions/);
  assert.doesNotMatch(only[0].fix, /leave it unset|remove CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS \(or/);
  const ts = settings({ ENABLE_TOOL_SEARCH: 'false' });
  assert.match(ts[0].fix, /^remove ENABLE_TOOL_SEARCH \(or set ENABLE_TOOL_SEARCH to true\)/);
  const both = settings({ ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' });
  assert.match(both[0].fix, /^remove ENABLE_TOOL_SEARCH and CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS \(or set ENABLE_TOOL_SEARCH to true\)/);
});

test('low note: when the setting bashOutputMaxChars is set, BASH_MAX_OUTPUT_LENGTH is no cause (Claude Code ignores it then) and is not named; without the setting it is', () => {
  const withSetting = adv.costlySettings({ lookup: lookupOf({ BASH_MAX_OUTPUT_LENGTH: '200000' }), flags: { bashOutputMaxChars: 20000 }, rows: cheap, prices: PRICES });
  assert.deepEqual(withSetting, [], 'the variable is ignored, the setting is at its default: no row');
  const both = adv.costlySettings({ lookup: lookupOf({ BASH_MAX_OUTPUT_LENGTH: '200000' }), flags: { bashOutputMaxChars: 200000 }, rows: cheap, prices: PRICES });
  assert.deepEqual(both.map((r) => r.check), ['output caps']);
  assert.doesNotMatch(both[0].detail, /BASH_MAX_OUTPUT_LENGTH/);
  assert.doesNotMatch(both[0].fix, /BASH_MAX_OUTPUT_LENGTH/);
  assert.match(both[0].detail, /the setting bashOutputMaxChars is raised/);
  const bare = settings({ BASH_MAX_OUTPUT_LENGTH: '200000' });
  assert.match(bare[0].detail, /BASH_MAX_OUTPUT_LENGTH=200000/);
});

test('low note: a time budget that ends early marks the record list partial (the doctor adds "partial" to the advice rows); a whole pass does not', () => {
  const { base, data } = dataFolder();
  try {
    const NOW = T0 + 30 * DAY;
    for (let i = 0; i < 5; i++) {
      const f = path.join(data, 'telemetry', `b${i}`, 'part-1.jsonl');
      write(f, line({ ...R(0, { cw1: 100, session: `b${i}` }), ts: NOW - 3 * DAY + i * 1000 }) + '\n');
      const t = new Date(NOW - 3 * DAY + i * 1000);
      fs.utimesSync(f, t, t);
    }
    const whole = doctor.adviceRecords(data, NOW);
    assert.equal(whole.partial, false);
    assert.equal(whole.rows.length, 5);
    const cut = doctor.adviceRecords(data, NOW, { budgetMs: -1 });
    assert.equal(cut.partial, true, 'the budget ended before the work: partial');
    assert.ok(cut.rows.length < 5);
    // the files read when the budget ends later are the newest of those listed
    let calls = 0;
    const real = Date.now;
    Date.now = () => real() + (calls++ > 6 ? 10000 : 0);
    try {
      const mid = doctor.adviceRecords(data, NOW, { budgetMs: 500 });
      assert.equal(mid.partial, true);
    } finally {
      Date.now = real;
    }
  } finally {
    rm(base);
  }
});
