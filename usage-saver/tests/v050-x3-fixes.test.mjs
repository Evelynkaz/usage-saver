// Round X3 (cross-review of the release candidate): one test group per item. Every expected figure is derived by hand in its comment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as stats from '../scripts/stats.mjs';
import * as acc from '../lib/accounting.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as audit from '../scripts/audit.mjs';
import * as adv from '../lib/advice.mjs';
import * as ledger from '../lib/ledger.mjs';
import { modLines } from './mod-fake.mjs';
import { setup, start, request as hreq, settle } from './wp7-hints-kit.mjs';
import { ROOT, tmpDir, rm, write, DEFAULTS, isolatedEnv } from './helpers.mjs';

// ---------------------------------------------------------------- P7: the tool deferral is never credited with a cache hit it did not cause

// haiku 5.5 list prices ($ per million tokens): input 0.1, output 0.5, cache read 0.01, 1-hour cache write 0.2.
const PRICES = DEFAULTS.stats.pricesPerMTok;
const dietEv = { component: 'prefix', action: 'diet', session: 's', agent: null, ts: 1000, loop: 'main', estSavedTokens: 4384, sharedPrefixBase: 12067, pool: { deferred: ['Workflow', 'ScheduleWakeup', 'ListAgents'] } };
const dietReq = (i, cr) => ({ session: 's', agent: 'main', ts: 1000 + i, model: 'claude-haiku-5-5', in: 2, cr, cw: 100, cw1: 100, cw5: 0, out: 50, uses: [] });

test('P7: the second run of a batch (its first request reads its predecessor\'s whole deferred prefix, 12,067 - 4,384 = 7,683 tokens): the counter-cost is 0, not a credit', () => {
  const row = acc.dietRow(dietEv, [0, 1, 2].map((i) => dietReq(i, 7683)), PRICES);
  // the old term: (7683 - 12067) x 0.01 + (12067 - 4384 - 7683) x 0.2 = -43.84 + 0 = -43.84 millionths of a dollar: a credit. Now 0.
  assert.equal(row.usdCounter, 0);
  // saved: requests 2 and 3 each read the 4,384 tokens at 0.01: 4384 x 0.01 x 2 = 87.68 millionths; net = 87.68 millionths
  near(row.usdSaved, 87.68e-6);
  // the session: per request 2 x 0.1 + 7683 x 0.01 + 100 x 0.2 + 50 x 0.5 = 0.2 + 76.83 + 20 + 25 = 122.03; three requests 366.09 millionths
  assert.ok(row.usdSaved - row.usdCounter < 366.09e-6, 'the net is below the whole session\'s cost');
});

test('P7: a first request that read nearly all the shared prefix (12,000 of 12,067) cannot make a negative counter either; a cold run (0) is unchanged', () => {
  // 12000: (12000 - 12067) x 0.01 + (12067 - 4384 - 12000) x 0.2 = -0.67 - 863.4 = -864.07 millionths: clamped to 0
  assert.equal(acc.dietRow(dietEv, [0, 1].map((i) => dietReq(i, 12000)), PRICES).usdCounter, 0);
  // cold, first request reads 0: (0 - 12067) x 0.01 + (12067 - 4384 - 0) x 0.2 = -120.67 + 1536.6 = 1415.93 millionths (as before)
  near(acc.dietRow(dietEv, [0, 1].map((i) => dietReq(i, i ? 7683 : 0)), PRICES).usdCounter, 1415.93e-6);
});

