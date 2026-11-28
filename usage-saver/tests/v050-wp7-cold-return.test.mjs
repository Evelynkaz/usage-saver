// 0.5.0 WP7 round W7: the `cold-return` line. A person leaves an interactive session idle until its prompt cache has lapsed; the
// next prompt would write the whole context again at the cache-write price. ONE status line, set from a timer armed when the turn
// ends (the cache's last touch + its lifetime + 5 s), says what continuing is estimated to cost and what compacting first or
// starting over would cost instead. Zero requests, zero tokens: a status line only. Through the real mod with the fake engine and
// its fake clock (no real time). Haiku 5.5 seed prices per million tokens: base input 0.1, output 0.5, write 5m 0.125, write 1h 0.2,
// read 0.01; above 100,000 prompt tokens: input 0.5, output 2.5, write 5m 0.625, write 1h 1.0, read 0.05.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hintsLib from '../lib/hints.mjs';
import * as advice from '../lib/advice.mjs';
import { DEFAULTS } from './helpers.mjs';
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import { T0, HAIKU, STATE_FILE, ENV, HEADLESS, LOW, setup, start, request, submit, compactManual, endSession, hintEvents, stateOf, shownLines, settle, learnedStepCard } from './wp7-hints-kit.mjs';

const M = 60000;
const LIFE = { '1h': 3600000, '5m': 300000 };
// the timer's wait from the turn end: lifetime + the plugin's own lapse slack (60 s: its lapse test is idle > lifetime + 60 s) + 1 ms
const ARMED = { '1h': LIFE['1h'] + 60001, '5m': LIFE['5m'] + 60001 };
const SMALL = { hints: { minUsd: 0.005 } };

// A main request of `ctx` prompt tokens whose last 1000 are written at the lifetime `ttl` (and the rest read).
const usageOf = (ctx, ttl = '1h') => ({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: 1000 });
async function turn(s, { ctx, ttl = '1h', usage, model = s.model, $ } = {}) {
  const id = `t${s.T.now}`;
  await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: id }), async () => ({ turnId: id }));
  await request(s, { prompt: ctx, usage: usage || usageOf(ctx, ttl), model });
  await turnEnd(s, id, $);
}
// The turn's end alone (the `$` it is given is the one the line's timer keeps).
async function turnEnd(s, id, $) {
  await s.hooks['turn.complete']($ || s.f.$, Object.freeze({ turnId: id, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
  await settle();
}
// The line's timer: the live fake timer whose wait is the lifetime + 5 s (the keep-alive's own timers wait for other times).
const coldTimers = (s) => s.f.liveTimers().filter((t) => t.ms === ARMED['1h'] || t.ms === ARMED['5m']);
async function fireCold(s, atMs) {
  s.T.now = T0 + atMs;
  const t = await s.f.fire((x) => x.ms === ARMED['1h'] || x.ms === ARMED['5m']);
  await settle();
  return t;
}
// A session whose first main request is `first` tokens (the start prefix) and whose last turn, one minute later, is `ctx`.
async function idleAt(s, { first = 80000, ctx = 200000, ttl = '1h', $ } = {}) {
  await start(s);
  await turn(s, { ctx: first, ttl });
  s.T.now = T0 + M;
  await turn(s, { ctx, ttl, $ });
  return T0 + M; // the last request's start
}
const cold = (s, action) => hintEvents(s, action).filter((x) => x.id === 'cold-return'); // the line's events (the price-step notice has its own)
const coldLines = (s) => shownLines(s).filter((t) => /^Cache expired: next message/.test(t));
const withTimers =(extra = {}) => ({ manualTimers: true, ...extra });

// ---------------------------------------------------------------- the figure and the line

test('1h cache: at the last touch + 1 hour + the slack with no prompt, one line with the three figures (hand derivation in the comment); one shown event', async () => {
  // N = 200,000 (long prices: write 1h 1.0): continuing writes 200,000 x 1.0 / 1e6 = 0.20.
  // Compacting first: input (200,000 + 7,300) x 0.5 = 103,650; summary output at the central size (200,000) 10,975 x 2.5 = 27,437.5;
  //   then POST 40,000 written at the card of 40,000 (write 1h 0.2) = 8,000; together 139,087.5 / 1e6 = 0.1391 -> $0.14, under 0.20.
  // Starting over: the first request was 80,000 (at the base write 1h 0.2) = 16,000 / 1e6 = 0.016 -> $0.02.
  // The figure (event) = continuing - compact-first = 0.2 - 0.1390875 = 0.0609 -> 0.06 (F1: not the cheapest of the two alternatives, 0.184).
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  assert.equal(coldTimers(s).length, 1, 'one timer for the line, beside the keep-alive timer(s)');
  assert.deepEqual(shownLines(s), [], 'nothing while the cache lives');
  assert.equal(await fireCold(s, last - T0 + ARMED['1h']) !== null, true);
  const lines = shownLines(s);
  assert.deepEqual(lines, ["Cache expired: next message about $0.20, /compact first about $0.14 (estimates). Same task: /compact first (a summary replaces the conversation). New task: /clear, about $0.02. Your next message writes about 200k tokens again (claude-haiku-5-5)."]);
  const shown = hintEvents(s, 'shown');
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0], { ...shown[0], id: 'cold-return', figureUsd: 0.06, budgetUsd: 0.01, modelId: 'claude-haiku-5-5', ctx: 200000, ttl: '1h' });
  assert.deepEqual([...s.st.hints.pending.keys()], ['cold-return']);
});

test('F1 a 5-minute cache at 200,000 or 300,000 tokens: compacting first is dearer than continuing, so no timer and no line (a person who goes on with the same task is not counted as ignoring a hint)', async () => {
  // 5m, N = 200,000: continuing writes 200,000 x 0.625 / 1e6 = 0.125. Compacting first: 103,650 +
  // 27,437.5 + POST 40,000 x 0.125 (write 5m at the card of 40,000) = 5,000 -> 136,087.5 / 1e6 = 0.1361 > 0.125: NOT cheaper.
  // Starting over: 80,000 x 0.125 / 1e6 = 0.01 -> the old figure (continue - the cheapest alternative) was 0.115 and showed a /clear-only line.
  // N = 300,000: continuing 300,000 x 0.625 = 187,500 / 1e6 = 0.1875; compacting first (307,300 x 0.5 = 153,650; summary 12,747 x 2.5 = 31,867.5;
  //   POST 5,000) = 190,517.5 / 1e6 = 0.1905 > 0.1875: not cheaper either.
  for (const ctx of [200000, 300000]) {
    const s = setup({ config: LOW, ...withTimers() });
    await idleAt(s, { ttl: '5m', ctx });
    assert.equal(coldTimers(s).length, 0, `${ctx}: no timer`);
    assert.deepEqual(coldLines(s), [], `${ctx}: no line`);
    assert.deepEqual(cold(s), [], `${ctx}: no event`);
  }
});

test('F1 the figure is continuing minus compact-first, whatever starting over costs; the line is due only when that is positive; /clear stays a second figure', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const a = hintsLib.coldReturnCost({ model: HAIKU, ctx: 200000, ttl: '1h', prices, startCtx: 80000 });
  assert.ok(Math.abs(a.continueUsd - 0.2) < 1e-12);
  assert.ok(Math.abs(a.compactUsd - 0.1390875) < 1e-9, String(a.compactUsd));
  assert.ok(Math.abs(a.clearUsd - 0.016) < 1e-12);
  assert.ok(Math.abs(a.figureUsd - 0.0609125) < 1e-9, 'continue - compact-first (not 0.184, continue - clear)');
  const b = hintsLib.coldReturnCost({ model: HAIKU, ctx: 200000, ttl: '5m', prices, startCtx: 80000 });
  assert.equal(b.compactUsd, null, '0.1361 against 0.125');
  assert.ok(Math.abs(b.clearUsd - 0.01) < 1e-12, 'the /clear figure stays');
  assert.equal(b.figureUsd, null, 'no compact-first estimate below continuing: no figure, no line');
  // no start prefix known: the figure is the same (it never depended on /clear); the line only has no /clear part
  const c = hintsLib.coldReturnCost({ model: HAIKU, ctx: 200000, ttl: '1h', prices, startCtx: null });
  assert.equal(c.clearUsd, null);
  assert.ok(Math.abs(c.figureUsd - (0.2 - 0.1390875)) < 1e-9);
  // 60,000 at 1h: continuing 60,000 x 0.2 / 1e6 = 0.012; compact-first 0.018249 (more): no figure although /clear (20,000 x 0.2 = 0.004) is cheaper
  const d = hintsLib.coldReturnCost({ model: HAIKU, ctx: 60000, ttl: '1h', prices, startCtx: 20000 });
  assert.equal(d.figureUsd, null);
  assert.ok(Math.abs(d.clearUsd - 0.004) < 1e-12);
  assert.equal(hintsLib.coldReturnCost({ model: 'claude-nonesuch-9', ctx: 200000, ttl: '1h', prices }), null);
  assert.equal(hintsLib.coldReturnCost({ model: HAIKU, ctx: 0, ttl: '1h', prices }), null);
  assert.equal(hintsLib.coldReturnCost({ model: HAIKU, ctx: 200000, ttl: null, prices }), null);
  assert.equal(hintsLib.coldReturnCost({ model: HAIKU, ctx: 200000, ttl: '1h', prices: null }), null);
});

