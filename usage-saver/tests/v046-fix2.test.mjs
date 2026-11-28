// 0.4.6 fix round 2 (FINDINGS-0.4.6.md, "Lead decisions for fix round 2"). Each test names its finding id; the
// defect tests fail on the tree before the round (.snapshots/pre-0.4.6-fix2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as L from '../lib/ledger.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as stats from '../scripts/stats.mjs';
import { DEFAULTS } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const M = 60000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const aboveEvents = (st) => st.life.events.filter((x) => x.component === 'rotate' && x.action === 'above-firing-point');
const mythosResumed = () => ({ ...L.emptyRecord('as1'), kind: 'subagent-resumed', type: 'general-purpose', model: 'claude-mythos-5-2', effort: 'max', ctx: 200000, requests: 30, contextWindow: 1000000 });

// ---------------------------------------------------------------- CO N1 (privacy)

const SECRET = 'sk-ant-api03-SECRETVALUE0123456789abcdef';
// 0.5.0 WP3 D4 (setup moved): the 400k note STANDARD no longer has is asked for with a user's rule of the id the shipped one had.
const ROT400 = { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'rotate-long-agents', when: { kind: ['teammate', 'subagent-resumed'] }, set: { 'rotate.adviceAtContext': 400000, 'rotate.noteAtContext': [400000] } }] }) };

async function aboveWithPct(pct) {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const f = fake({ env: { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: pct }, files: ROT400 });
  await runStart(hooks, f.$);
  await mod.lifeKnobs(f.$, st, mythosResumed(), 'subagent-resumed', T0);
  const all = JSON.stringify(st.life.events) + JSON.stringify(st.lines) + JSON.stringify(modLines(st, f.written)) + Object.values(f.written).join('\n');
  return { st, ev: aboveEvents(st), all };
}

test('CO N1: a CLAUDE_AUTOCOMPACT_PCT_OVERRIDE that is no percent (a secret-looking text) is never logged; it is taken as unset', async () => {
  const { ev, all } = await aboveWithPct(SECRET);
  assert.equal(ev.length, 1, 'the 400k note at the 400k point is still reported');
  assert.equal('pct' in ev[0], false, 'no pct key: the value is taken as unset');
  assert.equal(ev[0].point, 400000, 'the plain compaction point (433k - 33k)');
  assert.equal(all.includes('SECRETVALUE'), false, 'the value appears nowhere in what the mod logged or wrote');
  assert.equal(all.includes('sk-ant'), false);
});

test('CO N1: a percent in (0, 100] is logged as the parsed number only; text after the number and values out of range never are', async () => {
  const ok = await aboveWithPct('50');
  assert.equal(ok.ev[0].pct, 50);
  assert.equal(typeof ok.ev[0].pct, 'number');
  assert.equal(ok.ev[0].point, 206500, 'min(floor((433k - 20k) x 50%), 400k)');
  const tail = await aboveWithPct(`50 ${SECRET}`);
  assert.equal(tail.ev[0].pct, 50, 'the engine reads the leading number (parseFloat)');
  assert.equal(tail.all.includes('SECRETVALUE'), false, 'the text after the number is never logged');
  for (const v of ['150', '0', '-5', 'NaN']) {
    const r = await aboveWithPct(v);
    assert.equal('pct' in r.ev[0], false, `${v}: unset`);
    assert.equal(r.ev[0].point, 400000, `${v}: the plain point`);
  }
});

// ---------------------------------------------------------------- CO N2 (perf)

