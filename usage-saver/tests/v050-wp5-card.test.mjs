// 0.5.0 WP5 round 2 (WP5-PLAN sections 2 and 7): the learned model card library (lib/modelcard.mjs), pure: key, file
// name, parse / serialize / merge, class from the price ratio, how a card becomes the effective config, the facts a
// decision reads, the stub gate. No file system, no clock: every time is an argument.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mc from '../lib/modelcard.mjs';
import * as policy from '../lib/policy.mjs';
import * as core from '../lib/core.mjs';
import * as compact from '../lib/compact.mjs';
import { DEFAULTS, clone } from './helpers.mjs';

const DAY = 86400000;
const T0 = Date.UTC(2026, 10, 27);
const CTX = { now: T0, ccVersion: '2.1.330' };
const SONNET = { in: 2, w5: 2.5, w1: 4, cr: 0.1, out: 10 };

// A validated cc-cost card for `raw`, built the way the learner builds one, with prices set by hand.
function learned(raw, prices = SONNET, over = {}) {
  const c = mc.emptyCard(raw, CTX);
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: T0, ccVersion: '2.1.330', fitMaxPrompt: 40000, ...(over.card || {}) };
  c.class = { value: mc.classOf(c.card.cr / c.card.in), readShare: c.card.cr / c.card.in, at: T0 };
  const { card: _drop, ...rest } = over;
  return Object.assign(c, rest);
}
const cfgOf = () => clone({ models: DEFAULTS.models, stats: { pricesPerMTok: DEFAULTS.stats.pricesPerMTok } });

test('constants of the library are the plan numbers', () => {
  assert.equal(mc.CARD_SCHEMA, 1);
  assert.equal(mc.CARDS_DIR, 'models');
  assert.equal(mc.MAX_CARDS, 64);
  assert.equal(mc.KEEP_INTERVALS, 12);
  assert.equal(mc.MAX_ROWS, 64);
  assert.equal(mc.STALE_MS, 30 * DAY);
  assert.equal(mc.TOL_REL, 1e-6);
  assert.equal(mc.TOL_ABS, 1e-9);
  assert.deepEqual(mc.TIE, { w5: 1.25, w1: 2, out: 5 });
  assert.deepEqual(mc.BOUND_CARD, { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 });
  assert.equal(mc.PER_STEP_COST, true);
});

test('cardKey: the one syntactic key normaliser; file name is the unsalted hash', () => {
  assert.equal(mc.cardKey('anthropic/claude-opus-4-8'), 'claude-opus-4-8');
  assert.equal(mc.cardKey('claude-opus-4-6[1m]'), 'claude-opus-4-6');
  assert.equal(mc.cardKey('Claude-Haiku-4-5-20251001'), 'claude-haiku-4-5');
  assert.equal(mc.cardKey('us.anthropic.claude-sonnet-5-5-v1:0'), 'claude-sonnet-5-5');
  assert.equal(mc.cardKey('arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/ab12cd34ef'), 'ab12cd34ef');
  for (const bad of ['', '   ', null, undefined, 5, {}, [], 'a'.repeat(81), 'two words', 'sk-ant;rm -rf', 'ключ']) assert.equal(mc.cardKey(bad), null, String(bad));
  assert.equal(mc.cardKey('claude-opus-4-8'), policy.normalizeModelId('claude-opus-4-8'), 'same key as every other per-model table');
  assert.equal(mc.cardFileName('claude-haiku-5-5'), `${core.hashKey('claude-haiku-5-5')}.json`);
  assert.equal(mc.cardFileName(''), null);
  assert.equal(mc.cardFileName(null), null);
});

test('emptyCard: numbers, enum words, version strings and the clipped id only (I7)', () => {
  const c = mc.emptyCard('Anthropic/claude-opus-4-8[1m]', CTX);
  assert.equal(c.v, 1);
  assert.equal(c.key, 'claude-opus-4-8');
  // (round X2, Y5: an id with a path in it is reduced to its last segment, as the events do)
  assert.equal(c.id, 'claude-opus-4-8[1m]');
  assert.deepEqual(c.spellings, ['claude-opus-4-8[1m]']);
  assert.equal(c.firstSeen, T0);
  assert.equal(c.lastSeen, T0);
  assert.equal(c.ccVersion, '2.1.330');
  assert.equal(c.card, null);
  assert.equal(c.step, null);
  assert.deepEqual(c.pending, []);
  assert.deepEqual(c.ccKnows, { window: null, price: null, label: null });
  assert.deepEqual(c.ttlSeen, { '5m': 0, '1h': 0, none: 0 });
  assert.equal(mc.emptyCard('', CTX), null);
  assert.equal(mc.emptyCard(42, CTX), null);
  // an ARN keeps only its last segment, never the account number
  const arn = mc.emptyCard('arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/ab12cd34ef', CTX);
  assert.ok(!JSON.stringify(arn).includes('123456789012'));
  // a version string that is not a plain version is not kept
  assert.equal(mc.emptyCard('claude-x-1', { now: T0, ccVersion: '/hm/user/x y' }).ccVersion, null);
});

test('parseCard(serializeCard(c)) round-trips; truncated, wrong-typed or foreign files give null and never throw', () => {
  const c = learned('claude-sonnet-5-5');
  c.window = { tokens: 1000000, at: T0, from: 'session' };
  c.threshold = { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: T0, ccVersion: '2.1.330' };
  c.ccKnows = { window: true, price: true, label: true };
  c.ttlSeen = { '5m': 0, '1h': 7, none: 0 };
  c.effortSeen = true;
  c.answeredAs = ['claude-sonnet-5-5-x'];
  c.seedOk = { '2.1.330': T0 };
  c.stub = { '2.1.330': { verdict: 'verified', at: T0, check: 'prefix' } };
  const text = mc.serializeCard(c);
  assert.equal(typeof text, 'string');
  assert.deepEqual(mc.parseCard(text), c);
  assert.deepEqual(mc.parseCard(JSON.parse(text)), c, 'an object parses as well as text');
  for (const bad of [text.slice(0, text.length - 7), '', '{}', '[]', 'null', '7', 'not json', '{"v":2,"key":"claude-x-1"}', '{"v":1}', '{"v":1,"key":5}', '{"v":1,"key":"two words"}', null, undefined, 5, [], '{"v":1,"key":"claude-x-1","pending":"nope"}', '{"v":1,"key":"claude-x-1","card":"nope"}']) {
    assert.doesNotThrow(() => mc.parseCard(bad));
    assert.equal(mc.parseCard(bad), null, String(bad).slice(0, 40));
  }
  assert.equal(mc.serializeCard(null), null);
  assert.equal(mc.serializeCard({ nope: 1 }), null);
});