test('F2 the text: the exact words, with and without the /clear part; compacting replaces the conversation by a summary, /clear is a new task; null without a compact-first figure', () => {
  const base = { modelId: HAIKU, ctx: 200000, continueUsd: 0.2, compactUsd: 0.1390875, clearUsd: 0.016 };
  assert.equal(hintsLib.coldReturnText(base), 'Cache expired: next message about $0.20, /compact first about $0.14 (estimates). Same task: /compact first (a summary replaces the conversation). New task: /clear, about $0.02. Your next message writes about 200k tokens again (claude-haiku-5-5).');
  assert.equal(hintsLib.coldReturnText({ ...base, clearUsd: null }), 'Cache expired: next message about $0.20, /compact first about $0.14 (estimates). Same task: /compact first (a summary replaces the conversation). Your next message writes about 200k tokens again (claude-haiku-5-5).');
  assert.match(hintsLib.coldReturnText({ ...base, clearUsd: 0.004 }), /New task: \/clear, under \$0\.01\. Your next message writes about 200k tokens again/);
  assert.equal(hintsLib.coldReturnText({ ...base, compactUsd: null }), null, 'no compact-first figure: no line (/clear alone is no way to go on)');
  assert.equal(hintsLib.coldReturnText({ ...base, continueUsd: 0.004 }), null);
  for (const t of [hintsLib.coldReturnText(base), hintsLib.coldReturnText({ ...base, clearUsd: null })]) assert.equal(/\b(save|saves|saving|savings)\b|effort|thinking|switch/i.test(t), false, 'no promise of a saving, no advice about effort or model');
});

test('the compact-first number is the advice rows\' own computation: one function, the same figure', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const f = hintsLib.compactFirstUsd({ model: HAIKU, ctx: 200000, ttl: '1h', prices });
  // cheap end: summary 3,482 x 2.5 = 8,705, POST 20,000 x 0.2 = 4,000 -> (103,650 + 8,705 + 4,000) / 1e6; dear end: 19,250 x 2.5 = 48,125, POST 80,000 x 0.2 = 16,000
  assert.ok(Math.abs(f.central - 0.1390875) < 1e-9);
  assert.ok(Math.abs(f.hi - 0.116355) < 1e-9, String(f.hi));
  assert.ok(Math.abs(f.lo - 0.167775) < 1e-9, String(f.lo));
  // one return in the advice facts (a 200,000-token request that wrote all of it after a 2-hour gap): saves = what it paid - compact first
  const row = (o) => ({ session: 's1', agent: 'main', model: HAIKU, in: 0, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 5, stop: 'end_turn', ...o });
  const rows = [row({ ts: 0, in: 10, cr: 199000, cw: 1000, cw1: 1000 }), row({ ts: 2 * 3600000, cw: 200000, cw1: 200000 })];
  const facts = advice.coldReturnFacts({ rows, prices });
  assert.equal(facts.returns, 1);
  assert.ok(Math.abs(facts.continueUsd - 0.2) < 1e-9);
  assert.ok(Math.abs(facts.savesUsd.central - (0.2 - f.central)) < 1e-9, JSON.stringify(facts.savesUsd));
  assert.ok(Math.abs(facts.savesUsd.hi - (0.2 - f.hi)) < 1e-9);
  assert.ok(Math.abs(facts.savesUsd.lo - (0.2 - f.lo)) < 1e-9);
});

