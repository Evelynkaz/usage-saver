// lifecycle: the session switches the mod sets at session.start, the heartbeat, the re-apply after a
// reload, and the SessionStart hook that checks the heartbeat. Pure functions first, then the real mod
// hook driven through the fake `$`, then the command hook (in-process and as a process).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import { ROOT, tmpDir, rm, write, readEvents, hookInput, isolatedEnv, DEFAULTS } from './helpers.mjs';
import { fake, capture, runStart, runStep, modLines } from './mod-fake.mjs';
import { knobOverlay } from './hard-rule-matrix.mjs';

// 0.4.0: STANDARD also switches agent progress summaries off and sets the one hard-rule exception (items 1, 2).
// 0.5.0 (WP3): STANDARD sets no compaction window. A test that needs the plugin's own window asks for it with an explicit
// config key (WCFG), a rule of its own, or STRONG; ALLW is ALL plus that window (a 333000 Haiku headless cell).
const WIN = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const WCFG = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 } }) };
const ALL = { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false', CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0', CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1' }; // 0.4.0: + progress summaries off (cache.midConvSystem ships keep)
const ALLW = { [WIN]: '333000', ...ALL };
const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });

// One session.start of a fresh load of the mod on `f` (a fake). Returns the run, the log lines and the
// sets this load made.
async function start(f, e = headless, now = 1_000_000) {
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const before = f.sets.length;
  const r = await runStart(hooks, f.$, e);
  assert.equal(r.sent.length, 1, 'next is called once');
  assert.equal(r.sent[0], e, 'next gets the identical event');
  assert.equal(r.returned, r.result, 'the result comes back by identity');
  const lines = modLines(st, f.written);
  return { st, r, hooks, lines, sets: f.sets.slice(before), life: lines.filter((x) => x.component === 'lifecycle'), errors: lines.filter((x) => x.component === 'error') };
}
const setNames = (sets) => Object.fromEntries(sets);
const hbOf = (f, file = '/data/state/sess-1/mod.json') => JSON.parse(f.written[file]);

// ---------------------------------------------------------------- pure

test('SWITCHES: the nine allowlisted names, each with a closed value set that the knob values map into', () => {
  assert.deepEqual([...lc.SWITCH_NAMES], ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_MODEL_CAPABILITIES', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'SLASH_COMMAND_TOOL_CHAR_BUDGET']);
  assert.equal(lc.allowedSwitchValue('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', '1'), true);
  for (const v of ['0', 'true', '', 'off']) assert.equal(lc.allowedSwitchValue('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', v), false, v);
  for (const sw of lc.SWITCHES) {
    const k = policy.KNOBS[sw.knob];
    assert.ok(k, `${sw.knob} is a knob`);
    assert.equal(k.scope.startsWith('session'), true, `${sw.knob} is session-scoped`);
    const vals = k.type === 'enum' ? k.values : [null, k.min, 333000, 433000, k.max, k.min - 1, k.max + 1, 433000.5];
    for (const v of vals) {
      const out = sw.env(v);
      if (out !== null) assert.ok(lc.allowedSwitchValue(sw.name, out), `${sw.name}=${out} is in its closed set`);
    }
  }
  assert.equal(lc.SWITCHES[0].env(99999), null);
  assert.equal(lc.SWITCHES[0].env(1000001), null);
  assert.equal(lc.SWITCHES[0].env(433000), '433000');
  assert.equal(lc.allowedSwitchValue('CLAUDE_CODE_AUTO_COMPACT_WINDOW', '433k'), false);
  assert.equal(lc.allowedSwitchValue('CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'padded-countdown'), false);
  assert.equal(lc.allowedSwitchValue('ANTHROPIC_MODEL', 'claude-opus-5-5'), false);
  assert.equal(lc.allowedSwitchValue('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', '24h'), false);
});

test('desiredSwitches: STANDARD asks for the three background switches and no window (0.5.0); STRONG asks for the window by price class; keep/null ask for nothing', () => {
  const pol = { standard: policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'policy.standard.json'), 'utf8')), 'policy.standard.json'), strong: policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'policy.strong.json'), 'utf8')), 'policy.strong.json') };
  const want = (model, kind, teams, profile = 'standard') => {
    const cfg = { ...DEFAULTS, profile };
    const res = policy.resolveCell({ cell: policy.makeCell({ model, kind, teams }, cfg), cfg, defaults: DEFAULTS, shipped: pol });
    return setNames(lc.desiredSwitches(res.knobs).map((d) => [d.name, d.value]));
  };
  assert.deepEqual(want('claude-opus-5-5', 'main-interactive'), ALL);
  assert.deepEqual(want('claude-mythos-5-2', 'main-headless'), ALL);
  assert.deepEqual(want('claude-haiku-5-5', 'main-headless'), ALL);
  assert.deepEqual(want('some-new-model', 'main-headless'), ALL);
  assert.deepEqual(want('claude-opus-5-5', 'main-interactive', true), { ...ALL, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' }, 'teams-ttl');
  assert.deepEqual(want('claude-opus-5-5', 'main-interactive', false, 'strong')[WIN], '433000');
  assert.deepEqual(want('claude-mythos-5-2', 'main-headless', undefined, 'strong')[WIN], '433000');
  assert.deepEqual(want('claude-haiku-5-5', 'main-headless', undefined, 'strong')[WIN], '333000', 'r10: 333k');
  // WP5 D2 (round 3): was '333000' ("unknown model: the safest class" r10). An unknown model's class is `unknown`: no class rule, STRONG's base window.
  assert.deepEqual(want('some-new-model', 'main-headless', undefined, 'strong')[WIN], '433000', 'unknown model: class unknown, the base window');
  assert.deepEqual(lc.desiredSwitches({ 'window.tokens': { value: null }, 'background.countdown': { value: 'keep' }, 'ttl.session': { value: 'keep' } }), []);
});

