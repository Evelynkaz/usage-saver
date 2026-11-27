// B9 agent ledger (lib/ledger.mjs, pure): the handoff declaration (G2), records from spawns, requests and
// $.agent.list(), the cache state, the stale-wake / refuse-once decision (PLAN K9, D8), the note thresholds (G3),
// before-lapse and rotation, spawn-prompt paths, the texts (bounded, numbers and names only), the agents table,
// the successor prompt (seven-part schema, PLAN §7 S3), the mirror file, the TTL advice; accounting's ttlReplay
// and adviceCounters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../lib/ledger.mjs';
import * as acc from '../lib/accounting.mjs';
import { DEFAULTS, timed } from './helpers.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const T0 = Date.parse('2026-11-24T10:00:00Z');
const H = 3600000;
const M = 60000;
const usage = (o = {}) => ({ in: 10, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 5, ...o });
const FORBIDDEN = /effort|thinking|reasoning|budget|\bmodel\b/i;

test('parseHandoff: the last "Handoff file:" line wins; backquoted, quoted, plain; bullets, quote marks and bold lead it; the note after the path is kept', () => {
  assert.deepEqual(L.parseHandoff('Read the card.\nHandoff file: team/lanes/m2.md (section "Handoff" of zone z1)\nGo.'), { path: 'team/lanes/m2.md', note: '(section "Handoff" of zone z1)' });
  assert.deepEqual(L.parseHandoff('Handoff file: `team/zones/z1/CARD.md`'), { path: 'team/zones/z1/CARD.md', note: null });
  assert.deepEqual(L.parseHandoff('- **Handoff file:** "/abs/path with/x.md" pass 2'), { path: '/abs/path with/x.md', note: 'pass 2' });
  assert.deepEqual(L.parseHandoff('> handoff file: notes/h.md.'), { path: 'notes/h.md', note: null });
  assert.equal(L.parseHandoff('Handoff file: a.md\nlater\nHandoff file: b.md').path, 'b.md');
  assert.equal(L.parseHandoff('The handoff file: is mentioned mid-sentence here'), null, 'inside a line: no path-like token');
  // Final fix 10b: inside a line, one path-like token (a folder separator or a file extension) counts.
  assert.deepEqual(L.parseHandoff('Done with round 3; all notes saved. Handoff file: team/lanes/m2.md'), { path: 'team/lanes/m2.md', note: null });
  assert.deepEqual(L.parseHandoff('Stopped here. Handoff file: `notes/h 1.md`.'), { path: 'notes/h 1.md', note: null });
  assert.deepEqual(L.parseHandoff('Saved it (Handoff file: HANDOFF.md) and stopped.'), { path: 'HANDOFF.md', note: null });
  assert.deepEqual(L.parseHandoff('Stopped. Handoff file: ./out/state.json, ask if unclear'), { path: './out/state.json', note: null });
  assert.equal(L.parseHandoff('Please write a handoff file: it should hold the seven parts'), null, 'no path-like token');
  assert.equal(L.parseHandoff('I will update the handoff file: later today'), null);
  assert.equal(L.parseHandoff('Name your handoff file: <path> in the reply'), null, 'a placeholder');
  assert.equal(L.parseHandoff('see myhandoff file: x.md'), null, 'a word boundary before it');
  assert.equal(L.parseHandoff('Handoff file: a.md\nThen I moved it. Handoff file: b/c.md').path, 'b/c.md', 'the last one wins, inline or not');
  assert.equal(L.parseHandoff('Old one. Handoff file: b/c.md\nHandoff file: d.md').path, 'd.md');
  assert.equal(L.parseHandoff('Handoff file: a.md\nNo handoff file: none').path, 'a.md', 'an inline mention without a path never wipes one');
  assert.equal(L.parseHandoff('Handoff file:   '), null);
  assert.equal(L.parseHandoff('no declaration'), null);
  assert.equal(L.parseHandoff(null), null);
  assert.equal(L.parseHandoff(`Handoff file: ${'x'.repeat(400)}`), null, 'a path over the bound is not one');
  assert.equal(L.parseHandoff('Handoff file: a\u0000b.md').path, 'a b.md', 'control characters never pass');
  // Linear on hostile input: 2 MB of bullets and stars, a 1 MB line.
  for (const big of ['*'.repeat(2_000_000), `${'- '.repeat(500000)}Handoff`, `Handoff file: ${'a/'.repeat(500000)}`, 'x handoff file: '.repeat(100000), `${'handoff file:'.repeat(60000)}`]) {
    // 0.4.5 fix round 2 (FS12): 500 ms idle; over it the loaded bound and one re-run (tests/helpers.mjs timed)
    timed(500, 'parseHandoff bounded', () => L.parseHandoff(big));
  }
});

