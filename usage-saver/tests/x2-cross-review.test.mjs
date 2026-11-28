// Cross-review round X2: the status-line texts (P4), the line a settled hint leaves (P5), and the items below it. The mod runs on
// the fake engine of the mod tests; the clock is injected, nothing races real time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as H from '../lib/hints.mjs';
import * as lc from '../lib/lifecycle.mjs';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as ck from '../lib/compact.mjs';
import * as core from '../lib/core.mjs';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir, rm, isolatedEnv, bigMarkdown } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, modLines, apiFor, runTool, readResult } from './mod-fake.mjs';
import * as tel from '../lib/telemetry.mjs';
import { LOW, setup, start, request, submit, compactManual, shownLines, hintEvents, T0, settle, INTERACTIVE } from './wp7-hints-kit.mjs';

const ABOVE = [99000, 120000, 125000];

// ---------------------------------------------------------------- Y2: no re-set above the step when the model did not change

test('Y2 the re-set after a model change: only when the guard wants it, or the guard chose the earlier value and the model really changed', () => {
  const W = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
  const prior = (model) => ({ session: 's1', model, switches: { [W]: { action: 'set', value: '125000', result: 'set', rule: 'window.stepGuard' } } });
  const run = (pr, model, value = '333000', rule = 'strong:r10-window') => lc.decideSwitches({ desired: [{ name: W, value, rule }], env: { [W]: '125000' }, settings: {}, prior: pr, sessionId: 's2', model }).find((x) => x.name === W);
  // the model did not change (the guard cannot see its window now: the wanted value fell back to the large window): kept
  assert.equal(run(prior('claude-haiku-5-5'), 'claude-haiku-5-5').action, 'kept');
  assert.equal(run(prior('claude-haiku-5-5'), 'us.anthropic.claude-haiku-5-5-v1:0').action, 'kept', 'the same model spelled another way');
  // a model on either side unknown: not a change
  assert.equal(run(prior(null), 'claude-opus-5-5').action, 'kept');
  assert.equal(run(prior('claude-haiku-5-5'), null).action, 'kept');
  // the model really changed: re-set, with the note
  const c = run(prior('claude-haiku-5-5'), 'claude-opus-5-5');
  assert.deepEqual([c.action, c.value, c.note], ['re-set', '333000', 'the model changed: the window is set for the new model']);
  // the guard wants a value now: re-set whatever the model says
  const large = { session: 's1', model: 'claude-haiku-5-5', switches: { [W]: { action: 'set', value: '333000', result: 'set', rule: 'strong:r10-window' } } };
  const d = lc.decideSwitches({ desired: [{ name: W, value: '125000', rule: 'window.stepGuard' }], env: { [W]: '333000' }, settings: {}, prior: large, sessionId: 's2', model: 'claude-haiku-5-5' }).find((x) => x.name === W);
  assert.equal(d.action, 're-set');
});

// ---------------------------------------------------------------- F13, F14: the hold-back of a subagent's compaction

const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };
const STRONG = { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) };
const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };

function history(n = 16, size = 6000) {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}

// a main Haiku session (headless) and one subagent loop `fa` of `model` whose last request was `ctx` tokens; the agent's model window is `mw`
async function holdSetup({ files, model, ctx, mw = 1000000, ctxWindow }) {
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { ...DATA }, files, model: 'claude-haiku-5-5', agents: [{ id: 'fa', contextWindowSize: mw }], ...(ctxWindow ? { ctxWindow } : {}) });
  const { hooks } = capture();
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: null, isInteractive: false }));
  await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'fa', model });
  await runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: 0, agentId: 'fa', model, effort: 'high', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0 } });
  return { st, hooks, f };
}
async function autoCompact(s) {
  const sent = [];
  const e = Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history() });
  apiFor(s.f.$, e);
  const returned = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), { messages: [], tokensBefore: 1, tokensAfter: 1 }));
  return { e, sent, returned };
}
const lowLines = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && /compaction point/.test(x.source || ''));

