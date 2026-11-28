// 0.5.0 WP7 round W5: the `price-step` notice. A model whose price rises above a prompt size (Haiku 5.5: five times above
// 100,000 prompt tokens) shows ONE status-line text per session once the requests above the step have cost enough extra to
// matter: the figure is an estimate (what those requests cost over the price below the step), computed from this session's
// own requests and the model's step (the learned card first, the seed table second). Through the real mod with the fake engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import { DEFAULTS } from './helpers.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as hintsLib from '../lib/hints.mjs';
import { usageOf } from '../lib/telemetry.mjs';
import { HAIKU, DAY, T0, LOW, STATE_FILE, setup, start, request, submit, compactManual, endSession, hintEvents, stateOf, shownLines, learnedStepCard } from './wp7-hints-kit.mjs';

// Above the step Haiku 5.5 costs 0.5 USD per million plain input tokens, below it 0.1: a 120,000-token request costs
// 0.06, 0.048 of it the step's doing (x 0.8, shown as 0.05); a 99,000-token request costs 0.0099 and has no share.

test('seeded step (Haiku 5.5): requests at 99k and 120k give one line whose figure is 0.8 of the above-step request; the event says so', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 99000 });
  assert.deepEqual(s.f.statuses, [], 'under the step: nothing');
  await request(s, { prompt: 120000 });
  const lines = shownLines(s);
  assert.equal(lines.length, 1, JSON.stringify(s.f.statuses));
  assert.equal(/usage-saver/.test(lines[0]), false, 'no name of the plugin\'s own: Claude Code prefixes the line');
  assert.match(lines[0], /claude-haiku-5-5/);
  assert.match(lines[0], /100k-token price step/);
  assert.match(lines[0], /5x/);
  assert.match(lines[0], /\$0\.05\b/, 'the figure to two places: 0.048 -> 0.05');
  assert.match(lines[0], /estimate/i, 'worded as an estimate (I6)');
  assert.match(lines[0], /\/compact/);
  const shown = hintEvents(s, 'shown');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, 'price-step');
  assert.equal(shown[0].figureUsd, 0.05);
  assert.equal(shown[0].budgetUsd, 0.01);
  assert.deepEqual([shown[0].modelId, shown[0].aboveTokens, shown[0].factor, shown[0].source], ['claude-haiku-5-5', 100000, 5, 'seed']);
});

test('the figure sums the requests above the step only (each at its own prompt size), not the ones below', async () => {
  const s = setup({ config: { hints: { minUsd: 0.12 } } });
  await start(s);
  await request(s, { prompt: 99000 });
  await request(s, { prompt: 150000 }); // 0.075 -> 0.06 over the low price: under the 0.12 budget
  assert.deepEqual(s.f.statuses, []);
  await request(s, { prompt: 150000 }); // 0.12 together
  const lines = shownLines(s);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\$0\.12\b/);
  assert.equal(hintEvents(s, 'shown')[0].figureUsd, 0.12);
});

test('under the budget no line (one skipped event, once); above it one line, once; a later request above the step adds no second line', async () => {
  const s = setup(); // the default budget: 0.50 USD
  await start(s);
  await request(s, { prompt: 120000 });
  await request(s, { prompt: 130000 });
  await request(s, { prompt: 140000 });
  assert.deepEqual(s.f.statuses, [], 'a figure of cents is under the default budget');
  const skipped = hintEvents(s, 'skipped');
  assert.deepEqual(skipped.map((x) => [x.id, x.reason]), [['price-step', 'below-budget']], 'once per session and reason');
  assert.equal(hintEvents(s, 'shown').length, 0);

  const t = setup();
  await start(t);
  await request(t, { prompt: 1500000 }); // 0.75 USD of input, 0.60 of it the step's
  assert.equal(shownLines(t).length, 1);
  const ev = hintEvents(t, 'shown')[0];
  assert.deepEqual([ev.figureUsd, ev.budgetUsd], [0.6, 0.5]);
  await request(t, { prompt: 1500000 });
  await request(t, { prompt: 1500000 });
  assert.equal(shownLines(t).length, 1, 'once per session');
  assert.equal(hintEvents(t, 'shown').length, 1);
});