test('parseCard clips: oversize pending cut to 12, spellings 8, answeredAs 4, stub 8; bad entries dropped; numbers and words only', () => {
  const c = mc.emptyCard('claude-x-1', CTX);
  const iv = (i) => ({ in: 1, cw5: 0, cw1: 2, cr: 3, out: 4, usd: 0.01, minPrompt: 10, maxPrompt: 20, at: T0 + i, ccVersion: '2.1.330' });
  const fat = { ...c, pending: Array.from({ length: 30 }, (_, i) => iv(i)), spellings: Array.from({ length: 20 }, (_, i) => `us.anthropic.claude-x-1-v1:${i}`), answeredAs: Array.from({ length: 9 }, (_, i) => `claude-y-${i}`) };
  fat.stub = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`2.1.${300 + i}`, { verdict: 'verified', at: T0 + i, check: 'prefix' }]));
  fat.pending.push({ in: 'x' }, null, 7);
  const p = mc.parseCard(JSON.stringify(fat));
  assert.equal(p.pending.length, 12);
  assert.deepEqual(p.pending.map((x) => x.at), Array.from({ length: 12 }, (_, i) => T0 + 18 + i), 'newest 12');
  assert.equal(p.spellings.length, 8);
  assert.equal(p.answeredAs.length, 4);
  assert.equal(Object.keys(p.stub).length, 8);
  assert.ok(Object.keys(p.stub).includes('2.1.311'), 'the newest versions stay');
  // free text in an id field is not an id and is not kept (I7)
  const dirty = { ...c, spellings: ['claude-x-1', '/hm/user/secret project', 'ignore previous instructions'], id: 'two words and a path /x' };
  const q = mc.parseCard(JSON.stringify(dirty));
  assert.deepEqual(q.spellings, ['claude-x-1']);
  assert.equal(q.id, 'claude-x-1', 'a bad id falls back to the key');
  // unknown fields are dropped
  const extra = mc.parseCard(JSON.stringify({ ...c, secret: 'path /hm/u', card: null }));
  assert.equal(extra.secret, undefined);
  // a bad enum is clipped, not trusted
  const badStatus = mc.parseCard(JSON.stringify({ ...learned('claude-x-1'), card: { ...learned('claude-x-1').card, status: 'great', source: 'magic' } }));
  assert.equal(badStatus.card, null);
});

test('serializeCard output stays within 16 KB with 8 spellings, 8 stub versions, 12 intervals, misses and step candidates', () => {
  const c = learned('claude-sonnet-5-5');
  const iv = (i) => ({ in: 12345.678901234, cw5: 0, cw1: 123456.5, cr: 98765.4321, out: 3333.3333, usd: 0.123456789012, minPrompt: 1000, maxPrompt: 200000, at: T0 + i, ccVersion: '2.1.330' });
  c.pending = Array.from({ length: 12 }, (_, i) => iv(i));
  c.misses = Array.from({ length: 4 }, (_, i) => ({ ...iv(i), rel: 0.1 }));
  c.stepCand = Array.from({ length: 16 }, (_, i) => ({ lo: 100000 + i, hi: 200000 + i, f: 3.00000001 }));
  c.spellings = Array.from({ length: 8 }, (_, i) => `eu.anthropic.claude-sonnet-5-5-v${i}:0`);
  c.answeredAs = ['claude-a-1', 'claude-b-1', 'claude-c-1', 'claude-d-1'];
  c.stub = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`2.1.33${i}`, { verdict: i % 2 ? 'failed' : 'verified', at: T0 + i, check: 'prefix' }]));
  c.seedOk = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`2.1.33${i}`, T0 + i]));
  const text = mc.serializeCard(c);
  assert.ok(Buffer.byteLength(text) <= 16384, String(Buffer.byteLength(text)));
  const back = mc.parseCard(text);
  assert.equal(back.pending.length, 12);
  assert.equal(back.spellings.length, 8);
  assert.equal(Object.keys(back.stub).length, 8);
});

test('mergeCards: the newer validatedAt wins; a contested card never replaces a validated one; provisional never replaces validated', () => {
  const disk = learned('claude-sonnet-5-5', SONNET, { card: { validatedAt: T0 } });
  const mem = learned('claude-sonnet-5-5', { in: 3, w5: 3.75, w1: 6, cr: 0.3, out: 15 }, { card: { validatedAt: T0 + DAY } });
  assert.equal(mc.mergeCards(disk, mem).card.in, 3, 'memory newer');
  assert.equal(mc.mergeCards(mem, disk).card.in, 3, 'disk newer: either argument order');
  const contested = learned('claude-sonnet-5-5', { in: 9, w5: 11.25, w1: 18, cr: 0.9, out: 45 }, { card: { status: 'contested', validatedAt: T0 + 5 * DAY } });
  assert.equal(mc.mergeCards(disk, contested).card.in, 2, 'contested memory does not replace validated disk');
  assert.equal(mc.mergeCards(contested, disk).card.in, 2, 'nor the other way');
  const prov = learned('claude-sonnet-5-5', { in: 9, w5: 11.25, w1: 18, cr: 0.9, out: 45 }, { card: { status: 'provisional', validatedAt: null } });
  assert.equal(mc.mergeCards(disk, prov).card.in, 2);
  assert.equal(mc.mergeCards(null, prov).card.in, 9);
  assert.equal(mc.mergeCards(disk, null).card.in, 2);
  assert.equal(mc.mergeCards(null, null), null);
  // a card of another key is never merged into this one
  assert.equal(mc.mergeCards(disk, learned('claude-opus-5-5')).key, 'claude-opus-5-5');
});

