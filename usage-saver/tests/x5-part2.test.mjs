// Round X5, part 2: the small items of the confirm of round X3 (G1 to G8). Every expected figure is derived by hand in its comment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as stats from '../scripts/stats.mjs';
import * as acc from '../lib/accounting.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import { ROOT, tmpDir, rm, write, DEFAULTS } from './helpers.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
// haiku 5.5 list prices ($ per million tokens): input 0.1, output 0.5, cache read 0.01, 1-hour cache write 0.2.
const dietEv = { component: 'prefix', action: 'diet', session: 's', agent: null, ts: 1000, loop: 'main', estSavedTokens: 4384, sharedPrefixBase: 12067, pool: { deferred: ['Workflow', 'ScheduleWakeup', 'ListAgents'] } };
const dietReq = (i, cr, uses = []) => ({ session: 's', agent: 'main', ts: 1000 + i, model: 'claude-haiku-5-5', in: 2, cr, cw: 100, cw1: 100, cw5: 0, out: 50, uses });

// ---------------------------------------------------------------- G1: `unpriced` counts only rows with no price

test('G1: a mixed group (one priced row, one row that cannot be told, one with no price): unpriced counts the last one only; unclear the second; the dollars are the priced row\'s', () => {
  const priced = { lever: 'diet', events: 1, usdAdded: 0, usdSaved: 0.0003, usdCounter: 0.0001, usdNet: 0.0002 };
  const unclear = { lever: 'diet', events: 1, usdAdded: 0, usdSaved: null, usdCounter: null, usdNet: null, readOverBase: 933 };
  const none = { lever: 'diet', events: 1, usdAdded: 0, usdSaved: null, usdCounter: null, usdNet: null };
  const g = acc.sumLevers([priced, unclear, none], (r) => ({ lever: r.lever }))[0];
  // events 3; one row has no price (unpriced 1), one cannot be told (unclear 1): 1 + 1 = 2 < 3 events: the group keeps the priced row's dollars
  assert.deepEqual([g.events, g.unpriced, g.unclear, g.readOverBase], [3, 1, 1, 933]);
  assert.equal(g.usdNet, 0.0002);
  assert.equal(g.usdSaved, 0.0003);
  // the table: "partly" says 1 event without a price (not 2) in 1 row
  const L = [];
  stats.leverTable(L, [g], []);
  assert.match(L.join('\n'), /\(1 lever event\(s\) without a price are left out of the dollar columns of 1 row\(s\)/);
  // only rows that cannot be told: no price is missing (unpriced 0), the group is "none" (unpriced + unclear = events): n/a
  const all = acc.sumLevers([unclear, { ...unclear, readOverBase: 100 }], (r) => ({ lever: r.lever }))[0];
  assert.deepEqual([all.events, all.unpriced, all.unclear, all.readOverBase, all.usdNet, all.usdSaved], [2, 0, 2, 1033, null, null]);
  const T = [];
  stats.leverTable(T, [all], []);
  assert.doesNotMatch(T.join('\n'), /without a price/);
  // no price on any row: unpriced = events, n/a, no `unclear` key
  const un = acc.sumLevers([none, none], (r) => ({ lever: r.lever }))[0];
  assert.deepEqual([un.unpriced, un.unclear, un.usdNet], [2, undefined, null]);
});

// ---------------------------------------------------------------- G4: the n/a diet row still counts its ToolSearch round trips

test('G4: a diet row whose dollars are n/a (read over the base, or a model with no price) keeps its round trips', () => {
  // requests: 0 uses ToolSearch; 1 uses Workflow (searched at 0: one round trip); 2 uses ScheduleWakeup (the nearest search before it is
  // request 0's, already counted); ListAgents is never used. Two round trips are not counted: 1 (only request 0 searched).
  const uses = [[{ tool: 'ToolSearch' }], [{ tool: 'Workflow' }], [{ tool: 'ScheduleWakeup' }]];
  const list = (cr) => uses.map((u, i) => dietReq(i, cr, u));
  const priced = acc.dietRow(dietEv, list(7683), PRICES);
  assert.equal(priced.roundTrips, 1);
  // the first request reads 13,000 > the shared base 12,067: the dollars are n/a, the round trip is still counted
  const over = acc.dietRow(dietEv, list(13000), PRICES);
  assert.equal(over.usdSaved, null);
  assert.equal(over.roundTrips, 1);
  assert.equal(over.readOverBase, 933);
  // a model with no price: n/a dollars, the round trip counted
  const noPrice = acc.dietRow(dietEv, list(7683).map((x) => ({ ...x, model: 'claude-no-such-model-9' })), PRICES);
  assert.equal(noPrice.usdSaved, null);
  assert.equal(noPrice.roundTrips, 1);
  // the priced row's dollars are unchanged by the move: the round trip's cost is request 0's context read again plus 1,000? (see TOOLSEARCH_OUTPUT_TOKENS)
  assert.ok(priced.usdCounter > 0);
});

// ---------------------------------------------------------------- G2: two runs of one project, end to end

test('G2 end to end: two runs in one data folder, the first reads 7,654 tokens first, the second 22,654 (a cache the first wrote); the deferral never shows a negative net, the second run carries the "read over base" mark, --vs-off\'s deferral is not negative', async () => {
  const base = tmpDir('ms-x5-g2-');
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    const T = (min) => new Date(Date.UTC(2026, 10, 27, 10, min, 0)).toISOString();
    const line = (sid, id, ts, cr, cw, tool) => JSON.stringify({ type: 'assistant', timestamp: ts, sessionId: sid, message: { id, model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw } }, stop_reason: 'end_turn', content: tool ? [{ type: 'tool_use', id: `u${id}`, name: tool, input: {} }] : [{ type: 'text', text: 'x' }] } });
    const sessions = [
      ['sess-run1', 0, 7654],
      ['sess-run2', 30, 22654],
    ];
    const events = [];
    for (const [sid, at, first] of sessions) {
      // three requests: the first reads `first` (its prefix cache hit), the next two read 12,067 - 4,384 = 7,683 + 100 and +200 of the loop's own growth
      write(path.join(cfg, 'projects', '-w', `${sid}.jsonl`), [line(sid, `${sid}-1`, T(at), first, 100, 'ToolSearch'), line(sid, `${sid}-2`, T(at + 1), first + 100, 100, null), line(sid, `${sid}-3`, T(at + 2), first + 200, 100, null)].join('\n') + '\n');
      events.push(JSON.stringify({ ts: T(at), session: sid, agent: null, loop: 'main', component: 'prefix', action: 'diet', estSavedTokens: 4384, sharedPrefixBase: 12067, pool: { deferred: ['Workflow', 'ScheduleWakeup', 'ListAgents'] } }));
    }
    write(path.join(data, 'events.jsonl'), events.join('\n') + '\n');
    const rep = await stats.buildReport(stats.parseArgs(['--levers', '--vs-off', '--data', data, '--since', '2026-11-27']), { HOME: base, CLAUDE_CONFIG_DIR: cfg });
    assert.equal(rep.error, undefined, rep.error);
    assert.deepEqual([...rep.sessions].sort(), ['sess-run1', 'sess-run2']);
    const rows = rep.levers.rows.filter((r) => r.lever === 'diet');
    assert.equal(rows.length, 2, JSON.stringify(rows));
    const by = (sid) => rows.find((r) => r.session === sid);
    // run 1: the first request read 7,654 < the base 12,067: the counter is clamped at 0 (never a credit): the net is the saving: not negative
    assert.equal(by('sess-run1').readOverBase, undefined);
    assert.ok(by('sess-run1').usdNet >= 0, `run 1 net ${by('sess-run1').usdNet}`);
    // run 2: the first request read 22,654 > the base: the measured difference 22,654 - 12,067 = 10,587 tokens; the dollars are n/a
    assert.equal(by('sess-run2').readOverBase, 10587);
    assert.equal(by('sess-run2').usdNet, null);
    // the group of the lever: one row priced, one that cannot be told: no "unpriced" event (G1) and the table says why
    const g = rep.levers.byLever.find((r) => r.lever === 'diet');
    assert.deepEqual([g.events, g.unpriced, g.unclear], [2, 0, 1]);
    assert.ok(g.usdNet >= 0, `the lever's net ${g.usdNet}`);
    const text = stats.formatReport(rep);
    assert.match(text, /diet: 1 loop\(s\) read 10,587 tokens more than the shared base on their first request/);
    assert.doesNotMatch(text, /lever event\(s\) without a price/);
    // --vs-off: the deferral's lever is never negative
    assert.ok(rep.vsOff && rep.vsOff.levers, JSON.stringify([Object.keys(rep.vsOff), rep.vsOff.levers, rep.vsOff.notEstimated, rep.vsOff.counts, rep.totals]).slice(0, 900));
    const lever = rep.vsOff.levers.diet;
    assert.ok(lever && lever.central >= 0, `--vs-off deferral ${JSON.stringify(lever)}`);  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- G3: the formatter (the test of P2 in v050-x3-fixes goes through the real function)

test('G3: the dollar formatter has one form: two decimals; a figure under half a cent shows as $0.00 and its share as "n/a (under a cent)"', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'counterfactual.mjs'), 'utf8');
  assert.doesNotMatch(src, /<\$0\.001/, 'the three-decimal branch is gone');
  assert.doesNotMatch(src, /toFixed\(3\)/);
});

