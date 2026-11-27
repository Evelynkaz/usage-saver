// B8 reliability kit in the mod (hooks/mod.mjs): safe mode, the circuit breaker (per component, per session,
// persisted, expiring, surviving a reload), verify-on-first-use on a version the compat table does not list
// (switches, window, read, tool-defer, tool-remove, skill-listing, telemetry, rules and spill through the
// classic observers), and /usage-saver:doctor served without a shell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as compat from '../lib/compat.mjs';
import * as diet from '../lib/diet.mjs';
import * as profile from '../scripts/profile.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { bigMarkdown, ROOT } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, runTool, readResult, modLines, withOrigin, breakMethod } from './mod-fake.mjs';

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};
const DOC = bigMarkdown(30, 25);
// 0.5.0 (WP3): STANDARD and safe set no window; the window check and the safe window case need one, from the keep-window example overlay (a user's own rule).
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };
const LISTING = ['The following skills are available for use with the Skill tool:', '', `- alpha: ${'a'.repeat(300)}`, `- beta: ${'b'.repeat(300)}`, ''].join('\n');

let clockNow = 1_000_000;
function setup({ profileName = 'standard', version = '2.1.331', interactive = false, files = {}, env = {}, clock = 1_000_000 } = {}) {
  clockNow = clock;
  const st = mod.resetForTest(() => clockNow);
  const { hooks } = capture();
  const f = { '/w/GUIDE.md': DOC, '/w/OTHER.md': DOC, ...files };
  if (profileName) f['/data/config.json'] = profile.applyChange(null, profileName);
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...env }, files: f });
  if (version) fk.$.session = { ...fk.$.session, version: async () => ({ version, base: version }) };
  return { st, hooks, interactive, ...fk };
}
const describeAll = async (s) => {
  for (const [tool, deferred] of [['Agent', false], ['Skill', false], ['EnterWorktree', true], ['Read', false], ['Bash', false], ['ToolSearch', false]]) await s.hooks['tool.describe'](s.$, deepFreeze({ tool, description: 'x'.repeat(300), provider: ENGINE, ...(deferred ? { isDeferred: true } : {}) }), async () => (deferred ? { description: 'x', isDeferred: true } : { description: 'x' }));
};
const start = async (s) => {
  const r = await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: s.interactive }));
  // B6 review F2: the first render tells which tools the engine keeps in front (only those are removed).
  if (!s.interactive) await describeAll(s);
  return r;
};
const wholeRead = (file = '/w/GUIDE.md', agentId) => deepFreeze({ tool: 'Read', file_path: file, ...(agentId ? { agentId } : {}) });
const verdictFiles = (written, version) => Object.keys(written).filter((k) => k.startsWith(`/data/compat/${version}/`)).map((k) => k.split('/').pop()).sort();
const offer = (s, tool, agentId) => s.hooks['tool.offer'](s.$, deepFreeze({ tool, provider: ENGINE, agentId, subagentType: 'general-purpose' }), async () => ({ isOffered: true }));
const settle = () => new Promise((r) => setTimeout(r, 30));

test('safe profile in the mod: class A acts (switches, window, Read head + outline, telemetry), class B never (no deferral, no removal, listing kept, no TTL switch, governor off)', async () => {
  const s = setup({ profileName: 'safe', files: KEEP, interactive: true, env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', USAGE_SAVER_EFFORT: 'lean' }, version: '2.1.330' });
  await start(s);
  const set = Object.fromEntries(s.sets);
  assert.equal(set.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '433000', 'window (class A) set');
  assert.equal(set.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'off');
  assert.equal(set.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, 'false');
  assert.equal(set.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, undefined, 'the TTL switch (class B in safe: advice only) is not set even for teams + interactive');
  const d = await s.hooks['tool.describe'](s.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(2000), provider: ENGINE }), async () => ({ description: 'x' }));
  assert.equal(d.isDeferred, undefined, 'no deferral');
  await runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  for (const t of ['Agent', 'Skill', 'EnterWorktree']) assert.equal((await offer(s, t, 'ag1')).isOffered, true, `${t} kept`);
  const listing = { text: LISTING };
  assert.equal(await s.hooks['prompt.attachment'](s.$, deepFreeze({ type: 'skill_listing', text: LISTING, agentId: 'ag1' }), async () => listing), listing, 'listing by identity');
  const r = await runTool(s.hooks, s.$, wholeRead());
  assert.equal(r.sent[0].limit, 80, 'Read shaping (class A) still acts');
  const e = deepFreeze({ turnId: 't', index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 3, agentId: 'ag1' });
  const st = await runStep(s.hooks, s.$, e);
  assert.equal(st.sent[0], e, 'the governor opted in by USAGE_SAVER_EFFORT=lean stays off in safe mode: identical request');
});