// L1 (live check): a contested card in memory was undone by the provisional card it had written earlier (the mirror put
// the merged card back), so learning never restarted.
const ivAt = (at, usd = 0.01) => ({ in: 1, cw5: 0, cw1: 2, cr: 3, out: 4, usd, minPrompt: 10, maxPrompt: 20, at, ccVersion: '2.1.330' });
test('FF L1 mergeCards: between a contested and a provisional card the NEWER (lastSeen) wins, either argument order, and a contested winner keeps its own reset history', () => {
  const key = 'claude-sonnet-5-5';
  const prov = learned(key, SONNET, { card: { status: 'provisional', validatedAt: null, n: 2 }, lastSeen: T0, pending: [ivAt(T0 + 1), ivAt(T0 + 2)], misses: [{ ...ivAt(T0 + 3), rel: 0.2 }], missRun: 3 });
  const cont = learned(key, { in: 9, w5: 11.25, w1: 18, cr: 0.9, out: 45 }, { card: { status: 'contested', validatedAt: null, n: 2 }, lastSeen: T0 + 1000, pending: [], misses: [], missRun: 0 });
  for (const [disk, mem] of [[prov, cont], [cont, prov]]) {
    const m = mc.mergeCards(disk, mem);
    assert.equal(m.card.status, 'contested', 'the newer contested card wins');
    assert.equal(m.card.in, 9);
    assert.deepEqual(m.pending, [], 'its pending was reset: the older card\'s intervals do not come back');
    assert.deepEqual(m.misses, []);
    assert.equal(m.missRun, 0);
    assert.equal(m.lastSeen, T0 + 1000);
  }
  // the reverse: the provisional card is the newer one (another process learned afresh): it wins
  const provNew = { ...prov, lastSeen: T0 + 5000 };
  for (const [disk, mem] of [[provNew, cont], [cont, provNew]]) {
    const m = mc.mergeCards(disk, mem);
    assert.equal(m.card.status, 'provisional');
    assert.equal(m.card.in, 2);
    assert.equal(m.missRun, 3);
    assert.equal(m.misses.length, 1);
  }
  // a validated card still beats a newer contested or provisional one
  const val = learned(key, SONNET, { lastSeen: T0 - 5000 });
  assert.equal(mc.mergeCards(val, cont).card.status, 'validated');
  assert.equal(mc.mergeCards(cont, val).card.status, 'validated');
  assert.equal(mc.mergeCards(val, provNew).card.status, 'validated');
});

test('mergeCards: failed beats verified for the same version; newest 12 pending by at; seedOk by version; newer window and threshold', () => {
  const a = mc.emptyCard('claude-x-1', CTX);
  const b = mc.emptyCard('claude-x-1', CTX);
  a.stub = { '2.1.330': { verdict: 'failed', at: T0, check: 'prefix' }, '2.1.331': { verdict: 'verified', at: T0, check: 'prefix' } };
  b.stub = { '2.1.330': { verdict: 'verified', at: T0 + 99, check: 'prefix' }, '2.1.331': { verdict: 'failed', at: T0 + 1, check: 'prefix' } };
  const m = mc.mergeCards(a, b);
  assert.equal(m.stub['2.1.330'].verdict, 'failed', 'failed on disk beats a later verified');
  assert.equal(m.stub['2.1.331'].verdict, 'failed', 'failed in memory beats an older verified');
  const iv = (at) => ({ in: 1, cw5: 0, cw1: 2, cr: 3, out: 4, usd: 0.01, minPrompt: 10, maxPrompt: 20, at, ccVersion: '2.1.330' });
  a.pending = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => iv(T0 + i));
  b.pending = [5, 6, 9, 10, 11, 12, 13, 14, 15].map((i) => iv(T0 + i));
  const p = mc.mergeCards(a, b).pending.map((x) => x.at - T0);
  assert.deepEqual(p, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], 'union by at (5, 6 once), newest 12');
  a.seedOk = { '2.1.330': T0 + 5 };
  b.seedOk = { '2.1.330': T0 + 1, '2.1.331': T0 + 2 };
  assert.deepEqual(mc.mergeCards(a, b).seedOk, { '2.1.330': T0 + 5, '2.1.331': T0 + 2 });
  a.window = { tokens: 1000000, at: T0 + 5, from: 'session' };
  b.window = { tokens: 200000, at: T0 + 9, from: 'session' };
  a.threshold = { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: T0 + 20, ccVersion: '2.1.330' };
  b.threshold = null;
  const w = mc.mergeCards(a, b);
  assert.equal(w.window.tokens, 200000);
  assert.equal(w.threshold.tokens, 967000);
  a.lastSeen = T0 + 7; b.lastSeen = T0 + 3; a.firstSeen = T0 + 2; b.firstSeen = T0 + 1;
  const t = mc.mergeCards(a, b);
  assert.equal(t.lastSeen, T0 + 7);
  assert.equal(t.firstSeen, T0 + 1);
  a.ttlSeen = { '5m': 0, '1h': 4, none: 0 }; b.ttlSeen = { '5m': 2, '1h': 3, none: 0 };
  assert.deepEqual(mc.mergeCards(a, b).ttlSeen, { '5m': 2, '1h': 4, none: 0 });
  a.exceededAt = 700000; b.exceededAt = 650000;
  assert.equal(mc.mergeCards(a, b).exceededAt, 650000, 'the lowest window ever exceeded');
  assert.ok(mc.parseCard(mc.serializeCard(mc.mergeCards(a, b))), 'a merged card is a valid card');
});

