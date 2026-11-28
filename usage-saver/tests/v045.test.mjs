// 0.4.5: the fixes of the full review (FINDINGS-0.4.5.md BUILD LIST) and the universality knobs (OP1). Each test
// names its finding; the P1 / P2 ones fail on 0.4.4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import * as compactLib from '../lib/compact.mjs';
import * as kaLib from '../lib/keepalive.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, timed, loadFactor, HUNTER_DEFAULTS, HUNTER_ON } from './helpers.mjs';
import { fake, capture, runStep, runStart, apiFor, runTool, modLines } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const BIG = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 318000, cache_creation_input_tokens: 500 };
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const keys = (f) => Object.keys(f.written);
const versionTrips = (f, id = 'compaction-stub') => keys(f).filter((p) => new RegExp(`compat/2\\.1\\.330/${id}\\.tripped\\.json$`).test(p));

function history(n = 30, size = 30000) {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}

// A session whose main loop got a stub answer (the r45-runtime proof's setup). `clock` is the test's clock.
async function stubbedSession(clock) {
  const st = mod.resetForTest(() => clock.now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }) } });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: BIG });
  const e = Object.freeze({ trigger: 'auto', messages: history() });
  apiFor(f.$, e);
  const ret = await hooks['session.compact'](f.$, e, async () => ({ messages: [] }));
  assert.ok(ret && Array.isArray(ret.messages), 'stub answer given');
  return { st, hooks, f };
}
async function failStep(s, err, turnId = 't9') {
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId, index: 0, model: 'claude-haiku-5-5', messageCount: 80 }), async function* () {
    throw err;
  });
  await assert.rejects(async () => {
    for (;;) if ((await g.next()).done) break;
  });
  await settle(50);
}
const err400 = (message) => Object.assign(new Error(message), { status: 400, error: { type: 'invalid_request_error' } });

// ================================================================ P1

test('FL1: shape.bash.retentionDays outside 1..3650 is reset with an error (0, -1, a string, 5000); 1 and 3650 are kept', () => {
  for (const bad of [0, -1, '14', 5000, null]) {
    const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, shape: { bash: { retentionDays: bad } } }), envConfigText: '', env: {} });
    assert.equal(r.config.shape.bash.retentionDays, 14, `${JSON.stringify(bad)} reset`);
    assert.ok(r.errors.some((e) => e.startsWith('shape.bash.retentionDays:')), `${JSON.stringify(bad)}: an error`);
  }
  for (const ok of [1, 30, 3650]) {
    const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, shape: { bash: { retentionDays: ok } } }), envConfigText: '', env: {} });
    assert.equal(r.config.shape.bash.retentionDays, ok);
    assert.equal(r.errors.filter((e) => e.startsWith('shape.bash.retentionDays')).length, 0);
  }
});

test('FL1: a SessionStart with retentionDays 0 in config.json prunes no fresh spill folder, rotated log or telemetry folder', () => {
  const base = tmpDir('ms-v045-fl1-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'config.json'), JSON.stringify({ version: 2, shape: { bash: { retentionDays: 0 } } }));
    const spill = write(path.join(data, 'spill', 'sess-old', 'bash-1.txt'), 'kept');
    const rotated = write(path.join(data, 'events-1700000000000.jsonl'), '{}\n');
    const tel = write(path.join(data, 'telemetry', 'sess-x', 'part-1.jsonl'), '{}\n');
    // a minute old: any retention of a day or more keeps them
    const t = new Date(Date.now() - 60000);
    for (const p of [spill, path.dirname(spill), rotated, tel, path.dirname(tel)]) fs.utimesSync(p, t, t);
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
    h.runHook('session-start', { session_id: 's1', cwd: base, hook_event_name: 'SessionStart', source: 'compact' }, ctx);
    assert.ok(fs.existsSync(spill), 'spill folder kept');
    assert.ok(fs.existsSync(rotated), 'rotated log kept');
    assert.ok(fs.existsSync(tel), 'telemetry folder kept');
    // the second guard: a config object that skipped validation prunes nothing by age either
    assert.equal(c.retentionMs({ shape: { bash: { retentionDays: 0 } } }), null);
    assert.equal(c.retentionMs({ shape: { bash: { retentionDays: 14 } } }), 14 * 86400000);
  } finally {
    rm(base);
  }
});

for (const variant of ['late-400', 'after-clear']) {
  test(`FR1 (${variant}): an unrelated 400 hours after a stub answer writes no version-wide compaction-stub trip`, async () => {
    const clock = { now: 1_000_000 };
    const s = await stubbedSession(clock);
    // the next request comes > 270 s later (the cache test cannot tell: no verdict)
    clock.now += 300000;
    await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', messageCount: 33 }), { usage: BIG });
    if (variant === 'after-clear') await s.hooks['session.end'](s.f.$, Object.freeze({ reason: 'clear', sessionId: 'sess-1' }), async () => ({}));
    clock.now += 3 * 3600000;
    await failStep(s, err400('messages.5.content.1: tool_use ids were found without tool_result blocks immediately after'));
    assert.deepEqual(versionTrips(s.f), [], 'no version trip');
    if (variant === 'late-400') {
      assert.equal(mod.compState(s.st, 'compaction-stub', s.st.cfg).on, false, 'off for this session only');
      const ev = modLines(s.st, s.f.written).find((x) => x.component === 'error' && x.action === 'compaction-400');
      assert.equal(ev.check, 'later-request-400');
    } else {
      assert.equal(mod.compState(s.st, 'compaction-stub', s.st.cfg).on, true, 'the next session after /clear: not this stub');
      assert.equal(s.st.compact.stubbed.has('main'), false);
    }
  });
}