test('P7: a first request that read MORE than the shared base (13,000 against 12,067): the measured difference (933 tokens) and n/a dollars; the table says why', () => {
  const row = acc.dietRow(dietEv, [0, 1].map((i) => dietReq(i, 13000)), PRICES);
  assert.equal(row.readOverBase, 933);
  assert.equal(row.usdSaved, null);
  assert.equal(row.usdCounter, null);
  assert.equal(row.tokensKeptOut, 4384);
  const groups = acc.sumLevers([{ ...row, usdNet: null }], (r) => ({ lever: r.lever }));
  assert.equal(groups[0].usdNet, null);
  assert.equal(groups[0].usdSaved, null);
  assert.equal(groups[0].unclear, 1);
  assert.equal(groups[0].unpriced, 0, 'a priced event whose dollars cannot be told is not "unpriced" (round X5, G1)');
  assert.equal(groups[0].readOverBase, 933);
  const L = [];
  stats.leverTable(L, groups, []);
  assert.match(L.join('\n'), /diet: 1 loop\(s\) read 933 tokens more than the shared base on their first request/);
  assert.doesNotMatch(L.join('\n'), /without a price/);
});

// ---------------------------------------------------------------- R2: a lapsed wake is an agent loop's, not the user's own return

test('R2: the advice counter counts the lapsed wakes of agent loops only; the main conversation (agent null) is the user\'s own return', () => {
  const ev = (agent, usd) => ({ component: 'advice', action: 'lapsed-wake', agent, wakeUsd: usd, advised: true });
  // events: main (null) 0.25, main ('main') 0.5, an agent 'a1' 1.0, an agent 'a2' 2.0: only the two agents count: 2 wakes, 1.0 + 2.0 = 3.0
  const c = acc.adviceCounters([ev(null, 0.25), ev('main', 0.5), ev('a1', 1.0), ev('a2', 2.0)]);
  assert.equal(c.lapsedWakes, 2);
  assert.equal(c.lapsedWakeUsd, 3.0);
  assert.equal(c.lapsedAdvised, 2);
  // a session with only its own return: none
  assert.equal(acc.adviceCounters([ev(null, 0.25)]).lapsedWakes, 0);
});

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

// ---------------------------------------------------------------- R1: --since and the cost counter

