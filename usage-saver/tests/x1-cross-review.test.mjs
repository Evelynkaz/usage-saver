// Cross-review round X1: small local fixes found where separately built parts meet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, runStep, modLines } from './mod-fake.mjs';

const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const TEAMS = 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS';
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const WINDOW0 = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const HAIKU = 'claude-haiku-5-5';
const STRONG = { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) };
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };

async function start(env, files = { ...KEEP }) {
  const f = fake({ env: { ...DATA, ...env }, files });
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, f.$, interactive);
  return { f, st, lines: modLines(st, f.written) };
}

// ---- F1 ----
test('F1 teamsOn: the four on-words in any case, trimmed; other strings are false; a non-string is undefined', () => {
  for (const v of ['1', 'true', 'TRUE', 'True', 'yes', 'YES', 'on', 'On', ' on ', '\tyes\n']) assert.equal(core.teamsOn(v), true, JSON.stringify(v));
  for (const v of ['0', 'false', 'no', 'off', '', '  ', 'maybe', '2', 'truee']) assert.equal(core.teamsOn(v), false, JSON.stringify(v));
  for (const v of [undefined, null, 1, true, {}, []]) assert.equal(core.teamsOn(v), undefined, String(v));
});

test('F1 no site tests the teams variable with its own pattern', () => {
  for (const rel of ['hooks/mod.mjs', 'lib/handlers.mjs', 'scripts/profile.mjs', 'scripts/doctor.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/\(1\|true\)\$/.test(text), `${rel} still has the two-word pattern`);
  }
});

for (const word of ['yes', 'on']) {
  test(`F1 the mod reads agent teams "${word}" as on at session start (same plan and sets as 1)`, async () => {
    const one = await start({ [TEAMS]: '1' });
    const w = await start({ [TEAMS]: word });
    const off = await start({ [TEAMS]: '0' });
    assert.deepEqual(w.st.sessionPlan.cell, one.st.sessionPlan.cell);
    assert.deepEqual(w.f.sets, one.f.sets);
    assert.notDeepEqual(off.f.sets, one.f.sets, 'the teams value changes what is set (so the comparison means something)');
  });
}

test('F1 the mod: 0, false, no, off and an empty value read as off, as before', async () => {
  const off = await start({ [TEAMS]: '0' });
  for (const v of ['false', 'no', 'off', '']) {
    const r = await start({ [TEAMS]: v });
    assert.deepEqual(r.f.sets, off.f.sets, v);
    assert.deepEqual(r.st.sessionPlan.cell, off.st.sessionPlan.cell, v);
  }
});

// ---- F2 ----
import * as policy from '../lib/policy.mjs';
import { runSpawn } from './mod-fake.mjs';
const ARN = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-haiku-5-5-v1:0';
const PROJ = 'projects/acme-secret-project/locations/us-east5/publishers/anthropic/models/claude-haiku-5-5';

for (const [label, id, secret] of [['an ARN', ARN, '123456789012'], ['a projects/ path', PROJ, 'acme-secret-project']]) {
  test(`F2 ${label} model id: no account or project part in any event line or heartbeat`, async () => {
    const f = fake({ env: { ...DATA }, files: { ...KEEP }, model: id });
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    await runStart(hooks, f.$, interactive);
    await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'tu', subagentType: 'general-purpose', prompt: 'p', description: 'd', model: id }), { agentId: 'a1', model: id });
    // event lines and heartbeats (the agent record and the ledger keep the id as given: their model drives price and match logic)
    const all = [...st.lines, ...Object.entries(f.written).filter(([k]) => /events-mod-|mod-pid-|\/mod\.json$/.test(k)).map(([, v]) => v)].join('\n');
    assert.ok(!all.includes(secret), `${secret} leaked`);
    const hbKey = Object.keys(f.written).find((k) => /mod-pid-/.test(k));
    assert.ok(hbKey, 'a heartbeat was written');
    const hb = JSON.parse(f.written[hbKey]);
    assert.ok(!/[/]/.test(hb.model) && hb.model.includes('claude-haiku-5-5'), hb.model);
    const lines = modLines(st, f.written);
    const applied = lines.find((x) => x.component === 'lifecycle' && x.action === 'applied');
    assert.ok(applied && applied.model && !applied.model.includes('/'), JSON.stringify(applied && applied.model));
    const spawn = lines.find((x) => x.component === 'agent' && x.action === 'spawn');
    assert.ok(spawn && !String(spawn.model).includes('/'), JSON.stringify(spawn && spawn.model));
  });
}