test('the budget is the larger of 0.50 USD and 5% of the session: Claude Code\'s own figure when it gives one', async () => {
  // a session already worth 20 USD by Claude Code's figure: the budget is 1.00, the figure 0.60 is under it
  const big = setup({ cost: { usd: 20 } });
  await start(big);
  await big.hooks['session.measure'](big.f.$, Object.freeze({ context: {}, rateLimits: [], changed: ['cost'], cost: { usd: 20, hasUnknownPrice: false } }), async (x) => x);
  await request(big, { prompt: 1500000 });
  assert.deepEqual(shownLines(big), []);
  assert.deepEqual(hintEvents(big, 'skipped').map((x) => x.reason), ['below-budget']);
});

test('a manual compaction before the third main request after the hint: followed (streak back to 0); later requests add nothing', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  assert.equal(shownLines(s).length, 1);
  await request(s, { prompt: 125000 });
  await compactManual(s, 'manual');
  assert.deepEqual(hintEvents(s, 'followed').map((x) => x.id), ['price-step']);
  await request(s, { prompt: 30000 });
  await request(s, { prompt: 130000 });
  await request(s, { prompt: 130000 });
  assert.equal(hintEvents(s, 'ignored').length, 0);
  const st = stateOf(s);
  assert.equal(st.hints['price-step'].followed, 1);
  assert.equal(st.hints['price-step'].streak, 0);
  assert.equal(st.hints['price-step'].shown, 1);
});

test('a compaction that is not manual (auto) is not a follow; an agent\'s compaction neither', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  await compactManual(s, 'auto');
  await s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger: 'manual', agentId: 'a1' }), async () => ({ messages: [] }));
  assert.equal(hintEvents(s, 'followed').length, 0);
});

test('three main requests above the step after the person\'s next prompt, no manual compaction: ignored once, at the third; the state counts it', async () => {
  // review F1: the requests of the turn that raised the line do not count; the person's next prompt starts the count
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  await submit(s);
  await request(s, { prompt: 121000 });
  await request(s, { prompt: 122000 });
  assert.equal(hintEvents(s, 'ignored').length, 0, 'two requests after the hint are not yet three');
  await request(s, { prompt: 123000 });
  const ig = hintEvents(s, 'ignored');
  assert.equal(ig.length, 1);
  assert.deepEqual([ig[0].id, ig[0].streak], ['price-step', 1]);
  await request(s, { prompt: 124000 });
  assert.equal(hintEvents(s, 'ignored').length, 1, 'decided once');
  const st = stateOf(s).hints['price-step'];
  assert.deepEqual([st.shown, st.ignored, st.streak, st.followed], [1, 1, 1, 0]);
  assert.equal(st.sleepUntil, null);
});

test('a prompt that falls below the step before the third request, with no manual compaction, is neither followed nor ignored', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  await request(s, { prompt: 30000 }); // /clear or an auto compaction: not this hint's doing
  await request(s, { prompt: 130000 });
  await request(s, { prompt: 130000 });
  await request(s, { prompt: 130000 });
  assert.equal(hintEvents(s, 'followed').length + hintEvents(s, 'ignored').length, 0);
});