test('FR1: a 400 that names an image, a PDF, a document or the prompt size tells nothing about the stub, even right after the answer', async () => {
  for (const msg of ['messages.5.content.1.image.source.base64: image exceeds 5 MB maximum', 'prompt is too long: 1012345 tokens > 1000000 maximum', 'messages.3.content.0.document: PDF exceeds 100 pages']) {
    const clock = { now: 1_000_000 };
    const s = await stubbedSession(clock);
    clock.now += 5000;
    await failStep(s, err400(msg), 't1');
    assert.deepEqual(versionTrips(s.f), [], msg);
    assert.equal(mod.compState(s.st, 'compaction-stub', s.st.cfg).on, true, msg);
  }
});

test('FR1 (kept): a plain 400 on the request right after the stub answer is still the stub check failing (version trip)', async () => {
  const clock = { now: 1_000_000 };
  const s = await stubbedSession(clock);
  clock.now += 5000;
  await failStep(s, err400('messages.40: unexpected tool_use_id found in tool_result blocks'), 't1');
  assert.equal(versionTrips(s.f).length, 1);
  assert.equal(mod.compState(s.st, 'compaction-stub', s.st.cfg).on, false);
});

async function stepTimed(hooks, $, e, usage, during) {
  const g = hooks['turn.step']($, Object.freeze(e), async function* () {
    during();
    return { stopReason: 'tool_use', usage };
  });
  for (;;) if ((await g.next()).done) break;
}
for (const [name, reqMs, roundMs, trips] of [
  ['FR2: a lapsed 5m cache after a 60 s request and a 250 s tool round is not judged (no version trip)', 60000, 250000, 0],
  ['FR2 (kept): a 1 s request, a 200 s round and a cache that read nothing is still a failed check (version trip)', 1000, 200000, 1],
]) {
  test(name, async () => {
    const clock = { now: 1_000_000 };
    mod.resetForTest(() => clock.now);
    const { hooks } = capture();
    const f = fake({ env: ENV, files: { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }) } });
    await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
    await stepTimed(hooks, f.$, { turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 60 }, BIG, () => {
      clock.now += reqMs;
    });
    clock.now += roundMs;
    const e = Object.freeze({ trigger: 'auto', messages: history() });
    apiFor(f.$, e);
    const ret = await hooks['session.compact'](f.$, e, async () => ({ messages: [] }));
    assert.ok(ret && Array.isArray(ret.messages), 'stub answer given');
    await stepTimed(hooks, f.$, { turnId: 't0', index: 1, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 62 }, { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 120000 }, () => {
      clock.now += 5000;
    });
    await settle(50);
    assert.equal(versionTrips(f).length, trips);
  });
}

// The profile CLI as a person runs it (an isolated environment, a data folder of its own).
function profileCli(base, data, args) {
  const env = { HOME: base, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: path.join(base, 'cfg') };
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, ...args], { encoding: 'utf8', env });
}
const OVERLAY = fs.readFileSync(path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json'), 'utf8');

test('FS1: `profile set compaction.onAuto native` under the max-measured overlay warns that stub-auto ranks above config.json and names the reset; a key no rule sets: no warning', () => {
  const base = tmpDir('ms-v045-fs1-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'policy.json'), OVERLAY);
    const r = profileCli(base, data, ['set', 'compaction.onAuto', 'native']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /warning: per-cell rule stub-auto in \S+policy\.json sets compaction\.onAuto to another value and ranks above config\.json/);
    assert.match(r.stdout, /\/usage-saver:profile reset stub-auto/);
    // fix round 2 (ND3): values compared: cold-cut-not-resumed already sets onCold off, so only cold-cut-main is named
    const r2 = profileCli(base, data, ['set', 'compaction.onCold', 'off']);
    assert.match(r2.stdout, /per-cell rule cold-cut-main in \S+ sets compaction\.onCold to another value .*reset cold-cut-main \(or set-cell/);
    assert.doesNotMatch(r2.stdout, /cold-cut-not-resumed/);
    const r3 = profileCli(base, data, ['set', 'shape.bash.minChars', '9000']);
    assert.doesNotMatch(r3.stdout, /warning: per-cell/);
    // the reset the warning names does take the cells back to config.json
    const r4 = profileCli(base, data, ['reset', 'stub-auto']);
    assert.equal(r4.status, 0, r4.stderr);
    const cell = profileCli(base, data, ['cell', '--model', 'claude-haiku-5-5', '--kind', 'main-interactive']);
    assert.match(cell.stdout, /compaction\.onAuto\s+native/);
    write(path.join(data, 'policy.json'), OVERLAY);
    const r5 = profileCli(base, data, ['set', 'compaction.onAuto', 'stub']);
    assert.doesNotMatch(r5.stdout, /warning: per-cell/, 'the same value as stub-auto: no warning');
  } finally {
    rm(base);
  }
});
// FS1 (the install / rollback advice) and FS2 (the rollback restore): the scripts are outside the plugin folder; their
// pins are in plugin-v3/tools/pins-0.4.5.mjs (release-check 03m).

// ================================================================ P2

// FR3 (the r45-runtime proof f3-stream): a headless resume whose re-stub is armed; each round's tool call returns while
// its response still streams (streaming tool execution).
async function restubSession() {
  const T0 = Date.parse('2026-11-24T10:00:00Z');
  const clock = { now: T0 };
  const ids = Array.from({ length: 10 }, (_, i) => `toolu_r${i}`);
  const record = JSON.stringify({ v: 1, generation: 1, at: T0, trigger: 'auto', dir: '/data/spill/sess-1/compact', rulesKept: false, ids, count: ids.length, pid: '999' });
  // 0.5.0 WP3 (setup moved): the re-stub arming lowers the plugin's own window, so the session needs one (a config key; STANDARD sets none).
  const files = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 }, compaction: { onAuto: 'stub' } }), '/data/state/sess-1/main/stub-compact.json': record };
  const st = mod.resetForTest(() => clock.now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files, model: 'claude-haiku-5-5', manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }] });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: null, isInteractive: false }));
  await settle(25);
  return { st, hooks, f, clock };
}
const windowSets = (s) => s.f.sets.filter(([n]) => n === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').map(([, v]) => v);
const usage134 = { input_tokens: 10, cache_read_input_tokens: 134000 - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5 };
let toolN = 0;
const toolReturn = (s) => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Bash', tool_use_id: `toolu_tr${++toolN}`, command: 'make', description: 'build' }), () => ({ ref: 1, text: 'ok', result: { stdout: 'ok', stderr: '', interrupted: false } }));

test('FR3: a tool call that returns while its response still streams: the window is lowered when the response ends, before the next request', async () => {
  const s = await restubSession();
  const before = windowSets(s).length;
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), async function* () {
    s.clock.now += 1000;
    await toolReturn(s);
    s.clock.now += 1000;
    return { stopReason: 'tool_use', usage: usage134, toolUses: [] };
  });
  for (;;) if ((await g.next()).done) break;
  await settle(25);
  // (the request put back the window the start lowered for the first check: 333000)
  assert.deepEqual(windowSets(s).slice(before), ['333000', '100000'], 'lowered at the end of the response');
  const ev = modLines(s.st, s.f.written).filter((x) => x.action === 'restub-window');
  assert.ok(ev.some((x) => x.via === 'response-end'), 'logged as lowered at the response end');
});