test('F13 a loop that compacts at half the process window is not held back, and the plugin says once per agent type that a lower window is in force (no value)', async () => {
  const s = await holdSetup({ files: KEEP, model: 'claude-fable-5-2', ctx: 150000 });
  assert.equal(s.f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000');
  const r = await autoCompact(s);
  assert.equal(r.sent[0], r.e, 'passed on to the engine: not held back');
  const l = lowLines(s);
  assert.equal(l.length, 1);
  assert.equal(l[0].name, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  assert.equal(l[0].value, null);
  assert.equal(JSON.stringify(l[0]).includes('150000'), false);
  await autoCompact(s);
  assert.equal(lowLines(s).length, 1, 'once per agent type');
});

test('F13 a loop that compacts at the process firing point is held back as today; one with no known size is not judged', async () => {
  const s = await holdSetup({ files: KEEP, model: 'claude-fable-5-2', ctx: 300000 });
  const r = await autoCompact(s);
  assert.equal(r.sent.length, 0);
  assert.match(r.returned.skip, /own window \(433000\)/);
  assert.equal(lowLines(s).length, 0);
  assert.deepEqual(ck.windowSkip({ trigger: 'auto', kind: 'subagent', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 60000, modelWindow: 1000000, sizeSure: false }), { skip: true, reason: 'agent-window', firing: 400000 }, 'as today where the size is not sure');
  assert.equal(ck.windowSkip({ trigger: 'auto', kind: 'subagent', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 60000, modelWindow: 1000000 }).reason, 'below-floor-firing');
});

test('F13 a loop on a 200K-window model is judged against its own window: at its firing point it passes, as today', async () => {
  const s = await holdSetup({ files: KEEP, model: 'claude-fable-5-2', ctx: 165000, mw: 200000 });
  const r = await autoCompact(s);
  assert.equal(r.sent[0], r.e);
  assert.equal(lowLines(s).length, 0, 'not below its own firing point');
});

test('F14 STRONG: a subagent on a stepped model is not held back above its guard value; a model with no step is held as today', async () => {
  const stepped = await holdSetup({ files: { ...STRONG }, model: 'claude-haiku-5-5', ctx: 110000, ctxWindow: 200000 });
  assert.equal(stepped.f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '125000', 'the main cell is guarded');
  const a = await autoCompact(stepped);
  assert.equal(a.sent[0], a.e, 'its target is the guard value, which is not above the process window: no hold-back');
  const plain = await holdSetup({ files: { ...STRONG }, model: 'claude-opus-5-5', ctx: 110000, ctxWindow: 200000 });
  assert.equal(plain.f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '125000');
  const b = await autoCompact(plain);
  assert.equal(b.sent.length, 0, 'a model with no step keeps its cell window as the target');
  assert.match(b.returned.skip, /own window/);
});

// ---------------------------------------------------------------- Y1, Y4, Y5: the reducers

test('Y1 reduceModelId: an ARN, a projects path, <id>/latest, a plain id; no family name is consulted', () => {
  assert.equal(core.reduceModelId('arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-x-1-v1:0'), 'us.anthropic.claude-x-1-v1:0');
  assert.equal(core.reduceModelId('projects/my-proj-42/locations/eu/models/model-7'), 'model-7');
  assert.equal(core.reduceModelId('projects/my-proj-42/locations/eu/publishers/anthropic/models/latest'), 'models/latest');
  assert.equal(core.reduceModelId('claude-x-1/latest'), 'claude-x-1/latest');
  assert.equal(core.reduceModelId('team-account-9/some-model/default'), 'some-model/default');
  assert.equal(core.reduceModelId('claude-x-1'), 'claude-x-1');
  assert.equal(core.reduceModelId('v/' + 'a'.repeat(200), 20).length, 20);
  assert.equal(core.reduceModelId(''), null);
  assert.equal(core.reduceModelId(5), null);
});

test('Y4 scrubPaths: a path in an error text becomes its base name; text with no path is unchanged', () => {
  assert.equal(core.scrubPaths("ENOENT: no such file or directory, open '/home/ann/.claude/state/x.json'"), "ENOENT: no such file or directory, open 'x.json'");
  assert.equal(core.scrubPaths('EACCES: permission denied, mkdir "/var/lib/data/sub"'), 'EACCES: permission denied, mkdir "sub"');
  assert.equal(core.scrubPaths('cannot read C:\\Users\\ann\\data\\a.json now'), 'cannot read a.json now');
  assert.equal(core.scrubPaths('bad file ~/notes/n.txt here'), 'bad file n.txt here');
  assert.equal(core.scrubPaths('Unexpected token } in JSON at position 5'), 'Unexpected token } in JSON at position 5');
  assert.equal(core.scrubPaths('the ratio is 3/4 today'), 'the ratio is 3/4 today');
  assert.equal(core.scrubPaths(null), '');
});

test('Y5 telemetry modelStr: any id with a slash is reduced; a plain id and a bad value are as before', () => {
  assert.equal(tel.modelStr('projects/acct-123/locations/x/models/model-7'), 'model-7');
  assert.equal(tel.modelStr('arn:aws:bedrock:us-east-1:123456789012:inference-profile/ip-9'), 'ip-9');
  assert.equal(tel.modelStr('claude-x-1/latest'), 'claude-x-1/latest');
  assert.equal(tel.modelStr('claude-x-1'), 'claude-x-1');
  assert.equal(tel.modelStr('bad id!'), null);
  assert.equal(tel.modelStr(7), null);
});

// ---------------------------------------------------------------- P4: the texts carry the figure and the action first

test('P4 the price-step line: the first 80 characters hold the figure and the action; no name of the plugin\'s own', () => {
  for (const [usd, shown] of [[0.42, '$0.42'], [12.345, '$12.35'], [0.6, '$0.60']]) {
    const t = H.priceStepText({ modelId: 'claude-haiku-5-5', step: { lo: 100000, factor: 5 }, figureUsd: usd });
    const head = t.slice(0, 80);
    assert.ok(head.includes(shown), head);
    assert.ok(head.includes('/compact'), head);
    assert.ok(head.includes('estimate'), 'an estimate is called an estimate: ' + head);
    assert.equal(/usage-saver/i.test(t), false, t);
  }
  // a long id does not push the figure or the action out of the first 80 characters
  const long = H.priceStepText({ modelId: 'x'.repeat(80), step: { lo: 100000, factor: 5 }, figureUsd: 1.5 });
  assert.ok(long.slice(0, 80).includes('$1.50') && long.slice(0, 80).includes('/compact'));
});

test('P4 the cold-return line: the cost of continuing and the cheaper choice in the first 80 characters; both choices still say what they do; no doubled name', () => {
  const base = { modelId: 'claude-haiku-5-5', ctx: 200000, continueUsd: 0.2, compactUsd: 0.1390875, clearUsd: 0.016 };
  const t = H.coldReturnText(base);
  const head = t.slice(0, 80);
  assert.ok(head.includes('about $0.20'), head);
  assert.ok(head.includes('(estimates)'), head);
  assert.ok(head.includes('/compact'), head);
  assert.equal(/usage-saver/i.test(t), false, t);
  assert.match(t, /Same task: \/compact first \(a summary replaces the conversation\)\. New task: \/clear, about \$0\.02\./);
  // a dearer figure keeps the head within the same limit
  const big = H.coldReturnText({ ...base, ctx: 900000, continueUsd: 12.5, compactUsd: 6.25 });
  assert.ok(big.slice(0, 80).includes('about $12.50') && big.slice(0, 80).includes('/compact'), big.slice(0, 80));
});

// ---------------------------------------------------------------- P5: a settled hint leaves the status line at once

test('P5 a followed /compact clears the price-step line from the status line', async () => {
  const s = setup({ config: { hints: { enabled: true, minUsd: 0.01 } } });
  await start(s);
  for (const p of ABOVE) await request(s, { prompt: p });
  assert.equal(shownLines(s).length, 1, 'the line was shown');
  assert.equal(s.f.statuses.length, 1, 'and nothing cleared it yet');
  await compactManual(s);
  assert.equal(hintEvents(s, 'followed').length, 1);
  assert.equal(s.f.statuses.length, 2, 'the line was cleared');
  assert.equal(s.f.statuses[1], undefined);
});

test('P5 an ignored price-step line is cleared when the third request settles it', async () => {
  const s = setup({ config: { hints: { enabled: true, minUsd: 0.01 } } });
  await start(s);
  for (const p of ABOVE) await request(s, { prompt: p });
  assert.equal(shownLines(s).length, 1);
  for (let i = 0; i < 4 && hintEvents(s, 'ignored').length === 0; i += 1) {
    await submit(s);
    await request(s, { prompt: 130000 });
  }
  assert.equal(hintEvents(s, 'ignored').length, 1);
  assert.equal(s.f.statuses[s.f.statuses.length - 1], undefined, 'the line was cleared');
});

// ---------------------------------------------------------------- F6: the older load of the module stands down

const HOUR = 3600000;
const MIN = 60000;
const SMALLCFG = { hints: { minUsd: 0.005 } };
const usage1h = (ctx) => ({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 });
async function turn1(s, ctx) {
  const id = `t${s.T.now}`;
  await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: id }), async () => ({ turnId: id }));
  await request(s, { prompt: ctx, usage: usage1h(ctx) });
  await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: id, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
  await settle();
}
// A second load of the module (a `/reload-plugins`): its own instance and state over the SAME fake engine and clock; its
// session start writes this process's heartbeat with its own load id.
let loadNo = 0;
async function secondLoad(s) {
  const mod2 = await import(`../hooks/mod.mjs?second-load-${++loadNo}`);
  const hooks2 = {};
  mod2.register((event, hook) => ((hooks2[event] = hook), { catch: () => {} }));
  mod2.resetForTest(() => s.T.now);
  await runStart(hooks2, s.f.$, INTERACTIVE);
  return { mod2, hooks2 };
}
// the pings one load of the module logged (its own event file; a second load logs to a file of its own)
const pingsOf = (s, loadId) => String(s.f.written[`/data/events-mod-${loadId}-0.jsonl`] || '').split('\n').filter((l) => /"component":"keepalive","action":"ping"/.test(l)).length;
const RATE = [{ kind: 'five_hour', percentUsed: 12 }];