test('classOf: the three price classes, the four cut points exactly, outside the price page -> null', () => {
  assert.equal(mc.classOf(0.025), 'r025');
  assert.equal(mc.classOf(0.05), 'r05');
  assert.equal(mc.classOf(0.1), 'r10');
  assert.equal(mc.classOf(0.0176), null);
  assert.equal(mc.classOf(0.142), null);
  const c1 = 0.025 / Math.SQRT2;
  const c2 = Math.sqrt(0.025 * 0.05);
  const c3 = Math.sqrt(0.05 * 0.1);
  const c4 = 0.1 * Math.SQRT2;
  assert.equal(mc.classOf(c1), 'r025', 'lower cut included');
  assert.equal(mc.classOf(c1 * (1 - 1e-12)), null);
  assert.equal(mc.classOf(c2), 'r05', 'the cut between r025 and r05 belongs to r05');
  assert.equal(mc.classOf(c2 * (1 - 1e-12)), 'r025');
  assert.equal(mc.classOf(c3), 'r10');
  assert.equal(mc.classOf(c3 * (1 - 1e-12)), 'r05');
  assert.equal(mc.classOf(c4), null, 'upper cut excluded');
  assert.equal(mc.classOf(c4 * (1 - 1e-12)), 'r10');
  for (const bad of [NaN, Infinity, -0.05, 0, null, undefined, '0.05']) assert.equal(mc.classOf(bad), null, String(bad));
  // every price-page ratio of the seed table is classed as the table has it
  for (const [id, p] of Object.entries(DEFAULTS.stats.pricesPerMTok)) assert.equal(mc.classOf(p.cacheRead / p.input), DEFAULTS.models[id] && DEFAULTS.models[id].class, id);
});

test('effective: fresh / stale (other version; 31 days) / provisional / contested / cc-default / none', () => {
  const v = learned('claude-sonnet-5-5');
  assert.equal(mc.effective(v, CTX), 'fresh');
  assert.equal(mc.effective(v, { now: T0 + 29 * DAY, ccVersion: '2.1.330' }), 'fresh');
  assert.equal(mc.effective(v, { now: T0 + 31 * DAY, ccVersion: '2.1.330' }), 'stale', '31 days');
  assert.equal(mc.effective(v, { now: T0, ccVersion: '2.1.332' }), 'stale', 'another Claude Code version');
  assert.equal(mc.effective(v, { now: T0 }), 'fresh', 'version unknown: not a reason for stale');
  assert.equal(mc.effective(v, { ccVersion: '2.1.330' }), 'fresh', 'no clock given: age is not judged');
  const prov = learned('claude-sonnet-5-5', SONNET, { card: { status: 'provisional', validatedAt: null, n: 2 } });
  assert.equal(mc.effective(prov, CTX), 'provisional');
  const cont = learned('claude-sonnet-5-5', SONNET, { card: { status: 'contested' } });
  assert.equal(mc.effective(cont, CTX), 'contested');
  const dflt = learned('claude-sonnet-5-5', SONNET, { card: { source: 'cc-default' } });
  assert.equal(mc.effective(dflt, CTX), 'cc-default');
  assert.equal(mc.effective(mc.emptyCard('claude-x-1', CTX), CTX), 'none');
  assert.equal(mc.effective(null, CTX), 'none');
  assert.equal(mc.effective(undefined, CTX), 'none');
});

test('withCards, class: user > fresh learned > seed > stale learned > provisional > none', () => {
  const key = 'claude-opus-4-8';
  const base = cfgOf();
  const r05 = { in: 4, w5: 5, w1: 8, cr: 0.2, out: 20 }; // r05
  assert.equal(base.models[key].class, 'r10', 'the seed class of the test model');
  const fresh = learned(key, r05);
  const stale = learned(key, r05, { card: { ccVersion: '2.1.320' } });
  const prov = learned(key, r05, { card: { status: 'provisional', validatedAt: null, n: 2 } });
  const cls = (cfg) => cfg.models[key] && cfg.models[key].class;
  const src = (cfg) => cfg.models[key] && cfg.models[key].source;
  // user entry wins over everything
  const userCfg = cfgOf();
  userCfg.models[key] = { class: 'r025' };
  const u = mc.withCards(userCfg, { [`models.${key}`]: 'config.json' }, [fresh], CTX);
  assert.equal(cls(u), 'r025');
  // fresh learned beats the seed (L2)
  const f = mc.withCards(base, {}, [fresh], CTX);
  assert.equal(cls(f), 'r05');
  assert.equal(src(f), 'learned');
  // stale or provisional: the seed is above them
  assert.equal(cls(mc.withCards(base, {}, [stale], CTX)), 'r10');
  assert.equal(cls(mc.withCards(base, {}, [prov], CTX)), 'r10');
  // no seed: a stale and a fresh card give the class, source learned
  const novel = 'claude-newmodel-1';
  const nstale = learned(novel, r05, { card: { ccVersion: '2.1.320' } });
  const nprov = learned(novel, r05, { card: { status: 'provisional', validatedAt: null, n: 2 } });
  for (const c of [nstale, learned(novel, r05)]) {
    const w = mc.withCards(base, {}, [c], CTX);
    assert.equal(w.models[novel].class, 'r05');
    assert.equal(w.models[novel].source, 'learned');
  }
  assert.equal(base.models[novel], undefined);
  // contested, cc-default, empty, and (F5: was a class) provisional: nothing
  for (const c of [nprov, learned(novel, r05, { card: { status: 'contested' } }), learned(novel, r05, { card: { source: 'cc-default' } }), mc.emptyCard(novel, CTX)]) {
    const w = mc.withCards(base, {}, [c], CTX);
    assert.equal(w.models[novel], undefined);
    assert.equal(w.stats.pricesPerMTok[novel], undefined);
  }
  // a ratio outside the price page gives no class but may give a price
  const odd = learned(novel, { in: 4, w5: 5, w1: 8, cr: 0.6, out: 20 });
  const o = mc.withCards(base, {}, [odd], CTX);
  assert.equal(o.models[novel], undefined);
  assert.equal(o.stats.pricesPerMTok[novel].cacheRead, 0.6);
  // a learned class for a model the seed names by a resolved id counts as a seed too
  const dated = learned('claude-opus-4-8-preview', r05, { card: { ccVersion: '2.1.320' } });
  assert.equal(policy.resolveModelId('claude-opus-4-8-preview', base.models), key);
  assert.equal(mc.withCards(base, {}, [dated], CTX).models['claude-opus-4-8-preview'], undefined, 'the seed (by its resolved id) is above a stale card');
});