test('FR3 (kept): a tool call that runs after the response: the window is lowered when it returns, not at the response end', async () => {
  const s = await restubSession();
  const before = windowSets(s).length;
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), async function* () {
    s.clock.now += 1000;
    return { stopReason: 'tool_use', usage: usage134, toolUses: [] };
  });
  for (;;) if ((await g.next()).done) break;
  await settle(25);
  assert.deepEqual(windowSets(s).slice(before), ['333000'], 'not lowered yet (the request put the start\'s lowering back)');
  s.clock.now += 5000;
  await toolReturn(s);
  await settle(25);
  assert.deepEqual(windowSets(s).slice(before), ['333000', '100000'], 'lowered when the round returned');
});

// FR4: keep-alive. An interactive main loop, one request, the idle period, the ping fired near the end of the TTL.
async function kaRun({ cr, files = {}, missRead = 1000, spent = false }) {
  const T0 = Date.parse('2026-11-24T10:00:00Z');
  const clock = { now: T0 };
  const st = mod.resetForTest(() => clock.now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files, model: 'claude-haiku-5-5', manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], forkImpl: () => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: missRead, cache_creation_input_tokens: 60000 - missRead } }) });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  // `spent`: the canary's one verdict of this load is already given (a ping that read the cache earlier)
  if (spent) st.canaryDone.add('keepalive');
  const e = Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  await hooks['turn.start'](f.$, Object.freeze({ turnId: 't1' }), async () => ({ turnId: 't1' }));
  const g = hooks['turn.step'](f.$, e, async function* () {
    return { stopReason: 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: 60000 - cr - 10, ephemeral_1h_input_tokens: 60000 - cr - 10, output_tokens: 5 }, toolUses: [] };
  });
  for (;;) if ((await g.next()).done) break;
  await hooks['turn.complete'](f.$, Object.freeze({ turnId: 't1', reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
  await settle(25);
  clock.now = T0 + 54 * 60000;
  await f.fire();
  await settle(40);
  return { st, hooks, f };
}
const MISS = '/data/compat/2.1.330/keepalive.miss.json';

test('FR4: a ping that misses after a cold last request (it wrote its context) trips keep-alive for this session only and records the miss; no version trip', async () => {
  const s = await kaRun({ cr: 0 });
  assert.equal(s.f.forks.length, 1, 'one ping');
  assert.deepEqual(versionTrips(s.f, 'keepalive'), []);
  assert.equal(mod.compOn(s.st, 'keepalive', s.st.cfg), false, 'off for this session');
  assert.equal(JSON.parse(s.f.written[MISS]).session, 'sess-1');
});

test('FR4: a second cold miss in ANOTHER session on this version writes the version verdict; one in the same session does not', async () => {
  const other = await kaRun({ cr: 0, files: { [MISS]: JSON.stringify({ v: 1, component: 'keepalive', session: 'sess-0', atMs: Date.parse('2026-11-23T10:00:00Z') }) } });
  assert.equal(versionTrips(other.f, 'keepalive').length, 1, 'another session missed too: the version');
  const same = await kaRun({ cr: 0, files: { [MISS]: JSON.stringify({ v: 1, component: 'keepalive', session: 'sess-1', atMs: Date.parse('2026-11-24T09:00:00Z') }) } });
  assert.deepEqual(versionTrips(same.f, 'keepalive'), [], 'the same session again: no version verdict');
  const old = await kaRun({ cr: 0, files: { [MISS]: JSON.stringify({ v: 1, component: 'keepalive', session: 'sess-0', atMs: Date.parse('2026-11-01T10:00:00Z') }) } });
  assert.deepEqual(versionTrips(old.f, 'keepalive'), [], 'a miss older than the trip window counts as the first');
});

test('FR4 round 2 (N2): a ping that misses after a WARM last request (read >= 90%, the normal case) trips keep-alive for this session only and records the miss; no version trip', async () => {
  const s = await kaRun({ cr: 58990 });
  assert.equal(s.f.forks.length, 1, 'one ping');
  assert.deepEqual(versionTrips(s.f, 'keepalive'), []);
  assert.equal(mod.compOn(s.st, 'keepalive', s.st.cfg), false, 'off for this session');
  assert.equal(JSON.parse(s.f.written[MISS]).session, 'sess-1');
  const ev = s.st.life.events.find((x) => x.action === 'miss-session') || modLines(s.st, s.f.written).find((x) => x.action === 'miss-session');
  assert.ok(ev, 'miss-session logged');
});

test('FR4 round 2 (N2): with the canary\'s verdict of this load already spent (a ping that read the cache earlier), a miss still trips the session breaker; with another session\'s miss on file too', async () => {
  const first = await kaRun({ cr: 58990, spent: true });
  assert.equal(mod.compOn(first.st, 'keepalive', first.st.cfg), false, 'first miss after a pass: off for the session');
  assert.deepEqual(versionTrips(first.f, 'keepalive'), []);
  const other = await kaRun({ cr: 58990, spent: true, files: { [MISS]: JSON.stringify({ v: 1, component: 'keepalive', session: 'sess-0', atMs: Date.parse('2026-11-23T10:00:00Z') }) } });
  assert.deepEqual(versionTrips(other.f, 'keepalive'), [], 'the canary gave no verdict (spent)');
  assert.equal(mod.compOn(other.st, 'keepalive', other.st.cfg), false, 'but the session breaker tripped');
});

test('FR5 (refuted, guard): a rewritten Agent call whose spawn started in the foreground and that was moved to the background later gets no fail verdict (the foreground pass of its spawn is the load\'s one check)', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, model: 'claude-haiku-5-5' });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  const call = (id) => Object.freeze({ tool: 'Agent', tool_use_id: id, prompt: `task ${id}`, description: 'd', subagent_type: 'general-purpose' });
  const calls = [call('toolu_c1'), call('toolu_c2')];
  const pieces = (c) => {
    const { tool, tool_use_id: id, ...args } = c;
    void tool;
    void id;
    const json = JSON.stringify(args);
    return [json.slice(0, json.length >> 1), json.slice(json.length >> 1)];
  };
  const g = hooks['turn.step'](f.$, Object.freeze({ turnId: 'tc', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), async function* () {
    for (const [i, c] of calls.entries()) {
      yield { kind: 'tool', index: i + 1, id: c.tool_use_id, name: c.tool };
      for (const json of pieces(c)) yield { kind: 'input', index: i + 1, json };
    }
    yield { kind: 'stop', stopReason: 'tool_use' };
    return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
  });
  for (let r = await g.next(); !r.done; r = await g.next());
  const { withOrigin, runSpawn } = await import('./mod-fake.mjs');
  await hooks['tool.call'](f.$, calls[0], withOrigin(async (x) => {
    await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: x.tool_use_id, subagentType: 'general-purpose', prompt: x.prompt, description: 'd', parentModel: 'claude-haiku-5-5', background: x.run_in_background !== false }), { agentId: 'ac1', model: 'claude-haiku-5-5' });
    return { ref: 1, text: 'Async agent launched successfully.', result: { status: 'async_launched', agentId: 'ac1' } };
  }));
  await settle(30);
  const can = modLines(st, f.written).filter((x) => x.component === 'canary' && x.componentId === 'foreground');
  assert.deepEqual(can.map((x) => [x.action, x.check]), [['verified', 'spawn-foreground']]);
  assert.equal(mod.compOn(st, 'foreground', st.cfg), true);
});