test('F6 keep-alive ping: the older load stands down after a reload; a single load pings as before', async () => {
  const mk = () => setup({ config: SMALLCFG, manualTimers: true, rateLimits: RATE });
  const one = mk();
  await start(one);
  await turn1(one, 150000);
  one.T.now = T0 + 54 * MIN;
  assert.ok(await one.f.fire((x) => x.ms > 30000 && x.ms !== HOUR + 60001), 'a timer was armed');
  await settle();
  assert.equal(pingsOf(one, one.st.loadId), 1, 'a single load pings');
  const two = mk();
  await start(two);
  await turn1(two, 150000);
  const older = two.f.liveTimers().filter((x) => x.ms > 30000 && x.ms !== HOUR + 60001);
  assert.equal(older.length, 1, 'the older load armed its ping');
  const olderLoad = two.st.loadId;
  await secondLoad(two);
  two.T.now = T0 + 54 * MIN;
  older[0].fired = true; // the older load's own timer (the new load may have armed timers of its own)
  await older[0].fn();
  await settle();
  assert.notEqual(JSON.parse(two.f.written['/data/state/mod-pid-4242.json']).loadId, olderLoad, 'the heartbeat names the new load');
  assert.equal(pingsOf(two, olderLoad), 0, 'the older load did not ping');
});

