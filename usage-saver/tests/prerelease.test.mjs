// Pre-release round (0.3.0): M1 a resumed subagent's add-on goes to the model through the mod's $.session.append
// (Claude Code drops a repeat SubagentStart context while the agent's first copy is in its resumed messages, so the
// hook's answer never reached the model while it was logged as sent); M2 `stats --by-agent` shows an agent under its
// latest kind; M3 `shape.neverTrim.sourceViews` is the switch of the source-view exemption (default on).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as h from '../lib/handlers.mjs';
import * as c from '../lib/core.mjs';
import * as rules from '../lib/rules.mjs';
import * as io from '../lib/node-io.mjs';
import { agentsFrom } from '../scripts/stats.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, hookInput } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runTool, modLines } from './mod-fake.mjs';
import * as ledgerMod from '../lib/ledger.mjs';
import * as compactLib from '../lib/compact.mjs';

const T0 = Date.parse('2026-11-24T12:00:00Z');
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const { pieces } = rules.parsePieces(io.loadRuleTexts({ root: ROOT }).texts);
const ADD_ON = [pieces.addOnHeader[0], ...pieces.longAgent.slice(0, 3)].join('\n');
const LONG3 = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'];
const PENDING = '/data/state/sess-1/r1/addon-pending.json';
const ONCE = '/data/state/sess-1/r1/inject-once.json';
const settle = () => new Promise((r) => setTimeout(r, 25));

let now = T0;
function setup({ env = ENV, files = {}, appendImpl = null } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env, files, appendImpl });
  return { st, hooks, f };
}
const pendingText = (at, extra = {}) => JSON.stringify({ v: 1, at, agentId: 'r1', text: ADD_ON, textSha256: 'abc', chars: ADD_ON.length, lines: LONG3, event: { part: 'add-on', source: 'builtin-add-on', level: 'lite', textSha256: 'abc', chars: ADD_ON.length, tokensEst: 120, lines: { longAgent: LONG3 }, cell: { kind: 'subagent-resumed' }, channel: 'SubagentStart', onceSaved: null }, ...extra });
const onceText = () => JSON.stringify({ at: T0 - 600000, channel: 'SubagentStart', textSha256: 'x', chars: 400, source: 'builtin-lite', level: 'lite', pack: 'none', lines: { longAgent: [] } });
// The SubagentStart of a resume: the command hooks beneath write the pending add-on (as lib/handlers.mjs does) and
// answer nothing.
async function subagentStart(s, { id = 'r1', type = 'general-purpose', write: w = true, answer = {} } = {}) {
  const e = Object.freeze(hookInput({ hook_event_name: 'SubagentStart', agent_id: id, agent_type: type }));
  return s.hooks['classic.SubagentStart'](s.f.$, e, async (x) => {
    assert.equal(x, e);
    if (w) s.f.$._put(PENDING, pendingText(now));
    return answer;
  });
}
async function turnStart(s, agentId = 'r1') {
  const e = Object.freeze({ turnId: `t${now}`, text: 'next task', agentId });
  let nextCalls = 0;
  const r = await s.hooks['turn.start'](s.f.$, e, async (x) => (nextCalls++, assert.equal(x, e), { turnId: e.turnId }));
  return { r, nextCalls, e };
}
const ruleEvents = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'rules');