// ---------------------------------------------------------------- OP1: universality knobs

async function compactOn(model, config) {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, model, files: { '/data/config.json': JSON.stringify({ version: 2, ...config }) } });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model, effort: 'medium', messageCount: 3 }), { usage: BIG });
  const e = Object.freeze({ trigger: 'auto', messages: history() });
  apiFor(f.$, e);
  const sent = [];
  const native = { messages: [], tokensBefore: 1, tokensAfter: 1 };
  const ret = await hooks['session.compact'](f.$, e, async (x) => (sent.push(x), native));
  return { ret, sent, native, f };
}

test('OP1(a): compaction.stubModelsExtra adds a validated model id to the stub gate (dated / [1m] spellings reach it); without it the model keeps the native summary', async () => {
  const NEW = 'claude-mythos-5-3';
  const off = await compactOn(NEW, { compaction: { onAuto: 'stub' } });
  assert.equal(off.ret, off.native, 'not in the gate: the engine compacts');
  for (const spelled of [NEW, `${NEW}[1m]`]) {
    const on = await compactOn(NEW, { compaction: { onAuto: 'stub', stubModelsExtra: [spelled] } });
    assert.ok(on.ret && Array.isArray(on.ret.messages) && on.ret !== on.native, `${spelled}: stub answer`);
    assert.equal(on.sent.length, 0);
  }
  assert.equal(mod.stubModelOk('claude-mythos-5-3-20270101', { compaction: { stubModelsExtra: [NEW] } }), true);
  assert.equal(mod.stubModelOk(NEW, { compaction: { stubModelsExtra: [] } }), false);
  assert.equal(mod.stubModelOk('claude-opus-4-8[1m]', null), true, 'the shipped gate unchanged');
  // validation: a bad id is dropped with an error; the list is stored normalized, once
  const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, compaction: { stubModelsExtra: [NEW, `${NEW}[1m]`, 'opus', 'two words', 42, ''] } }), envConfigText: '', env: {} });
  assert.deepEqual(r.config.compaction.stubModelsExtra, [NEW]);
  assert.equal(r.errors.filter((e) => e.startsWith('compaction.stubModelsExtra:')).length, 4);
  const notList = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, compaction: { stubModelsExtra: 'claude-x-1' } }), envConfigText: '', env: {} });
  assert.deepEqual(notList.config.compaction.stubModelsExtra, [], 'not a list: the default (empty)');
});

test('OP1(a): the gate list of the doctor (lib/compact STUB_PROBED_MODELS) names exactly the models of the mod\'s STUB_MODELS', () => {
  const { STUB_PROBED_MODELS } = compactLib;
  for (const m of STUB_PROBED_MODELS) assert.ok(mod.STUB_MODELS.test(m), m);
  const src = mod.STUB_MODELS.source.replace(/^\^claude-\(|\)\$$/g, '').split('|').map((x) => `claude-${x}`);
  assert.deepEqual([...src].sort(), [...STUB_PROBED_MODELS].sort());
});