test('F6 cold-return line: the older load shows nothing after a reload; a single load shows it as before', async () => {
  const mk = () => setup({ config: SMALLCFG, manualTimers: true, rateLimits: RATE });
  const coldLines = (s) => shownLines(s).filter((t) => /^Cache expired: next message/.test(t));
  let mine = null;
  const fireLine = async (s) => {
    s.T.now = T0 + MIN + HOUR + 60001;
    mine.fired = true;
    await mine.fn();
    await settle();
  };
  const run = async (s) => {
    await start(s);
    await turn1(s, 80000);
    s.T.now = T0 + MIN;
    await turn1(s, 200000);
    mine = s.f.liveTimers().find((x) => x.ms === HOUR + 60001);
    assert.ok(mine, 'the line\'s timer is armed');
  };
  const one = mk();
  await run(one);
  await fireLine(one);
  assert.equal(coldLines(one).length, 1, 'a single load shows the line');
  const two = mk();
  await run(two);
  await secondLoad(two);
  await fireLine(two);
  assert.equal(coldLines(two).length, 0, 'the older load shows no line');
});

test('F6 cold cut timed restore: the older load does not put the window back after a reload; a single load does', async () => {
  const STRONG_NG = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 }, window: { stepGuard: 'off' } });
  const sets = (s) => s.f.sets.filter(([n]) => n === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').map(([, v]) => v);
  const prep = async () => {
    const s = setup({ files: { '/data/config.json': STRONG_NG }, manualTimers: true, rateLimits: RATE, model: 'claude-haiku-5-5' });
    await start(s);
    await turn1(s, 130000);
    s.T.now = T0 + 2 * HOUR;
    await submit(s, 'continue');
    await settle();
    return s;
  };
  const lowered = (s) => sets(s).length >= 2 && sets(s).at(-1) !== sets(s)[0];
  const one = await prep();
  assert.ok(lowered(one), 'the window was lowered for a moment');
  const t1 = one.f.liveTimers().find((x) => x.ms === 30000);
  assert.ok(t1, 'the restore timer is armed');
  t1.fired = true;
  await t1.fn();
  assert.equal(sets(one).at(-1), sets(one)[0], 'a single load puts it back');
  const two = await prep();
  const t2 = two.f.liveTimers().find((x) => x.ms === 30000);
  await secondLoad(two); // (the new load's own start puts the window back itself)
  const before = sets(two).length;
  t2.fired = true;
  await t2.fn();
  assert.equal(sets(two).length, before, 'the older load set nothing');
});

