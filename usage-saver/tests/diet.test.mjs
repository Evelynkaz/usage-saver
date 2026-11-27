// B6 tool-pool diet (PLAN K5): the pure decisions (lib/diet.mjs), the mod's tool.describe / tool.offer /
// prompt.attachment hooks per kind and cell, the keep-list rules, ToolSearch reachability, byte stability,
// chaos, telemetry and the accounting row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as diet from '../lib/diet.mjs';
import * as acc from '../lib/accounting.mjs';
import * as policy from '../lib/policy.mjs';
import * as core from '../lib/core.mjs';
import * as profile from '../scripts/profile.mjs';
import { DEFAULTS } from './helpers.mjs';
import * as mod from '../hooks/mod.mjs';
import { fake, capture, runStart, runSpawn, runStep, breakMethod, MOD_METHODS, MODES, modLines, withOrigin } from './mod-fake.mjs';

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const MCP = Object.freeze({ plugin: 'mcp:docs', tier: 'user' });
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

// Tool pools as Claude Code 2.1.330 offered them (probe p1 and a probe run): name -> [description chars,
// deferred by the engine].
const TOOLS = {
  Agent: [3047, false], Artifact: [21848, false], ArtifactComments: [5773, true], ArtifactData: [4168, true], AskUserQuestion: [2083, false],
  Bash: [2038, false], CronCreate: [2835, true], CronDelete: [100, true], CronList: [60, true], Edit: [360, false], EnterWorktree: [3220, true],
  ExitWorktree: [2149, true], ListAgents: [1433, false], LSP: [1235, true], Monitor: [6584, true], NotebookEdit: [619, true], Read: [790, false],
  ReportFindings: [574, false], ScheduleWakeup: [3148, false], SendFeedback: [3467, false], SendMessage: [5513, true], Skill: [1417, false],
  TaskStop: [364, true], ToolSearch: [952, false], WebFetch: [469, true], WebSearch: [334, true], Workflow: [3496, false], Write: [240, false],
  mcp__docs__batch: [64, false], mcp__docs__read: [221, true],
};
const MAIN_POOL = ['Agent', 'Artifact', 'ArtifactComments', 'ArtifactData', 'AskUserQuestion', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'ListAgents', 'Read', 'ReportFindings', 'ScheduleWakeup', 'SendFeedback', 'SendMessage', 'Skill', 'TaskStop', 'ToolSearch', 'WebSearch', 'Workflow', 'Write', 'mcp__docs__batch', 'mcp__docs__read'];
const AGENT_POOL = ['Agent', 'Artifact', 'ArtifactComments', 'ArtifactData', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EnterWorktree', 'ExitWorktree', 'LSP', 'Monitor', 'NotebookEdit', 'Read', 'SendMessage', 'Skill', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Write', 'mcp__docs__batch', 'mcp__docs__read'];
const provOf = (t) => (t.startsWith('mcp__') ? MCP : ENGINE);
const DESC = 'DESCRIPTION-MARKER-';

// A skill listing in the engine's format (synthetic: names and descriptions of our own).
const LISTING = [
  'The following skills are available for use with the Skill tool:',
  '',
  '- alpha: Alpha does a first thing. Use when one asks for alpha; also for beta questions.',
  '- beta-tool: Beta, with a long description '.padEnd(400, 'x'),
  '- ship-local (ship): Ships the build locally.',
  '- vendor-skills:docx: Word documents. TRIGGER when a .docx is named.',
  'TRIGGER — read FIRST when the prompt names a vendor (continuation line of the docx description).',
  // (B6 review F4: a bullet inside a description is indented; a column-0 `- ` line that is no item makes the
  // whole listing unparsable, so it stays as it is: tested in b6-review.test.mjs.)
  '  - Use when: a description bullet that is no skill line? It holds a space before its colon.',
  '- gamma',
  '- delta:',
].join('\n');

async function describe(hooks, $, tool, extra = {}) {
  const [chars, deferred] = TOOLS[tool] || [100, false];
  const e = deepFreeze({ tool, description: DESC + 'x'.repeat(chars), provider: provOf(tool), ...(deferred ? { isDeferred: true } : {}), ...extra });
  const sent = [];
  const result = deferred ? { description: e.description, isDeferred: true } : { description: e.description };
  const returned = await hooks['tool.describe']($, e, async (x) => (sent.push(x), result));
  return { e, sent, result, returned };
}

async function offer(hooks, $, tool, agentId, subagentType) {
  const e = deepFreeze({ tool, provider: provOf(tool), ...(agentId ? { agentId } : {}), ...(subagentType ? { subagentType } : {}) });
  const sent = [];
  const result = { isOffered: true };
  const returned = await hooks['tool.offer']($, e, async (x) => (sent.push(x), result));
  return { e, sent, result, returned };
}

async function attach(hooks, $, type, text, agentId) {
  const e = deepFreeze({ type, text, origin: { kind: 'engine' }, ...(agentId ? { agentId } : {}) });
  const sent = [];
  const result = { text };
  const returned = await hooks['prompt.attachment']($, e, async (x) => (sent.push(x), result));
  return { e, sent, result, returned };
}

function setup({ profileName = 'standard', interactive = true, files = {}, env = {}, model = 'claude-haiku-5-5', agents = [] } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = { ...files };
  if (profileName !== null) f['/data/config.json'] = profile.applyChange(null, profileName);
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...env }, files: f, model, agents });
  return { st, hooks, ...fk };
}

