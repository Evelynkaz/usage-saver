// 0.5.0 WP5 round 1 (SPEC-0.5.0 section 5, R5.3, R5.5; WP5-PLAN D2 (optional family), D4, D5, D6): the seed price table
// gains Haiku 5.5's prompt-size rule (every component 5x for a request whose prompt exceeds 100,000 tokens), rows for
// Opus 4.5 and Sonnet 4.5, and a `window` per model; `priceFor` takes the prompt size; the validators understand the
// new fields. A model nobody listed is still priced only by the user's own entry.
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as t from '../lib/telemetry.mjs';
import * as policy from '../lib/policy.mjs';
import * as core from '../lib/core.mjs';
import { DEFAULTS, clone } from './helpers.mjs';

const P = DEFAULTS.stats.pricesPerMTok;
const M = DEFAULTS.models;
const HAIKU = 'claude-haiku-5-5';
const LOW = { input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01 };
const HIGH = { input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05 };
const FIELDS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'];
const five = (p) => Object.fromEntries(FIELDS.map((f) => [f, p[f]]));
const resolveWith = (fileObj) => core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, ...fileObj }) });

test('FF the seed table: Haiku 5.5 carries the long-prompt card (above 100,000 prompt tokens, every component 5x)', () => {
  assert.deepEqual(P[HAIKU].longPrompt, { abovePromptTokens: 100000, ...HIGH });
  for (const f of FIELDS) assert.ok(Math.abs(P[HAIKU].longPrompt[f] - 5 * LOW[f]) < 1e-12, f);
  assert.deepEqual(five(P[HAIKU]), LOW);
  for (const [id, p] of Object.entries(P)) if (id !== HAIKU) assert.equal(p.longPrompt, undefined, `${id}: one card`);
});

test('FF priceFor(model, table, promptTokens): the long card for a prompt strictly above the threshold; the base card at the threshold, below it and with no size', () => {
  assert.deepEqual(five(t.priceFor(HAIKU, P, 100000)), LOW);
  assert.deepEqual(five(t.priceFor(HAIKU, P, 100001)), HIGH);
  assert.equal(t.priceFor(HAIKU, P, 100001).long, true);
  assert.deepEqual(five(t.priceFor(HAIKU, P)), LOW, 'no size: the base card (a lower bound)');
  assert.deepEqual(five(t.priceFor(HAIKU, P, undefined)), LOW);
  for (const bad of [null, NaN, Infinity, '120000', -1]) assert.deepEqual(five(t.priceFor(HAIKU, P, bad)), LOW, String(bad));
  assert.deepEqual(five(t.priceFor('claude-sonnet-5-5', P, 500000)), five(P['claude-sonnet-5-5']), 'a model with one card');
  assert.equal(t.priceFor('claude-sonnet-5-5', P, 500000).long, undefined);
  // live measurement (R4H section 7): 99,108 low, 100,765 and 108,995 high
  assert.deepEqual([99108, 100765, 108995].map((n) => t.priceFor(HAIKU, P, n).input), [0.1, 0.5, 0.5]);
});

test('FF priceFor resolves the id like the class table does (gateway path, cloud spelling, [1m]) and applies the long card to those spellings', () => {
  for (const s of ['anthropic/claude-haiku-5-5', 'us.anthropic.claude-haiku-5-5-v1:0', 'claude-haiku-5-5[1m]', 'my-claude-haiku-5-5-deploy']) assert.deepEqual(five(t.priceFor(s, P, 200000)), HIGH, s);
  assert.deepEqual(five(t.priceFor('anthropic/claude-opus-4-8', P)), five(P['claude-opus-4-8']));
  for (const s of ['claude-haiku-9-9', 'claude-opus-5-6', 'claude-newmodel-1', '', null, 5]) assert.equal(t.priceFor(s, P, 200000), null, `${s}: unpriced`);
  assert.equal(t.priceFor(HAIKU, null), null);
});

test('FF costAt: a request is priced at the card of its own prompt (input + cache read + cache write); Haiku 5.5 at 108,995 prompt tokens costs 5x the low card', () => {
  const u = { in: 40, cr: 100000, cw: 8955, cw5: 0, cw1: 8955, out: 120, think: null };
  const low = t.costOf(u, P[HAIKU]);
  assert.ok(Math.abs(t.costAt(u, HAIKU, P) - 5 * low) < 1e-12);
  const small = { in: 40, cr: 90000, cw: 8955, cw5: 0, cw1: 8955, out: 120, think: null }; // 99,0 thousand: below
  assert.equal(t.costAt(small, HAIKU, P), t.costOf(small, P[HAIKU]));
  const edge = { in: 0, cr: 100000, cw: 0, cw5: 0, cw1: 0, out: 10, think: null };
  assert.equal(t.costAt(edge, HAIKU, P), t.costOf(edge, P[HAIKU]), 'exactly 100,000 is the base card');
  assert.equal(t.costAt(u, 'claude-haiku-9-9', P), null, 'unpriced stays null');
  assert.equal(t.costAt(null, HAIKU, P), null);
  assert.equal(t.costAt({ ...u, cr: 100001 }, 'claude-sonnet-5-5', P), t.costOf({ ...u, cr: 100001 }, P['claude-sonnet-5-5']));
});