test('M1: the resume add-on is appended to the agent\'s own conversation at its turn.start, logged as injected only once the engine accepted it, and the once marker gets the lines', async () => {
  const s = setup({ files: { [ONCE]: onceText() } });
  await runStart(s.hooks, s.f.$);
  assert.deepEqual(await subagentStart(s), {}, 'the SubagentStart answer as the hooks gave it');
  assert.equal(s.f.appended.length, 0, 'nothing before the run counts (an append for a loop that is not running is refused)');
  assert.equal(JSON.parse(s.f.written[PENDING]).taken, true, 'the hand-over is marked taken');
  now += 300;
  const t = await turnStart(s);
  assert.deepEqual([t.nextCalls, t.r], [1, { turnId: t.e.turnId }], 'next(e) once, its answer returned');
  assert.equal(s.f.appended.length, 1);
  assert.deepEqual(s.f.appended[0], { message: { type: 'user', content: [{ type: 'text', text: ADD_ON }] }, agentId: 'r1' });
  await settle();
  const inj = ruleEvents(s).filter((x) => x.action === 'injected');
  assert.equal(inj.length, 1);
  assert.deepEqual([inj[0].agent, inj[0].part, inj[0].channel, inj[0].via, inj[0].delivered, inj[0].reinject, inj[0].onceSaved, inj[0].chars, inj[0].tokensEst, inj[0].cell.kind], ['r1', 'add-on', 'session.append', 'turn.start', 'first-request', 'resumed', true, ADD_ON.length, 120, 'subagent-resumed']);
  assert.equal(inj[0].text, undefined, 'never the text in an event');
  const once = JSON.parse(s.f.written[ONCE]);
  assert.deepEqual([once.addOn.lines, once.addOn.channel, once.source, once.level], [LONG3, 'session.append', 'builtin-lite', 'lite'], 'the first text\'s marker kept, the delivered lines added');
  // A later turn of the same agent (or another start without a new hand-over): nothing again.
  now += 2000;
  await subagentStart(s, { write: false });
  await turnStart(s);
  assert.equal(s.f.appended.length, 1, 'the taken hand-over is never appended twice');
});

test('M1: either order: a turn.start that came before the SubagentStart makes the SubagentStart deliver', async () => {
  const s = setup({ files: { [ONCE]: onceText() } });
  await runStart(s.hooks, s.f.$);
  await turnStart(s);
  assert.equal(s.f.appended.length, 0);
  now += 200;
  await subagentStart(s);
  assert.equal(s.f.appended.length, 1);
  await settle();
  assert.equal(ruleEvents(s).find((x) => x.action === 'injected').via, 'SubagentStart');
  // A turn.start long before (another run) does not count.
  const s2 = setup({ files: { [ONCE]: onceText() } });
  await runStart(s2.hooks, s2.f.$);
  await turnStart(s2);
  now += 60000;
  await subagentStart(s2);
  assert.equal(s2.f.appended.length, 0, 'waits for this run\'s turn.start');
  await turnStart(s2);
  assert.equal(s2.f.appended.length, 1);
});

test('M1: a refused or failed append is logged as undelivered (never as injected) and leaves the once marker alone, so the next resume offers the lines again; such a refusal counts against the agent-note breaker', async () => {
  for (const [impl, reason, fails] of [
    [() => ({ deny: 'policy says no' }), 'policy says no', 1],
    [() => {
      throw new Error('EIO');
    }, 'EIO', 1],
  ]) {
    const s = setup({ files: { [ONCE]: onceText() }, appendImpl: impl });
    await runStart(s.hooks, s.f.$);
    await subagentStart(s);
    await turnStart(s);
    await settle();
    const rs = ruleEvents(s);
    assert.equal(rs.filter((x) => x.action === 'injected').length, 0, reason);
    const u = rs.find((x) => x.action === 'add-on-undelivered');
    assert.deepEqual([u.reason, u.via, u.chars, u.lines], [reason, 'turn.start', ADD_ON.length, LONG3]);
    assert.equal(s.f.written[ONCE], undefined, 'the once marker untouched');
    assert.equal([...s.st.failures.values()].reduce((a, b) => a + b, 0), fails, reason);
  }
});

// The agent's step: one request of its run ending with `stop`.
async function agentStep(s, stop, agentId = 'r1') {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, agentId });
  const result = { stopReason: stop, usage: { input_tokens: 10, cache_read_input_tokens: 20000, cache_creation_input_tokens: 100, output_tokens: 5 }, toolUses: [] };
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    return result;
  });
  let r;
  do r = await g.next();
  while (!r.done);
  return r.value;
}