// ---------------------------------------------------------------- Y6: the agent-teams variable read as Claude Code reads it, in every place that reads it

const TEAMS_ON = ['1', 'true', 'TRUE', 'yes', 'Yes', ' on ', 'ON'];
const TEAMS_OFF = ['0', 'false', 'no', 'off', '', '2'];

test('Y6 profile show: "the config now asks for" follows the agent-teams variable as Claude Code reads it (yes and on count, no and 0 do not)', () => {
  const ASKS = /the config now asks for: [^\n]*CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h/;
  const show = (value) => {
    const base = tmpDir('ms-x2-y6-');
    try {
      const data = path.join(base, 'data');
      fs.mkdirSync(data, { recursive: true });
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, 'show'], { encoding: 'utf8', cwd: base, env: isolatedEnv(base, { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: value }), timeout: 30000 });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    } finally {
      rm(base);
    }
  };
  for (const v of TEAMS_ON) assert.match(show(v), ASKS, JSON.stringify(v));
  for (const v of TEAMS_OFF) assert.doesNotMatch(show(v), ASKS, JSON.stringify(v));
});

test('Y6 the per-request cell of a Read: a rule that asks for agent teams applies for yes and on, not for no', async () => {
  // 150 lines (under the 400-line limit) of 30,000 characters: shaped by the default minChars (24,000) only
  const LONGLINES = Array.from({ length: 150 }, (_, i) => (i % 10 === 0 ? `## Section ${i}` : 'x'.repeat(250))).join('\n');
  const OVERLAY = JSON.stringify({ version: 1, rules: [{ id: 'x2-teams-read', when: { teams: true }, set: { 'shape.read.minChars': 100000000 }, grade: 'D', basis: 'test' }] });
  const shaped = async (value) => {
    mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: value }, files: { '/w/docs/BIG.md': LONGLINES, '/data/policy.json': OVERLAY } });
    await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
    const e = Object.freeze({ tool: 'Read', file_path: '/w/docs/BIG.md', tool_use_id: 'u1' });
    const r = await runTool(hooks, f.$, e, readResult);
    return r.sent[0] !== e;
  };
  assert.equal(await shaped('0'), true, 'no teams: the Read is shaped as usual');
  for (const v of ['1', 'yes', 'on', 'TRUE']) assert.equal(await shaped(v), false, `${v}: the teams rule keeps the whole file`);
  assert.equal(await shaped('no'), true);
});

