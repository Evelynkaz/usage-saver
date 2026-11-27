// 0.5.0 WP5 round 2 (WP5-PLAN section 3 and 7): the price learner of lib/modelcard.mjs. Intervals are generated from
// list-price cards and seeded random token mixes (no research data, no clock, no file system): a card is fitted from
// Claude Code's own cost figure, validated, protected from contamination, refitted when the price moves uniformly,
// contested when nothing fits, and a prompt-size step is found and used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mc from '../lib/modelcard.mjs';
import * as t from '../lib/telemetry.mjs';
import { DEFAULTS } from './helpers.mjs';

const T0 = Date.UTC(2026, 10, 27);
const VER = '2.1.330';
const SEEDS = DEFAULTS.stats.pricesPerMTok;
const SONNET = { in: 2, w5: 2.5, w1: 4, cr: 0.1, out: 10 };
const OPUS = { in: 4, w5: 5, w1: 8, cr: 0.2, out: 20 };
const HAIKU = { in: 0.1, w5: 0.125, w1: 0.2, cr: 0.01, out: 0.5 };
const NOVEL = 'claude-newmodel-1';

let seed = 12345;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const rint = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
let clock = 0;
const ctxOf = (o = {}) => ({ now: T0 + (clock += 1000), ccVersion: VER, table: {}, explicit: {}, ...o });
const sum = (card, r, f = 1) => f * (r.in * card.in + r.cw5 * card.w5 + r.cw1 * card.w1 + r.cr * card.cr + r.out * card.out);
// A request of `key`: a few fresh input tokens, a 1h write, a read and an output (every share random).
const row = (key, o = {}) => {
  const r = { key, in: rint(1, 30), cw5: 0, cw1: rint(0, 20000), cr: rint(0, 150000), out: rint(20, 3000), ...o };
  r.prompt = r.in + r.cw5 + r.cw1 + r.cr;
  return r;
};
// An interval of requests priced by `card` (a step: rows above `step.at` cost `step.f` times as much), then `mult`.
const interval = (card, rows, { mult = 1, step = null, add = 0 } = {}) => {
  let usd = 0;
  for (const r of rows) usd += sum(card, r, step && r.prompt > step.at ? step.f : 1) / 1e6;
  return { usd: usd * mult + add, rows, at: T0 + (clock += 1000) };
};
// Distinct read shares: reads grow with the index.
const ladder = (key, i, o = {}) => row(key, { cr: 8000 + 25000 * i, cw1: 12000 / (i + 1) | 0, ...o });
const feed = (cards, card, key, n, over = {}) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push(mc.addInterval(cards, interval(card, [ladder(key, i)], over), ctxOf()));
  return out;
};
const near = (a, b, rel = 1e-9) => Math.abs(a - b) <= rel * Math.max(Math.abs(b), 1e-12);
const kinds = (res) => res.events.map((e) => e.kind);
const prices = (c) => ({ in: c.card.in, w5: c.card.w5, w1: c.card.w1, cr: c.card.cr, out: c.card.out });
const sameCard = (c, want, rel = 1e-9) => { for (const k of ['in', 'w5', 'w1', 'cr', 'out']) assert.ok(near(c.card[k], want[k], rel), `${k}: ${c.card[k]} vs ${want[k]}`); };

test('two intervals of Sonnet 5.5\'s list card with different read shares -> provisional, prices within 1e-9, class r05', () => {
  const cards = new Map();
  const a = mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 0)]), ctxOf());
  assert.equal(cards.get(NOVEL).card, null, 'one interval is not enough');
  assert.deepEqual(a.events, []);
  const b = mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 3)]), ctxOf());
  const c = cards.get(NOVEL);
  assert.equal(c.card.status, 'provisional');
  assert.equal(c.card.source, 'cc-cost');
  assert.equal(c.card.fit, 'tied');
  assert.equal(c.card.n, 2);
  sameCard(c, SONNET);
  assert.deepEqual(c.card.inferred, ['w5'], 'no 5m write seen');
  // F5 (was: class r05 with readShare 0.05 on the provisional card): a provisional card gives no class to any reader
  assert.equal(c.class, null);
  assert.equal(mc.cardFacts(c).class, null);
  assert.equal(b.changed, true);
  assert.deepEqual(kinds(b), ['learned']);
  assert.ok(near(b.events[0].readShare, 0.05));
  assert.deepEqual(b.events[0], { kind: 'learned', key: NOVEL, readShare: b.events[0].readShare, class: null, n: 2 }); // L4d (was class r05): no class until validated
  mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 5)]), ctxOf());
  assert.equal(cards.get(NOVEL).class.value, 'r05', 'validated at the third interval');
  assert.ok(near(cards.get(NOVEL).class.readShare, 0.05));
});

test('a third agreeing interval -> validated; a third interval 1% high -> contamination (skipped, still provisional)', () => {
  const ok = new Map();
  feed(ok, SONNET, NOVEL, 2);
  const third = mc.addInterval(ok, interval(SONNET, [ladder(NOVEL, 5)]), ctxOf());
  assert.equal(ok.get(NOVEL).card.status, 'validated');
  assert.equal(ok.get(NOVEL).card.n, 3);
  assert.equal(ok.get(NOVEL).card.validatedAt, ok.get(NOVEL).lastSeen > 0 ? ok.get(NOVEL).card.validatedAt : null);
  assert.ok(Number.isFinite(ok.get(NOVEL).card.validatedAt));
  assert.deepEqual(kinds(third), ['validated']);
  assert.equal(third.changed, true);
  // a fourth keeps it validated, n counts it, no event
  const fourth = mc.addInterval(ok, interval(SONNET, [ladder(NOVEL, 6)]), ctxOf());
  assert.equal(ok.get(NOVEL).card.n, 4);
  assert.deepEqual(fourth.events, []);
  assert.equal(fourth.changed, false, 'nothing a decision reads moved');
  // contamination: 1% high
  const bad = new Map();
  feed(bad, SONNET, NOVEL, 2);
  const before = JSON.stringify(prices(bad.get(NOVEL)));
  const r = mc.addInterval(bad, interval(SONNET, [ladder(NOVEL, 5)], { mult: 1.01 }), ctxOf());
  assert.equal(bad.get(NOVEL).card.status, 'provisional');
  assert.equal(JSON.stringify(prices(bad.get(NOVEL))), before);
  assert.equal(bad.get(NOVEL).card.n, 2);
  assert.equal(r.changed, false);
  assert.deepEqual(r.events, []);
  assert.equal(bad.get(NOVEL).contaminated, 1);
  // and the next clean interval is the third agreeing one
  mc.addInterval(bad, interval(SONNET, [ladder(NOVEL, 7)]), ctxOf());
  assert.equal(bad.get(NOVEL).card.status, 'validated');
  assert.equal(bad.get(NOVEL).card.n, 3);
});