test('three ignores put the notice to sleep for 30 days (event, state); the next session finds it sleeping; after 30 days it shows again', async () => {
  const seeded = { v: 1, hints: { 'price-step': { shown: 2, followed: 0, ignored: 2, streak: 2, sleepUntil: null, lastShownAt: T0 - 5 * DAY, lastSession: 'old-session' } } };
  const s = setup({ config: LOW, files: { [STATE_FILE]: JSON.stringify(seeded) } });
  await start(s);
  await request(s, { prompt: 120000 });
  await submit(s); // review F1: the count starts at the person's next prompt
  for (const p of [121000, 122000, 123000]) await request(s, { prompt: p });
  assert.equal(hintEvents(s, 'ignored')[0].streak, 3);
  const sl = hintEvents(s, 'sleep');
  assert.deepEqual(sl.map((x) => [x.id, x.days]), [['price-step', 30]]);
  const st = stateOf(s).hints['price-step'];
  assert.equal(st.sleepUntil, T0 + 30 * DAY);
  assert.equal(st.streak, 0);
  assert.equal(st.ignored, 3);

  // another session, the saved file as it is: asleep
  const t = setup({ config: LOW, files: { [STATE_FILE]: s.f.written[STATE_FILE] }, hookEnv: { CLAUDE_PID: '4243' } });
  await start(t);
  await request(t, { prompt: 120000 });
  assert.deepEqual(t.f.statuses, []);
  assert.deepEqual(hintEvents(t, 'skipped').map((x) => x.reason), ['sleeping']);
  // the 30 days have passed
  const u = setup({ config: LOW, files: { [STATE_FILE]: s.f.written[STATE_FILE] } });
  u.T.now = T0 + 30 * DAY;
  u.f.$.session.id = async () => 'sess-9'; // a later session has its own id
  await start(u);
  await request(u, { prompt: 120000 });
  assert.equal(shownLines(u).length, 1);
});

test('session.end with a pending hint: neither followed nor ignored (dropped)', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  await request(s, { prompt: 121000 });
  await endSession(s);
  assert.equal(hintEvents(s, 'followed').length + hintEvents(s, 'ignored').length, 0);
  assert.equal(stateOf(s).hints['price-step'].ignored, 0);
});

test('the next prompt clears the line (the status is set back to undefined); nothing is cleared when no hint was shown', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await submit(s);
  assert.deepEqual(s.f.statuses, [], 'no hint shown: no clear call either');
  await request(s, { prompt: 120000 });
  assert.equal(s.f.statuses.length, 1);
  await submit(s);
  assert.equal(s.f.statuses.length, 2);
  assert.equal(s.f.statuses[1], undefined);
  await submit(s);
  assert.equal(s.f.statuses.length, 2, 'cleared once');
});

test('a model with no step (no card step, no seed step) gives no line and no event; neither does an unknown model with no price', async () => {
  for (const model of ['claude-haiku-4-5', 'claude-sonnet-5-5', 'claude-nonesuch-9']) {
    const s = setup({ model, config: LOW });
    await start(s);
    for (const p of [120000, 600000, 1500000]) await request(s, { prompt: p });
    assert.deepEqual(s.f.statuses, [], model);
    assert.equal(hintEvents(s).length, 0, model);
  }
});

test('stepOf: the same model gives the same step from the seed table and from a learned card; none for a model without one', async () => {
  const hints = await import('../lib/hints.mjs');
  const seed = hints.stepOf(DEFAULTS, HAIKU);
  assert.deepEqual(seed, { lo: 100000, factor: 5, source: 'seed' });
  assert.equal(hints.stepOf(DEFAULTS, 'claude-haiku-4-5'), null);
  assert.equal(hints.stepOf(DEFAULTS, 'claude-nonesuch-9'), null);
  assert.equal(hints.stepOf(DEFAULTS, undefined), null);
  assert.equal(hints.stepOf(null, HAIKU), null);
  assert.deepEqual(hints.stepOf(DEFAULTS, 'claude-haiku-5-5[1m]'), seed, 'the id resolves as the price table resolves it');
});