test('records: a spawn names the agent and its handoff; a request sets context, TTL, stop and status; a wake after the TTL that reads under half is a lapsed wake; a resume keeps the record', () => {
  const led = L.createLedger();
  const r = L.noteSpawn(led, { name: 'm2-z1', subagentType: 'teammate', isTeammate: true, description: 'zone 1', prompt: 'Handoff file: team/lanes/m2.md' }, { agentId: 'am2-z1-1', model: 'claude-mythos-5-2' }, 'teammate', T0);
  assert.equal(r.kind, 'teammate');
  assert.equal(r.parent, 'main');
  assert.equal(r.handoff.path, 'team/lanes/m2.md');
  assert.equal(r.handoff.source, 'spawn');
  L.noteRequestStart(led, 'am2-z1-1', { model: 'claude-mythos-5-2', effort: 'xhigh' }, T0);
  assert.equal(r.status, 'running');
  assert.equal(r.effort, 'xhigh', 'the effort the request carried, recorded as is');
  const e1 = L.noteRequestEnd(led, 'am2-z1-1', { u: usage({ cr: 300000, cw: 5000, cw1: 5000 }), model: 'claude-mythos-5-2', stop: 'tool_use', startMs: T0, now: T0 + 5000 });
  assert.equal(e1.rec.ctx, 305010);
  assert.equal(e1.rec.ttl, '1h');
  assert.equal(e1.rec.status, 'running', 'a tool call follows');
  const e2 = L.noteRequestEnd(led, 'am2-z1-1', { u: usage({ cr: 305000, cw: 2000, cw1: 2000 }), stop: 'end_turn', startMs: T0 + 10000, now: T0 + 15000 });
  assert.equal(e2.rec.status, 'idle', 'a teammate between turns is idle');
  assert.equal(e2.lapsedWake, null);
  const e3 = L.noteRequestEnd(led, 'am2-z1-1', { u: usage({ cr: 0, cw: 310000, cw1: 310000 }), stop: 'end_turn', startMs: T0 + 10000 + 2 * H, now: T0 + 2 * H + 20000 });
  assert.deepEqual({ ...e3.lapsedWake }, { ctx: 307010, idleMs: 2 * H, ttl: '1h', rewritten: 310000, wake: true });
  assert.equal(e3.rec.lapsedWakes, 1);
  // A one-shot subagent that ends its turn is ended; a resume makes it a resumed subagent, same record.
  L.noteSpawn(led, { subagentType: 'general-purpose', prompt: 'p' }, { agentId: 'g1', model: 'claude-haiku-5-5' }, 'subagent-oneshot', T0);
  L.noteRequestEnd(led, 'g1', { u: usage({ cw: 12000, cw5: 12000 }), stop: 'end_turn', startMs: T0, now: T0 + 1 });
  assert.equal(led.agents.get('g1').status, 'ended');
  L.noteSpawn(led, { resume: { agentId: 'g1' }, prompt: 'more' }, { agentId: 'g1' }, 'subagent-resumed', T0 + H);
  assert.equal(led.agents.get('g1').kind, 'subagent-resumed');
  assert.equal(led.agents.get('g1').resumes, 1);
  assert.equal(led.agents.get('g1').model, 'claude-haiku-5-5');
  // A failed request leaves the context as it was.
  const f = L.noteRequestEnd(led, 'g1', { u: null, stop: null, startMs: T0 + H, now: T0 + H });
  assert.equal(f.rec.ctx, 12010);
  assert.equal(f.rec.inFlight, false);
});