test('the budget rule: the figure continue - compact-first against max(budget, 5% of the session); under it no timer and no event at the turn end; over it the line', async () => {
  // 800,000 at 1h (long write 1.0): continuing is 0.80. Compacting first: input (800,000 + 7,300) x 0.5 = 403,650; summary output at the
  // central size 18,305 x 2.5 = 45,762.5; POST 40,000 at the card of 40,000 (write 1h 0.2) = 8,000; together 457,412.5 / 1e6 = 0.4574 -> $0.46.
  // The figure is 0.8 - 0.4574125 = 0.3425875 -> 0.34 (the old figure against the fresh start, 0.784, is not it).
  // 200,000: 0.2 - 0.1390875 = 0.0609 (under the default 0.50: no timer, and F4: no `skipped below-budget` event at the turn end).
  const a = setup({ ...withTimers() });
  await idleAt(a, {});
  assert.equal(coldTimers(a).length, 0);
  assert.deepEqual(shownLines(a), []);
  assert.deepEqual(cold(a), []);
  // 800,000 against a 0.35 budget: 0.3426 is under it; against 0.30: over it
  const under = setup({ config: { hints: { minUsd: 0.35 } }, ...withTimers() });
  await idleAt(under, { ctx: 800000 });
  assert.equal(coldTimers(under).length, 0, '0.3426 < 0.35');
  assert.deepEqual(cold(under), []);
  const b = setup({ config: { hints: { minUsd: 0.3 } }, ...withTimers() });
  const last2 = await idleAt(b, { ctx: 800000 });
  await fireCold(b, last2 - T0 + ARMED['1h']);
  assert.equal(shownLines(b).length, 1);
  assert.match(shownLines(b)[0], /next message about \$0\.80, \/compact first about \$0\.46 \(estimates\)\. Same task: \/compact first .*Your next message writes about 800k tokens again/);
  assert.deepEqual(hintEvents(b, 'shown').map((x) => [x.figureUsd, x.budgetUsd]), [[0.34, 0.3]]);
});

test('F1 a small context gives no line where compacting first is dearer than continuing: 60,000 tokens at 1h, even with /clear cheaper', async () => {
  // continuing 60,000 x 0.2 / 1e6 = 0.012; compacting first 0.018249 (more); the fresh start 20,000 x 0.2 = 0.004 is cheaper but is no way to go on
  const s = setup({ config: { hints: { minUsd: 0.005 } }, ...withTimers() });
  await idleAt(s, { first: 20000, ctx: 60000 });
  assert.equal(coldTimers(s).length, 0);
  assert.deepEqual(shownLines(s), []);
  assert.deepEqual(cold(s), []);
});

test('no price for the model, or no card key: no line and no $0; no event carries the raw id', async () => {
  const s = setup({ config: LOW, model: 'claude-nonesuch-9', ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  assert.deepEqual(shownLines(s), []);
  assert.equal(JSON.stringify(hintEvents(s)).includes('nonesuch'), false);
  assert.equal(JSON.stringify(s.f.statuses).includes('$0'), false);
});

test('text and events: no path, no user text, no identifier; the model is named by its card key; only plain fields', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  const line = shownLines(s)[0];
  assert.match(line, /^[A-Za-z0-9 .,$()'\/:-]+$/);
  assert.equal(/\/(home|tmp|data|w)\b|sess-|\.jsonl|WP7|W7|R5|\d{4}-\d\d-\d\d/.test(line), false, line);
  const shown = hintEvents(s, 'shown')[0];
  assert.deepEqual(Object.keys(shown).filter((k) => !['ts', 'session', 'component', 'action', 'agent', 'agentType', 'turn', 'v', 'load'].includes(k)).sort(), ['budgetUsd', 'ctx', 'figureUsd', 'id', 'modelId', 'ttl']);
  assert.equal(/\/home|\/data|\/w\b|\.jsonl/.test(JSON.stringify(hintEvents(s))), false);
});

// ---------------------------------------------------------------- when there is no line

test('a prompt, a request or typing before the timer cancels it; the keep-alive timers are not touched', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  const others = s.f.liveTimers().filter((t) => !coldTimers(s).includes(t)).map((t) => t.ms);
  assert.ok(others.length >= 1, 'the keep-alive timer is there');
  await submit(s);
  assert.equal(coldTimers(s).length, 0, 'the prompt cancels the line\'s timer');
  assert.deepEqual(s.f.statuses, [], 'and sets nothing');
  // a request (a tool round of a running turn) also cancels it
  s.T.now = last + 2 * M;
  await turn(s, { ctx: 200000 });
  assert.equal(coldTimers(s).length, 1, 'the new turn end arms it again');
  await s.hooks['prompt.edit'](s.f.$, Object.freeze({ text: 'x' }), async (x) => x);
  assert.equal(coldTimers(s).length, 0, 'typing too');
});

test('an idle compaction seen (Claude Code compacted during the idle): no line, the timer is gone; a manual compaction cancels too', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  await idleAt(s, {});
  await s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger: 'auto' }), async () => ({ messages: [] }));
  await settle();
  assert.equal(coldTimers(s).length, 0);
  assert.deepEqual(shownLines(s), []);
  const t = setup({ config: LOW, ...withTimers() });
  await idleAt(t, {});
  await compactManual(t);
  assert.equal(coldTimers(t).length, 0);
  assert.deepEqual(shownLines(t), []);
});