test('M1 on 2.1.330 (the run is not running at its turn.start: "no running loop"): no breaker failure; the add-on is appended after the run\'s first request when that request ends in tool_use (the next request carries it), and logged undelivered when the run ends there', async () => {
  // Refused at turn.start, accepted later.
  let n = 0;
  const notRunning = () => (++n === 1 ? { deny: '$.session.append: refused: no running loop is r1' } : { stored: true, uuid: `row-${n}` });
  const s = setup({ files: { [ONCE]: onceText() }, appendImpl: notRunning });
  await runStart(s.hooks, s.f.$);
  await subagentStart(s);
  await turnStart(s);
  await settle();
  assert.equal(ruleEvents(s).filter((x) => /injected|undelivered/.test(x.action)).length, 0, 'waiting, nothing logged yet');
  now += 4000;
  await agentStep(s, 'tool_use');
  await settle();
  assert.equal(s.f.appended.length, 2);
  const inj = ruleEvents(s).find((x) => x.action === 'injected');
  assert.deepEqual([inj.via, inj.delivered, inj.firstRefusal, inj.onceSaved], ['turn.step', 'next-request', '$.session.append: refused: no running loop is r1', true]);
  assert.equal([...s.st.failures.values()].reduce((a, b) => a + b, 0), 0, '"not running" is no failure of the mechanism');
  await agentStep(s, 'tool_use');
  assert.equal(s.f.appended.length, 2, 'once');
  // The run ends with its first request: not sent, the marker untouched.
  n = 0;
  const e = setup({ files: { [ONCE]: onceText() }, appendImpl: notRunning });
  await runStart(e.hooks, e.f.$);
  await subagentStart(e);
  await turnStart(e);
  await agentStep(e, 'end_turn');
  await settle();
  assert.equal(e.f.appended.length, 1);
  const u = ruleEvents(e).find((x) => x.action === 'add-on-undelivered');
  assert.deepEqual([u.reason, u.stop, u.via], ['run-ended', 'end_turn', 'turn.step']);
  assert.equal(ruleEvents(e).filter((x) => x.action === 'injected').length, 0);
  assert.equal(e.f.written[ONCE], undefined);
});

test('M1: no append for a stale hand-over, for this plugin\'s keep-alive fork, or with the agent-note component off (safe mode)', async () => {
  // A hand-over written before this start (an earlier resume's) is not this start's.
  const s = setup({ files: { [ONCE]: onceText(), [PENDING]: pendingText(T0 - 5000) } });
  await runStart(s.hooks, s.f.$);
  await subagentStart(s, { write: false });
  await turnStart(s);
  assert.equal(s.f.appended.length, 0);
  // The plugin's fork: never (its id is known as a fork).
  const k = setup({ files: { [ONCE]: onceText() } });
  await runStart(k.hooks, k.f.$);
  k.st.ka.forks.set('r1', { target: 'a1', resolve: () => {} });
  await subagentStart(k);
  await turnStart(k);
  assert.equal(k.f.appended.length, 0);
  // Safe mode: class B mechanisms off; the add-on is logged undelivered.
  const m = setup({ env: { ...ENV, USAGE_SAVER_SAFE: '1' }, files: { [ONCE]: onceText() } });
  await runStart(m.hooks, m.f.$);
  await subagentStart(m);
  await turnStart(m);
  await settle();
  assert.equal(m.f.appended.length, 0);
  assert.equal(ruleEvents(m).find((x) => x.action === 'add-on-undelivered').reason, 'component-off');
});

test('M1: a turn.start the append holds is bounded (the engine waits 3 s at most): a hung append lets the run go on and is logged as a timeout', async () => {
  const s = setup({ files: { [ONCE]: onceText() }, appendImpl: () => new Promise(() => {}) });
  await runStart(s.hooks, s.f.$);
  await subagentStart(s);
  const t0 = Date.now();
  const t = await turnStart(s);
  assert.ok(Date.now() - t0 < 3000, 'returned within the engine\'s 3 s');
  assert.deepEqual(t.r, { turnId: t.e.turnId });
  await settle();
  assert.equal(ruleEvents(s).find((x) => x.action === 'add-on-undelivered').reason, 'timeout');
});