test('$.agent.list(): status, context, the last request start and TTL, names; the engine wins over the ledger for what it carries', () => {
  const led = L.createLedger();
  L.noteList(led, [
    { id: 'a1', name: 'm1-z1', type: 'teammate', kind: 'in_process_teammate', status: 'idle', tokenCount: 420000, contextWindowSize: 1000000, model: 'claude-fable-5-2', lastRequest: { at: T0, cacheTtl: '1h', effort: 'max' } },
    { id: 'a2', type: 'general-purpose', kind: 'local_agent', status: 'completed', tokenCount: 30000 },
    { id: 'a3', status: 'waiting' },
    'junk',
    { id: '' },
  ], T0 + 1);
  const a1 = led.agents.get('a1');
  assert.equal(a1.kind, 'teammate');
  assert.equal(a1.status, 'idle');
  assert.equal(L.contextOf(a1), 420000, 'no request seen: the engine count');
  assert.equal(a1.ttl, '1h');
  assert.equal(a1.lastAt, T0);
  assert.equal(a1.effort, 'max');
  assert.equal(led.agents.get('a2').status, 'ended');
  assert.equal(led.agents.get('a3').status, 'running', 'waiting on its own work counts as running');
  assert.equal(led.agents.size, 3);
  assert.equal(L.noteList(led, 'not a list', T0), 0);
});

test('cacheState: in use while a request runs; warm; expiring in the last window (10 min on 1h, 40% of 5m); lapsed only past TTL + 60 s; unknown without a TTL or a request', () => {
  const rec = { ...L.emptyRecord('x'), lastAt: T0, ttl: '1h', status: 'idle' };
  assert.equal(L.cacheState(rec, T0 + 10 * M).state, 'warm');
  assert.equal(L.cacheState(rec, T0 + 49 * M).state, 'warm');
  const ex = L.cacheState(rec, T0 + 52 * M);
  assert.equal(ex.state, 'expiring');
  assert.equal(ex.leftMs, 8 * M);
  assert.equal(L.cacheState(rec, T0 + H + 30000).state, 'expiring', 'the uncertain zone is not lapsed');
  const lp = L.cacheState(rec, T0 + H + 61000);
  assert.equal(lp.state, 'lapsed');
  assert.equal(lp.lapsedForMs, 61000);
  const r5 = { ...rec, ttl: '5m' };
  assert.equal(L.cacheState(r5, T0 + 2 * M).state, 'warm');
  assert.equal(L.cacheState(r5, T0 + 3.5 * M).state, 'expiring');
  assert.equal(L.cacheState(r5, T0 + 7 * M).state, 'lapsed');
  // 0.4.6 item 2: "in use" only while the latest sign of the run is under OPEN_MS old; past it the record is stale
  // and its cache is judged from the last completed request (here 5 h ago: lapsed).
  assert.equal(L.cacheState({ ...rec, status: 'running', runningAt: T0 + 5 * H - M }, T0 + 5 * H).state, 'in-use');
  assert.equal(L.cacheState({ ...rec, inFlight: true, pendingStart: T0 + 5 * H - M }, T0 + 5 * H).state, 'in-use');
  const old = L.cacheState({ ...rec, status: 'running' }, T0 + 5 * H);
  assert.equal(old.state, 'lapsed');
  assert.equal(old.stale, true);
  assert.equal(L.cacheState({ ...rec, inFlight: true, pendingStart: T0 }, T0 + 5 * H).state, 'lapsed');
  assert.equal(L.cacheState({ ...rec, ttl: null }, T0 + 5 * H).state, 'unknown');
  assert.equal(L.cacheState({ ...rec, lastAt: null }, T0 + 5 * H).state, 'unknown');
  assert.equal(L.cacheState(null, T0).state, 'unknown');
});

