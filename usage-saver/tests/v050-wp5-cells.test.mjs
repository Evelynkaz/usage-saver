// 0.5.0 WP5 round 6b (WP5-PLAN section 11, the accept table; spec section 5 accept): `profile cell --model <id>` for each
// kind of model id, with an empty data folder (A: first sight) and with fixture cards (B: learned), STANDARD and STRONG.
// After the cell it prints four lines: what is known about the model (key, family, class and where it came from, window),
// the card (what Claude Code was seen to know), the price per MTok with its source, and the gates (stub answer,
// keep-alive, session window). The STRONG window is read from the resolved knob, never a literal.
// FF = fails first on the pre-round tree; REG = passes before and after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mc from '../lib/modelcard.mjs';
import { ROOT, tmpDir, rm, write, isolatedEnv } from './helpers.mjs';

const PROFILE = path.join(ROOT, 'scripts', 'profile.mjs');
const NOW = Date.now();
const NEWM = 'claude-newmodel-1';
const SON6 = 'claude-sonnet-6';
const APPKEY = 'a1b2c3d4e5f6';
const APPARN = `arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/${APPKEY}`;

// A validated card as the learner leaves it (prices per MTok: in, 5m write, 1h write, cache read, output).
function card(key, p, over = {}) {
  const c = mc.emptyCard(key, { now: NOW, ccVersion: '2.1.330' });
  c.card = { in: p[0], w5: p[1], w1: p[2], cr: p[3], out: p[4], fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: NOW, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  c.class = { value: mc.classOf(p[3] / p[0]), readShare: p[3] / p[0], at: NOW };
  c.ccKnows = { window: true, price: true, label: true };
  return Object.assign(c, over);
}
const FIXTURE_CARDS = [
  card(NEWM, [2, 2.5, 4, 0.1, 10], { window: { tokens: 1000000, at: NOW, from: 'session' }, threshold: { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: NOW, ccVersion: '2.1.330' } }),
  // Claude Code priced it at another model's rates: its estimate is not used, no class, no price
  Object.assign(card(SON6, [3, 3.75, 6, 0.3, 15]), { ccKnows: { window: false, price: null, label: false } }),
  card(APPKEY, [3, 3.75, 6, 0.3, 15]),
];
FIXTURE_CARDS[1].card.source = 'cc-default';

// Runs `profile cell` and parses the cell and the four new lines.
function run(raw, { cards = false, profile = 'standard', config = null, env = {}, args = [] } = {}) {
  const base = tmpDir('ms-wp5-cells-');
  const data = path.join(base, 'data');
  try {
    if (cards) for (const c of FIXTURE_CARDS) write(path.join(data, 'models', mc.cardFileName(c.key)), mc.serializeCard(c));
    if (config) write(path.join(data, 'config.json'), JSON.stringify(config));
    const r = spawnSync(process.execPath, [PROFILE, '--data', data, 'cell', '--model', raw, '--kind', 'main-interactive', ...args], { encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_PROFILE: profile, ...env }), timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    return parse(r.stdout);
  } finally {
    rm(base);
  }
}
function parse(text) {
  const line = (re) => text.split('\n').find((l) => re.test(l));
  const m = /^model: (\S+) \((.+?)\) · family (\S+) · class (\S+) \((.+?)\) · window (unknown|(\d+) \((observed|seed)\))$/.exec(line(/^model: /) || '');
  const c = /^card: (.+?) · Claude Code: (.+?) · compaction at (\S+)$/.exec(line(/^card: /) || '');
  const g = /^gates: stub answer (.+?); keep-alive (.+?); session window (.+)$/.exec(line(/^gates: /) || '');
  const pl = line(/^price/) || '';
  const pm = /^price per MTok: input (\S+), 5m write (\S+), 1h write (\S+), cache read (\S+), output ([\d.]+)(?:; above (\d+) prompt tokens: input (\S+), 5m write (\S+), 1h write (\S+), cache read (\S+), output ([\d.]+))? \((user|learned|seed)\)$/.exec(pl);
  assert.ok(m && c && g && (pm || /^price: /.test(pl)), `the four lines\n${text}`);
  const knob = (name) => (new RegExp(`^\\s+${name.replace('.', '\\.')}\\s+(\\S+)`, 'm').exec(text) || [])[1];
  return {
    text,
    key: m[1], from: m[2], family: m[3], cls: m[4], clsFrom: m[5], window: m[7] ? Number(m[7]) : null, windowFrom: m[8] || null,
    card: c[1], knows: c[2], threshold: c[3],
    price: pm ? { base: pm.slice(1, 6).map(Number), above: pm[6] ? Number(pm[6]) : null, long: pm[6] ? pm.slice(7, 12).map(Number) : null, src: pm[12] } : pl,
    stub: g[1], keep: g[2], sessionWindow: g[3], level: knob('rules.level'), knobWindow: knob('window.tokens'),
  };
}
const SEED = { haiku55: [0.1, 0.125, 0.2, 0.01, 0.5], sonnet55: [2, 2.5, 4, 0.1, 10], opus55: [4, 5, 8, 0.2, 20], fable: [8, 10, 16, 0.2, 40], opus4: [5, 6.25, 10, 0.5, 25], sonnet45: [3, 3.75, 6, 0.3, 15], haiku45: [1, 1.25, 2, 0.1, 5] };
const strongN = (r) => Number(/^(\d+)/.exec(r.sessionWindow)[1]);

// ---------------------------------------------------------------- the table: ids the tables know (A = first sight; B = fixture cards)

// [raw, key, from, family, class, text STANDARD, text STRONG, price, stub, window (seed), STRONG knob window]
const KNOWN = [
  ['claude-haiku-5-5', 'claude-haiku-5-5', 'seed', 'haiku', 'r10', 'lite', 'full', SEED.haiku55, 'probed', 1000000, '333000'],
  ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'seed', 'sonnet', 'r05', 'lite', 'full', SEED.sonnet55, 'probed', 1000000, '433000'],
  ['claude-opus-5-5', 'claude-opus-5-5', 'seed', 'opus', 'r05', 'lite', 'full', SEED.opus55, 'probed', 1000000, '433000'],
  ['claude-fable-5-2', 'claude-fable-5-2', 'seed', 'fable', 'r025', 'full', 'full', SEED.fable, 'probed', 1000000, '433000'],
  ['claude-mythos-5-2', 'claude-mythos-5-2', 'seed', 'mythos', 'r025', 'full', 'full', SEED.fable, 'probed', 1000000, '433000'],
  // the first-party aliases name the newest seed id of their family
  ['sonnet', 'claude-sonnet-5-5', 'alias sonnet', 'sonnet', 'r05', 'lite', 'full', SEED.sonnet55, 'probed', 1000000, '433000'],
  ['haiku', 'claude-haiku-5-5', 'alias haiku', 'haiku', 'r10', 'lite', 'full', SEED.haiku55, 'probed', 1000000, '333000'],
  ['opus', 'claude-opus-5-5', 'alias opus', 'opus', 'r05', 'lite', 'full', SEED.opus55, 'probed', 1000000, '433000'],
  ['fable', 'claude-fable-5-2', 'alias fable', 'fable', 'r025', 'full', 'full', SEED.fable, 'probed', 1000000, '433000'],
  ['best', 'claude-opus-5-5', 'alias best', 'opus', 'r05', 'lite', 'full', SEED.opus55, 'probed', 1000000, '433000'],
  ['default', 'claude-opus-5-5', 'alias default', 'opus', 'r05', 'lite', 'full', SEED.opus55, 'probed', 1000000, '433000'],
  ['opusplan', 'claude-sonnet-5-5', 'alias opusplan', 'sonnet', 'r05', 'lite', 'full', SEED.sonnet55, 'probed', 1000000, '433000'],
  ['sonnet[1m]', 'claude-sonnet-5-5', 'alias sonnet[1m]', 'sonnet', 'r05', 'lite', 'full', SEED.sonnet55, 'probed', 1000000, '433000'],
  // a 1M flag on a 200K model: the window is the 1M one; a dated id, a gateway spelling, a cloud id: their key is the plain id
  ['claude-opus-4-6[1m]', 'claude-opus-4-6', 'spelling of claude-opus-4-6[1m]', 'opus', 'r10', 'lite', 'full', SEED.opus4, 'not probed: native summary only', 1000000, '333000'],
  ['claude-opus-4-6', 'claude-opus-4-6', 'seed', 'opus', 'r10', 'lite', 'full', SEED.opus4, 'not probed: native summary only', 200000, '333000'],
  ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'spelling of claude-haiku-4-5-20251001', 'haiku', 'r10', 'lite', 'full', SEED.haiku45, 'not probed: native summary only', 200000, '333000'],
  ['anthropic/claude-opus-4-8', 'claude-opus-4-8', 'spelling of anthropic/claude-opus-4-8', 'opus', 'r10', 'lite', 'full', SEED.opus4, 'probed', 1000000, '333000'],
  ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5', 'spelling of us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'sonnet', 'r10', 'lite', 'full', SEED.sonnet45, 'not probed: native summary only', 200000, '333000'],
  ['arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5', 'spelling of an ARN', 'sonnet', 'r10', 'lite', 'full', SEED.sonnet45, 'not probed: native summary only', 200000, '333000'],
  ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5', 'spelling of an ARN', 'sonnet', 'r10', 'lite', 'full', SEED.sonnet45, 'not probed: native summary only', 200000, '333000'],
  // an id that only CONTAINS a shipped id: the seed lookup finds the entry (class, price, window), the gates do not (exact ids only)
  ['my-claude-opus-5-5-deploy', 'my-claude-opus-5-5-deploy', 'contains claude-opus-5-5 (seed lookup only)', 'opus', 'r05', 'lite', 'full', SEED.opus55, 'not probed: native summary only', 1000000, '433000'],
];