test('M1 end to end: the command hook\'s hand-over and the mod\'s delivery agree on the file, the fields and the once marker; the next resume offers nothing', async () => {
  const base = tmpDir('ms-m1-');
  try {
    const data = path.join(base, 'data');
    let hnow = T0;
    const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => hnow });
    write(c.agentRecordPath(data, 'sess-1', 'r1'), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: 'r1', subagentType: 'general-purpose', model: 'claude-opus-5-5', kind: 'subagent-oneshot' })));
    const start = () => h.runHook('subagent-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SubagentStart', agent_id: 'r1', agent_type: 'general-purpose' }, ctx());
    assert.ok(start().hookSpecificOutput, 'the first text');
    hnow += 60000;
    assert.deepEqual(start(), {}, 'the resume: no context answer');
    const dir = path.join(data, 'state', 'sess-1', 'r1');
    const handed = fs.readFileSync(path.join(dir, h.ADDON_PENDING_FILE), 'utf8');
    assert.equal(h.ADDON_PENDING_FILE, 'addon-pending.json');
    // The mod reads the same file (fake engine, same contents) at the resumed agent's start and turn.start.
    const s = setup({ files: { [PENDING]: handed, [ONCE]: fs.readFileSync(path.join(dir, 'inject-once.json'), 'utf8') } });
    now = hnow;
    await runStart(s.hooks, s.f.$);
    await subagentStart(s, { write: false });
    await turnStart(s);
    await settle();
    assert.equal(s.f.appended.length, 1);
    assert.equal(s.f.appended[0].message.content[0].text, ADD_ON);
    const inj = ruleEvents(s).find((x) => x.action === 'injected');
    const hookPending = readEvents(data).find((x) => x.action === 'add-on-pending');
    assert.deepEqual([inj.textSha256, inj.chars, inj.lines.longAgent, inj.cell.kind], [hookPending.textSha256, hookPending.chars, LONG3, 'subagent-resumed']);
    assert.equal(readEvents(data).filter((x) => x.action === 'injected').length, 1, 'the hook counted only the first text');
    // The marker the mod wrote, back on disk: the next resume offers nothing.
    fs.writeFileSync(path.join(dir, 'inject-once.json'), s.f.written[ONCE]);
    hnow += 60000;
    assert.deepEqual(start(), {});
    assert.equal(readEvents(data).at(-1).action, 'skip-repeat');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- M2

test('M2: stats --by-agent shows an agent under its latest kind (a one-shot subagent resumed later is subagent-resumed)', () => {
  const ts = (ms) => new Date(T0 + ms).toISOString();
  const spawn = (ms, kind) => ({ t: 'spawn', v: 1, ts: ts(ms), session: 's1', agent: 'p1', kind, agentType: 'general-purpose', model: 'claude-fable-5-2' });
  const req = (ms, kind) => ({ t: 'req', v: 1, ts: ts(ms), start: T0 + ms, session: 's1', agent: 'p1', kind, model: 'claude-fable-5-2', in: 5, cr: 1000, cw: 100, out: 10, effort: 'medium' });
  const records = { spawn: [spawn(0, 'subagent-oneshot'), spawn(600000, 'subagent-resumed')], req: [req(1000, 'subagent-oneshot'), req(601000, 'subagent-resumed')], limits: [], end: [], compact: [], ping: [], keepalive: [] };
  const events = [{ ts: ts(500), session: 's1', agent: 'p1', component: 'rules', action: 'injected', part: 'text', level: 'full', chars: 1317, cell: { kind: 'subagent-oneshot', effort: 'medium' }, model: 'claude-fable-5-2' }];
  const kindOf = (recs) => agentsFrom({ subagents: [], records: recs, events }).get('s1|p1').kind;
  assert.equal(kindOf(records), 'subagent-resumed');
  // Out of order in the files: the time decides, not the order read.
  assert.equal(kindOf({ ...records, spawn: [...records.spawn].reverse(), req: [...records.req].reverse() }), 'subagent-resumed');
  // An agent seen under one kind keeps it; the other facts still fill from the first source that has them.
  assert.equal(kindOf({ ...records, spawn: [spawn(0, 'subagent-oneshot')], req: [req(1000, 'subagent-oneshot')] }), 'subagent-oneshot');
  const a = agentsFrom({ subagents: [], records, events }).get('s1|p1');
  assert.deepEqual([a.agentType, a.model, a.effort, a.rules.level], ['general-purpose', 'claude-fable-5-2', 'medium', 'full']);
});

// ---------------------------------------------------------------- M3

