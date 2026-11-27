// chaos-mod: every mod hook (session.start, turn.step, agent.spawn) x every `$` method it calls, made to throw,
// reject, hang, refuse access (EACCES) or answer garbage (bad JSON), under the shipped defaults and
// with the old PROFILE=lean spelling in the environment. Fail-open means: `next` is called exactly once, with the identical
// event object; the
// stream chunks and the result come back by identity; nothing throws; and every failure the mod did
// not absorb by design is logged as an `error` event.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import { fake, breakMethod, capture, runStep, runSpawn, runStart, modLines, MOD_METHODS, MODES } from './mod-fake.mjs';

const SCENARIOS = {
  defaults: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' },
  'old spelling PROFILE=lean': { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', USAGE_SAVER_PROFILE: 'lean' },
};

// Failures the mod absorbs by design without an `error` event (the value is treated as absent and
// the decision takes its conservative branch), as `method:mode`. Any other failure of a method the
// path used must log an error.
const ABSORBED = new Set([
  // readEnv: an env read that rejects counts as unset.
  'env.get:reject', 'env.get:eacces',
  // readOrNull: a file that cannot be read counts as missing.
  'fs.read:throw', 'fs.read:reject', 'fs.read:eacces', 'fs.read:garbage',
  // resolveAgent: no agent list -> names unknown -> not targeted.
  'agent.list:throw', 'agent.list:reject', 'agent.list:eacces', 'agent.list:garbage',
  // sessionId: no session id -> logged under null.
  'session.id:throw', 'session.id:reject', 'session.id:eacces', 'session.id:garbage',
  // hasAnswered: rows unreadable -> "unavailable", decided as a first request only when index 0.
  'session.messages:throw', 'session.messages:reject', 'session.messages:eacces', 'session.messages:garbage',
  // projectDir: no root or cwd -> no project agent file.
  'session.root:throw', 'session.root:reject', 'session.root:eacces', 'session.root:garbage', 'session.root:hang',
  'session.cwd:throw', 'session.cwd:reject', 'session.cwd:eacces', 'session.cwd:garbage',
  // the deadline timer itself: without it the hook waits on its own work, which is healthy here.
  'clock.after:throw', 'clock.after:reject', 'clock.after:eacces', 'clock.after:garbage', 'clock.after:hang',
  // writeLog: a log that cannot be written keeps its lines in memory (the error is the log itself).
  'fs.write:garbage',
  // fs.list only looks for the data folder, which the environment names here, and for the compat
  // verdicts and this session's breakers: a folder that cannot be listed holds none (the normal state).
  'fs.list:throw', 'fs.list:reject', 'fs.list:hang', 'fs.list:eacces', 'fs.list:garbage',
  // B8: the engine version (asked once per load for the compat verdicts): unknown -> no verdict is recorded
  // and the components act as on an unverified version; nothing else depends on it.
  'session.version:throw', 'session.version:reject', 'session.version:hang', 'session.version:eacces', 'session.version:garbage',
  // a garbage env value is not a string: treated as unset.
  'env.get:garbage',
  // B9 review F6: the ledger mirror that could not be read is checked for existence; a check that fails cannot tell,
  // so the restore is tried again later and the mirror is not written over meanwhile (nothing lost, nothing to log).
  'fs.exists:throw', 'fs.exists:reject', 'fs.exists:eacces', 'fs.exists:garbage',
  // 0.5.0 R1.5: the two-savers guard asks for CLAUDE_PID once per load (hookEnvOf); none -> no heartbeat check, no other saver.
  'process.hookEnv:throw', 'process.hookEnv:reject', 'process.hookEnv:eacces', 'process.hookEnv:garbage',
]);
// turn.step only: a log write that fails keeps its lines (nothing to log, nothing lost).
const ABSORBED_STEP = new Set(['fs.write:throw', 'fs.write:reject', 'fs.write:eacces']);

function checkStep(r, e) {
  assert.equal(r.sent.length, 1, 'next is called exactly once');
  assert.equal(r.sent[0], e, 'identical request');
  assert.equal(r.returned, r.result, 'the result comes back by identity');
  assert.deepEqual(r.yielded.map((c, i) => c === r.chunks[i]), r.chunks.map(() => true), 'every chunk passes by identity');
}

const step = (o = {}) => Object.freeze({ turnId: 't1', index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 9, agentId: 'f1', ...o });
const spawnEvent = () => Object.freeze({ tool_use_id: 'toolu_1', subagentType: 'hunter-finder', prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5', background: false, fork: false });

for (const [scenario, env] of Object.entries(SCENARIOS)) {
  for (const hook of ['turn.step', 'agent.spawn']) {
    test(`chaos-mod ${hook} (${scenario}): each $ method x ${MODES.join('/')} fails open`, async () => {
      const unlogged = [];
      for (const method of MOD_METHODS) {
        for (const mode of MODES) {
          const cell = `${method}:${mode}`;
          const st = mod.resetForTest(() => 1_000_000);
          const { hooks } = capture();
          const healthy = fake({ env });
          // The spawn happens first on a healthy engine when the step is under test.
          if (hook === 'turn.step') await runSpawn(hooks, healthy.$, spawnEvent(), { agentId: 'f1', model: 'claude-mythos-5-2' });
          const $ = breakMethod(healthy.$, method, mode);
          let used;
          if (hook === 'turn.step') {
            const e = step();
            const r = await runStep(hooks, $, e);
            checkStep(r, e);
            // A later request of the same agent on a healthy engine still passes cleanly.
            const e2 = step({ index: 1, messageCount: 11 });
            const r2 = await runStep(hooks, healthy.$, e2);
            checkStep(r2, e2);
          } else {
            const e = spawnEvent();
            const res = { agentId: 'f1', model: 'claude-mythos-5-2' };
            const s = await runSpawn(hooks, $, e, res);
            assert.equal(s.sent.length, 1, `${cell}: next once`);
            assert.equal(s.sent[0], e, `${cell}: identical spawn event`);
            assert.equal(s.returned, res, `${cell}: identical result`);
          }
          // Was the broken method on this path? Probe the same path on a healthy engine.
          const probe = fake({ env });
          const st2 = mod.resetForTest(() => 1_000_000);
          const { hooks: h2 } = capture();
          if (hook === 'turn.step') {
            await runSpawn(h2, probe.$, spawnEvent(), { agentId: 'f1', model: 'claude-mythos-5-2' });
            const pre = { ...probe.calls };
            await runStep(h2, probe.$, step());
            used = (probe.calls[method] || 0) > (pre[method] || 0);
          } else {
            await runSpawn(h2, probe.$, spawnEvent());
            used = (probe.calls[method] || 0) > 0;
          }
          void st2;
          const errors = modLines(st, healthy.written).filter((x) => x.component === 'error');
          if (used && !ABSORBED.has(cell) && !(hook === 'turn.step' && ABSORBED_STEP.has(cell)) && errors.length === 0) unlogged.push(cell);
          // (B5 review F6: telemetry write errors carry a code only.)
          for (const x of errors) assert.ok(typeof x.message === 'string' || typeof x.code === 'string', JSON.stringify(x));
        }
      }
      assert.deepEqual(unlogged, [], 'every failure the mod did not absorb by design is logged as an error event');
    });
  }
}

test('chaos-mod: every $ method hangs at once (the clock aside): the request and the spawn still pass, unchanged, and the timeouts are logged', async () => {
  for (const env of Object.values(SCENARIOS)) {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    let { $ } = fake({ env });
    for (const m of MOD_METHODS) if (m !== 'clock.after') $ = breakMethod($, m, 'hang');
    const e = spawnEvent();
    const s = await runSpawn(hooks, $, e);
    assert.equal(s.sent[0], e);
    assert.equal(s.returned, s.result);
    const q = step();
    const r = await runStep(hooks, $, q);
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0], q, 'a hung plan sends the request unchanged');
    assert.equal(r.returned, r.result);
    const msgs = st.lines.map((l) => JSON.parse(l)).filter((x) => x.component === 'error').map((x) => `${x.action}: ${x.message.split('\n')[0]}`);
    assert.ok(msgs.some((m) => /^turn\.step: Error: timed out after 2000 ms; request sent unchanged/.test(m)), msgs.join(' | '));
    assert.ok(msgs.some((m) => /^agent\.spawn\.pending: Error: timed out/.test(m)), msgs.join(' | '));
  }
});

// Drives a hook with a `next` that records, at the moment it is called, how many deadlines the mod
// had started and whether an error line was already logged.
async function atNext(hook, $, e, st, counter) {
  const seen = {};
  const snap = () => {
    seen.timers = counter.timers;
    seen.errorsLogged = st.lines.map((l) => JSON.parse(l)).filter((x) => x.component === 'error').length;
  };
  if (hook === 'turn.step') {
    const { hooks } = capture();
    const g = hooks['turn.step']($, e, async function* (x) {
      snap();
      yield { kind: 'text', text: 'a' };
      return { usage: null, sent: x };
    });
    let r;
    do r = await g.next();
    while (!r.done);
    return { seen, returned: r.value };
  }
  const { hooks } = capture();
  const returned = await hooks['agent.spawn']($, e, async (x) => {
    snap();
    return { agentId: 'f1', model: 'claude-mythos-5-2', sent: x };
  });
  return { seen, returned };
}

test('F3: a hung $ holds a request or a spawn for one deadline only: the timeout is logged after next, not before it', async () => {
  for (const env of Object.values(SCENARIOS)) {
    for (const hook of ['turn.step', 'agent.spawn']) {
      const st = mod.resetForTest(() => 1_000_000);
      let { $ } = fake({ env });
      for (const m of MOD_METHODS) if (m !== 'clock.after') $ = breakMethod($, m, 'hang');
      const counter = { timers: 0 };
      const after = $.clock.after;
      $ = { ...$, clock: { ...$.clock, after: (ms, fn) => (counter.timers++, after(ms, fn)) } };
      const e = hook === 'turn.step' ? step() : spawnEvent();
      const { seen, returned } = await atNext(hook, $, e, st, counter);
      assert.equal(returned.sent, e, `${hook}: the event goes on unchanged`);
      assert.equal(seen.timers, 1, `${hook}: only the plan deadline ran before next (no logging deadlines)`);
      assert.equal(seen.errorsLogged, 0, `${hook}: nothing was logged before next`);
      const msgs = st.lines.map((l) => JSON.parse(l)).filter((x) => x.component === 'error').map((x) => x.action);
      assert.ok(msgs.includes(hook === 'turn.step' ? 'turn.step' : 'agent.spawn.pending'), `${hook}: the timeout is logged after next (${msgs.join(', ')})`);
    }
  }
});

test('F3: a plan that throws is logged after next too', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const counter = { timers: 0 };
  const base = fake({ env: SCENARIOS.defaults });
  // A plugin root that throws when read: getConfig fails outside every absorbing helper.
  const $2 = { ...base.$, plugin: { name: 'usage-saver', get root() { throw new Error('chaos: root'); } } };
  const { seen } = await atNext('turn.step', $2, step(), st, counter);
  assert.equal(seen.errorsLogged, 0, 'nothing logged before next');
  assert.ok(st.lines.map((l) => JSON.parse(l)).some((x) => x.component === 'error' && x.action === 'turn.step' && /chaos: root/.test(x.message)));
});