test('FF accept table, ids the tables know: key and where it came from, class from the table, window (seed), price (seed), stub answer, keep-alive, STRONG window from the resolved knob; STANDARD and STRONG', () => {
  const hLong = { above: 100000, long: [0.5, 0.625, 1, 0.05, 2.5] };
  for (const [raw, key, from, family, cls, std, strong, price, stub, win, knobWin] of KNOWN) {
    const a = run(raw, { profile: 'standard' });
    const s = run(raw, { profile: 'strong' });
    const why = `${raw} -> ${key}`;
    assert.equal(a.key, key, why);
    assert.equal(a.from, from, why);
    assert.equal(a.family, family, why);
    assert.deepEqual([a.cls, a.clsFrom], [cls, 'table'], why);
    assert.deepEqual([a.window, a.windowFrom], [win, 'seed'], why);
    assert.deepEqual(a.price.base, price, why);
    assert.equal(a.price.src, 'seed', why);
    if (key === 'claude-haiku-5-5') assert.deepEqual([a.price.above, a.price.long], [hLong.above, hLong.long], 'the long card');
    else assert.equal(a.price.above, null, why);
    assert.equal(a.card, 'none in this data folder', why);
    assert.equal(a.stub, stub, why);
    assert.equal(a.keep, 'priced (seed)', why);
    assert.equal(a.level, std, `${why}: STANDARD text`);
    assert.equal(s.level, strong, `${why}: STRONG text`);
    assert.equal(s.knobWindow, knobWin, `${why}: the STRONG knob`);
    assert.equal(strongN(s), Number(s.knobWindow), `${why}: the gates line gives the knob's window`);
    assert.equal(a.sessionWindow.startsWith('none: '), true, `${why}: STANDARD sets no window: ${a.sessionWindow}`);
  }
});

