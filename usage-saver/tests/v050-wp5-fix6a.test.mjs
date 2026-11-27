// 0.5.0 WP5 fix round 6a (review F1, F2, F4, F5, F8, F11): no missing price shown as $0.0000, the engine
// estimate by segments, the doctor's seed miss and card line, the audit advice. FF = fails first on the pre-fix tree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as stats from '../scripts/stats.mjs';
import * as audit from '../scripts/audit.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as mc from '../lib/modelcard.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write } from './helpers.mjs';

const FX = path.join(ROOT, 'tests', 'fixtures', 'b5-synthetic');
const SID = 'b5000000-0000-4000-8000-000000000001';
const ENV = { CLAUDE_CONFIG_DIR: '', USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' };

// A copy of the b5 fixture with the Haiku model renamed to an id that has no price and no card, in every file.
function renamed(to) {
  const base = tmpDir('ms-f6a-');
  const walk = (from, dest) => {
    fs.mkdirSync(dest, { recursive: true });
    for (const n of fs.readdirSync(from)) {
      const s = path.join(from, n);
      const d = path.join(dest, n);
      if (fs.statSync(s).isDirectory()) walk(s, d);
      else fs.writeFileSync(d, fs.readFileSync(s, 'utf8').split('claude-haiku-5-5').join(to), 'utf8');
    }
  };
  walk(path.join(FX, 'transcript'), path.join(base, 'transcript'));
  walk(path.join(FX, 'data'), path.join(base, 'data'));
  fs.mkdirSync(path.join(base, 'no-config'), { recursive: true });
  return { base, main: path.join(base, 'transcript', `${SID}.jsonl`), data: path.join(base, 'data'), env: { ...ENV, CLAUDE_CONFIG_DIR: path.join(base, 'no-config') } };
}

test('FF F1 a model with no price: no $0.0000 on its rows of --levers, --by-cell, --by-model, nor on the compactions row', async () => {
  const NEW = 'claude-newmodel-1';
  const fx = renamed(NEW);
  try {
    const rep = await stats.buildReport({ transcript: fx.main, data: fx.data }, fx.env);
    assert.equal(rep.error, undefined, rep.error);
    const text = stats.formatReport(rep, { levers: true, byCell: true, byModel: true });
    const lines = text.split('\n');
    // the compactions table row of the unpriced compaction
    const comp = lines.find((l) => /^\s+unknown\s+1\s/.test(l));
    assert.ok(comp, 'the compactions row exists');
    assert.doesNotMatch(comp, /\$0\.0000/);
    assert.match(comp, /n\/a/);
    // per model: the row of the new model
    const model = lines.find((l) => l.startsWith(NEW));
    assert.ok(model, 'the per-model row exists');
    assert.doesNotMatch(model, /\$0\.0000/);
    // the levers tables: the rows of the agent on the new model (atm) and of the model
    const rows = lines.filter((l) => /^(atm|claude-newmodel-1)\s+(rules|diet|spill|fold|outline|guard|switches)/.test(l) || (/^haiku\s/.test(l) && /\brules\b/.test(l)));
    assert.ok(rows.length >= 2, `lever rows found: ${rows.length}`);
    const rules = rows.filter((l) => /\brules\b/.test(l));
    assert.ok(rules.length >= 2);
    for (const l of rows) assert.doesNotMatch(l, /\$0\.0000/, l);
    for (const l of rules) assert.match(l, /n\/a/);
    // the by-cell row of the Haiku family
    const cell = lines.find((l) => /^haiku\s/.test(l) && /teammate/.test(l) && !/\brules\b/.test(l));
    if (cell) assert.doesNotMatch(cell, /\$0\.0000/, cell);
    // the report's own numbers: the unpriced lever net is null, not 0
    const m = rep.byModel.find((x) => x.model === NEW);
    assert.equal(m.leverNet, null);
    for (const c of rep.byCell) if (c.unpriced === c.requests && c.requests > 0) assert.equal(c.leverNet, null);
  } finally {
    rm(fx.base);
  }
});

test('FF F1 a lever row that is partly unpriced shows its priced figure and says how many events have no price; a fully unpriced row shows n/a', async () => {
  const lever = (o) => ({ lever: 'rules', events: 1, tokensAdded: 100, usdAdded: 0.01, tokensKeptOut: 0, usdSaved: 0, readBacks: 0, usdCounter: 0, usdNet: -0.01, unpriced: 0, ...o });
  const rep = await stats.buildReport({ transcript: path.join(FX, 'transcript', `${SID}.jsonl`), data: path.join(FX, 'data') }, { ...ENV, CLAUDE_CONFIG_DIR: path.join(FX, 'no-config') });
  rep.levers = { ...rep.levers, byAgent: [lever({ agent: 'partly', events: 3, unpriced: 1, usdAdded: 0.02, usdNet: -0.02 }), lever({ agent: 'none', events: 2, unpriced: 2, usdAdded: null, usdSaved: null, usdCounter: null, usdNet: null }), lever({ agent: 'whole' })], byCell: [], byModel: [] };
  const lines = stats.formatReport(rep, { levers: true }).split('\n');
  const row = (a) => lines.find((l) => l.startsWith(a + ' '));
  assert.match(row('partly'), /\$0\.0200\s+0\s+\$0\.0000\s+0\s+\$0\.0000\s+-\$0\.0200$/);
  assert.doesNotMatch(row('none'), /\$/);
  assert.match(row('none'), /n\/a\s+0\s+n\/a\s+0\s+n\/a\s+n\/a$/);
  assert.match(row('whole'), /\$0\.0100/);
  assert.ok(lines.some((l) => /^ {2}\(1 lever event\(s\) without a price are left out of the dollar columns of 1 row\(s\)/.test(l)), 'the count line');
});

test('FF F2 engineEstimate walks the readings in time order: at each drop the previous reading is added, at the end the last segment\'s maximum', () => {
  const rec = (session, ts, usd) => ({ session, ts: `2026-11-27T10:00:0${ts}Z`, usd });
  // a counter that only rises: its maximum
  assert.equal(stats.engineEstimate({ limits: [rec('a', 1, 1), rec('a', 2, 4), rec('a', 3, 4), rec('a', 4, 6)] }, new Set(['a'])), 6);
  // two loads (a resumed session restarts the counter), listed out of order: 3 -> 5 | 1 -> 2: 5 + 2, not the highest 5
  assert.equal(stats.engineEstimate({ limits: [rec('a', 4, 2), rec('a', 1, 3), rec('a', 3, 1), rec('a', 2, 5)] }, new Set(['a'])), 7);
  // three segments, and a second session summed
  assert.equal(stats.engineEstimate({ limits: [rec('a', 1, 2), rec('a', 2, 1), rec('a', 3, 0.5), rec('a', 4, 0.75), rec('b', 1, 10)] }, new Set(['a', 'b'])), 2 + 1 + 0.75 + 10);
  // a session with no reading: null
  assert.equal(stats.engineEstimate({ limits: [rec('a', 1, 2)] }, new Set(['a', 'b'])), null);
});

test('FF F2 the older rate-limits line is labelled "last reading" (not the same number as Claude Code\'s estimate)', async () => {
  const rep = await stats.buildReport({ transcript: path.join(FX, 'transcript', `${SID}.jsonl`), data: path.join(FX, 'data') }, { ...ENV, CLAUDE_CONFIG_DIR: path.join(FX, 'no-config') });
  assert.equal(rep.limits.sessionUsd, 1.25);
  const text = stats.formatReport(rep, {});
  assert.match(text, /Rate limits \(\d+ readings\): .* · engine cost counter, last reading \$1\.2500/);
  assert.doesNotMatch(text, /engine cost estimate/);
});

// ---------------------------------------------------------------- doctor
const NOW = Date.now();
const CCV = '2.1.330';
const R05 = { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 };
function seedCard(key, over = {}) {
  const c = mc.emptyCard(key, { now: NOW, ccVersion: CCV });
  c.window = { tokens: 1000000, at: NOW, from: 'session' };
  c.threshold = { tokens: 967000, raw: 1000000, offset: 33000, source: 'model-default', autoOn: true, at: NOW, ccVersion: CCV };
  c.ccKnows = { window: true, price: true, label: true };
  return Object.assign(c, over);
}
function rowFor(cards, seen) {
  const base = tmpDir('ms-f6a-doctor-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
    seen.forEach((model, i) => write(path.join(data, 'state', `mod-pid-${4000 + i}.json`), JSON.stringify({ heartbeat: 1, pid: String(4000 + i), session: `sess-${i}`, atMs: NOW - 3600000, modVersion: '0.5.0', model })));
    for (const c of cards) write(path.join(data, 'models', mc.cardFileName(c.key)), mc.serializeCard(c));
    const d = doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home' }, settings: [], selftest: false });
    return d.rows.find((r) => r.check === 'models seen');
  } finally {
    rm(base);
  }
}
const iv = (i) => ({ in: 1000, cw5: 0, cw1: 2000, cr: 30000, out: 500, usd: 0.5, minPrompt: 10000, maxPrompt: 30000, at: NOW - 100000 + i, ccVersion: CCV });

test('REG F4 a seed model whose card holds only a window and a threshold (no pending interval, no fitted card, no seed confirmation) is no seed miss', () => {
  const r = rowFor([seedCard('claude-opus-5-5')], ['claude-opus-5-5']);
  assert.notEqual(r.level, 'warn', r.detail);
  assert.doesNotMatch(r.detail, /seed miss/);
});

test('FF F5 one pending interval is no seed miss (it can be noise); two pending intervals are', () => {
  const one = rowFor([seedCard('claude-opus-5-5', { pending: [iv(1)] })], ['claude-opus-5-5']);
  assert.notEqual(one.level, 'warn', one.detail);
  assert.doesNotMatch(one.detail, /seed miss/);
  const two = rowFor([seedCard('claude-opus-5-5', { pending: [iv(1), iv(2)] })], ['claude-opus-5-5']);
  assert.equal(two.level, 'warn');
  assert.match(two.detail, /claude-opus-5-5: seed miss/);
});

test('FF F8 a validated card line prints its class and its inferred columns once', () => {
  const c = seedCard('claude-newmodel-1');
  c.card = { ...R05, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w1'], validatedAt: NOW, ccVersion: CCV, fitMaxPrompt: 40000 };
  c.class = { value: mc.classOf(R05.cr / R05.in), readShare: R05.cr / R05.in, at: NOW };
  const r = rowFor([c], ['claude-newmodel-1']);
  assert.equal((r.detail.match(/class r05/g) || []).length, 1, r.detail);
  assert.equal((r.detail.match(/w1 inferred/g) || []).length, 1, r.detail);
  assert.match(r.detail, /claude-newmodel-1: class r05 \(learned, validated, n 5, tied fit\), read share 0\.05, w1 inferred, window 1000000, threshold 967000; price learned; offset 33000/);
});

// ---------------------------------------------------------------- audit
test('FF F11 the advice for a large prefix with no tool deferral no longer says headless sessions keep their tools', () => {
  const req = { session: 's1', agent: 'main', model: 'claude-haiku-5-5', ts: 1, in: 10, cr: 0, cw: 60000, cw5: 0, cw1: 60000, out: 5 };
  const a = audit.buildAudit({ requests: [req], selectedEvents: [], agents: [], sessions: ['s1'], source: {}, totals: {} }, DEFAULTS.stats.pricesPerMTok);
  const p = a.recommendations.find((x) => x.topic === 'prefix');
  assert.ok(p, 'the prefix advice is given');
  assert.match(p.text, /no tool deferral \(tool search off, the safe profile or your own prefix\.toolDiet\)$/);
  assert.doesNotMatch(p.text, /headless sessions keep/);
});