test('decideSwitches: user values in env, settings env, settings keys, modelSettings and a session override are respected; unreadable sources set nothing', () => {
  const desired = [
    { name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: '433000' },
    { name: 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER', value: 'off' },
    { name: 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', value: 'false' },
    { name: 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', value: '0' },
    { name: 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', value: '1h' },
    { name: 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', value: '1' },
    { name: 'CLAUDE_CODE_MODEL_CAPABILITIES', value: '-mid_conv_system' },
  ];
  const act = (o) => Object.fromEntries(lc.decideSwitches({ desired, env: {}, settings: {}, windowSource: 'model-default', ...o }).map((d) => [d.name, d.action === 'respect' ? `respect:${d.source}` : d.action]));
  assert.deepEqual(Object.values(act({})), ['set', 'set', 'set', 'set', 'set', 'set', 'set', 'none', 'none']);
  // 0.4.0: the exception is the user's whenever the variable is set at all (env, empty, settings env).
  for (const v of ['', '-mid_conv_system', 'x']) assert.equal(act({ env: { CLAUDE_CODE_MODEL_CAPABILITIES: v } }).CLAUDE_CODE_MODEL_CAPABILITIES, 'respect:env', JSON.stringify(v));
  assert.equal(act({ settings: { env: { CLAUDE_CODE_MODEL_CAPABILITIES: '' } } }).CLAUDE_CODE_MODEL_CAPABILITIES, 'respect:settings env');
  assert.equal(act({ settings: { env: { CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '0' } } }).CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES, 'respect:settings env');
  assert.equal(act({ env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' } }).CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, 'respect:env');
  assert.equal(act({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' } }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'respect:env', 'an empty value is still the user\'s');
  assert.equal(act({ settings: { env: { CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '1' } } }).CLAUDE_CODE_ENABLE_AWAY_SUMMARY, 'respect:settings env');
  assert.equal(act({ settings: { autoCompactWindow: 600000 } }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'respect:settings autoCompactWindow');
  assert.equal(act({ settings: { modelSettings: { 'claude-opus-5-5': { effortLevel: 'max' }, 'claude-opus-5': { autoCompactWindow: 'auto' } } } }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'respect:settings modelSettings.claude-opus-5.autoCompactWindow');
  assert.equal(act({ settings: { modelSettings: { 'claude-opus-5-5': { effortLevel: 'max' } } } }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'set', 'a modelSettings entry without a window is not a window choice');
  assert.equal(act({ settings: { promptSuggestionEnabled: true } }).CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, 'respect:settings promptSuggestionEnabled');
  assert.equal(act({ settings: { awaySummaryEnabled: false } }).CLAUDE_CODE_ENABLE_AWAY_SUMMARY, 'respect:settings awaySummaryEnabled');
  assert.equal(act({ settings: { totalTokensReminder: 'fixed' } }).CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'respect:settings totalTokensReminder');
  assert.equal(act({ settings: { subagentPromptCacheTtl: '5m' } }).CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, 'respect:settings subagentPromptCacheTtl');
  assert.equal(act({ windowSource: 'settings' }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'respect:session override (/autocompact or --autocompact)');
  for (const src of ['model-default', 'clientdata', 'experiment', 'auto', 'unknown-model']) assert.equal(act({ windowSource: src }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'set', `${src} is not the user's`);
  assert.equal(act({ windowSource: lc.UNKNOWN }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'unknown');
  assert.equal(act({ windowSource: 42 }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'unknown', 'garbage is not a source');
  assert.deepEqual(Object.values(act({ settings: null })), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'none', 'none']);
  assert.equal(act({ env: { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: lc.UNKNOWN } }).CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'unknown');
  // A value the user set is logged only in a safe form.
  const d = lc.decideSwitches({ desired, env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: 'sk-ant-secret value with spaces and more' }, settings: {} }).find((x) => x.name === 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
  assert.equal(d.value, '<set>');
});

// (B4 review F3: the countdown's prior record says its set succeeded — a re-set needs that.)
test('decideSwitches on a reload: own values kept, a lost value set again, a changed one respected, the start decisions carried; a /clear reload only recognises own values', () => {
  const prior = { session: 's1', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '433000' }, CLAUDE_CODE_TOTAL_TOKENS_REMINDER: { action: 'set', value: 'off', result: 'set' }, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: { action: 'kept', value: 'false' }, CLAUDE_CODE_ENABLE_AWAY_SUMMARY: { action: 'respect', source: 'env', value: '1' } } };
  const desired = [{ name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: '333000' }, { name: 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', value: '1h' }];
  const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'true', CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '1' };
  const a = Object.fromEntries(lc.decideSwitches({ desired, env, settings: {}, prior, sessionId: 's1' }).map((d) => [d.name, d.action]));
  assert.deepEqual(a, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'kept', CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 're-set', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'respect', CLAUDE_CODE_ENABLE_AWAY_SUMMARY: 'carried', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: 'carried', CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: 'carried', CLAUDE_CODE_MODEL_CAPABILITIES: 'carried', CLAUDE_CODE_PROMPT_CACHE_TTL: 'carried', SLASH_COMMAND_TOOL_CHAR_BUDGET: 'carried' }, 'a reload follows the session-start decisions, not a changed policy (433k kept although 333k is asked now; no new TTL)');
  const b = Object.fromEntries(lc.decideSwitches({ desired, env, settings: {}, prior, sessionId: 's2', windowSource: 'env' }).map((d) => [d.name, d.action]));
  assert.equal(b.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'kept', 'after /clear the process still knows its own value');
  assert.equal(b.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, 'set', 'another session id: a fresh decision for the rest');
  assert.equal(b.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'none');
});

test('configProblem and policyProblems: what blocks every switch', () => {
  assert.equal(lc.configProblem({ listed: [], fileText: null }), null);
  assert.equal(lc.configProblem({ listed: ['config.json'], fileText: '{"profile":"off"}' }), null);
  assert.match(lc.configProblem({ listed: null }), /could not be listed/);
  assert.match(lc.configProblem({ listed: ['config.json'], fileText: null }), /present but could not be read/);
  assert.match(lc.configProblem({ listed: ['config.json'], fileText: '{broken' }), /^config\.json: /);
  assert.equal(lc.configProblem({ listed: ['config.json'], fileText: '  ' }), null, 'an empty file is no config');
  assert.match(lc.configProblem({ listed: [], envRaw: '/x.json', envText: null }), /USAGE_SAVER_CONFIG names a file/);
  assert.match(lc.configProblem({ listed: [], envRaw: '{bad', envText: '{bad' }), /^USAGE_SAVER_CONFIG: /);
  assert.deepEqual(lc.policyProblems({}), []);
  assert.deepEqual(lc.policyProblems({ overlayListed: true, overlay: null }), ['policy.json: present but unreadable or not JSON']);
  assert.equal(lc.policyProblems({ overlay: policy.validatePolicy({ rules: [{ id: 'x', set: { 'effort.level': 'low' } }] }, 'policy.json') }).length, 1);
  assert.equal(lc.policyProblems({ overlay: policy.validatePolicy({ rules: [{ id: 'x', set: { 'window.tokens': 5 } }] }, 'policy.json') }).length >= 1, true);
  assert.deepEqual(lc.policyProblems({ resErrors: ['policy.standard.json: not available; its rules are not applied'] }), ['policy.standard.json: not available; its rules are not applied']);
});

test('heartbeatAlive: same process (CLAUDE_PID), fresh at startup; without a pid the session and the time decide', () => {
  const hb = { heartbeat: 1, pid: '77', session: 's1', atMs: 10_000 };
  assert.equal(lc.heartbeatAlive(hb, { pid: '77', source: 'startup', sinceMs: 9_000 }), true);
  assert.equal(lc.heartbeatAlive(hb, { pid: '77', source: 'startup', sinceMs: 20_000 }), false, 'older than this start: a reused pid');
  assert.equal(lc.heartbeatAlive(hb, { pid: '77', source: 'clear', sinceMs: 20_000 }), true, 'after /clear the process heartbeat from its start counts');
  assert.equal(lc.heartbeatAlive(hb, { pid: '78', source: 'startup', sinceMs: 9_000 }), false);
  assert.equal(lc.heartbeatAlive(hb, { sessionId: 's1', sinceMs: 9_000 }), true);
  assert.equal(lc.heartbeatAlive(hb, { sessionId: 's2', sinceMs: 9_000 }), false);
  assert.equal(lc.heartbeatAlive({ ...hb, heartbeat: 2 }, { pid: '77' }), false);
  assert.equal(lc.heartbeatAlive(null, { pid: '77' }), false);
  assert.equal(lc.parseHeartbeat('{bad'), null);
});

// ---------------------------------------------------------------- the mod's session.start

test('session.start (STANDARD, headless Haiku): no window (0.5.0), countdown/suggestions/recap off, one lifecycle/applied event with names and values, heartbeat in the session and process files', async () => {
  const f = fake({ env: DATA });
  const r = await start(f);
  assert.deepEqual(setNames(r.sets), ALL);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  const applied = r.life.filter((x) => x.action === 'applied');
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].switches, ALL);
  assert.deepEqual(applied[0].set, Object.keys(ALL));
  assert.equal(applied[0].reload, false);
  assert.equal(applied[0].cell.kind, 'main-headless');
  assert.equal(applied[0].rules.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, '0.5.0: STANDARD asks for no window');
  assert.equal(applied[0].window, null);
  assert.deepEqual(applied[0].windowSeen, { tokens: 1000000, source: 'model-default' }, 'what Claude Code uses, observed after the switches');
  const hb = hbOf(f);
  assert.deepEqual(hb, hbOf(f, '/data/state/mod-pid-4242.json'));
  assert.equal(hb.heartbeat, 1);
  assert.equal(hb.pid, '4242');
  assert.equal(hb.pluginVersion, '0.2.1');
  assert.deepEqual(hb.engine, { version: '2.1.330', base: '2.1.330' });
  assert.deepEqual(hb.events, ['session.start', 'agent.spawn', 'turn.step', 'command.run', 'session.measure', 'session.end', 'tool.call', 'tool.describe', 'tool.offer', 'prompt.attachment', 'classic.SessionStart', 'classic.SubagentStart', 'classic.PostToolUse', 'session.compact', 'classic.PostCompact', 'turn.start', 'turn.complete', 'prompt.submit', 'prompt.edit', 'prompt.change', 'agent.report'], 'B9b/B9c: turn.start/complete, prompt.submit/edit/change, agent.report (keep-alive, cold cut); B4 review F2 adds command.run; B5 session.measure and session.end (telemetry); B3 tool.call (Read shaping); B6 tool.describe, tool.offer, prompt.attachment (tool-pool diet); B8 the classic observers (rules and spill canaries)');
  assert.equal(hb.outcome, 'applied');
  assert.deepEqual(lc.switchesInForce(hb.switches), ALL);
});

test('session.start (STRONG): the window follows the price class of the main model (Opus 5.5 / Mythos 433k; Haiku, the model with a price step, 125k from the step guard), STANDARD sets none; teams + interactive asks for the 1h TTL', async () => {
  for (const [model, w] of [['claude-opus-5-5', '433000'], ['claude-mythos-5-2', '433000'], ['claude-fable-5-2', '433000'], ['claude-sonnet-5-5', '433000'], ['claude-haiku-5-5', '125000'], [undefined, '125000']]) {
    const f = fake({ env: DATA, model, files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
    assert.equal(setNames((await start(fake({ env: DATA, model }), interactive)).sets).CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, `standard ${model}`);
    const r = await start(f, interactive);
    assert.equal(setNames(r.sets).CLAUDE_CODE_AUTO_COMPACT_WINDOW, w, String(model));
  }
  const t = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, model: 'claude-opus-5-5' });
  assert.equal(setNames((await start(t, interactive)).sets).CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, '1h');
  const th = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } });
  assert.equal(setNames((await start(th, headless)).sets).CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, undefined, 'headless: keep');
});

test('session.start respects user values: each one set by the user is left alone and logged once as respected-user-value (this user: TTL in settings env)', async () => {
  const f = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h', CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'fixed' }, settings: { env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' }, promptSuggestionEnabled: true }, model: 'claude-opus-5-5' });
  const r = await start(f, interactive);
  assert.deepEqual(setNames(r.sets), { CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0', CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1' });
  assert.equal(f.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'fixed');
  assert.equal(f.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, '1h');
  const resp = r.life.filter((x) => x.action === 'respected-user-value');
  assert.deepEqual(resp.map((x) => [x.name, x.source, x.value]).sort(), [
    ['CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'settings promptSuggestionEnabled', true],
    ['CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'env', '1h'],
    // (0.4.6 fix 3, CB N1: a word the plugin does not set is logged as <set>)
    ['CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'env', '<set>'],
  ]);
  // A window from /autocompact or --autocompact (the breakdown says `settings` with no settings key); where the
  // plugin asks for a window (here an explicit config key) it is left alone and logged as respected.
  const o = fake({ env: DATA, windowSource: 'settings', files: WCFG });
  const ro = await start(o);
  assert.equal(setNames(ro.sets).CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.ok(ro.life.some((x) => x.action === 'respected-user-value' && /session override/.test(x.source)));
});

test('session.start: profile off, disabled, kinds.main off, an excluded model, no data folder -> nothing set; the heartbeat is still written (the mod is alive)', async () => {
  const cases = [
    ['USAGE_SAVER_PROFILE=off', { env: { ...DATA, USAGE_SAVER_PROFILE: 'off' } }, /profile off/],
    ['config.json profile off', { env: DATA, files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'off' }) } }, /profile off/],
    ['USAGE_SAVER_DISABLE=1', { env: { ...DATA, USAGE_SAVER_DISABLE: '1' } }, /disabled/],
    ['config.json disabled', { env: DATA, files: { '/data/config.json': JSON.stringify({ version: 2, disabled: true }) } }, /disabled/],
    ['kinds.main off', { env: DATA, files: { '/data/config.json': JSON.stringify({ version: 2, kinds: { main: false } }) } }, /kinds\.main/],
    ['excluded model', { env: DATA, files: { '/data/config.json': JSON.stringify({ version: 2, exclude: { modelRegex: 'haiku' } }) } }, /exclude/],
    ['USAGE_SAVER_PROFILE=turbo (unknown: off)', { env: { ...DATA, USAGE_SAVER_PROFILE: 'turbo' } }, /profile off/],
    ['overlay that switches every session knob off', { env: DATA, files: { '/data/policy.json': knobOverlay('min') } }, /sets no switch/],
  ];
  for (const [name, opts, why] of cases) {
    const f = fake(opts);
    const r = await start(f, interactive);
    assert.deepEqual(r.sets, [], `${name}: nothing set`);
    const skip = r.life.filter((x) => x.action === 'skip');
    assert.equal(skip.length, 1, name);
    assert.match(skip[0].reason, why, name);
    assert.equal(r.life.filter((x) => x.action === 'applied').length, 0);
    assert.equal(hbOf(f).outcome, 'skipped', name);
  }
  const none = fake({ env: { HOME: '/hm/u' }, hookEnv: {} });
  const r = await start(none);
  assert.deepEqual(r.sets, [], 'no data folder: config.json may say off, so nothing');
  assert.match(r.st.sessionPlan.skipReason, /no data folder/);
});

test('session.start: the data folder comes from $.process.hookEnv() when the environment names none', async () => {
  const f = fake({ env: { HOME: '/hm/u' }, hookEnv: { CLAUDE_PID: '9', CLAUDE_PLUGIN_DATA: '/pd' }, existing: ['/pd'] });
  const r = await start(f);
  assert.deepEqual(setNames(r.sets), ALL);
  assert.ok(f.written['/pd/state/sess-1/mod.json'] && f.written['/pd/state/mod-pid-9.json']);
});

test('session.start: a broken policy or config applies nothing, logs an error, and the session start is unaffected', async () => {
  const forbidden = JSON.stringify({ version: 1, rules: [{ id: 'x', when: {}, set: { 'effort.level': 'low' } }] });
  const dropped = JSON.stringify({ version: 1, rules: [{ id: 'x', when: {}, set: { 'window.tokens': 5, 'shape.noise': true } }] });
  const cases = [
    ['policy.json not JSON', { files: { '/data/policy.json': '{not json' } }],
    ['policy.json names effort (rejected whole)', { files: { '/data/policy.json': forbidden } }],
    ['policy.json with a dropped assignment', { files: { '/data/policy.json': dropped } }],
    ['shipped policy.standard.json missing', { policies: {} }],
    ['shipped policy.standard.json not JSON', { policies: { 'policy.standard.json': '{x' } }],
    ['config.json not JSON', { files: { '/data/config.json': '{broken' } }],
    ['USAGE_SAVER_CONFIG not JSON', { env: { ...DATA, USAGE_SAVER_CONFIG: '{"profile":' } }],
    ['USAGE_SAVER_CONFIG names a missing file', { env: { ...DATA, USAGE_SAVER_CONFIG: '/nope.json' } }],
    ['defaults.json not JSON', { defaults: undefined, files: { '/plugin/config/defaults.json': '{x' } }],
  ];
  for (const [name, opts] of cases) {
    const f = fake({ env: DATA, ...opts });
    const r = await start(f, interactive);
    assert.deepEqual(r.sets, [], `${name}: nothing set`);
    assert.ok(r.errors.length >= 1, `${name}: an error is logged`);
    assert.equal(r.life.filter((x) => x.action === 'skip').length, 1, name);
  }
  // config.json listed but unreadable (EACCES): not the same as absent.
  const f = fake({ env: DATA, files: { '/data/config.json': '{}' } });
  const read = f.$.fs.read;
  const $ = { ...f.$, fs: { ...f.$.fs, read: (p) => (String(p).endsWith('/data/config.json') ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) : read(p)) } };
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const rr = await runStart(hooks, $, interactive);
  assert.equal(rr.sent[0], interactive);
  assert.deepEqual(f.sets, []);
});

test('session.start: settings, env or window source unreadable -> those switches are not set (the user\'s choice cannot be told) and it is an error', async () => {
  const s = fake({ env: DATA });
  const $s = { ...s.$, settings: { read: () => Promise.reject(new Error('no settings')) } };
  mod.resetForTest(() => 1_000_000);
  let st = mod.resetForTest(() => 1_000_000);
  let c = capture();
  await runStart(c.hooks, $s, headless);
  assert.deepEqual(s.sets, []);
  assert.ok(modLines(st, s.written).some((x) => x.component === 'error' && /settings could not be read/.test(x.message)));
  const w = fake({ env: DATA, files: WCFG });
  const $w ={ ...w.$, session: { ...w.$.session, usage: () => Promise.reject(new Error('no usage')) } };
  st = mod.resetForTest(() => 1_000_000);
  c = capture();
  await runStart(c.hooks, $w, headless);
  assert.deepEqual(setNames(w.sets), { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false', CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0', CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1' }, 'only the window waits on the window source');
  assert.ok(modLines(st, w.written).some((x) => x.component === 'error' && /window in force could not be read/.test(x.message)));
});

test('session.start: an engine `deny` is recorded and logged; the other switches still go in', async () => {
  const f = fake({ env: DATA, deny: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'held by the organization' } });
  const r = await start(f);
  assert.equal(f.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);
  assert.ok(r.life.some((x) => x.action === 'denied' && x.name === 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION' && /organization/.test(x.reason)));
  const applied = r.life.find((x) => x.action === 'applied');
  assert.equal(applied.switches.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);
  assert.equal(applied.switches.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'off');
  assert.equal(applied.switches.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, '0.5.0: STANDARD sets no window');
});

test('re-apply after /reload-plugins: a fresh load of the mod in the same process keeps its own values (no set, no respected-user-value), sets a lost one again, and is idempotent', async () => {
  const f = fake({ env: DATA, files: WCFG });
  await start(f, interactive, 1_000_000);
  const envAfterFirst = { ...f.env };
  // Reload: module state is gone; the process env and the data folder stay.
  const r2 = await start(f, interactive, 1_000_100);
  assert.deepEqual(r2.sets, [], 'nothing to set');
  assert.deepEqual(f.env, envAfterFirst);
  assert.equal(r2.life.filter((x) => x.action === 'respected-user-value').length, 0, 'own values are not taken for user values');
  const a2 = r2.life.find((x) => x.action === 'applied');
  assert.equal(a2.reload, true);
  assert.deepEqual(a2.kept, Object.keys(ALLW));
  assert.deepEqual(a2.switches, ALLW);
  // A third load after the engine dropped two of them.
  delete f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete f.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER;
  const r3 = await start(f, interactive, 1_000_200);
  assert.deepEqual(setNames(r3.sets), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000', CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' });
  assert.deepEqual(r3.life.find((x) => x.action === 'applied').reSet, ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER']);
  assert.deepEqual(f.env, envAfterFirst);
  // Repeated loads converge on the same environment.
  for (let i = 0; i < 3; i++) await start(f, interactive, 1_000_300 + i);
  assert.deepEqual(f.env, envAfterFirst);
});

test('reload after a policy change: the session keeps its start decisions (PLAN A4); profile off on reload applies nothing and forgets nothing', async () => {
  const f = fake({ env: DATA, files: { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'own-window', when: {}, set: { 'window.tokens': 333000 } }] }) } });
  await start(f, interactive);
  // The user switches the profile off, then reloads: no set, no unset, values stay for this session.
  f.written['/data/config.json'] = JSON.stringify({ version: 2, profile: 'off' });
  const off = await start(f, interactive, 1_000_100);
  assert.deepEqual(off.sets, []);
  assert.deepEqual({ ...f.env, USAGE_SAVER_DATA_DIR: undefined, HOME: undefined }, { ...ALLW, USAGE_SAVER_DATA_DIR: undefined, HOME: undefined });
  assert.match(off.life.find((x) => x.action === 'skip').reason, /profile off/);
  // Back on: still recognised as its own values.
  f.written['/data/config.json'] = JSON.stringify({ version: 2, profile: 'standard' });
  const on = await start(f, interactive, 1_000_200);
  assert.deepEqual(on.sets, []);
  assert.deepEqual(on.life.find((x) => x.action === 'applied').kept, Object.keys(ALLW));
  // A profile that would now ask for another window does not change it inside the session.
  f.written['/data/policy.json'] = JSON.stringify({ version: 1, rules: [{ id: 'w', when: {}, set: { 'window.tokens': 500000 } }] });
  const changed = await start(f, interactive, 1_000_300);
  assert.deepEqual(changed.sets, []);
  assert.equal(f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000');
});

test('first load with the profile off, then on and reloaded: the session start decided nothing, so nothing is set', async () => {
  const f = fake({ env: DATA, files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'off' }) } });
  await start(f, interactive);
  f.written['/data/config.json'] = JSON.stringify({ version: 2, profile: 'standard' });
  const r = await start(f, interactive, 1_000_100);
  assert.deepEqual(r.sets, []);
});

test('a heartbeat of another process (other pid) is not this process\'s memory: decisions are made fresh', async () => {
  const f = fake({ env: DATA, hookEnv: { CLAUDE_PID: '5' }, files: { '/data/state/mod-pid-5.json': JSON.stringify({ heartbeat: 1, pid: '6', session: 'sess-1', atMs: 1, switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '433000' } } }) } });
  const r = await start(f);
  assert.deepEqual(setNames(r.sets), ALL);
  assert.equal(r.life.find((x) => x.action === 'applied').reload, false);
});