// ---------------------------------------------------------------- ids no table knows: first sight (A) and learned (B)

test('FF accept table, ids nobody knows: unknown class, "not learned yet", the price-page bound once Claude Code prices it, native summary only, STRONG base window; with fixture cards: the learned class and price, or none', () => {
  // claude-newmodel-1: A unknown; B a validated tied card in 2 / cr 0.1 (read share 0.05): r05, learned prices 2 / 2.5 / 4 / 0.1 / 10
  let a = run(NEWM);
  assert.deepEqual([a.key, a.from, a.family, a.cls, a.clsFrom, a.window], [NEWM, 'not in the models table', 'unknown', 'unknown', 'not learned yet', null]);
  assert.equal(a.price, 'price: not learned yet');
  assert.equal(a.keep, 'price-page bound once Claude Code prices it');
  assert.equal(a.stub, 'not probed: native summary only');
  assert.deepEqual([a.card, a.knows, a.threshold], ['none in this data folder', 'not observed', 'unknown']);
  assert.equal(a.level, 'lite');
  let s = run(NEWM, { profile: 'strong' });
  assert.equal(s.level, 'lite', 'STRONG: an unknown class waits for its prices: the short text');
  assert.equal(s.knobWindow, '433000');
  assert.equal(strongN(s), 433000);
  const b = run(NEWM, { cards: true });
  assert.deepEqual([b.cls, b.clsFrom, b.family], ['r05', 'learned', 'unknown']);
  assert.deepEqual(b.price, { base: [2, 2.5, 4, 0.1, 10], above: null, long: null, src: 'learned' });
  assert.equal(b.keep, 'priced (learned)');
  assert.match(b.card, /^validated cc-cost card from 5 intervals on Claude Code 2\.1\.330, read share 0\.05$/);
  assert.deepEqual([b.knows, b.threshold, b.window, b.windowFrom], ['knows it', '967000', 1000000, 'observed']);
  assert.equal(b.stub, 'not probed: native summary only');
  const bs = run(NEWM, { cards: true, profile: 'strong' });
  assert.equal(bs.level, 'full', 'STRONG: a learned r05 class gets the full text');
  assert.equal(strongN(bs), Number(bs.knobWindow));
  assert.equal(bs.knobWindow, '433000');
  assert.equal(run(NEWM, { cards: true }).level, 'lite', 'STANDARD: r05 has no full text');

  // the application inference-profile ARN: its key is the last segment, not in the table; (B) a validated card in 3 / cr 0.3: r10
  a = run(APPARN);
  assert.deepEqual([a.key, a.from, a.cls, a.clsFrom], [APPKEY, 'spelling of an ARN', 'unknown', 'not learned yet']);
  assert.equal(a.family, 'unknown');
  assert.equal(a.price, 'price: not learned yet');
  assert.equal(a.keep, 'price-page bound once Claude Code prices it');
  s = run(APPARN, { profile: 'strong' });
  assert.deepEqual([s.level, s.knobWindow, strongN(s)], ['lite', '433000', 433000]);
  const ab = run(APPARN, { cards: true, profile: 'strong' });
  assert.deepEqual([ab.cls, ab.clsFrom, ab.level, ab.knobWindow, strongN(ab)], ['r10', 'learned', 'full', '333000', 333000]);
  assert.deepEqual(ab.price, { base: [3, 3.75, 6, 0.3, 15], above: null, long: null, src: 'learned' });
  assert.equal(ab.keep, 'priced (learned)');
  assert.equal(ab.stub, 'not probed: native summary only');
  assert.equal(JSON.stringify(ab).includes('123456789012'), false, 'I7: nothing of the ARN beyond its last segment');

  // claude-sonnet-6: a cc-default card (Claude Code did not know the model): no class, no price, no ping; never the learned numbers
  a = run(SON6);
  assert.deepEqual([a.cls, a.clsFrom, a.price, a.keep], ['unknown', 'not learned yet', 'price: not learned yet', 'price-page bound once Claude Code prices it']);
  const d = run(SON6, { cards: true, profile: 'strong' });
  assert.deepEqual([d.cls, d.clsFrom, d.level, d.knobWindow, strongN(d)], ['unknown', 'not learned yet', 'lite', '433000', 433000]);
  assert.equal(d.price, "price: Claude Code prices it at another model's rates (not used)");
  assert.equal(d.keep, 'no price: no ping');
  assert.match(d.card, /^validated cc-default card from 5 intervals on Claude Code 2\.1\.330, read share 0\.1$/);
  assert.equal(d.knows, 'unknown model');
  assert.equal(d.stub, 'not probed: native summary only');
  assert.doesNotMatch(d.text, /3\.75|15/, 'the cc-default numbers are not printed as a price');
});