test('wakeCosts and the stale-wake decision: advice from resume.adviceMinContext; refusal only opted in, interactive, not running (known), lapsed, at refuseMinContext; nothing for warm, running or unknown', () => {
  const rec = { ...L.emptyRecord('t'), name: 'm1-z1', kind: 'teammate', model: 'claude-mythos-5-2', ctx: 575000, requests: 80, lastAt: T0, ttl: '1h', status: 'idle' };
  const c = L.wakeCosts(rec, PRICES);
  const p = PRICES['claude-mythos-5-2'];
  assert.equal(c.wakeUsd, (575000 * p.cacheWrite1h) / 1e6);
  assert.equal(c.successorUsd, (80000 * p.cacheWrite1h) / 1e6);
  assert.equal(L.wakeCosts({ ...rec, model: 'unknown-x' }, PRICES).wakeUsd, null);
  const knobs = { adviceMin: 150000, refuseOnce: true, refuseMin: 150000 };
  const late = T0 + 3 * H;
  const d = L.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: true, prices: PRICES });
  assert.equal(d.stale, true);
  assert.equal(d.refuse, true);
  assert.equal(d.advise, true);
  assert.equal(d.facts.ctx, 575000);
  assert.equal(d.facts.lapsedForMs, 2 * H);
  const cases = [
    [{ running: true }, 'running'],
    [{ running: null }, 'running-unknown'],
    [{ now: T0 + 30 * M }, 'cache-warm'],
    [{ rec: { ...rec, ttl: null } }, 'cache-unknown'],
    [{ knobs: null }, 'no-cell'],
    [{ knobs: { adviceMin: 900000, refuseOnce: true, refuseMin: 900000 } }, 'below-threshold'],
  ];
  for (const [over, why] of cases) {
    const x = L.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: true, prices: PRICES, ...over });
    assert.equal(x.refuse, false, why);
    assert.equal(x.advise, false, why);
    assert.equal(x.why, why);
  }
  assert.equal(L.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: false, prices: PRICES }).refuse, false, 'never in claude -p');
  assert.equal(L.staleWakeDecision({ rec, now: late, knobs: { ...knobs, refuseOnce: false }, running: false, interactive: true, prices: PRICES }).refuse, false, 'opt-in');
  assert.equal(L.staleWakeDecision({ rec, now: late, knobs: { ...knobs, adviceMin: null }, running: false, interactive: true, prices: PRICES }).advise, false, 'advice off: null');
  assert.equal(L.lapseKey(rec), `t|${T0}`);
  // Target kinds: an ended subagent is resumed by the message; a teammate stays one.
  assert.equal(L.targetKind({ ...rec }), 'teammate');
  assert.equal(L.targetKind({ ...rec, kind: 'subagent-oneshot', status: 'ended' }), 'subagent-resumed');
  assert.equal(L.targetKind({ ...rec, kind: null, status: 'ended' }), 'subagent-resumed');
});

test('findTarget: by id, by name, by name@team, the newest of two holding a name; never main or a broadcast', () => {
  const led = L.createLedger();
  L.noteSpawn(led, { name: 'm2-z1', isTeammate: true, prompt: '' }, { agentId: 'old' }, 'teammate', T0);
  L.noteSpawn(led, { name: 'm2-z1', isTeammate: true, prompt: '' }, { agentId: 'new' }, 'teammate', T0 + 10);
  L.noteSpawn(led, { name: 'm2-z1-2', isTeammate: true, prompt: '' }, { agentId: 'succ' }, 'teammate', T0 + 20);
  assert.equal(L.findTarget(led, 'old').id, 'old');
  assert.equal(L.findTarget(led, 'm2-z1').id, 'new');
  assert.equal(L.findTarget(led, 'm2-z1@team-x').id, 'new');
  assert.equal(L.findTarget(led, 'm2-z1-2').id, 'succ', 'a successor name is its own');
  assert.equal(L.findTarget(led, 'main'), null);
  assert.equal(L.findTarget(led, '*'), null);
  assert.equal(L.findTarget(led, 'nobody'), null);
  assert.equal(L.findTarget(led, 42), null);
});