test('FL2 / OP1(b): one price entry in config.json adds or replaces that model only (null removes one); a bad entry is dropped with an error and the shipped one stays; keep-alive prices the rest', () => {
  const NEW = 'claude-mythos-5-3';
  const price = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
  const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, stats: { pricesPerMTok: { [NEW]: price, 'claude-haiku-4-5': null, 'claude-opus-5-5': { input: 'five' }, opus: price } } }), envConfigText: '', env: {} });
  const t = r.config.stats.pricesPerMTok;
  assert.deepEqual(t[NEW], price);
  assert.equal(t['claude-haiku-4-5'], undefined, 'null removes');
  assert.deepEqual(t['claude-opus-5-5'], DEFAULTS.stats.pricesPerMTok['claude-opus-5-5'], 'a bad entry: the shipped one stays');
  assert.deepEqual(t['claude-fable-5-2'], DEFAULTS.stats.pricesPerMTok['claude-fable-5-2'], 'the others stay');
  assert.ok(r.errors.some((e) => e.startsWith('stats.pricesPerMTok.claude-opus-5-5:')));
  assert.ok(r.errors.some((e) => e.startsWith('stats.pricesPerMTok.opus: not a model id')));
  assert.equal(r.explicit[`stats.pricesPerMTok.${NEW}`], 'config.json');
  // keep-alive's cost gate: priced for the added model and still for a shipped one
  assert.ok(kaLib.pingCosts({ ctx: 300000, model: 'claude-fable-5-2', ttl: '1h', outTokens: 60, prices: t }).pingUsd > 0);
  assert.ok(kaLib.pingCosts({ ctx: 300000, model: NEW, ttl: '1h', outTokens: 60, prices: t }).pingUsd > 0);
});