test('a singular pair (same read share) -> no card yet; a different share after it solves', () => {
  const cards = new Map();
  const r1 = row(NOVEL, { in: 10, cw1: 5000, cr: 40000, out: 400 });
  const r2 = { ...r1, in: 20, cw1: 10000, cr: 80000, out: 800, prompt: 20 + 10000 + 80000 };
  mc.addInterval(cards, interval(SONNET, [r1]), ctxOf());
  const b = mc.addInterval(cards, interval(SONNET, [r2]), ctxOf());
  assert.equal(cards.get(NOVEL).card, null);
  assert.deepEqual(b.events, []);
  assert.equal(b.changed, false);
  assert.equal(mc.fitTied([{ in: 10, cw5: 0, cw1: 5000, cr: 40000, out: 400, usd: 0.1 }, { in: 20, cw5: 0, cw1: 10000, cr: 80000, out: 800, usd: 0.2 }]), null);
  mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 4)]), ctxOf());
  assert.ok(cards.get(NOVEL).card, 'three intervals, one pair nonsingular: fitted');
  sameCard(cards.get(NOVEL), SONNET);
});

test('an implausible tied solution (cr >= in, or a negative price) is not a card; the interval stays and the learner waits', () => {
  // prices where the cache read is dearer than input are not on any price page
  const odd = { in: 1, w5: 1.25, w1: 2, cr: 1.5, out: 5 };
  const cards = new Map();
  feed(cards, odd, NOVEL, 4);
  assert.ok(!(cards.get(NOVEL).card && cards.get(NOVEL).card.status === 'validated'));
  assert.ok(!cards.get(NOVEL).card || cards.get(NOVEL).card.cr < cards.get(NOVEL).card.in);
});

test('three consecutive intervals at 1.1x -> refit to 1.1x (event refit with the old and new read share)', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  const up = { in: 2.2, w5: 2.75, w1: 4.4, cr: 0.11, out: 11 };
  const e = [];
  // The dearer intervals sit at prompt sizes the card was fitted on (ladder 2, 1, 0): a miss with rows ABOVE the fit
  // could be a prompt-size step, and two of those that agree would be one (section 3.3).
  for (let i = 0; i < 3; i++) e.push(mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 2 - i)], { mult: 1.1 }), ctxOf()));
  assert.deepEqual(kinds(e[0]), []);
  assert.deepEqual(kinds(e[1]), []);
  assert.deepEqual(kinds(e[2]), ['refit']);
  assert.equal(e[2].changed, true);
  const c = cards.get(NOVEL);
  sameCard(c, up, 1e-9);
  assert.equal(c.card.status, 'validated');
  assert.equal(c.misses.length, 0);
  assert.equal(e[2].events[0].key, NOVEL);
  assert.ok(near(e[2].events[0].from, 0.05) && near(e[2].events[0].to, 0.05), 'a uniform change keeps the read share');
  // the new card now predicts: an interval at 1.1x agrees
  const n = c.card.n;
  mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 9)], { mult: 1.1 }), ctxOf());
  assert.equal(cards.get(NOVEL).card.n, n + 1);
});

test('four random misses -> contested (withCards ignores it), then a fresh pair re-learns', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  const mult = [0.7, 1.9, 0.4, 2.6];
  const res = mult.map((m, i) => mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 1 + i * 3)], { mult: m }), ctxOf()));
  assert.deepEqual(res.slice(0, 3).map((r) => kinds(r)), [[], [], []]);
  assert.deepEqual(kinds(res[3]), ['contested']);
  assert.equal(res[3].changed, true);
  assert.equal(cards.get(NOVEL).card.status, 'contested');
  const cfg = { models: {}, stats: { pricesPerMTok: {} } };
  const w = mc.withCards(cfg, {}, cards.values(), { now: T0, ccVersion: VER });
  assert.equal(w.models[NOVEL], undefined);
  assert.equal(w.stats.pricesPerMTok[NOVEL], undefined);
  // the price then moves for good: a fresh pair learns it, a third validates it
  const moved = { in: 3, w5: 3.75, w1: 6, cr: 0.3, out: 15 };
  mc.addInterval(cards, interval(moved, [ladder(NOVEL, 0)]), ctxOf());
  assert.equal(cards.get(NOVEL).card.status, 'contested', 'one clean interval is not a pair');
  const r = mc.addInterval(cards, interval(moved, [ladder(NOVEL, 4)]), ctxOf());
  assert.equal(cards.get(NOVEL).card.status, 'provisional');
  sameCard(cards.get(NOVEL), moved);
  assert.deepEqual(kinds(r), ['learned']);
  // F5 (was: the provisional card's price is in the effective table): nothing until the third interval validates it
  assert.equal(mc.withCards(cfg, {}, cards.values(), { now: T0, ccVersion: VER }).stats.pricesPerMTok[NOVEL], undefined);
  mc.addInterval(cards, interval(moved, [ladder(NOVEL, 6)]), ctxOf());
  assert.ok(near(mc.withCards(cfg, {}, cards.values(), { now: T0, ccVersion: VER }).stats.pricesPerMTok[NOVEL].input, 3));
});

test('F5 a provisional card gives no class and no price to withCards or cardFacts, and describeCard says learning: n of 3', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 2);
  const c = cards.get(NOVEL);
  assert.equal(c.card.status, 'provisional');
  const cfg = { models: {}, stats: { pricesPerMTok: {} } };
  const w = mc.withCards(cfg, {}, [c], { now: T0, ccVersion: VER });
  assert.equal(w.models[NOVEL], undefined);
  assert.equal(w.stats.pricesPerMTok[NOVEL], undefined);
  assert.equal(mc.cardFacts(c).class, null);
  assert.match(mc.describeCard(c, { now: T0, ccVersion: VER }), /learning: 2 of 3/);
  // a contaminated second interval yields an exact two-interval fit: still nothing is used
  const dirty = new Map();
  mc.addInterval(dirty, interval(SONNET, [ladder(NOVEL, 0)]), ctxOf());
  mc.addInterval(dirty, interval(SONNET, [ladder(NOVEL, 3)], { add: 0.004 }), ctxOf());
  assert.equal(dirty.get(NOVEL).card.status, 'provisional');
  assert.equal(mc.withCards(cfg, {}, [dirty.get(NOVEL)], { now: T0, ccVersion: VER }).stats.pricesPerMTok[NOVEL], undefined);
});

test('one negative miss after validation, then agreement -> still validated (a single miss never contests)', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 4);
  const before = JSON.stringify(prices(cards.get(NOVEL)));
  const miss = mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 3)], { mult: 0.6 }), ctxOf());
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  assert.equal(miss.changed, false);
  assert.deepEqual(miss.events, []);
  assert.equal(cards.get(NOVEL).misses.length, 1);
  const n = cards.get(NOVEL).card.n;
  mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 6)]), ctxOf());
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  assert.equal(cards.get(NOVEL).card.n, n + 1);
  assert.equal(cards.get(NOVEL).misses.length, 0, 'agreement ends the run of misses');
  assert.equal(JSON.stringify(prices(cards.get(NOVEL))), before);
  // two negative misses, agreement, two more misses: still never four in a row
  for (const m of [0.6, 0.5]) mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 2)], { mult: m }), ctxOf());
  mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 5)]), ctxOf());
  for (const m of [0.6, 0.5]) mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 1)], { mult: m }), ctxOf());
  assert.equal(cards.get(NOVEL).card.status, 'validated');
});

