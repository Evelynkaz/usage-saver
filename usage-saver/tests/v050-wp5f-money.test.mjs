// 0.5.0 WP5 fix round 5, F1: stats and doctor never show or sum a missing dollar as $0. A ping on the price bound has
// no dollar (usd null), and neither has the idle period it belongs to; priced and unpriced figures are kept apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as acc from '../lib/accounting.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as stats from '../scripts/stats.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { ROOT, tmpDir, rm, write } from './helpers.mjs';

const FX = path.join(ROOT, 'tests', 'fixtures', 'b5-smoke');
const SID = '00000000-0000-4000-8000-000000000001';
const ENV = { CLAUDE_CONFIG_DIR: path.join(FX, 'no-config'), USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' };
const ev = (action, o) => ({ component: 'keepalive', action, ...o });
const PRICED_PING = ev('ping', { usd: 0.02, outcome: 'answered', out: 5, share: 0.04 });
const BOUND_PING = ev('ping', { usd: null, priceSource: 'bound', outcome: 'answered', out: 5, share: 0.056 });
const PRICED_SET = ev('settled', { outcome: 'bridged', pingUsd: 0.02, avoidUsd: 0.5, netUsd: 0.48 });
const BOUND_SET = ev('settled', { outcome: 'bridged', pingUsd: null, avoidUsd: null, netUsd: null });
const BOUND_LAPSED = ev('settled', { outcome: 'lapsed', pingUsd: null, avoidUsd: null, netUsd: null });

test('F1 keepaliveCounters: priced events only give the same figures as before (no unpriced fields set)', () => {
  const c = acc.keepaliveCounters([PRICED_PING, PRICED_PING, PRICED_SET]);
  assert.deepEqual([c.pings, c.pingUsd, c.periods, c.avoidUsd, c.netUsd, c.unpricedPings, c.unpriced], [2, 0.04, 1, 0.5, 0.48, 0, 0]);
  // N3: net 0.48 is the settle's own netUsd (0.5 - 0.02 of ITS pings); it was 0.46 = 0.5 - 0.04 from both ping events of the selection
  assert.deepEqual(c.byOutcome, { bridged: 1 });
});

test('F1 keepaliveCounters: unpriced events only give no dollar at all, never 0: pingUsd, avoidUsd and netUsd are null', () => {
  const c = acc.keepaliveCounters([BOUND_PING, BOUND_PING, BOUND_SET, BOUND_LAPSED]);
  assert.deepEqual([c.pings, c.unpricedPings, c.periods, c.unpriced], [2, 2, 0, 2]);
  assert.deepEqual([c.pingUsd, c.avoidUsd, c.netUsd], [null, null, null]);
  assert.deepEqual(c.byOutcome, {}, 'the priced outcome counts hold priced periods only');
});

test('F1 keepaliveCounters: both kinds are kept apart; a period is priced only when pingUsd AND avoidUsd are numbers', () => {
  const half = ev('settled', { outcome: 'lapsed', pingUsd: 0.01, avoidUsd: null, netUsd: null });
  const c = acc.keepaliveCounters([PRICED_PING, BOUND_PING, PRICED_SET, BOUND_SET, half]);
  assert.deepEqual([c.pings, c.unpricedPings, c.pingUsd], [2, 1, 0.02]);
  assert.deepEqual([c.periods, c.unpriced, c.avoidUsd, c.netUsd], [1, 2, 0.5, 0.48]);
  assert.deepEqual(c.byOutcome, { bridged: 1 });
});

const ERR_PING = ev('ping', { usd: null, priceSource: 'table', outcome: 'api-error' });

// public copy: test removed (it builds a report from tests/fixtures/b5-smoke, a real transcript that is not published)

test('N3 the net sums the settles\' own netUsd, not the ping events of the selection: a settle whose pings lie before the selection and an unpriced period\'s priced pings do not distort it', () => {
  // a settle with its own net 0.48 and only a later ping in the selection
  const c = acc.keepaliveCounters([PRICED_SET, ev('ping', { usd: 0.3, outcome: 'answered' })]);
  assert.equal(c.netUsd, 0.48, 'not 0.5 - 0.3');
  // a priced ping of a period that settled unpriced is not subtracted from the priced period
  const d = acc.keepaliveCounters([PRICED_SET, BOUND_SET, ev('ping', { usd: 0.4, outcome: 'answered' })]);
  assert.equal(d.netUsd, 0.48);
  // a settle without netUsd falls back to avoidUsd - pingUsd
  const e = acc.keepaliveCounters([ev('settled', { outcome: 'bridged', pingUsd: 0.1, avoidUsd: 0.6 })]);
  assert.equal(e.netUsd, 0.5);
  assert.equal(acc.keepaliveCounters([BOUND_SET]).netUsd, null);
});

async function report(events) {
  const r = await stats.buildReport({ transcript: path.join(FX, 'transcript', `${SID}.jsonl`), data: path.join(FX, 'data') }, ENV);
  r.keepalive = acc.keepaliveCounters(events);
  return stats.formatReport(r);
}
const kaLine = (text) => text.split('\n').find((l) => l.includes('keep-alive'));

// public copy: test removed (it needs tests/fixtures/b5-smoke, a real transcript that is not published)

// ---------------------------------------------------------------- doctor

const NOW = Date.parse('2026-11-24T10:00:00Z');
const DSID = 'sess-doc-1';
function dataWith(classes, totals, idles = []) {
  const dir = tmpDir('wp5f-doc-');
  const t = { ...ka.emptyTotals(), ...totals };
  t.byClass = { main: { ...ka.emptyTotals().byClass.main, ...(classes.main || {}) }, agent: { ...ka.emptyTotals().byClass.agent, ...(classes.agent || {}) } };
  const body = JSON.stringify({ v: ka.KA_SCHEMA, session: DSID, updatedAt: NOW - 1000, totals: t, idles });
  write(path.join(dir, 'keepalive', `${DSID}.json`), body);
  write(path.join(dir, 'state', DSID, 'keepalive.json'), body);
  return dir;
}
const kaRow = (dir) => doctor.diagnose({ args: doctor.parseArgs(['--data', dir, '--current-session', DSID]), env: { HOME: '/nonexistent-home' }, nowMs: NOW, selftest: false }).rows.find((r) => r.check === 'keep-alive');

test('F1 doctor: unpriced periods only are named, never "$0.0000" and never "no settled idle period"', () => {
  const dir = dataWith({ main: { pings: 2, unpriced: 2, unpricedBridged: 1 } }, { pings: 2, unpriced: 2, unpricedBridged: 1 });
  try {
    const d = kaRow(dir).detail;
    assert.match(d, /this session: 2 ping\(s\), 0 idle period\(s\) settled/);
    assert.doesNotMatch(d, /\$0\.0000/, d);
    assert.doesNotMatch(d, /no settled idle period/, d);
    assert.match(d, /2 period\(s\) without a price/);
  } finally {
    rm(dir);
  }
});

test('F1 doctor: priced periods keep their dollars and add the unpriced count next to them; priced only is unchanged', () => {
  const dir = dataWith({ main: { pings: 3, pingUsd: 0.03, periods: 1, bridged: 1, avoidUsd: 0.5, unpriced: 1, unpricedBridged: 1 } }, { pings: 3, pingUsd: 0.03, periods: 1, bridged: 1, avoidUsd: 0.5, unpriced: 1, unpricedBridged: 1 });
  const only = dataWith({ main: { pings: 1, pingUsd: 0.03, periods: 1, bridged: 1, avoidUsd: 0.5 } }, { pings: 1, pingUsd: 0.03, periods: 1, bridged: 1, avoidUsd: 0.5 });
  try {
    const d = kaRow(dir).detail;
    assert.match(d, /this session: 3 ping\(s\) \(\$0\.0300\), 1 idle period\(s\) settled, 1 bridged \(\$0\.5000 re-write avoided\) \(1 period\(s\) without a price\)/);
    assert.match(d, /main: 1 idle period\(s\), 1 bridged, pings \$0\.0300 vs re-writes avoided \$0\.5000 \(net \$0\.4700\)/);
    assert.match(d, /\(1 period\(s\) without a price\)/);
    const p = kaRow(only).detail;
    assert.doesNotMatch(p, /without a price/);
    assert.match(p, /1 ping\(s\) \(\$0\.0300\), 1 idle period\(s\) settled, 1 bridged \(\$0\.5000 re-write avoided\)/);
  } finally {
    rm(dir);
    rm(only);
  }
});

test('N4 doctor: an open idle period holding pings on the price bound (usd null with usage) shows no dollar figure for them and names them; priced open pings keep their dollars', () => {
  const open = (pings) => [{ loop: 'main', key: 1, pings }];
  const bound = { usd: null, usage: true, outcome: 'answered' };
  const dir = dataWith({ main: { pings: 2 } }, { pings: 2 }, open([bound, bound]));
  const priced = dataWith({ main: { pings: 1, pingUsd: 0.03 } }, { pings: 1, pingUsd: 0.03 }, open([{ usd: 0.03, usage: true, outcome: 'answered' }]));
  try {
    const d = kaRow(dir).detail;
    assert.match(d, /this session: 2 ping\(s\) \(2 ping\(s\) on the price bound\), 0 idle period\(s\) settled/);
    assert.doesNotMatch(d, /\$0\.0000/, d);
    assert.match(kaRow(priced).detail, /this session: 1 ping\(s\) \(\$0\.0300\), 0 idle period\(s\) settled/);
  } finally {
    rm(dir);
    rm(priced);
  }
});