test('FF priceTableProblems: the shipped table is clean; a long card with a wrong 1h write, a missing field, a field below its base or a zero threshold is one problem each', () => {
  assert.deepEqual(t.priceTableProblems(P), []);
  const with_ = (patch) => {
    const tbl = clone(P);
    tbl[HAIKU].longPrompt = { ...tbl[HAIKU].longPrompt, ...patch };
    return t.priceTableProblems(tbl);
  };
  const one = (list, re) => {
    assert.equal(list.length, 1, JSON.stringify(list));
    assert.match(list[0], re);
  };
  one(with_({ cacheWrite1h: 1.5 }), /^claude-haiku-5-5: longPrompt cacheWrite1h is not 2 x its input/);
  one(with_({ cacheWrite5m: 0.7 }), /^claude-haiku-5-5: longPrompt cacheWrite5m is not 1\.25 x its input/);
  one(with_({ output: undefined }), /^claude-haiku-5-5: longPrompt incomplete/);
  one(with_({ output: 0.4 }), /^claude-haiku-5-5: longPrompt output is below the base card's/);
  one(with_({ abovePromptTokens: 0 }), /^claude-haiku-5-5: longPrompt abovePromptTokens/);
  one(with_({ abovePromptTokens: 1.5 }), /^claude-haiku-5-5: longPrompt abovePromptTokens/);
  const notObj = clone(P);
  notObj[HAIKU].longPrompt = 'yes';
  one(t.priceTableProblems(notObj), /^claude-haiku-5-5: longPrompt/);
  // an invalid long card is ignored by priceFor (fail open: the base card)
  const bad = clone(P);
  bad[HAIKU].longPrompt = { abovePromptTokens: 0, ...HIGH };
  assert.deepEqual(five(t.priceFor(HAIKU, bad, 200000)), LOW);
});

test('FF the user\'s own price entry: without longPrompt the flat card wins; a valid longPrompt is kept; an invalid one refuses the entry with an error naming longPrompt', () => {
  const flat = resolveWith({ stats: { pricesPerMTok: { [HAIKU]: LOW } } });
  assert.deepEqual(flat.errors, []);
  assert.equal(flat.config.stats.pricesPerMTok[HAIKU].longPrompt, undefined, 'your flat card replaces the whole entry');
  assert.deepEqual(five(t.priceFor(HAIKU, flat.config.stats.pricesPerMTok, 500000)), LOW);
  const long = resolveWith({ stats: { pricesPerMTok: { [HAIKU]: { ...LOW, longPrompt: { abovePromptTokens: 150000, ...HIGH } } } } });
  assert.deepEqual(long.errors, []);
  assert.deepEqual(long.config.stats.pricesPerMTok[HAIKU].longPrompt, { abovePromptTokens: 150000, ...HIGH });
  assert.deepEqual(five(t.priceFor(HAIKU, long.config.stats.pricesPerMTok, 120000)), LOW);
  assert.deepEqual(five(t.priceFor(HAIKU, long.config.stats.pricesPerMTok, 150001)), HIGH);
  assert.equal(long.explicit[`stats.pricesPerMTok.${HAIKU}`] !== undefined, true);
  for (const lp of [{ abovePromptTokens: 0, ...HIGH }, { abovePromptTokens: 100000, input: 1 }, { abovePromptTokens: '100000', ...HIGH }, { abovePromptTokens: 100000, ...HIGH, output: -1 }, 'x', [1]]) {
    const r = resolveWith({ stats: { pricesPerMTok: { [HAIKU]: { ...LOW, longPrompt: lp } } } });
    assert.ok(r.errors.some((e) => /longPrompt/.test(e) && /entry ignored/.test(e)), JSON.stringify(lp));
    assert.deepEqual(r.config.stats.pricesPerMTok[HAIKU], P[HAIKU], 'the shipped entry stays');
  }
  const extra = resolveWith({ stats: { pricesPerMTok: { [HAIKU]: { ...LOW, longPrompt: { abovePromptTokens: 100000, ...HIGH, note: 'x' } } } } });
  assert.ok(extra.errors.some((e) => /unknown field/.test(e)));
});

test('REG a user entry for a model the table never listed is kept and prices it (and nothing else is priced by it)', () => {
  const r = resolveWith({ stats: { pricesPerMTok: { 'corp-model-1': { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2 } } } });
  assert.deepEqual(r.errors, []);
  const table = r.config.stats.pricesPerMTok;
  assert.deepEqual(five(t.priceFor('corp-model-1', table, 50000)), { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2 });
  assert.equal(t.priceFor('corp-model-2', table), null);
});

test('FF a user price entry is found through a gateway path too', () => {
  const r = resolveWith({ stats: { pricesPerMTok: { 'corp-model-1': { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2 } } } });
  assert.equal(t.priceFor('gateway/corp-model-1', r.config.stats.pricesPerMTok).input, 2);
});

test('FF new rows: claude-opus-4-5 and claude-sonnet-4-5 in the price table and the models table (class r10), in the order of the price page', () => {
  assert.deepEqual(five(P['claude-opus-4-5']), { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 });
  assert.deepEqual(five(P['claude-sonnet-4-5']), { input: 3, output: 15, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3 });
  assert.deepEqual([M['claude-opus-4-5'].family, M['claude-opus-4-5'].class], ['opus', 'r10']);
  assert.deepEqual([M['claude-sonnet-4-5'].family, M['claude-sonnet-4-5'].class], ['sonnet', 'r10']);
  for (const id of ['claude-opus-4-5', 'claude-sonnet-4-5']) {
    assert.equal(policy.modelInfo(`anthropic/${id}-20251101`, M).classSource, 'table', id);
    assert.ok(Math.abs(P[id].cacheRead / P[id].input - 0.1) < 1e-9, `${id} is class r10`);
  }
  // every model of the class table is priced, and every price row is a model (the table and the prices agree)
  for (const id of Object.keys(M)) assert.ok(P[id], `${id} is priced`);
  for (const id of Object.keys(P)) assert.ok(M[id], `${id} is in the models table`);
  // not added: nothing the price page does not state
  for (const id of ['claude-opus-4-1', 'claude-opus-4', 'claude-sonnet-4', 'claude-haiku-3-5']) assert.equal(M[id], undefined, id);
});

test('FF the seed windows: every models entry has a window (200000 or 1000000); Opus 4.6, Sonnet 4.6 and Sonnet 4.5 may reach 1,000,000 with [1m]', () => {
  const want = {
    'claude-fable-5-2': 1e6, 'claude-mythos-5-2': 1e6, 'claude-fable-5-1': 1e6, 'claude-mythos-5-1': 1e6, 'claude-fable-5': 1e6, 'claude-mythos-5': 1e6,
    'claude-opus-5-5': 1e6, 'claude-opus-5': 1e6, 'claude-opus-4-8': 1e6, 'claude-opus-4-7': 1e6, 'claude-opus-4-6': 2e5, 'claude-opus-4-5': 2e5,
    'claude-sonnet-5-5': 1e6, 'claude-sonnet-5': 1e6, 'claude-sonnet-4-6': 2e5, 'claude-sonnet-4-5': 2e5, 'claude-haiku-5-5': 1e6, 'claude-haiku-4-5': 2e5,
  };
  assert.deepEqual(Object.keys(M).sort(), Object.keys(want).sort());
  for (const [id, w] of Object.entries(want)) assert.equal(M[id].window, w, id);
  assert.deepEqual(Object.keys(M).filter((id) => M[id].maxWindow !== undefined).sort(), ['claude-opus-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4-6']);
  for (const id of ['claude-opus-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4-6']) assert.equal(M[id].maxWindow, 1e6, id);
});

test('FF seedWindow: the table\'s window, raised to maxWindow by [1m], capped at 200,000 by CLAUDE_CODE_DISABLE_1M_CONTEXT; null for an unknown model or an entry with no window', () => {
  const w = (ref, env) => policy.seedWindow(ref, M, env);
  assert.equal(w('claude-haiku-5-5'), 1000000);
  assert.equal(w('claude-haiku-4-5'), 200000);
  assert.equal(w('claude-haiku-4-5[1m]'), 200000, 'no maxWindow: the suffix changes nothing');
  assert.equal(w('claude-opus-4-6'), 200000);
  assert.equal(w('claude-opus-4-6[1m]'), 1000000);
  assert.equal(w(policy.modelRef('claude-sonnet-4-5[1m]', M)), 1000000, 'a modelRef result is accepted');
  assert.equal(w('anthropic/claude-opus-4-8'), 1000000);
  assert.equal(w('claude-opus-4-6[1m]', { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }), 200000);
  assert.equal(w('claude-opus-5-5', { CLAUDE_CODE_DISABLE_1M_CONTEXT: 'true' }), 200000);
  assert.equal(w('claude-opus-5-5', { CLAUDE_CODE_DISABLE_1M_CONTEXT: '0' }), 1000000);
  assert.equal(w('claude-haiku-4-5', { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }), 200000);
  for (const unknown of ['claude-newmodel-1', 'claude-opus-5-6', '', null, 7]) assert.equal(w(unknown), null, String(unknown));
  assert.equal(policy.seedWindow('corp-model-1', { 'corp-model-1': { class: 'r05' } }), null, 'a user entry without a window');
});

test('F8 a user entry { family, class } replaces the seed entry whole; seedWindow falls back to the shipped entry\'s window and maxWindow', () => {
  const user = { ...M, 'claude-opus-4-6': { family: 'opus', class: 'r05' }, 'claude-haiku-5-5': { family: 'haiku', class: 'r10', window: 400000 } };
  assert.equal(policy.seedWindow('claude-opus-4-6', user), null, 'without the shipped table: as before');
  assert.equal(policy.seedWindow('claude-opus-4-6', user, null, M), 200000);
  assert.equal(policy.seedWindow('claude-opus-4-6[1m]', user, null, M), 1000000, 'maxWindow comes with it');
  assert.equal(policy.seedWindow('claude-opus-4-6[1m]', user, { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }, M), 200000);
  assert.equal(policy.seedWindow('claude-haiku-5-5', user, null, M), 400000, 'the user\'s own window wins');
  assert.equal(policy.seedWindow('corp-model-1', { 'corp-model-1': { class: 'r05' } }, null, M), null, 'no shipped entry: null');
  assert.equal(policy.seedWindow('my-claude-opus-4-6-deploy', user, null, M), 200000, 'a contained spelling resolves to the same entry');
  assert.equal(policy.seedWindow('claude-opus-4-6', M, null, null), 200000);
});

test('FF validateModelTable keeps window and maxWindow (integers 100000..10000000); a bad one is dropped with an error and the entry stays', () => {
  const errors = [];
  const out = policy.validateModelTable({
    a1: { family: 'opus', class: 'r10', window: 300000, maxWindow: 1000000 },
    a2: { family: 'opus', class: 'r10', window: 5000 },
    a3: { family: 'opus', class: 'r10', window: 200000.5, maxWindow: '1000000' },
    a4: { family: 'opus', class: 'r10', maxWindow: 20000000 },
    a5: { family: 'opus', class: 'r10', window: 100000, maxWindow: 10000000 },
  }, errors);
  assert.deepEqual(out.a1, { family: 'opus', class: 'r10', window: 300000, maxWindow: 1000000 });
  assert.deepEqual(out.a2, { family: 'opus', class: 'r10' });
  assert.deepEqual(out.a3, { family: 'opus', class: 'r10' });
  assert.deepEqual(out.a4, { family: 'opus', class: 'r10' });
  assert.deepEqual(out.a5, { family: 'opus', class: 'r10', window: 100000, maxWindow: 10000000 });
  assert.equal(errors.length, 4);
  for (const f of ['models.a2.window', 'models.a3.window', 'models.a3.maxWindow', 'models.a4.maxWindow']) assert.ok(errors.some((e) => e.startsWith(f)), f);
});

test('FF family is optional: models.<id> {"class": "r05"} validates with no error and gives class r05; the family comes from the id when it holds one; a family that is not a family word is taken from the id with a note', () => {
  const r = resolveWith({ models: { 'corp-model-1': { class: 'r05' }, 'corp-sonnet-x': { class: 'r10' } } });
  assert.deepEqual(r.errors, []);
  const i = policy.modelInfo('corp-model-1', r.config.models);
  assert.deepEqual([i.class, i.classSource, i.family], ['r05', 'table', null]);
  assert.equal(policy.modelInfo('corp-sonnet-x', r.config.models).family, 'sonnet');
  const errors = [];
  const out = policy.validateModelTable({ 'x-opus-1': { family: 'banana', class: 'r05' }, y1: { class: 'r99' }, y2: { family: 'opus' }, y3: 'r05' }, errors);
  assert.deepEqual(out['x-opus-1'], { family: 'opus', class: 'r05' });
  assert.equal(out.y1, undefined);
  assert.equal(out.y2, undefined);
  assert.equal(out.y3, undefined);
  assert.ok(errors.some((e) => /^models\.x-opus-1\.family: "banana"/.test(e)), 'the note');
  assert.equal(errors.filter((e) => /entry ignored/.test(e)).length, 3);
});

test('REG I8: every 0.4.6 models and price entry still validates with no error; the shipped defaults validate clean', () => {
  const r = resolveWith({ models: { 'claude-opus-6': { family: 'opus', class: 'r05' } }, stats: { pricesPerMTok: { 'claude-opus-6': { input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 } } } });
  assert.deepEqual(r.errors, []);
  assert.equal(policy.modelInfo('claude-opus-6', r.config.models).class, 'r05');
  assert.deepEqual(core.resolveConfig({ defaults: DEFAULTS }).errors, []);
});
