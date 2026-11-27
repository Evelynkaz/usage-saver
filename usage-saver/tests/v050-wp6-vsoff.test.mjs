// WP6 item 2: the printed figures of `--vs-off` subtract: no plugin - replay with the plugin = saving, to the cent,
// and the replay's own range and the derived bounds of the saving range are printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cf from '../scripts/counterfactual.mjs';
import { DEFAULTS } from './helpers.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const M = 60000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
function loopRequests({ session = 's1', n = 120, grow = 6000, start = 30000 } = {}) {
  const out = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    out.push({ session, agent: null, ts: T0 + i * M, model: 'claude-opus-5-5', in: 10, cr: i ? ctx - grow : 0, cw: i ? grow : ctx, cw5: 0, cw1: i ? grow : ctx, out: 800, think: 300, compact: null });
    ctx += grow;
  }
  return out;
}
const applied = (session, w) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(w) } });
const money = (s) => Math.round(parseFloat(s.replace(/,/g, '')) * 100);

// [name, result, text lines] for an input without and with the engine counter
function cases() {
  const out = [];
  for (const [name, extra] of [['no engine counter', {}], ['engine counter', { hiddenUsd: 0 }]]) {
    const input = cf.inputsFrom({ requests: loopRequests(), events: [applied('s1', 433000)], prices: PRICES, ...extra });
    const sc = cf.scenario(input, cf.CENTRAL);
    const billed = extra.hiddenUsd === undefined ? sc.usd - sc.parts.summary : sc.usd;
    const v = cf.counterfactual(input, { actualUsd: billed, transcriptUsd: extra.hiddenUsd === undefined ? billed : undefined });
    assert.equal(v.notEstimated, null, name);
    out.push([name, v, cf.formatCounterfactual(v)]);
  }
  return out;
}

test('the printed no-plugin central minus the printed replay central is the printed saving, to the cent', () => {
  for (const [name, v, lines] of cases()) {
    const text = lines.join('\n');
    const rep = /replay with the plugin \(estimate, summary requests in\): \$([\d,.]+) \(range \$([\d,.]+)-\$([\d,.]+)\)/.exec(text);
    const off = /no plugin \(estimate\): \$([\d,.]+) \(range/.exec(text);
    const sav = /saving \(estimate\) = no plugin - replay with the plugin: (-?)\$([\d,.]+) = /.exec(text);
    assert.ok(rep && off && sav, `${name}: the three lines\n${text}`);
    assert.equal(money(off[1]) - money(rep[1]), (sav[1] ? -1 : 1) * money(sav[2]), name);
    assert.equal(v.saving.central, (money(off[1]) - money(rep[1])) / 100, name);
  }
});

test('the printed replay range is the replay\'s own; the assumes line gives the bounds of the saving range', () => {
  for (const [name, v, lines] of cases()) {
    const text = lines.join('\n');
    const rep = /replay with the plugin \(estimate, summary requests in\): \$([\d,.]+) \(range \$([\d,.]+)-\$([\d,.]+)\)/.exec(text);
    assert.deepEqual([money(rep[1]), money(rep[2]), money(rep[3])].map((x) => x / 100), [v.on.central, v.on.lo, v.on.hi], name);
    const d1 = Math.round((v.off.lo - v.on.hi) * 100) / 100;
    const d2 = Math.round((v.off.hi - v.on.lo) * 100) / 100;
    assert.deepEqual(v.savingBounds, [d1, d2], name);
    const m = /assumes: the saving range is each parameter set's no-plugin minus its own replay; it lies within no plugin low - replay high to no plugin high - replay low \((-?)\$([\d,.]+) to (-?)\$([\d,.]+)\)/.exec(text);
    assert.ok(m, `${name}: the assumes line\n${text}`);
    assert.equal((m[1] ? -1 : 1) * money(m[2]), Math.round(d1 * 100), name);
    assert.equal((m[3] ? -1 : 1) * money(m[4]), Math.round(d2 * 100), name);
    assert.ok(v.saving.lo >= d1 - 1e-9 && v.saving.hi <= d2 + 1e-9, `${name}: ${v.saving.lo} ${v.saving.hi} within ${d1} ${d2}`);
    assert.ok(v.saving.lo <= v.saving.central && v.saving.central <= v.saving.hi, `${name}: the central is inside its range`);
  }
});

test('the calibration line is unchanged; --json has savingBounds of two numbers', () => {
  const [[, v0, l0], [, v1, l1]] = cases();
  assert.match(l0.join('\n'), /^  replay with the plugin \(calibration\): \$[\d,.]+ \(0% vs the actual bill, its summary requests left out: the transcripts hold none\)$/m);
  assert.match(l1.join('\n'), /^  replay with the plugin \(calibration\): \$[\d,.]+ \(0% vs the actual bill\)$/m);
  for (const v of [v0, v1]) {
    assert.equal(v.savingBounds.length, 2);
    assert.ok(v.savingBounds.every((x) => typeof x === 'number' && Number.isFinite(x)));
  }
  const bad = cf.counterfactual(cf.inputsFrom({ requests: loopRequests(), events: [applied('s1', 433000)], prices: PRICES, hiddenUsd: 0 }), { actualUsd: 1 });
  assert.equal(bad.savingBounds ?? null, null, 'not estimated: no bounds');
});
