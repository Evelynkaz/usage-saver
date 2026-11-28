// 0.5.0 cross-review round B: the reports agree with each other and say only what is true. Every expected figure is derived by hand
// in the test's comment (token kinds x prices), never by the code's own formula. Round prices per MTok: input 10, output 50,
// 5m write 12.5, 1h write 20, read 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as adv from '../lib/advice.mjs';
import * as hints from '../lib/hints.mjs';
import * as sum from '../lib/summary.mjs';
import * as stats from '../scripts/stats.mjs';
import * as acc from '../lib/accounting.mjs';
import * as ledger from '../lib/ledger.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as profile from '../scripts/profile.mjs';
import path from 'node:path';
import { DEFAULTS, ROOT } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const M = 60000;
const MODEL = 'claude-testmodel-1';
const SID = 'sess-1';
const PLAIN = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
const PRICES = { [MODEL]: PLAIN };
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);
const lookupOf = (vars) => (name) => (Object.prototype.hasOwnProperty.call(vars, name) ? { value: vars[name], source: 'env' } : null);

function R(min, { cr = 0, cw1 = 0, cw5 = 0, inp = 0, out = 0, stop = 'end_turn', session = 's1', agent = 'main', kind = 'main-interactive', model = MODEL } = {}) {
  return { session, agent, ts: T0 + min * M, model, in: inp, cr, cw: cw1 + cw5, cw5, cw1, out, think: 0, stop, kind };
}
const infoOf = (opp, check) => opp.info.find((r) => r.check === check);

// ---------------------------------------------------------------- F6 and F11: the saving's share, the calibration without hidden requests

// A loop of two requests: r0 writes 100 tokens at 1h and outputs 10: 100 x 20 + 10 x 50 = 2,500 / 1e6 = 0.0025; r1 reads 100 and outputs 10:
// 100 x 1 + 10 x 50 = 600 / 1e6 = 0.0006. The replay with no plugin: 0.0031 (nothing the plugin does is in these requests).
const rq = (i, { cr = 0, cw1 = 0, out = 10 } = {}) => ({ session: SID, agent: null, ts: T0 + i * M, model: MODEL, in: 0, cr, cw: cw1, cw5: 0, cw1, out, think: 0, compact: null });
const tiny = [rq(0, { cw1: 100 }), rq(1, { cr: 100 })];
const pingAt = (i, usd) => ({ session: SID, agent: 'main', ts: T0 + i * M + 1000, usd });