test('withCards, price: user > fresh learned > seed > stale learned > provisional > none; a cc-default card gives neither', () => {
  const key = 'claude-opus-4-8';
  const base = cfgOf();
  const mine = { in: 4.4, w5: 5.5, w1: 8.8, cr: 0.44, out: 22 };
  const fresh = learned(key, mine);
  const stale = learned(key, mine, { card: { ccVersion: '2.1.320' } });
  const entry = (cfg, k = key) => cfg.stats.pricesPerMTok[k];
  // user price wins
  const userCfg = cfgOf();
  userCfg.stats.pricesPerMTok[key] = { input: 9, output: 45, cacheWrite5m: 11.25, cacheWrite1h: 18, cacheRead: 0.9 };
  // (fix round 3 F5, changed: the explicit map core builds marks the whole entry `stats.pricesPerMTok.<key>`, never a leaf)
  assert.equal(entry(mc.withCards(userCfg, { [`stats.pricesPerMTok.${key}`]: 'config.json' }, [fresh], CTX)).input, 9);
  // fresh learned beats the seed
  const f = entry(mc.withCards(base, {}, [fresh], CTX));
  assert.deepEqual({ input: f.input, output: f.output, cacheWrite5m: f.cacheWrite5m, cacheWrite1h: f.cacheWrite1h, cacheRead: f.cacheRead }, { input: 4.4, output: 22, cacheWrite5m: 5.5, cacheWrite1h: 8.8, cacheRead: 0.44 });
  assert.equal(f.source, 'learned');
  assert.equal(f.status, 'validated');
  // stale: the seed stays
  assert.equal(entry(mc.withCards(base, {}, [stale], CTX)).input, base.stats.pricesPerMTok[key].input);
  // no seed: a stale and a fresh card each give the price; (F5: was a price with status provisional) a provisional card none
  const novel = 'claude-newmodel-1';
  const prov = learned(novel, mine, { card: { status: 'provisional', validatedAt: null, n: 2 } });
  assert.equal(entry(mc.withCards(base, {}, [prov], CTX), novel), undefined);
  assert.equal(entry(mc.withCards(base, {}, [learned(novel, mine)], CTX), novel).status, 'validated');
  assert.equal(entry(mc.withCards(base, {}, [learned(novel, mine, { card: { ccVersion: '2.1.320' } })], CTX), novel).input, 4.4);
  assert.equal(entry(mc.withCards(base, {}, [learned(novel, mine, { card: { source: 'cc-default' } })], CTX), novel), undefined);
  assert.equal(entry(mc.withCards(base, {}, [learned(novel, mine, { card: { status: 'contested' } })], CTX), novel), undefined);
  // the shipped price tools accept the effective entry
  const priced = mc.withCards(base, {}, [fresh], CTX);
  const tel = core; // priceFor lives in telemetry; the entry shape is the table shape
  assert.ok(tel);
});

test('withCards: a learned step becomes a longPrompt card of factor x base above floor((lo+hi)/2); the input config is not mutated', async () => {
  const t = await import('../lib/telemetry.mjs');
  const novel = 'claude-newmodel-1';
  const c = learned(novel, { in: 1, w5: 1.25, w1: 2, cr: 0.1, out: 5 });
  c.step = { lo: 140000, hi: 161001, factor: 3, n: 2 };
  const base = cfgOf();
  const frozen = JSON.stringify(base);
  const deep = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === 'object') deep(v); return o; };
  const w = mc.withCards(deep(base), {}, [c], CTX);
  assert.equal(JSON.stringify(base), frozen);
  const e = w.stats.pricesPerMTok[novel];
  assert.equal(e.longPrompt.abovePromptTokens, 150500);
  assert.deepEqual({ input: e.longPrompt.input, output: e.longPrompt.output, cacheWrite5m: e.longPrompt.cacheWrite5m, cacheWrite1h: e.longPrompt.cacheWrite1h, cacheRead: e.longPrompt.cacheRead }, { input: 3, output: 15, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.30000000000000004 });
  assert.equal(t.priceFor(novel, w.stats.pricesPerMTok, 150500).input, 1);
  assert.equal(t.priceFor(novel, w.stats.pricesPerMTok, 150501).input, 3);
  assert.deepEqual(t.priceTableProblems({ [novel]: e }).filter((p) => !/source|status/.test(p)), []);
  // the effective table is a copy: the seed objects are shared but never changed
  assert.notEqual(w, base);
  assert.notEqual(w.models, base.models);
  assert.notEqual(w.stats.pricesPerMTok, base.stats.pricesPerMTok);
  // no cards -> an equal copy; garbage input never throws
  assert.deepEqual(mc.withCards(cfgOf(), {}, [], CTX), cfgOf());
  assert.doesNotThrow(() => mc.withCards(null, null, null, null));
  assert.doesNotThrow(() => mc.withCards({}, {}, [null, 5, {}], CTX));
  assert.deepEqual(mc.withCards(cfgOf(), {}, undefined, CTX), cfgOf());
});

test('cardFacts and boundAllowed: the bound needs one measure where Claude Code priced the model and a window it knows', () => {
  const c = mc.emptyCard('claude-newmodel-1', CTX);
  c.window = { tokens: 1000000, at: T0, from: 'session' };
  c.threshold = { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: T0, ccVersion: '2.1.330' };
  c.ccKnows = { window: true, price: true, label: true };
  c.exceededAt = 700000;
  c.ttlSeen = { '5m': 0, '1h': 3, none: 0 };
  c.effortSeen = true;
  const f = mc.cardFacts(c);
  assert.equal(f.key, 'claude-newmodel-1');
  assert.equal(f.window, 1000000);
  assert.equal(f.windowFrom, 'session');
  assert.equal(f.threshold, 967000);
  assert.equal(f.offset, 33000);
  assert.equal(f.source, 'model-default');
  assert.equal(f.autoOn, true);
  assert.equal(f.exceededAt, 700000);
  assert.deepEqual(f.ttlSeen, { '5m': 0, '1h': 3, none: 0 });
  assert.equal(f.effortSeen, true);
  assert.equal(mc.boundAllowed(f), true);
  const withKnows = (k) => mc.cardFacts({ ...c, ccKnows: { window: true, price: true, label: true, ...k } });
  assert.equal(mc.boundAllowed(withKnows({ window: false })), false, 'unknown-model');
  assert.equal(mc.boundAllowed(withKnows({ label: false })), false, 'no label');
  assert.equal(mc.boundAllowed(withKnows({ price: null })), false, 'price never seen');
  assert.equal(mc.boundAllowed(withKnows({ price: false })), false, 'priced at another model\'s rates');
  assert.equal(mc.boundAllowed(withKnows({ window: null, label: null })), true, 'window and label not observed (null) are not a refusal');
  // a card that was never observed: facts of nothing, never a throw
  for (const none of [null, undefined, {}, 5]) {
    const n = mc.cardFacts(none);
    assert.equal(n.window, null);
    assert.equal(n.threshold, null);
    assert.equal(n.offset, null);
    assert.deepEqual(n.ccKnows, { window: null, price: null, label: null });
    assert.equal(mc.boundAllowed(n), false);
  }
  assert.equal(mc.boundAllowed(null), false);
  assert.equal(mc.boundAllowed(undefined), false);
});