test('a learned-card step and the seed step give the same figure and the same text on the same rows', async () => {
  const run = async (files) => {
    const s = setup({ config: LOW, files, modelLabel: 'Haiku 5.5' }); // a label Claude Code knows: the card is not a cc-default one
    await start(s);
    for (const p of [99000, 120000]) await request(s, { prompt: p });
    return { lines: shownLines(s), ev: hintEvents(s, 'shown') };
  };
  const seed = await run({});
  const card = await run(learnedStepCard());
  assert.equal(seed.lines.length, 1);
  assert.deepEqual(card.lines, seed.lines);
  assert.equal(card.ev[0].figureUsd, seed.ev[0].figureUsd);
  assert.equal(card.ev[0].source, 'card');
  assert.equal(seed.ev[0].source, 'seed');
});

test('the learned step is the card\'s: a card with a step at 150k (factor 3) gives its own threshold and factor', async () => {
  const hints = await import('../lib/hints.mjs');
  const mc = await import('../lib/modelcard.mjs');
  const files = learnedStepCard();
  const [file, text] = Object.entries(files)[0];
  const c = mc.parseCard(text);
  c.step = { lo: 145000, hi: 155000, factor: 3, n: 2 };
  const s = setup({ config: LOW, files: { [file]: mc.serializeCard(c) }, modelLabel: 'Haiku 5.5' });
  await start(s);
  await request(s, { prompt: 120000 });
  assert.deepEqual(s.f.statuses, [], '120k is under the learned step');
  await request(s, { prompt: 200000 });
  const line = shownLines(s)[0];
  assert.match(line, /150k-token price step/);
  assert.match(line, /3x/);
  assert.equal(hints.stepOf(s.st.cfg, HAIKU).source, 'card');
});

test('agent requests above the step never trigger the notice (the main loop only), but their cost counts in the session total', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 900000, agentId: 'a1' });
  assert.deepEqual(s.f.statuses, []);
  assert.equal(hintEvents(s).length, 0);
  await request(s, { prompt: 120000 });
  assert.equal(shownLines(s).length, 1);
});

test('the text and every event: no path, no user text, no file text, no account or project id; numbers and the model id only', async () => {
  const s = setup({ config: LOW, cwd: '/secret/project' });
  await start(s, Object.freeze({ cwd: '/secret/project', surface: 'terminal', isInteractive: true }));
  await request(s, { prompt: 120000 });
  await submit(s, 'my private prompt text');
  const text = shownLines(s)[0];
  assert.equal(text.replace('/compact', '').includes('/'), false, text);
  for (const bad of ['secret', 'project', 'private', '/data', '/home', 'sess-1']) assert.equal(text.includes(bad), false, bad);
  assert.ok(text.length < 240, `${text.length} chars: a short line`);
  for (const ev of hintEvents(s)) {
    for (const [k, v] of Object.entries(ev)) if (typeof v === 'string' && !['ts', 'session'].includes(k)) assert.equal(v.includes('/'), false, `${ev.action}.${k}`);
    assert.equal(JSON.stringify(ev).includes('secret'), false);
  }
  assert.equal(JSON.stringify(stateOf(s)).includes('secret'), false);
});

test('the figure is never NaN, Infinity or 0 for an unpriced usage: a request with no usage adds nothing', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 0, usage: { input_tokens: 'many' } });
  await request(s, { prompt: 0, usage: { input_tokens: 120000 } });
  const lines = shownLines(s);
  assert.equal(lines.length, 1);
  assert.equal(/NaN|Infinity|undefined|\$0\.00\b/.test(lines[0]), false, lines[0]);
});

test('the mod exports nothing new that holds `$`; resetForTest gives a fresh hint state per test', () => {
  const st = mod.resetForTest(() => T0);
  assert.ok(st.hints && typeof st.hints === 'object');
  for (const v of Object.values(st.hints)) assert.notEqual(typeof v, 'function');
});

// ---------------------------------------------------------------- fix round (review of round W5)

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);