test('notes (G3): thresholds from null, a number or a list; one note per threshold; a jump over two sends one; before-lapse once per idle period; rotation once per threshold', () => {
  assert.deepEqual(L.noteThresholds(null), []);
  assert.deepEqual(L.noteThresholds(300000), [300000]);
  assert.deepEqual(L.noteThresholds([400000, 250000, 250000]), [250000, 400000]);
  const rec = { ...L.emptyRecord('a'), ctx: 120000 };
  assert.equal(L.dueNote(rec, [250000, 400000]), null);
  rec.ctx = 420000;
  const d = L.dueNote(rec, [250000, 400000]);
  assert.equal(d.at, 400000);
  assert.deepEqual(d.also, [250000, 400000]);
  rec.notes.push(...d.also);
  assert.equal(L.dueNote(rec, [250000, 400000]), null);
  const idle = { ...L.emptyRecord('b'), ctx: 350000, lastAt: T0, ttl: '1h', status: 'idle' };
  assert.equal(L.beforeLapseDue(idle, T0 + 40 * M, 300000), null, 'warm');
  const cs = L.beforeLapseDue(idle, T0 + 52 * M, 300000);
  assert.equal(cs.state, 'expiring');
  idle.beforeLapseFor = idle.lastAt;
  assert.equal(L.beforeLapseDue(idle, T0 + 53 * M, 300000), null, 'once per idle period');
  assert.equal(L.beforeLapseDue({ ...idle, beforeLapseFor: null }, T0 + 53 * M, 400000), null, 'below the size');
  assert.equal(L.beforeLapseDue({ ...idle, beforeLapseFor: null }, T0 + 53 * M, null), null, 'off');
  const big = { ...L.emptyRecord('c'), ctx: 410000, requests: 30 };
  const r = L.rotateDue(big, 400000, null);
  assert.deepEqual(r, { byCtx: 400000, byReq: null, mark: '400000|0' });
  big.rotateAdvisedAt = r.mark;
  assert.equal(L.rotateDue(big, 400000, null), null);
  assert.equal(L.rotateDue({ ...big, rotateAdvisedAt: null }, null, 25).byReq, 25);
  assert.equal(L.rotateDue({ ...L.emptyRecord('main'), ctx: 900000 }, 400000, null), null, 'never the main session');
});

test('texts: one line each, bounded, numbers, names and the handoff path only; the refusal says the same call again wakes it; G3 is the neutral sentence', () => {
  const rec = { ...L.emptyRecord('t'), name: 'm1-z1', kind: 'teammate', model: 'claude-mythos-5-2', ctx: 575000, requests: 80, lastAt: T0, ttl: '1h', status: 'idle', handoff: { path: 'team/lanes/m1.md', note: null } };
  const f = L.staleWakeDecision({ rec, now: T0 + 3 * H, knobs: { adviceMin: 1, refuseOnce: true, refuseMin: 1 }, running: false, interactive: true, prices: PRICES }).facts;
  const lines = {
    stale: L.staleWakeLine(rec, f),
    refuse: L.refuseText(rec, f),
    before: L.beforeLapseLine(rec, L.cacheState(rec, T0 + 52 * M)),
    rotate: L.rotateLine(rec, { byCtx: 400000, byReq: null }),
    note: L.contextNote(rec, 400000),
    spawn: L.spawnSizeLine({ files: 3, tokens: 74000, largest: { name: 'CARD.md', tokens: 30000 } }),
  };
  for (const [k, t] of Object.entries(lines)) {
    assert.ok(t.length <= L.MAX_LINE, `${k} bounded (${t.length})`);
    assert.ok(t.length / 3 < 200, `${k} under 200 tokens (R6)`);
    assert.ok(!t.includes('\n'), `${k} one line`);
    assert.doesNotMatch(t, FORBIDDEN, `${k} names no effort, model choice or thinking`);
    assert.match(t, /usage-saver/);
  }
  assert.match(lines.stale, /m1-z1 has about 575k tokens of context and its 1h cache lapsed 2.0 h ago \(idle 3.0 h\): this message re-writes all of it \(about \$9\.20\)\. A successor started from its handoff costs about \$1\.28/);
  assert.match(lines.stale, /Handoff file: team\/lanes\/m1\.md/);
  assert.match(lines.stale, /\/usage-saver:handoff m1-z1/);
  assert.match(lines.refuse, /^usage-saver: not sent, asked once\./);
  assert.match(lines.refuse, /Sending the same message again wakes m1-z1 anyway: this is asked only once for this lapse\./);
  assert.match(lines.before, /lapses in about 8 min/);
  assert.equal(lines.note, 'usage-saver note: your context is about 575k tokens; if your task defines a handoff, this is the point for it. (Handoff file: team/lanes/m1.md)');
  assert.match(L.staleWakeLine({ ...rec, ttl: '5m' }, { ...f, ttl: '5m', idleMs: 20 * M }), /With a 1h cache it would still be warm\./, 'the TTL hint on a 5m lapse under an hour');
  assert.equal(L.contextNote({ ...L.emptyRecord('x'), ctx: 251000 }, 250000), 'usage-saver note: your context is about 251k tokens; if your task defines a handoff, this is the point for it.');
});