const SPAWNS = {
  gp: { e: { subagentType: 'general-purpose', prompt: 'Count the lines of README.md and reply with the number.', description: 'count lines', background: true, fork: false }, id: 'agp1' },
  mate: { e: { subagentType: 'general-purpose', name: 'mate', isTeammate: true, prompt: 'Review the parser and report to the lead.', description: 'review', background: true, fork: false }, id: 'amate-1a2b' },
  explore: { e: { subagentType: 'Explore', prompt: 'Find the config loader.', description: 'find', background: false, fork: false }, id: 'aex1' },
  custom: { e: { subagentType: 'lister', prompt: 'List files.', description: 'list', background: false, fork: false }, id: 'acu1' },
  bare: { e: { subagentType: 'bare-agent', prompt: 'Do the task.', description: 'task', background: false, fork: false }, id: 'aba1' },
};

async function spawn(hooks, $, which, over = {}) {
  const s = SPAWNS[which];
  const e = deepFreeze({ tool_use_id: `toolu_${which}`, ...s.e, ...over });
  return runSpawn(hooks, $, e, { agentId: s.id, model: 'claude-haiku-5-5' });
}

// The whole first render of a session: every tool described once (the session's first render), then each
// loop's pool offered.
async function renderAll(hooks, $, loops) {
  const placed = {};
  for (const t of Object.keys(TOOLS)) {
    const r = await describe(hooks, $, t);
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0], r.e, 'describe passes the identical event');
    placed[t] = r.returned === r.result ? 'same' : r.returned.isDeferred === true ? 'deferred' : 'changed';
    if (placed[t] === 'deferred') assert.deepEqual(r.returned, { ...r.result, isDeferred: true }, 'only isDeferred changes');
  }
  const offered = {};
  for (const [loop, { id, type, pool }] of Object.entries(loops)) {
    offered[loop] = {};
    for (const t of pool) {
      const r = await offer(hooks, $, t, id, type);
      assert.equal(r.sent.length, 1);
      assert.equal(r.sent[0], r.e, 'offer passes the identical event');
      if (r.returned === r.result) offered[loop][t] = true;
      else {
        assert.deepEqual(r.returned, { isOffered: false }, 'only isOffered: false');
        offered[loop][t] = false;
      }
    }
  }
  return { placed, offered };
}

// ---------------------------------------------------------------- pure decisions

test('constants: ToolSearch and the core tools are never deferred or removed; only engine tools are touched; the sets do not overlap', () => {
  for (const t of diet.ALWAYS_KEEP) {
    assert.equal(diet.deferable(t, ENGINE), false, t);
    assert.equal(diet.removable(t, ENGINE), false, t);
  }
  for (const t of ['ToolSearch', 'Read', 'Bash', 'Edit', 'Write', 'SendMessage', 'TaskCreate', 'TaskUpdate', 'WebFetch']) assert.ok(diet.ALWAYS_KEEP.includes(t), t);
  assert.deepEqual(diet.REMOVABLE.filter((t) => diet.ALWAYS_KEEP.includes(t)), []);
  assert.deepEqual(diet.DEFER_TOOLS.filter((t) => diet.ALWAYS_KEEP.includes(t)), []);
  for (const t of diet.DEFER_TOOLS) {
    assert.equal(diet.deferable(t, ENGINE), true, t);
    assert.equal(diet.deferable(t, { plugin: 'other-plugin', tier: 'user' }), false, `${t} from a plugin`);
    assert.equal(diet.deferable(t, undefined), false, `${t} without a provider`);
  }
  assert.equal(diet.removable('mcp__docs__batch', MCP), false);
  assert.equal(diet.removable('Agent', MCP), false, 'a plugin tool named like an engine tool');
  assert.equal(diet.removable('SomeFutureTool', ENGINE), false, 'an engine tool the plugin does not know stays');
  assert.equal(diet.placementFor('defer'), 'defer');
  assert.equal(diet.placementFor('keep-list'), 'defer');
  assert.equal(diet.placementFor('off'), 'off');
  assert.equal(diet.placementFor(undefined), 'off');
});

test('mentionedTools: a tool named in the spawn text, or one of its words, is mentioned; ordinary prose is not', () => {
  assert.deepEqual(diet.mentionedTools('Count the lines of README.md and reply with the number.'), []);
  assert.deepEqual(diet.mentionedTools('You are an agent. Read the agents/ folder.'), [], 'lower-case "agent" is no mention of the Agent tool');
  assert.ok(diet.mentionedTools('Use the Agent tool to fan out.').includes('Agent'));
  assert.ok(diet.mentionedTools('Spawn two helpers for this').includes('Agent'));
  assert.ok(diet.mentionedTools('delegate the review to a subagent').includes('Agent'));
  assert.ok(diet.mentionedTools('Run /hunter on the target').includes('Skill'));
  assert.ok(diet.mentionedTools('Use the dataviz skill').includes('Skill'));
  assert.deepEqual(diet.mentionedTools('Read /hm/u/x.txt and /tmp/y'), [], 'a path is no slash command');
  assert.ok(diet.mentionedTools('publish an artifact').includes('Artifact'));
  // (B6 review F2: the plan-mode tools are never removed, so no mention of them is needed.)
  assert.equal(diet.mentionedTools('Enter plan mode first').includes('EnterPlanMode'), false);
  assert.ok(diet.mentionedTools('work in a worktree').includes('EnterWorktree'));
  assert.ok(diet.mentionedTools('schedule it with cron').includes('CronCreate'));
  assert.ok(diet.mentionedTools('Call Workflow').includes('Workflow'));
  assert.deepEqual(diet.mentionedTools(''), []);
  assert.deepEqual(diet.mentionedTools(null), []);
  // Linear on a large text, bounded scan.
  const t0 = Date.now();
  diet.mentionedTools('a'.repeat(500000) + ' Agent');
  assert.ok(Date.now() - t0 < 500);
});