test('a compaction under way when the timer fires: no line (the timer fired inside the compaction)', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  const timer = coldTimers(s)[0];
  let release;
  const gate = new Promise((r) => (release = r));
  const run = s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger: 'manual' }), async () => (await gate, { messages: [] }));
  await settle();
  s.T.now = last + ARMED['1h'];
  if (!timer.cancelled) {
    timer.fired = true;
    await timer.fn();
  }
  release();
  await run;
  await settle();
  assert.deepEqual(shownLines(s), []);
});

test('the timer is cancelled at session.end and a fired timer of an earlier idle shows nothing', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  await idleAt(s, {});
  const timer = coldTimers(s)[0];
  await endSession(s);
  assert.equal(coldTimers(s).length, 0);
  s.T.now = T0 + 2 * ARMED['1h'];
  timer.fired = true;
  await timer.fn(); // a timer the engine could not cancel: it shows nothing
  await settle();
  assert.deepEqual(shownLines(s), []);
});

test('a keep-alive ping that renewed the cache moves the line: nothing at the old expiry, the line at the new one', async () => {
  // a 150,000-token cache (below the idle-compaction margin, 0.9 x 200,000): the first ping is due 6 minutes before the end of the hour (54 min)
  // continuing 150,000 x 1.0 / 1e6 = 0.15; compacting first (157,300 x 0.5 = 78,650; summary 9,870 x 2.5 = 24,675; POST 8,000) = 111,325 / 1e6
  // = 0.111325: the figure 0.15 - 0.111325 = 0.0387 >= the 0.005 budget (F1: compacting first is what the figure is made of)
  const s = setup({ config: SMALL, ...withTimers(), rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], forkImpl: async () => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: 149000, cache_creation_input_tokens: 10 } }) });
  const last = await idleAt(s, { first: 20000, ctx: 150000 });
  s.T.now = last + 54 * M;
  const ping = await s.f.fire((x) => x.ms > 30000 && x.ms !== ARMED['1h']);
  await settle();
  assert.ok(ping, 'the keep-alive ping went');
  assert.equal(s.f.calls['model.fork'], 1);
  s.T.now = last + ARMED['1h']; // the old expiry + the slack
  await s.f.fire((x) => x.ms === ARMED['1h']);
  await settle();
  assert.deepEqual(coldLines(s), [], 'the cache was renewed at 54 minutes: it has not lapsed');
  // the line's timer moved: the newest timer, waiting from now (the old expiry + slack) to the ping (54 min) + 1 hour + slack = 54 min
  const again = s.f.timers[s.f.timers.length - 1];
  assert.equal(again.ms, 54 * M, 'to the ping + 1 hour + slack');
  assert.equal(again.cancelled || again.fired, false);
  s.T.now = last + 54 * M + ARMED['1h'];
  again.fired = true;
  await again.fn();
  await settle();
  assert.equal(coldLines(s).length, 1, 'no more pings: the cache lapsed after the last one');
  assert.match(coldLines(s)[0], /about 150k tokens again/);
});

test('once per session: a second idle after the line gets no second timer, and the state counts one', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  assert.equal(coldLines(s).length, 1);
  await submit(s);
  s.T.now = last + ARMED['1h'] + 5 * M;
  await turn(s, { ctx: 210000 });
  assert.equal(coldTimers(s).length, 0, 'settled for this session');
  assert.equal(coldLines(s).length, 1);
  assert.equal(stateOf(s).hints['cold-return'].shown, 1);
});

test('off for the id, all hints off, safe, plugin off, `claude -p`: no timer, no status call, no state file; off-for-id says so once', async () => {
  const cases = [
    ['off for the id', { config: { hints: { minUsd: 0.01, off: ['cold-return'] } } }, undefined, true],
    ['hints.enabled false', { config: { hints: { enabled: false, minUsd: 0.01 } } }, undefined, false],
    ['safe profile', { config: { ...LOW, profile: 'safe' } }, undefined, false],
    ['USAGE_SAVER_SAFE', { config: LOW, env: { USAGE_SAVER_SAFE: '1' } }, undefined, false],
    ['off profile', { config: { ...LOW, profile: 'off' } }, undefined, false],
    ['disabled', { config: { ...LOW, disabled: true } }, undefined, false],
    ['headless -p', { config: LOW }, HEADLESS, false],
  ];
  for (const [name, opts, e, says] of cases) {
    const s = setup({ ...opts, ...withTimers() });
    await start(s, e);
    await turn(s, { ctx: 80000 });
    s.T.now = T0 + M;
    await turn(s, { ctx: 200000 });
    assert.equal(coldTimers(s).length, 0, `${name}: no timer`);
    assert.deepEqual(s.f.statuses, [], name);
    assert.equal(s.f.written[STATE_FILE], undefined, `${name}: no state file`);
    assert.deepEqual(cold(s).map((x) => [x.action, x.id, x.reason]), says ? [['skipped', 'cold-return', 'off-for-id']] : [], name);
  }
});