test('F6: a saving under half a cent prints no share: "n/a (under a cent)", and the JSON share and its range are null', () => {
  // a keep-alive ping of $0.0012 in the bill with the plugin: the replay with the plugin is 0.0031 + 0.0012 = 0.0043, with no plugin 0.0031;
  // the printed centrals are $0.00 and $0.00, the saving $0.00 (the raw saving -0.0012 = -38.7% of 0.0031 used to print as "$0.00 = -38.7%")
  const input = cf.inputsFrom({ requests: tiny, prices: PRICES, pings: [pingAt(1, 0.0012)], hiddenUsd: 0 });
  const v = cf.counterfactual(input, { actualUsd: 0.0043, transcriptUsd: 0.0031, pingsUsd: 0.0012, bySession: undefined });
  assert.equal(v.notEstimated, null);
  assert.equal(v.saving.central, 0);
  assert.equal(v.savingShare, null);
  assert.equal(v.savingShareRange, null);
  const text = cf.formatCounterfactual(v).join('\n');
  assert.match(text, /saving \(estimate\) = no plugin - replay with the plugin: \$0\.00 = n\/a \(under a cent\) \(range /);
  assert.doesNotMatch(text, /null|NaN|undefined/);
});

test('F11: without hidden requests the bill is the transcripts: the replay figure compared with it leaves the pings out', () => {
  // the same loop 1,000 times larger (so the dollars are whole cents): r0 100,000 written at 1h = 100,000 x 20 = 2.00 + 10,000 out x 50 = 0.50;
  // r1 100,000 read x 1 = 0.10 + 0.50 out: 3.10. A ping of $1.20.
  const big = [rq(0, { cw1: 100000, out: 10000 }), rq(1, { cr: 100000, out: 10000 })];
  // no engine counter (hiddenUsd null): the bill is the transcripts' 3.10 (no ping is in a transcript); the replay with the plugin is
  // 3.10 + 1.20 pings = 4.30 and the figure compared with the bill is 4.30 - 1.20 = 3.10 (no summary request here): calibration 0%
  const input = cf.inputsFrom({ requests: big, prices: PRICES, pings: [pingAt(1, 1.2)], hiddenUsd: null });
  const v = cf.counterfactual(input, { actualUsd: 3.1, transcriptUsd: 3.1 });
  near(v.calibration, 0, 'the old figure 4.30 vs 3.10 was +38.7%');
  near(v.onBilled, 3.1, 1e-9);
  // with the counter (hiddenUsd 0): the pings are in the bill (3.10 + 1.20 = 4.30) and in the replay: 0%
  const withCounter = cf.inputsFrom({ requests: big, prices: PRICES, pings: [pingAt(1, 1.2)], hiddenUsd: 0 });
  near(cf.counterfactual(withCounter, { actualUsd: 4.3, transcriptUsd: 3.1, pingsUsd: 1.2 }).calibration, 0);
  // per session: the same rule
  const by = new Map([[SID, { actualUsd: 3.1, transcriptUsd: 3.1, hiddenUsd: null, pingsUsd: 0 }]]);
  near(cf.sessionCalibrations(input, by)[0].calibration, 0);
});

// ---------------------------------------------------------------- F5: a priced figure under a cent is "under $0.01", never "$0.00"

test('F5: a positive advice or info figure under a cent prints "under $0.01"; a larger one keeps cents', () => {
  // a cold return that wrote 100 tokens at 1h: 100 x 20 / 1e6 = 0.002 (under half a cent)
  const rows = [R(0, { cw1: 2000 }), R(70, { inp: 1900, cw1: 100 })];
  const info = infoOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'cold returns');
  assert.match(info.detail, /1 return after the cache lapsed \(you came back after its lifetime\) paid under \$0\.01 to write the context again \(estimate\)/);
  assert.doesNotMatch(info.detail, /about under|\$0\.00/);
  // a return that wrote 396,000 at 1h: 396,000 x 20 / 1e6 = 7.92 keeps its cents
  const big = [R(0, { cw1: 5500 }), R(1, { cr: 5500, cw1: 394500 }), R(70, { cr: 5000, cw1: 396000 })];
  assert.match(infoOf(adv.opportunityOf({ rows: big, prices: PRICES, lookup: lookupOf({}) }), 'cold returns').detail, /paid about \$7\.92 to write/);
  // a 5-minute return that wrote 100 tokens at 5m: 100 x 12.5 / 1e6 = 0.00125
  const five = [R(0, { cw5: 2000 }), R(10, { inp: 1900, cw5: 100 })];
  const row = adv.opportunityOf({ rows: five, prices: PRICES, lookup: lookupOf({}) }).rows.find((r) => r.check === 'cache lifetime');
  assert.match(row.detail, /wrote the context again \(under \$0\.01, estimate\)/);
});

// ---------------------------------------------------------------- F9: wakes are an agent's; the main conversation's lapse is the person's return

test('F9: the main conversation\'s lapse is counted as a return, not a wake, and has no successor comparison; an agent\'s lapse is a wake', () => {
  const mk = (agent, min, o) => ({ session: SID, agent, ts: T0 + min * M, model: MODEL, in: 0, cr: 0, cw: 1000, cw5: 0, cw1: 1000, out: 10, think: 0, stop: 'end_turn', kind: agent === 'main' ? 'main-interactive' : 'subagent', ...o });
  const requests = [mk('main', 0), mk('main', 70, {}), mk('a1', 1), mk('a1', 71)];
  const m = acc.buildModel({ requests, agents: new Map(), events: [], spawns: [], prices: PRICES, models: {} });
  const lp = m.lifecycle.lapses;
  // each loop's second request: gap 70 minutes over the 1h lifetime, read 0 (< half of the 1,000 before): a lapse that wrote 1,000 at 1h
  // over a hit: 1,000 x (20 - 1) / 1e6 = 0.019 each
  assert.equal(lp.count, 2);
  assert.equal(lp.wakes, 1);
  assert.equal(lp.returns, 1);
  near(lp.usd, 0.038);
  near(lp.wakeUsd, 0.019);
  near(lp.returnUsd, 0.019);
  // the successor (80,000 tokens at the 1h write price 20 = 1.60) only for the one wake
  near(lp.successorUsd, 1.6);
  assert.deepEqual(lp.list.map((x) => [x.agent, x.wake]).sort(), [['a1', true], ['main', false]]);
});

