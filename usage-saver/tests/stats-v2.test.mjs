// stats-v2: the report over the synthetic fixture (tests/fixtures/b5-synthetic, written by
// plugin-v3/tools/b5-fixtures.mjs): every counter against a value computed here by hand from the fixture
// and the price table; the views, --since, --json and the arguments on stdin through the real script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as stats from '../scripts/stats.mjs';
import * as acc from '../lib/accounting.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, isolatedEnv } from './helpers.mjs';

const FX = path.join(ROOT, 'tests', 'fixtures', 'b5-synthetic');
const SID = 'b5000000-0000-4000-8000-000000000001';
const MAIN = path.join(FX, 'transcript', `${SID}.jsonl`);
const DATA = path.join(FX, 'data');
const ENV = { CLAUDE_CONFIG_DIR: path.join(FX, 'no-config'), USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' };
const P = DEFAULTS.stats.pricesPerMTok;
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);

let rep;
async function report() {
  if (!rep) rep = await stats.buildReport({ transcript: MAIN, data: DATA }, ENV);
  return rep;
}

test('totals and agents: requests deduplicated per message id across the main and subagent files; cost from the one price table', async () => {
  const r = await report();
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(r.source, { [SID]: 'transcript' });
  assert.equal(r.totals.requests, 13);
  assert.equal(r.totals.thinkRequests, 13);
  const a = Object.fromEntries(r.agents.map((x) => [x.agent, x]));
  assert.deepEqual(Object.keys(a).sort(), ['a1', 'atm', 'main']);
  assert.equal(a.main.kind, 'main-interactive');
  assert.equal(a.a1.kind, 'subagent-oneshot', 'from the mod spawn event');
  assert.equal(a.atm.kind, 'teammate');
  assert.equal(a.atm.agentType, 'm1-zone');
  assert.equal(a.a1.effort, 'xhigh', 'the effort its requests carried');
  assert.equal(a.atm.effort, 'medium', 'as sent, not the spawn-time guess in the rules event');
  assert.equal(a.a1.level, 'full');
  assert.equal(a.main.ttl, '1h');
  assert.equal(a.a1.ttl, '5m');
  // Main on Opus 5.5 (1h writes): by hand.
  const main = (2 * 4 + 20000 * 8 + 100 * 20) + (2 * 4 + 20000 * 0.2 + 1000 * 8 + 50 * 20) + (2 * 4 + 21000 * 0.2 + 2000 * 8 + 20 * 20) + (2 * 4 + 23000 * 8 + 30 * 20);
  near(a.main.totals.usd, main / 1e6, 'main cost');
  assert.equal(a.main.totals.think, 50);
  assert.equal(a.a1.totals.thinkPerReq, 100);
  assert.equal(a.atm.totals.maxCtx, 452002);
});