test('the price-step notice is not turned off by `off: ["cold-return"]`, and cold-return is not turned off by `off: ["price-step"]`', async () => {
  const s = setup({ config: { hints: { minUsd: 0.01, off: ['price-step'] } }, ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  assert.equal(shownLines(s).length, 1);
  assert.match(shownLines(s)[0], /^Cache expired: next message/);
});

test('a sleeping hint (three ignores, 30 days) shows nothing; it shows again after the days', async () => {
  const sleeping = (until) => ({ [STATE_FILE]: JSON.stringify({ v: 1, hints: { 'cold-return': { shown: 3, followed: 0, ignored: 3, streak: 0, sleepUntil: until, lastShownAt: 1, lastSession: 'older' } } }) });
  const a = setup({ config: LOW, files: sleeping(T0 + 10 * 86400000), ...withTimers() });
  const la = await idleAt(a, {});
  await fireCold(a, la - T0 + ARMED['1h']);
  assert.deepEqual(shownLines(a), []);
  assert.deepEqual(cold(a, 'skipped').map((x) => x.reason), ['sleeping']);
  const b = setup({ config: LOW, files: sleeping(T0 + 1000), ...withTimers() });
  const lb = await idleAt(b, {});
  await fireCold(b, lb - T0 + ARMED['1h']);
  assert.equal(shownLines(b).length, 1);
});

test('zero added cost: no model fork, no agent spawn, no compaction, nothing appended to the conversation, no ping caused by the line', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  const before = { ...s.f.calls };
  await fireCold(s, last - T0 + ARMED['1h']);
  await submit(s);
  assert.equal(shownLines(s).length, 1);
  for (const k of ['model.fork', 'agent.spawn', 'session.compact', 'session.append']) assert.equal(s.f.calls[k] || 0, before[k] || 0, k);
  assert.equal(s.f.forks.length, 0);
  assert.equal(s.f.spawns.length, 0);
  assert.equal(s.f.appended.length, 0);
  // the only engine call the line makes is ui.status (and the hint state file)
  assert.equal((s.f.calls['ui.status'] || 0), 2, 'the line, then its clearing at the prompt');
});

// ---------------------------------------------------------------- outcomes

test('the next prompt clears the line; a manual compaction after the line is followed; the state counts it', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  await submit(s);
  assert.equal(s.f.statuses[s.f.statuses.length - 1], undefined, 'cleared');
  await compactManual(s);
  assert.deepEqual(hintEvents(s, 'followed').map((x) => x.id), ['cold-return']);
  assert.deepEqual(hintEvents(s, 'ignored'), []);
  const rec = stateOf(s).hints['cold-return'];
  assert.deepEqual([rec.shown, rec.followed, rec.ignored, rec.streak], [1, 1, 0, 0]);
});

test('/clear after the line is followed (session.end with reason clear); a plain exit is neither', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  await endSession(s, 'clear');
  assert.deepEqual(hintEvents(s, 'followed').map((x) => x.id), ['cold-return']);
  const t = setup({ config: LOW, ...withTimers() });
  const lt = await idleAt(t, {});
  await fireCold(t, lt - T0 + ARMED['1h']);
  await endSession(t, 'exit');
  assert.deepEqual(hintEvents(t, 'followed'), []);
  assert.deepEqual(hintEvents(t, 'ignored'), []);
});

test('ignored: the next main request after the person\'s prompt, with no compaction and no /clear; a request before any prompt is not an ignore', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  const last = await idleAt(s, {});
  await fireCold(s, last - T0 + ARMED['1h']);
  await request(s, { prompt: 200000, usage: usageOf(200000) }); // before any prompt of the person
  assert.deepEqual(hintEvents(s, 'ignored'), []);
  await submit(s);
  await request(s, { prompt: 200000, usage: usageOf(200000) });
  const ig = hintEvents(s, 'ignored');
  assert.equal(ig.length, 1);
  assert.deepEqual([ig[0].id, ig[0].streak], ['cold-return', 1]);
  assert.equal(s.st.hints.pending.has('cold-return'), false);
  assert.equal(stateOf(s).hints['cold-return'].ignored, 1);
  await request(s, { prompt: 200000, usage: usageOf(200000) });
  assert.equal(hintEvents(s, 'ignored').length, 1, 'counted once');
});

test('three sessions of ignores put the line to sleep for 30 days (the framework\'s rule, the id\'s own record)', async () => {
  let files = {};
  for (let i = 0; i < 3; i++) {
    const s = setup({ config: LOW, files, ...withTimers() });
    const last = await idleAt(s, {});
    await fireCold(s, last - T0 + ARMED['1h']);
    await submit(s);
    await request(s, { prompt: 200000, usage: usageOf(200000) });
    const rec = stateOf(s).hints['cold-return'];
    assert.equal(rec.ignored, i + 1);
    if (i < 2) assert.equal(rec.sleepUntil, null);
    else assert.equal(rec.sleepUntil, s.T.now + 30 * 86400000);
    assert.equal(rec.streak, i < 2 ? i + 1 : 0, 'the streak starts over when the line goes to sleep');
    // the next round is another session (the fake engine always says the same session id)
    files = { [STATE_FILE]: JSON.stringify({ ...stateOf(s), hints: { ...stateOf(s).hints, 'cold-return': { ...rec, lastSession: 'older' } } }) };
  }
});

test('H3 a price-step notice still pending when the cold-return line shows: both stay pending apart and each gets its own outcome', async () => {
  // turn 1 starts the session at 80,000; turn 2 is 200,000 tokens of which 100,000 are plain input and 100,000 written (1h): above the
  // step (100k) it costs extra 100,000 x (0.5 - 0.1) = 40,000 + 100,000 x (1.0 - 0.2) = 80,000 -> 0.12 >= the 0.01 budget: the price-step line
  const s = setup({ config: LOW, ...withTimers() });
  await start(s);
  await turn(s, { ctx: 80000 });
  s.T.now = T0 + M;
  await turn(s, { ctx: 200000, usage: { input_tokens: 100000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100000, ephemeral_1h_input_tokens: 100000 } });
  assert.match(shownLines(s)[0], /price step/);
  assert.deepEqual([...s.st.hints.pending.keys()], ['price-step']);
  await fireCold(s, M + ARMED['1h']);
  assert.equal(shownLines(s).length, 2);
  assert.match(shownLines(s)[1], /^Cache expired: next message/);
  assert.deepEqual([...s.st.hints.pending.keys()].sort(), ['cold-return', 'price-step'], 'two slots, not one');
  await submit(s);
  // the next main request: the cold-return notice is ignored (its rule); the price-step notice has only one request counted (its rule)
  await request(s, { prompt: 200000, usage: usageOf(200000) });
  assert.deepEqual(hintEvents(s, 'ignored').map((x) => x.id), ['cold-return']);
  assert.deepEqual([...s.st.hints.pending.keys()], ['price-step']);
  // a manual compaction now follows the price-step notice only
  await compactManual(s);
  assert.deepEqual(hintEvents(s, 'followed').map((x) => x.id), ['price-step']);
  const r = stateOf(s).hints;
  assert.deepEqual([r['price-step'].shown, r['price-step'].followed, r['price-step'].ignored], [1, 1, 0]);
  assert.deepEqual([r['cold-return'].shown, r['cold-return'].followed, r['cold-return'].ignored], [1, 0, 1]);
});