test('R1: --since inside a session: the counter holds spend from before the cut, so the hidden line, the header estimate and the bill do not use it', async () => {
  const base = tmpDir('ms-x3-r1-');
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    const sid = 'sess-r1';
    const old = '2026-11-20T08:00:00.000Z';
    const fresh = '2026-11-20T10:00:00.000Z';
    const since = '2026-11-20T09:00:00.000Z';
    const row = (o) => JSON.stringify(o);
    // two tiny requests (1 input + 1 output token each: a fraction of a cent), one before and one after the cut
    const lines = [old, fresh].map((ts, i) => row({ type: 'assistant', timestamp: ts, message: { id: `m${i}`, model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'x' }] } }));
    write(path.join(cfg, 'projects', '-w', `${sid}.jsonl`), lines.join('\n') + '\n');
    // the counter is a running total of the session: 1.00 before the cut, 1.05 after it. The spend before the cut is 1.00 and is not in the selection.
    const lim = (ts, usd) => row({ t: 'limits', v: 1, ts, session: sid, load: 'L1', usd, rate: [] });
    write(path.join(data, 'telemetry', sid, 'l-0.jsonl'), [lim(old, 1.0), lim(fresh, 1.05)].join('\n') + '\n');
    write(path.join(data, 'events.jsonl'), row({ ts: fresh, session: sid, agent: null, component: 'session', action: 'start' }) + '\n');
    const env = { HOME: base, CLAUDE_CONFIG_DIR: cfg };
    // without --since the session is whole: the counter 1.05 against transcripts of a fraction of a cent: a hidden figure of about a dollar
    const whole = await stats.buildReport(stats.parseArgs(['--session', sid, '--data', data]), env);
    assert.ok(whole.hidden.usd > 1.0, `whole session: hidden ${whole.hidden.usd}`);
    // with --since the selection starts inside the session: n/a, with the reason; the header has no estimate; the bill is the transcripts
    const rep = await stats.buildReport(stats.parseArgs(['--since', since, '--data', data, '--vs-off']), env);
    assert.equal(rep.totals.requests, 1);
    assert.equal(rep.hidden.usd, null);
    assert.match(rep.hidden.note, /the selection starts inside the session: the counter holds spend from before --since/);
    assert.equal(rep.claudeEstimateUsd, null);
    const text = stats.formatReport(rep);
    assert.match(text, /hidden requests \(summaries, precomputes\): n\/a \(the selection starts inside the session/);
    assert.doesNotMatch(text, /Claude Code's estimate/);
    // the bill: transcripts only (no hidden, no counter)
    const bill = stats.sessionBills({ sessions: [sid], model: { agents: [{ session: sid, totals: { usd: 0.004, unpriced: 0 } }] }, records: { limits: [{ session: sid, load: 'L1', ts: fresh, usd: 1.05 }], ping: [] }, startedBefore: new Set([sid]) }).get(sid);
    near(bill.actualUsd, 0.004);
    assert.equal(bill.hiddenUsd, null);
    // a session that began inside the selection is unchanged (hidden = counter - transcripts)
    const fine = stats.sessionBills({ sessions: [sid], model: { agents: [{ session: sid, totals: { usd: 0.8, unpriced: 0 } }] }, records: { limits: [{ session: sid, load: 'L1', ts: fresh, usd: 1.25 }], ping: [] }, startedBefore: new Set() }).get(sid);
    near(fine.actualUsd, 1.25);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- P1, P2: the smoke's numbers

async function oneRequestSession(counterUsd) {
  const base = tmpDir('ms-x3-p1-');
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    const sid = 'sess-p1';
    // one haiku 5.5 request of 40,000 input tokens: 40000 x 0.1 / 1e6 = $0.0040 exactly
    write(path.join(cfg, 'projects', '-w', `${sid}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: '2026-11-20T10:00:00.000Z', message: { id: 'm1', model: 'claude-haiku-5-5', usage: { input_tokens: 40000, output_tokens: 0 }, content: [{ type: 'text', text: 'x' }] } }) + '\n');
    write(path.join(data, 'telemetry', sid, 'l-0.jsonl'), JSON.stringify({ t: 'limits', v: 1, ts: '2026-11-20T10:00:00.000Z', session: sid, load: 'L1', usd: counterUsd, rate: [] }) + '\n');
    const rep = await stats.buildReport(stats.parseArgs(['--session', sid, '--data', data]), { HOME: base, CLAUDE_CODE_NONE: '', CLAUDE_CONFIG_DIR: cfg });
    return { rep, text: stats.formatReport(rep) };
  } finally {
    rm(base);
  }
}

test('P1: the engine counter $0.0005 below the transcripts $0.0040 (within its rounding): no equation that does not hold', async () => {
  const { rep, text } = await oneRequestSession(0.0005);
  near(rep.totals.usd, 0.004);
  assert.equal(rep.hidden.usd, 0);
  const line = text.split('\n').find((l) => l.startsWith('hidden requests'));
  assert.ok(line, text);
  assert.doesNotMatch(line, /=/, line);
  assert.match(line, /none seen \(the engine cost counter \$0\.0005 is not above the transcripts \$0\.0040 plus keep-alive pings \$0\.0000 \(within its rounding\)/);
  // round X5, G7: a counter that prints the same four decimals as the transcripts (0.00399 and 0.0040 both print $0.0040) is never "below" them
  const same = await oneRequestSession(0.00399);
  const sameLine = same.text.split('\n').find((l) => l.startsWith('hidden requests'));
  assert.match(sameLine, /the engine cost counter \$0\.0040 is not above the transcripts \$0\.0040/);
  assert.doesNotMatch(sameLine, /is below/);
  // 0.0045 against 0.0040: the equation holds: $0.0005 = $0.0045 - $0.0040 - $0.0000
  const ok = await oneRequestSession(0.0045);
  near(ok.rep.hidden.usd, 0.0005, 1e-9);
  assert.match(ok.text, /hidden requests \(summaries, precomputes\): \$0\.0005 = engine cost counter \$0\.0045 - transcripts \$0\.0040 - keep-alive pings \$0\.0000/);
});

test('P2 (round X5, G3: the three-decimal branch is gone): a saving under half a cent prints "$0.00 = n/a (under a cent)" through the real function; larger and zero figures keep two decimals', () => {
  const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
  const requests = Array.from({ length: 60 }, (_, i) => ({ session: 's1', agent: null, ts: T0 + i * 60000, model: 'claude-opus-5-5', in: 10, cr: i ? 30000 + 6000 * (i - 1) : 0, cw: i ? 6000 : 30000, cw5: 0, cw1: i ? 6000 : 30000, out: 800, think: 300, compact: null }));
  const applied = { ts: new Date(T0 - 1000).toISOString(), session: 's1', agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } };
  const input = cf.inputsFrom({ requests, events: [applied], prices: DEFAULTS.stats.pricesPerMTok });
  const sc = cf.scenario(input, cf.CENTRAL);
  const billed = sc.usd - sc.parts.summary;
  const v = cf.counterfactual(input, { transcriptUsd: billed, actualUsd: billed });
  // this replay saves nothing the cent shows (the real result: saving 0, no share): the line says so, in the one honest form
  assert.deepEqual([v.saving.central, v.savingShare, v.savingShareRange], [0, null, null]);
  const text = cf.formatCounterfactual(v).join('\n');
  const line = text.split('\n').find((l) => l.includes('saving (estimate) ='));
  assert.match(line, /: \$0\.00 = n\/a \(under a cent\) \(range \$0\.00 to \$0\.00\)/);
  assert.doesNotMatch(text, /<\$0\.001|\$0\.00[1-9]/, 'no three-decimal figure');
  // larger figures (rounded to the cent upstream) keep two decimals
  const big = cf.formatCounterfactual({ ...v, saving: { central: 0.5, lo: 0, hi: 12.35 }, savingShare: 4, savingShareRange: [1, 9] }).join('\n');
  assert.match(big, /: \$0\.50 = 4% \(range \$0\.00 to \$12\.35, 1% to 9%\)/);
});

// ---------------------------------------------------------------- P8: only the tools the plugin deferred in these sessions

test('P8: a headless session whose diet deferred ListAgents, ScheduleWakeup and Workflow (no Artifact tool): no "deferred by the plugin: Artifact"', () => {
  const reqs = [{ session: 's1', uses: [{ tool: 'Read' }] }];
  const dietEvent = (deferred) => ({ component: 'prefix', action: 'diet', session: 's1', pool: { deferred } });
  assert.deepEqual(stats.watchedUses(reqs, [dietEvent(['ListAgents', 'ScheduleWakeup', 'Workflow'])]).deferredByPlugin, []);
  assert.deepEqual(stats.watchedUses(reqs, []).deferredByPlugin, []);
  // an interactive session whose diet did defer Artifact (and a second event: the union of the selection)
  assert.deepEqual(stats.watchedUses(reqs, [dietEvent(['ListAgents']), dietEvent(['Artifact', 'Workflow'])]).deferredByPlugin, ['Artifact']);
});

// ---------------------------------------------------------------- P6: the listing event counts what the usage summary carries

test('P6: the summary of Claude Code 2.1.332 (skills: totalSkills / skillFrontmatter, slashCommands: totalCommands): the event carries the real counts; a section with no count carries tokens only, never n 0', async () => {
  const s = setup({
    breakdownExtra: {
      skills: { totalSkills: 34, includedSkills: 34, tokens: 6505, skillFrontmatter: [{ name: 'secret-skill-name', tokens: 100 }, { name: 'other', tokens: 200 }] },
      slashCommands: { totalCommands: 33, includedCommands: 33, tokens: 1111 },
      agents: [{ name: 'my-private-agent', tokens: 300 }, { name: 'second', tokens: 100 }],
      mcpTools: { tokens: 40 },
      memoryFiles: [],
      totalTokens: 26957,
    },
  });
  await start(s);
  await hreq(s, { prompt: 20000 });
  await settle();
  const ev = modLines(s.st, s.f.written).filter((e) => e && e.component === 'prefix' && e.action === 'listing');
  assert.equal(ev.length, 1, JSON.stringify(ev));
  // counts: 34 skills (totalSkills), 33 commands (totalCommands), 2 agents (the rows); tokens as given
  assert.deepEqual(ev[0].skills, { n: 34, tokens: 6505 });
  assert.deepEqual(ev[0].slashCommands, { n: 33, tokens: 1111 });
  assert.deepEqual(ev[0].agents, { n: 2, tokens: 400 });
  // no count at all in the tool definitions: tokens only
  assert.deepEqual(ev[0].mcpTools, { tokens: 40 });
  assert.doesNotMatch(JSON.stringify(ev[0]), /secret|private/);
  // the audit line prints the counts it has and tokens only for the rest
  const detail = (listing) => adv.opportunityOf({ rows: [{ session: 's1', agent: 'main', ts: 1, model: 'claude-haiku-5-5', in: 10, cr: 0, cw: 20000, cw1: 20000, cw5: 0, out: 1, think: 0, stop: 'end_turn', kind: 'main-interactive' }], prices: PRICES, lookup: () => null, events: [{ component: 'prefix', action: 'listing', session: 's1', ts: '2026-11-20T08:00:00.000Z', ...listing }] }).info.find((r) => r.check === 'start prefix').detail;
  const d = detail({ skills: { n: 34, tokens: 6505 }, mcpTools: { tokens: 40 } });
  assert.match(d, /listed in it: skills 34 \(6,505 tokens\), tool definitions \(40 tokens\);/);
  assert.doesNotMatch(d, /skills 0|tool definitions 0/);
});

// ---------------------------------------------------------------- Q1: "at most" / "at least" by the pair of lifetimes

test('Q1: the word for the unseen part of the main TTL figure follows the pair (applied, default): shorter -> saving at most, cost at least; longer -> saving at least, cost at most; zero: none', () => {
  assert.equal(cf.mainTtlWord(0.9, 'shorter'), 'at most');
  assert.equal(cf.mainTtlWord(-0.9, 'shorter'), 'at least');
  assert.equal(cf.mainTtlWord(0.9, 'longer'), 'at least');
  assert.equal(cf.mainTtlWord(-0.9, 'longer'), 'at most');
  assert.equal(cf.mainTtlWord(0, 'shorter'), '');
  assert.equal(cf.mainTtlWord(0, 'longer'), '');
  assert.equal(cf.mainTtlWord(0.9, null), '');
  const loop = (mainTtl, defaultTtl) => ({ mainTtl, defaultTtl, linked: false });
  assert.equal(cf.mainTtlDirOf([loop('5m', '1h')]), 'shorter');
  assert.equal(cf.mainTtlDirOf([loop('1h', '5m')]), 'longer');
  assert.equal(cf.mainTtlDirOf([loop('1h', '5m'), loop('5m', '1h')]), null, 'a mix has no direction');
  assert.equal(cf.mainTtlDirOf([loop('5m', '5m')]), null, 'the same lifetime changes nothing');
  assert.equal(cf.mainTtlDirOf([{ ...loop('5m', '1h'), linked: true }]), null, 'a linked run has no unseen part');
});

test('Q1: one unlinked run at 1 hour against an account default of 5 minutes: a cost, "at most", in the row and the assumptions line; at 5 minutes against 1 hour (subscription) a saving, "at most"', () => {
  const T0 = Date.UTC(2026, 10, 24, 10, 0, 0);
  const prices = DEFAULTS.stats.pricesPerMTok;
  const applied = (v) => ({ ts: new Date(T0 - 1000).toISOString(), session: 's2', agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_PROMPT_CACHE_TTL: v, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: v }, set: ['CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'], reSet: [], kept: [] });
  // opus 5.5 public prices ($ per million): 5-minute write 5.00, 1-hour write 8.00. One request of 300,000 prompt tokens, nothing read.
  const first = (ttl) => [{ session: 's2', agent: null, ts: T0, model: 'claude-opus-5-5', in: 0, cr: 0, cw: 300000, cw5: ttl === '5m' ? 300000 : 0, cw1: ttl === '1h' ? 300000 : 0, out: 0, think: 0, compact: null }];
  const subscription = [{ t: 'limits', session: 's2', ts: new Date(T0).toISOString(), rate: [{ kind: 'five_hour', pct: 10 }] }];
  // longer: the plugin wrote at 1 hour: 300000 x 8.00 / 1e6 = $2.40; the default 5 minutes would have written 300000 x 5.00 / 1e6 = $1.50: lever 1.50 - 2.40 = -$0.90 (a cost)
  const longer = cf.counterfactual(cf.inputsFrom({ requests: first('1h'), events: [applied('1h')], prices }), {});
  assert.equal(longer.levers.mainTtl.central, -0.9);
  const lt = cf.formatCounterfactual(longer).join('\n');
  assert.match(lt, /main TTL\s+-\$0\.90 .*a cost of at most, estimate: 1 session\(s\)/);
  assert.ok(longer.assumptions.includes("the saving includes main TTL as a cost of at most its row's figure (see its row)"), longer.assumptions.join('|'));
  // shorter: 5 minutes applied, default 1 hour (a subscription): written at 5m $1.50 against $2.40: +$0.90, "at most"
  const shorter = cf.counterfactual(cf.inputsFrom({ requests: first('5m'), events: [applied('5m')], limits: subscription, prices }), {});
  assert.equal(shorter.levers.mainTtl.central, 0.9);
  assert.match(cf.formatCounterfactual(shorter).join('\n'), /main TTL\s+\+\$0\.90 .*at most, estimate: 1 session\(s\)/);
  assert.ok(shorter.assumptions.includes('the saving includes main TTL at most (see its row)'));
});

// ---------------------------------------------------------------- Y8: only rows that carry a figure say "can cover the same requests"

test('Y8: a model without a price (cache-lifetime row n/a, cold-returns line n/a): neither row says the figures can cover the same requests', () => {
  const plain = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
  const R = (min, o) => ({ session: 's1', agent: 'main', ts: Date.UTC(2026, 10, 20, 8, 0, 0) + min * 60000, model: o.model, in: o.inp || 0, cr: 0, cw: o.cw5, cw5: o.cw5, cw1: 0, out: 0, think: 0, stop: 'end_turn', kind: 'main-interactive' });
  const SAME = /cover the same requests/;
  // priced: both rows carry a figure and both say it
  const priced = adv.opportunityOf({ rows: [R(0, { cw5: 2000, model: 'claude-testmodel-1' }), R(10, { inp: 1900, cw5: 100, model: 'claude-testmodel-1' })], prices: { 'claude-testmodel-1': plain }, lookup: () => null });
  assert.match(priced.rows.find((r) => r.check === 'cache lifetime').detail, SAME);
  assert.match(priced.info.find((r) => r.check === 'cold returns').detail, SAME);
  // no price for the model: both rows state n/a and no figure: no sentence
  const none = adv.opportunityOf({ rows: [R(0, { cw5: 2000, model: 'claude-noprice-9' }), R(10, { inp: 1900, cw5: 100, model: 'claude-noprice-9' })], prices: { 'claude-testmodel-1': plain }, lookup: () => null });
  const cold = none.info.find((r) => r.check === 'cold returns');
  assert.ok(cold, 'the cold-returns line is there');
  assert.match(cold.detail, /n\/a \(no price for the model\)/);
  assert.doesNotMatch(cold.detail, SAME);
  for (const r of none.rows) assert.doesNotMatch(r.detail, SAME, r.check);
});

// ---------------------------------------------------------------- Y6: the stored model id keeps its 80-character clip

test('Y6: a model id of 200 characters is stored clipped to 80; a normal id and an ARN-shaped one are stored as before', () => {
  const T0 = 1_000_000;
  const led = ledger.createLedger();
  const long = `claude-opus-4-8-${'x'.repeat(184)}`; // 16 + 184 = 200 characters
  ledger.noteSpawn(led, { name: 'w1', isTeammate: true, prompt: '' }, { agentId: 'a1', model: long }, 'teammate', T0);
  ledger.noteSpawn(led, { name: 'w2', isTeammate: true, prompt: '' }, { agentId: 'a2', model: 'claude-haiku-5-5' }, 'teammate', T0);
  assert.equal(long.length, 200);
  assert.equal(led.agents.get('a1').model.length, 80);
  assert.equal(led.agents.get('a1').model, long.slice(0, 80));
  assert.equal(led.agents.get('a2').model, 'claude-haiku-5-5');
});

// ---------------------------------------------------------------- Y5: a fixture whose saving is at least a cent has a share inside its range

test('Y5: a 120-request session on opus 5.5 with a 433,000 window applied: a saving of $2.24 (at least a cent): its share is a number and lies inside its printed range', () => {
  const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
  const requests = Array.from({ length: 120 }, (_, i) => ({ session: 's1', agent: null, ts: T0 + i * 60000, model: 'claude-opus-5-5', in: 10, cr: i ? 30000 + 6000 * (i - 1) : 0, cw: i ? 6000 : 30000, cw5: 0, cw1: i ? 6000 : 30000, out: 800, think: 300, compact: null }));
  const applied = { ts: new Date(T0 - 1000).toISOString(), session: 's1', agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } };
  const input = cf.inputsFrom({ requests, events: [applied], prices: DEFAULTS.stats.pricesPerMTok });
  const sc = cf.scenario(input, cf.CENTRAL);
  const billed = sc.usd - sc.parts.summary;
  const v = cf.counterfactual(input, { transcriptUsd: billed, actualUsd: billed });
  // the figures as the report prints them: replay with the plugin $14.77, no plugin $17.01, saving 17.01 - 14.77 = $2.24, share 2.24 / 17.01 = 13.2%
  assert.equal(v.saving.central, 2.24);
  assert.ok(v.saving.central >= 0.01);
  assert.equal(v.off.central, 17.01);
  assert.equal(v.savingShare, 13.2);
  assert.ok(v.savingShareRange[0] <= v.savingShare && v.savingShare <= v.savingShareRange[1], JSON.stringify(v.savingShareRange));
  assert.match(cf.formatCounterfactual(v).join('\n'), /saving \(estimate\) = no plugin - replay with the plugin: \$2\.24 = 13\.2% \(range \$1\.89 to \$2\.83, 11\.1% to 16\.\d%\)/);
});

// ---------------------------------------------------------------- Y3: "user" in a text a user meets

test('Y3: the description written into a new overlay file says "Your per-cell overrides"', () => {
  const base = tmpDir('ms-x3-y3-');
  try {
    const data = path.join(base, 'data');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, 'set-cell', '--family', 'mythos', '--kind', 'teammate', 'rules.level=strong'], { encoding: 'utf8', env: isolatedEnv(base, {}) });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const file = JSON.parse(fs.readFileSync(path.join(data, 'policy.json'), 'utf8'));
    assert.match(file.description, /^Your per-cell overrides \(usage-saver policy overlay\)/);
    assert.doesNotMatch(JSON.stringify(file), /user/i);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- Y2: the example overlay's description matches its rules

test('Y2: the keep-window example overlay has no teams condition in its rules and none described in its description', () => {
  const f = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8'));
  assert.equal(f.rules.length, 2);
  // X6 F4: the one sentence about the teammate window is allowed (it pins x5-part2 G6); no other talk of teams or long-agent classes
  assert.doesNotMatch(f.description.replace(' (with agent teams on, the teammate window, 433000, is used instead)', ''), /with agent teams on|long-agent classes/);
  assert.ok(f.rules.every((r) => !('teams' in r.when)), 'no rule has a teams condition');
});

// ---------------------------------------------------------------- P10: the idle-compaction row says what counts as a break

test('P10: a 62-minute break at 161,000 tokens is below the default 200,000: the row says what a break needs, never "no long break"', () => {
  const M = 60000;
  const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
  const plain = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
  const R = (min, o) => ({ session: 's1', agent: 'main', ts: T0 + min * M, model: 'claude-testmodel-1', in: 0, cr: 0, cw: o.cw1, cw5: 0, cw1: o.cw1, out: 0, think: 0, stop: 'end_turn', kind: 'main-interactive' });
  const rows = [R(0, { cw1: 161000 }), R(62, { cw1: 161500 })];
  const lookup = () => null;
  const opp = adv.opportunityOf({ rows, prices: { 'claude-testmodel-1': plain }, lookup, flags: { idleCompaction: false } });
  const row = opp.rows.find((r) => r.check === 'idle compaction');
  assert.equal(row.level, 'ok');
  assert.match(row.detail, /no break of an hour or more at a context of 200,000 tokens or more in your records yet/);
  assert.doesNotMatch(row.detail, /no long break/);
  // the user's own minimum shows instead
  const low = adv.opportunityOf({ rows: [R(0, { cw1: 90000 }), R(62, { cw1: 90500 })], prices: { 'claude-testmodel-1': plain }, lookup: (n) => (n === 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS' ? { value: '150000', source: 'env' } : null), flags: { idleCompaction: false } });
  assert.match(low.rows.find((r) => r.check === 'idle compaction').detail, /at a context of 150,000 tokens or more/);
});

// ---------------------------------------------------------------- P9: a solo session's break is the person's own return

test('P9: a solo main session that idled 62 minutes at 161,000 tokens: the audit gives no agent-handoff advice; the lifecycle line says "your returns"', async () => {
  const base = tmpDir('ms-x3-p9-');
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    const sid = 'sess-p9';
    const row = (ts, i, cr, cw) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id: `m${i}`, model: 'claude-haiku-5-5', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw } }, content: [{ type: 'text', text: 'x' }] } });
    // 161,000 tokens written at 10:00, then 62 minutes later (past the 1-hour cache) the whole context written again
    write(path.join(cfg, 'projects', '-w', `${sid}.jsonl`), [row('2026-11-20T10:00:00.000Z', 1, 0, 161000), row('2026-11-20T11:02:00.000Z', 2, 0, 161500)].join('\n') + '\n');
    write(path.join(data, 'events.jsonl'), JSON.stringify({ ts: '2026-11-20T10:00:00.000Z', session: sid, agent: null, component: 'session', action: 'start' }) + '\n');
    const rep = await stats.buildReport(stats.parseArgs(['--session', sid, '--data', data]), { HOME: base, CLAUDE_CONFIG_DIR: cfg });
    assert.equal(rep.lifecycle.lapses.wakes, 0, 'no agent was woken');
    assert.equal(rep.lifecycle.lapses.returns, 1, 'the person returned after the cache lapsed');
    const a = audit.buildAudit(rep, DEFAULTS.stats.pricesPerMTok);
    assert.equal(a.recommendations.find((x) => x.topic === 'lapse'), undefined);
    const text = audit.formatAudit(a);
    assert.doesNotMatch(text, /handoff file in spawn prompts|stale-wake lines, or turn refuse-once/);
    assert.match(text, /your returns after the cache lapsed 1/);
    assert.match(text, /Cold returns/i, 'the cold-returns section is the advice for a return');
  } finally {
    rm(base);
  }
});