test('levers: rules carried from where each text landed; spill kept-out tokens minus its read-backs; outline minus the ranged read; guard and switches counted', async () => {
  const r = await report();
  // The rows themselves (unrounded; each agent has one row per lever here); the summed views round to 1e-6.
  const by = Object.fromEntries(r.levers.rows.map((x) => [`${x.agent}/${x.lever}`, x]));
  for (const x of r.levers.byAgent) assert.ok(Math.abs(x.usdNet - by[`${x.agent}/${x.lever}`].usdNet) < 1e-6, 'the per-agent view sums the rows');
  const f = P['claude-fable-5-2'];
  const o = P['claude-opus-5-5'];
  const hk = P['claude-haiku-5-5'];
  // rules: main 189 tokens, 4 later requests on a 1h cache; a1 442 tokens, 5 later on 5m; atm 189, 4 later on 5m
  // (2 of them before its compaction).
  near(by['main/rules'].usdAdded, (189 * (o.cacheWrite1h + o.cacheRead * 3)) / 1e6, 'main rules');
  near(by['a1/rules'].usdAdded, (442 * (f.cacheWrite5m + f.cacheRead * 4)) / 1e6, 'a1 rules');
  // B5 review F1: atm's third later request follows its compaction, which removed the text: the carry
  // stops there (one write, one read), not at the end of the list.
  // WP5 round 6a: each later request at the card of its own prompt. atm is on Haiku 5.5: the write (its first later
  // request) is under 100,000 prompt tokens, the one read is above (the agent's context reaches 452,002): that read is
  // at the long card's 0.05, not the base card's 0.01: 189 x (0.125 + 0.05) = 33.075 (was 189 x (0.125 + 0.01) = 25.515).
  near(by['atm/rules'].usdAdded, (189 * (hk.cacheWrite5m + hk.longPrompt.cacheRead * 1)) / 1e6, 'atm rules');
  // spill: 22,400 chars kept out = 10,000 tokens, 4 later requests; read back whole (30,000 chars, carried
  // from s3: 3 later) and searched (200 chars, from s4: 2 later).
  const spill = by['a1/spill'];
  assert.equal(Math.round(spill.tokensKeptOut), 10000);
  near(spill.usdSaved, (10000 * (f.cacheWrite5m + f.cacheRead * 3)) / 1e6, 'spill saved');
  assert.equal(spill.readBacks, 2);
  // B3 review F7: + each read-back's own request (s2: context 31,002 read again + 100 output; s3: 44,502 + 200).
  const trips = (31002 * f.cacheRead + 100 * f.output + 44502 * f.cacheRead + 200 * f.output) / 1e6;
  near(spill.usdCounter, ((30000 / 2.24) * (f.cacheWrite5m + f.cacheRead * 2) + (200 / 2.24) * (f.cacheWrite5m + f.cacheRead * 1)) / 1e6 + trips, 'spill counter');
  near(spill.usdNet, spill.usdSaved - spill.usdCounter, 'spill net');
  // outline: (48,000 - 2,400) chars kept out at 5 s (3 later requests, 1h); the ranged read (4,480 chars) from m2b on.
  const ol = by['main/outline'];
  near(ol.usdSaved, ((45600 / 2.24) * (o.cacheWrite1h + o.cacheRead * 2)) / 1e6, 'outline saved');
  near(ol.usdCounter, ((4480 / 2.24) * (o.cacheWrite1h + o.cacheRead * 1)) / 1e6 + (21002 * o.cacheRead + 50 * o.output) / 1e6, 'outline counter (B3 review F7: + the ranged Read\'s request, m2)');
  assert.equal(by['main/guard'].events, 1);
  assert.equal(by['main/switches'].events, 1);
  // The other session's rules event is not counted; per lever totals add up the agents.
  const rules = r.levers.byLever.find((x) => x.lever === 'rules');
  assert.equal(rules.events, 3);
  assert.equal(rules.tokensAdded, 189 + 442 + 189);
  // Per cell and per model carry the same rows.
  assert.ok(r.levers.byCell.some((x) => x.family === 'fable' && x.kind === 'subagent-oneshot' && x.lever === 'spill'));
  assert.ok(r.levers.byModel.some((x) => x.model === 'claude-opus-5-5' && x.lever === 'outline'));
});

test('thinking and output per request by rule level, per cell and per model', async () => {
  const r = await report();
  const lv = r.byLevel.find((x) => x.family === 'fable');
  assert.deepEqual([lv.kind, lv.effort, lv.level, lv.requests, lv.thinkPerReq, lv.outPerReq], ['subagent-oneshot', 'xhigh', 'full', 5, 100, 180]);
  const tm = r.byLevel.find((x) => x.family === 'haiku');
  assert.deepEqual([tm.level, tm.thinkPerReq, tm.outPerReq], ['lite', 3.8, 17.5]);
  const cell = r.byCell.find((x) => x.family === 'opus');
  assert.deepEqual([cell.class, cell.kind, cell.effort, cell.agents, cell.requests], ['r05', 'main-interactive', 'high', 1, 4]);
  assert.deepEqual(cell.levels, { lite: 1 });
  assert.equal(r.byModel.length, 3);
});

test('G7: saved-output reads whole/ranged/searched by level and cell; spill read-back share; repeated whole-file Writes; shared spawn-prompt chars', async () => {
  const r = await report();
  const lvl = Object.fromEntries(r.g7.readBack.byLevel.map((x) => [x.level, x]));
  assert.deepEqual([lvl.full.whole, lvl.full.ranged, lvl.full.search, lvl.full.savedOutputLine], [1, 0, 1, true]);
  assert.deepEqual([lvl.lite.whole, lvl.lite.ranged, lvl.lite.search], [0, 1, 0]);
  const cell = r.g7.readBack.byCell.find((x) => x.family === 'haiku');
  assert.equal(cell.ranged, 1);
  assert.deepEqual(r.g7.spill.byKind, { spill: { saved: 1, readBack: 1 }, persisted: { saved: 1, readBack: 1 } });
  assert.equal(r.g7.spill.share, 1);
  assert.deepEqual([r.g7.writes.paths, r.g7.writes.repeatedPaths, r.g7.writes.repeats, r.g7.writes.repeatChars], [1, 1, 1, 120]);
  assert.deepEqual(r.g7.writes.byAgent.map((x) => x.agent), ['a1']);
  assert.deepEqual([r.g7.spawnPrompts.spawns, r.g7.spawnPrompts.promptChars, r.g7.spawnPrompts.sharedChars], [2, 2100, 640], 'from the mod spawn records, not the transcript');
});