test('frontmatterListsTools: a tools line with a value or a YAML list lists them; none, empty, or disallowedTools only do not', () => {
  assert.equal(diet.frontmatterListsTools('---\nname: x\ntools: Read, Bash\n---\nbody'), true);
  assert.equal(diet.frontmatterListsTools('---\nname: x\ntools:\n  - Read\n  - Bash\n---\nbody'), true);
  assert.equal(diet.frontmatterListsTools('---\nname: x\ntools: []\n---\n'), false);
  assert.equal(diet.frontmatterListsTools('---\nname: x\ndisallowedTools: Agent\n---\n'), false);
  assert.equal(diet.frontmatterListsTools('---\nname: x\nmodel: opus\n---\ntools: Read in the body is no frontmatter'), false);
  assert.equal(diet.frontmatterListsTools('no frontmatter'), false);
  assert.equal(diet.frontmatterListsTools(null), null);
});

test('decideAgent: removal only for keep-list, an agent kind, the spawn seen, the full default pool; the keep rule (mentioned, used in the session, config)', () => {
  // (B6 review F2: removal only for tools the engine keeps in front, recorded with the decision as `front`.)
  const base = { mode: 'keep-list', skillListing: 'names-only', kind: 'teammate', factsKnown: true, fullPool: true, front: ['Agent', 'Skill', 'Workflow', 'Artifact', 'AskUserQuestion', 'ScheduleWakeup'] };
  assert.equal(diet.decideAgent({ ...base, mode: 'defer' }).removal, false);
  assert.equal(diet.decideAgent({ ...base, mode: 'off' }).removal, false);
  assert.equal(diet.decideAgent({ ...base, main: true }).removal, false, 'never the main session');
  assert.equal(diet.decideAgent({ ...base, kind: null }).removal, false, 'unknown kind');
  assert.equal(diet.decideAgent({ ...base, kind: 'main-interactive' }).removal, false);
  assert.equal(diet.decideAgent({ ...base, factsKnown: false }).removal, false, 'spawn not seen');
  assert.match(diet.decideAgent({ ...base, fullPool: false }).reason, /lists its tools/);
  assert.match(diet.decideAgent({ ...base, fullPool: null }).reason, /could not be read/);
  const d = diet.decideAgent({ ...base, mentioned: ['Skill'], used: ['Workflow', 'Bash'], keepTools: ['Cron*', 'Artifact'] });
  assert.equal(d.removal, true);
  assert.deepEqual(d.why, { Skill: 'mentioned', Workflow: 'used-in-session', CronCreate: 'config', CronDelete: 'config', CronList: 'config', Artifact: 'config' });
  assert.equal(d.skillListing, 'names-only');
  for (const t of ['Agent', 'ScheduleWakeup']) assert.equal(diet.offerRemoves(d, t, ENGINE), true, t);
  // Engine-deferred tools (not in front) and the plan-mode tools stay; AskUserQuestion is never
  // removable, even in front.
  for (const t of ['AskUserQuestion', 'ArtifactComments', 'EnterWorktree', 'ExitPlanMode', 'EnterPlanMode', 'ReportFindings']) assert.equal(diet.offerRemoves(d, t, ENGINE), false, t);
  for (const t of ['Skill', 'Workflow', 'CronList', 'Artifact', 'ToolSearch', 'Read', 'Bash', 'SendMessage', 'WebFetch', 'TaskStop', 'mcp__docs__batch', 'BrandNewTool']) assert.equal(diet.offerRemoves(d, t, provOf(t)), false, t);
  assert.equal(diet.offerRemoves(d, 'Agent', { plugin: 'x', tier: 'user' }), false, 'not an engine tool');
  assert.equal(diet.decideAgent({ ...base, skillListing: 'weird' }).skillListing, 'keep');
  // The persisted record reads back to the same decision.
  const back = diet.parseDecision(JSON.stringify(diet.decisionRecord({ ...d, cell: { kind: 'teammate' }, rules: { toolDiet: 'strong:strong-diet' } }, 'now')));
  assert.deepEqual([back.mode, back.removal, back.keeps, back.skillListing, back.front], [d.mode, d.removal, d.keeps, d.skillListing, d.front]);
  for (const bad of ['', 'x', '{}', '{"v":1,"mode":"x","skillListing":"keep","removal":false}', '{"v":2,"mode":"off","skillListing":"keep","removal":false}', 'null']) assert.equal(diet.parseDecision(bad), null, bad);
});

test('skillNamesOnly: every skill name, no description, the header and the note; multi-line descriptions and bullets inside them go; byte-stable; unparsable -> null', () => {
  const r = diet.skillNamesOnly(LISTING);
  assert.ok(r);
  assert.equal(r.text, ['The following skills are available for use with the Skill tool:', '', diet.NAMES_NOTE, '- alpha', '- beta-tool', '- ship-local (ship)', '- vendor-skills:docx', '- gamma', '- delta'].join('\n'));
  assert.equal(r.items, 6);
  assert.equal(r.beforeChars, LISTING.length);
  assert.equal(r.afterChars, r.text.length);
  assert.ok(!r.text.includes('Use when') && !r.text.includes('TRIGGER'));
  assert.equal(diet.skillNamesOnly(LISTING).text, r.text, 'the same text gives the same bytes');
  assert.equal(diet.skillNamesOnly(LISTING.replace(/\n/g, '\r\n')).text.replace(/\r/g, ''), r.text.replace(/\r/g, ''), 'CRLF');
  assert.equal(diet.skillNamesOnly('no list here'), null);
  assert.equal(diet.skillNamesOnly(''), null);
  assert.equal(diet.skillNamesOnly(null), null);
  assert.equal(diet.skillNamesOnly('- a'), null, 'not shorter: left as is');
});