// ---------------------------------------------------------------- F9: one answer to "is the window the plugin's own", one environment read per check

test('F9 auto compaction switched off by the user: no hold-back (the plugin\'s own window is not what compacts); with it on the same loop is held back', async () => {
  const held = await holdSetup({ files: KEEP, model: 'claude-fable-5-2', ctx: 300000 });
  const a = await autoCompact(held);
  assert.equal(a.sent.length, 0, 'held back as before');
  for (const name of ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']) {
    const off = await holdSetup({ files: KEEP, model: 'claude-fable-5-2', ctx: 300000 });
    off.f.env[name] = '1';
    const r = await autoCompact(off);
    assert.equal(r.sent[0], r.e, `${name}: passed on, not held back`);
  }
});

test('F9 one auto compaction check reads each of the window, percent-override and auto-compaction-off variables once', async () => {
  for (const [files, model, ctx] of [[KEEP, 'claude-fable-5-2', 300000], [KEEP, 'claude-fable-5-2', 150000], [STRONG, 'claude-opus-5-5', 110000]]) {
    const s = await holdSetup({ files, model, ctx, ...(files === STRONG ? { ctxWindow: 200000 } : {}) });
    const seen = {};
    const real = s.f.$.env.get;
    s.f.$.env.get = (n) => ((seen[n] = (seen[n] || 0) + 1), real(n));
    await autoCompact(s);
    for (const n of ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']) assert.equal(seen[n], 1, `${model} ${ctx} ${n}`);
  }
  // the main loop's check, which goes on to plan the stubs (the later reads of the same variables)
  const st = mod.resetForTest(() => 1_000_000);
  const stub = fake({ env: { ...DATA }, files: { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }) }, model: 'claude-haiku-5-5' });
  const { hooks } = capture();
  await runStart(hooks, stub.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, stub.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } });
  const seen = {};
  const real = stub.$.env.get;
  stub.$.env.get = (n) => ((seen[n] = (seen[n] || 0) + 1), real(n));
  const e = Object.freeze({ trigger: 'auto', messages: history(30, 30000) });
  apiFor(stub.$, e);
  const sent = [];
  await hooks['session.compact'](stub.$, e, async (x) => (sent.push(x), { messages: [], tokensBefore: 1, tokensAfter: 1 }));
  assert.equal(sent.length, 0, 'the stub answer went (the later reads of the same variables were reached)');
  assert.ok(modLines(st, stub.written).some((x) => x.component === 'compaction' && x.action === 'stub'), 'a stub was made');
  for (const n of ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']) assert.equal(seen[n], 1, `stub path ${n}`);
});

// ---------------------------------------------------------------- F7: the agent definition's own cacheTtl

