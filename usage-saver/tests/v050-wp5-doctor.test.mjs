// 0.5.0 WP5 round 6a (WP5-PLAN section 4 row 12, section 6 "Round 6a"; invariants I7, I8): the doctor's "models seen" row shows
// the learned model cards: per key class and where it came from, price source and status, what Claude Code knows of the model,
// the observed window / firing point / offset, the stub verdict per version, the ids it was answered as. `warn` for a seed
// miss, a contested card, a learned class that differs from the seed's; the old texts stay for keys without a card.
// FF = fails first on the pre-round tree; REG = regression pin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as doctor from '../scripts/doctor.mjs';
import * as mc from '../lib/modelcard.mjs';
import { tmpDir, rm, write } from './helpers.mjs';

const NOW = Date.now();
const CCV = '2.1.330';
const NEWK = 'claude-newmodel-1';
const R05 = { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 };
const R10 = { in: 5, w5: 6.25, w1: 10, cr: 0.5, out: 25 };

// A card as the learner leaves it (validated unless said otherwise).
function card(raw, prices, over = {}) {
  const c = mc.emptyCard(raw, { now: NOW, ccVersion: CCV });
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: [], validatedAt: NOW, ccVersion: CCV, fitMaxPrompt: 40000, ...(over.card || {}) };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: NOW };
  c.window = { tokens: 1000000, at: NOW, from: 'session' };
  c.threshold = { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: NOW, ccVersion: CCV };
  c.ccKnows = { window: true, price: true, label: true };
  const { card: _drop, ...rest } = over;
  return Object.assign(c, rest);
}

// A data folder holding the given cards and heartbeats of the given models; returns the row of "models seen".
function rowFor({ cards = [], seen = [], cfgObj = null }) {
  const base = tmpDir('ms-wp5-doctor-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
    seen.forEach((model, i) => write(path.join(data, 'state', `mod-pid-${4000 + i}.json`), JSON.stringify({ heartbeat: 1, pid: String(4000 + i), session: `sess-${i}`, atMs: NOW - 3600000, modVersion: '0.5.0', model })));
    for (const c of cards) write(path.join(data, 'models', mc.cardFileName(c.key)), mc.serializeCard(c));
    const d = doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home', ...(cfgObj ? { USAGE_SAVER_CONFIG: JSON.stringify(cfgObj) } : {}) }, settings: [], selftest: false });
    return d.rows.find((r) => r.check === 'models seen');
  } finally {
    rm(base);
  }
}

test('FF a learned key prints its class and source, price source and status, n, read share, window, threshold and offset', () => {
  const r = rowFor({ seen: ['claude-sonnet-5-5'], cards: [card(NEWK, R05)] });
  assert.ok(r, 'the row exists');
  assert.equal(r.level, 'ok', r.detail);
  assert.match(r.detail, /claude-newmodel-1: class r05 \(learned, validated, n 5, tied fit\), read share 0\.05, window 1000000, threshold 967000/);
  assert.match(r.detail, /threshold 967000; price learned; offset 33000; Claude Code priced it/);
  assert.equal((r.detail.match(/class r05/g) || []).length, 1, 'F8: the class is printed once');
  assert.match(r.detail, /claude-sonnet-5-5 \(1 session\): every one is in the stub gate/);
});

test('FF a key with cards and no session of its own is listed (keys: the seen models plus the card files); a card-only folder gives the row too', () => {
  const r = rowFor({ cards: [card(NEWK, R05)] });
  assert.ok(r);
  assert.match(r.detail, /no model seen in the recent sessions.*model cards: claude-newmodel-1: class r05/);
});

test('FF a learned key has a price: it is not "without a price", but it is outside the stub gate', () => {
  const r = rowFor({ seen: [NEWK], cards: [card(NEWK, R05)] });
  assert.equal(r.level, 'note');
  assert.match(r.detail, /outside the stub gate: claude-newmodel-1 \(1 session\)/);
  assert.doesNotMatch(r.detail, /without a price/);
  assert.doesNotMatch(r.fix || '', /prices:/);
});