// F2. The reviewer's rows, 99k and 120k prompts, then a request with every token kind. Haiku 5.5 per million tokens:
//   below the step (base):   input 0.1, cache read 0.01, cache write 0.125, output 0.5
//   above 100,000 (long):    input 0.5, cache read 0.05, cache write 0.625, output 2.5
// Row A, 99,000 plain input: at or under the step: no extra.
// Row B, 120,000 plain input: long 120000 x 0.5 = 60000, base 120000 x 0.1 = 12000 (units of 1e-6 USD): extra 48000 = 0.048.
// Row C, input 200000 + cache read 700000 + cache write 100000 + output 10000 (prompt 1,000,000):
//   long = 200000 x 0.5 + 700000 x 0.05 + 100000 x 0.625 + 10000 x 2.5 = 100000 + 35000 + 62500 + 25000 = 222500 -> 0.2225
//   base = 200000 x 0.1 + 700000 x 0.01 + 100000 x 0.125 + 10000 x 0.5 =  20000 +  7000 + 12500 +  5000 =  44500 -> 0.0445
//   extra = 0.2225 - 0.0445 = 0.178 (shown as 0.18). The three sources must agree on it.
const ROW_C = { input_tokens: 200000, output_tokens: 10000, cache_read_input_tokens: 700000, cache_creation_input_tokens: 100000 };
const LONG_HAIKU = { input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05 };
const BASE_HAIKU = { input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01 };

function learnedNoStepCard() {
  const files = learnedStepCard();
  const [file, text] = Object.entries(files)[0];
  const c = mc.parseCard(text);
  c.step = null;
  return { [file]: mc.serializeCard(c) };
}

test('F2 the extra of a request above the step is its cost at the long prices minus its cost at the base prices, kind by kind (pure)', () => {
  const p = hintsLib.stepPricing(DEFAULTS, HAIKU);
  assert.deepEqual(p.step, { lo: 100000, factor: 5, source: 'seed' });
  assert.deepEqual(p.base, BASE_HAIKU);
  assert.deepEqual(p.long, LONG_HAIKU);
  near(hintsLib.requestExtra(usageOf({ input_tokens: 99000 }), p), 0, 'row A');
  near(hintsLib.requestExtra(usageOf({ input_tokens: 100000 }), p), 0, 'exactly at the step is not above it');
  near(hintsLib.requestExtra(usageOf({ input_tokens: 120000 }), p), 0.048, 'row B');
  near(hintsLib.requestExtra(usageOf(ROW_C), p), 0.178, 'row C');
  near(hintsLib.requestUsd(usageOf(ROW_C), p), 0.2225, 'a request above the step is priced at the long prices');
  near(hintsLib.requestUsd(usageOf({ input_tokens: 99000 }), p), 0.0099, 'one under it at the base prices');
  // a step whose source gives only a factor: base cost x (factor - 1): row B base 0.012 x 4
  const only = { step: { lo: 100000, factor: 5, source: 'seed' }, base: BASE_HAIKU, long: null };
  near(hintsLib.requestExtra(usageOf({ input_tokens: 120000 }), only), 0.048, 'factor only');
  near(hintsLib.requestUsd(usageOf({ input_tokens: 120000 }), only), 0.06, 'factor only, whole cost');
  // no known step or no price: no pricing at all, and nothing usable gives 0, never NaN
  assert.equal(hintsLib.stepPricing(DEFAULTS, 'claude-haiku-4-5'), null);
  assert.equal(hintsLib.stepPricing(DEFAULTS, 'claude-nonesuch-9'), null);
  assert.equal(hintsLib.stepPricing(null, HAIKU), null);
  for (const bad of [null, usageOf({ input_tokens: 'x' }), { in: NaN, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 0 }, { in: Infinity, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 0 }]) {
    assert.equal(hintsLib.requestExtra(bad, p), 0);
  }
  assert.equal(hintsLib.requestExtra(usageOf(ROW_C), null), 0);
});

