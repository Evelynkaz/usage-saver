// B6 review fixes F1-F11 (refs from .snapshots/b6; located by content). Each blocker (F1-F3) was also
// mutation-checked: the fix reverted -> its test here fails (B6 review fixes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as diet from '../lib/diet.mjs';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import * as profile from '../scripts/profile.mjs';
import * as stats from '../scripts/stats.mjs';
import { DEFAULTS, tmpDir, rm, write, bigOutput, hookInput, bigMarkdown } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runTool, readResult, withOrigin } from './mod-fake.mjs';

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const freeze = (o) => Object.freeze(o);
const SRC = (c) => core.isSourceViewCommand(c, ['src', 'src-latest'], 'posix');

test('F1 (blocker): a newline or a lone & ends a command: every line of a multi-line Bash call is classified (source views never trimmed); the quoted -c pass stays', () => {
  for (const c of ['cd repo\ngrep -rn memcpy .', 'cd /tmp\ncat main.c', 'ls\nsed -n 1,400p lib/x.ts', 'make\n  cat parse.c', 'sleep 1 & cat x.rs', "sh -c 'ls; cat main.c'", 'echo start\r\ncat a.go']) assert.equal(SRC(c), true, JSON.stringify(c));
  for (const c of ['make test\nmake lint', 'ls -la\ndu -sh .', 'echo a & echo b', 'make 2>&1 | tail -50']) assert.equal(SRC(c), false, JSON.stringify(c));
  // Through the real hook: the multi-line source view passes whole, a plain multi-line build still spills.
  const base = tmpDir('ms-b6f1-');
  try {
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data') }, cfgDir: path.join(base, 'cfg'), home: base });
    const out = bigOutput(600);
    const call = (command) => h.runHook('post-bash', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_${command.length}`, tool_input: { command }, tool_response: { stdout: out, stderr: '', interrupted: false } }), ctx);
    assert.deepEqual(call('cd repo\ngrep -rn memcpy .'), {});
    assert.match(call('make\nmake test').hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\]/);
  } finally {
    rm(base);
  }
});

function setup({ profileName = 'strong', interactive = false, files = {}, env = {} } = {}) {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...env }, files: { '/data/config.json': profileName.startsWith('{') ? profileName : profile.applyChange(null, profileName), ...files } });
  return { hooks, ...f, interactive };
}
// The engine's first render: name -> engine-deferred.
const RENDER = { Agent: false, Skill: false, Artifact: false, AskUserQuestion: false, Workflow: false, ScheduleWakeup: false, ListAgents: false, SendFeedback: false, ReportFindings: false, ExitPlanMode: false, EnterPlanMode: true, EnterWorktree: true, ArtifactComments: true, CronCreate: true, Read: false, Bash: false, ToolSearch: false };
async function render(s) {
  const placed = {};
  for (const [tool, deferred] of Object.entries(RENDER)) {
    const res = deferred ? { description: 'd', isDeferred: true } : { description: 'd' };
    const r = await s.hooks['tool.describe'](s.$, freeze({ tool, description: 'd'.repeat(500), provider: ENGINE, ...(deferred ? { isDeferred: true } : {}) }), async () => res);
    placed[tool] = r === res ? 'same' : r.isDeferred ? 'deferred' : 'changed';
  }
  return placed;
}
const offerAll = async (s, agentId) => {
  const out = {};
  for (const tool of Object.keys(RENDER)) out[tool] = (await s.hooks['tool.offer'](s.$, freeze({ tool, provider: ENGINE, agentId, subagentType: 'general-purpose' }), async () => ({ isOffered: true }))).isOffered;
  return out;
};
const spawnGp = (s, id, over = {}) => runSpawn(s.hooks, s.$, freeze({ tool_use_id: `t-${id}`, subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false, ...over }), { agentId: id, model: 'claude-haiku-5-5' });

test('F2 (blocker) + F6: STRONG removes only optional tools the engine keeps in FRONT; never the plan-mode tools or ReportFindings; the front set is kept with the decision (a reload answers the same; a pre-fix record removes nothing)', async () => {
  assert.equal(diet.REMOVABLE.includes('EnterPlanMode') || diet.REMOVABLE.includes('ExitPlanMode') || diet.REMOVABLE.includes('ReportFindings'), false);
  const s = setup();
  await runStart(s.hooks, s.$);
  await render(s);
  await spawnGp(s, 'ag1');
  const got = await offerAll(s, 'ag1');
  for (const t of ['Agent', 'Skill', 'Artifact', 'Workflow', 'ScheduleWakeup', 'ListAgents', 'SendFeedback']) assert.equal(got[t], false, `${t}: in front, removed`);
  // (B8 review F13, project decision: AskUserQuestion is never removable, in any profile.)
  for (const t of ['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'ReportFindings', 'EnterWorktree', 'ArtifactComments', 'CronCreate', 'Read', 'Bash', 'ToolSearch']) assert.equal(got[t], true, `${t}: kept`);
  const rec = JSON.parse(s.written['/data/state/sess-1/ag1/diet.json']);
  assert.ok(rec.front.includes('Skill') && !rec.front.includes('EnterWorktree'), 'the front set is persisted');
  // Reload: fresh module state (no describe events any more), same data folder: the same answers.
  mod.resetForTest(() => 1_000_500);
  const c = capture();
  const r = { ...s, hooks: c.hooks };
  await runStart(r.hooks, r.$);
  assert.deepEqual(await offerAll(r, 'ag1'), got);
  // A decision written before this fix (no `front`): read back as removing nothing.
  s.written['/data/state/sess-1/ag2/diet.json'] = JSON.stringify({ v: 1, mode: 'keep-list', skillListing: 'names-only', removal: true, keeps: [], why: {}, reason: 'keep-list' });
  for (const v of Object.values(await offerAll(r, 'ag2'))) assert.equal(v, true);
  // F6: a workflow's agent (no spawn facts, like a fork): nothing removed.
  const w = setup();
  await runStart(w.hooks, w.$);
  await render(w);
  await spawnGp(w, 'wf1', { workflow: { name: 'wf', step: 1 } });
  for (const v of Object.values(await offerAll(w, 'wf1'))) assert.equal(v, true, 'workflow agent keeps its pool');
});

test('F3 (blocker) + F11: an exclude pattern the plugin cannot run excludes EVERYTHING (levers act on nothing), with the error; a whole-pattern alternation group is read as its alternation (config, v1 migration, policy conditions)', async () => {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, exclude: { agentRegex: '(a+)+' } }), env: {} });
  assert.ok(r.errors.some((e) => /^exclude\.agentRegex: .*every agent and model is excluded until it is fixed/.test(e)));
  for (const facts of [{ kind: 'main-headless', model: 'claude-haiku-5-5' }, { kind: 'subagent-oneshot', agentType: 'x' }, { kind: 'teammate', name: 'm1' }, {}]) {
    const cell = policy.makeCell(facts, r.config);
    assert.equal(policy.cellActive(cell, r.config).active, false, JSON.stringify(facts));
  }
  // Through the hooks: no rules text, no spill. Through the mod: no switch.
  const base = tmpDir('ms-b6f3-');
  try {
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), USAGE_SAVER_CONFIG: JSON.stringify({ exclude: { modelRegex: '(' } }) }, cfgDir: path.join(base, 'cfg'), home: base });
    assert.deepEqual(h.runHook('subagent-start', hookInput({ cwd: base, agent_id: 'a1', agent_type: 'general-purpose' }), ctx), {});
  } finally {
    rm(base);
  }
  const s = setup({ profileName: JSON.stringify({ version: 2, exclude: { agentRegex: '(b|bb)*c' } }) });
  await runStart(s.hooks, s.$);
  assert.equal(s.sets.length, 0, 'no switch: every cell excluded');
  // The rewrite: `^(a|b)$` and `^(?:a|b)$` -> `^a$|^b$`; nested groups and classes with | are left as written.
  assert.equal(policy.rewriteAlternationGroup('^(hunter-finder|hunter-verifier)$'), '^hunter-finder$|^hunter-verifier$');
  assert.equal(policy.rewriteAlternationGroup('(review|verif)'), 'review|verif');
  assert.equal(policy.rewriteAlternationGroup('^(a|(b))$'), '^(a|(b))$');
  assert.equal(policy.rewriteAlternationGroup('^([a|b])$'), '^([a|b])$');
  const ok = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, rules: { packs: { hunter: { agentRegex: '^(hunter-finder|hunter-verifier)$' } } }, exclude: { agentRegex: '^(scratch|tmp)-.*$' } }), env: {} });
  assert.deepEqual(ok.errors, [], 'rewritten, accepted');
  assert.equal(ok.config.rules.packs.hunter.agentRegex, '^hunter-finder$|^hunter-verifier$');
  assert.equal(policy.regexTest(ok.config.rules.packs.hunter.agentRegex, 'hunter-verifier'), true);
  assert.equal(policy.regexTest(ok.config.rules.packs.hunter.agentRegex, 'hunter-verifiers'), false);
  assert.equal(policy.cellActive(policy.makeCell({ kind: 'subagent-oneshot', agentType: 'scratch-1' }, ok.config), ok.config).active, false, 'the rewritten exclusion excludes what it names');
  assert.equal(policy.cellActive(policy.makeCell({ kind: 'subagent-oneshot', agentType: 'worker' }, ok.config), ok.config).active, true, '... and nothing else');
  // v1: the 0.2.x keys migrate and are rewritten the same way.
  const v1 = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ agentRegex: '^(hunter-finder|hunter-critic)$' }), env: {} });
  assert.equal(v1.config.rules.packs.hunter.agentRegex, '^hunter-finder$|^hunter-critic$');
  // Policy conditions too; a pattern still outside the subset is reported as before.
  const pol = policy.validatePolicy({ rules: [{ id: 'roles', when: { agentType: '^(review|verif)$' }, set: { 'rules.level': 'full' } }, { id: 'bad', when: { name: '(a+)+' }, set: { 'rules.level': 'full' } }] }, 'policy.json');
  assert.deepEqual(pol.rules.map((x) => [x.id, x.when.agentType]), [['roles', '^review$|^verif$']]);
  assert.match(pol.errors[0], /"name": "\(a\+\)\+" is not a pattern the plugin runs/);
});

test('F4: names-only keeps non-ASCII and punctuated names; a column-0 "- " line after the first item that is no item line leaves the listing as it is', () => {
  const D = 'd'.repeat(300);
  const L = ['The following skills are available for use with the Skill tool:', '', `- отчёт: ${D}`, `- my_cmd+x: ${D}`, `- team@v2: ${D}`, `- 日本: ${D}`, `- vendor:docx (dx): ${D}`, ''].join('\n');
  const r = diet.skillNamesOnly(L);
  assert.ok(r);
  assert.deepEqual(r.text.split('\n').filter((l) => l.startsWith('- ')), ['- отчёт', '- my_cmd+x', '- team@v2', '- 日本', '- vendor:docx (dx)']);
  assert.equal(diet.listingKeepsNames(L, r.text), true);
  // A description line that starts with "- TRIGGER:" at column 0 has the shape of an item (a skill named
  // TRIGGER): it is kept as a name, no real name is lost.
  const T = ['The following skills:', '', `- alpha: ${D}`, `- TRIGGER: when the person asks ${D}`, `- beta: ${D}`].join('\n');
  assert.deepEqual(diet.skillNamesOnly(T).text.split('\n').filter((l) => l.startsWith('- ')), ['- alpha', '- TRIGGER', '- beta']);
  // A column-0 bullet that is no item (a space before its colon): the whole listing stays.
  for (const bad of [`- my skill: ${D}`, `- Use when: a bullet ${D}`, `- a(b): ${D}`]) assert.equal(diet.skillNamesOnly(['The following skills:', '', `- alpha: ${D}`, bad, `- beta: ${D}`].join('\n')), null, bad);
  // Before the first item such a line is part of the header (kept).
  assert.ok(diet.skillNamesOnly(['Skills:', '- note: read below', '', `- alpha: ${D}`, `- beta: ${D}`].join('\n')));
});

test('F5: the Write guard is cleared only by a whole-file Read that returned the whole file, never by a ranged Read, an error or a denied call', async () => {
  const s = setup({ profileName: 'standard', files: { '/w/GUIDE.md': bigMarkdown(30, 25) } });
  await runStart(s.hooks, s.$);
  const write = (who) => s.hooks['tool.call'](s.$, freeze({ tool: 'Write', file_path: '/w/GUIDE.md', content: 'x', ...(who || {}) }), withOrigin(async () => ({ ok: true })));
  const first = await runTool(s.hooks, s.$, freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }));
  assert.equal(first.sent[0].limit, 80);
  // A ranged Read of its own: the guard stays.
  await runTool(s.hooks, s.$, freeze({ tool: 'Read', file_path: '/w/GUIDE.md', offset: 100, limit: 20 }), (x) => readResult(x, 1000));
  // An error answer to a whole Read: the guard stays.
  await runTool(s.hooks, s.$, freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }), () => ({ isError: true, result: { type: 'text' } }));
  assert.ok((await write()).deny, 'still refused once');
  // Fresh: a whole-file Read that returned everything clears it.
  const t = setup({ profileName: 'standard', files: { '/w/GUIDE.md': bigMarkdown(30, 25) } });
  await runStart(t.hooks, t.$);
  await runTool(t.hooks, t.$, freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }));
  await runTool(t.hooks, t.$, freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }), (x) => readResult(x, 1000));
  const w2 = await t.hooks['tool.call'](t.$, freeze({ tool: 'Write', file_path: '/w/GUIDE.md', content: 'x' }), withOrigin(async () => ({ ok: true })));
  assert.equal(w2.deny, undefined, 'the whole file was read: the Write runs');
});

test('F7 + F8 + F9: no deferral when ENABLE_TOOL_SEARCH is false or 0; prefix.keepTools are never deferred; AskUserQuestion stays in front, Artifact is deferred; stats counts their uses per session', async () => {
  for (const [env, want] of [[{}, true], [{ ENABLE_TOOL_SEARCH: 'false' }, false], [{ ENABLE_TOOL_SEARCH: '0' }, false], [{ ENABLE_TOOL_SEARCH: 'true' }, true], [{ ENABLE_TOOL_SEARCH: 'auto:10' }, true]]) {
    const s = setup({ profileName: 'standard', interactive: true, env });
    await runStart(s.hooks, s.$, freeze({ cwd: '/w', surface: null, isInteractive: true }));
    const placed = await render(s);
    assert.equal(placed.Artifact === 'deferred', want, JSON.stringify(env));
    assert.equal(placed.AskUserQuestion, 'same', 'F9: AskUserQuestion is not deferred');
  }
  assert.equal(diet.DEFER_TOOLS.includes('AskUserQuestion'), false);
  assert.ok(diet.DEFER_TOOLS.includes('Artifact'));
  const k = setup({ profileName: JSON.stringify({ version: 2, profile: 'standard', prefix: { keepTools: ['Artifact', 'Work*'] } }), interactive: true });
  await runStart(k.hooks, k.$, freeze({ cwd: '/w', surface: null, isInteractive: true }));
  const placed = await render(k);
  assert.equal(placed.Artifact, 'same', 'F8: kept by the user');
  assert.equal(placed.Workflow, 'same');
  assert.equal(placed.SendFeedback, 'deferred', 'the rest still deferred');
  const w = stats.watchedUses([{ session: 's1', uses: [{ tool: 'AskUserQuestion' }, { tool: 'Read' }] }, { session: 's1', uses: [{ tool: 'Artifact' }, { tool: 'Artifact' }] }, { session: 's2', uses: [] }]);
  // (round X3, P8: the deferred list comes from the sessions' own prefix/diet events, so none without events)
  assert.deepEqual(w, { total: { AskUserQuestion: 1, Artifact: 2 }, sessions: 2, deferredByPlugin: [] });
});

test('F10: a wrapper option that takes a value takes it (sudo -u, timeout -s/-k, nice -n, env -u, xargs -I); value-less flags do not; git log -L is a patch view', () => {
  for (const c of ['sudo -u root cat main.c', 'sudo -g wheel cat a.c', 'timeout -s KILL 30 cat x.c', 'timeout -k 5 10 cat y.c', 'nice -n 10 cat a.rs', 'env -u FOO cat b.go', 'sudo -n rg alloc', 'sudo -s cat c.c', 'git log -L 10,20:lib/x.c', 'git log -L10,20:x.c', "find . -name '*.txt' | xargs -I {} cat {}"]) assert.equal(SRC(c), true, c);
  for (const c of ['sudo -u root make test', 'timeout -s KILL 30 make', 'git log --oneline -5']) assert.equal(SRC(c), false, c);
});