test('FF unknown-model and cc-default keys say so, in words; their price is not used', () => {
  const cc = card(NEWK, R05, { card: { source: 'cc-default', status: 'provisional' }, ccKnows: { window: false, price: false, label: false }, class: null });
  const r = rowFor({ seen: [NEWK], cards: [cc] });
  assert.equal(r.level, 'note');
  assert.match(r.detail, /claude-newmodel-1: priced by Claude Code at another model's rates \(not used\)/);
  assert.match(r.detail, /Claude Code does not know this model \(unknown-model\)/);
  assert.match(r.detail, /Claude Code has no label for it/);
  assert.match(r.detail, /Claude Code priced it at another model's rates \(hasUnknownPrice\)/);
  assert.match(r.detail, /class unknown \(unknown-model\); price none/);
  assert.match(r.fix, /prices: /, 'a key with no usable price still gets the fix for it');
  assert.doesNotMatch(r.detail, /without a price:/, 'the card line is the text of a key with a card');
});

test('FF a key whose card is not learned yet says so', () => {
  const none = card(NEWK, R05);
  none.card = null;
  const r = rowFor({ seen: [NEWK], cards: [none] });
  assert.match(r.detail, /claude-newmodel-1: price not learned yet, window 1000000, threshold 967000/);
});

test('FF a seed miss is a warn: a known model with a shipped price whose learned card was fitted because the seed did not predict Claude Code\'s figure', () => {
  const miss = card('claude-opus-5-5', R05, { card: { status: 'provisional' } });
  const r = rowFor({ seen: ['claude-opus-5-5'], cards: [miss] });
  assert.equal(r.level, 'warn');
  assert.match(r.detail, /claude-opus-5-5: seed miss \(the shipped price does not predict Claude Code's own figure/);
  // the same card with the seed confirmed for a version is no miss
  const ok = card('claude-opus-5-5', R05, { seedOk: { [CCV]: NOW } });
  ok.card = null;
  const r2 = rowFor({ seen: ['claude-opus-5-5'], cards: [ok] });
  assert.notEqual(r2.level, 'warn', r2.detail);
  assert.doesNotMatch(r2.detail, /seed miss/);
});

test('FF a contested card is a warn', () => {
  const r = rowFor({ seen: [NEWK], cards: [card(NEWK, R05, { card: { status: 'contested' } })] });
  assert.equal(r.level, 'warn');
  assert.match(r.detail, /claude-newmodel-1: the learned card is contested/);
});

test('FF a learned class that differs from the seed class is a warn naming both', () => {
  // Haiku 5.5 is r10 in the seed (read share 0.1); a validated card says r05 (read share 0.05)
  const r = rowFor({ seen: ['claude-haiku-5-5'], cards: [card('claude-haiku-5-5', { in: 1, w5: 1.25, w1: 2, cr: 0.05, out: 5 }, { seedOk: { [CCV]: NOW } })] });
  assert.equal(r.level, 'warn');
  assert.match(r.detail, /claude-haiku-5-5: the learned class r05 differs from the seed's class r10/);
  // a card that agrees with the seed class is no warning
  const same = rowFor({ seen: ['claude-haiku-5-5'], cards: [card('claude-haiku-5-5', R10, { seedOk: { [CCV]: NOW } })] });
  assert.notEqual(same.level, 'warn', same.detail);
});

test('FF the stub verdicts per Claude Code version and the ids a key was answered as are printed (clipped ids, words)', () => {
  const c = card(NEWK, R05, { stub: { '2.1.330': { verdict: 'failed', at: NOW, check: 'next-request-cache' } }, answeredAs: ['claude-newmodel-2'] });
  const r = rowFor({ seen: [NEWK], cards: [c] });
  assert.match(r.detail, /stub 2\.1\.330 failed/);
  assert.match(r.detail, /answered as claude-newmodel-2: Claude Code priced claude-newmodel-1; the bill may differ/);
});

test('FF the user\'s own price entry is "price user" and a user class stays the user\'s: no learned-class warning', () => {
  const cfgObj = { version: 2, models: { [NEWK]: { class: 'r10' } }, stats: { pricesPerMTok: { [NEWK]: { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 } } } };
  const r = rowFor({ seen: [NEWK], cards: [card(NEWK, R05)], cfgObj });
  assert.match(r.detail, /class r10 \(user\); price user/);
  assert.doesNotMatch(r.detail, /differs from the seed/);
});

test('REG a key with no card keeps the old texts (stub gate, no price); no model seen and no card: no row; I7: a corrupt card file prints nothing of its text', () => {
  const SECRET = 'SECRET-CARD-TEXT';
  const base = tmpDir('ms-wp5-doctor-reg-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
    const run = () => doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home' }, settings: [], selftest: false }).rows.find((r) => r.check === 'models seen');
    assert.equal(run(), undefined);
    write(path.join(data, 'models', mc.cardFileName(NEWK)), `{"key": "${SECRET}", "card": `);
    assert.equal(run(), undefined, 'a corrupt card is no card');
    write(path.join(data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 'sess-a', atMs: NOW - 3600000, modVersion: '0.5.0', model: NEWK }));
    const r = run();
    assert.equal(r.level, 'note');
    assert.equal(r.detail, 'in the recent sessions of this data folder: outside the stub gate: claude-newmodel-1 (1 session): these models get normal compaction (the native summary; no stub answer, cold cut or re-stub); without a price: claude-newmodel-1 (1 session): no keep-alive (price-unknown) and left out of the dollar figures of stats. Report only: nothing was changed');
    assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET));
  } finally {
    rm(base);
  }
});

test('FF cardsOf reads the valid cards of a data folder and skips the rest', () => {
  const base = tmpDir('ms-wp5-doctor-cards-');
  try {
    const good = card(NEWK, R05);
    write(path.join(base, 'models', mc.cardFileName(NEWK)), mc.serializeCard(good));
    write(path.join(base, 'models', '0000000000000000.json'), mc.serializeCard(card('claude-misnamed-1', R05)));
    write(path.join(base, 'models', 'notes.txt'), 'x');
    assert.deepEqual(doctor.cardsOf(base).map((c) => c.key), [NEWK]);
    assert.deepEqual(doctor.cardsOf(path.join(base, 'absent')), []);
  } finally {
    rm(base);
  }
});