test('lifecycle: the lapsed wake and its cost vs a successor, context bands, compaction and re-fetch, countdown rows, hidden forks per main turn', async () => {
  const r = await report();
  const lc = r.lifecycle;
  const o = P['claude-opus-5-5'];
  assert.equal(lc.lapses.count, 1);
  // round B: this lapse is the MAIN conversation's (the person's own return): not a wake (was 1), no successor to compare with (was 80,000 x 1h write)
  assert.equal(lc.lapses.wakes, 0);
  assert.equal(lc.lapses.returns, 1);
  assert.equal(lc.lapses.rewritten, 23000);
  near(lc.lapses.usd, (23000 * (o.cacheWrite1h - o.cacheRead)) / 1e6, 'cost over a hit');
  near(lc.lapses.returnUsd, (23000 * (o.cacheWrite1h - o.cacheRead)) / 1e6, 'the return costs what the lapse cost');
  near(lc.lapses.successorUsd, 0, 'no wake: nothing to compare with a successor');
  assert.equal(lc.lapses.list[0].kind, 'main-interactive');
  assert.equal(lc.ctxBands.byKind.teammate['400-700k'], 1);
  near(lc.ctxBands.above400kShare, Math.round((1 / 13) * 1e4) / 1e4, 'share above 400k');
  assert.equal(lc.compactions.transcript, 1);
  assert.equal(lc.compactions.hookRecords, 1);
  assert.deepEqual(lc.compactions.byTrigger, { auto: 1 });
  assert.equal(lc.compactions.list[0].preTokens, 452000);
  assert.equal(lc.compactions.refetchTokensMean, Math.round(4480 / 2.24), 'only what arrived after the compaction');
  assert.equal(lc.countdownRows, 1);
  assert.equal(lc.hiddenForks, 2);
  assert.equal(lc.mainTurns, 2);
  assert.equal(lc.forksPerMainTurn, 1);
});

test('rate limits, tripped components, the writer counters and errors', async () => {
  const r = await report();
  assert.deepEqual(r.limits.windows.five_hour, { first: 10, last: 12.5, readings: 2 });
  assert.equal(r.limits.sessionUsd, 1.25);
  assert.deepEqual(r.components.tripped, [{ component: 'telemetry', session: SID, reason: 'ENOSPC: no space left' }]);
  assert.deepEqual(r.components.writer, { records: 6, dropped: 3, failedWrites: 1, trippedLoads: 0 });
  assert.deepEqual(r.components.errors, { 'post-bash': 1 });
  const text = stats.formatReport(r);
  for (const s of ['tripped telemetry (ENOSPC', '3 dropped', 'five_hour 10% -> 12.5%', 'hidden forks 2 over 2 main turns', 'spill read-back share: 2 of 2', 'Thinking and output per request by rule level']) assert.ok(text.includes(s), s);
});

test('views and flags: --by-agent, --by-cell, --by-model, --levers print their tables; parseArgs and parseSince', async () => {
  const r = await report();
  assert.match(stats.formatReport(r, { byAgent: true }), /^Per agent$/m);
  assert.match(stats.formatReport(r, { byCell: true }), /^Per cell/m);
  assert.match(stats.formatReport(r, { byModel: true }), /^Per model$/m);
  const lev = stats.formatReport(r, { levers: true });
  for (const s of ['Levers per agent', 'Levers per cell', 'Levers per model']) assert.ok(lev.includes(s), s);
  const a = stats.parseArgs(['--by-cell', '--levers', '--since', '7d', '--json', '--current-session', 'x']);
  assert.deepEqual(a.views, { byCell: true, levers: true });
  assert.equal(a.since, '7d');
  assert.equal(a.currentSession, 'x');
  assert.deepEqual(stats.parseArgs(['--since']).errors, ['--since needs a value']);
  assert.deepEqual(stats.parseArgs(['--nope']).errors, ['unknown argument: --nope']);
  const now = Date.parse('2026-11-23T12:00:00Z');
  assert.equal(stats.parseSince('24h', now).ms, now - 86400000);
  assert.equal(stats.parseSince('30m', now).ms, now - 1800000);
  assert.equal(stats.parseSince('2w', now).ms, now - 14 * 86400000);
  assert.equal(stats.parseSince('2026-11-20', now).ms, Date.parse('2026-11-20'));
  assert.match(stats.parseSince('yesterday-ish', now).error, /not a date/);
});