test('F2: a pending record whose spawn already timed out is never written', async () => {
  // Direct: an expired guard stops the write.
  mod.resetForTest(() => 1_000_000);
  const st = mod.resetForTest(() => 1_000_000);
  const direct = fake({ env: SCENARIOS.defaults });
  assert.equal(await mod.recordPending(direct.$, st, spawnEvent(), 1_000_000, 'toolu_9', { expired: true }), null);
  assert.equal(Object.keys(direct.written).filter((k) => k.includes('/pending/')).length, 0, 'an expired guard writes nothing');
  const control = await mod.recordPending(direct.$, st, spawnEvent(), 1_000_000, 'toolu_9', { expired: false });
  assert.ok(control && direct.written[control], 'with a live guard the pending file is written (the check is not vacuous)');
  // Through the hook: the session id arrives after the deadline; the late call must not write.
  mod.resetForTest(() => 1_000_000);
  const base = fake({ env: SCENARIOS.defaults });
  let release;
  const slow = { ...base.$, session: { ...base.$.session, id: () => new Promise((r) => (release = () => r('sess-1'))) } };
  const e = spawnEvent();
  const s = await runSpawn(capture().hooks, slow, e);
  assert.equal(s.sent[0], e, 'the spawn goes on unchanged');
  release();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(Object.keys(base.written).filter((k) => k.includes('/pending/')), [], 'no pending file is left behind to be read as unresolved');
});