test('main-session kind from session.start reaches the policy/cell event of the main loop', async () => {
  const f = fake({ env: DATA });
  const r = await start(f, interactive);
  const s = await runStep(r.hooks, f.$, Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }));
  assert.equal(s.sent[0].turnId, 't');
  const cell = modLines(r.st, f.written).find((x) => x.component === 'policy' && x.action === 'cell');
  assert.equal(cell.cell.kind, 'main-interactive');
});

// ---------------------------------------------------------------- the SessionStart heartbeat check

function checkCtx(base, env = {}, polls = 2) {
  return h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), ...env }, cfgDir: path.join(base, 'cfg'), home: base, modCheck: { polls, pollMs: 1 } });
}

test('mod-check: a fresh heartbeat of this process -> mod-alive with its switches; none -> mod-missing after the polls; output always {}', () => {
  const base = tmpDir('ms-life-');
  try {
    const data = path.join(base, 'data');
    const input = hookInput({ agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-9' });
    // Missing.
    let ctx = checkCtx(base, { CLAUDE_PID: '321' });
    let slept = 0;
    ctx.io.sleep = () => slept++;
    assert.deepEqual(h.runHook('mod-check', input, ctx), {});
    let ev = readEvents(data).filter((e) => e.component === 'lifecycle');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].action, 'mod-missing');
    assert.equal(slept, 2, 'polled');
    // Present (written by the mod of pid 321 after this hook started).
    const hb = { heartbeat: 1, pid: '321', session: 'sess-9', atMs: Date.now() + 50, pluginVersion: '0.2.1', engine: { version: '2.1.330' }, outcome: 'applied', reload: false, switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '433000', result: 'set' } } };
    write(path.join(data, 'state', 'mod-pid-321.json'), JSON.stringify(hb));
    ctx = checkCtx(base, { CLAUDE_PID: '321' });
    assert.deepEqual(h.runHook('mod-check', input, ctx), {});
    ev = readEvents(data).filter((e) => e.component === 'lifecycle');
    assert.equal(ev[1].action, 'mod-alive');
    assert.deepEqual(ev[1].switches, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' });
    assert.equal(ev[1].pidMatched, true);
    // Another process's heartbeat does not count.
    ctx = checkCtx(base, { CLAUDE_PID: '322' });
    h.runHook('mod-check', input, ctx);
    assert.equal(readEvents(data).filter((e) => e.component === 'lifecycle')[2].action, 'mod-missing');
    // Stale (older than this start) at startup does not count; after /clear the process file does.
    write(path.join(data, 'state', 'mod-pid-321.json'), JSON.stringify({ ...hb, atMs: Date.now() - 60_000 }));
    h.runHook('mod-check', input, checkCtx(base, { CLAUDE_PID: '321' }));
    assert.equal(readEvents(data).filter((e) => e.component === 'lifecycle')[3].action, 'mod-missing');
    h.runHook('mod-check', { ...input, source: 'clear', session_id: 'sess-10' }, checkCtx(base, { CLAUDE_PID: '321' }));
    assert.equal(readEvents(data).filter((e) => e.component === 'lifecycle')[4].action, 'mod-alive');
    // No CLAUDE_PID: the session file, fresh.
    write(path.join(data, 'state', 'sess-9', 'mod.json'), JSON.stringify({ ...hb, atMs: Date.now() + 50 }));
    h.runHook('mod-check', input, checkCtx(base, {}));
    assert.equal(readEvents(data).filter((e) => e.component === 'lifecycle')[5].action, 'mod-alive');
    // Plugin off: no check.
    h.runHook('mod-check', input, checkCtx(base, { USAGE_SAVER_PROFILE: 'off' }));
    assert.equal(readEvents(data).filter((e) => e.component === 'lifecycle').length, 6);
  } finally {
    rm(base);
  }
});