test('F2 the reduced id still names the same model for the profile and the doctor (normalised alike)', () => {
  for (const [raw, reduced] of [[ARN, 'us.anthropic.claude-haiku-5-5-v1:0'], [PROJ, 'claude-haiku-5-5']]) {
    assert.equal(core.reduceModelId(raw), reduced);
    assert.equal(policy.normalizeModelId(reduced), policy.normalizeModelId(core.reduceModelId(raw)));
    assert.equal(policy.modelInfo(reduced).family, 'haiku');
  }
  assert.equal(core.reduceModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5[1m]');
  assert.equal(core.reduceModelId(undefined), null);
  assert.equal(core.reduceModelId('a/' + 'b'.repeat(200)).length, 80);
});

test('F2 profile show reads the reduced model of a heartbeat made for a resource-name id (its cell and card)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { tmpDir, rm, write, isolatedEnv } = await import('./helpers.mjs');
  const f = fake({ env: { ...DATA }, files: { ...KEEP }, model: ARN });
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, f.$, interactive);
  const hbKey = Object.keys(f.written).find((k) => /mod-pid-/.test(k));
  const base = tmpDir('ms-x1f2-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'state', 'mod-pid-4242.json'), f.written[hbKey]);
    fs.copyFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), path.join(data, 'policy.json'));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, 'show'], { encoding: 'utf8', cwd: base, env: isolatedEnv(base, { CLAUDE_PID: '4242' }), timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /model us\.anthropic\.claude-haiku-5-5-v1:0/);
    assert.match(r.stdout, /cell: claude-haiku-5-5, main-interactive/);
    assert.ok(!/123456789012/.test(r.stdout));
  } finally {
    rm(base);
  }
});

// ---- F5 ----
test('F5 a start skipped for a policy reason still reads the idle-compaction state when interactive; a disabled plugin and a headless session read none', async () => {
  // (a skipped start that is neither disabled nor profile off: here a policy file with an error)
  const safe = { '/data/policy.json': '{"rules": [' };
  const run = async (files, e, env = {}) => {
    const st = mod.resetForTest(() => 1_000_000);
    const f = fake({ env: { ...DATA, ...env }, files });
    const { hooks } = capture();
    await runStart(hooks, f.$, e);
    return { st, reason: st.sessionPlan && st.sessionPlan.skipReason };
  };
  const a = await run(safe, interactive);
  assert.equal(a.reason, 'policy error');
  assert.ok(a.st.ic && a.st.ic.known === 'on', JSON.stringify(a.st.ic));
  const off = await run({ '/data/config.json': JSON.stringify({ version: 2, profile: 'off' }) }, interactive);
  assert.equal(off.reason, 'profile off');
  assert.equal(off.st.ic, null, 'blocked from observing: nothing read');
  const dis = await run({ ...safe }, interactive, { USAGE_SAVER_DISABLE: '1' });
  assert.equal(dis.st.ic, null);
  const head = await run(safe, Object.freeze({ cwd: '/w', surface: null, isInteractive: false }));
  assert.equal(head.reason, 'policy error');
  assert.equal(head.st.ic, null, 'headless and skipped: as before');
  // X2 Y6: and the first ping of such a skipped interactive start waits for Claude Code's idle compaction (the due time with the
  // read state: 0.9 x 1h + 60 s + 120 s = 57 minutes), not the 54 minutes of a session that could not read it
  const ping = async (files) => {
    const st = mod.resetForTest(() => 1_000_000);
    const g = fake({ env: { ...DATA }, files, manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }] });
    const { hooks } = capture();
    await runStart(hooks, g.$, interactive);
    await hooks['turn.start'](g.$, Object.freeze({ turnId: 't1' }), async () => ({ turnId: 't1' }));
    await runStep(hooks, g.$, Object.freeze({ turnId: 't1', index: 0, model: HAIKU, effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 248990, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 } });
    await hooks['turn.complete'](g.$, Object.freeze({ turnId: 't1', reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
    await new Promise((r) => setTimeout(r, 25));
    return { st, ms: g.liveTimers().filter((t) => t.ms > 30000).map((t) => t.ms) };
  };
  // (a skip that leaves the keep-alive running: a policy that asks for no switch at all)
  const noSwitch = { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'x2-no-switch', when: {}, set: { 'background.suggestions': 'keep', 'background.awayRecap': 'keep', 'background.countdown': 'keep', 'background.progressSummaries': 'keep', 'cache.midConvSystem': 'keep' }, grade: 'D', basis: 'test' }] }) };
  const skipped = await ping(noSwitch);
  assert.equal(skipped.st.sessionPlan.skipReason, 'the policy sets no switch for this session');
  assert.ok(skipped.ms.includes(57 * 60000), `the first ping waits for the idle compaction: ${JSON.stringify(skipped.ms)}`);
  assert.equal(skipped.ms.includes(54 * 60000), false, 'not the 54 minutes of a session that read nothing');
});