test('a managed card (5m write = 1h write = 1.25 x input, both present): the tied fit is contested, the free fit is accepted after columns + 1 intervals', () => {
  const managed = { in: 3, w5: 3.75, w1: 3.75, cr: 0.3, out: 15 };
  const cards = new Map();
  const mix = (i) => row(NOVEL, { in: rint(1, 30), cw5: rint(500, 9000), cw1: rint(500, 9000) + i * 100, cr: 5000 + 30000 * i, out: rint(50, 2500) });
  const events = [];
  for (let i = 0; i < 6; i++) events.push(...mc.addInterval(cards, interval(managed, [mix(i)]), ctxOf()).events);
  const c = cards.get(NOVEL);
  assert.equal(c.card.fit, 'free');
  assert.equal(c.card.status, 'validated');
  sameCard(c, managed, 1e-7);
  assert.deepEqual(c.card.inferred, []);
  assert.ok(kinds({ events }).includes('refit') || kinds({ events }).includes('learned'));
  assert.equal(c.class.value, 'r10');
  // and it predicts: the next interval agrees
  const n = c.card.n;
  mc.addInterval(cards, interval(managed, [mix(7)]), ctxOf());
  assert.equal(cards.get(NOVEL).card.n, n + 1);
  // fitFree on its own: columns + 1 intervals needed, fewer -> null
  const ivs = [0, 1, 2, 3, 4, 5].map((i) => { const r = mix(i); return { in: r.in, cw5: r.cw5, cw1: r.cw1, cr: r.cr, out: r.out, usd: sum(managed, r) / 1e6 }; });
  const f = mc.fitFree(ivs);
  assert.equal(f.fit, 'free');
  assert.equal(f.agrees, true);
  assert.ok(near(f.prices.w5, 3.75, 1e-7) && near(f.prices.w1, 3.75, 1e-7));
  assert.equal(mc.fitFree(ivs.slice(0, 5)), null, '5 columns need 6 intervals');
  // the tied fit does not agree with this card
  const tied = mc.fitTied(ivs);
  assert.ok(!tied || tied.agrees === false);
});

test('a free fit with a negative price is not accepted', () => {
  // exactly consistent data whose solution has a negative cache-read price
  const ivs = [0, 1, 2, 3].map((i) => { const r = ladder(NOVEL, i, { cw1: 0, cw5: 0 }); return { in: r.in, cw5: 0, cw1: 0, cr: r.cr, out: r.out, usd: (r.in * 2000 - r.cr * 0.1 + r.out * 10) / 1e6 }; });
  assert.ok(ivs.every((x) => x.usd > 0));
  assert.equal(mc.fitFree(ivs), null);
  assert.equal(mc.fitFree([]), null);
  assert.equal(mc.fitFree(null), null);
  assert.equal(mc.fitTied(undefined), null);
});

test('one-TTL session: only 1h writes -> inferred w5, w5 = 1.25 in; the same with only 5m writes -> inferred w1', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  const c = cards.get(NOVEL);
  assert.deepEqual(c.card.inferred, ['w5']);
  assert.ok(near(c.card.w5, 1.25 * c.card.in));
  const five = new Map();
  for (let i = 0; i < 3; i++) mc.addInterval(five, interval(SONNET, [ladder(NOVEL, i, { cw5: 9000 - i * 1000, cw1: 0 })]), ctxOf());
  assert.deepEqual(five.get(NOVEL).card.inferred, ['w1']);
  assert.ok(near(five.get(NOVEL).card.w1, 2 * five.get(NOVEL).card.in));
  // both TTLs seen -> nothing inferred
  const both = new Map();
  for (let i = 0; i < 3; i++) mc.addInterval(both, interval(SONNET, [ladder(NOVEL, i, { cw5: 4000 + i * 700, cw1: 3000 })]), ctxOf());
  assert.deepEqual(both.get(NOVEL).card.inferred, []);
  sameCard(both.get(NOVEL), SONNET);
});

test('Haiku 5.5 seed: an interval with a 120k-prompt row agrees with the seed (seedOk), a seed miss starts learning', () => {
  const cards = new Map();
  const big = row('claude-haiku-5-5', { in: 12, cw1: 2000, cr: 118000, out: 800 });
  const high = { in: 0.5, w5: 0.625, w1: 1, cr: 0.05, out: 2.5 };
  const iv = interval(HAIKU, [big], { step: { at: 100000, f: 5 } });
  assert.ok(near(iv.usd, sum(high, big) / 1e6), 'the generator prices the long card');
  const r = mc.addInterval(cards, iv, ctxOf({ table: SEEDS }));
  assert.deepEqual(kinds(r), ['seed-confirmed']);
  assert.deepEqual(r.events[0], { kind: 'seed-confirmed', key: 'claude-haiku-5-5', ccVersion: VER });
  const c = cards.get('claude-haiku-5-5');
  assert.equal(typeof c.seedOk[VER], 'number');
  assert.equal(c.card, null, 'no learned card');
  assert.equal(r.changed, true, 'the seed is now usable: a decision may read it');
  // the seed is used from then on: another interval changes nothing and learns nothing
  // (round-1 fix: the two rows below sit under the 100k step by construction; they were random and the generator's
  // read share could cross it depending on how many random draws the tests before this one made)
  const again = mc.addInterval(cards, interval(HAIKU, [row('claude-haiku-5-5', { cr: 60000 })]), ctxOf({ table: SEEDS }));
  assert.equal(cards.get('claude-haiku-5-5').card, null);
  assert.deepEqual(again.events, []);
  // another Claude Code version needs its own confirmation
  const v2 = mc.addInterval(cards, interval(HAIKU, [row('claude-haiku-5-5', { cr: 60000 })]), ctxOf({ table: SEEDS, ccVersion: '2.1.340' }));
  assert.deepEqual(kinds(v2), ['seed-confirmed']);
  assert.deepEqual(Object.keys(cards.get('claude-haiku-5-5').seedOk).sort(), [VER, '2.1.340']);
  // a changed price list: the seed misses and the card is learned from the intervals
  const cheaper = { in: 0.05, w5: 0.0625, w1: 0.1, cr: 0.005, out: 0.25 };
  const miss = new Map();
  const r1 = mc.addInterval(miss, interval(cheaper, [ladder('claude-haiku-5-5', 0)]), ctxOf({ table: SEEDS }));
  assert.deepEqual(kinds(r1), ['seed-miss']);
  assert.equal(r1.events[0].key, 'claude-haiku-5-5');
  const r2 = mc.addInterval(miss, interval(cheaper, [ladder('claude-haiku-5-5', 3)]), ctxOf({ table: SEEDS }));
  assert.ok(kinds(r2).includes('learned'));
  sameCard(miss.get('claude-haiku-5-5'), cheaper);
  assert.deepEqual(miss.get('claude-haiku-5-5').seedOk, {});
});