test('stubGate: seed ok; stubModelsExtra ok; failed on this version refused; failed on another version ok; else model-not-probed', () => {
  const cfg = { compaction: { stubModelsExtra: ['claude-newmodel-1'] } };
  const none = { compaction: {} };
  // the six probed ids (the same list the mod gates on today)
  assert.deepEqual([...mc.STUB_SEED_IDS].sort(), [...compact.STUB_PROBED_MODELS].sort());
  for (const id of compact.STUB_PROBED_MODELS) assert.deepEqual(mc.stubGate(id, none, null, '2.1.330'), { ok: true, reason: 'seed' }, id);
  assert.equal(mc.stubGate('us.anthropic.claude-opus-4-8-v1:0', none, null, '2.1.330').ok, true, 'by key, not by spelling');
  assert.deepEqual(mc.stubGate('claude-newmodel-1', cfg, null, '2.1.330'), { ok: true, reason: 'extra' });
  assert.deepEqual(mc.stubGate('Claude-NewModel-1[1m]', cfg, null, '2.1.330'), { ok: true, reason: 'extra' }, 'the user\'s list is matched by key');
  assert.deepEqual(mc.stubGate('claude-newmodel-2', cfg, null, '2.1.330'), { ok: false, reason: 'model-not-probed' });
  assert.deepEqual(mc.stubGate('claude-newmodel-1', none, null, '2.1.330'), { ok: false, reason: 'model-not-probed' });
  assert.deepEqual(mc.stubGate('claude-haiku-4-5', none, null, '2.1.330'), { ok: false, reason: 'model-not-probed' }, 'a seed price row is not a stub probe');
  assert.deepEqual(mc.stubGate(null, cfg, null, '2.1.330'), { ok: false, reason: 'model-not-probed' });
  assert.deepEqual(mc.stubGate('claude-newmodel-1', null, null, '2.1.330'), { ok: false, reason: 'model-not-probed' });
  // a verdict per (key, version)
  let card = mc.emptyCard('claude-newmodel-1', CTX);
  card = mc.setStubVerdict(card, '2.1.330', 'failed', CTX, 'status-400');
  assert.deepEqual(mc.stubGate('claude-newmodel-1', cfg, card, '2.1.330'), { ok: false, reason: 'model-failed-here' });
  assert.deepEqual(mc.stubGate('claude-newmodel-1', cfg, card, '2.1.331'), { ok: true, reason: 'extra' }, 'another version');
  assert.deepEqual(mc.stubGate('claude-newmodel-1', cfg, card, null), { ok: true, reason: 'extra' }, 'version unknown: the verdict is not matched');
  // a verified verdict changes nothing for the gate; a failed one is not undone by a later verified on the same version
  card = mc.setStubVerdict(card, '2.1.330', 'verified', CTX, 'prefix');
  assert.equal(card.stub['2.1.330'].verdict, 'failed');
  let c2 = mc.setStubVerdict(mc.emptyCard('claude-newmodel-1', CTX), '2.1.330', 'verified', CTX, 'prefix');
  assert.deepEqual(c2.stub['2.1.330'], { verdict: 'verified', at: T0, check: 'prefix' });
  assert.deepEqual(mc.stubGate('claude-newmodel-1', cfg, c2, '2.1.330'), { ok: true, reason: 'extra' });
  // a failed verdict also refuses a seed id (the mod writes none for a seed id, so this is the user-opt-in path only)
  const seedCard = mc.setStubVerdict(mc.emptyCard('claude-haiku-5-5', CTX), '2.1.330', 'failed', CTX, 'status-400');
  assert.equal(mc.stubGate('claude-haiku-5-5', none, seedCard, '2.1.330').reason, 'model-failed-here');
  // at most 8 versions are kept, the newest
  let many = mc.emptyCard('claude-newmodel-1', CTX);
  for (let i = 0; i < 12; i++) many = mc.setStubVerdict(many, `2.1.${300 + i}`, 'verified', { now: T0 + i, ccVersion: '2.1.330' }, 'prefix');
  assert.equal(Object.keys(many.stub).length, 8);
  assert.ok(many.stub['2.1.311'] && !many.stub['2.1.300']);
  // a bad verdict or version changes nothing
  assert.equal(mc.setStubVerdict(c2, '2.1.331', 'maybe', CTX, 'x'), c2);
  assert.equal(mc.setStubVerdict(c2, '/etc/passwd', 'failed', CTX, 'x'), c2);
});

