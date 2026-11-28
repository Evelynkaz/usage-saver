// Cross-review round X5, part 1: a typed `/autocompact <value>` while the plugin's own compaction window is in force. The mod's
// command.run hook sees the command BEFORE it runs (measured live); the plugin withdraws its window variable first, so Claude
// Code applies the person's value as it would without the plugin. The mod runs on the fake engine; the clock is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as cold from '../lib/coldcut.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const W = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const T0 = Date.parse('2026-11-24T10:00:00Z');
const H = 3600000;
const SOURCE = 'slash command /autocompact';
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const cfg = (o) => ({ '/data/config.json': JSON.stringify({ version: 2, keepalive: { maxPingsPerSession: 0 }, ...o }) });
const STRONG = cfg({ profile: 'strong' }); // the guard is on: haiku on a 200K window gets 125000
const STRONG_NG = cfg({ profile: 'strong', window: { stepGuard: 'off' } }); // the profile's own value (the cold-cut tests)
const STANDARD = cfg({ profile: 'standard' });
const OFF = cfg({ profile: 'off' });
const SECRET = 'sk-ant-api03-SECRET-ARGUMENT-0123456789';
const settle = () => new Promise((r) => setTimeout(r, 25));
const processFile = lc.processHeartbeatPath('/data', '4242');
const markerFile = lc.coldMarkerPath('/data', '4242');