test('CO N2: main with no window switch reads the session window once per loop and model, not on every knob-cache miss; a failed read is tried again', async () => {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const g = fake({ env: { ...ENV } });
  await runStart(hooks, g.$);
  delete g.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  let reads = 0;
  let fail = true;
  g.$.session.usage = async () => {
    reads++;
    if (fail) throw new Error('usage unavailable');
    return { context: { window: 1000000 } };
  };
  const main = (model = 'claude-haiku-5-5') => ({ ...L.emptyRecord('main'), kind: 'main-interactive', model, ctx: 50000, requests: 5 });
  // Each call 31 s after the last: a knob-cache miss every time (fix 3, CB N2: inside the window entry's 10 minutes).
  let t = T0;
  const miss = (rec) => mod.lifeKnobs(g.$, st, rec, 'main-interactive', (t += 31000));
  await miss(main());
  await miss(main());
  assert.equal(reads, 2, 'a failed read is not remembered');
  fail = false;
  await miss(main());
  assert.equal(reads, 3);
  await miss(main());
  await miss(main());
  await miss(main());
  assert.equal(reads, 3, 'the resolved window is remembered for the loop');
  assert.equal(aboveEvents(st).length, 0, 'nothing above the 967k point: the window path ran on every miss');
  await miss(main('claude-opus-5-5'));
  assert.equal(reads, 4, 'another model: the window is read again');
  await miss(main('claude-opus-5-5'));
  assert.equal(reads, 4);
});

// ---------------------------------------------------------------- c46-fable N2

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
function turn() {
  const ac = new AbortController();
  const next = Object.assign(async () => ({ text: 'markdown ran' }), { signal: ac.signal });
  return { ac, next };
}
async function armed(hooks) {
  const r = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  r.$.process.run = async () => ({ stdout: 'LOOP\n', stderr: '', exitCode: 0 });
  await runStart(hooks, r.$);
  return { r };
}
const cmd = (which, args) => Object.freeze({ command: `usage-saver:${which}`, args, origin: { kind: 'composer' }, presentation: {} });
const abortErr = (what) => new Error(`usage-saver: ${what} aborted`);

test('c46-fable N2: an agents view whose ledger restore read was cut by the interrupt is served again by the loop (the abort is not swallowed)', async () => {
  const st = mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const out = await armed(hooks);
  const f = fake({ env: ENV });
  const read = f.$.fs.read;
  const exists = f.$.fs.exists;
  f.$.fs.read = async (p, o) => {
    if (String(p).endsWith('ledger.json')) throw abortErr(`$.fs.read(${p})`);
    return read(p, o);
  };
  f.$.fs.exists = async (p) => {
    if (String(p).endsWith('ledger.json')) throw abortErr(`$.fs.exists(${p})`);
    return exists(p);
  };
  st.life.restored = false;
  const before = out.r.calls['agent.list'] || 0;
  const t = turn();
  t.ac.abort();
  const r = await hooks['command.run'](f.$, cmd('agents', ''), t.next);
  assert.equal(r.exitCode, 0);
  assert.ok((out.r.calls['agent.list'] || 0) > before, 'the loop\'s $ served the view');
  await settle();
  // A hook path keeps failing open: its restore answers 0 on the same cut read (nothing thrown).
  st.life.restored = false;
  const plan = await mod.planSend(f.$, st, { to: 'w1', message: 'hello', agentId: 'main' }, Date.now(), { expired: false });
  assert.ok(plan === null || typeof plan === 'object');
});

test('c46-fable N2: agents and handoff views whose handoff-file check was cut by the interrupt are served again by the loop', async () => {
  for (const which of ['agents', 'handoff']) {
    const st = mod.resetForTest(() => Date.now());
    const { hooks } = capture();
    const out = await armed(hooks);
    const rec = { ...L.emptyRecord('aw1'), name: 'w1', kind: 'teammate', type: 'teammate', status: 'idle', lastAt: Date.now(), handoff: { path: '/work/notes/w1-handoff.md', note: null, source: 'spawn', at: Date.now() } };
    st.life.ledger.agents.set('aw1', rec);
    const f = fake({ env: ENV });
    const stat = f.$.fs.stat;
    f.$.fs.stat = async (p) => {
      if (String(p).endsWith('w1-handoff.md')) throw abortErr(`$.fs.stat(${p})`);
      return stat(p);
    };
    const before = out.r.calls['agent.list'] || 0;
    const t = turn();
    t.ac.abort();
    const r = await hooks['command.run'](f.$, cmd(which, which === 'handoff' ? 'w1' : ''), t.next);
    assert.equal(r.exitCode, 0, which);
    assert.ok((out.r.calls['agent.list'] || 0) > before, `${which}: the loop's $ served the view`);
    await settle();
  }
});