test('a seed model below its step is confirmed too (one price card for small prompts)', () => {
  const cards = new Map();
  const r = mc.addInterval(cards, interval(HAIKU, [ladder('claude-haiku-5-5', 1)]), ctxOf({ table: SEEDS }));
  assert.deepEqual(kinds(r), ['seed-confirmed']);
});

test('a learned card on an untied synthetic model with a 3x step above 150k -> step.factor 3, bracket around 150k after two step intervals', () => {
  const card = { in: 1, w5: 1.25, w1: 2, cr: 0.1, out: 5 };
  const cards = new Map();
  feed(cards, card, NOVEL, 3, { step: { at: 150000, f: 3 } });
  const c0 = cards.get(NOVEL);
  assert.equal(c0.card.status, 'validated');
  assert.ok(c0.card.fitMaxPrompt < 150000);
  const stepRows = (above) => [row(NOVEL, { cr: above - 6000, cw1: 5000, in: 1000 }), row(NOVEL, { cr: 90000, cw1: 100, in: 10 })];
  const r1 = mc.addInterval(cards, interval(card, stepRows(180000), { step: { at: 150000, f: 3 } }), ctxOf());
  assert.equal(cards.get(NOVEL).step, null, 'one step interval is a candidate only');
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  assert.deepEqual(r1.events, []);
  const r2 = mc.addInterval(cards, interval(card, stepRows(164000), { step: { at: 150000, f: 3 } }), ctxOf());
  const s = cards.get(NOVEL).step;
  assert.ok(s, 'two agreeing candidates make a step');
  assert.ok(near(s.factor, 3, 1e-6), String(s.factor));
  assert.ok(s.lo <= 150000 && 150000 < s.hi, `bracket ${s.lo}..${s.hi}`);
  assert.equal(s.n, 2);
  assert.deepEqual(kinds(r2), ['step']);
  assert.equal(r2.changed, true);
  assert.equal(cards.get(NOVEL).card.status, 'validated', 'the base card stays');
  assert.equal(cards.get(NOVEL).misses.length, 0);
  // the step is used: an interval above it agrees
  const n = cards.get(NOVEL).card.n;
  mc.addInterval(cards, interval(card, stepRows(200000), { step: { at: 150000, f: 3 } }), ctxOf());
  assert.equal(cards.get(NOVEL).card.n, n + 1);
  // and the effective table prices it
  const w = mc.withCards({ models: {}, stats: { pricesPerMTok: {} } }, {}, cards.values(), { now: T0, ccVersion: VER });
  const e = w.stats.pricesPerMTok[NOVEL];
  assert.ok(near(t.priceFor(NOVEL, w.stats.pricesPerMTok, 100000).input, 1));
  assert.ok(near(t.priceFor(NOVEL, w.stats.pricesPerMTok, 200000).input, 3, 1e-6));
  assert.equal(e.source, 'learned');
});

test('a miss that is not a step (two high intervals that disagree on the factor) is not a step', () => {
  const card = { in: 1, w5: 1.25, w1: 2, cr: 0.1, out: 5 };
  const cards = new Map();
  feed(cards, card, NOVEL, 3);
  const above = (cr) => [row(NOVEL, { cr, cw1: 4000, in: 800 })];
  mc.addInterval(cards, interval(card, above(180000), { mult: 3 }), ctxOf());
  mc.addInterval(cards, interval(card, above(190000), { mult: 2.2 }), ctxOf());
  assert.equal(cards.get(NOVEL).step, null);
  assert.equal(cards.get(NOVEL).card.status, 'validated');
});

test('subtraction: an interval with Opus (seed confirmed) rows and one unknown key -> the unknown key learns from the rest; two unknown keys -> skipped', () => {
  const OP = 'claude-opus-5-5';
  const cards = new Map();
  mc.addInterval(cards, interval(OPUS, [ladder(OP, 1)]), ctxOf({ table: SEEDS }));
  assert.equal(typeof cards.get(OP).seedOk[VER], 'number');
  const mixed = (i) => [ladder(OP, i + 2), ladder(NOVEL, i)];
  const price = (r) => (r.key === OP ? OPUS : SONNET);
  const mk = (i) => { const rows = mixed(i); let usd = 0; for (const r of rows) usd += sum(price(r), r) / 1e6; return { usd, rows, at: T0 + (clock += 1000) }; };
  for (let i = 0; i < 3; i++) mc.addInterval(cards, mk(i * 2), ctxOf({ table: SEEDS }));
  const c = cards.get(NOVEL);
  assert.equal(c.card.status, 'validated');
  sameCard(c, SONNET);
  assert.equal(cards.get(OP).card, null, 'the seed-confirmed key learns nothing');
  // two unknown keys in one interval: skipped, nothing stored
  const two = new Map();
  const rows = [ladder('claude-aaa-1', 0), ladder('claude-bbb-1', 2)];
  const usd = rows.reduce((s, r) => s + sum(SONNET, r) / 1e6, 0);
  const r = mc.addInterval(two, { usd, rows, at: T0 }, ctxOf());
  assert.equal(r.changed, false);
  assert.deepEqual(r.events, []);
  assert.equal(r.skipped, 'unknown-keys');
  for (const k of ['claude-aaa-1', 'claude-bbb-1']) assert.ok(!two.get(k) || (two.get(k).card === null && two.get(k).pending.length === 0));
  // a user price counts as priced too, a seed that is NOT confirmed does not
  const userTable = { ...SEEDS, [NOVEL]: { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1 } };
  const u = new Map();
  const rows2 = [ladder(NOVEL, 0), ladder('claude-ccc-1', 3)];
  const usd2 = rows2.reduce((s, r) => s + sum(SONNET, r) / 1e6, 0);
  mc.addInterval(u, { usd: usd2, rows: rows2, at: T0 }, ctxOf({ table: userTable, explicit: { [`stats.pricesPerMTok.${NOVEL}`]: 'config.json' } }));
  assert.equal(u.get('claude-ccc-1').pending.length, 1, 'the user price is subtracted: ccc is the one unknown');
  const nc = new Map();
  mc.addInterval(nc, { usd: usd2, rows: rows2, at: T0 }, ctxOf({ table: userTable, explicit: {} }));
  assert.ok(!nc.get('claude-ccc-1') || nc.get('claude-ccc-1').pending.length === 0, 'without the explicit mark that entry is a seed, not confirmed: two unknowns');
});