test('--since: every session with records or events in the span; a session without a transcript is read from its records', async () => {
  const r = await stats.buildReport({ since: '2026-11-01', data: DATA }, ENV);
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(r.sessions.sort(), ['another-session', SID].sort());
  assert.equal(r.source[SID], 'records', 'no transcript under this config folder');
  assert.equal(r.totals.requests, 1, 'the one req record');
  const none = await stats.buildReport({ since: '2030-01-01', data: DATA }, ENV);
  assert.ok(none.notes.some((n) => /no records or events since/.test(n)));
  assert.equal(none.totals.requests, 0);
  assert.match(stats.formatReport(none), /0 sessions since 2030/);
});

test('the script: --json and a view through argv; the same arguments verbatim on stdin (--args-stdin, as the mod serves the command); a bad argument exits 1', () => {
  const base = tmpDir('b5-stats-cli');
  try {
    const env = isolatedEnv(base, ENV);
    const script = path.join(ROOT, 'scripts', 'stats.mjs');
    const j = spawnSync(process.execPath, [script, '--transcript', MAIN, '--data', DATA, '--json'], { encoding: 'utf8', env });
    assert.equal(j.status, 0, j.stderr);
    const parsed = JSON.parse(j.stdout);
    assert.equal(parsed.version, 2);
    assert.equal(parsed.totals.requests, 13);
    const s = spawnSync(process.execPath, [script, '--data', DATA, '--args-stdin'], { input: `--transcript "${MAIN}" --by-cell $(touch ${path.join(base, 'pwned')}) \`id\``, encoding: 'utf8', env });
    assert.equal(s.status, 1, 'the shell words are arguments, refused as unknown');
    assert.match(s.stderr, /unknown argument: \$\(touch/);
    assert.equal(fs.existsSync(path.join(base, 'pwned')), false, 'nothing ran');
    const ok = spawnSync(process.execPath, [script, '--data', DATA, '--args-stdin'], { input: `--transcript "${MAIN}" --by-cell\n`, encoding: 'utf8', env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^Per cell/m);
    const fb = spawnSync(process.execPath, [script, '--transcript', MAIN, '--data', DATA, '--fallback'], { encoding: 'utf8', env });
    assert.match(fb.stdout, /fallback of \/usage-saver:stats/);
    const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', env });
    assert.match(help.stdout, /--by-cell/);
  } finally {
    rm(base);
  }
});

test('accounting edge cases: no later request carries nothing; unpriced models give null; empty inputs give an empty model', () => {
  const list = [{ session: 's', agent: 'a', ts: 10, model: 'claude-haiku-5-5', in: 1, cr: 0, cw: 100, cw5: 100, cw1: 0, out: 1 }];
  assert.deepEqual(acc.carry(list, 20, 1000, P), { usd: 0, later: 0 });
  assert.equal(acc.carry([{ ...list[0], model: 'nope' }], 0, 1000, P).usd, null);
  const empty = acc.buildModel({ requests: [], agents: new Map(), events: [], spawns: [], prices: P, models: DEFAULTS.models });
  assert.equal(empty.totals.requests, 0);
  assert.deepEqual(empty.agents, []);
  assert.equal(empty.g7.spill.share, null);
  assert.equal(empty.lifecycle.forksPerMainTurn, null);
  const lp = acc.lapses([{ ts: 0, model: 'claude-haiku-5-5', in: 0, cr: 0, cw: 1000, cw5: 1000, cw1: 0, stop: 'tool_use' }, { ts: 7 * 60000, model: 'claude-haiku-5-5', in: 0, cr: 0, cw: 1000, cw5: 1000, cw1: 0 }], P);
  assert.equal(lp.length, 1);
  assert.equal(lp[0].wake, false, 'a lapse while a tool ran is no wake');
});