test('a cold-return resolver is registered beside the price-step one; a manual compaction follows it', () => {
  const r = mod.hintResolversForTest();
  assert.deepEqual(Object.keys(r), ['price-step', 'cold-return']);
  assert.equal(r['cold-return'].followedByCompaction, true);
  assert.equal(r['cold-return'].resolve({ prompted: false, requests: 0 }, { prompt: 1, step: null }), 'keep');
  assert.equal(r['cold-return'].resolve({ prompted: true, requests: 0 }, { prompt: 1, step: null }), 'ignored');
});

// ---------------------------------------------------------------- H1, H2: the price-step figure and its words

const SPLIT = {
  // base: input 1, output 5, write 5m 1.25, write 1h 2, read 0.1; above 100,000 prompt tokens: input 2x, output 1.5x, the rest 2x
  [HAIKU]: { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, longPrompt: { abovePromptTokens: 100000, input: 2, output: 7.5, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2 } },
};

test('H1 a price entry whose long prices differ per token kind (input 2x, output 1.5x): the extra is long minus base kind by kind, not one ratio of the whole', () => {
  // one request: in 20,000, cache read 90,000 (prompt 110,000, above the 100,000 step), out 10,000.
  // base cost: 20,000 x 1 + 10,000 x 5 + 90,000 x 0.1 = 20,000 + 50,000 + 9,000 = 79,000 / 1e6 = 0.079
  // long cost: 20,000 x 2 + 10,000 x 7.5 + 90,000 x 0.2 = 40,000 + 75,000 + 18,000 = 133,000 / 1e6 = 0.133
  // extra = 0.133 - 0.079 = 0.054. (One input ratio on the whole base cost would say 0.079; one output ratio 0.0395.)
  const cfg = { stats: { pricesPerMTok: SPLIT } };
  const p = hintsLib.stepPricing(cfg, HAIKU);
  assert.deepEqual(p.step, { lo: 100000, factor: 2, source: 'seed' });
  const u = { in: 20000, out: 10000, cr: 90000, cw: 0, cw5: 0, cw1: 0 };
  assert.ok(Math.abs(hintsLib.requestExtra(u, p) - 0.054) < 1e-12);
  assert.ok(Math.abs(hintsLib.priceStepFigure([u, u], p) - 0.108) < 1e-12);
});

test('H2 the price-step line says "input costs Nx" and N is the input ratio of the pricing in force, one decimal; true where the ratios differ by kind or the step\'s source differs from the card', async () => {
  // user entry: input 2x, output 1.5x -> "input costs 2x" (never 1.5x or an average)
  const user = setup({ config: { ...LOW, stats: { pricesPerMTok: SPLIT } } });
  await start(user);
  await request(user, { prompt: 0, usage: { input_tokens: 20000, output_tokens: 10000, cache_read_input_tokens: 90000, cache_creation_input_tokens: 0 } });
  const l = shownLines(user);
  assert.equal(l.length, 1, JSON.stringify(user.f.statuses));
  assert.match(l[0], /^About \$0\.05 extra so far \(an estimate\): .*where input costs 2x\./, l[0]);
  assert.equal(/they cost 2x|cost 1\.5x/.test(l[0]), false);
  assert.equal(hintEvents(user, 'shown')[0].factor, 2);
  // the seed (5x all kinds): "input costs 5x"
  const seed = setup({ config: LOW });
  await start(seed);
  await request(seed, { prompt: 120000 });
  assert.match(shownLines(seed)[0], /where input costs 5x\./);
  // pure: a card whose base differs from the long prices of the step's source: the ratio is long input / the card's input (0.2 -> 0.5 = 2.5x, not the seed's 5x)
  const x = { step: { lo: 100000, factor: 5, source: 'seed' }, base: { input: 0.2, output: 1, cacheWrite5m: 0.25, cacheWrite1h: 0.4, cacheRead: 0.02 }, long: { input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05 } };
  assert.equal(hintsLib.inputRatio(x), 2.5);
  assert.equal(hintsLib.inputRatio({ ...x, long: null }), 5, 'only a factor is known: the factor is the input ratio of the entry that has the step');
  assert.match(hintsLib.priceStepText({ modelId: HAIKU, step: x.step, figureUsd: 0.6, inputRatio: hintsLib.inputRatio(x) }), /^About \$0\.60 extra .*where input costs 2\.5x\./);
});

// ---------------------------------------------------------------- the fix round: F3-F8, F5

const SKIP = async () => ({ skip: 'nothing to do' });
const compactWith = (s, trigger, next) => s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger }), next);

test('F5a once an automatic compaction is seen for the idle, a turn end with no new main request arms no timer', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  await idleAt(s, {});
  await compactWith(s, 'auto', async () => ({ messages: [] }));
  await settle();
  assert.equal(coldTimers(s).length, 0);
  await turnEnd(s, 'again');
  assert.equal(coldTimers(s).length, 0, 'the cache is the summary\'s: the turn end arms nothing');
  assert.deepEqual(shownLines(s), []);
});