test('y <= TOL_ABS after subtraction, an empty interval, a bad interval -> skipped, nothing stored, no throw', () => {
  const cards = new Map();
  const OP = 'claude-opus-5-5';
  mc.addInterval(cards, interval(OPUS, [ladder(OP, 1)]), ctxOf({ table: SEEDS }));
  const rows = [ladder(OP, 3), ladder(NOVEL, 1)];
  const usdOpus = sum(OPUS, rows[0]) / 1e6;
  const r = mc.addInterval(cards, { usd: usdOpus + 5e-10, rows, at: T0 }, ctxOf({ table: SEEDS }));
  assert.equal(r.skipped, 'residual');
  assert.equal(r.changed, false);
  assert.ok(!cards.get(NOVEL) || cards.get(NOVEL).pending.length === 0);
  for (const bad of [null, undefined, 5, {}, { usd: 1 }, { usd: 1, rows: [] }, { usd: 0, rows: [ladder(NOVEL, 0)] }, { usd: -1, rows: [ladder(NOVEL, 0)] }, { usd: NaN, rows: [ladder(NOVEL, 0)] }, { usd: 1, rows: [{ key: '', in: 1 }] }, { usd: 1, rows: 'x' }]) {
    const g = new Map();
    let res;
    assert.doesNotThrow(() => { res = mc.addInterval(g, bad, ctxOf()); });
    assert.equal(res.changed, false);
    assert.deepEqual(res.events, []);
    assert.equal(g.size, 0);
  }
  assert.doesNotThrow(() => mc.addInterval(null, { usd: 1, rows: [ladder(NOVEL, 0)] }, ctxOf()));
  assert.doesNotThrow(() => mc.addInterval(new Map(), { usd: 1, rows: [ladder(NOVEL, 0)] }, null));
});

test('markPriced: hasUnknownPrice appearing with one unpriced key -> that key ccKnows.price false, its later fit is cc-default; with two candidates -> both; absent -> every key in the interval true', () => {
  const cards = new Map();
  for (const k of ['claude-aaa-1', 'claude-bbb-1']) cards.set(k, mc.emptyCard(k, ctxOf()));
  // absent: every key true
  const r0 = mc.markPriced(cards, ['claude-aaa-1', 'claude-bbb-1'], false, false, ctxOf());
  assert.equal(r0.changed, true);
  assert.equal(cards.get('claude-aaa-1').ccKnows.price, true);
  assert.equal(cards.get('claude-bbb-1').ccKnows.price, true);
  assert.equal(mc.markPriced(cards, ['claude-aaa-1'], false, false, ctxOf()).changed, false);
  // first appearance with one candidate (bbb was proven priced before): only the candidate
  const p = new Map();
  p.set('claude-aaa-1', mc.emptyCard('claude-aaa-1', ctxOf()));
  p.set('claude-bbb-1', mc.emptyCard('claude-bbb-1', ctxOf()));
  mc.markPriced(p, ['claude-bbb-1'], false, false, ctxOf());
  const r1 = mc.markPriced(p, ['claude-aaa-1', 'claude-bbb-1'], true, false, ctxOf());
  assert.equal(p.get('claude-aaa-1').ccKnows.price, false);
  assert.equal(p.get('claude-bbb-1').ccKnows.price, true, 'a key proven priced stays true');
  assert.equal(r1.changed, true);
  // two candidates: both
  const q = new Map();
  for (const k of ['claude-aaa-1', 'claude-bbb-1']) q.set(k, mc.emptyCard(k, ctxOf()));
  mc.markPriced(q, ['claude-aaa-1', 'claude-bbb-1'], true, false, ctxOf());
  assert.equal(q.get('claude-aaa-1').ccKnows.price, false);
  assert.equal(q.get('claude-bbb-1').ccKnows.price, false);
  // sticky: the flag was already set before this measure -> nothing is attributed
  const s = new Map();
  s.set('claude-aaa-1', mc.emptyCard('claude-aaa-1', ctxOf()));
  const r2 = mc.markPriced(s, ['claude-aaa-1'], true, true, ctxOf());
  assert.equal(s.get('claude-aaa-1').ccKnows.price, null);
  assert.equal(r2.changed, false);
  // a key with no card yet gets one
  const n = new Map();
  mc.markPriced(n, ['claude-new-1'], false, false, ctxOf());
  assert.equal(n.get('claude-new-1').ccKnows.price, true);
  // a fit on a key marked false is cc-default: never a class, never a price
  const f = new Map();
  f.set(NOVEL, mc.emptyCard(NOVEL, ctxOf()));
  mc.markPriced(f, [NOVEL], true, false, ctxOf());
  feed(f, SONNET, NOVEL, 2);
  const c = f.get(NOVEL);
  assert.equal(c.card.source, 'cc-default');
  assert.equal(mc.effective(c, { now: T0, ccVersion: VER }), 'cc-default');
  const w = mc.withCards({ models: {}, stats: { pricesPerMTok: {} } }, {}, f.values(), { now: T0, ccVersion: VER });
  assert.equal(w.models[NOVEL], undefined);
  assert.equal(w.stats.pricesPerMTok[NOVEL], undefined);
  assert.equal(mc.boundAllowed(mc.cardFacts(c)), false);
  // an existing cc-cost card flips to cc-default when the flag first appears
  const g = new Map();
  feed(g, SONNET, NOVEL, 3);
  assert.equal(g.get(NOVEL).card.source, 'cc-cost');
  const flip = mc.markPriced(g, [NOVEL], true, false, ctxOf());
  assert.equal(g.get(NOVEL).card.source, 'cc-default');
  assert.deepEqual(flip.events, [{ kind: 'cc-default', key: NOVEL, why: 'hasUnknownPrice' }]);
  assert.equal(flip.changed, true);
  // ... unless Claude Code was seen to price it before
  const h = new Map();
  feed(h, SONNET, NOVEL, 3);
  mc.markPriced(h, [NOVEL], false, false, ctxOf());
  mc.markPriced(h, [NOVEL], true, false, ctxOf());
  assert.equal(h.get(NOVEL).card.source, 'cc-cost');
});

test('F2 an unknown-model key or one with no model label is cc-default even after a measure that priced it (price true does not override): no class, no price, the bound path as before', () => {
  for (const obs of [{ source: 'unknown-model', label: 'Novel 1' }, { source: 'model-default', label: null }]) {
    const cards = new Map();
    mc.observeStart(cards, { model: NOVEL, window: 1000000, raw: 1000000, threshold: 967000, autoOn: true, ...obs }, ctxOf());
    mc.markPriced(cards, [NOVEL], false, false, ctxOf());
    assert.equal(cards.get(NOVEL).ccKnows.price, true);
    feed(cards, SONNET, NOVEL, 3);
    const c = cards.get(NOVEL);
    assert.equal(c.card.source, 'cc-default', JSON.stringify(obs));
    assert.equal(mc.effective(c, { now: T0, ccVersion: VER }), 'cc-default');
    const w = mc.withCards({ models: {}, stats: { pricesPerMTok: {} } }, {}, [c], { now: T0, ccVersion: VER });
    assert.equal(w.models[NOVEL], undefined, 'no class');
    assert.equal(w.stats.pricesPerMTok[NOVEL], undefined, 'no price');
    // the keep-alive bound reads the facts only: a window or a label Claude Code lacks refuses it, as before
    assert.equal(mc.boundAllowed(mc.cardFacts(c)), false);
  }
  // Claude Code knows window and label and priced it: the bound stays allowed
  const fine = new Map();
  mc.observeStart(fine, { model: NOVEL, window: 1000000, raw: 1000000, threshold: 967000, source: 'model-default', autoOn: true, label: 'Novel 1' }, ctxOf());
  mc.markPriced(fine, [NOVEL], false, false, ctxOf());
  assert.equal(mc.boundAllowed(mc.cardFacts(fine.get(NOVEL))), true);
});