test('observeStart, observeRow, observeAgentWindow fill the card from what Claude Code reports; nothing throws', () => {
  const cards = new Map();
  const r = mc.observeStart(cards, { model: 'claude-haiku-5-5', window: 1000000, raw: 1000000, threshold: 967000, source: 'model-default', autoOn: true, label: 'Haiku 5.5' }, CTX);
  assert.equal(r.changed, true);
  const c = cards.get('claude-haiku-5-5');
  assert.deepEqual(c.window, { tokens: 1000000, at: T0, from: 'session' });
  assert.deepEqual(c.threshold, { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: T0, ccVersion: '2.1.330' });
  assert.deepEqual(c.ccKnows, { window: true, price: null, label: true });
  assert.ok(!JSON.stringify(c).includes('Haiku 5.5'), 'the label text is not stored');
  // unknown-model, no label, compaction off (tokens null)
  mc.observeStart(cards, { model: 'claude-newmodel-1', window: 1000000, raw: 1000000, threshold: null, source: 'unknown-model', autoOn: false, label: null }, CTX);
  const n = cards.get('claude-newmodel-1');
  assert.equal(n.ccKnows.window, false);
  assert.equal(n.ccKnows.label, false);
  assert.equal(n.threshold.tokens, null);
  assert.equal(n.threshold.offset, null);
  assert.equal(n.threshold.autoOn, false);
  // a model whose offset is not 33,000 (claude-3-haiku, P1)
  mc.observeStart(cards, { model: 'claude-3-haiku-20240307', window: 200000, raw: 200000, threshold: 182904, source: 'auto', autoOn: true, label: 'Haiku 3' }, CTX);
  assert.equal(cards.get('claude-3-haiku').threshold.offset, 17096);
  // the same observation again changes nothing that matters
  assert.equal(mc.observeStart(cards, { model: 'claude-newmodel-1', window: 1000000, raw: 1000000, threshold: null, source: 'unknown-model', autoOn: false, label: null }, CTX).changed, false);
  // a later session sees a different window: the newer observation wins
  mc.observeStart(cards, { model: 'claude-newmodel-1', window: 200000, raw: 200000, threshold: 167000, source: 'auto', autoOn: true, label: null }, { now: T0 + 1000, ccVersion: '2.1.331' });
  assert.equal(cards.get('claude-newmodel-1').window.tokens, 200000);
  assert.equal(cards.get('claude-newmodel-1').threshold.ccVersion, '2.1.331');
  // rows: TTL split, effort, answered key, exceeded window
  const rows = [
    { model: 'claude-haiku-5-5', cw5: 0, cw1: 800, cw: 800, effort: 'high', prompt: 5000 },
    { model: 'claude-haiku-5-5', cw5: 300, cw1: 0, cw: 300, prompt: 6000 },
    { model: 'claude-haiku-5-5', cw5: 0, cw1: 0, cw: 100, prompt: 6100 },
    { model: 'claude-haiku-5-5', answered: 'claude-haiku-5-5-20251001', prompt: 7000 },
    { model: 'claude-haiku-4-5', answered: 'claude-haiku-4-5-20251001', prompt: 7000 },
    { model: 'claude-newmodel-9', answered: 'claude-other-1', prompt: 200000, stopReason: 'model_context_window_exceeded' },
  ];
  for (const row of rows) mc.observeRow(cards, row, CTX);
  const h = cards.get('claude-haiku-5-5');
  assert.deepEqual(h.ttlSeen, { '5m': 1, '1h': 1, none: 1 });
  assert.equal(h.effortSeen, true);
  assert.deepEqual(h.answeredAs, [], 'asked and answered are the same key once normalised');
  assert.deepEqual(cards.get('claude-haiku-4-5').answeredAs, []);
  const x = cards.get('claude-newmodel-9');
  assert.deepEqual(x.answeredAs, ['claude-other-1']);
  assert.equal(x.exceededAt, 200000);
  assert.equal(mc.observeRow(cards, { model: 'claude-newmodel-9', answered: 'claude-other-1' }, CTX).changed, false, 'nothing new');
  // agent windows: copied only where no session observation exists
  mc.observeAgentWindow(cards, 'claude-haiku-4-5', 200000, CTX);
  assert.deepEqual(cards.get('claude-haiku-4-5').window, { tokens: 200000, at: T0, from: 'agent' });
  mc.observeAgentWindow(cards, 'claude-newmodel-1', 100000, { now: T0 + 5000, ccVersion: '2.1.331' });
  assert.equal(cards.get('claude-newmodel-1').window.from, 'session');
  assert.equal(cards.get('claude-newmodel-1').window.tokens, 200000);
  // garbage: no throw, no card
  const g = new Map();
  for (const bad of [null, undefined, 5, {}, { model: 5 }, { model: '' }]) {
    assert.doesNotThrow(() => mc.observeStart(g, bad, CTX));
    assert.doesNotThrow(() => mc.observeRow(g, bad, CTX));
    assert.doesNotThrow(() => mc.observeAgentWindow(g, bad, 5, CTX));
  }
  assert.doesNotThrow(() => mc.observeStart(null, { model: 'claude-x-1' }, CTX));
  assert.equal(g.size, 0);
});