test('promptPaths: absolute, ~/ and relative paths with a folder and an extension; line suffixes dropped; bounded', () => {
  const p = L.promptPaths('Read /hm/u/ws/team/zones/z1/CARD.md and team/lanes/m2.md:40-80, then `~/.claude/skills/hunter/TEAM-MODE.md`. See http://x and /tmp. Not a path: and/or.');
  assert.deepEqual(p, ['/hm/u/ws/team/zones/z1/CARD.md', 'team/lanes/m2.md', '~/.claude/skills/hunter/TEAM-MODE.md']);
  assert.deepEqual(L.promptPaths('p'), []);
  const many = Array.from({ length: 200 }, (_, i) => `/w/f${i}.md`).join(' ');
  assert.equal(L.promptPaths(many).length, L.MAX_FILES);
  const t = Date.now();
  L.promptPaths('/'.repeat(1_000_000));
  L.promptPaths('a/'.repeat(400000) + '.md');
  assert.ok(Date.now() - t < 1000, 'linear');
});

test('agents table: seat names stay whole, main first, newest next; costs, cache, status, handoff; the TTL advice and the never-starts line', () => {
  const led = L.createLedger();
  L.noteRequestEnd(led, 'main', { u: usage({ cr: 90000, cw: 500, cw1: 500 }), model: 'claude-opus-5-5', stop: 'tool_use', startMs: T0 + 3 * H, now: T0 + 3 * H });
  L.noteSpawn(led, { name: 'm2-z1-2', isTeammate: true, prompt: 'Handoff file: team/lanes/m2.md (section "Handoff" of zone z1)' }, { agentId: 'am2', model: 'claude-mythos-5-2' }, 'teammate', T0);
  L.noteRequestStart(led, 'am2', { effort: 'xhigh' }, T0);
  L.noteRequestEnd(led, 'am2', { u: usage({ cr: 400000, cw: 12000, cw1: 12000 }), stop: 'end_turn', startMs: T0, now: T0 + 1 });
  L.noteSpawn(led, { name: 'r5-z1', isTeammate: true, prompt: '' }, { agentId: 'ar5', model: 'claude-opus-5-5' }, 'teammate', T0 + 2 * H);
  L.noteRequestEnd(led, 'ar5', { u: usage({ cr: 50000, cw: 2000, cw1: 2000 }), stop: 'end_turn', startMs: T0 + 2 * H + 50 * M, now: T0 + 3 * H });
  const rows = L.agentRows(led, T0 + 3 * H, PRICES);
  assert.deepEqual(rows.map((r) => r.name), ['main', 'r5-z1', 'm2-z1-2']);
  const m2 = rows.find((r) => r.name === 'm2-z1-2');
  assert.equal(m2.cache, 'lapsed');
  assert.equal(m2.context, 412010);
  assert.equal(m2.handoff, 'team/lanes/m2.md');
  assert.equal(m2.effort, 'xhigh');
  assert.equal(rows.find((r) => r.name === 'r5-z1').cache, 'warm');
  const text = L.formatAgents(rows, { session: 'abcdef1234', now: T0 + 3 * H });
  assert.match(text, /^usage-saver agents: 2 agents in session abcdef12/);
  assert.match(text, /^m2-z1-2 +teammate +mythos-5-2 +xhigh +412k +1 .*lapsed \(1h\) +idle .* team\/lanes\/m2\.md$/m);
  assert.match(text, /^r5-z1 +teammate .*warm \(1h, 50 min left\)/m);
  assert.match(text, /^lapsed: m2-z1-2 \(412k, wake \$[\d.]+ vs successor \$[\d.]+\)$/m);
  assert.match(text, /cache TTL of agents: 1h; advice 1h \(2 teammates, resumed or max-effort agents: a lapse re-writes the whole context\) - as in force/);
  assert.match(text, /The plugin starts, stops and wakes no agent\./);
  assert.deepEqual(L.ttlAdvice([{ id: 'g', requests: 3, kind: 'subagent-oneshot', ttl: '1h', effort: 'high', resumes: 0 }]).advice, '5m');
  assert.equal(L.ttlAdvice([]).advice, null);
});