test('OP1(c): the doctor lists the models of recent sessions outside the stub gate or the price table (heartbeats and ledger mirrors); all known: ok; none seen: no row', () => {
  const base = tmpDir('ms-v045-models-');
  try {
    const data = path.join(base, 'data');
    const now = Date.now();
    const hb = (model, session) => JSON.stringify({ heartbeat: 1, pid: '4242', session, atMs: now - 3600000, modVersion: '0.4.5', model });
    fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
    const run = (cfgObj) => doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home', ...(cfgObj ? { USAGE_SAVER_CONFIG: JSON.stringify(cfgObj) } : {}) }, settings: [], selftest: false });
    const rowOf = (d) => d.rows.find((r) => r.check === 'models seen');
    assert.equal(rowOf(run()), undefined, 'nothing seen: no row');
    write(path.join(data, 'state', 'mod-pid-4242.json'), hb('claude-fable-5-2[1m]', 'sess-a'));
    assert.equal(rowOf(run()).level, 'ok');
    write(path.join(data, 'state', 'sess-b', 'mod.json'), hb('claude-mythos-5-3', 'sess-b'));
    write(path.join(data, 'state', 'sess-b', 'ledger.json'), JSON.stringify({ v: 1, session: 'sess-b', savedAt: now - 60000, agents: [{ id: 'main', model: 'claude-mythos-5-3' }, { id: 'a1', model: 'claude-sonnet-4-6' }, { id: 'a2', model: 'claude-haiku-5-5' }] }));
    const r = rowOf(run());
    assert.equal(r.level, 'note');
    assert.match(r.detail, /outside the stub gate: claude-mythos-5-3 \(1 session\), claude-sonnet-4-6 \(1 session\): these models get normal compaction/);
    assert.match(r.detail, /without a price: claude-mythos-5-3 \(1 session\): no keep-alive/);
    assert.doesNotMatch(r.detail, /claude-fable-5-2|claude-haiku-5-5/);
    assert.match(r.fix, /compaction\.stubModelsExtra/);
    const fixed = rowOf(run({ version: 2, compaction: { stubModelsExtra: ['claude-mythos-5-3'] }, stats: { pricesPerMTok: { 'claude-mythos-5-3': { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 } } } }));
    assert.match(fixed.detail, /outside the stub gate: claude-sonnet-4-6 \(1 session\)/);
    assert.doesNotMatch(fixed.detail, /without a price/);
    // fix round 2 (ND2): under the max-measured overlay an id added to stubModelsExtra is still not asked for by
    // stub-auto (its model list): named with that step; once the list has it, nothing is said
    const extraCfg = { version: 2, compaction: { stubModelsExtra: ['claude-mythos-5-3'] }, stats: { pricesPerMTok: { 'claude-mythos-5-3': { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 } } } };
    const ov = JSON.parse(OVERLAY);
    write(path.join(data, 'policy.json'), JSON.stringify(ov));
    const under = rowOf(run(extraCfg));
    assert.match(under.detail, /in the stub gate but the policy does not ask for the stub on them: claude-mythos-5-3 \(1 session\): their main session cell resolves compaction\.onAuto to native \(policy\.json rule stub-auto lists other models\)/);
    assert.match(under.fix, /add claude-mythos-5-3 to the "when"\."model" list of policy\.json rule stub-auto/);
    assert.doesNotMatch(under.detail, /claude-haiku-5-5 \(1 session\): their/, 'haiku is listed');
    for (const r of ov.rules) if (r.id === 'stub-auto') r.when.model.push('claude-mythos-5-3');
    write(path.join(data, 'policy.json'), JSON.stringify(ov));
    assert.doesNotMatch(rowOf(run(extraCfg)).detail, /does not ask for the stub/);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- FA4 + FS8: the teammate TTL row

test('FA4 + FS8: "no teammate 5m write logged" is ok only after a 0.4.4+ mod reported (7 days) and while nothing asks for 5m; else a note saying why', () => {
  const base = tmpDir('ms-v045-ttl-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
    const user = (extra = {}) => [{ label: 'user', env: { ENABLE_PROMPT_CACHING_1H: '1', ...extra } }];
    const run = (env, settings) => doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home', ENABLE_PROMPT_CACHING_1H: '1', ...env }, settings, selftest: false });
    const rowOf = (d) => d.rows.find((r) => r.check === 'teammate cache TTL');
    const hbAt = (version, ageMs) => write(path.join(data, 'state', 'mod-pid-777.json'), JSON.stringify({ heartbeat: 1, pid: '777', session: 'sess-z', atMs: Date.now() - ageMs, modVersion: version, model: 'claude-fable-5-2' }));
    let r = rowOf(run({}, user()));
    assert.equal(r.level, 'note');
    assert.match(r.detail, /no recent session of this plugin has reported in the last 7 days .*the check starts after sessions restart/);
    hbAt('0.4.3', 3600000);
    assert.equal(rowOf(run({}, user())).level, 'note', 'only a 0.4.3 mod ran');
    hbAt('0.4.5', 8 * 86400000);
    assert.equal(rowOf(run({}, user())).level, 'note', 'a 0.4.5 heartbeat older than 7 days');
    hbAt('0.4.4', 3600000);
    r = rowOf(run({}, user()));
    assert.equal(r.level, 'ok');
    assert.match(r.detail, /^no teammate 5m write logged in the last 7 days/);
    r = rowOf(run({ FORCE_PROMPT_CACHING_5M: '1' }, user({ FORCE_PROMPT_CACHING_5M: '1' })));
    assert.equal(r.level, 'note');
    assert.match(r.detail, /^not checked: FORCE_PROMPT_CACHING_5M \(settings env \(user\)\) asks for 5m cache/);
    r = rowOf(run({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' }, user({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' })));
    assert.match(r.detail, /^not checked: CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=5m/);
    assert.equal(rowOf(run({ ENABLE_PROMPT_CACHING_1H: undefined }, [])), undefined, 'no 1h variable: no row');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- FA1-FA3, FA5: the spawn guard's opening

test('FA1: a <role> block after three or more header lines (Handoff file, Use model, Round) is read; a quoted one after "...:" or inside a sentence is not', () => {
  const RE = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  const role = '<role>You are a hunter-finder on an authorized Acme bug bounty hunt.</role>';
  assert.equal(c.detectHunterAgent(`Handoff file: team/m1.md\nUse model claude-mythos-5-2.\nRound R2.\n${role}\n<assignment>U1</assignment>`, RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent(`Handoff file: team/m1.md\n\nUse model claude-mythos-5-2.\nRound R2.\nZone 3.\n${role}`, RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent(`Summarize the zone results.\nList the open units.\nKeep it short.\nQuoted spawn prompt:\n${role}`, RE), null);
  assert.equal(c.detectHunterAgent(`One.\nTwo.\nThree.\nFor contrast, the T2 role line reads: ${role}`, RE), null);
  assert.equal(c.detectHunterAgent(`${'Header line.\n'.repeat(9)}${role}`, RE), null, 'more than eight lines before it');
});

test('FA2: "Read ~/.claude/agents/hunter-finder.md and ..." on line 1 is a task about the file (not refused); Follow / Use / per still are', () => {
  const RE = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  assert.equal(c.detectHunterAgent('Read ~/.claude/agents/hunter-finder.md and report its cacheTtl.', RE), null);
  assert.equal(c.detectHunterAgent('Read ~/.claude/agents/hunter-finder.md and summarize it.', RE), null);
  assert.equal(c.detectHunterAgent('Follow ~/.claude/agents/hunter-finder.md for this unit.', RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent('Use ~/.claude/agents/hunter-finder.md.', RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent('Work per agents/hunter-finder.md on U1.', RE), 'hunter-finder');
});

test('FA3: a leading <documents> block with no closing tag is not skipped: the guard still reads the opening', () => {
  const RE = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  assert.equal(c.detectHunterAgent('<documents>\nYou are hunter-finder. Hunt U1.', RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent('<documents><document>scope</document></documents>\nYou are hunter-finder.', RE), 'hunter-finder');
});

test('FA5: "You are a reviewer, a hunter-finder guard analyst" is a topic, not a role; the T1 apposition still is', () => {
  const RE = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  assert.equal(c.detectHunterAgent('You are a reviewer, a hunter-finder guard analyst. Check the regexes.', RE), null);
  assert.equal(c.detectHunterAgent('You are a hunter-finder definition editor.', RE), null);
  assert.equal(c.detectHunterAgent('You are member m1 (agent a1), a hunter-finder on an authorized hunt.', RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent('Act as a hunter-finder.', RE), 'hunter-finder');
});

// ================================================================ P3

test('FL3: with sourceViews on, a non-viewer command that names a neverTrim folder (tree src, ls -laR src, find src -type f, make -C src, wc -l src/*) is never trimmed', () => {
  const base = tmpDir('ms-v045-fl3-');
  try {
    const data = path.join(base, 'data');
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
    const big = Array.from({ length: 900 }, (_, i) => `src/dir${i % 30}/file${i}.c: line ${i} ${'x'.repeat(40)}`).join('\n');
    const post = (command) => h.runHook('post-bash', { session_id: 's1', agent_id: 'a', agent_type: 'general-purpose', cwd: base, tool_name: 'Bash', tool_use_id: `tu-${command.length}`, tool_input: { command }, tool_response: { stdout: big, stderr: '', interrupted: false } }, ctx);
    for (const command of ['tree src', 'ls -laR src', 'find src -type f', 'make -C src', 'wc -l src/*']) assert.deepEqual(post(command), {}, command);
    assert.ok(post('make all').hookSpecificOutput, 'a command naming no such folder still spills');
  } finally {
    rm(base);
  }
});

test('FL4: ttlOf picks 5m on a request that wrote both 5m and 1h (the ledger\'s rule: the shorter TTL wins)', async () => {
  const tel = await import('../lib/telemetry.mjs');
  assert.equal(tel.ttlOf({ cw5: 10, cw1: 5000 }, null), '5m');
  assert.equal(tel.ttlOf({ cw5: 0, cw1: 5000 }, '5m'), '1h');
  assert.equal(tel.ttlOf({ cw5: 0, cw1: 0 }, '1h'), '1h');
});

test('FS6: profile writes through a symlinked config.json / policy.json onto the file it points to (the link stays a link)', () => {
  const base = tmpDir('ms-v045-fs6-');
  try {
    const data = path.join(base, 'data');
    const real = path.join(base, 'real');
    write(path.join(real, 'config.json'), JSON.stringify({ version: 2 }));
    write(path.join(real, 'policy.json'), JSON.stringify({ version: 1, rules: [] }));
    fs.mkdirSync(data, { recursive: true });
    fs.symlinkSync(path.join(real, 'config.json'), path.join(data, 'config.json'));
    fs.symlinkSync(path.join(real, 'policy.json'), path.join(data, 'policy.json'));
    assert.equal(profileCli(base, data, ['set', 'window.tokens', '300000']).status, 0);
    assert.equal(profileCli(base, data, ['set-cell', '--kind', 'teammate', 'rotate.noteAtContext=250000', '--id', 'x1']).status, 0);
    for (const f of ['config.json', 'policy.json']) assert.ok(fs.lstatSync(path.join(data, f)).isSymbolicLink(), `${f} still a link`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(real, 'config.json'), 'utf8')).window.tokens, 300000);
    assert.equal(JSON.parse(fs.readFileSync(path.join(real, 'policy.json'), 'utf8')).rules[0].id, 'x1');
    assert.deepEqual(fs.readdirSync(real).sort(), ['config.json', 'policy.json'], 'no temp file left');
  } finally {
    rm(base);
  }
});

test('FS7: `profile show` says the spill threshold of the base cell (STANDARD 8000), not the defaults.json 12000', () => {
  const base = tmpDir('ms-v045-fs7-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'config.json'), JSON.stringify({ version: 2 }));
    const out = profileCli(base, data, ['show']).stdout;
    assert.match(out, /spill: {3}on \(> 8000 chars in the base cell;/);
    assert.match(out, /shape\.bash\.minChars\s+8000/);
  } finally {
    rm(base);
  }
});

test('FS10: stats --since takes ISO dates and spans only ("7" is not 2001; "May 3" is refused)', async () => {
  const stats = await import('../scripts/stats.mjs');
  const now = Date.parse('2026-11-26T10:00:00Z');
  for (const bad of ['7', 'May 3', '2026', '11/20/2026', 'yesterday']) assert.ok(stats.parseSince(bad, now).error, bad);
  // fix round 2: dates that do not exist, times out of range
  for (const bad of ['2026-02-30', '2026-02-29', '2026-13-01', '2026-04-31', '2026-11-20T24:00', '2026-11-20T10:60Z']) assert.ok(stats.parseSince(bad, now).error, bad);
  assert.equal(stats.parseSince('2028-02-29', now).ms, Date.parse('2028-02-29'), 'a leap day');
  assert.equal(stats.parseSince('2026-11-20', now).ms, Date.parse('2026-11-20'));
  assert.equal(stats.parseSince('2026-11-20T10:00Z', now).ms, Date.parse('2026-11-20T10:00Z'));
  assert.equal(stats.parseSince('2026-11-20T10:00:00+01:00', now).ms, Date.parse('2026-11-20T10:00:00+01:00'));
  assert.equal(stats.parseSince('7d', now).ms, now - 7 * 86400000);
});

// ---------------------------------------------------------------- FL5 / FS3 / FS4 / FS5: the docs; the version

test('0.4.5: the version (0.4.5 or later) is the same in plugin.json and the mod; the READMEs say what is new in 0.4.5 and document the new-model knobs', () => {
  const pj = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  // 0.4.6: tests/v046-release.test.mjs pins the version; here it only has to be 0.4.5 or later.
  assert.match(pj.version, /^0\.(4\.([5-9]|\d{2,})|[5-9]\.\d+)$/);
  assert.equal(mod.MOD_VERSION, pj.version);
  const en = ''; // public copy: the old README is not shipped
  const ru = ''; // public copy: the old README is not shipped
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: the old README tables are not pinned (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
});

// public copy: test removed (it counts rows and sizes in the old README)

// ================================================================ fix round 2 (the delta reviews)

test('round 2 N1: a schema 400 right after the stub answer that lists the allowed block types (\'image\', \'document\') still counts (version trip); the limit shapes do not', async () => {
  const union = `400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.12.content.0.tool_result.content.0: Input tag 'stub' found using 'type' does not match any of the expected tags: 'text', 'image', 'search_result', 'document'"}}`;
  const clock = { now: 1_000_000 };
  const s = await stubbedSession(clock);
  clock.now += 5000;
  await failStep(s, Object.assign(new Error(union), { status: 400, error: { type: 'error', error: { type: 'invalid_request_error' } } }), 't1');
  assert.equal(versionTrips(s.f).length, 1, 'counted');
  for (const msg of ['messages.1.content.0.image: image dimensions exceed max allowed size: 8000 pixels', 'Could not process image', 'A maximum of 100 PDF pages may be provided.']) {
    const c2 = { now: 1_000_000 };
    const s2 = await stubbedSession(c2);
    c2.now += 5000;
    await failStep(s2, err400(msg), 't1');
    assert.deepEqual(versionTrips(s2.f), [], msg);
  }
});

// N3: the stub's cache test with the loop's TTL. `ttl`: the TTL the first request wrote under; `gapMs`: from that
// request's start to the stub answer (the answer comes right before the next request).
async function stubCheck({ ttl, gapMs, read = 0, verdicts = false }) {
  const clock = { now: 1_000_000 };
  mod.resetForTest(() => clock.now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }) } });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  const first = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 318000, cache_creation_input_tokens: 500, ...(ttl === '1h' ? { ephemeral_1h_input_tokens: 500 } : { ephemeral_5m_input_tokens: 500 }) };
  await stepTimed(hooks, f.$, { turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 60 }, first, () => {
    clock.now += 1000;
  });
  clock.now += gapMs - 1000;
  const e = Object.freeze({ trigger: 'auto', messages: history() });
  apiFor(f.$, e);
  const ret = await hooks['session.compact'](f.$, e, async () => ({ messages: [] }));
  assert.ok(ret && Array.isArray(ret.messages), 'stub answer given');
  await stepTimed(hooks, f.$, { turnId: 't0', index: 1, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 62 }, { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: read, cache_creation_input_tokens: read ? 500 : 120000 }, () => {
    clock.now += 5000;
  });
  await settle(50);
  return verdicts ? { trips: versionTrips(f).length, verified: keys(f).filter((p) => /compat\/2\.1\.330\/compaction-stub\.verified\.json$/.test(p)).length } : versionTrips(f).length;
}

test('round 2 N3 + N4: the stub cache test trusts the loop\'s TTL for a PASS only: a 1h loop 20 min after its last request that reads the cache passes (verified), one that reads nothing gives no verdict (an eviction or a tool-list change, not the stub); a 5m loop at 600 s and a 1h loop at 3,600 s are not judged; below 270 s a fail still trips', async () => {
  assert.deepEqual(await stubCheck({ ttl: '1h', gapMs: 1200000, verdicts: true }), { trips: 0, verified: 0 }, '1h, 20 min, cr 0: no verdict (N4)');
  assert.deepEqual(await stubCheck({ ttl: '1h', gapMs: 1200000, read: 300000, verdicts: true }), { trips: 0, verified: 1 }, '1h, 20 min, full read: pass');
  assert.equal(await stubCheck({ ttl: '1h', gapMs: 600000 }), 0, '1h, 600 s, cr 0: no verdict (N4)');
  assert.equal(await stubCheck({ ttl: '5m', gapMs: 600000 }), 0, '5m, 600 s: a lapsed cache, not judged');
  assert.equal(await stubCheck({ ttl: '1h', gapMs: 3600000 }), 0, '1h, 3,600 s: not judged');
  assert.equal(await stubCheck({ ttl: '5m', gapMs: 200000 }), 1, '5m, 200 s: judged');
  assert.equal(mod.STUB_CHECK_AGE_MS['5m'], 270000);
});

test('round 2 NL1: the neverTrim folder counts only as an argument of a listing verb or of -C / --directory; cd / pushd arguments, the command position and other commands\' arguments do not', () => {
  const dirs = ['src', 'src-latest', 're', 'bin'];
  const whole = ['tree src', 'ls -laR src', 'find src -type f', 'du -sh src', 'wc -l src/*', 'stat src', 'file bin/x', 'make -C src', 'make --directory=src', 'git -C src log --stat', 'ls "src"', 'sudo ls src', 'cd /w && ls src'];
  const spill = ['cd src && cargo test', 'pushd src; make', 'pytest src/tests -q', './bin/run-tests.sh', 'bin/hunter-scan --all', 'node bin/cli.js --help', 'python -m re', 'forge test --root src', 'docker run -v $PWD/src:/src img make', 'audit-sandbox.sh --ro src:/src -- forge test', 'ls src-old', 'ls srcs', '--dir=src', 'echo re'];
  for (const cmd of whole) assert.equal(c.namesNeverTrimPath(cmd, dirs, 'posix'), true, cmd);
  for (const cmd of spill) assert.equal(c.namesNeverTrimPath(cmd, dirs, 'posix'), false, cmd);
  assert.equal(c.namesNeverTrimPath('dir C:\\proj\\SRC', ['src'], 'win32'), false, 'dir is not a listing verb here');
  assert.equal(c.namesNeverTrimPath('ls C:\\proj\\SRC', ['src'], 'win32'), true);
});

test('round 2 NL2: a <role> inside an open ``` / ~~~ fence, or right after a line ending with ":", is quoted on both paths (the opening lines and the 1,500-char window); the real T1 / T2 shapes still count', () => {
  const RE = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  const T1 = '<role>\nUse model claude-mythos-5-2. You are member m1 (agent a7), a hunter-finder on an authorized Acme bug bounty hunt.\n</role>\n<assignment>U1</assignment>';
  const T2 = '<role>You are a hunter-finder on an authorized Acme bug bounty hunt.</role>\n<program_rules>x</program_rules>';
  assert.equal(c.detectHunterAgent(`Review this template for clarity:\n\`\`\`\n${T1}\n\`\`\``, RE), null, 'fence on line 2');
  assert.equal(c.detectHunterAgent(`Study the prompt template below.\nReport its length and tag order.\nQuoted verbatim:\n\`\`\`\n${T1}\n\`\`\``, RE), null, 'fence after a quote intro, line 4');
  assert.equal(c.detectHunterAgent(`Look at this:\n~~~\n${T2}`, RE), null, 'an unclosed ~~~ fence');
  assert.equal(c.detectHunterAgent(`Quoted spawn prompt:\n${T2}`, RE), null, 'quote intro in the opening lines');
  assert.equal(c.detectHunterAgent(`Quoted spawn prompt:\n${T1}`, RE), null, 'a multi-line role block after the intro');
  // still refused: the real shapes, a fence that closed before the role
  assert.equal(c.detectHunterAgent(T1, RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent(T2, RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent(`Handoff file: team/m1.md\nUse model claude-mythos-5-2.\nRound R2.\n${T1}`, RE), 'hunter-finder');
  assert.equal(c.detectHunterAgent(`Handoff file: team/m1.md\n\`\`\`\nnotes\n\`\`\`\n${T2}`, RE), 'hunter-finder', 'the fence closed before the role');
  assert.equal(c.detectHunterAgent(`<documents>\n<document>scope</document>\n</documents>\n${T2}`, RE), 'hunter-finder');
});

test('round 2 FL6 / FS12: timed() passes a run within the idle bound, a run slow once (a loaded moment) and fast again, and fails one that stays far over the loaded bound', () => {
  const spin = (ms) => {
    const end = performance.now() + ms;
    while (performance.now() < end);
    return ms;
  };
  assert.equal(timed(50, 'fast', () => spin(1)), 1);
  let n = 0;
  assert.equal(timed(20, 'slow once', () => spin(n++ === 0 ? 400 : 1)), 400, 'the first run\'s result');
  assert.equal(n, 2, 'run again once');
  const far = 20 * Math.max(3, loadFactor()) * 4;
  assert.throws(() => timed(20, 'always slow', () => spin(far)), /always slow: \d+ ms, again \d+ ms \(idle bound 20 ms/);
  assert.ok(loadFactor() >= 1);
});

// public copy: test removed (it pins sentences of the old READMEs)