test('F2 seed only, learned card with a step, learned card without a step: the same figure on the same rows (0.178 -> $0.18)', async () => {
  const run = async (files) => {
    const s = setup({ config: LOW, files, modelLabel: 'Haiku 5.5' });
    await start(s);
    await request(s, { prompt: 99000 });
    await request(s, { prompt: 0, usage: ROW_C });
    return { lines: shownLines(s), ev: hintEvents(s, 'shown'), s };
  };
  const seed = await run({});
  const card = await run(learnedStepCard());
  const none = await run(learnedNoStepCard());
  assert.equal(seed.lines.length, 1);
  assert.match(seed.lines[0], /\$0\.18\b/);
  assert.deepEqual(card.lines, seed.lines);
  assert.deepEqual(none.lines, seed.lines, 'a learned card with no step yet: the seed table\'s long prices, the same figure');
  assert.deepEqual([seed.ev[0].figureUsd, card.ev[0].figureUsd, none.ev[0].figureUsd], [0.18, 0.18, 0.18]);
  assert.deepEqual([seed.ev[0].source, card.ev[0].source, none.ev[0].source], ['seed', 'card', 'seed']);
  assert.equal(none.s.st.cfg.stats.pricesPerMTok[HAIKU].source, 'learned', 'the no-step case really runs on a learned card');
  assert.equal(none.s.st.cfg.stats.pricesPerMTok[HAIKU].longPrompt, undefined, 'and that card has no long prices of its own');
});

test('F2 the plugin\'s fallback sum for the budget prices a request above the step at the long prices (120,000 plain input = 0.06, not 0.012)', async () => {
  for (const files of [{}, learnedStepCard(), learnedNoStepCard()]) {
    const s = setup({ config: LOW, files, modelLabel: 'Haiku 5.5' });
    await start(s);
    await request(s, { prompt: 120000 });
    near(s.st.hints.sumUsd, 0.06, Object.keys(files).join());
  }
});

// F1. Show at a request in the middle of a turn; the turn's later requests do not count; the person's next prompt starts the count.
test('F1 requests of the same turn after the line are not ignores; after the next prompt three requests are, exactly once', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  assert.equal(shownLines(s).length, 1);
  for (const p of [121000, 122000, 123000, 124000]) await request(s, { prompt: p });
  assert.equal(hintEvents(s, 'ignored').length, 0, 'tool rounds of the same turn: the person could not act yet');
  assert.equal(stateOf(s).hints['price-step'].ignored, 0);
  await submit(s);
  await request(s, { prompt: 125000 });
  await request(s, { prompt: 126000 });
  assert.equal(hintEvents(s, 'ignored').length, 0);
  await request(s, { prompt: 127000 });
  assert.equal(hintEvents(s, 'ignored').length, 1);
  await request(s, { prompt: 128000 });
  assert.equal(hintEvents(s, 'ignored').length, 1, 'once');
  const st = stateOf(s).hints['price-step'];
  assert.deepEqual([st.ignored, st.streak, st.sleepUntil], [1, 1, null]);
});

test('F1 a request that falls under the step still ends the notice, prompted or not; a manual compaction before the prompt is a follow', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  await request(s, { prompt: 30000 });
  await submit(s);
  for (const p of [130000, 130000, 130000, 130000]) await request(s, { prompt: p });
  assert.equal(hintEvents(s, 'ignored').length + hintEvents(s, 'followed').length, 0);
  const t = setup({ config: LOW });
  await start(t);
  await request(t, { prompt: 120000 });
  await compactManual(t);
  assert.deepEqual(hintEvents(t, 'followed').map((x) => x.id), ['price-step'], 'followed needs no prompt first');
});