test('an unknown-model key (or one with no model label) with no ccKnows.price === true -> cc-default; price true no longer overrides', () => {
  const unk = new Map();
  mc.observeStart(unk, { model: NOVEL, window: 1000000, raw: 1000000, threshold: 967000, source: 'unknown-model', autoOn: true, label: null }, ctxOf());
  const r = feed(unk, SONNET, NOVEL, 2);
  assert.equal(unk.get(NOVEL).card.source, 'cc-default');
  assert.ok(r.some((x) => x.events.some((e) => e.kind === 'cc-default' && e.key === NOVEL && e.why === 'unknown-model')), JSON.stringify(r));
  const nolabel = new Map();
  mc.observeStart(nolabel, { model: NOVEL, window: 1000000, raw: 1000000, threshold: 967000, source: 'auto', autoOn: true, label: null }, ctxOf());
  feed(nolabel, SONNET, NOVEL, 2);
  assert.equal(nolabel.get(NOVEL).card.source, 'cc-default');
  const known = new Map();
  mc.observeStart(known, { model: NOVEL, window: 1000000, raw: 1000000, threshold: 967000, source: 'unknown-model', autoOn: true, label: null }, ctxOf());
  mc.markPriced(known, [NOVEL], false, false, ctxOf());
  feed(known, SONNET, NOVEL, 2);
  // F2 (was: price true wins, 'cc-cost'): a measure without hasUnknownPrice is set for every unknown id too, so it
  // proves nothing against the window / label Claude Code could not give: the fit is at another model's rates
  assert.equal(known.get(NOVEL).card.source, 'cc-default', 'F2: price true does not override window / label false');
  const fine = new Map();
  mc.observeStart(fine, { model: NOVEL, window: 1000000, raw: 1000000, threshold: 967000, source: 'model-default', autoOn: true, label: 'Novel 1' }, ctxOf());
  feed(fine, SONNET, NOVEL, 2);
  assert.equal(fine.get(NOVEL).card.source, 'cc-cost');
});

test('rowCost and predict price a request on its own prompt: the card, then a known step', () => {
  const r = { in: 10, cw5: 100, cw1: 200, cr: 3000, out: 40, prompt: 3310 };
  assert.ok(near(mc.rowCost(SONNET, r), (10 * 2 + 100 * 2.5 + 200 * 4 + 3000 * 0.1 + 40 * 10) / 1e6, 1e-12));
  assert.equal(mc.rowCost(null, r), 0);
  const c = mc.emptyCard(NOVEL, ctxOf());
  c.card = { ...SONNET, fit: 'tied', status: 'validated', source: 'cc-cost', n: 3, maxResidual: 0, inferred: [], validatedAt: T0, ccVersion: VER, fitMaxPrompt: 1000 };
  const small = { ...r, prompt: 140000 };
  const big = { ...r, prompt: 160000 };
  assert.ok(near(mc.predict(c, [small, big]), 2 * mc.rowCost(SONNET, r), 1e-12));
  c.step = { lo: 140000, hi: 160000, factor: 4, n: 2 };
  assert.ok(near(mc.predict(c, [small, big]), 5 * mc.rowCost(SONNET, r), 1e-12), 'the row at 160,000 is above floor((lo+hi)/2) = 150,000; the row at 140,000 is not');
  assert.equal(mc.predict(null, [r]), null);
  assert.equal(mc.predict(mc.emptyCard(NOVEL, ctxOf()), [r]), null);
});

test('a stale validated card is re-validated by an agreeing interval and then fresh again; a version change alone never changes prices', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  const later = { now: T0 + 40 * 86400000, ccVersion: '2.1.340' };
  assert.equal(mc.effective(cards.get(NOVEL), later), 'stale');
  const r = mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 4)]), { ...ctxOf(), ...later, now: later.now });
  const c = cards.get(NOVEL);
  assert.equal(c.card.status, 'validated');
  assert.equal(c.card.ccVersion, '2.1.340');
  assert.equal(c.card.validatedAt, later.now);
  assert.equal(mc.effective(c, later), 'fresh');
  assert.equal(r.changed, true, 'stale -> fresh changes what a decision reads');
});

test('a fresh learned card keeps being checked: a uniform change of a one-key interval is refitted (the learned key is the subject)', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  assert.equal(mc.effective(cards.get(NOVEL), { now: T0 + 1000, ccVersion: VER }), 'fresh');
  for (let i = 0; i < 3; i++) mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 2 - i)], { mult: 1.25 }), ctxOf());
  assert.ok(near(cards.get(NOVEL).card.in, 2.5, 1e-9));
});

test('the events carry numbers and words only (I7) and the card holds no path or text', () => {
  const cards = new Map();
  const evs = [];
  for (let i = 0; i < 6; i++) evs.push(...mc.addInterval(cards, interval(SONNET, [ladder('anthropic/' + NOVEL, i)]), ctxOf()).events);
  assert.ok(evs.length >= 2);
  for (const e of evs) for (const [k, v] of Object.entries(e)) assert.ok(typeof v === 'number' || /^[A-Za-z0-9._-]+$/.test(String(v)), `${k}=${v}`);
  assert.ok(cards.has(NOVEL), 'keyed on the normalised id');
  const text = mc.serializeCard(cards.get(NOVEL));
  assert.ok(!/\/home|\/tmp|\\\\/.test(text.replace('anthropic/claude-newmodel-1', '')));
});

// ---- fix round 1 (review F1): a step is checked against the flat card before a miss counts ----
// The reviewer's step.mjs probe: one row per interval at prompt `pr` (90% read), Sonnet 5.5 list prices, an unknown key.
const probeRun = (seq, { stepAt = Infinity, f = 1, fast = [] } = {}) => {
  const cards = new Map();
  const log = [];
  seq.forEach((pr, i) => {
    const cr = Math.round(pr * 0.9);
    const r = { key: NOVEL, in: 3, cw5: 0, cw1: pr - cr - 3, cr, out: 400 + i * 37, prompt: pr };
    const fac = (pr > stepAt ? f : 1) * (fast.includes(i) ? 6 : 1);
    const res = mc.addInterval(cards, { usd: fac * sum(SONNET, r) / 1e6, rows: [r], at: T0 + (i + 1) * 60000 }, ctxOf());
    log.push({ pr, kinds: kinds(res), card: cards.get(NOVEL) && cards.get(NOVEL).card && { ...cards.get(NOVEL).card }, step: cards.get(NOVEL) && cards.get(NOVEL).step });
  });
  return { cards, log, card: cards.get(NOVEL) };
};