test('circuit breaker: two failures of a class B component in one session switch it off for new agents (persisted, logged, a notice); running agents keep their answers; a reload still sees it; it expires', async () => {
  const s = setup({ profileName: 'strong', version: '2.1.330' });
  await start(s);
  // Agent 1: healthy, gets the keep-list removal.
  await runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  assert.equal((await offer(s, 'Skill', 'ag1')).isOffered, false, 'healthy: removed (not vacuous)');
  // Agents 2 and 3: the decision times out (every read hangs) -> two tool.offer failures.
  const hung = breakMethod(s.$, 'fs.read', 'hang');
  for (const id of ['ag2', 'ag3']) {
    await runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: `t-${id}`, subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: id, model: 'claude-haiku-5-5' });
    assert.equal((await s.hooks['tool.offer'](hung, deepFreeze({ tool: 'Skill', provider: ENGINE, agentId: id, subagentType: 'general-purpose' }), async () => ({ isOffered: true }))).isOffered, true, `${id}: timed out -> offered`);
  }
  await settle();
  const trip = s.written['/data/state/sess-1/breaker/tool-remove/tripped.json'];
  assert.ok(trip, 'the trip is persisted');
  assert.equal(JSON.parse(trip).errors, 2);
  assert.equal(Object.keys(s.written).filter((k) => k.startsWith('/data/state/sess-1/breaker/tool-remove/err-')).length, 2, 'one file per failure, codes only');
  for (const k of Object.keys(s.written).filter((x) => x.includes('/breaker/'))) assert.doesNotMatch(s.written[k], /\/data|\/w\/|chaos|message/, 'no path or message in a breaker record');
  assert.ok(Object.keys(s.written).some((k) => /^\/data\/notices\/\d+-tool-remove\.json$/.test(k)), 'a notice for the next session start');
  assert.equal(modLines(s.st, s.written).filter((x) => x.component === 'breaker' && x.action === 'tripped' && x.componentId === 'tool-remove').length, 1);
  // Agent 4, healthy engine: no removal (breaker); agent 1 keeps its answer.
  await runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: 't4', subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: 'ag4', model: 'claude-haiku-5-5' });
  assert.equal((await offer(s, 'Skill', 'ag4')).isOffered, true, 'off for a new agent');
  assert.equal((await offer(s, 'Skill', 'ag1')).isOffered, false, 'a running agent keeps what it started with');
  // A reload (fresh module state, same data folder): still off.
  const written = { ...s.written };
  const r = setup({ profileName: 'strong', version: '2.1.330', files: written, clock: 1_000_000 + 60_000 });
  await start(r);
  await runSpawn(r.hooks, r.$, deepFreeze({ tool_use_id: 't5', subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: 'ag5', model: 'claude-haiku-5-5' });
  assert.equal((await offer(r, 'Skill', 'ag5')).isOffered, true, 'after a reload the breaker still holds (read from the data folder)');
  // 25 hours later: expired, removal is back.
  const later = setup({ profileName: 'strong', version: '2.1.330', files: written, clock: 1_000_000 + 25 * 3600 * 1000 });
  await start(later);
  await runSpawn(later.hooks, later.$, deepFreeze({ tool_use_id: 't6', subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: 'ag6', model: 'claude-haiku-5-5' });
  assert.equal((await offer(later, 'Skill', 'ag6')).isOffered, false, 'expired breaker: the component acts again');
});