test('FF F6: a cloud resource path (projects/<id>/locations/<region>/...) is named "spelling of a resource path": no project id, no region on the model line (I7)', () => {
  const raw = 'projects/acme-proj-4711/locations/europe-west4/publishers/anthropic/models/claude-opus-4-8';
  const r = run(raw);
  assert.equal(r.from, 'spelling of a resource path');
  assert.equal(r.key, 'claude-opus-4-8');
  assert.doesNotMatch(r.text, /acme-proj-4711|europe-west4|locations/, 'I7: nothing of the path beyond the model key');
  // an ARN keeps its own wording
  assert.equal(run(APPARN).from, 'spelling of an ARN');
});

test('FF accept table, agent teams (STRONG) on ids whose class is not known: the main cell\'s own window, never the teammate window', () => {
  for (const raw of [NEWM, SON6, APPARN]) {
    const t = run(raw, { profile: 'strong', args: ['--teams'] });
    assert.equal(t.knobWindow, '433000', raw);
    assert.equal(strongN(t), 433000, raw);
    assert.doesNotMatch(t.sessionWindow, /teammate window/, raw);
  }
  // a known class takes the teammate window of the long-agent classes (the knob of the teammate cell, not the main one)
  const known = run('claude-opus-5-5', { profile: 'strong', args: ['--teams'] });
  assert.ok(Number.isInteger(strongN(known)), known.sessionWindow);
});