test('F1a a true 5x step above 100k, learned with a wide bracket, never turns the price into a fifth: the card stays at the list price', () => {
  const { card, log } = probeRun([20000, 30000, 40000, 108000, 150000, 80000, 85000, 90000, 95000, 30000], { stepAt: 100000, f: 5 });
  assert.ok(log.some((l) => l.kinds.includes('step')), 'the step is learned first (the reviewer\'s sequence)');
  assert.equal(card.card.status, 'validated');
  assert.ok(near(card.card.in, 2, 1e-9) && near(card.card.cr, 0.1, 1e-9), `in ${card.card.in} cr ${card.card.cr}`);
  assert.ok(!log.some((l) => l.kinds.includes('refit')), 'no refit');
  assert.ok(!card.step || (near(card.step.factor, 5, 1e-6) && card.step.lo <= 100000 && 100000 < card.step.hi), `step ${JSON.stringify(card.step)}`);
});

test('F1a an interval inside the step bracket that agrees with the flat card raises the low end of the bracket to its prompt', () => {
  const { log } = probeRun([20000, 30000, 40000, 108000, 150000, 80000], { stepAt: 100000, f: 5 });
  const after = log[5].step;
  assert.ok(after && after.lo === 80000 && after.hi === 108000, `bracket ${JSON.stringify(after)}`);
});

test('F1b a uniform price change (fast mode) in a growing session: the fake step is dropped when the change ends, no refit to a sixth', () => {
  const { card, log } = probeRun([20000, 30000, 40000, 50000, 60000, 70000, 80000, 90000, 100000, 110000], { fast: [2, 3] });
  assert.equal(card.card.status, 'validated');
  assert.ok(near(card.card.in, 2, 1e-9) && near(card.card.cr, 0.1, 1e-9), `in ${card.card.in} cr ${card.card.cr}`);
  assert.equal(card.step, null, 'no fake step survives');
  assert.ok(!log.some((l) => l.kinds.includes('refit')), 'no refit');
});

// ---- fix round 1 (review F3, F13): the miss rules ----
// A validated card at SONNET, then misses at prompt sizes the card was fitted on (no step candidates).
const validatedCards = () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  return cards;
};
const missRun = (cards, mults) => mults.map((m, i) => mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, i % 3)], { mult: m }), ctxOf()));

test('F3 four DIFFERING dearer misses are contaminated intervals: still validated, no contest, no class change, no refit', () => {
  const cards = validatedCards();
  const cls = cards.get(NOVEL).class.value;
  const res = missRun(cards, [1.3, 1.9, 1.5, 2.4]);
  for (const r of res) assert.deepEqual(r.events, []);
  const c = cards.get(NOVEL);
  assert.equal(c.card.status, 'validated');
  assert.equal(c.class.value, cls);
  sameCard(c, SONNET);
  assert.equal(c.missRun, 4);
  // an agreeing interval clears the run
  mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 4)]), ctxOf());
  assert.equal(cards.get(NOVEL).missRun, 0);
});

test('F3 twelve differing dearer misses in a row with no agreeing interval between contest the card; eleven do not, and an agreeing interval restarts the count', () => {
  const mults = [1.3, 1.9, 1.5, 2.4, 1.2, 1.7, 2.1, 1.4, 1.8, 2.2, 1.6, 1.25];
  const cards = validatedCards();
  const res = missRun(cards, mults.slice(0, 11));
  for (const r of res) assert.deepEqual(r.events, []);
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  const last = missRun(cards, mults.slice(11))[0];
  assert.deepEqual(kinds(last), ['contested']);
  assert.equal(cards.get(NOVEL).card.status, 'contested');
  // agreement between two runs of eleven: never contested
  const again = validatedCards();
  missRun(again, mults.slice(0, 11));
  mc.addInterval(again, interval(SONNET, [ladder(NOVEL, 4)]), ctxOf());
  for (const r of missRun(again, mults.slice(0, 11))) assert.deepEqual(r.events, []);
  assert.equal(again.get(NOVEL).card.status, 'validated');
});

test('F3 three dearer misses and one CHEAPER one are a contest at the fourth', () => {
  const cards = validatedCards();
  const res = missRun(cards, [1.3, 1.9, 1.5, 0.6]);
  assert.deepEqual(res.slice(0, 3).map((r) => kinds(r)), [[], [], []]);
  assert.deepEqual(kinds(res[3]), ['contested']);
  assert.equal(cards.get(NOVEL).card.status, 'contested');
});

test('F13 three dearer misses of DIFFERENT relative size are no refit even when one price card explains all three (the agreement gate decides)', () => {
  const cards = validatedCards();
  // only the read price doubled: every interval is dearer, by a share that depends on its read share
  const readsUp = { ...SONNET, cr: 0.2 };
  const res = [0, 1, 2].map((i) => mc.addInterval(cards, interval(readsUp, [ladder(NOVEL, i)]), ctxOf()));
  for (const r of res) assert.deepEqual(r.events, []);
  const c = cards.get(NOVEL);
  assert.equal(c.card.status, 'validated');
  sameCard(c, SONNET);
  assert.equal(c.misses.length, 3);
  const rels = c.misses.map((x) => x.rel);
  assert.ok(Math.max(...rels) - Math.min(...rels) > 1e-4);
});

// ---- fix round 2 (confirm review F1b, F1c, F5b, F8b) ----
test('F1b requests between the true threshold and the middle of a wide bracket never refit the base price: the upper end of the bracket narrows too', () => {
  const seq = [20000, 40000, 60000, 95000, 140000, 160000, 101000, 105000, 110000, 130000, 170000, 40000, 50000, 60000];
  const { card, log } = probeRun(seq, { stepAt: 100000, f: 5 });
  assert.ok(log.some((l) => l.kinds.includes('step')), 'the step is learned first (the reviewer\'s sequence)');
  assert.ok(!log.some((l) => l.kinds.includes('refit')), 'no refit');
  assert.ok(near(card.card.in, 2, 1e-9) && near(card.card.cr, 0.1, 1e-9), `in ${card.card.in} cr ${card.card.cr}`);
  assert.ok(card.step && near(card.step.factor, 5, 1e-6) && card.step.lo <= 100000 && 100000 < card.step.hi, `step ${JSON.stringify(card.step)}`);
});

test('F1b the same after the lower end was narrowed first (bracket 95000..108000, then requests at 100.5k, 101k, 101.2k)', () => {
  const seq = [20000, 30000, 40000, 108000, 150000, 80000, 85000, 90000, 95000, 100500, 101000, 101200, 30000, 160000];
  const { card, log } = probeRun(seq, { stepAt: 100000, f: 5 });
  assert.ok(!log.some((l) => l.kinds.includes('refit')), 'no refit');
  assert.ok(near(card.card.in, 2, 1e-9) && near(card.card.cr, 0.1, 1e-9), `in ${card.card.in} cr ${card.card.cr}`);
  assert.ok(card.step && card.step.lo <= 100000 && 100000 < card.step.hi, `step ${JSON.stringify(card.step)}`);
});