// ---------------------------------------------------------------- through the mod, per kind and cell

const LOOPS = {
  main: { id: undefined, type: undefined, pool: MAIN_POOL },
  gp: { id: 'agp1', type: 'general-purpose', pool: AGENT_POOL },
  mate: { id: 'amate-1a2b', type: 'mate', pool: AGENT_POOL },
  explore: { id: 'aex1', type: 'Explore', pool: AGENT_POOL.filter((t) => !['Agent', 'Edit', 'Write', 'NotebookEdit', 'Artifact'].includes(t)) },
  custom: { id: 'acu1', type: 'lister', pool: ['Read', 'Bash'] },
  bare: { id: 'aba1', type: 'bare-agent', pool: AGENT_POOL },
};
const AGENT_FILES = { '/hm/u/.claude/agents/lister.md': '---\nname: lister\ntools: Read, Bash\n---\nLists.', '/hm/u/.claude/agents/bare-agent.md': '---\nname: bare-agent\ndescription: no tools line\n---\nDoes tasks.' };

for (const profileName of ['standard', 'strong']) {
  for (const interactive of [true, false]) {
    test(`per kind: ${profileName}, ${interactive ? 'interactive' : 'headless'} session: placement, offers and skill listings`, async () => {
      const { st, hooks, $, written } = setup({ profileName, interactive, files: AGENT_FILES });
      await runStart(hooks, $, deepFreeze({ cwd: '/w', surface: null, isInteractive: interactive }));
      for (const k of ['gp', 'mate', 'explore', 'custom', 'bare']) await spawn(hooks, $, k);
      const { placed, offered } = await renderAll(hooks, $, LOOPS);
      // Placement: the session's (main cell): interactive and (0.5.0 WP7 A3) headless defer DEFER_TOOLS the engine keeps in front.
      for (const t of Object.keys(TOOLS)) {
        const want = diet.DEFER_TOOLS.includes(t) && !TOOLS[t][1] ? 'deferred' : 'same';
        assert.equal(placed[t], want, `${t} placement`);
      }
      // Offers: the main session never loses a tool; STANDARD removes nothing; STRONG removes the optional
      // engine tools from agents with the full default pool (general-purpose, a teammate, a custom type
      // without a tools line), never from Explore or a type that lists its tools.
      for (const [loop, l] of Object.entries(LOOPS)) {
        for (const t of l.pool) {
          const strongFull = profileName === 'strong' && ['gp', 'mate', 'bare'].includes(loop);
          // (B6 review F2: only the removable tools the engine keeps in front.)
          const want = strongFull && diet.REMOVABLE.includes(t) && TOOLS[t] && TOOLS[t][1] === false ? false : true;
          assert.equal(offered[loop][t], want, `${profileName} ${loop} ${t}`);
        }
      }
      // ToolSearch reachability: it is offered to every loop, and every tool the placement deferred is
      // offered to every loop that has it in STANDARD (reachable through ToolSearch).
      for (const l of Object.keys(LOOPS)) if (LOOPS[l].pool.includes('ToolSearch')) assert.equal(offered[l].ToolSearch, true, l);
      if (profileName === 'standard') for (const [l, o] of Object.entries(offered)) for (const [t, v] of Object.entries(o)) assert.equal(v, true, `${l} ${t}`);
      // Skill listing: agents names-only, main kept, other attachments by identity.
      const m = await attach(hooks, $, 'skill_listing', LISTING);
      assert.equal(m.returned, m.result, 'main keeps its listing');
      for (const k of ['gp', 'mate', 'explore', 'bare']) {
        const a = await attach(hooks, $, 'skill_listing', LISTING, SPAWNS[k].id);
        assert.deepEqual(a.returned, { text: diet.skillNamesOnly(LISTING).text }, `${k} gets names only`);
        assert.equal(a.sent[0], a.e);
      }
      for (const type of ['deferred_tools_delta', 'mcp_instructions_delta', 'agent_listing_delta', 'todo_reminder']) {
        const a = await attach(hooks, $, type, 'ToolSearch\nArtifact\nWorkflow', 'agp1');
        assert.equal(a.returned, a.result, `${type} by identity`);
      }
      // Decisions persisted per loop, once.
      const files = Object.keys(written).filter((f) => f.endsWith('/diet.json'));
      assert.ok(files.some((f) => f.includes('/agp1/')));
      assert.equal(st.diet.decided.size >= 5, true);
    });
  }
}