test('F5b a LIVE timer while a compaction is open shows no line (the timer is armed after the compaction started)', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  await start(s);
  await turn(s, { ctx: 80000 });
  let release;
  const gate = new Promise((r) => (release = r));
  const run = compactWith(s, 'manual', async () => (await gate, { messages: [] }));
  await settle();
  s.T.now = T0 + M;
  await turn(s, { ctx: 200000 }); // a turn ends while the compaction is still open: its end arms the line's timer
  assert.equal(coldTimers(s).length, 1, 'the timer is live');
  await fireCold(s, M + ARMED['1h']);
  assert.deepEqual(shownLines(s), [], 'a compaction is under way: no line');
  release();
  await run;
  await settle();
  assert.deepEqual(shownLines(s), []);
  assert.equal(s.st.hints.settled.has('cold-return'), false, 'nothing settled: the compaction is the reason');
});

test('F5c price-step: a learned card whose base input price (0.2) differs from the long input price of the seed step (0.5): "input costs 2.5x", not the seed factor 5x', async () => {
  // learned card without a step, prices doubled: input 0.2, output 1, write 5m 0.25, write 1h 0.4, read 0.02; the seed's step (100,000; long input 0.5)
  // factor in the entry = 0.5 / 0.1 = 5 (the seed's own base); the card's base input is 0.2: the ratio named is 0.5 / 0.2 = 2.5.
  // one request of 120,000 plain input tokens: extra = 120,000 x (0.5 - 0.2) = 36,000 / 1e6 = 0.036 -> $0.04
  const [file, text] = Object.entries(learnedStepCard())[0];
  const c = mc.parseCard(text);
  c.card = { ...c.card, in: 0.2, w5: 0.25, w1: 0.4, cr: 0.02, out: 1 };
  c.step = null;
  const s = setup({ config: LOW, files: { [file]: mc.serializeCard(c) }, modelLabel: 'Haiku 5.5' });
  await start(s);
  await request(s, { prompt: 120000 });
  assert.equal(s.st.cfg.stats.pricesPerMTok[HAIKU].source, 'learned', 'the case really runs on the learned card');
  assert.equal(s.st.cfg.stats.pricesPerMTok[HAIKU].input, 0.2);
  const l = shownLines(s);
  assert.equal(l.length, 1, JSON.stringify(s.f.statuses));
  assert.match(l[0], /^About \$0\.04 extra .*where input costs 2\.5x\./, l[0]);
  assert.equal(hintsLib.inputRatio(hintsLib.stepPricing(s.st.cfg, HAIKU)), 2.5);
  assert.equal(hintEvents(s, 'shown')[0].factor, 2.5);
});

test('F3 a resumed session: the first request seen is the whole resumed conversation, so no /clear figure; a fresh start and a /clear keep it', async () => {
  // 1h, 200,000: continuing 0.20, compact-first 0.14 as in the first test; the fresh start would be the first request seen (80,000 -> 0.02)
  const withSource = async (source) => {
    const s = setup({ config: LOW, ...withTimers() });
    await start(s);
    await s.hooks['classic.SessionStart'](s.f.$, Object.freeze({ hook_event_name: 'SessionStart', source }), async () => ({}));
    await turn(s, { ctx: 80000 });
    s.T.now = T0 + M;
    await turn(s, { ctx: 200000 });
    await fireCold(s, M + ARMED['1h']);
    return shownLines(s);
  };
  const resumed = await withSource('resume');
  assert.equal(resumed.length, 1);
  assert.match(resumed[0], /\/compact first about \$0\.14 \(estimates\)\. Same task: \/compact first \(a summary replaces the conversation\)\./);
  assert.equal(/\/clear/.test(resumed[0]), false);
  for (const source of ['startup', 'clear']) {
    const l = await withSource(source);
    assert.match(l[0], /New task: \/clear, about \$0\.02\. Your next message writes about 200k tokens again/, source);
  }
});

test('F6 a prompt that arrives while the timer\'s show waits for the state file: no line, nothing settled, no later ignore', async () => {
  // the price-step notice is off here: it would read (and keep) the state file before the timer fires, so nothing would wait
  const s = setup({ config: { hints: { minUsd: 0.01, off: ['price-step'] } }, ...withTimers() });
  let release;
  const gate = new Promise((r) => (release = r));
  const slow$ = { ...s.f.$, fs: { ...s.f.$.fs, read: async (p, o) => (String(p) === STATE_FILE && (await gate), s.f.$.fs.read(p, o)) } };
  const last = await idleAt(s, { $: slow$ });
  assert.equal(coldTimers(s).length, 1);
  assert.equal(s.f.reads.includes(STATE_FILE), false, 'the state file has not been read yet');
  s.T.now = last + ARMED['1h'];
  const run = s.f.fire((x) => x.ms === ARMED['1h']); // waits in the state read (its bound, 1 s on the fake's scaled clock, is a real timer: no settle() here)
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(shownLines(s), [], 'still waiting for the file');
  await s.hooks['prompt.submit'](s.f.$, Object.freeze({ text: 'next' }), async (x) => x); // the person is back
  release();
  await run;
  await settle();
  assert.deepEqual(shownLines(s), [], 'no line after the person is back');
  assert.equal(s.st.hints.settled.has('cold-return'), false, 'not settled');
  assert.equal(s.st.hints.pending.has('cold-return'), false);
  await request(s, { prompt: 200000, usage: usageOf(200000) });
  assert.deepEqual(hintEvents(s, 'ignored'), []);
  assert.equal(stateOf(s), null, 'nothing saved');
});

test('F7 a precompute that installs nothing, and a compaction the plugin answered with a skip: the line is armed again; a real one still ends it', async () => {
  for (const [name, trigger, next] of [['precompute', 'precompute', async () => ({ messages: [] })], ['skip', 'auto', SKIP]]) {
    const s = setup({ config: LOW, ...withTimers() });
    const last = await idleAt(s, {});
    s.st.ic = { known: 'off', minTokens: 200000 }; // R3: a precompute re-arms the line only where idle compaction cannot act (was: the default, unread state)
    await compactWith(s, trigger, next);
    await settle();
    assert.equal(coldTimers(s).length, 1, `${name}: armed again`);
    await fireCold(s, last - T0 + ARMED['1h']);
    assert.equal(coldLines(s).length, 1, `${name}: the line`);
  }
  const t = setup({ config: LOW, ...withTimers() });
  await idleAt(t, {});
  await compactWith(t, 'auto', async () => ({ messages: [] }));
  await settle();
  assert.equal(coldTimers(t).length, 0, 'an automatic compaction that went through: no line');
});