// ---------------------------------------------------------------- F12: texts

const cellOf = (facts = {}) => {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: null, env: { USAGE_SAVER_PROFILE: 'standard' } });
  return { r, res: policy.resolveCell({ cell: policy.makeCell(facts, r.config), cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: shippedPolicies(), overlay: null }) };
};

test('F12: the profile\'s cell view: every working knob says "acting" (no version numbers, no build codes), the one that does nothing says so', () => {
  const { res } = cellOf({ model: 'claude-opus-5-5', kind: 'main-interactive', effort: 'high' });
  const all = Object.fromEntries(['B2', 'B3', 'B4', 'B6', 'B7', 'B9', 'B9b', 'B9c'].map((k) => [k, true]));
  const lines = policy.formatCell(res, { steps: all }).split('\n').filter((l) => /^ {2}\S+\.\S+ /.test(l));
  assert.ok(lines.length > 40);
  for (const l of lines) {
    if (/^ {2}ttl\.perAgent /.test(l)) assert.match(l, /; no effect in this version$/);
    else assert.match(l, /; acting$/, l);
  }
});

test('F12: `profile show` names its components "rules", "outline", "spill", "guard" (no C-codes)', () => {
  const { r, res } = cellOf({});
  const text = profile.componentLines(r.config, res.knobs).join('\n');
  assert.match(text, /^ {2}rules: {3}/m);
  assert.match(text, /^ {2}outline: /m);
  assert.match(text, /^ {2}spill: {3}/m);
  assert.match(text, /^ {2}guard: {3}/m);
  assert.doesNotMatch(text, /\bC[1-5]\b/);
});