test('mod-check: the heartbeat the real mod writes is accepted by the hook (round trip on disk)', async () => {
  const base = tmpDir('ms-life-');
  try {
    const data = path.join(base, 'data');
    const f = fake({ env: { USAGE_SAVER_DATA_DIR: data, HOME: base }, hookEnv: { CLAUDE_PID: '555' }, existing: [data] });
    const hookStart = Date.now();
    await start(f, headless, hookStart + 10);
    for (const [p, t] of Object.entries(f.written)) if (p.includes('/state/')) write(p, t);
    h.runHook('mod-check', hookInput({ agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' }), checkCtx(base, { CLAUDE_PID: '555' }, 0));
    const ev = readEvents(data).find((e) => e.component === 'lifecycle');
    assert.equal(ev.action, 'mod-alive');
    assert.deepEqual(ev.switches, ALL);
  } finally {
    rm(base);
  }
});

test('mod-check as a process (hook.mjs): exit 0, prints {}, logs mod-alive when the heartbeat is there', () => {
  const base = tmpDir('ms-life-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'state', 'mod-pid-4321.json'), JSON.stringify({ heartbeat: 1, pid: '4321', session: 'sess-1', atMs: Date.now() + 5000, switches: {} }));
    const input = JSON.stringify(hookInput({ agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' }));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'mod-check'], { input, env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4321' }), encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '{}');
    assert.equal(readEvents(data).find((e) => e.component === 'lifecycle').action, 'mod-alive');
  } finally {
    rm(base);
  }
});

test('node-io sleep blocks for about the time asked, capped', () => {
  const t = Date.now();
  h.makeContext().io.sleep(30);
  assert.ok(Date.now() - t >= 25);
});