test('circuit breaker, class A (read): three failures in a session switch Read shaping off; the Write guard of a Read already limited stays', async () => {
  const s = setup({ version: '2.1.330' });
  await start(s);
  const first = await runTool(s.hooks, s.$, wholeRead('/w/GUIDE.md'));
  assert.equal(first.sent[0].limit, 80);
  const hung = breakMethod(s.$, 'fs.stat', 'hang');
  for (const f of ['/w/A.md', '/w/B.md', '/w/C.md']) await runTool(s.hooks, hung, wholeRead(f));
  await settle();
  assert.ok(s.written['/data/state/sess-1/breaker/read/tripped.json'], 'tripped after 3 (class A)');
  const after = await runTool(s.hooks, s.$, wholeRead('/w/OTHER.md'));
  assert.equal(after.sent[0].limit, undefined, 'a new Read runs as asked');
  // The Write guard still protects GUIDE.md, whose last Read was limited before the trip.
  const w = await s.hooks['tool.call'](s.$, deepFreeze({ tool: 'Write', file_path: '/w/GUIDE.md', content: 'x' }), withOrigin(async () => ({ ok: true })));
  assert.ok(w.deny, 'never lose information: the guard stays');
});

test('verify on first use on an unlisted version (2.1.331): verdicts written for window, read, telemetry; none on the reference version', async () => {
  // (B8 review F5: the switches read-back sees only the mod's own write: a match cannot tell, no verdict.)
  for (const [version, expect] of [
    ['2.1.331', ['read.verified.json', 'telemetry.verified.json', 'window.verified.json']],
    ['2.1.330', []],
  ]) {
    const s = setup({ version, files: KEEP });
    await start(s);
    await runTool(s.hooks, s.$, wholeRead());
    await runStep(s.hooks, s.$, deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 2 } });
    await settle();
    assert.deepEqual(verdictFiles(s.written, version), expect, version);
    if (expect.length) {
      const v = JSON.parse(s.written['/data/compat/2.1.331/read.verified.json']);
      assert.equal(v.check, 'head-lines');
      assert.equal(modLines(s.st, s.written).filter((x) => x.component === 'canary' && x.action === 'verified').length, 3);
    }
  }
});