const STAT = (start) => `4242 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;

let now = T0;
async function begin({ files = STRONG, env = ENV, ...rest } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  // X6 F1: a process whose start time is known (a /clear or a reload of the same process finds it again); a test passes `'/proc/4242/stat': null` for a host without /proc
  const f = fake({ env, files: { '/proc/4242/stat': STAT('111'), ...files }, model: 'claude-haiku-5-5', manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], ...rest });
  await runStart(hooks, f.$, INTERACTIVE);
  await settle();
  return { st, hooks, f };
}
// Types a command; `order` records the unset of the variable and the engine's own run of the command, in time order.
async function typed(s, args, command = 'autocompact', order = []) {
  const real = s.f.$.env.set;
  s.f.$.env.set = (n, v) => (order.push(`set ${n} ${v === undefined ? 'undefined' : v}`), real(n, v));
  const calls = [];
  const e = Object.freeze({ command, args, origin: Object.freeze({ kind: 'composer' }), presentation: Object.freeze({ isFullscreen: true, columns: 200 }) });
  const result = { text: undefined, ref: 1 };
  const r = await s.hooks['command.run'](s.f.$, e, async (x) => (calls.push(x), order.push('next'), result));
  s.f.$.env.set = real;
  await settle();
  return { calls, r, e, result, order };
}
const respected = (s) => modLines(s.st, s.f.written).filter((x) => x.action === 'respected-user-value' && x.source === SOURCE);
const heartbeatSwitch = (s) => JSON.parse(s.f.written[processFile]).switches[W];
const windowSets = (s) => s.f.sets.filter(([n]) => n === W).map(([, v]) => v);

function assertWithdrawn(s, t, was) {
  assert.deepEqual(t.order, [`set ${W} undefined`, 'next'], 'the variable is unset BEFORE the command runs');
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0], t.e, 'next gets the event unchanged');
  assert.equal(t.r, t.result, 'the command\'s own answer is returned as it is');
  assert.equal(s.f.env[W], undefined);
  const l = respected(s);
  assert.equal(l.length, 1, 'one line');
  assert.deepEqual([l[0].name, l[0].source, l[0].value], [W, SOURCE, null]);
  assert.deepEqual(heartbeatSwitch(s), { action: 'respect', source: SOURCE }, 'the process heartbeat says the window is respected');
  assert.equal(lc.switchesInForce(JSON.parse(s.f.written[processFile]).switches)[W], undefined);
  void was;
}

test('F12 the profile\'s own window in force: /autocompact <value> unsets the variable before the command runs; one line without the argument; the heartbeat says respected', async () => {
  const s = await begin({ files: STRONG_NG });
  const own = s.f.env[W];
  assert.match(own, /^\d{6}$/, 'the plugin set its window');
  const t = await typed(s, SECRET);
  assertWithdrawn(s, t, own);
  const all = JSON.stringify([...modLines(s.st, s.f.written), s.f.written, s.st.lines]);
  assert.equal(all.includes(SECRET), false, 'never the argument');
  assert.equal(all.includes('SECRET'), false);
  // the same with a number as the argument: no number of the person's reaches an event or a file
  const n = await begin({ files: STRONG_NG });
  const t2 = await typed(n, '654321');
  assertWithdrawn(n, t2);
  assert.equal(JSON.stringify([modLines(n.st, n.f.written), n.f.written]).includes('654321'), false);
  assert.equal(respected(n)[0].reason, undefined);
});

test('F12 the step guard\'s window in force (a model with a price step): the same step back', async () => {
  const s = await begin({ files: STRONG });
  assert.equal(s.f.env[W], '125000', 'the guard\'s value');
  assert.equal(JSON.parse(s.f.written[processFile]).switches[W].rule, 'window.stepGuard');
  const t = await typed(s, '300000');
  assertWithdrawn(s, t);
});

test('F12 a cold cut (the lower value in force, the marker armed): the step back unsets it, disarms the marker, and the cut\'s timer then sets nothing', async () => {
  const s = await begin({ files: STRONG_NG });
  const own = s.f.env[W];
  const usage = { input_tokens: 10, cache_read_input_tokens: 129000, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5 };
  const e = Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: 't1' }), async () => ({ turnId: 't1' }));
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    return { stopReason: 'end_turn', usage, toolUses: [] };
  });
  let r;
  do r = await g.next();
  while (!r.done);
  await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: 't1', reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
  await settle();
  now = T0 + 2 * H;
  await s.hooks['prompt.submit'](s.f.$, Object.freeze({ text: 'continue' }), async (x) => ({ text: x.text }));
  await settle();
  assert.equal(s.f.env[W], String(cold.COLD_WINDOW), 'the cut lowered it');
  assert.equal(lc.parseColdMarker(s.f.written[markerFile]).armed, true);
  const timer = s.f.liveTimers().find((x) => x.ms === cold.RESTORE_MS);
  assert.ok(timer, 'the restore timer is waiting');
  const before = windowSets(s).length;
  const t = await typed(s, '280000');
  assertWithdrawn(s, t, own);
  assert.equal(windowSets(s).length, before + 1, 'one set: the unset');
  assert.equal(lc.parseColdMarker(s.f.written[markerFile]).armed, false, 'the marker is disarmed');
  assert.equal(mod.coldStateForTest().pending, null);
  assert.equal(mod.coldStateForTest().unrestored, null);
  // the timer (if it still fires) and any later request set nothing
  await timer.fn();
  await settle();
  assert.equal(windowSets(s).length, before + 1, 'the timed restore sets nothing');
  assert.equal(s.f.env[W], undefined);
  assert.equal(modLines(s.st, s.f.written).some((x) => x.action === 'cold-restored'), false);
  // and the cut does not come back in this process: a cold prompt later lowers nothing (the window is not the plugin's)
  now += 3 * H;
  await s.hooks['prompt.submit'](s.f.$, Object.freeze({ text: 'again' }), async (x) => ({ text: x.text }));
  await settle();
  assert.equal(windowSets(s).length, before + 1, 'no second cut');
  assert.equal(s.f.env[W], undefined);
});

test('F12 no argument, a blank argument, another command, a window of the user, standard, levers off: nothing but next', async () => {
  const none = await begin({ files: STRONG_NG });
  for (const [args, command] of [['', 'autocompact'], ['   \t', 'autocompact'], ['500k', 'compact'], ['500k', 'autocompact-other']]) {
    const before = none.f.sets.length;
    const t = await typed(none, args, command);
    assert.deepEqual(t.order, ['next'], `${command} ${JSON.stringify(args)}`);
    assert.equal(t.r, t.result);
    assert.equal(none.f.sets.length, before, 'no set');
  }
  assert.equal(respected(none).length, 0);
  assert.match(none.f.env[W], /^\d{6}$/, 'the plugin\'s window stands');
  // a window the user set: theirs, nothing
  const user = await begin({ files: STRONG_NG, env: { ...ENV, [W]: '250000' } });
  const t = await typed(user, '500k');
  assert.deepEqual(t.order, ['next']);
  assert.equal(user.f.env[W], '250000');
  assert.equal(respected(user).length, 0);
  // standard and off set no window of their own
  for (const files of [STANDARD, OFF]) {
    const s = await begin({ files });
    assert.equal(s.f.env[W], undefined);
    const x = await typed(s, '500k');
    assert.deepEqual(x.order, ['next']);
    assert.equal(respected(s).length, 0);
  }
  // a value the person chose by a settings key: not the plugin's
  const key = await begin({ files: STRONG_NG, settings: { autoCompactWindow: 250000 } });
  const k = await typed(key, '500k');
  assert.deepEqual(k.order, ['next']);
});

test('F12 every failure leaves the command alone: next runs once when the unset throws, is denied, never answers, or the argument is odd; the plugin\'s state stays', async () => {
  const cases = {
    throws: (real) => () => Promise.reject(new Error('busy')),
    throwsSync: () => () => {
      throw new Error('sync');
    },
    denied: () => () => Promise.resolve({ deny: 'held' }),
    hangs: () => () => new Promise(() => {}),
  };
  for (const [name, make] of Object.entries(cases)) {
    const s = await begin({ files: STRONG_NG });
    const own = s.f.env[W];
    const real = s.f.$.env.set;
    s.f.$.env.set = make(real);
    const calls = [];
    const e = Object.freeze({ command: 'autocompact', args: '500k', origin: Object.freeze({ kind: 'composer' }) });
    const r = await s.hooks['command.run'](s.f.$, e, async (x) => (calls.push(x), 'answer'));
    s.f.$.env.set = real;
    await settle();
    assert.equal(calls.length, 1, `${name}: next once`);
    assert.equal(r, 'answer', name);
    assert.equal(respected(s).length, 0, `${name}: nothing said`);
    assert.equal(s.f.env[W], own, `${name}: the window is as it was`);
    // the plugin did not give up: a later command with a working engine steps back
    const t = await typed(s, '500k');
    assert.deepEqual(t.order, [`set ${W} undefined`, 'next'], `${name}: later still own`);
  }
  // an event the engine shaped oddly: no throw, next once
  const s = await begin({ files: STRONG_NG });
  for (const e of [{ command: 'autocompact' }, { command: 'autocompact', args: 42 }, { command: 'autocompact', args: null }]) {
    let n = 0;
    await s.hooks['command.run'](s.f.$, Object.freeze(e), async () => ++n);
    assert.equal(n, 1);
  }
  assert.equal(respected(s).length, 0);
});

// A second session start of the same process: a fresh module state over the same `$` and environment (`/clear`: a new session
// id; a reload: the same one).
async function again(s, id) {
  if (id) s.f.$.session.id = async () => id;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  await runStart(hooks, s.f.$, INTERACTIVE);
  await settle();
  return { st, hooks, f: s.f };
}

test('F12 afterwards: a /clear (a new session id) keeps the window as the person\'s: nothing set, no second line; the heartbeat still says respected', async () => {
  const s = await begin({ files: STRONG_NG });
  await typed(s, '500k');
  const sets = s.f.sets.length;
  now += 60000;
  const c = await again(s, 'sess-2');
  assert.equal(s.f.sets.length, sets, 'nothing set at the new session');
  assert.equal(s.f.env[W], undefined);
  assert.equal(modLines(c.st, s.f.written).filter((x) => x.action === 'respected-user-value' && x.source === SOURCE).length, 1, 'still the one line of the command');
  assert.equal(JSON.parse(s.f.written[processFile]).switches[W].source, SOURCE);
  assert.equal(JSON.parse(s.f.written[processFile]).switches[W].action, 'carried');
  // a second /clear, and then a typed command: still nothing to step back from
  now += 60000;
  const d = await again(c, 'sess-3');
  assert.equal(s.f.sets.length, sets);
  const t = await typed(d, '400k');
  assert.deepEqual(t.order, ['next']);
});

test('F12 afterwards: a reload (the same session id) decides nothing new; the step guard and the hold-back stand down', async () => {
  const s = await begin({ files: STRONG });
  await typed(s, '500k');
  const sets = s.f.sets.length;
  now += 60000;
  const r = await again(s);
  assert.equal(s.f.sets.length, sets, 'a reload sets nothing');
  assert.equal(s.f.env[W], undefined);
  // the process's heartbeat: no window of the plugin's in force
  assert.equal(lc.switchesInForce(JSON.parse(s.f.written[processFile]).switches)[W], undefined);
  // on the same load, right after the step back: the window is no longer the plugin's (what the guard, the hold-back and the cut ask)
  const own = await begin({ files: STRONG_NG });
  await typed(own, '500k');
  assert.equal(JSON.stringify(own.st.sessionPlan.decisions.find((d) => d.name === W)).includes(SOURCE), true);
  assert.equal(lc.switchesInForce(own.st.sessionPlan.decisions)[W], undefined);
  void r;
});

test('F12 the unit: a prior decision with the slash source is carried at a new session and at a reload, whatever the profile asks for; any other respect is as before', () => {
  const desired = [{ name: W, value: '333000', rule: 'strong:r10-window' }];
  const prior = { session: 's1', switches: { [W]: { action: 'respect', source: SOURCE } } };
  for (const sessionId of ['s1', 's2']) {
    const d = lc.decideSwitches({ desired, env: {}, settings: {}, windowSource: null, prior, sessionId }).find((x) => x.name === W);
    assert.deepEqual([d.action, d.source, d.value], ['carried', SOURCE, undefined], sessionId);
    const again2 = lc.decideSwitches({ desired, env: {}, settings: {}, windowSource: null, prior: { session: 's2', switches: { [W]: { action: d.action, source: d.source } } }, sessionId: 's3' }).find((x) => x.name === W);
    assert.deepEqual([again2.action, again2.source], ['carried', SOURCE]);
  }
  const other = lc.decideSwitches({ desired, env: {}, settings: {}, windowSource: null, prior: { session: 's1', switches: { [W]: { action: 'respect', source: 'env' } } }, sessionId: 's2' }).find((x) => x.name === W);
  assert.equal(other.action, 'set', 'an earlier respect of another source does not hold the window');
});

// ---- Cross-review round X6 ----
// A second session start over the SAME module state (what a /clear is: the module stays loaded).
async function sameInstance(s, id) {
  if (id) s.f.$.session.id = async () => id;
  const { hooks } = capture();
  await runStart(hooks, s.f.$, INTERACTIVE);
  await settle();
  return { st: s.st, hooks, f: s.f };
}

test('X6 F1: a heartbeat of another process start (the same pid reused) is never this process\'s prior: the window is decided fresh', async () => {
  const s = await begin({ files: STRONG_NG });
  const own = s.f.env[W];
  await typed(s, '500k');
  assert.equal(s.f.env[W], undefined);
  // the earlier process left its heartbeat; this is a NEW process with the same pid (another start time)
  const old = JSON.parse(s.f.written[processFile]);
  assert.equal(old.procStart, '111');
  s.f.written[processFile] = JSON.stringify({ ...old, procStart: '999' });
  const sets = windowSets(s).length;
  now += 60000;
  await again(s, 'sess-2');
  assert.equal(windowSets(s).length, sets + 1, 'the plugin sets its window at the fresh start');
  assert.equal(s.f.env[W], own);
  assert.notEqual(heartbeatSwitch(s).source, SOURCE);
  assert.equal(JSON.parse(s.f.written[processFile]).procStart, '111');
});

test('X6 F1: the same process start carries the decision (a /clear and a reload)', async () => {
  const s = await begin({ files: STRONG_NG });
  await typed(s, '500k');
  const sets = s.f.sets.length;
  now += 60000;
  await again(s, 'sess-2');
  await again(s, 'sess-2');
  assert.equal(s.f.sets.length, sets);
  assert.equal(s.f.env[W], undefined);
  assert.equal(heartbeatSwitch(s).source, SOURCE);
});

test('X6 F1: the start unknown on both sides: a fresh module instance decides fresh; the same instance (its own plan saw the command) carries', async () => {
  const s = await begin({ files: { ...STRONG_NG, '/proc/4242/stat': null } });
  const own = s.f.env[W];
  assert.equal(JSON.parse(s.f.written[processFile]).procStart, null);
  await typed(s, '500k');
  assert.equal(s.f.env[W], undefined);
  // a /clear in the same module instance: carried
  const sets = windowSets(s).length;
  now += 60000;
  const c = await sameInstance(s, 'sess-2');
  assert.equal(windowSets(s).length, sets, 'same instance: nothing set');
  assert.equal(s.f.env[W], undefined);
  assert.equal(heartbeatSwitch(s).source, SOURCE);
  // a new module instance (a new process that got the pid back, no /proc): fresh
  now += 60000;
  await again(c, 'sess-3');
  assert.equal(windowSets(s).length, sets + 1, 'new instance: the plugin decides as at any fresh start');
  assert.equal(s.f.env[W], own);
  assert.notEqual(heartbeatSwitch(s).source, SOURCE);
});

test('X6 F2: a step-back that finishes after the handler stopped waiting unsets nothing and says nothing', async () => {
  const s = await begin({ files: STRONG_NG });
  const own = s.f.env[W];
  const plan0 = JSON.stringify(s.st.sessionPlan.decisions);
  const hb0 = s.f.written[processFile];
  const fires = [];
  s.f.$.clock.after = (ms, fn) => (fires.push(fn), { cancel() {} });
  const realGet = s.f.$.env.get;
  let release = null;
  const gate = new Promise((r) => (release = r));
  s.f.$.env.get = async (n) => (await gate, realGet(n));
  const calls = [];
  const e = Object.freeze({ command: 'autocompact', args: '500k', origin: Object.freeze({ kind: 'composer' }) });
  const run = s.hooks['command.run'](s.f.$, e, async (x) => (calls.push(x), 'answer'));
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 0, 'the handler still waits');
  for (const fn of fires.splice(0)) fn(); // the time limit passes (fake clock)
  assert.equal(await run, 'answer');
  assert.equal(calls.length, 1);
  release();
  for (let i = 0; i < 40; i += 1) await new Promise((r) => setImmediate(r));
  s.f.$.env.get = realGet;
  await settle();
  assert.equal(s.f.env[W], own, 'nothing unset');
  assert.equal(respected(s).length, 0, 'no line');
  assert.equal(JSON.stringify(s.st.sessionPlan.decisions), plan0, 'the plan is unchanged');
  assert.equal(s.f.written[processFile], hb0, 'the heartbeat is unchanged');
  // the plugin did not give up: a later command in time still steps back
  const t = await typed(s, '400k');
  assert.deepEqual(t.order, [`set ${W} undefined`, 'next']);
});

test('X6 F2: a step-back whose unset has already happened completes its bookkeeping, although the handler stopped waiting', async () => {
  const s = await begin({ files: STRONG_NG });
  const fires = [];
  s.f.$.clock.after = (ms, fn) => (fires.push(fn), { cancel() {} });
  const realSet = s.f.$.env.set;
  let release = null;
  const gate = new Promise((r) => (release = r));
  let unsetStarted = false;
  s.f.$.env.set = async (n, v) => {
    if (n === W && v === undefined) {
      unsetStarted = true;
      const done = realSet(n, v);
      await gate;
      return done;
    }
    return realSet(n, v);
  };
  const calls = [];
  const e = Object.freeze({ command: 'autocompact', args: '500k', origin: Object.freeze({ kind: 'composer' }) });
  const run = s.hooks['command.run'](s.f.$, e, async (x) => (calls.push(x), 'answer'));
  for (let i = 0; i < 40 && !unsetStarted; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(unsetStarted, true);
  for (const fn of fires.splice(0)) fn();
  assert.equal(await run, 'answer');
  assert.equal(calls.length, 1);
  release();
  for (let i = 0; i < 40; i += 1) await new Promise((r) => setImmediate(r));
  s.f.$.env.set = realSet;
  await settle();
  assert.equal(s.f.env[W], undefined);
  assert.equal(respected(s).length, 1, 'the window is truly gone: the line is said');
  assert.equal(heartbeatSwitch(s).source, SOURCE);
  assert.equal(lc.switchesInForce(s.st.sessionPlan.decisions)[W], undefined);
});