test('F7 frontmatterCacheTtl: the nested experimental block; a malformed block or another place gives none', () => {
  const fm = (body) => `---\nname: a\n${body}\n---\nbody`;
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  cacheTtl: 1h')), '1h');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  other: 1\n  cacheTtl: "5m" # note\nmodel: x')), '5m');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\r\n  cacheTtl: 1h')), '1h');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  cacheTtl: 1h\nmodel: x')), '1h', 'the block ends at the next top-level key');
  assert.equal(core.frontmatterCacheTtl(fm('cacheTtl: 1h')), null, 'a top-level key is not the nested one');
  assert.equal(core.frontmatterCacheTtl(fm('model: x\nexperimental:\nmodel: y\n  cacheTtl: 1h')), null, 'an empty block, then an indented key of another');
  assert.equal(core.frontmatterCacheTtl(fm('experimental: cacheTtl')), null, 'a scalar, not a block');
  assert.equal(core.frontmatterCacheTtl(fm('experimental: [cacheTtl, 1h]')), null);
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  cacheTtl:')), null, 'no value');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n\tcacheTtl: 1h')), null, 'a tab is not an indent');
  assert.equal(core.frontmatterCacheTtl('experimental:\n  cacheTtl: 1h'), null, 'no frontmatter');
  assert.equal(core.frontmatterCacheTtl(null), null);
});

async function ttlSpawn({ ttlMain, defs = {}, env = {}, types = ['rev'], repeat = 1 }) {
  const st = mod.resetForTest(() => 1_000_000);
  const files = { ...(ttlMain ? { '/data/config.json': JSON.stringify({ version: 2, ttl: { main: ttlMain } }) } : {}) };
  for (const [t, text] of Object.entries(defs)) files[`/work/.claude/agents/${t}.md`] = text;
  const f = fake({ env: { ...DATA, CLAUDE_PROJECT_DIR: '/work', ...env }, files, model: 'claude-haiku-5-5' });
  const { hooks } = capture();
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: null, isInteractive: false }));
  for (let i = 0; i < repeat; i++) for (const t of types) await runSpawn(hooks, f.$, Object.freeze({ subagentType: t, prompt: 'p', description: 'd' }), { agentId: `a${t}${i}`, model: 'claude-haiku-5-5' });
  return { st, f };
}
const ttlLines = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'lifecycle' && x.action === 'not-applied' && x.name === 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL' && /definition/.test(x.reason || ''));
const OWNTTL = '---\nname: rev\nexperimental:\n  cacheTtl: 5m\n---\nbody';

test('F7 the plugin\'s subagent lifetime beats an agent definition\'s own cacheTtl: one not-applied line per agent type, no value', async () => {
  const s = await ttlSpawn({ ttlMain: '1h', defs: { rev: OWNTTL, other: OWNTTL.replace('rev', 'other') }, types: ['rev', 'other'], repeat: 2 });
  assert.equal(s.f.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, '1h', 'the plugin set it');
  const l = ttlLines(s);
  assert.equal(l.length, 2, 'once per agent type, however many spawns');
  assert.equal(l[0].knob, 'ttl.session');
  assert.match(l[0].reason, /cacheTtl/);
  const j = JSON.stringify(l);
  assert.equal(/5m|1h/.test(j.replace(/CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL/g, '')), false, 'never a value');
});

test('F7 no line when the plugin set no lifetime, when the definition has none, or when the user\'s variable is the one in force', async () => {
  assert.equal(ttlLines(await ttlSpawn({ ttlMain: null, defs: { rev: OWNTTL } })).length, 0, 'the plugin set nothing');
  assert.equal(ttlLines(await ttlSpawn({ ttlMain: '1h', defs: { rev: '---\nname: rev\nmodel: x\n---\nb' } })).length, 0, 'no own lifetime');
  const u = await ttlSpawn({ ttlMain: '1h', defs: { rev: OWNTTL }, env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' } });
  assert.equal(ttlLines(u).length, 0, 'a user value is respected: the plugin\'s variable is not in force');
});