// F4. A model whose id does not reduce to a card key (here: longer than 80 characters, with an account number) but still
// resolves to a price: no line, and the raw id is in no event.
test('F4 no card key for the model: no line; the raw model id (an account number) is in no event or state', async () => {
  const raw = `acct-123456789012-claude-haiku-5-5-deploy-${'z'.repeat(60)}`;
  assert.equal(mc.cardKey(raw), null, 'the premise: no card key');
  assert.ok(hintsLib.stepOf(DEFAULTS, raw), 'the premise: the price table still resolves it');
  const s = setup({ config: LOW, model: raw });
  await start(s);
  await request(s, { prompt: 120000 });
  await request(s, { prompt: 130000 });
  assert.deepEqual(s.f.statuses, []);
  const all = JSON.stringify([hintEvents(s), s.f.written[STATE_FILE] || '']);
  assert.equal(all.includes('123456789012'), false);
  assert.equal(hintEvents(s, 'shown').length, 0);
});

// F6. Pending is a map by hint id; each id has its own resolver; a second (test-only) resolver on the known id `cold-return`.
test('F6 two pending hints keep their own outcomes: price-step resolves by its rule, a test-only resolver by its own; a manual compaction follows price-step only', async () => {
  const s = setup({ config: LOW });
  await start(s);
  const resolvers = mod.hintResolversForTest();
  assert.deepEqual(Object.keys(resolvers), ['price-step', 'cold-return'], 'each built hint has its resolver');
  assert.ok(s.st.hints.pending instanceof Map);
  const builtColdReturn = resolvers['cold-return'];
  resolvers['cold-return'] = { followedByCompaction: false, resolve: (p) => ((p.requests += 1) >= 2 ? 'ignored' : 'keep') };
  try {
    await request(s, { prompt: 120000 });
    assert.deepEqual([...s.st.hints.pending.keys()], ['price-step']);
    s.st.hints.pending.set('cold-return', { id: 'cold-return', requests: 0, lo: 0, prompted: false });
    await request(s, { prompt: 121000 });
    assert.equal(hintEvents(s, 'ignored').length, 0);
    await compactManual(s);
    assert.deepEqual(hintEvents(s, 'followed').map((x) => x.id), ['price-step'], 'a compaction follows the hint whose resolver says so, not the other');
    assert.deepEqual([...s.st.hints.pending.keys()], ['cold-return'], 'the other stays pending');
    await request(s, { prompt: 122000 });
    const ig = hintEvents(s, 'ignored');
    assert.deepEqual(ig.map((x) => x.id), ['cold-return'], 'its own rule: the second request');
    assert.equal(s.st.hints.pending.size, 0);
    const st = stateOf(s).hints;
    assert.deepEqual([st['price-step'].followed, st['price-step'].ignored, st['cold-return'].followed, st['cold-return'].ignored], [1, 0, 0, 1]);
  } finally {
    resolvers['cold-return'] = builtColdReturn;
  }
});

test('F6 session.end drops every pending hint', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  s.st.hints.pending.set('cold-return', { id: 'cold-return', requests: 0, lo: 0, prompted: false });
  await endSession(s);
  assert.equal(s.st.hints.pending.size, 0);
});

// F8. The state write of a show is not awaited by the step's result (no latency for the person; nothing sent to a model).
test('F8 a state write that hangs does not hold the request\'s result; when it ends the state is saved', async () => {
  const s = setup({ config: LOW });
  await start(s);
  let release;
  const held = new Promise((r) => (release = r));
  const real = s.f.$.fs.write;
  // the fake clock fires deadlines early; here no deadline ever fires, so only the code's own structure can let the result through
  s.f.$ = { ...s.f.$, clock: { ...s.f.$.clock, after: () => ({ cancel() {} }) }, fs: { ...s.f.$.fs, write: (p, t) => (String(p).endsWith('hints/state.json') ? held.then(() => real(p, t)) : real(p, t)) } };
  try {
    const out = await Promise.race([request(s, { prompt: 120000 }).then(() => 'done'), new Promise((r) => setTimeout(() => r('held'), 500))]); // failure detector only
    assert.equal(out, 'done', 'the result came back while the state write was still open');
    assert.equal(shownLines(s).length, 1);
  } finally {
    release();
  }
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(stateOf(s).hints['price-step'].shown, 1);
});