test('c46-fable N2: the handoff-file check outside a view (the refuse-once check) still answers false on a cut read', async () => {
  const st = mod.resetForTest(() => Date.now());
  const f = fake({ env: ENV });
  f.$.fs.stat = async (p) => {
    throw abortErr(`$.fs.stat(${p})`);
  };
  assert.equal(await mod.handoffFileExists(f.$, st, '/work/x.md'), false);
});

// ---------------------------------------------------------------- counterfactual (c46-fable N1, CO N3)

const PRICES = DEFAULTS.stats.pricesPerMTok;
function loopRequests({ session, n = 60, grow = 6000, start = 30000 } = {}) {
  const out = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    out.push({ session, agent: null, ts: T0 + i * M, model: 'claude-opus-5-5', in: 10, cr: i ? ctx - grow : 0, cw: i ? grow : ctx, cw5: 0, cw1: i ? grow : ctx, out: 800, think: 300, compact: null });
    ctx += grow;
  }
  return out;
}
const applied = (session, w) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(w) } });

test('c46-fable N1: without the engine counter the printed replay is the one the calibration compares (its summary requests left out)', () => {
  const input = cf.inputsFrom({ requests: loopRequests({ session: 's1', n: 120 }), events: [applied('s1', 433000)], prices: PRICES });
  const sc = cf.scenario(input, cf.CENTRAL);
  assert.ok(sc.parts.summary > 0.5, 'the replay has native summaries');
  const billed = sc.usd - sc.parts.summary;
  const v = cf.counterfactual(input, { transcriptUsd: billed, actualUsd: billed });
  assert.equal(v.calibration, 0);
  assert.equal(v.onBilled, Math.round(billed * 100) / 100);
  const line = cf.formatCounterfactual(v).find((x) => x.includes('replay with the plugin'));
  assert.ok(line.includes(`$${v.onBilled.toFixed(2)} (0% vs the actual bill, its summary requests left out`), line);
  assert.equal(line.includes(`$${v.on.central.toFixed(2)}`), false, 'not the replay with the summaries');
  // With the engine counter the two are the same figure.
  const h = cf.inputsFrom({ requests: loopRequests({ session: 's1', n: 120 }), events: [applied('s1', 433000)], prices: PRICES, hiddenUsd: 0 });
  const vh = cf.counterfactual(h, { actualUsd: sc.usd });
  assert.equal(vh.onBilled, vh.on.central);
});