// ---------------------------------------------------------------- provider routes, the user's entries, a learned class that is not the seed's

test('FF accept table, an alias on a provider route is not resolved (unknown), and says so; the user\'s own entries win over cards and seeds (I5)', () => {
  for (const extra of [{ CLAUDE_CODE_USE_BEDROCK: '1' }, { ANTHROPIC_BASE_URL: 'https://gateway.example.test' }]) {
    const a = run('sonnet', { env: extra });
    assert.deepEqual([a.key, a.from, a.cls, a.clsFrom, a.window], ['sonnet', 'not in the models table', 'unknown', 'not learned yet', null], JSON.stringify(extra));
    assert.equal(a.price, 'price: not learned yet');
    assert.equal(a.keep, 'price-page bound once Claude Code prices it');
    assert.equal(a.stub, 'not probed: native summary only');
    assert.equal(strongN(run('sonnet', { env: extra, profile: 'strong' })), 433000);
  }
  // the user's class and price for an invented id beat its card (r05 learned) and say "user"
  const mine = { version: 2, models: { [NEWM]: { class: 'r10' } }, stats: { pricesPerMTok: { [NEWM]: { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 } } } };
  const u = run(NEWM, { cards: true, config: mine, profile: 'strong' });
  assert.deepEqual([u.cls, u.clsFrom, u.level, u.knobWindow], ['r10', 'user', 'full', '333000']);
  assert.deepEqual(u.price, { base: [5, 6.25, 10, 0.5, 25], above: null, long: null, src: 'user' });
  assert.equal(u.keep, 'priced (user)');
  // without a card the user's entry alone still gives class and price
  const alone = run(NEWM, { config: mine });
  assert.deepEqual([alone.cls, alone.clsFrom, alone.price.src, alone.keep], ['r10', 'user', 'user', 'priced (user)']);
  // a user entry for a SHIPPED model overrides its seed class; its price stays the seed's (no price entry of the user's)
  const over = run('claude-fable-5-2', { config: { version: 2, models: { 'claude-fable-5-2': { family: 'fable', class: 'r10' } } } });
  assert.deepEqual([over.cls, over.clsFrom, over.price.src, over.window, over.windowFrom], ['r10', 'user', 'seed', 1000000, 'seed'], 'the shipped window stands in for the entry that has none');
  // the stub gate: the user's stubModelsExtra opts an unprobed id in
  const opt = run(NEWM, { config: { version: 2, compaction: { stubModelsExtra: [NEWM] } } });
  assert.equal(opt.stub, 'your stubModelsExtra');
});