test('keep-list rules (STRONG): mentioned in the spawn text, used in the session before the spawn, config prefix.keepTools; an agent spawned before this load removes nothing', async () => {
  const { hooks, $ } = setup({ profileName: null, files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong', prefix: { keepTools: ['Cron*'] } }) } });
  await runStart(hooks, $, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  // (B6 review F2: the session's first render tells which tools the engine keeps in front.)
  for (const t of Object.keys(TOOLS)) await describe(hooks, $, t);
  // The main session used Workflow before the agent started (and spawned it with Agent: that call does
  // not count as a need of the agent).
  await hooks['tool.call']($, deepFreeze({ tool: 'Workflow', tool_use_id: 'u1', script: 'x' }), withOrigin(async (x) => ({ ok: true })));
  await hooks['tool.call']($, deepFreeze({ tool: 'Agent', tool_use_id: 'u2', prompt: 'x', subagent_type: 'general-purpose' }), withOrigin(async (x) => ({ ok: true })));
  await spawn(hooks, $, 'gp', { prompt: 'Spawn a subagent per folder and use the /lint skill; publish an artifact.' });
  const got = {};
  for (const t of [...AGENT_POOL, 'Workflow', 'ScheduleWakeup']) got[t] = (await offer(hooks, $, t, 'agp1', 'general-purpose')).returned.isOffered;
  for (const t of ['Agent', 'Skill', 'Artifact', 'ArtifactComments', 'ArtifactData', 'Workflow', 'CronCreate', 'CronDelete', 'CronList']) assert.equal(got[t], true, `${t} kept`);
  // (B6 review F2: EnterWorktree / ExitWorktree are engine-deferred: kept; only front tools are removed.)
  for (const t of ['EnterWorktree', 'ExitWorktree']) assert.equal(got[t], true, `${t} kept (engine-deferred)`);
  for (const t of ['ScheduleWakeup']) assert.equal(got[t], false, `${t} removed`);
  // An agent the engine lists but whose spawn this load never saw (a reload in between): nothing removed.
  const late = setup({ profileName: 'strong', agents: [{ id: 'aold1', kind: 'local_agent', type: 'general-purpose' }] });
  await runStart(late.hooks, late.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  for (const t of ['Agent', 'Skill', 'Artifact']) assert.equal((await offer(late.hooks, late.$, t, 'aold1', 'general-purpose')).returned.isOffered, true, t);
  // ... but it still gets the names-only listing (taken as a one-shot subagent, as the rules text does).
  assert.deepEqual((await attach(late.hooks, late.$, 'skill_listing', LISTING, 'aold1')).returned, { text: diet.skillNamesOnly(LISTING).text });
  // The main session's Agent call alone keeps no Agent tool in a plain subagent; an agent's own Agent call does.
  const ag = setup({ profileName: 'strong', files: AGENT_FILES });
  await runStart(ag.hooks, ag.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  for (const t of Object.keys(TOOLS)) await describe(ag.hooks, ag.$, t);
  await ag.hooks['tool.call'](ag.$, deepFreeze({ tool: 'Agent', tool_use_id: 'u3', prompt: 'x', subagent_type: 'general-purpose' }), withOrigin(async (x) => ({ ok: true })));
  await spawn(ag.hooks, ag.$, 'gp');
  assert.equal((await offer(ag.hooks, ag.$, 'Agent', 'agp1', 'general-purpose')).returned.isOffered, false, 'main spawning agents is no need of the agent');
  // (B8: the Agent call comes from an agent that still has the tool; a removed tool's call never reaches tool.call on the engine, and it would fail the tool-remove check)
  await ag.hooks['tool.call'](ag.$, deepFreeze({ tool: 'Agent', tool_use_id: 'u4', prompt: 'x', subagent_type: 'general-purpose', agentId: 'aother1' }), withOrigin(async (x) => ({ ok: true })));
  await spawn(ag.hooks, ag.$, 'bare');
  assert.equal((await offer(ag.hooks, ag.$, 'Agent', 'aba1', 'bare-agent')).returned.isOffered, true, 'an agent delegated before: later agents keep Agent');
  assert.equal((await offer(ag.hooks, ag.$, 'Skill', 'aba1', 'bare-agent')).returned.isOffered, false, 'the custom type without a tools line is dieted (not vacuous)');
  // A teammate keeps SendMessage and the task tools whatever its spawn text says.
  const tm = setup({ profileName: 'strong' });
  await runStart(tm.hooks, tm.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await spawn(tm.hooks, tm.$, 'mate');
  for (const t of ['SendMessage', 'TaskStop', 'ToolSearch', 'Read', 'Bash', 'Edit', 'Write', 'WebFetch', 'Monitor']) assert.equal((await offer(tm.hooks, tm.$, t, 'amate-1a2b', 'mate')).returned.isOffered, true, t);
});

test('a fork keeps its parent\'s list (no spawn facts, never asked by the engine); profile off, disabled, no data folder, kinds.subagent off and a broken policy: nothing changes', async () => {
  const cases = [
    { name: 'off', files: { '/data/config.json': profile.applyChange(null, 'off') } },
    { name: 'disable', files: { '/data/config.json': profile.applyChange(null, 'disable') } },
    { name: 'no data folder', env: { USAGE_SAVER_DATA_DIR: '' }, files: {} },
    { name: 'kinds.subagent off (agents) / main still deferred', files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong', kinds: { subagent: false, teammate: false } }) }, mainDefers: true },
    { name: 'broken policy.json', files: { '/data/config.json': profile.applyChange(null, 'strong'), '/data/policy.json': '{not json' } },
    { name: 'broken config.json', files: { '/data/config.json': '{broken' } },
  ];
  for (const c of cases) {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const { $ } = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...(c.env || {}) }, files: c.files });
    await runStart(hooks, $, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
    await spawn(hooks, $, 'gp');
    await spawn(hooks, $, 'mate');
    const { placed, offered } = await renderAll(hooks, $, { main: LOOPS.main, gp: LOOPS.gp, mate: LOOPS.mate });
    for (const [t, p] of Object.entries(placed)) assert.equal(p, c.mainDefers && diet.DEFER_TOOLS.includes(t) && !TOOLS[t][1] ? 'deferred' : 'same', `${c.name}: ${t}`);
    for (const o of Object.values(offered)) for (const [t, v] of Object.entries(o)) assert.equal(v, true, `${c.name}: ${t}`);
    for (const id of ['agp1', 'amate-1a2b']) {
      const a = await attach(hooks, $, 'skill_listing', LISTING, id);
      assert.equal(a.returned, a.result, `${c.name}: listing kept`);
    }
    void st;
  }
});

test('byte stability: one decision per agent at its first offer; later offers, a call-time offer, a config change and a reload (fresh mod state, same data folder) give the same answers and the same listing bytes', async () => {
  const s = setup({ profileName: 'strong' });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  for (const t of Object.keys(TOOLS)) await describe(s.hooks, s.$, t);
  await spawn(s.hooks, s.$, 'gp');
  const answers = async (hooks, $) => {
    const out = {};
    for (const t of AGENT_POOL) out[t] = (await offer(hooks, $, t, 'agp1', 'general-purpose')).returned.isOffered;
    out.listing = (await attach(hooks, $, 'skill_listing', LISTING, 'agp1')).returned.text;
    return out;
  };
  const first = await answers(s.hooks, s.$);
  const dietWrites = () => Object.keys(s.written).filter((f) => f.endsWith('/agp1/diet.json'));
  assert.equal(dietWrites().length, 1);
  const writesBefore = s.calls['fs.write'];
  assert.deepEqual(await answers(s.hooks, s.$), first, 'asked again (a call-time offer)');
  assert.equal(s.calls['fs.write'], writesBefore, 'no new decision written');
  // The user switches the profile off mid-agent: this agent keeps its answers (a new one gets the new ones).
  s.written['/data/config.json'] = profile.applyChange(null, 'off');
  assert.deepEqual(await answers(s.hooks, s.$), first, 'after a config change');
  // A reload: the module state is new, the decision file is read back.
  mod.resetForTest(() => 9_000_000);
  const { hooks: h2 } = capture();
  s.written['/data/config.json'] = profile.applyChange(null, 'strong');
  assert.deepEqual(await answers(h2, s.$), first, 'after a reload, from the decision file');
  assert.ok(Object.values(first).includes(false), 'the decision removes something (not vacuous)');
});

test('the decision is computed once per agent even when the engine asks for the whole pool at once', async () => {
  const s = setup({ profileName: 'strong' });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  for (const t of Object.keys(TOOLS)) await describe(s.hooks, s.$, t);
  await spawn(s.hooks, s.$, 'gp');
  const rs = await Promise.all(AGENT_POOL.map((t) => offer(s.hooks, s.$, t, 'agp1', 'general-purpose')));
  assert.equal(Object.keys(s.written).filter((f) => f.endsWith('/diet.json')).length, 1);
  for (const r of rs) assert.equal(r.returned.isOffered, !(diet.REMOVABLE.includes(r.e.tool) && TOOLS[r.e.tool] && TOOLS[r.e.tool][1] === false), r.e.tool);
});

// ---------------------------------------------------------------- chaos

const CHAOS_LOOPS = { main: LOOPS.main, gp: LOOPS.gp };

async function healthy(profileName) {
  const s = setup({ profileName });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await spawn(s.hooks, s.$, 'gp');
  const r = await renderAll(s.hooks, s.$, CHAOS_LOOPS);
  r.listing = (await attach(s.hooks, s.$, 'skill_listing', LISTING, 'agp1')).returned;
  return r;
}

test('chaos: tool.describe, tool.offer and prompt.attachment x every $ method x throw/reject/hang/eacces/garbage: next once with the identical event; the answer is the engine\'s (full pool, placement unchanged) or exactly the healthy decision; consistent within a loop; failures logged', async () => {
  const good = { standard: await healthy('standard'), strong: await healthy('strong') };
  let cells = 0;
  for (const profileName of ['standard', 'strong']) {
    for (const method of MOD_METHODS) {
      for (const mode of MODES) {
        const s = setup({ profileName });
        await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
        await spawn(s.hooks, s.$, 'gp');
        const $b = breakMethod(s.$, method, mode);
        const t0 = Date.now();
        const r = await renderAll(s.hooks, $b, CHAOS_LOOPS);
        const listing = (await attach(s.hooks, $b, 'skill_listing', LISTING, 'agp1')).returned;
        assert.ok(Date.now() - t0 < 4000, `${method} ${mode}: within the deadlines`);
        const g = good[profileName];
        // Placement: each tool either as the engine has it or as the healthy run placed it; never another value.
        for (const [t, p] of Object.entries(r.placed)) assert.ok(p === 'same' || p === g.placed[t], `${profileName} ${method} ${mode} ${t}: ${p}`);
        // Offers of the agent: all offered (fail-open) or exactly the healthy answers; never a mix.
        const allOffered = Object.values(r.offered.gp).every((v) => v === true);
        assert.ok(allOffered || JSON.stringify(r.offered.gp) === JSON.stringify(g.offered.gp), `${profileName} ${method} ${mode}: agent offers ${JSON.stringify(r.offered.gp)}`);
        for (const [t, v] of Object.entries(r.offered.main)) assert.equal(v, true, `main keeps ${t}`);
        assert.ok(listing.text === LISTING || listing.text === g.listing.text, `${method} ${mode}: listing`);
        // A fallback past a deadline is logged (a hung method; the clock is what bounds it).
        const fellBack = (Object.values(r.placed).every((p) => p === 'same') && Object.values(g.placed).some((p) => p !== 'same')) || (allOffered && profileName === 'strong');
        if (fellBack && mode === 'hang' && method !== 'clock.after') {
          const errs = modLines(s.st, s.written).filter((x) => x.component === 'error' && /timed out/.test(x.message || ''));
          assert.ok(errs.length > 0, `${profileName} ${method} ${mode}: the timeout is logged`);
        }
        cells++;
      }
    }
  }
  assert.ok(cells >= 150);
});

test('chaos: every $ method hangs at once: each answer is the engine\'s or the healthy one, within the deadlines; once the $ works again the agent keeps the answers of its first request', async () => {
  const good = await healthy('strong');
  const s = setup({ profileName: 'strong' });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await spawn(s.hooks, s.$, 'gp');
  let $h = s.$;
  for (const m of MOD_METHODS) if (m !== 'clock.after') $h = breakMethod($h, m, 'hang');
  const t0 = Date.now();
  const r = await renderAll(s.hooks, $h, CHAOS_LOOPS);
  const l = await attach(s.hooks, $h, 'skill_listing', LISTING, 'agp1');
  assert.ok(Date.now() - t0 < 4000);
  for (const [t, p] of Object.entries(r.placed)) assert.ok(p === 'same' || p === good.placed[t], t);
  for (const v of Object.values(r.offered.main)) assert.equal(v, true);
  // Nothing the agent's decision needs is cached yet: its fs.read hangs, so it settles at no diet.
  for (const v of Object.values(r.offered.gp)) assert.equal(v, true);
  assert.equal(l.returned, l.result);
  const errs = modLines(s.st, s.written).filter((x) => x.component === 'error' && /timed out/.test(x.message || ''));
  assert.ok(errs.length > 0, 'the timeout is logged');
  const again = await renderAll(s.hooks, s.$, CHAOS_LOOPS);
  assert.deepEqual(again.offered, r.offered, 'the settled answers stand');
  assert.deepEqual(again.placed, r.placed);
  assert.equal((await attach(s.hooks, s.$, 'skill_listing', LISTING, 'agp1')).returned.text, LISTING);
});

// ---------------------------------------------------------------- telemetry and accounting

test('telemetry: one prefix/diet event per loop after its first request, with counts and chars before and after, the first request\'s size; no description text; engine tool names only; none with the levers off', async () => {
  const s = setup({ profileName: 'strong' });
  const state = s.st;
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await spawn(s.hooks, s.$, 'gp');
  await renderAll(s.hooks, s.$, { main: LOOPS.main, gp: LOOPS.gp });
  await attach(s.hooks, s.$, 'skill_listing', LISTING);
  await attach(s.hooks, s.$, 'skill_listing', LISTING, 'agp1');
  const usage = { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 9000, output_tokens: 5 };
  for (const agentId of [undefined, 'agp1']) for (const index of [0, 1]) await runStep(s.hooks, s.$, deepFreeze({ turnId: 't', index, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 9, ...(agentId ? { agentId } : {}) }), { usage });
  const evs = modLines(state, s.written).filter((x) => x.component === 'prefix' && x.action === 'diet');
  assert.equal(evs.length, 2, 'one per loop');
  const main = evs.find((x) => x.loop === 'main');
  const ag = evs.find((x) => x.loop === 'agent');
  assert.equal(main.placement, 'defer');
  // (B6 review F9 project decision: AskUserQuestion stays in front.)
  assert.deepEqual(main.pool.deferred.sort(), ['Artifact', 'ListAgents', 'ScheduleWakeup', 'SendFeedback', 'Workflow']);
  assert.equal(main.pool.deferredChars, 21848 + 1433 + 3148 + 3467 + 3496 + 5 * DESC.length);
  assert.equal(main.pool.frontAfter, main.pool.frontBefore - 5);
  assert.equal(main.listing.action, 'keep');
  assert.equal(main.removal, false);
  assert.equal(main.sharedPrefixBase, diet.SHARED_PREFIX_TOKENS['main-interactive']);
  assert.deepEqual(main.firstRequest, { in: 2, cr: 0, cw: 9000, prompt: 9002 });
  assert.equal(ag.removal, true);
  // Its Skill was removed (STRONG): no listing arrives for it; the last listing seen is what it saved. (The
  // test's attachment for this agent came anyway; a real one does not, see 'gone-with-skill' below.)
  assert.equal(ag.listing.action, 'names-only');
  assert.ok(ag.listing.afterChars < ag.listing.beforeChars);
  assert.ok(ag.pool.removed.includes('Agent') && !ag.pool.removed.includes('ToolSearch'));
  assert.ok(ag.estSavedTokens > 0);
  assert.equal(ag.rules.toolDiet, 'strong:strong-diet');
  assert.equal(ag.rules.skillListing, 'standard:skill-listing-agents');
  // A STRONG agent whose Skill was removed never gets the listing: the event counts the last one seen.
  await spawn(s.hooks, s.$, 'mate');
  for (const t of AGENT_POOL) await offer(s.hooks, s.$, t, 'amate-1a2b', 'mate');
  await runStep(s.hooks, s.$, deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 9, agentId: 'amate-1a2b' }), { usage });
  const mate = modLines(state, s.written).filter((x) => x.component === 'prefix' && x.agent === 'amate-1a2b')[0];
  assert.deepEqual(mate.listing, { action: 'gone-with-skill', items: null, beforeChars: LISTING.length, afterChars: 0 });
  assert.ok(mate.pool.removed.includes('Skill'));
  const text = JSON.stringify(evs);
  assert.ok(!text.includes(DESC) && !text.includes('mcp__docs') && !text.includes('Alpha does'), 'no description, no MCP tool name, no listing text');
  // Levers off: no event.
  const off = setup({ profileName: 'off' });
  await runStart(off.hooks, off.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await runStep(off.hooks, off.$, deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', messageCount: 9 }), { usage });
  assert.equal(modLines(off.st, off.written).filter((x) => x.component === 'prefix').length, 0);
});

test('accounting (B5 join): the diet row = first-request savings x requests - the main session\'s lost shared prefix - ToolSearch round trips; a short main session comes out negative, a long one positive', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const req = (i, over = {}) => ({ session: 's', agent: 'agp1', ts: 1000 + i, model: 'claude-haiku-5-5', in: 2, cr: 10000, cw: 100, cw1: 100, cw5: 0, out: 50, uses: [], ...over });
  const p = prices['claude-haiku-5-5'];
  // An agent: S written once, read by every later request; one round trip for a deferred tool it used.
  const agentEv = { component: 'prefix', action: 'diet', session: 's', agent: 'agp1', ts: 1000, loop: 'agent', estSavedTokens: 5000, pool: { deferred: ['Artifact'] } };
  const list = [req(0, { cr: 0, cw: 9000 }), req(1), req(2, { uses: [{ tool: 'ToolSearch' }] }), req(3, { uses: [{ tool: 'Artifact' }] }), req(4)];
  const row = acc.dietRow(agentEv, list, prices);
  const saved = (5000 * (p.cacheWrite1h + p.cacheRead * 4)) / 1e6;
  const trip = ((2 + 10000 + 100) * p.cacheRead + diet.TOOLSEARCH_OUTPUT_TOKENS * p.output) / 1e6;
  assert.ok(Math.abs(row.usdSaved - saved) < 1e-12);
  assert.ok(Math.abs(row.usdCounter - trip) < 1e-12);
  assert.equal(row.roundTrips, 1);
  // Joined through leverRows.
  const rows = acc.leverRows({ requests: list, agents: [], events: [agentEv], prices });
  assert.equal(rows.length, 1);
  assert.ok(Math.abs(rows[0].usdNet - (saved - trip)) < 1e-12);
  // The main session: the lost shared prefix on request 1 is the counter-cost; 3 requests: negative.
  const mainEv = { component: 'prefix', action: 'diet', session: 's', agent: null, ts: 1000, loop: 'main', estSavedTokens: 20100, sharedPrefixBase: 28420, pool: { deferred: ['Artifact'] } };
  const mk = (n) => Array.from({ length: n }, (_, i) => req(i, { agent: 'main', cr: i ? 30000 : 0, cw: i ? 100 : 26900 }));
  const short = acc.dietRow(mainEv, mk(3), prices);
  const long = acc.dietRow(mainEv, mk(60), prices);
  assert.ok(short.usdSaved - short.usdCounter < 0, 'a 3-request main session pays more than it saves');
  assert.ok(long.usdSaved - long.usdCounter > 0, 'a 60-request one saves');
  // Break-even near 7 requests on a 0.1x-read model (PLAN: 7 on r10).
  let n = 2;
  while (n < 100) {
    const r = acc.dietRow(mainEv, mk(n), prices);
    if (r.usdSaved - r.usdCounter > 0) break;
    n++;
  }
  assert.ok(n >= 6 && n <= 10, `break-even at ${n} requests`);
  // The lever is listed in the stats model.
  const model = acc.buildModel({ requests: list, agents: new Map(), events: [agentEv], spawns: [], prices, models: DEFAULTS.models });
  assert.ok(model.levers.byLever.some((x) => x.lever === 'diet'));
});

test('config: prefix.keepTools takes tool names and `prefix*`; anything else is dropped with an error', () => {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, prefix: { keepTools: ['Agent', 'mcp__docs__*', 'bad name', 7, '*'] } }), envConfigText: null, env: {} });
  assert.deepEqual(r.config.prefix.keepTools, ['Agent', 'mcp__docs__*']);
  assert.ok(r.errors.some((x) => /prefix\.keepTools/.test(x)));
  assert.deepEqual(core.resolveConfig({ defaults: DEFAULTS, fileText: null, envConfigText: null, env: {} }).config.prefix.keepTools, []);
  void policy;
});

test('a decision that comes after its deadline changes nothing: the loop keeps the answers it got (all offered, listing kept), and the late decision is not written', async () => {
  const s = setup({ profileName: 'strong' });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await spawn(s.hooks, s.$, 'gp');
  // Every read now answers after the deadline (2 s at the test clock's scale is 10 ms; reads take 40 ms).
  const slow = { ...s.$, fs: { ...s.$.fs, read: (p) => new Promise((res, rej) => setTimeout(() => s.$.fs.read(p).then(res, rej), 40)) } };
  const first = await offer(s.hooks, slow, 'Agent', 'agp1', 'general-purpose');
  assert.equal(first.returned, first.result, 'the first offer passed (timed out)');
  await new Promise((r) => setTimeout(r, 120));
  for (const t of AGENT_POOL) assert.equal((await offer(s.hooks, s.$, t, 'agp1', 'general-purpose')).returned.isOffered, true, `${t}: still offered after the late decision`);
  assert.equal((await attach(s.hooks, s.$, 'skill_listing', LISTING, 'agp1')).returned.text, LISTING);
  assert.equal(Object.keys(s.written).filter((f) => f.endsWith('/agp1/diet.json')).length, 0, 'the late decision is not persisted');
});