test('M3: shape.neverTrim.sourceViews is the source-view switch: on by default (a large source view is never spilled); false lets one spill like any large output, while a path under shape.neverTrim.dirs stays untouched', () => {
  const base = tmpDir('ms-m3-');
  try {
    const data = path.join(base, 'data');
    const big = Array.from({ length: 900 }, (_, i) => `int f${i}(void) { return ${i}; } /* line ${i} */`).join('\n');
    const post = (command, config) => {
      const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(config ? { USAGE_SAVER_CONFIG: JSON.stringify(config) } : {}) }, cfgDir: path.join(base, 'cfg'), home: base });
      return h.runHook('post-bash', { session_id: 'sess-m3', cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_${Math.random().toString(36).slice(2)}`, tool_input: { command }, tool_response: { stdout: big, stderr: '', interrupted: false } }, ctx);
    };
    const spilled = (out) => !!(out && out.hookSpecificOutput && out.hookSpecificOutput.updatedToolOutput);
    assert.equal(DEFAULTS.shape.neverTrim.sourceViews, true);
    assert.equal(spilled(post('cat parse.c')), false, 'default: a source view is never trimmed');
    assert.equal(spilled(post('cat build.log')), true, 'control: a large log is spilled');
    const off = { version: 2, shape: { neverTrim: { sourceViews: false } } };
    assert.equal(spilled(post('cat parse.c', off)), true, 'sourceViews false: a source view spills (lossless, the file keeps it)');
    assert.equal(spilled(post('git diff HEAD~1', off)), true);
    assert.equal(spilled(post('cat src/parse.c', off)), false, 'a path under shape.neverTrim.dirs is never trimmed whatever the switch says');
    assert.equal(spilled(post('cd src && grep -rn kestrel .', off)), false);
    // Validation: not a boolean = an error, the default kept.
    const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, shape: { neverTrim: { sourceViews: 'no' } } }), envConfigText: null, env: {} });
    assert.equal(r.config.shape.neverTrim.sourceViews, true);
    assert.ok(r.errors.some((x) => /sourceViews/.test(x)), r.errors.join('; '));
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- keep-alive renewal in the ledger

// A resumed-style subagent `a1` kept warm by one keep-alive fork (`fk1`, the B9b review scaffolding): the ledger's cache
// state runs from the renewing ping, so a message from the lead 62 min after a1's last request (1h cache) is no stale
// wake: no refuse-once, no advice line; without the ping the same message is refused once.
const KA_T0 = Date.parse('2026-11-24T10:00:00Z');
const MIN = 60000;
const kaUsage = (ctx) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5 });
const OVERLAY = (ka) => JSON.stringify({ version: 1, rules: [{ id: 'sub', when: { kind: ['subagent-oneshot', 'subagent-resumed', 'subagent-background'] }, set: { 'keepalive.enabled': ka, 'keepalive.minContext': 20000, 'resume.refuseOnce': true, 'resume.refuseMinContext': 50000, 'resume.adviceMinContext': 10000 } }] });
async function kaSetup(ka, { onSpawn = null, onFork = null } = {}) {
  let s;
  const turnStart2 = async (agentId) => {
    const e = Object.freeze({ turnId: `t${now}`, ...(agentId ? { agentId } : {}) });
    await s.hooks['turn.start'](s.f.$, e, async () => ({ turnId: e.turnId }));
  };
  const step2 = async (agentId, ctx, cr) => {
    const e = Object.freeze({ turnId: `t${now}`, index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, ...(agentId ? { agentId } : {}) });
    const u = cr === undefined ? kaUsage(ctx) : { input_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: ctx - cr - 10, ephemeral_1h_input_tokens: ctx - cr - 10, output_tokens: 5 };
    const g = s.hooks['turn.step'](s.f.$, e, async function* () {
      return { stopReason: 'end_turn', usage: u, toolUses: [] };
    });
    let r;
    do r = await g.next();
    while (!r.done);
  };
  const complete2 = async (agentId) => {
    await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: `t${now}`, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false, ...(agentId ? { agentId } : {}) }), async () => ({ text: 'OK' }));
    await settle();
  };
  const spawnImpl = async (args) => {
    if (onSpawn) onSpawn(s);
    const r = await s.hooks['agent.spawn'](s.f.$, Object.freeze({ ...args, tool_use_id: '', fork: true, background: true, parentModel: 'claude-haiku-5-5' }), async () => ({ agentId: 'fk1', model: 'claude-haiku-5-5' }));
    setTimeout(async () => {
      await turnStart2('fk1');
      now += 1000;
      await step2('fk1', 60000, 59900);
      await s.hooks['agent.report'](s.f.$, Object.freeze({ agentId: 'fk1', parentAgentId: 'a1', subagentType: 'fork', status: 'completed', text: 'OK' }), async () => ({ text: 'OK' }));
      await complete2('fk1');
    }, 5);
    return r;
  };
  now = KA_T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const forkImpl = onFork ? (req) => (onFork(s, req), { isAnswered: true, effort: 'medium', usage: { input_tokens: 6, output_tokens: 4, cache_read_input_tokens: 59990, cache_creation_input_tokens: 4 } }) : null;
  const f = fake({ env: ENV, files: { '/data/policy.json': OVERLAY(ka) }, manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], spawnImpl, forkImpl });
  s = { st, hooks, f };
  await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  await turnStart2();
  await step2(undefined, 60000);
  await complete2();
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await turnStart2('a1');
  await step2('a1', 60000);
  await complete2('a1');
  return s;
}

test('keep-alive renewal: an agent the plugin kept warm is not "lapsed" for the stale-wake line and refuse-once (the ledger\'s cache state runs from the renewing ping); /usage-saver:agents sees it warm through the mirror', async () => {
  const s = await kaSetup(true);
  const long = s.f.liveTimers().filter((t) => t.ms > 30000);
  assert.equal(long.length, 2, 'the main loop and the agent each have an idle timer');
  const timer = long[1];
  now = KA_T0 + 54 * MIN;
  timer.fired = true;
  await timer.fn();
  await settle();
  await settle();
  const ping = modLines(s.st, s.f.written).find((x) => x.component === 'keepalive' && x.action === 'ping');
  assert.ok(ping && ping.renewed === true, JSON.stringify(ping));
  const rec = mod.lifeStateForTest().ledger.agents.get('a1');
  assert.equal(rec.renewedAt, KA_T0 + 54 * MIN);
  assert.equal(ledgerMod.cacheState(rec, KA_T0 + 62 * MIN).state, 'warm');
  assert.equal(ledgerMod.cacheState({ ...rec, renewedAt: null }, KA_T0 + 62 * MIN).state, 'lapsed', 'control: the same record without the renewal');
  const mirror = Object.entries(s.f.written).filter(([k]) => k.endsWith('/ledger.json')).map(([, v]) => JSON.parse(v)).at(-1);
  assert.equal(mirror.agents.find((a) => a.id === 'a1').renewedAt, KA_T0 + 54 * MIN, 'the mirror keeps it (scripts/agents.mjs)');
  now = KA_T0 + 62 * MIN;
  const r = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: 'toolu_s1', to: 'a1', message: 'Open round 4.' }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
  assert.equal(r.sent.length, 1, 'sent, not refused');
  assert.ok(!(r.returned && r.returned.deny), JSON.stringify(r.returned));
  await settle();
  assert.equal(modLines(s.st, s.f.written).filter((x) => x.component === 'advice' && /refused|stale-wake/.test(x.action)).length, 0);
  // Control: no keep-alive for the agent: the same message at the same time is refused once.
  const c2 = await kaSetup(false);
  now = KA_T0 + 62 * MIN;
  const r2 = await runTool(c2.hooks, c2.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: 'toolu_s2', to: 'a1', message: 'Open round 4.' }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
  assert.ok(r2.returned && typeof r2.returned.deny === 'string', 'refused once');
});

// ---------------------------------------------------------------- the keep-alive forks in the command hooks' accounting

test('keep-alive forks in the accounting: the mod opens a fork window in the ids file BEFORE $.model.fork / $.agent.spawn; the SubagentStart hook gives the agent fork no rules text (skip-ka-fork, nothing counted as sent) and the SubagentStop hook does not count the main ping\'s $.model.fork as a hidden fork', async () => {
  const KAF = '/data/state/sess-1/ka-forks.json';
  const seen = {};
  const s = await kaSetup(true, {
    onFork: (x) => (seen.fork = JSON.parse(x.f.written[KAF] || 'null')),
    onSpawn: (x) => (seen.spawn = JSON.parse(x.f.written[KAF] || 'null')),
  });
  const long = s.f.liveTimers().filter((t) => t.ms > 30000);
  now = KA_T0 + 54 * MIN;
  for (const t of long) {
    t.fired = true;
    await t.fn();
    await settle();
  }
  await settle();
  assert.equal(seen.fork && seen.fork.window && seen.fork.window.kind, 'model', JSON.stringify(seen.fork));
  assert.equal(seen.spawn && seen.spawn.window && seen.spawn.window.kind, 'agent', JSON.stringify(seen.spawn));
  assert.ok(seen.spawn.window.from <= now && now <= seen.spawn.window.until);
  // The command hooks, reading that file.
  const base = tmpDir('ms-kaf-');
  try {
    const data = path.join(base, 'data');
    let hnow = T0;
    const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => hnow });
    const ids = (w) => write(path.join(data, 'state', 'sess-1', 'ka-forks.json'), JSON.stringify(w ? { v: 1, ids: [], window: w } : { v: 1, ids: [] }));
    const start = (id, type) => h.runHook('subagent-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SubagentStart', agent_id: id, agent_type: type }, ctx());
    const stop = (id) => h.runHook('subagent-stop', { session_id: 'sess-1', cwd: base, hook_event_name: 'SubagentStop', agent_id: id, agent_type: '' }, ctx());
    ids({ kind: 'agent', from: T0 - 1000, until: T0 + 30000 });
    assert.deepEqual(start('fk9', 'fork'), {}, 'the plugin\'s fork: no text');
    assert.ok(start('gp1', 'general-purpose').hookSpecificOutput, 'another agent starting in the window: its text as usual');
    hnow = T0 + 31000;
    assert.ok(start('fk10', 'fork').hookSpecificOutput, 'a fork after the window is not the plugin\'s');
    ids({ kind: 'model', from: T0 + 40000, until: T0 + 70000 });
    hnow = T0 + 41000;
    stop('mf1');
    assert.ok(start('fk11', 'fork').hookSpecificOutput, 'a fork starting in the main ping\'s window is not the plugin\'s (a $.model.fork has no SubagentStart)');
    hnow = T0 + 71000;
    stop('suggest1');
    const ev = readEvents(data);
    assert.deepEqual(ev.filter((x) => x.action === 'skip-ka-fork').map((x) => x.agent), ['fk9']);
    assert.deepEqual(ev.filter((x) => x.action === 'injected').map((x) => x.agent), ['gp1', 'fk10', 'fk11']);
    assert.deepEqual(ev.filter((x) => x.action === 'hidden-fork').map((x) => x.agent), ['suggest1'], 'the ping\'s model fork is not counted; the engine\'s own is');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- M6 (stub re-probes)

test('M6: the cache check after a stub never fails a request that read the system prompt and tools (token-dense history: the 3-chars-per-token estimate of the readable prefix is far too large); a request that read essentially nothing still fails; half or more still passes', () => {
  // Measured shape (Sonnet / Opus / Fable probes, 2.1.331): a long history from the first stub, of code
  // of Python (~1.65 chars per token): the estimate was far above the real readable prefix (the system prompt and tools, 7,330 read).
  assert.equal(compactLib.cacheVerdict(7330, 33300), null, 'the probes: no verdict (was none before too)');
  // The same at 300k of code: estimate ~142k, read 7.3k (a whole cache): no longer a fail.
  assert.equal(compactLib.cacheVerdict(7330, 142000), null);
  assert.equal(compactLib.cacheVerdict(0, 142000), 'fail', 'nothing read: the prefix was broken (or the cache is cold)');
  assert.equal(compactLib.cacheVerdict(1500, 30000), 'fail');
  assert.equal(compactLib.cacheVerdict(80000, 142000), 'pass');
  assert.equal(compactLib.CACHE_FAIL_ABS, 2048);
});