test('FF a fresh learned class that is not the seed\'s: a fresh r10 card on a seed r025 model gives r10 (learned) and the price line says where it came from', () => {
  const odd = card('claude-fable-5-2', [8, 10, 16, 0.8, 40]);
  const base = tmpDir('ms-wp5-cells-odd-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'models', mc.cardFileName(odd.key)), mc.serializeCard(odd));
    const r = spawnSync(process.execPath, [PROFILE, '--data', data, 'cell', '--model', 'claude-fable-5-2', '--kind', 'main-interactive'], { encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_PROFILE: 'standard' }) });
    const p = parse(r.stdout);
    assert.deepEqual([p.cls, p.clsFrom, p.price.src, p.keep], ['r10', 'learned', 'learned', 'priced (learned)']);
    assert.deepEqual(p.price.base, [8, 10, 16, 0.8, 40]);
    assert.match(p.card, /^validated cc-cost card from 5 intervals on Claude Code 2\.1\.330, read share 0\.1$/);
    assert.equal(p.stub, 'probed', 'the probe is of the id, not of its class');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- the lines say nothing they should not (I7), and a failed stub verdict is named

test('FF I7 and the failed stub verdict: a card file with a failed stub verdict says "failed on <version>"; a corrupt card prints nothing of its text; the four lines hold no path', () => {
  const base = tmpDir('ms-wp5-cells-i7-');
  try {
    const data = path.join(base, 'data');
    const c = card(NEWM, [2, 2.5, 4, 0.1, 10]);
    c.stub = { '2.1.330': { verdict: 'failed', at: NOW, check: 'next-request-cache' } };
    write(path.join(data, 'models', mc.cardFileName(NEWM)), mc.serializeCard(c));
    const env = isolatedEnv(base, { USAGE_SAVER_PROFILE: 'standard' });
    const cfg = path.join(data, 'config.json');
    write(cfg, JSON.stringify({ version: 2, compaction: { stubModelsExtra: [NEWM] } }));
    const r = spawnSync(process.execPath, [PROFILE, '--data', data, 'cell', '--model', NEWM], { encoding: 'utf8', env });
    assert.equal(parse(r.stdout).stub, 'failed on 2.1.330');
    for (const l of r.stdout.split('\n').filter((x) => /^(model|card|price|gates)/.test(x))) assert.doesNotMatch(l, new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no path in the four lines');
    write(path.join(data, 'models', mc.cardFileName(NEWM)), '{"SECRET-CELL-TEXT":');
    const bad = spawnSync(process.execPath, [PROFILE, '--data', data, 'cell', '--model', NEWM], { encoding: 'utf8', env });
    assert.equal(parse(bad.stdout).card, 'none in this data folder');
    assert.ok(!bad.stdout.includes('SECRET-CELL-TEXT') && !bad.stderr.includes('SECRET-CELL-TEXT'));
  } finally {
    rm(base);
  }
});

test('FF I8: the cell block itself (the lines before the new ones) is what it was (`cell:` line, profile line, knob rows) and the four new lines follow it, in order', () => {
  const base = tmpDir('ms-wp5-cells-reg-');
  try {
    const r = spawnSync(process.execPath, [PROFILE, '--data', path.join(base, 'data'), 'cell', '--model', 'claude-opus-5-5', '--kind', 'main-interactive'], { encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_PROFILE: 'standard' }) });
    const lines = r.stdout.split('\n');
    assert.match(lines[0], /^cell: /);
    assert.match(lines[1], /^profile standard: active/);
    const first = lines.findIndex((l) => /^model: /.test(l));
    assert.ok(first > 3, 'the new lines come after the knob rows');
    assert.deepEqual(lines.slice(first).filter((l) => l !== '').map((l) => l.split(':')[0]), ['model', 'card', 'price per MTok', 'gates']);
  } finally {
    rm(base);
  }
});