// ---------------------------------------------------------------- session.start

// Scenarios for session.start: STANDARD with agent teams on an interactive Opus main (all five switches
// asked for), and the profile off (none may ever be set).
// 0.5.0 (WP3): STANDARD sets no window; the scenario asks for the five-plus-window switches through a config key.
const WIN_CFG = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 433000 } }) };
const START = {
  'standard, teams, interactive': { env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, model: 'claude-opus-5-5', want: 6, files: WIN_CFG }, // 0.4.0: + progress summaries off; 0.5.0: the window from a config key (STANDARD sets none)
  // 0.5.0 WP3 review F10: the shipped default (STANDARD, no window; the start observation is on the path) stays under the matrix.
  'standard default': { env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, model: 'claude-opus-5-5', want: 5 },
  'profile off': { env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', USAGE_SAVER_PROFILE: 'off' }, model: 'claude-opus-5-5', want: 0 },
};
const startEvent = () => Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
// Failures session.start absorbs by design, with no `error` event:
const START_ABSORBED = new Set([
  // 0.5.0 R1.5: the two-savers guard finds the project folder through projectDir; none -> the project settings scopes are not read.
  'session.root:throw', 'session.root:reject', 'session.root:eacces', 'session.root:garbage',
  'session.cwd:throw', 'session.cwd:reject', 'session.cwd:eacces', 'session.cwd:garbage',
  // no pid / plugin data folder from the engine: the heartbeat is the session file only (data folder from the env here)
  'process.hookEnv:throw', 'process.hookEnv:reject', 'process.hookEnv:eacces', 'process.hookEnv:garbage',
  // no session id: logged and written under null / what the engine answered
  'session.id:throw', 'session.id:reject', 'session.id:eacces', 'session.id:garbage',
  // the main model unknown: the safest price class (A1: unknown facts take the conservative branch)
  'session.model:throw', 'session.model:reject', 'session.model:eacces', 'session.model:garbage',
  // the engine version in the heartbeat is left null
  'session.version:throw', 'session.version:reject', 'session.version:eacces', 'session.version:garbage', 'session.version:hang',
  // the deadline timer itself (as for the other hooks)
  'clock.after:throw', 'clock.after:reject', 'clock.after:eacces', 'clock.after:garbage', 'clock.after:hang',
  // a write that answers garbage resolved: the heartbeat is taken as written
  'fs.write:garbage',
]);
// Cells where the user's choice cannot be read for some or all switches: then those switches are never set.
const NO_SET = { 'settings.read': 'all', 'env.get': 'all', 'session.usage': 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' };

test('chaos-mod session.start: each $ method x throw/reject/hang/eacces/garbage: next once with the identical event, nothing set outside the allowlist, nothing set when the user value cannot be read, every failure not absorbed by design logged', async () => {
  for (const [scenario, sc] of Object.entries(START)) {
    // Control: a healthy engine sets what the scenario asks for (the checks below are not vacuous).
    const ctl = fake({ env: sc.env, model: sc.model, files: sc.files });
    mod.resetForTest(() => 1_000_000);
    await runStart(capture().hooks, ctl.$, startEvent());
    assert.equal(ctl.sets.length, sc.want, `${scenario}: control`);
    const unlogged = [];
    for (const method of MOD_METHODS) {
      for (const mode of MODES) {
        const cell = `${method}:${mode}`;
        const st = mod.resetForTest(() => 1_000_000);
        const { hooks } = capture();
        const healthy = fake({ env: sc.env, model: sc.model, files: sc.files });
        const $ = breakMethod(healthy.$, method, mode);
        const e = startEvent();
        const r = await runStart(hooks, $, e);
        assert.equal(r.sent.length, 1, `${scenario} ${cell}: next once`);
        assert.equal(r.sent[0], e, `${scenario} ${cell}: identical event`);
        assert.equal(r.returned, r.result, `${scenario} ${cell}: identical result`);
        // Let a hung call that answers late settle nothing further.
        await new Promise((res) => setTimeout(res, 5));
        for (const [n, v] of healthy.sets) {
          assert.ok(lc.SWITCH_NAMES.includes(n), `${scenario} ${cell}: ${n} is on the allowlist`);
          assert.ok(lc.allowedSwitchValue(n, v), `${scenario} ${cell}: ${n}=${v} is an allowed value`);
        }
        if (sc.want === 0) assert.deepEqual(healthy.sets, [], `${scenario} ${cell}: profile off sets nothing`);
        const blocked = NO_SET[method];
        if (blocked === 'all') assert.deepEqual(healthy.sets, [], `${scenario} ${cell}: the user's choice cannot be read: nothing set`);
        else if (blocked) assert.ok(!healthy.sets.some(([n]) => n === blocked), `${scenario} ${cell}: ${blocked} not set`);
        // Was the broken method on this path?
        const probe = fake({ env: sc.env, model: sc.model, files: sc.files });
        mod.resetForTest(() => 1_000_000);
        await runStart(capture().hooks, probe.$, startEvent());
        const used = (probe.calls[method] || 0) > 0;
        const errors = modLines(st, healthy.written).filter((x) => x.component === 'error');
        // 0.5.0 WP3: the start observation absorbs a failing session.usage by design (no window of the plugin's own to read back: every use falls back); in the default scenario nothing else reads it
        // WP5 fix round 6: under `profile off` the same reading is made for the model's card only, absorbed the same way
        const observedOnly = (scenario === 'standard default' || scenario === 'profile off') && method === 'session.usage';
        if (used && !START_ABSORBED.has(cell) && !observedOnly && errors.length === 0) unlogged.push(`${scenario} ${cell}`);
        for (const x of errors) assert.equal(typeof x.message, 'string');
      }
    }
    assert.deepEqual(unlogged, [], 'every failure session.start did not absorb by design is logged as an error event');
  }
});

test('chaos-mod session.start: every $ method hangs at once (the clock aside): the session starts within the deadline, nothing is set, the timeout is logged after next', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const base = fake({ env: START['standard, teams, interactive'].env, model: 'claude-opus-5-5', files: WIN_CFG });
  let $ = base.$;
  for (const m of MOD_METHODS) if (m !== 'clock.after') $ = breakMethod($, m, 'hang');
  let errorsAtNext = null;
  const e = startEvent();
  const { hooks } = capture();
  const t0 = Date.now();
  const returned = await hooks['session.start']($, e, async (x) => {
    errorsAtNext = st.lines.map((l) => JSON.parse(l)).filter((y) => y.component === 'error').length;
    return { cwd: x.cwd, sent: x };
  });
  assert.equal(returned.sent, e);
  assert.ok(Date.now() - t0 < 2000, 'bounded by the scaled deadlines');
  assert.equal(errorsAtNext, 0, 'nothing logged before next');
  assert.deepEqual(base.sets, []);
  const msgs = st.lines.map((l) => JSON.parse(l)).filter((x) => x.component === 'error').map((x) => `${x.action}: ${x.message.split('\n')[0]}`);
  assert.ok(msgs.some((m) => /^session\.start: Error: timed out after 3000 ms/.test(m)), msgs.join(' | '));
});

test('chaos-mod session.start: a set that hangs past the deadline stops the sets after it, and the heartbeat records the hung one as pending, not in force', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const base = fake({ env: START['standard, teams, interactive'].env, model: 'claude-opus-5-5', files: WIN_CFG });
  const set = base.$.env.set;
  const $ = { ...base.$, env: { ...base.$.env, set: (n, v) => (n === 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER' ? new Promise(() => {}) : set(n, v)) } };
  const r = await runStart(capture().hooks, $, startEvent());
  assert.equal(r.sent[0], r.e);
  // 0.5.0 WP6: the sets run in SET_ORDER (window, TTL, then the rest), so the TTL goes out before the hung countdown.
  assert.deepEqual(base.sets.map(([n]) => n), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'], 'the sets after the hung one were not sent');
  const hb = JSON.parse(base.written['/data/state/sess-1/mod.json']);
  assert.equal(hb.switches.CLAUDE_CODE_TOTAL_TOKENS_REMINDER.result, 'pending');
  assert.equal(hb.switches.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION.result, 'not-set');
  assert.deepEqual(lc.switchesInForce(hb.switches), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: base.sets[1][1] });
  assert.ok(st.lines.map((l) => JSON.parse(l)).some((x) => x.component === 'error' && x.action === 'session.start'));
});