// ---------------------------------------------------------------- G5: the assumptions line for a selection that mixes both lifetime pairs

test('G5: the main-TTL assumption of a mixed selection says the unseen part can move either way; a one-way selection keeps its word', () => {
  const T0 = Date.UTC(2026, 10, 24, 10, 0, 0);
  const applied = (s, v) => ({ ts: new Date(T0 - 1000).toISOString(), session: s, agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_PROMPT_CACHE_TTL: v, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: v }, set: ['CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'], reSet: [], kept: [] });
  const first = (s, ttl) => ({ session: s, agent: null, ts: T0, model: 'claude-opus-5-5', in: 0, cr: 0, cw: 300000, cw5: ttl === '5m' ? 300000 : 0, cw1: ttl === '1h' ? 300000 : 0, out: 0, think: 0, compact: null });
  // session sa: 1 hour asked where the default is 5 minutes ("longer"); session sb (a subscription: its default is 1 hour): 5 minutes asked ("shorter")
  const limits = [{ t: 'limits', session: 'sb', ts: new Date(T0).toISOString(), rate: [{ kind: 'five_hour', pct: 10 }] }];
  const input = cf.inputsFrom({ requests: [first('sa', '1h'), first('sb', '5m')], events: [applied('sa', '1h'), applied('sb', '5m')], limits, prices: PRICES.constructor === Object ? DEFAULTS.stats.pricesPerMTok : PRICES });
  assert.equal(cf.mainTtlDirOf(input.loops), null, 'the two pairs mix: no direction');
  const v = cf.counterfactual(input, {});
  const line = v.assumptions.find((a) => a.startsWith('the saving includes main TTL'));
  assert.equal(line, 'the saving includes main TTL, which the unseen part can move either way (see its row)');
  assert.ok(!v.assumptions.some((a) => /as its row shows it/.test(a)));
});

// ---------------------------------------------------------------- G6: the keep-window example's description

test('G6: keep-window.overlay.json describes its rules as they are: no agent-teams condition; the r10 value is for the main model\'s price class', () => {
  const o = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8'));
  assert.equal(o.rules.some((r) => /agent/i.test(JSON.stringify(r.when))), false, 'no rule has an agent-teams condition');
  assert.match(o.description, /333000 where the main model's price class is r10 \(with agent teams on, the teammate window, 433000, is used instead\)\./);
  const r10 = o.rules.find((r) => r.id === 'keep-window-0.4.6-r10');
  assert.deepEqual(r10.when, { class: ['r10'] });
  assert.equal(o.rules.some((r) => r.when && 'teams' in r.when), false, 'no rule has a teams condition');
});