test('F7 a manual compaction answered with a skip does not bring the line back (the person is at the prompt)', async () => {
  const s = setup({ config: LOW, ...withTimers() });
  await idleAt(s, {});
  await submit(s);
  await compactWith(s, 'manual', SKIP);
  await settle();
  assert.equal(coldTimers(s).length, 0);
});

test('R3 a precompute re-arms the line only where idle compaction cannot act (known off, or not read); where it may (on, unknown) no timer', async () => {
  for (const [ic, timers] of [[{ known: 'off', minTokens: 200000 }, 1], [null, 1], [{ known: 'on', minTokens: 200000 }, 0], [{ known: 'unknown', minTokens: 200000 }, 0]]) {
    const s = setup({ config: LOW, ...withTimers() });
    const last = await idleAt(s, {});
    s.st.ic = ic;
    await compactWith(s, 'precompute', async () => ({ messages: [] }));
    await settle();
    const name = ic ? ic.known : 'not read';
    assert.equal(coldTimers(s).length, timers, `idle compaction ${name}: timers`);
    if (timers) {
      await fireCold(s, last - T0 + ARMED['1h']);
      assert.equal(coldLines(s).length, 1, `idle compaction ${name}: the line`);
    }
  }
});

test('R1 a compaction that starts while the line is being shown (the show waits for the state file): no line, whatever the order of the releases', async () => {
  const s = setup({ config: { hints: { minUsd: 0.01, off: ['price-step'] } }, ...withTimers() });
  let release;
  const gate = new Promise((r) => (release = r));
  const slow$ = { ...s.f.$, fs: { ...s.f.$.fs, read: async (p, o) => (String(p) === STATE_FILE && (await gate), s.f.$.fs.read(p, o)) } };
  const last = await idleAt(s, { $: slow$ });
  s.T.now = last + ARMED['1h'];
  const run = s.f.fire((x) => x.ms === ARMED['1h']); // the show is now waiting for the state file; the person has not come back, no turn is open
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(shownLines(s), [], 'still waiting for the file');
  let releaseCompaction;
  const compactionGate = new Promise((r) => (releaseCompaction = r));
  const compaction = compactWith(s, 'auto', async () => (await compactionGate, { messages: [] })); // starts during the show, still running
  await new Promise((r) => setImmediate(r));
  release(); // only the cancel generation tells this show that its period was cancelled: nothing else about the idle changed
  await run;
  await settle();
  assert.deepEqual(shownLines(s), [], 'no line: the compaction cancelled the period');
  assert.equal(s.st.hints.settled.has('cold-return'), false, 'not settled');
  releaseCompaction();
  await compaction;
  await settle();
  assert.deepEqual(coldLines(s), []);
});

test('R2 the re-arm after a skipped compaction has two guards, each tested alone: an automatic skip after the person is back (no turn open), and a manual skip with no prompt', async () => {
  const a = setup({ config: LOW, ...withTimers() });
  await idleAt(a, {});
  await submit(a); // the person is back; no turn has begun
  assert.equal(mod.kaStateForTest().turnOpen, false);
  await compactWith(a, 'auto', SKIP);
  await settle();
  assert.equal(coldTimers(a).length, 0, 'automatic skip, the person is back: no timer');
  const m = setup({ config: LOW, ...withTimers() });
  await idleAt(m, {});
  await compactWith(m, 'manual', SKIP); // no prompt came before it
  await settle();
  assert.equal(coldTimers(m).length, 0, 'manual skip, no prompt: no timer');
});

test('F8 a ping that missed (it wrote the cache again) counts as a touch for the line: nothing at the old expiry, the line at the new one; keep-alive records the ping as before', async () => {
  // 150,000 tokens (figure 0.0387, as in the renewal test); the ping at 54 minutes answers with a full write: cr 100, cw 149,900 -> a miss (share 0.0007)
  const fork = async () => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 149900 } });
  const s = setup({ config: SMALL, ...withTimers(), rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], forkImpl: fork });
  const last = await idleAt(s, { first: 20000, ctx: 150000 });
  s.T.now = last + 54 * M;
  assert.ok(await s.f.fire((x) => x.ms > 30000 && x.ms !== ARMED['1h']), 'the ping went');
  await settle();
  const ping = mod.kaStateForTest().idles.get('main').pings[0];
  assert.deepEqual([ping.outcome, ping.renewed, ping.cw], ['answered', false, 149900], 'keep-alive\'s own record is unchanged: not renewed');
  s.T.now = last + ARMED['1h'];
  await s.f.fire((x) => x.ms === ARMED['1h']);
  await settle();
  assert.deepEqual(coldLines(s), [], 'the ping wrote the cache at 54 minutes: it has not lapsed');
  const again = s.f.timers[s.f.timers.length - 1];
  assert.equal(again.ms, 54 * M);
  s.T.now = last + 54 * M + ARMED['1h'];
  again.fired = true;
  await again.fn();
  await settle();
  assert.equal(coldLines(s).length, 1);
});

test('F8 a ping that failed (no answer) is no touch: the line comes at the old expiry', async () => {
  const s = setup({ config: SMALL, ...withTimers(), rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], forkImpl: async () => ({ isAnswered: false, reason: 'error' }) });
  const last = await idleAt(s, { first: 20000, ctx: 150000 });
  s.T.now = last + 54 * M;
  assert.ok(await s.f.fire((x) => x.ms > 30000 && x.ms !== ARMED['1h']), 'the ping went');
  await settle();
  await fireCold(s, last - T0 + ARMED['1h']);
  assert.equal(coldLines(s).length, 1);
});