test('CO N3: the calibration is per session: one session off by over 3% gives "not estimated" even when the whole selection is within 3%', () => {
  const requests = [...loopRequests({ session: 's1', n: 120 }), ...loopRequests({ session: 's2', n: 15 })];
  const input = cf.inputsFrom({ requests, events: [applied('s1', 433000), applied('s2', 433000)], prices: PRICES, hiddenUsd: 0 });
  const one = (s) => cf.scenario({ ...input, loops: input.loops.filter((x) => x.session === s), measured: input.measuredBy.get(s) }, cf.CENTRAL).usd;
  const on1 = one('s1');
  const on2 = one('s2');
  assert.ok(Math.abs(on1 + on2 - cf.scenario(input, cf.CENTRAL).usd) < 1e-9, 'the sessions add up to the whole');
  const bySession = new Map([
    ['s1', { actualUsd: on1, hiddenUsd: 0 }],
    ['s2', { actualUsd: on2 * 1.2, hiddenUsd: 0 }],
  ]);
  const total = on1 + on2 * 1.2;
  const v = cf.counterfactual(input, { actualUsd: total, bySession });
  assert.ok(Math.abs(v.calibration) <= cf.CALIBRATION_MAX, `the whole is within 3% (${v.calibration}%)`);
  assert.ok(v.notEstimated, 'one session does not fit');
  assert.match(v.notEstimated, /session s2 .*-16\.7%/);
  assert.equal(v.saving, null);
  assert.deepEqual(v.calibrationBySession.map((x) => [x.session, x.calibration]), [['s1', 0], ['s2', -16.7]]);
  const text = cf.formatCounterfactual(v).join('\n');
  assert.match(text, /per session: s1 0%, s2 -16\.7%/);
  assert.match(text, /no plugin: not estimated \(the replay misses the actual bill of session s2 by -16\.7%/);
  // Every session within 3%: the estimate stands.
  const fit = new Map([
    ['s1', { actualUsd: on1 * 1.01, hiddenUsd: 0 }],
    ['s2', { actualUsd: on2 * 0.99, hiddenUsd: 0 }],
  ]);
  const ok = cf.counterfactual(input, { actualUsd: on1 * 1.01 + on2 * 0.99, bySession: fit });
  assert.equal(ok.notEstimated, null);
  assert.ok(ok.saving);
  // A session without the engine counter is compared like with like (its replay minus its summary requests).
  const noH = new Map([
    ['s1', { actualUsd: on1 - cf.scenario({ ...input, loops: input.loops.filter((x) => x.session === 's1'), measured: input.measuredBy.get('s1') }, cf.CENTRAL).parts.summary, hiddenUsd: null }],
    ['s2', { actualUsd: on2, hiddenUsd: 0 }],
  ]);
  const mixed = cf.counterfactual(input, { actualUsd: total, bySession: noH });
  assert.deepEqual(mixed.calibrationBySession.map((x) => x.calibration), [0, 0]);
});

test('CO N3: stats gives the counterfactual each session\'s own bill (transcripts, hidden requests and pings of that session)', () => {
  const model = { agents: [
    { session: 's1', agent: 'main', totals: { usd: 10 } },
    { session: 's1', agent: 'a1', totals: { usd: 5 } },
    { session: 's2', agent: 'main', totals: { usd: 2 } },
  ] };
  const lim = (session, load, ts, usd) => ({ session, load, ts: new Date(T0 + ts).toISOString(), usd });
  // round B: the counter's figure is its top (Claude Code's own estimate), not last minus first: the first readings are 4 and 0.5 (the
  // first turn's cost), the tops 17 and 2.5: s1 17 - 15 - 0.5 = 1.5, s2 2.5 - 2 = 0.5 (the old readings 100 and 50 made the same figures by subtraction)
  const records = { limits: [lim('s1', 'l1', 0, 4), lim('s1', 'l1', M, 17), lim('s2', 'l2', 0, 0.5), lim('s2', 'l2', M, 2.5)], ping: [{ session: 's1', usd: 0.5 }] };
  const b = stats.sessionBills({ sessions: ['s1', 's2'], model, records, source: { s1: 'transcript', s2: 'transcript' } });
  assert.deepEqual(b.get('s1'), { actualUsd: 17, transcriptUsd: 15, hiddenUsd: 1.5, pingsUsd: 0.5 });
  assert.deepEqual(b.get('s2'), { actualUsd: 2.5, transcriptUsd: 2, hiddenUsd: 0.5, pingsUsd: 0 });
  // No counter for a session: its transcripts alone.
  const c = stats.sessionBills({ sessions: ['s2'], model, records: { limits: [], ping: [] }, source: { s2: 'transcript' } });
  assert.deepEqual(c.get('s2'), { actualUsd: 2, transcriptUsd: 2, hiddenUsd: null, pingsUsd: 0 });
});