// ---- F8 ----
import * as h from '../lib/handlers.mjs';
import { tmpDir, rm, write, readEvents, hookInput } from './helpers.mjs';

test('F8 the start event names the heartbeat by its file name, not its path', async () => {
  const r = await start({});
  const applied = r.lines.find((x) => x.component === 'lifecycle' && (x.action === 'applied' || x.action === 'skip'));
  assert.ok(applied && typeof applied.heartbeat === 'string', JSON.stringify(applied));
  assert.ok(!applied.heartbeat.includes('/'), applied.heartbeat);
  assert.match(applied.heartbeat, /^[A-Za-z0-9_.-]+\.json$/);
});

test('F8 an error event carries the error message, clipped, never its stack (no path)', async () => {
  const f = fake({ env: { ...DATA }, files: { ...KEEP } });
  const bad = { ...f.$, env: { ...f.$.env, set: () => { throw new Error('refused here'); } } };
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, bad, interactive);
  const errs = modLines(st, f.written).filter((x) => x.component === 'error');
  assert.ok(errs.length >= 1, 'an error event');
  for (const e of errs) {
    assert.ok(!/\n\s+at /.test(e.message) && !e.message.includes('/'), e.message);
  }
});

test('F8 the output file of a command run outside an interrupted turn is named by its base name in the event', async () => {
  const st = mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const r = fake({ env: { ...DATA }, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  r.$.process.run = async () => ({ stdout: 'usage-saver stats v2\n', stderr: '', exitCode: 0 });
  await runStart(hooks, r.$);
  const f = fake({ env: { ...DATA }, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const ac = new AbortController();
  f.$.process.run = (argv, init) => new Promise((resolve, reject) => {
    const fire = () => reject(new Error('usage-saver: $.process.run(node) aborted'));
    if (ac.signal.aborted) fire();
    else ac.signal.addEventListener('abort', fire, { once: true });
  });
  const next = Object.assign(async () => ({ text: 'markdown ran' }), { signal: ac.signal });
  const p = hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:stats', args: '', origin: { kind: 'composer' }, presentation: {} }), next);
  await new Promise((res) => setTimeout(res, 5));
  ac.abort();
  await p;
  await new Promise((res) => setTimeout(res, 60));
  const ev = modLines(st, r.written).find((x) => x.component === 'command' && x.action === 'outside-turn');
  assert.ok(ev, 'an outside-turn event');
  assert.equal(ev.file, 'stats.txt');
});

test('F8 the classic hook\'s alive event names the heartbeat file by its base name', () => {
  const base = tmpDir('ms-x1f8-');
  try {
    const data = path.join(base, 'data');
    const input = hookInput({ agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-9' });
    write(path.join(data, 'state', 'mod-pid-321.json'), JSON.stringify({ heartbeat: 1, pid: '321', session: 'sess-9', atMs: Date.now() + 50, pluginVersion: '0.5.0', engine: { version: '2.1.330' }, outcome: 'applied', reload: false, switches: {} }));
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '321' }, cfgDir: path.join(base, 'cfg'), home: base, modCheck: { polls: 2, pollMs: 1 } });
    assert.deepEqual(h.runHook('mod-check', input, ctx), {});
    const alive = readEvents(data).find((e) => e.component === 'lifecycle' && e.action === 'mod-alive');
    assert.ok(alive, 'a mod-alive event');
    assert.equal(alive.file, 'mod-pid-321.json');
  } finally {
    rm(base);
  }
});

// ---- F10 ----
test('F10 unit: a window saved for ANOTHER model is not the user\'s for this one; the model\'s own entry is; an unknown model keeps the wildcard', () => {
  const sw = lc.SWITCHES.find((s) => s.name === WINDOW0);
  const settings = { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 250000 } } };
  assert.equal(lc.settingsSource(sw, settings, 'claude-haiku-5-5'), null, 'another model');
  assert.deepEqual(lc.settingsSource(sw, settings, 'claude-opus-5-5[1m]'), { source: 'settings modelSettings.claude-opus-5-5.autoCompactWindow', value: lc.envValue(WINDOW0, 250000) });
  assert.ok(lc.settingsSource(sw, settings, 'us.anthropic.claude-opus-5-5-v1:0'), 'the id normalises to the model');
  assert.ok(lc.settingsSource(sw, settings, null), 'model unknown: the wildcard stays');
  assert.ok(lc.settingsSource(sw, settings), 'no model argument: as before');
  const both = { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 1 }, 'claude-haiku-5-5': { autoCompactWindow: 2 } } };
  assert.equal(lc.settingsSource(sw, both, 'claude-haiku-5-5').source, 'settings modelSettings.claude-haiku-5-5.autoCompactWindow');
  const d = (model) => lc.decideSwitches({ desired: [{ name: WINDOW0, value: '125000', rule: 'r' }], env: {}, settings, windowSource: null, prior: null, sessionId: 's', model }).find((x) => x.name === WINDOW0);
  assert.equal(d('claude-haiku-5-5').action, 'set');
  assert.equal(d('claude-opus-5-5').action, 'respect');
  assert.equal(d(null).action, 'respect');
});