test('successor prompt: the seven parts of the handoff schema, the declared file quoted, the re-check and write-scope lines; a placeholder and a note without a handoff', () => {
  const rec = { ...L.emptyRecord('a'), name: 'm2-z1', kind: 'teammate', model: 'claude-mythos-5-2', ctx: 430000, description: 'zone z1 round 4', handoff: { path: 'team/lanes/m2.md', note: '(section "Handoff" of zone z1)' } };
  const p = L.successorPrompt(rec, T0);
  assert.equal(p.hasHandoff, true);
  assert.match(p.text, /^You continue the work of agent m2-z1 \(teammate, claude-mythos-5-2\), which stopped at about 430k tokens of context\./);
  assert.match(p.text, /^Handoff file: team\/lanes\/m2\.md \(section "Handoff" of zone z1\)$/m);
  L.HANDOFF_PARTS.forEach((x, i) => assert.ok(p.text.includes(`${i + 1}. ${x}`), x));
  assert.match(p.text, /re-open the path:line or artifact it cites/);
  assert.match(p.text, /Task of the predecessor \(its spawn description\): zone z1 round 4/);
  const full = L.formatHandoff(rec, T0);
  assert.match(full, /^usage-saver: successor prompt for m2-z1 .*For the lead, not part of the prompt: the prompt is the text between the two marker lines, without them; the plugin starts no agent\.\n\n=== successor prompt: begin ===\n/);
  const none = L.formatHandoff({ ...rec, handoff: null }, T0);
  assert.match(none, /No handoff file is declared for this agent: put its path on the block's "Handoff file:" line/);
  assert.match(none, /^Handoff file: \(none declared\)$/m);
  // Final fix 10a: the block is exactly the successor prompt; no line in it speaks to the lead or names the Agent tool.
  for (const [r, out] of [[rec, full], [{ ...rec, handoff: null }, none]]) {
    const b = out.indexOf(`\n${L.SUCCESSOR_BEGIN}\n`);
    const e = out.lastIndexOf(`\n${L.SUCCESSOR_END}`);
    assert.ok(b > 0 && e > b && out.endsWith(L.SUCCESSOR_END));
    const block = out.slice(b + L.SUCCESSOR_BEGIN.length + 2, e);
    assert.equal(block, L.successorPrompt(r, T0).text);
    // 0.4.3 item 1: the block names "a usage-saver note" (the prefix of the note the successor will get); nothing else
    // of the plugin's.
    assert.doesNotMatch(block, /Agent tool|spawn it|yourself|the lead|usage-saver(?! note asks for a handoff)|plugin|<none|write the path/i);
    assert.doesNotMatch(out.slice(0, b), /Spawn it with the Agent tool/);
  }
  // Pasted into a spawn prompt, the block declares the same handoff file for the successor.
  assert.deepEqual(L.parseHandoff(L.successorPrompt(rec, T0).text), rec.handoff);
  assert.equal(L.parseHandoff(L.successorPrompt({ ...rec, handoff: null }, T0).text), null);
});

test('mirror: a round trip keeps every field the views need; a broken, foreign or oversized mirror is refused or bounded; merge takes only what memory lacks', () => {
  const led = L.createLedger();
  L.noteSpawn(led, { name: 'm1', isTeammate: true, prompt: 'Handoff file: a.md' }, { agentId: 'a1', model: 'claude-fable-5-2' }, 'teammate', T0);
  L.noteRequestEnd(led, 'a1', { u: usage({ cr: 100, cw: 10, cw1: 10 }), stop: 'end_turn', startMs: T0, now: T0 + 1 });
  led.agents.get('a1').notes.push(250000);
  const m = L.toMirror(led, { session: 's1', now: T0 + 2, pid: '42', mainKind: 'main-interactive' });
  const back = L.fromMirror(JSON.parse(JSON.stringify(m)));
  assert.equal(back.savedAt, T0 + 2);
  assert.equal(back.mainKind, 'main-interactive');
  assert.deepEqual(L.agentRows(back.ledger, T0 + 5, PRICES), L.agentRows(led, T0 + 5, PRICES));
  for (const bad of [null, 'x', { v: 2, agents: [] }, { v: 1 }, { v: 1, agents: 'no' }]) assert.equal(L.fromMirror(bad), null);
  const odd = L.fromMirror({ v: 1, agents: [{ id: 'z', ctx: 'lots', notes: ['x', 5], handoff: { path: 7 } }, 'junk', { id: '' }, ...Array.from({ length: 1000 }, (_, i) => ({ id: `q${i}` }))] });
  assert.equal(odd.ledger.agents.get('z').ctx, 0);
  assert.deepEqual(odd.ledger.agents.get('z').notes, [5]);
  assert.equal(odd.ledger.agents.get('z').handoff, null);
  assert.ok(odd.ledger.agents.size <= L.MAX_AGENTS);
  const mem = L.createLedger();
  L.noteSpawn(mem, { name: 'own', prompt: '' }, { agentId: 'a1' }, 'teammate', T0);
  assert.equal(L.mergeMirror(mem, back), 1);
  const m1 = mem.agents.get('a1');
  assert.equal(m1.name, 'own', 'memory wins where it knows');
  assert.equal(m1.handoff.path, 'a.md', 'gaps filled from the mirror');
  assert.equal(m1.lastAt, T0, 'no request of its own yet: the last request of the mirror');
  assert.equal(m1.status, 'running', 'a running record stays running');
  assert.deepEqual(m1.notes, [250000]);
  const seen = L.createLedger();
  L.noteRequestEnd(seen, 'a1', { u: usage({ cr: 7, cw: 1, cw5: 1 }), stop: 'end_turn', startMs: T0 + 99, now: T0 + 100 });
  L.mergeMirror(seen, back);
  assert.equal(seen.agents.get('a1').lastAt, T0 + 99, 'a request of its own wins');
  assert.equal(seen.agents.get('a1').ttl, '5m');
});

test('accounting: ttlReplay prices a loop at 5m and at 1h (reads within the TTL, writes past it); adviceCounters counts the advice events and the follow-ups', () => {
  const p = PRICES['claude-opus-5-5'];
  const list = [
    { ts: T0, model: 'claude-opus-5-5', in: 0, cr: 0, cw: 100000 },
    { ts: T0 + 2 * M, model: 'claude-opus-5-5', in: 0, cr: 100000, cw: 10000 },
    { ts: T0 + 30 * M, model: 'claude-opus-5-5', in: 0, cr: 110000, cw: 5000 },
  ];
  const r = acc.ttlReplay(list, PRICES);
  const w5 = p.cacheWrite5m;
  const w1 = p.cacheWrite1h;
  const rd = p.cacheRead;
  assert.ok(Math.abs(r['5m'] - (100000 * w5 + (100000 * rd + 10000 * w5) + 115000 * w5) / 1e6) < 1e-9);
  assert.ok(Math.abs(r['1h'] - (100000 * w1 + (100000 * rd + 10000 * w1) + (110000 * rd + 5000 * w1)) / 1e6) < 1e-9);
  assert.deepEqual(r.misses, { '5m': 1, '1h': 0 });
  assert.equal(acc.ttlReplay([{ ts: T0, model: 'nope', cw: 5 }], PRICES).unpriced, 1);
  const ev = (action, f = {}) => ({ component: 'advice', action, ...f });
  const c = acc.adviceCounters([ev('stale-wake'), ev('stale-wake'), ev('refused'), ev('refuse-followup', { followed: 'repeated' }), ev('refuse-followup', { followed: 'handoff-command' }), ev('repeat-passed'), ev('note', { delivered: 'queued' }), ev('note', { delivered: 'refused' }), ev('lapsed-wake', { wakeUsd: 1.5, advised: true }), ev('spawn-size'), { component: 'lifecycle', action: 'applied' }]);
  assert.deepEqual(c, { staleWake: 2, refused: 1, repeatPassed: 1, followups: { repeated: 1, 'handoff-command': 1 }, notes: 2, notesQueued: 1, beforeLapse: 0, rotate: 0, spawnSize: 1, handoffDeclared: 0, handoffCommand: 0, lapsedWakes: 1, lapsedWakeUsd: 1.5, lapsedAdvised: 1 });
});