test('F1c a real step plus a uniform 1.1x rise keeps the step and gives base x 1.1', () => {
  const cards = new Map();
  feed(cards, SONNET, NOVEL, 3);
  const stepRows = (above) => [row(NOVEL, { cr: above - 6000, cw1: 5000, in: 1000 }), row(NOVEL, { cr: 90000, cw1: 100, in: 10 })];
  const st = { step: { at: 150000, f: 3 } };
  mc.addInterval(cards, interval(SONNET, stepRows(180000), st), ctxOf());
  mc.addInterval(cards, interval(SONNET, stepRows(164000), st), ctxOf());
  assert.ok(cards.get(NOVEL).step, 'the step is learned');
  const e = [];
  for (let i = 0; i < 3; i++) e.push(mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, 2 - i)], { mult: 1.1 }), ctxOf()));
  assert.deepEqual(kinds(e[2]), ['refit']);
  const c = cards.get(NOVEL);
  sameCard(c, { in: 2.2, w5: 2.75, w1: 4.4, cr: 0.11, out: 11 }, 1e-9);
  assert.ok(c.step && near(c.step.factor, 3, 1e-6), 'the step survives the refit');
});

test('F5b cardFacts gives a class only for a fresh or stale card: not from a provisional, contested or cc-default card file that carries one', () => {
  const mk = (over) => {
    const c = mc.emptyCard(NOVEL, ctxOf());
    c.card = { ...SONNET, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 0, inferred: [], validatedAt: T0, ccVersion: VER, fitMaxPrompt: 1000, ...over };
    c.class = { value: 'r05', readShare: 0.05, at: T0 };
    return c;
  };
  assert.equal(mc.cardFacts(mk({})).class, 'r05');
  assert.equal(mc.cardFacts(mk({ ccVersion: '2.0.1' })).class, 'r05', 'stale still speaks');
  for (const over of [{ status: 'provisional', validatedAt: null, n: 2 }, { status: 'contested' }, { source: 'cc-default' }]) assert.equal(mc.cardFacts(mk(over)).class, null, JSON.stringify(over));
  const noCard = mc.emptyCard(NOVEL, ctxOf());
  noCard.class = { value: 'r05', readShare: 0.05, at: T0 };
  assert.equal(mc.cardFacts(noCard).class, null);
});

test('F8b every seedWindow call site in lib/, hooks/ and scripts/ passes four arguments (the shipped table), or the shipped fallback is silently lost', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const files = [];
  for (const d of ['lib', 'hooks', 'scripts']) {
    const dir = path.join(root, d);
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (/\.mjs$/.test(f)) files.push(path.join(dir, f));
  }
  let calls = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8').replace(/\/\/.*$/gm, '');
    for (const m of src.matchAll(/\bseedWindow\s*\(/g)) {
      if (/export function seedWindow\s*$/.test(src.slice(0, m.index + 'seedWindow'.length))) continue;
      calls += 1;
      let depth = 1;
      let args = 1;
      let i = m.index + m[0].length;
      for (; i < src.length && depth > 0; i++) {
        const ch = src[i];
        if ('([{'.includes(ch)) depth += 1;
        else if (')]}'.includes(ch)) depth -= 1;
        else if (ch === ',' && depth === 1) args += 1;
      }
      assert.ok(args >= 4, `${path.basename(f)}: a seedWindow call passes ${args} argument(s)`);
    }
  }
  assert.ok(calls >= 0);
  assert.ok(files.length > 10, 'the scan saw the source files');
});

// ---------------------------------------------------------------- live-check fixes (L4)

test('FF L4a a provisional card that becomes validated on the refit path says `validated` too; a validated card that is refitted does not repeat it', () => {
  const cards = new Map();
  for (const i of [0, 3]) mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, i)]), ctxOf());
  assert.equal(cards.get(NOVEL).card.status, 'provisional');
  const e = [];
  for (const i of [1, 2, 0]) e.push(mc.addInterval(cards, interval(SONNET, [ladder(NOVEL, i)], { mult: 1.1 }), ctxOf()));
  assert.deepEqual(kinds(e[2]), ['refit', 'validated']);
  assert.equal(e[2].events[1].n, cards.get(NOVEL).card.n);
  assert.equal(cards.get(NOVEL).card.status, 'validated');
  // refit of a card that was validated already: only `refit`
  const v = new Map();
  feed(v, SONNET, NOVEL, 3);
  const f = [];
  for (const i of [2, 1, 0]) f.push(mc.addInterval(v, interval(SONNET, [ladder(NOVEL, i)], { mult: 1.1 }), ctxOf()));
  assert.deepEqual(kinds(f[2]), ['refit']);
});

test('FF L4c a known model\'s seed-miss intervals leave `pending` when the seed is confirmed', () => {
  const key = 'claude-haiku-5-5';
  const cheaper = { in: 0.05, w5: 0.0625, w1: 0.1, cr: 0.005, out: 0.25 };
  const cards = new Map();
  const r1 = mc.addInterval(cards, interval(cheaper, [ladder(key, 0)]), ctxOf({ table: SEEDS }));
  assert.deepEqual(kinds(r1), ['seed-miss']);
  assert.equal(cards.get(key).pending.length, 1, 'the missed interval waits for a fit');
  const r2 = mc.addInterval(cards, interval(HAIKU, [row(key, { cr: 60000 })]), ctxOf({ table: SEEDS }));
  assert.deepEqual(kinds(r2), ['seed-confirmed']);
  assert.deepEqual(cards.get(key).pending, [], 'the seed is right: the missed interval is no history');
  assert.equal(cards.get(key).card, null);
});

test('FF L4d the `learned` event of a provisional card reports class null; the class comes with `validated`', () => {
  const cards = new Map();
  const r = feed(cards, SONNET, NOVEL, 3);
  assert.equal(r[1].events[0].kind, 'learned');
  assert.equal(r[1].events[0].class, null);
  assert.equal(r[2].events[0].kind, 'validated');
  assert.equal(cards.get(NOVEL).class.value, 'r05');
  // a first fit from three intervals at once (one contaminated): validated at once, so the class is there
  const three = new Map();
  mc.addInterval(three, interval(SONNET, [ladder(NOVEL, 0)]), ctxOf());
  mc.addInterval(three, interval(SONNET, [ladder(NOVEL, 2)], { add: 0.004 }), ctxOf());
  const g = mc.addInterval(three, interval(SONNET, [ladder(NOVEL, 4)]), ctxOf());
  const l = g.events.find((x) => x.kind === 'learned');
  if (l) assert.equal(l.class, l.n >= 3 ? 'r05' : null);
});