test('F15: the stats text says "from the data folder", never its path; the JSON keeps eventDirs', async () => {
  const fx = path.join(ROOT, 'tests', 'fixtures', 'b5-synthetic');
  const sid = 'b5000000-0000-4000-8000-000000000001';
  const env = { CLAUDE_CONFIG_DIR: path.join(fx, 'no-config'), USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' };
  const rep = await stats.buildReport({ transcript: path.join(fx, 'transcript', `${sid}.jsonl`), data: path.join(fx, 'data') }, env);
  assert.deepEqual(rep.eventDirs, [path.join(fx, 'data')], 'the JSON keeps its path field');
  const text = stats.formatReport(rep);
  assert.equal(text.includes(fx), false, 'no path in the text');
  assert.match(text, /Components \(\d+ events from the data folder; records:/);
  assert.match(stats.formatReport({ ...rep, eventDirs: [] }), /events from no data folder found;/);
  assert.match(stats.formatReport({ ...rep, eventDirs: ['/a', '/b'] }), /events from 2 data folders;/);
});

// ---------------------------------------------------------------- F17: no negative zero

test('F17: a lever table prints "$0.0000" for a tiny negative figure that rounds to zero, never "-$0.0000"; a figure that shows keeps its sign', () => {
  const row = (usdNet) => ({ lever: 'spill', events: 1, tokensAdded: 0, usdAdded: 0, tokensKeptOut: 0, usdSaved: 0, readBacks: 0, usdCounter: 0, usdNet, unpriced: 0 });
  const L = [];
  stats.leverTable(L, [row(-0.00001), row(-0.0001), row(-0), row(0.00001)], [['model', 24, () => 'm']]);
  const text = L.join('\n');
  assert.doesNotMatch(text, /-\$0\.0000/);
  assert.match(text, /-\$0\.0001/, 'a figure that shows at four decimals keeps its minus');
  // four rows: -0.00001 -> $0.0000 ; -0.0001 -> -$0.0001 ; -0 -> $0.0000 ; 0.00001 -> $0.0000
  assert.equal((text.match(/\$0\.0000/g) || []).length >= 3, true);
});

// ---------------------------------------------------------------- F10: the successor is priced at the agent's own lifetime

test('F10: an agent on a 5-minute cache: the wake and the successor are both priced at the 5-minute write price (ledger and report)', () => {
  // 100,000 tokens written at 5m: the wake writes them again: 100,000 x 12.5 / 1e6 = 1.25 ; the successor writes 80,000 at the same price:
  // 80,000 x 12.5 / 1e6 = 1.00 (it was priced at the 1h write price 20: 1.60, dearer than the wake only because of the price kind)
  const led = ledger.createLedger();
  ledger.noteSpawn(led, { name: 'w5', isTeammate: true, prompt: '' }, { agentId: 'aw5', model: MODEL }, 'teammate', T0);
  ledger.noteRequestEnd(led, 'aw5', { u: { in: 0, cr: 0, cw: 100000, cw5: 100000, cw1: 0, out: 5 }, stop: 'end_turn', startMs: T0, now: T0 + 1 });
  const row = ledger.agentRows(led, T0 + 30 * M, PRICES).find((r) => r.name === 'w5');
  near(row.wakeUsd, 1.25);
  near(row.successorUsd, 1.0);
  // the report: a 5m loop that lapsed (gap 30 minutes): the successor at 5m: 80,000 x 12.5 / 1e6 = 1.00 ; a 1h loop: 80,000 x 20 / 1e6 = 1.60
  const lp = (cw5, cw1) => acc.lapses([{ ts: T0, model: MODEL, in: 0, cr: 0, cw: cw5 + cw1, cw5, cw1, out: 1, stop: 'end_turn' }, { ts: T0 + 120 * M, model: MODEL, in: 0, cr: 0, cw: cw5 + cw1, cw5, cw1, out: 1, stop: 'end_turn' }], PRICES)[0];
  near(lp(1000, 0).successorUsd, 1.0);
  near(lp(0, 1000).successorUsd, 1.6);
});

// ---------------------------------------------------------------- F8: overlapping money

test('F8: where two of the price-step row, the cache-lifetime row and the cold-returns line are present, each says the figures can cover the same requests', () => {
  const SAME = /\(these figures can cover the same requests; do not add them\)/;
  // a 5-minute main loop that came back after 10 minutes and missed: the cache-lifetime row and the cold-returns line both exist
  const five = [R(0, { cw5: 2000 }), R(10, { inp: 1900, cw5: 100 })];
  const o = adv.opportunityOf({ rows: five, prices: PRICES, lookup: lookupOf({}) });
  assert.match(o.rows.find((r) => r.check === 'cache lifetime').detail, SAME);
  assert.match(infoOf(o, 'cold returns').detail, SAME);
  // only the cold-returns line (a 1-hour loop: no cache-lifetime row, no price step): no sentence
  const one = adv.opportunityOf({ rows: [R(0, { cw1: 5500 }), R(1, { cr: 5500, cw1: 394500 }), R(70, { cr: 5000, cw1: 396000 })], prices: PRICES, lookup: lookupOf({}) });
  assert.doesNotMatch(infoOf(one, 'cold returns').detail, /same requests/);
  assert.equal(one.rows.some((r) => SAME.test(r.detail)), false);
});

// ---------------------------------------------------------------- F7, F14, F13: the lever rows say what they are

const bigLoop = [rq(0, { cw1: 100000, out: 10000 }), rq(1, { cr: 100000, out: 10000 })];
const baseV = () => {
  const input = cf.inputsFrom({ requests: bigLoop, prices: PRICES, hiddenUsd: 0 });
  return cf.counterfactual(input, { actualUsd: 3.1, transcriptUsd: 3.1, pingsUsd: 0 });
};
const rowText = (v, name) => cf.formatCounterfactual(v).find((l) => l.startsWith(`    ${name}`));

test('F7: the handoff notes row says it is not in the saving (inference)', () => {
  const v = baseV();
  assert.match(rowText(v, 'handoff notes'), /notes; inference: output after each note over the agent's mean; not in the saving \(inference\)/);
});

test('F14: the main TTL row says "at most" only for a saving; for a cost "a cost of at least"; with no unlinked session neither', () => {
  const v = baseV();
  const set = (central, unlinked) => ({ ...v, counts: { ...v.counts, mainTtl: 1, mainTtlUnlinked: unlinked, mainTtlShared: 0, mainTtlDir: 'shorter' }, levers: { ...v.levers, mainTtl: { central, lo: central - 1, hi: central + 1 } } });
  assert.match(rowText(set(2, 1), 'main TTL'), /\(\+\$1\.00 to \+\$3\.00\)  at most, estimate: /);
  assert.match(rowText(set(-2, 1), 'main TTL'), /\(-\$3\.00 to -\$1\.00\)  a cost of at least, estimate: /);
  assert.doesNotMatch(rowText(set(2, 0), 'main TTL'), /at most|a cost of at least/);
  assert.doesNotMatch(rowText(set(-2, 0), 'main TTL'), /at most|a cost of at least/);
});

test('F13: a capped session with a baseline and a difference of exactly 0 is measured (0), not "not measured here"', () => {
  const NAME = 'SLASH_COMMAND_TOOL_CHAR_BUDGET';
  const mk = (session) => Array.from({ length: 5 }, (_, i) => ({ session, agent: 'main', ts: T0 + i * M, model: 'claude-opus-5-5', in: 10, cr: 30000 + i * 3000, cw: 1000, cw5: 0, cw1: 1000, out: 100, uses: [] }));
  const listing = (session, tokens) => ({ ts: new Date(T0).toISOString(), session, agent: null, component: 'prefix', action: 'listing', attachments: { skill_listing: tokens } });
  const capped = (session) => ({ ts: new Date(T0).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { [NAME]: '12000' }, set: [NAME] });
  const plain = (session) => ({ ts: new Date(T0).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' }, set: ['CLAUDE_CODE_TOTAL_TOKENS_REMINDER'] });
  const run = (events, sessions) => {
    const prices = { 'claude-opus-5-5': { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 } };
    const input = cf.inputsFrom({ requests: sessions.flatMap(mk), events, prices, hiddenUsd: 0 });
    const v = cf.counterfactual(input, { actualUsd: cf.scenario(input, cf.CENTRAL).usd });
    return { v, text: cf.formatCounterfactual(v).join('\n') };
  };
  // your own session without the cap has a listing of 6,000 tokens; the capped session's listing is also 6,000: the difference is exactly 0
  const zero = run([plain('U1'), listing('U1', 6000), capped('C1'), listing('C1', 6000)], ['U1', 'C1']);
  assert.equal(zero.v.listingCapped, 1);
  assert.equal(zero.v.levers.listing.central, 0);
  assert.doesNotMatch(zero.text, /not measured here/);
  assert.match(zero.text, /listing caps .*estimate: 1 session\(s\) with the cap/);
  // no baseline at all: still "not measured here"
  assert.match(run([capped('C1'), listing('C1', 6000)], ['C1']).text, /1 session\(s\) with the cap, not measured here/);
});

// ---------------------------------------------------------------- F4: the normalised model id, never the raw one

const ARN = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8-v1:0';

test('F4: an ARN-shaped model id shows as the normalised id in the agents, by-model and lever tables, text and JSON; no account part anywhere', () => {
  const req = (min) => ({ session: SID, agent: 'main', ts: T0 + min * M, model: ARN, in: 10, cr: 1000, cw: 500, cw5: 500, cw1: 0, out: 20, think: 0, stop: 'end_turn', kind: 'main-interactive' });
  const prices = { 'claude-opus-4-8': { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 } };
  const m = acc.buildModel({ requests: [req(0), req(1)], agents: new Map(), events: [], spawns: [], prices, models: {} });
  assert.equal(m.agents[0].model, 'claude-opus-4-8');
  assert.deepEqual(m.byModel.map((x) => x.model), ['claude-opus-4-8']);
  assert.equal(/123456789012|arn:/.test(JSON.stringify(m)), false, 'no account identifier in the model data');
  // the session totals do not move: 2 requests x (10 x 10 + 1,000 x 1 + 500 x 12.5 + 20 x 50) = 2 x 8,350 / 1e6 = 0.0167 (the price is looked up by the request's own id, as before)
  near(m.totals.usd, 0.0167);
  // no model at all: "unknown"
  const none = acc.buildModel({ requests: [{ ...req(0), model: null }], agents: new Map(), events: [], spawns: [], prices, models: {} });
  assert.deepEqual(none.byModel.map((x) => x.model), ['unknown']);
});

test('F4: the agents list (ledger) shows the normalised id of an ARN-shaped model, in the rows and in the text; the price is still found', () => {
  const led = ledger.createLedger();
  ledger.noteSpawn(led, { name: 'w1', isTeammate: true, prompt: '' }, { agentId: 'aw1', model: ARN }, 'teammate', T0);
  ledger.noteRequestEnd(led, 'aw1', { u: { in: 10, cr: 90000, cw: 500, cw5: 0, cw1: 500, out: 5 }, stop: 'end_turn', startMs: T0, now: T0 + 1 });
  const rows = ledger.agentRows(led, T0 + 2 * M, { 'claude-opus-4-8': PLAIN });
  const w = rows.find((r) => r.name === 'w1');
  assert.equal(w.model, 'claude-opus-4-8');
  assert.equal(/123456789012|arn:/.test(JSON.stringify(rows) + ledger.formatAgents(rows, { session: 'abcdef1234', now: T0 + 2 * M })), false);
  // the successor prompt names the model the same way
  assert.doesNotMatch(ledger.successorPrompt(led.agents.get('aw1'), T0 + 2 * M).text, /123456789012|arn:/);
});

// ---------------------------------------------------------------- F2: one definition of Claude Code's cost counter

const lim = (session, load, ts, usd) => ({ session, load, ts, usd });

test('F2: the hidden line, the header figure and the --vs-off bill all use the sum of the counter\'s tops: the first reading is not subtracted', () => {
  // one process; readings 0.40 (after the first turn), 1.00, 1.25: Claude Code's figure is the top, 1.25. Transcripts 0.80.
  const records = { limits: [lim(SID, 'L1', '2026-11-20T08:00:00Z', 0.4), lim(SID, 'L1', '2026-11-20T08:05:00Z', 1.0), lim(SID, 'L1', '2026-11-20T08:10:00Z', 1.25)], ping: [] };
  const want = new Set([SID]);
  assert.equal(stats.engineEstimate(records, want), 1.25);
  const h = stats.hiddenRequests({ records, want, transcriptUsd: 0.8 });
  // hidden = 1.25 - 0.80 = 0.45 (the old last-minus-first rule gave 0.85 - 0.80 = 0.05)
  near(h.usd, 0.45);
  near(h.engineUsd, 1.25);
  const model = { agents: [{ session: SID, totals: { usd: 0.8, unpriced: 0 } }] };
  const bill = stats.sessionBills({ sessions: [SID], model, records }).get(SID);
  // the bill is Claude Code's figure: 0.80 + 0.45 + 0 pings = 1.25
  near(bill.actualUsd, 1.25);
  near(bill.hiddenUsd, 0.45);
});

test('F2: pings are inside the counter: the bill is still the counter (transcripts + hidden + pings)', () => {
  const records = { limits: [lim(SID, 'L1', '2026-11-20T08:00:00Z', 0.4), lim(SID, 'L1', '2026-11-20T08:10:00Z', 1.25)], ping: [{ session: SID, usd: 0.1 }] };
  const h = stats.hiddenRequests({ records, want: new Set([SID]), transcriptUsd: 0.8 });
  // 1.25 - 0.80 - 0.10 = 0.35 hidden; 0.80 + 0.35 + 0.10 = 1.25
  near(h.usd, 0.35);
  near(h.pingsUsd, 0.1);
});

test('F2: a resumed session (the counter restarts) sums the segments like the header; a counter that covers less than the transcripts is n/a', () => {
  // process A: 0.50 then 0.90; process B (the resumed one) restarts: 0.10 then 0.20. Header rule: 0.90 + 0.20 = 1.10. Transcripts 0.80: hidden 0.30
  const two = { limits: [lim(SID, 'A', '2026-11-20T08:00:00Z', 0.5), lim(SID, 'A', '2026-11-20T08:05:00Z', 0.9), lim(SID, 'B', '2026-11-20T09:00:00Z', 0.1), lim(SID, 'B', '2026-11-20T09:05:00Z', 0.2)], ping: [] };
  const want = new Set([SID]);
  near(stats.engineEstimate(two, want), 1.1);
  near(stats.hiddenRequests({ records: two, want, transcriptUsd: 0.8 }).usd, 0.3);
  // only the resumed process was read: 0.10, 0.20 (top 0.20) against transcripts of 0.80: the counter covers less: n/a, and the bill is the transcripts
  const only = { limits: [lim(SID, 'B', '2026-11-20T09:00:00Z', 0.1), lim(SID, 'B', '2026-11-20T09:05:00Z', 0.2)], ping: [] };
  const h = stats.hiddenRequests({ records: only, want, transcriptUsd: 0.8 });
  assert.equal(h.usd, null);
  assert.match(h.note, /covers less than the transcripts/);
  const bill = stats.sessionBills({ sessions: [SID], model: { agents: [{ session: SID, totals: { usd: 0.8, unpriced: 0 } }] }, records: only }).get(SID);
  near(bill.actualUsd, 0.8);
  assert.equal(bill.hiddenUsd, null);
});

// ---------------------------------------------------------------- F1: the start prefix is the first request's whole prompt

test('F1: a fresh session writes its prefix (reads nothing): the /clear figure uses that prompt, not 5,500; the status line gives the same figure', () => {
  // first request: 1,000 tokens written at 1h (a fresh session: nothing read); then a 1-minute follow-up (8,000 prompt); then a return
  // after 69 minutes (prompt 9,000, read 1,000 < half of 8,000: the cache lapsed). The return wrote 8,000 x 20 / 1e6 = 0.16.
  const rows = [R(0, { cw1: 1000 }), R(1, { cr: 1000, cw1: 7000 }), R(70, { cr: 1000, cw1: 8000 })];
  const f = adv.coldReturnFacts({ rows, prices: PRICES });
  assert.equal(f.returns, 1);
  near(f.continueUsd, 0.16);
  // the start prefix is the first prompt: 1,000 x 20 / 1e6 = 0.02 ; 0.16 - 0.02 = 0.14 (the 5,500 fallback would give 0.16 - 0.11 = 0.05)
  near(f.clearUsd, 0.14);
  // the status line's own function for the same return: starting over costs 1,000 x 20 / 1e6 = 0.02
  near(hints.clearUsdOf({ model: MODEL, startCtx: 1000, ttl: '1h', prices: PRICES }), 0.02);
  const info = infoOf(adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}) }), 'cold returns');
  assert.match(info.detail, /starting fresh \(\/clear\) would have written about \$0\.14 less/);
  assert.match(info.detail, /a new start = this session's first prompt/);
});

test('F1: the idle-compaction replay reads the start prefix at the first request\'s whole prompt (a fresh session reads nothing)', () => {
  // first prompt 20,000 (all written), then 250,000, then 251,000 (the request before the break), a break of 56 minutes, a return that
  // wrote 248,000 at 1h: 248,000 x 20 / 1e6 = 4.96. Summary size s from the summary model for 251,000.
  const rows = [R(0, { cw1: 20000 }), R(1, { cr: 20000, cw1: 230000 }), R(2, { cr: 250000, cw1: 1000 }), R(58, { cr: 5000, cw1: 248000 })];
  const f = adv.idleCompactionFacts({ rows, prices: PRICES });
  assert.equal(f.unfired, 1);
  const s = sum.summaryOutRange(251000).central;
  // summary request: 251,000 read x 1 + 7,300 x 10 + s x 50 ; what follows: the start prefix 20,000 read x 1 + (s + 15,000) x 20 + 20,000 x 20 (the re-read)
  const summary = (251000 * 1 + 7300 * 10 + s * 50) / 1e6;
  const post = (20000 * 1 + (s + 15000) * 20 + 20000 * 20) / 1e6;
  near(f.replayUsd.central, 4.96 - summary - post);
});

test('F1: the first request that read part of its prompt counts its whole size; only an unknown (empty) prompt falls back to 5,500', () => {
  // first prompt: 500 input + 30,000 read + 2,000 written = 32,500 tokens; return wrote 396,000 x 20 / 1e6 = 7.92 ; start 32,500 x 20 / 1e6 = 0.65
  const rows = [R(0, { inp: 500, cr: 30000, cw1: 2000 }), R(70, { cr: 5000, cw1: 396000 })];
  near(adv.coldReturnFacts({ rows, prices: PRICES }).clearUsd, 7.92 - 0.65);
  // a first request with an empty prompt: the fallback 5,500 x 20 / 1e6 = 0.11 ; 7.92 - 0.11 = 7.81
  const empty = [R(0, {}), R(1, { cw1: 400000 }), R(70, { cr: 5000, cw1: 396000 })];
  near(adv.coldReturnFacts({ rows: empty, prices: PRICES }).clearUsd, 7.81);
});