test('a failed check of a class B (or tripping) component: off on that version and in the session; a class A one is marked not-effective and stays on', async () => {
  // read: the engine ignores `limit` (answers the whole file) -> read tripped on 2.1.331.
  const s = setup();
  await start(s);
  const r = await runTool(s.hooks, s.$, wholeRead(), (x) => readResult({ ...x, limit: undefined }, 1000));
  assert.match(r.returned.context.join('\n'), /was limited to lines 1-80/, 'the answer still says what happened');
  await settle();
  assert.ok(s.written['/data/compat/2.1.331/read.tripped.json']);
  assert.equal(JSON.parse(s.written['/data/compat/2.1.331/read.tripped.json']).check, 'head-lines');
  const next = await runTool(s.hooks, s.$, wholeRead('/w/OTHER.md'));
  assert.equal(next.sent[0].limit, undefined, 'tripped: the next Read runs as asked');
  // tool-defer: deferral without ToolSearch in the main pool. B8 review F1: a setting of that session
  // (--disallowedTools ToolSearch, a resume that ran without it, ...), harmless (the engine declares the
  // deferred tools in full): cannot tell, never a trip; the next session still defers.
  const d = setup({ interactive: true });
  await start(d);
  const dr = await d.hooks['tool.describe'](d.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
  assert.equal(dr.isDeferred, true, 'deferred first (unverified acts)');
  for (const t of ['Read', 'Bash']) await d.hooks['tool.offer'](d.$, deepFreeze({ tool: t, provider: ENGINE }), async () => ({ isOffered: true }));
  await runStep(d.hooks, d.$, deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.equal(verdictFiles(d.written, '2.1.331').filter((f) => f.startsWith('tool-defer.')).length, 0, 'ToolSearch missing: no verdict at all');
  assert.equal(d.written['/data/state/sess-1/breaker/tool-defer/tripped.json'], undefined, 'nor a session breaker');
  const fresh = setup({ interactive: true, files: { ...d.written } });
  await start(fresh);
  const dr3 = await fresh.hooks['tool.describe'](fresh.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
  assert.equal(dr3.isDeferred, true, 'the next session still defers');
  // ... with ToolSearch offered: verified.
  const ok = setup({ interactive: true });
  await start(ok);
  await ok.hooks['tool.describe'](ok.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
  for (const t of ['Read', 'ToolSearch']) await ok.hooks['tool.offer'](ok.$, deepFreeze({ tool: t, provider: ENGINE }), async () => ({ isOffered: true }));
  await runStep(ok.hooks, ok.$, deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.ok(ok.written['/data/compat/2.1.331/tool-defer.verified.json']);
  // tool-remove: a removed tool's call reaches tool.call -> tripped.
  const m = setup({ profileName: 'strong' });
  await start(m);
  await runSpawn(m.hooks, m.$, deepFreeze({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  assert.equal((await offer(m, 'Skill', 'ag1')).isOffered, false);
  await m.hooks['tool.call'](m.$, deepFreeze({ tool: 'Skill', agentId: 'ag1', skill: 'x' }), withOrigin(async () => ({ ok: true })));
  await settle();
  assert.ok(m.written['/data/compat/2.1.331/tool-remove.tripped.json'], 'removal not honoured: tripped');
  // window (class A): the breakdown reports another window -> not-effective, the component stays on.
  const w = setup({ files: KEEP });
  w.$.session = { ...w.$.session, usage: async () => ({ context: { window: 1000000, breakdown: { rawMaxTokens: 1000000, autocompactSource: 'model-default' } } }) };
  await start(w);
  await settle();
  assert.ok(w.written['/data/compat/2.1.331/window.not-effective.json'], 'reported');
  assert.equal(w.written['/data/compat/2.1.331/window.tripped.json'], undefined, 'class A: not switched off');
});

test('skill-listing invariant: a listing whose rewrite would lose a skill name goes as it is, and the trim is off for the session (no version trip)', async () => {
  const s = setup();
  await start(s);
  await runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  // A rewrite that loses a skill name (a parser bug; B6 review F4 fixed the known one, so a lossy rewriter is
  // put in through the test seam): the invariant catches it before the answer.
  const odd = ['The following skills are available for use with the Skill tool:', '', `- alpha: ${'a'.repeat(300)}`, `- beta: ${'b'.repeat(300)}`, `- gamma: ${'c'.repeat(300)}`, ''].join('\n');
  mod.listingRewriterForTest((text) => {
    const r = diet.skillNamesOnly(text);
    return r ? { ...r, text: r.text.replace('\n- beta', '') } : r;
  });
  const res = { text: odd };
  let out;
  try {
    out = await s.hooks['prompt.attachment'](s.$, deepFreeze({ type: 'skill_listing', text: odd, agentId: 'ag1' }), async () => res);
  } finally {
    mod.listingRewriterForTest(null);
  }
  assert.equal(out, res, 'unchanged');
  assert.equal(diet.listingKeepsNames(odd, diet.skillNamesOnly(odd).text.replace('\n- beta', '')), false, 'the invariant is what caught it');
  assert.equal(diet.listingKeepsNames(odd, diet.skillNamesOnly(odd).text), true, 'the real rewrite keeps every name');
  await settle();
  assert.ok(s.written['/data/state/sess-1/breaker/skill-listing/tripped.json'], 'session breaker at once (invariant)');
  assert.equal(s.written['/data/compat/2.1.331/skill-listing.tripped.json'], undefined, 'a content problem, not the engine version');
  await runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: 't2', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false }), { agentId: 'ag2', model: 'claude-haiku-5-5' });
  const res2 = { text: LISTING };
  assert.equal(await s.hooks['prompt.attachment'](s.$, deepFreeze({ type: 'skill_listing', text: LISTING, agentId: 'ag2' }), async () => res2), res2, 'a new agent gets the full listing');
});

test('classic observers: the folded hook answer passes by identity; the rules mark or the plugin view in it verifies rules and spill; a fresh marker without the mark is not-effective', async () => {
  const s = setup();
  await start(s);
  const e = deepFreeze({ session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'startup' });
  const folded = deepFreeze({ additionalContext: ["Notes from the usage-saver plugin. They remove waste."] });
  const got = await s.hooks['classic.SessionStart'](s.$, e, async (x) => {
    assert.equal(x, e);
    return folded;
  });
  assert.equal(got, folded);
  const pe = deepFreeze({ session_id: 'sess-1', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: { stdout: 'x' } });
  const pres = deepFreeze({ updatedToolOutput: { stdout: '[usage-saver] This output had 9,000 characters' } });
  assert.equal(await s.hooks['classic.PostToolUse'](s.$, pe, async () => pres), pres);
  const other = deepFreeze({});
  assert.equal(await s.hooks['classic.PostToolUse'](s.$, { ...pe, tool_name: 'Read' }, async () => other), other);
  await settle();
  assert.ok(s.written['/data/compat/2.1.331/rules.verified.json']);
  assert.ok(s.written['/data/compat/2.1.331/spill.verified.json']);
  // The hook wrote a fresh once marker (it sent a built-in text) but the engine's folded answer lacks it.
  // B8 review F4: an answer with no hook context at all (as a guarded install shows a user's mod) cannot
  // tell; one holding other hooks' context but not ours is the failure.
  const g = setup();
  await start(g);
  const ge = deepFreeze({ session_id: 'sess-1', agent_id: 'ag8', hook_event_name: 'SubagentStart', agent_type: 'general-purpose' });
  await g.hooks['classic.SubagentStart'](g.$, ge, async () => {
    g.written['/data/state/sess-1/ag8/inject-once.json'] = JSON.stringify({ at: clockNow, source: 'builtin-lite' });
    return {};
  });
  await settle();
  assert.equal(verdictFiles(g.written, '2.1.331').filter((f) => f.startsWith('rules.')).length, 0, 'no hook context at all: cannot tell');
  const n = setup();
  await start(n);
  const se = deepFreeze({ session_id: 'sess-1', agent_id: 'ag9', hook_event_name: 'SubagentStart', agent_type: 'general-purpose' });
  await n.hooks['classic.SubagentStart'](n.$, se, async () => {
    n.written['/data/state/sess-1/ag9/inject-once.json'] = JSON.stringify({ at: clockNow, source: 'builtin-lite' });
    return { additionalContext: ["another plugin's text"] };
  });
  await settle();
  assert.ok(n.written['/data/compat/2.1.331/rules.not-effective.json'], 'reported, not tripped (class A)');
  // A failing next propagates as the engine's own failure: the observer never calls next twice.
  let calls = 0;
  await assert.rejects(n.hooks['classic.PostToolUse'](n.$, pe, async () => {
    calls++;
    throw new Error('engine failure');
  }));
  assert.equal(calls, 1);
});

test('/usage-saver:doctor is served by the mod: no shell, the arguments verbatim on stdin, session id and engine version passed, no markdown, no model call', async () => {
  const s = setup();
  await start(s);
  const runs = [];
  s.$.process.run = async (argv, init) => (runs.push({ argv, init }), { stdout: 'doctor: GREEN\n', stderr: '', exitCode: 0 });
  const args = 'reset read\n$(touch /tmp/x) `id`';
  let nextCalled = 0;
  const r = await s.hooks['command.run'](s.$, Object.freeze({ command: 'usage-saver:doctor', args }), async () => (nextCalled++, { text: 'markdown ran' }));
  assert.equal(nextCalled, 0);
  assert.deepEqual(r, { text: 'doctor: GREEN', isTextDisplayOnly: true, exitCode: 0 });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].argv[0], 'node');
  assert.match(runs[0].argv[1], /scripts\/doctor\.mjs$/);
  assert.deepEqual(runs[0].argv.slice(2), ['--current-session', 'sess-1', '--engine-version', '2.1.331', '--served', '--args-stdin']);
  assert.equal(runs[0].init.stdin, args, 'stdin byte-identical');
  s.$.process.run = async () => {
    throw new Error('spawn failed');
  };
  const bad = await s.hooks['command.run'](s.$, { command: 'usage-saver:doctor', args: '' }, async () => ({ text: 'markdown ran' }));
  assert.match(bad.text, /could not run/);
  assert.equal(bad.exitCode, 1);
});