test('F10 mod: a window saved for another model does not stop the plugin\'s own; the session model\'s own entry is respected, by name', async () => {
  const run = async (settings) => {
    const st = mod.resetForTest(() => 1_000_000);
    const f = fake({ env: { ...DATA }, model: HAIKU, files: { ...STRONG }, settings });
    const { hooks } = capture();
    await runStart(hooks, f.$, interactive);
    return { f, lines: modLines(st, f.written) };
  };
  const other = await run({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 250000 } } });
  assert.equal(other.f.env[WINDOW0], '125000');
  assert.deepEqual(other.lines.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW0), []);
  const own = await run({ modelSettings: { 'claude-haiku-5-5': { autoCompactWindow: 250000 } } });
  assert.equal(own.f.env[WINDOW0], undefined);
  const r = own.lines.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW0);
  assert.equal(r.length, 1);
});

// ---- F3 / F4 (the window of a new session of the same process) ----
import * as lc from '../lib/lifecycle.mjs';
const WINDOW = WINDOW0;
const respectedWindow = (lines) => lines.filter((x) => x.action === 'respected-user-value' && (x.name === WINDOW || x.knob === 'window.tokens'));

// A second session start of the same process (`/clear`): a fresh module state over the same `$` and environment.
async function again($, st0Written, id, now) {
  $.session.id = async () => id;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  await runStart(hooks, $, interactive);
  return { st, lines: modLines(st, st0Written) };
}

test('F3 unit: a prior decision of this process, the cut\'s lower value in force, a NEW session id: the plugin\'s own value is set again; no marker value: respected', () => {
  const prior = { session: 's1', switches: { [WINDOW]: { action: 'set', value: '125000', result: 'set', rule: 'window.stepGuard' } } };
  const desired = [{ name: WINDOW, value: '125000', rule: 'window.stepGuard' }];
  const dec = (lowered, sessionId) => lc.decideSwitches({ desired, env: { [WINDOW]: '100000' }, settings: {}, prior, sessionId, lowered }).find((x) => x.name === WINDOW);
  const fresh = dec({ [WINDOW]: '100000' }, 's2');
  assert.deepEqual([fresh.action, fresh.value, fresh.rule], ['re-set', '125000', 'window.stepGuard']);
  assert.equal(dec({}, 's2').action, 'respect', 'no marker: a value of the user');
  assert.equal(dec({ [WINDOW]: '100000' }, 's1').action, 're-set', 'a reload as before');
  assert.equal(lc.decideSwitches({ desired, env: { [WINDOW]: '100000' }, settings: {}, prior: null, sessionId: 's2', lowered: { [WINDOW]: '100000' } }).find((x) => x.name === WINDOW).action, 'respect', 'no prior decision of this process: not ours');
  assert.equal(lc.decideSwitches({ desired, env: { [WINDOW]: '100000' }, settings: {}, prior: { session: 's1', switches: { [WINDOW]: { action: 'respect', source: 'env', value: '100000' } } }, sessionId: 's2', lowered: { [WINDOW]: '100000' } }).find((x) => x.name === WINDOW).action, 'respect', 'the earlier value was the user\'s: not ours');
});