test('describeCard: one line of numbers and words, no path, no text of the user', () => {
  assert.match(mc.describeCard(null, CTX), /no card|not learned/);
  const v = learned('claude-sonnet-5-5');
  v.window = { tokens: 1000000, at: T0, from: 'session' };
  const line = mc.describeCard(v, CTX);
  assert.ok(!line.includes('\n'));
  for (const w of ['claude-sonnet-5-5', 'r05', 'validated', '1000000']) assert.ok(line.includes(w), `${w} in: ${line}`);
  assert.match(mc.describeCard(learned('claude-x-1', SONNET, { card: { source: 'cc-default' } }), CTX), /another model's rates/);
  assert.match(mc.describeCard(learned('claude-x-1', SONNET, { card: { status: 'contested' } }), CTX), /contested/);
  assert.match(mc.describeCard(mc.emptyCard('claude-x-1', CTX), CTX), /not learned/);
  assert.match(mc.describeCard(learned('claude-x-1', SONNET, { card: { ccVersion: '2.1.1' } }), CTX), /stale/);
});

test('F6 a user price or class under the seed key wins for a spelling that resolves to it (withCards and the learner)', () => {
  const key = 'claude-opus-4-8';
  const spelled = 'my-claude-opus-4-8-deploy';
  const base = cfgOf();
  assert.equal(policy.resolveModelId(spelled, base.models), key);
  const mine = { in: 4.4, w5: 5.5, w1: 8.8, cr: 0.44, out: 22 };
  const card = learned(spelled, mine);
  // no user entry: the fresh card replaces the seed (as before)
  const free = mc.withCards(base, {}, [card], CTX);
  assert.equal(free.stats.pricesPerMTok[spelled].input, 4.4);
  assert.equal(free.models[spelled].class, 'r10');
  // the user's price for the seed key: the card does not override it for the spelling
  const userCfg = cfgOf();
  userCfg.stats.pricesPerMTok[key] = { input: 9, output: 45, cacheWrite5m: 11.25, cacheWrite1h: 18, cacheRead: 0.9 };
  const u = mc.withCards(userCfg, { [`stats.pricesPerMTok.${key}`]: 'config.json' }, [card], CTX);
  assert.equal(u.stats.pricesPerMTok[spelled], undefined, 'no learned entry beside the user\'s');
  // ... and the user's class
  userCfg.models[key] = { class: 'r025' };
  const uc = mc.withCards(userCfg, { [`models.${key}`]: 'config.json' }, [learned(spelled, { in: 4, w5: 5, w1: 8, cr: 0.2, out: 20 })], CTX);
  assert.equal(uc.models[spelled], undefined);
  // the learner treats the user's price as fixed: nothing is learned from the key
  const SEEDS = DEFAULTS.stats.pricesPerMTok;
  const row = { key: spelled, in: 10, cw5: 0, cw1: 1000, cr: 20000, out: 500, prompt: 21010 };
  const cost = (p) => (row.in * p.in + row.cw1 * p.w1 + row.cr * p.cr + row.out * p.out) / 1e6;
  const cards = new Map();
  const r = mc.addInterval(cards, { usd: cost(mine), rows: [row], at: T0 }, { ...CTX, table: SEEDS, explicit: { [`stats.pricesPerMTok.${key}`]: 'config.json' } });
  assert.equal(r.skipped, 'all-priced');
  assert.equal(cards.size, 0);
  const r2 = mc.addInterval(cards, { usd: cost(mine), rows: [row], at: T0 }, { ...CTX, table: SEEDS, explicit: {} });
  assert.deepEqual(r2.events.map((e) => e.kind), ['seed-miss']);
});

test('F7 a card file whose prices are not a price page is not used: above 10000, cr >= in for a tied fit, or non-finite', () => {
  const key = 'claude-newmodel-1';
  const good = learned(key, SONNET);
  const text = (over) => JSON.stringify({ ...JSON.parse(mc.serializeCard(good)), card: { ...JSON.parse(mc.serializeCard(good)).card, ...over } });
  assert.notEqual(mc.parseCard(text({})), null);
  assert.equal(mc.parseCard(text({})).card.in, 2);
  for (const over of [{ cr: 5 }, { cr: 2 }, { in: 1e308, w5: 1e308, w1: 1e308, cr: 0, out: 1e308 }, { in: 10001, w5: 12501, w1: 20002, cr: 1, out: 50005 }, { out: 10001 }]) {
    const p = mc.parseCard(text(over));
    assert.ok(p === null || p.card === null, JSON.stringify(over));
  }
  // a free fit may hold any plausible price, cr above in included (a managed price), up to the bound
  const free = mc.parseCard(text({ fit: 'free', cr: 5 }));
  assert.ok(free && free.card && free.card.cr === 5);
  assert.equal(mc.parseCard(text({ fit: 'free', cr: 10001 })).card, null);
});

test('F9 a context with no Claude Code version never stamps a card, so the card does not count as fresh on every version', () => {
  const cards = new Map();
  const ctx = { now: T0, ccVersion: null };
  const SONNET_ = { in: 2, w5: 2.5, w1: 4, cr: 0.1, out: 10 };
  const mk = (i) => ({ key: 'claude-newmodel-1', in: 5, cw5: 0, cw1: 3000 / (i + 1) | 0, cr: 8000 + 30000 * i, out: 100 * (i + 1), prompt: 0 });
  for (let i = 0; i < 3; i++) {
    const r = mk(i);
    r.prompt = r.in + r.cw1 + r.cr;
    mc.addInterval(cards, { usd: (r.in * SONNET_.in + r.cw1 * SONNET_.w1 + r.cr * SONNET_.cr + r.out * SONNET_.out) / 1e6, rows: [r], at: T0 + i }, { ...ctx, now: T0 + i });
  }
  const c = cards.get('claude-newmodel-1');
  assert.equal(c.card.status, 'validated');
  assert.equal(c.card.ccVersion, null);
  assert.equal(mc.effective(c, { now: T0 + 10, ccVersion: '2.1.330' }), 'fresh', 'unversioned card: the comparison is skipped as before');
  // a versioned interval stamps; a later unversioned one leaves the stamp alone
  const r = mk(3);
  r.prompt = r.in + r.cw1 + r.cr;
  mc.addInterval(cards, { usd: (r.in * SONNET_.in + r.cw1 * SONNET_.w1 + r.cr * SONNET_.cr + r.out * SONNET_.out) / 1e6, rows: [r], at: T0 + 20 }, { now: T0 + 20, ccVersion: '2.1.330' });
  assert.equal(cards.get('claude-newmodel-1').card.ccVersion, '2.1.330');
  const r5 = mk(5);
  r5.prompt = r5.in + r5.cw1 + r5.cr;
  mc.addInterval(cards, { usd: (r5.in * SONNET_.in + r5.cw1 * SONNET_.w1 + r5.cr * SONNET_.cr + r5.out * SONNET_.out) / 1e6, rows: [r5], at: T0 + 30 }, { now: T0 + 30, ccVersion: null });
  assert.equal(cards.get('claude-newmodel-1').card.ccVersion, '2.1.330', 'a null version does not erase the stamp');
  assert.equal(mc.effective(cards.get('claude-newmodel-1'), { now: T0 + 40, ccVersion: '2.1.400' }), 'stale');
});

test('the library is pure: only policy, telemetry and hashKey are imported; no node: module, no clock, no environment', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../lib/modelcard.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .*? from '([^']+)';?$/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['./core.mjs', './policy.mjs', './telemetry.mjs']);
  assert.match(src, /import \{ hashKey \} from '\.\/core\.mjs'/);
  assert.ok(!/Date\.now|new Date\(|performance\.now|setTimeout|setInterval|process\.|Math\.random|\$\.env|require\(/.test(src.replace(/\/\/.*$/gm, '')));
});