test('F3 mod: /clear soon after a cold cut (the lower value in force, the marker armed): the plugin\'s own window is set again, nothing is logged as respected', async () => {
  const st0 = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { ...DATA }, model: HAIKU, files: { ...STRONG } });
  const { hooks } = capture();
  await runStart(hooks, f.$, interactive);
  assert.equal(f.env[WINDOW], '125000');
  f.env[WINDOW] = '100000';
  f.written[lc.coldMarkerPath('/data', '4242')] = JSON.stringify({ v: 1, pid: '4242', armed: true, window: '100000', prev: '125000', at: 1_000_500 });
  const r = await again(f.$, f.written, 'sess-2', 1_010_000);
  assert.equal(f.env[WINDOW], '125000', 'the plugin\'s own value is back');
  assert.deepEqual(respectedWindow(r.lines), []);
  assert.equal(lc.parseColdMarker(f.written[lc.coldMarkerPath('/data', '4242')]).armed, false, 'the marker says it is back');
  void st0;
});

test('F3 mod: the same lower value WITHOUT an armed marker at a new session is the user\'s: left alone and logged as respected', async () => {
  mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { ...DATA }, model: HAIKU, files: { ...STRONG } });
  const { hooks } = capture();
  await runStart(hooks, f.$, interactive);
  f.env[WINDOW] = '100000';
  const r = await again(f.$, f.written, 'sess-2', 1_010_000);
  assert.equal(f.env[WINDOW], '100000');
  assert.ok(respectedWindow(r.lines).length >= 1, 'respected');
});

test('F4 unit: a new session whose guard wants another value re-sets the plugin\'s own window; a reload and an unchanged value do not; a user value is never touched', () => {
  // (round X2, Y2: leaving the guard's value needs a model that really changed: the prior decision names the model it was for)
  const guarded = { session: 's1', model: 'claude-haiku-5-5', switches: { [WINDOW]: { action: 'set', value: '125000', result: 'set', rule: 'window.stepGuard' } } };
  const run = (prior, wantValue, wantRule, env, sessionId = 's2', model = 'claude-opus-5-5') => lc.decideSwitches({ desired: [{ name: WINDOW, value: wantValue, rule: wantRule }], env: { [WINDOW]: env }, settings: {}, prior, sessionId, model }).find((x) => x.name === WINDOW);
  const a = run(guarded, '333000', 'strong:r10-window', '125000');
  assert.deepEqual([a.action, a.value, a.rule, a.note], ['re-set', '333000', 'strong:r10-window', 'the model changed: the window is set for the new model']);
  const b = run({ session: 's1', switches: { [WINDOW]: { action: 'set', value: '333000', result: 'set', rule: 'strong:r10-window' } } }, '125000', 'window.stepGuard', '333000');
  assert.deepEqual([b.action, b.value, b.rule], ['re-set', '125000', 'window.stepGuard']);
  assert.equal(run(guarded, '125000', 'window.stepGuard', '125000').action, 'kept', 'same value');
  const rl = run(guarded, '333000', 'strong:r10-window', '125000', 's1');
  assert.deepEqual([rl.action, rl.value], ['kept', '125000'], 'a reload decides nothing new');
  assert.equal(run(guarded, '333000', 'strong:r10-window', '90000').action, 'respect', 'the user changed it: theirs');
  assert.equal(run({ session: 's1', switches: { [WINDOW]: { action: 'set', value: '333000', result: 'set', rule: 'strong:r10-window' } } }, '400000', 'strong:other', '333000').action, 'kept', 'no guard involved');
});

test('F4 mod: STRONG on a stepped model, /model to one without a step, /clear: the new model gets its own window; and the reverse', async () => {
  mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { ...DATA }, model: HAIKU, files: { ...STRONG } });
  const { hooks } = capture();
  await runStart(hooks, f.$, interactive);
  assert.equal(f.env[WINDOW], '125000');
  f.$.session.model = async () => 'claude-opus-5-5';
  const r = await again(f.$, f.written, 'sess-2', 1_010_000);
  const opus = Number(f.env[WINDOW]);
  assert.notEqual(opus, 125000, 'no longer the guarded point of the old model');
  const applied = r.lines.find((x) => x.component === 'lifecycle' && x.action === 'applied' && x.session === 'sess-2');
  assert.ok(applied.reSet.includes(WINDOW), 'logged as a re-set');
  assert.deepEqual(respectedWindow(r.lines), []);
  f.$.session.model = async () => HAIKU;
  const back = await again(f.$, f.written, 'sess-3', 1_020_000);
  assert.equal(f.env[WINDOW], '125000', 'the stepped model is guarded again');
  assert.ok(back.lines.find((x) => x.component === 'lifecycle' && x.action === 'applied' && x.session === 'sess-3').reSet.includes(WINDOW));
});
