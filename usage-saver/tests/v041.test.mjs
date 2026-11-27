// 0.4.1 (SPEC-0.4.1.md): the claude.ai connector diet for agents (item 1: pure decisions, the mod's tool.offer and
// prompt.attachment answers, its keep rules, invariant, canary, breaker, reload, telemetry); rotation in STANDARD
// (item 2); refuse-once "with-handoff" (item 3); the hunter-team rules gated on the pack (item 4); the tight Bash
// spill only below 100k of agent context (item 5); a fork's after-stub check (item 6); the mod's version in its
// heartbeat and the doctor's older-mod and repeated-error rows (item 7).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as diet from '../lib/diet.mjs';
import * as rulesLib from '../lib/rules.mjs';
import * as policy from '../lib/policy.mjs';
import * as core from '../lib/core.mjs';
import * as lifecycle from '../lib/lifecycle.mjs';
import * as ledger from '../lib/ledger.mjs';
import * as h from '../lib/handlers.mjs';
import * as profile from '../scripts/profile.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as mod from '../hooks/mod.mjs';
import { verdictPath } from '../lib/compat.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, withHunter } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, runTool, modLines, withOrigin, apiFor, breakMethod } from './mod-fake.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const SHIPPED = shippedPolicies();
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

// ================================================================ item 1: claude.ai connectors

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const DOCS_MCP = Object.freeze({ plugin: 'mcp:docs', tier: 'user' });
const conn = (server) => Object.freeze({ plugin: `mcp:claude.ai ${server}`, tier: 'user' });
// The connector tools of the user's sessions (names as Claude Code 2.1.331 spells them; texts are synthetic).
const CONN = { mcp__claude_ai_Gmail__authenticate: 'Gmail', mcp__claude_ai_Google_Drive__authenticate: 'Google Drive', mcp__claude_ai_Claude_Docs__batch: 'Claude Docs', mcp__claude_ai_Claude_Docs__read: 'Claude Docs' };
const CONN_TOOLS = Object.keys(CONN);
const provOf = (t) => (CONN[t] ? conn(CONN[t]) : t.startsWith('mcp__') ? DOCS_MCP : ENGINE);
const HEAD = '# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n';
const SEC_DOCS = '## claude.ai Claude Docs\nClaude Docs: living docs. Load the docs skill first.\nSecond line.\n';
const SEC_OTHER = '## docs\nThe docs server of another plugin: keep this text.\n';
const SEC_GMAIL = '## claude.ai Gmail\nGmail: read and send mail.';
const SEC_DRIVE = '## claude.ai Google Drive\nDrive: search and read files.\n';
const BLOCK = `${HEAD}\n${SEC_DOCS}\n${SEC_OTHER}\n${SEC_GMAIL}`;
// 0.5.0 R2.2: no shipped profile turns the connector diet on; these tests opt in.
const CONN_ON = { version: 2, profile: 'standard', prefix: { agentConnectors: 'drop-unmentioned' } };

async function describe(hooks, $, tool) {
  const e = deepFreeze({ tool, description: `D-${tool}`, provider: provOf(tool) });
  const result = { description: e.description };
  return hooks['tool.describe']($, e, async () => result);
}
async function offer(hooks, $, tool, agentId) {
  const e = deepFreeze({ tool, provider: provOf(tool), ...(agentId ? { agentId } : {}) });
  const sent = [];
  const result = { isOffered: true };
  const returned = await hooks['tool.offer']($, e, async (x) => (sent.push(x), result));
  assert.equal(sent.length, 1);
  assert.equal(sent[0], e, 'offer passes the identical event');
  if (returned !== result) assert.deepEqual(returned, { isOffered: false }, 'only isOffered: false');
  return returned === result;
}
async function attach(hooks, $, type, text, agentId) {
  const e = deepFreeze({ type, text, origin: { kind: 'engine' }, ...(agentId ? { agentId } : {}) });
  const sent = [];
  const result = { text };
  const returned = await hooks['prompt.attachment']($, e, async (x) => (sent.push(x), result));
  assert.equal(sent.length, 1);
  assert.equal(sent[0], e, 'attachment passes the identical event');
  return { result, returned };
}

// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the item 4 cases).
let packOn = false;
afterEach(() => {
  packOn = false;
});
const maybeHunter = (config) => (packOn ? withHunter(config) : config);

function setup({ profileName = 'standard', config = null, files = {}, env = {}, agents = [] } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = { ...files };
  if (config) f['/data/config.json'] = JSON.stringify(maybeHunter(config));
  else if (profileName !== null) f['/data/config.json'] = JSON.stringify(maybeHunter(JSON.parse(profile.applyChange(null, profileName))));
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...env }, files: f, agents });
  return { st, hooks, ...fk };
}

// The session's first render: the main session describes and is offered its tools, connectors included.
async function mainRender(s) {
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  for (const t of ['Read', 'Bash', 'Agent', 'mcp__docs__batch', ...CONN_TOOLS]) await describe(s.hooks, s.$, t);
  for (const t of ['Read', 'Bash', 'Agent', 'mcp__docs__batch', ...CONN_TOOLS]) assert.equal(await offer(s.hooks, s.$, t), true, `main keeps ${t}`);
}
let spawnN = 0;
async function spawnAgent(s, id, { type = 'general-purpose', prompt = 'Count the lines of README.md and reply with the number.', ...over } = {}) {
  const e = deepFreeze({ tool_use_id: `toolu_sp${++spawnN}`, subagentType: type, prompt, description: 'task', background: false, fork: false, ...over });
  await runSpawn(s.hooks, s.$, e, { agentId: id, model: 'claude-haiku-5-5' });
}
async function offersOf(s, id, tools = [...CONN_TOOLS, 'mcp__docs__batch', 'Read']) {
  const out = {};
  for (const t of tools) out[t] = await offer(s.hooks, s.$, t, id);
  return out;
}
const kept = (o) => Object.entries(o).filter(([, v]) => v).map(([k]) => k).sort();

test('item 1 pure: connectorOf by tool name or provider; mentions by name and token; definition tool lists', () => {
  assert.equal(diet.connectorOf('mcp__claude_ai_Claude_Docs__batch', null), 'claude docs');
  assert.equal(diet.connectorOf('x', conn('Google Drive')), 'google drive');
  assert.equal(diet.connectorOf('mcp__docs__batch', DOCS_MCP), null, 'another MCP server is never a connector');
  assert.equal(diet.connectorOf('Read', ENGINE), null);
  const known = ['claude docs', 'gmail', 'google drive', 'google calendar'];
  assert.deepEqual(diet.connectorMentions('Count the lines of README.md.', known).hits, []);
  const m = diet.connectorMentions('Write it into Claude-Docs, check my inbox, then mcp__claude_ai_Slack__post it; my calendar is free.', known);
  assert.deepEqual(m.hits, ['claude docs']);
  assert.deepEqual(m.tokens, ['slack']);
  assert.equal('aliases' in m, false, '0.5.0: no alias words');
  assert.deepEqual(diet.connectorMentions('save it to google_drive', known).hits, ['google drive']);
  assert.deepEqual(diet.connectorMentions('a drivers license', known).hits, [], 'a word inside another word is no mention');
  assert.deepEqual(diet.frontmatterToolNames('---\nname: x\ntools: Read, Bash, mcp__claude_ai_Gmail__authenticate\n---\nBody'), ['Read', 'Bash', 'mcp__claude_ai_Gmail__authenticate']);
  assert.deepEqual(diet.frontmatterToolNames('---\nname: x\ntools:\n  - Read\n  - "Bash"\n---\n'), ['Read', 'Bash']);
  assert.equal(diet.frontmatterToolNames('---\nname: x\n---\n'), null);
  assert.equal(diet.frontmatterToolNames('no front matter'), null);
});

test('item 1 pure: decideConnectors drops only for an agent kind with its spawn seen and its definition known; mention, use and the definition keep a server', () => {
  const mention = (text) => diet.connectorMentions(text, ['claude docs', 'gmail', 'google drive']);
  const base = { mode: 'drop-unmentioned', kind: 'subagent-oneshot', factsKnown: true, definitionKnown: true, mention: mention('Count lines.') };
  const d = diet.decideConnectors(base);
  assert.deepEqual([d.drop, d.keep, d.scanned], [true, [], ['claude docs', 'gmail', 'google drive']]);
  for (const [over, reason] of [
    [{ mode: 'keep' }, /keep/],
    [{ main: true }, /main session/],
    [{ kind: 'main-interactive' }, /kind unknown/],
    [{ factsKnown: false }, /spawn not seen/],
    [{ mention: null }, /spawn not seen/],
    [{ definitionKnown: false }, /definition could not be read/],
  ]) {
    const x = diet.decideConnectors({ ...base, ...over });
    assert.equal(x.drop, false, JSON.stringify(over));
    assert.match(x.reason, reason);
  }
  for (const kind of ['subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate']) assert.equal(diet.decideConnectors({ ...base, kind }).drop, true, kind);
  const k = diet.decideConnectors({ ...base, mention: mention('Read my Gmail.'), used: ['mcp__claude_ai_Google_Drive__search'], defTools: ['Read', 'mcp__claude_ai_Claude_Docs__read'] });
  assert.deepEqual(k.why, { gmail: 'mentioned', 'google drive': 'used-in-session', 'claude docs': 'definition' });
  // Review F1: a server prefix.keepTools keeps is kept whole (its instruction section too); a pattern for every
  // connector keeps them all. Review F4: a server the definition's own text names is kept like a spawn mention.
  const kt = diet.decideConnectors({ ...base, keepServers: diet.connectorKeeps(['mcp__claude_ai_Google_Drive__*']) });
  assert.deepEqual([kt.drop, kt.why], [true, { 'google drive': 'keepTools' }]);
  assert.equal(diet.serverDropped(kt, 'google drive'), false);
  const ktp = diet.decideConnectors({ ...base, keepServers: diet.connectorKeeps(['mcp__claude_ai_Goo*']) });
  assert.deepEqual(ktp.why, { 'google drive': 'keepTools' });
  const all = diet.decideConnectors({ ...base, keepServers: diet.connectorKeeps(['mcp__claude_ai_*']) });
  assert.deepEqual([all.drop, all.reason], [false, 'prefix.keepTools keeps every connector']);
  const dm = diet.decideConnectors({ ...base, defMention: mention('Write the summary into Claude Docs and mail it (Gmail).') });
  assert.deepEqual(dm.why, { 'claude docs': 'definition', gmail: 'definition' });
  // prefix.keepTools per tool at the offer; only scanned servers drop (a server first seen after the spawn stays).
  assert.equal(diet.connectorDrops(d, 'mcp__claude_ai_Gmail__authenticate', conn('Gmail')), true);
  assert.equal(diet.connectorDrops(d, 'mcp__claude_ai_Gmail__authenticate', conn('Gmail'), ['mcp__claude_ai_Gmail__*']), false);
  assert.equal(diet.connectorDrops(d, 'mcp__claude_ai_Slack__post', conn('Slack')), false, 'not scanned at the spawn: kept');
  assert.equal(diet.connectorDrops(d, 'mcp__docs__batch', DOCS_MCP), false);
  assert.equal(diet.connectorDrops({ ...d, drop: false }, 'mcp__claude_ai_Gmail__authenticate', conn('Gmail')), false);
  // Persisted and read back.
  assert.deepEqual(diet.parseDecision(JSON.stringify(diet.decisionRecord({ ...diet.decideAgent({ main: false, mode: 'defer', skillListing: 'names-only', kind: 'subagent-oneshot', factsKnown: true }), conn: d }))).conn.keep, []);
});

test('item 1 pure: the instruction block loses only the dropped claude.ai sections, every other byte kept; the invariant and the listing check', () => {
  const drop = (n) => ['claude docs', 'gmail'].includes(n);
  const KNOWN = new Set(['docs']);
  const s = diet.stripConnectorSections(BLOCK, drop, KNOWN);
  assert.equal(s.text, `${HEAD}\n${SEC_OTHER}`);
  assert.deepEqual([s.dropped, s.keptSections], [['claude docs', 'gmail'], 1]);
  assert.equal(diet.sectionsIntact(BLOCK, s.text, s.dropped), true);
  assert.equal(diet.sectionsIntact(BLOCK, s.text.replace('keep this', 'kept this'), s.dropped), false, 'a changed byte of a kept section');
  assert.equal(diet.sectionsIntact(BLOCK, `${HEAD}\n`, s.dropped), false, 'a non-claude.ai section lost');
  const only = diet.stripConnectorSections(`${HEAD}\n${SEC_DOCS}`, drop);
  assert.equal(only.text, null, 'nothing but the header left: the block goes');
  assert.equal(diet.sectionsIntact(`${HEAD}\n${SEC_DOCS}`, null, only.dropped), true);
  assert.equal(diet.stripConnectorSections(BLOCK, () => false, KNOWN), null, 'nothing to drop');
  assert.equal(diet.stripConnectorSections('Some other attachment\n## claude.ai Gmail\nx', drop, KNOWN), null, 'not an instruction block');
  // Review F3: a cut that could take what is not the server's is not made: a heading after a dropped section that is
  // neither a claude.ai one nor a known server (the server's own `## ` heading; an unknown server), or the engine's
  // disconnected-servers trailer (it would ride on the last section).
  const own = `${HEAD}\n## claude.ai Claude Docs\nIntro.\n## Usage\nLoad the skill first.\n\n${SEC_OTHER}`;
  assert.deepEqual(diet.stripConnectorSections(own, drop, KNOWN), { aborted: 'unknown heading after a dropped section', dropped: [] });
  assert.deepEqual(diet.stripConnectorSections(BLOCK, drop, new Set()), { aborted: 'unknown heading after a dropped section', dropped: [] }, 'the docs server not known');
  const trailer = `${BLOCK}\n\nThe following MCP servers have disconnected. Their instructions above no longer apply:\nold-server\n\nThis is ambient context.`;
  assert.deepEqual(diet.stripConnectorSections(trailer, drop, KNOWN), { aborted: 'disconnected-servers trailer', dropped: [] });
  assert.equal(diet.stripConnectorSections(`${HEAD}\n${SEC_OTHER}\n## Notes\nx`, drop, KNOWN), null, 'an unknown heading after a kept section: nothing dropped, nothing to abort');
  // Review F1: the servers prefix.keepTools keeps.
  assert.deepEqual(diet.connectorKeeps(['mcp__claude_ai_Google_Drive__*', 'mcp__claude_ai_Gmail__authenticate', 'mcp__claude_ai_Cal*', 'Read', 'mcp__docs__*']), { all: false, servers: ['google drive', 'gmail'], prefixes: ['cal'] });
  for (const k of ['*', 'mcp__*', 'mcp__claude_ai_*', 'mcp*']) assert.equal(diet.connectorKeeps([k]).all, true, k);
  assert.equal(diet.connectorKeeps(['mcp__claude_ai_']).all, false, 'an exact name keeps no tool');
  const dropped = new Set(['mcp__claude_ai_Gmail__authenticate']);
  assert.deepEqual(diet.listedDropped('The following deferred tools are now available via ToolSearch:\nRead\nmcp__claude_ai_Gmail__authenticate', dropped), ['mcp__claude_ai_Gmail__authenticate']);
  assert.deepEqual(diet.listedDropped('The following deferred tools are no longer available:\nmcp__claude_ai_Gmail__authenticate', dropped), [], 'a tool said gone is no offer');
  assert.deepEqual(diet.listedDropped('mcp__claude_ai_Gmail__authenticate_v2', dropped), []);
});

test('item 1 mod (opt-in): a general-purpose agent and a teammate lose the claude.ai tools nobody keeps; another MCP server, engine tools and the main session are untouched', async () => {
  const s = setup({ config: CONN_ON });
  await mainRender(s);
  await spawnAgent(s, 'agp1');
  assert.deepEqual(kept(await offersOf(s, 'agp1')), ['Read', 'mcp__docs__batch']);
  await spawnAgent(s, 'amate1', { type: 'teammate', name: 'mate', isTeammate: true, background: true, prompt: 'Review the parser and report to the lead.' });
  assert.deepEqual(kept(await offersOf(s, 'amate1')), ['Read', 'mcp__docs__batch']);
  // The main session after its agents: still everything.
  for (const t of CONN_TOOLS) assert.equal(await offer(s.hooks, s.$, t), true);
  const mainBlock = await attach(s.hooks, s.$, 'mcp_instructions', BLOCK);
  assert.equal(mainBlock.returned, mainBlock.result, 'main: the block passes by identity');
  // The agent's block: what the engine leaves after the offer drops is passed on; the canary passes.
  const left = await attach(s.hooks, s.$, 'mcp_instructions', `${HEAD}\n${SEC_OTHER}`, 'agp1');
  assert.equal(left.returned, left.result);
  const listing = await attach(s.hooks, s.$, 'deferred_tools_delta', 'The following deferred tools are now available via ToolSearch:\nmcp__docs__batch', 'agp1');
  assert.equal(listing.returned, listing.result);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(mod.reliabilityStateForTest().canaryDone.has('connector-drop'), 'the canary passed');
  // Telemetry after the agent's first request: counts only.
  await runStep(s.hooks, s.$, deepFreeze({ turnId: 't1', index: 0, agentId: 'agp1', model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, cache_read_input_tokens: 9000, cache_creation_input_tokens: 4000, output_tokens: 5 } });
  const ev = modLines(s.st, s.written).find((x) => x.component === 'prefix' && x.action === 'diet' && x.agent === 'agp1');
  assert.deepEqual(ev.connectors, { mode: 'drop-unmentioned', drop: true, scanned: 3, kept: 0, droppedTools: 4, blockSections: 0, blockChars: 0, reason: 'drop-unmentioned' });
  assert.equal(JSON.stringify(ev).includes('Claude Docs:'), false, 'no instruction text in telemetry');
});

test('item 1 mod: the keep rules (named, token, used by any loop before the spawn, prefix.keepTools, the definition\'s tools list) and the cases that keep everything (fork, unknown definition, spawn not seen)', async () => {
  const files = {
    '/hm/u/.claude/agents/mailer.md': '---\nname: mailer\ntools: Read, mcp__claude_ai_Gmail__authenticate\n---\nMails.',
    '/hm/u/.claude/agents/lister.md': '---\nname: lister\ntools: Read, Bash\n---\nLists.',
    '/hm/u/.claude/agents/scribe.md': '---\nname: scribe\ntools: Read, Bash\n---\nWrite each summary into Claude Docs.',
  };
  const s = setup({ config: { version: 2, profile: 'standard', prefix: { agentConnectors: 'drop-unmentioned', keepTools: ['mcp__claude_ai_Google_Drive__*'] } }, files, agents: [{ id: 'aold1', kind: 'local_agent', type: 'general-purpose' }] });
  await mainRender(s);
  await spawnAgent(s, 'a1', { prompt: 'Summarise the Gmail thread and file it in Claude Docs.' });
  // Gmail and Claude Docs by name, Google Drive by prefix.keepTools.
  assert.deepEqual(kept(await offersOf(s, 'a1')), [...CONN_TOOLS, 'Read', 'mcp__docs__batch'].sort());
  await spawnAgent(s, 'a2', { prompt: 'Use mcp__claude_ai_Claude_Docs__read to fetch the brief.' });
  assert.deepEqual(kept(await offersOf(s, 'a2')).filter((t) => t.startsWith('mcp__claude_ai_')), ['mcp__claude_ai_Claude_Docs__batch', 'mcp__claude_ai_Claude_Docs__read', 'mcp__claude_ai_Google_Drive__authenticate']);
  // The definition lists a Gmail tool: Gmail stays (its block section too).
  await spawnAgent(s, 'a3', { type: 'mailer', prompt: 'Do the task.' });
  assert.deepEqual(kept(await offersOf(s, 'a3', CONN_TOOLS)), ['mcp__claude_ai_Gmail__authenticate', 'mcp__claude_ai_Google_Drive__authenticate']);
  // A plugin's agent type or a type without a definition file: its definition may list a connector: kept.
  await spawnAgent(s, 'a4', { type: 'acme:auditor' });
  await spawnAgent(s, 'a5', { type: 'nofile-agent' });
  for (const id of ['a4', 'a5']) assert.deepEqual(kept(await offersOf(s, id, CONN_TOOLS)), CONN_TOOLS.slice().sort(), id);
  // A fork (no spawn facts) and an agent this load never saw spawn: kept.
  await spawnAgent(s, 'af1', { type: 'fork', fork: true, prompt: '<fork>' });
  for (const id of ['af1', 'aold1']) assert.deepEqual(kept(await offersOf(s, id, CONN_TOOLS)), CONN_TOOLS.slice().sort(), id);
  // Used by a loop before the spawn: kept for the agents spawned after.
  await s.hooks['tool.call'](s.$, deepFreeze({ tool: 'mcp__claude_ai_Gmail__authenticate', tool_use_id: 'u1' }), withOrigin(async () => ({ ok: true })));
  await spawnAgent(s, 'a6');
  assert.deepEqual(kept(await offersOf(s, 'a6', CONN_TOOLS)), ['mcp__claude_ai_Gmail__authenticate', 'mcp__claude_ai_Google_Drive__authenticate']);
  // A typed agent whose definition lists its tools gets no claude.ai tool from the engine, but the block: the
  // dropped sections leave it (Gmail used in the session: kept), every other byte stays.
  // Review F1: Google Drive, kept by prefix.keepTools, keeps its section too.
  await spawnAgent(s, 'a7', { type: 'lister', prompt: 'List the files.' });
  const b = await attach(s.hooks, s.$, 'mcp_instructions', `${HEAD}\n${SEC_DOCS}\n${SEC_DRIVE}\n${SEC_OTHER}\n${SEC_GMAIL}`, 'a7');
  assert.deepEqual(b.returned, { text: `${HEAD}\n${SEC_DRIVE}\n${SEC_OTHER}\n${SEC_GMAIL}` });
  await new Promise((r) => setTimeout(r, 20));
  const blk = modLines(s.st, s.written).find((x) => x.component === 'prefix' && x.action === 'connectors-block');
  assert.deepEqual([blk.sections, blk.keptSections, blk.offerDrops], [1, 3, 0]);
  // Review F4: a definition whose own text names a connector keeps it (its tools: line names none).
  await spawnAgent(s, 'a8', { type: 'scribe', prompt: 'Do the task.' });
  assert.deepEqual(kept(await offersOf(s, 'a8', CONN_TOOLS)).filter((t) => t.includes('Claude_Docs')), ['mcp__claude_ai_Claude_Docs__batch', 'mcp__claude_ai_Claude_Docs__read']);
  const b8 = await attach(s.hooks, s.$, 'mcp_instructions', `${HEAD}\n${SEC_DOCS}\n${SEC_OTHER}`, 'a8');
  assert.equal(b8.returned, b8.result, 'the Docs section stays');
  // Review F3: a dropped section followed by an unknown heading: the block goes whole, no breaker.
  await spawnAgent(s, 'a9', { type: 'lister', prompt: 'List the files.' });
  const b9 = await attach(s.hooks, s.$, 'mcp_instructions', `${HEAD}\n## claude.ai Claude Docs\nIntro.\n## Usage\nx\n\n${SEC_OTHER}`, 'a9');
  assert.equal(b9.returned, b9.result);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(modLines(s.st, s.written).find((x) => x.action === 'connectors-block-kept').why, 'unknown heading after a dropped section');
  await spawnAgent(s, 'a10', { prompt: 'Count the lines.' });
  assert.deepEqual(kept(await offersOf(s, 'a10', CONN_TOOLS)), ['mcp__claude_ai_Gmail__authenticate', 'mcp__claude_ai_Google_Drive__authenticate'], 'no breaker: new agents still drop');
});

test('item 1 review F2: only a deferred-tool listing can fail the connector canary; another attachment that names a dropped tool in its text does not trip it', async () => {
  const s = setup({ config: CONN_ON });
  await mainRender(s);
  await spawnAgent(s, 'agp1');
  assert.deepEqual(kept(await offersOf(s, 'agp1', CONN_TOOLS)), []);
  await attach(s.hooks, s.$, 'hook_additional_context', 'Earlier the lead used mcp__claude_ai_Gmail__authenticate\nmcp__claude_ai_Gmail__authenticate', 'agp1');
  await new Promise((r) => setTimeout(r, 20));
  await spawnAgent(s, 'agp2');
  assert.deepEqual(kept(await offersOf(s, 'agp2', CONN_TOOLS)), [], 'no trip: new agents still drop');
  assert.equal(mod.reliabilityStateForTest().canaryDone.has('connector-drop'), false, 'and no verdict either');
});

test('item 1 mod: STANDARD and STRONG keep every connector (0.5.0); the opt-in drops under STRONG; profile off, disabled, safe mode, prefix.agentConnectors keep and no data folder keep every connector', async () => {
  const strong = setup({ config: { ...CONN_ON, profile: 'strong' } });
  await mainRender(strong);
  await spawnAgent(strong, 'agp1');
  assert.deepEqual(kept(await offersOf(strong, 'agp1', CONN_TOOLS)), [], 'STRONG with the opt-in drops');
  for (const c of [
    { profileName: 'standard' },
    { profileName: 'strong' },
    { config: { ...CONN_ON, profile: 'off' } },
    { config: { ...CONN_ON, disabled: true } },
    { config: { ...CONN_ON, profile: 'safe' } },
    { config: { version: 2, profile: 'standard', prefix: { agentConnectors: 'keep' } } },
    { config: CONN_ON, env: { USAGE_SAVER_DATA_DIR: '' } },
  ]) {
    const s = setup(c);
    await mainRender(s);
    await spawnAgent(s, 'agp1');
    assert.deepEqual(kept(await offersOf(s, 'agp1', CONN_TOOLS)), CONN_TOOLS.slice().sort(), JSON.stringify(c));
    const b = await attach(s.hooks, s.$, 'mcp_instructions', BLOCK, 'agp1');
    assert.equal(b.returned, b.result, JSON.stringify(c));
  }
});

test('item 1 mod: the decision is written and a reload answers the same; a listing that still offers a dropped tool, a dropped tool called, or a changed section trip the breaker for new agents', async () => {
  const s = setup({ config: CONN_ON });
  await mainRender(s);
  await spawnAgent(s, 'agp1');
  assert.deepEqual(kept(await offersOf(s, 'agp1', CONN_TOOLS)), []);
  await new Promise((r) => setTimeout(r, 20));
  const saved = Object.fromEntries(Object.entries(s.written).filter(([k]) => k.endsWith('/diet.json')));
  assert.ok(Object.keys(saved).length > 0, 'decision written');
  // A reload (fresh mod state, same data folder, no spawn seen): the same answers.
  const r = setup({ config: CONN_ON, files: saved });
  await runStart(r.hooks, r.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  assert.deepEqual(kept(await offersOf(r, 'agp1', CONN_TOOLS)), []);
  // The engine's listing still offers a dropped tool: an invariant failure; new agents keep their connectors.
  await attach(s.hooks, s.$, 'deferred_tools_delta', 'The following deferred tools are now available via ToolSearch:\nmcp__claude_ai_Gmail__authenticate', 'agp1');
  await new Promise((r2) => setTimeout(r2, 20));
  await spawnAgent(s, 'agp2');
  assert.deepEqual(kept(await offersOf(s, 'agp2', CONN_TOOLS)), CONN_TOOLS.slice().sort(), 'breaker: new agents keep');
  assert.deepEqual(kept(await offersOf(s, 'agp1', CONN_TOOLS)), [], 'an agent already decided keeps its answers (its prefix never changes)');
  // A dropped tool called.
  const c = setup({ config: CONN_ON });
  await mainRender(c);
  await spawnAgent(c, 'agp1');
  await offersOf(c, 'agp1', CONN_TOOLS);
  await c.hooks['tool.call'](c.$, deepFreeze({ tool: 'mcp__claude_ai_Gmail__authenticate', tool_use_id: 'u9', agentId: 'agp1' }), withOrigin(async () => ({ ok: true })));
  await spawnAgent(c, 'agp2');
  assert.deepEqual(kept(await offersOf(c, 'agp2', CONN_TOOLS)), CONN_TOOLS.slice().sort());
  // A strip whose result would change a kept section (a lossy rewrite): the block goes as it is, the breaker trips.
  const k = setup({ config: CONN_ON });
  await mainRender(k);
  await spawnAgent(k, 'agp1', { type: 'Explore' });
  const odd = `${HEAD}\n${SEC_OTHER}\n${SEC_DOCS}\n## claude.ai Gmail\n## claude.ai Gmail\nx`;
  const a = await attach(k.hooks, k.$, 'mcp_instructions', odd, 'agp1');
  assert.equal(typeof a.returned.text === 'string' && a.returned.text.includes('keep this text'), true, 'the other server stays');
});

// ================================================================ items 2 and 4: the STANDARD cells

function resolve(facts, { prof = 'standard', config = null, overlay = null } = {}) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(maybeHunter(config)), env: { USAGE_SAVER_PROFILE: prof } });
  const cell = policy.makeCell(facts, r.config);
  return policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay });
}
const v = (res, knob) => res.knobs[knob].value;
const src = (res, knob) => res.knobs[knob].source;

test('item 2: rotation in STANDARD for teammates and resumed subagents (r025 400k / 150k advice, r05 300k, others 400k / 200k); an overlay lowers the note and wins', () => {
  const cases = [
    // 0.4.6 item 4a (the long-session replay): off for r025 teammates (the 400k mark sat on the 433k window's compaction point).
    ['claude-mythos-5-2', 'teammate', null, null, 150000],
    ['claude-fable-5-2', 'subagent-resumed', null, null, 150000], // 0.5.0 WP3 D4: the 400k mark left STANDARD with the window (was 400000, [400000])
    ['claude-opus-5-5', 'teammate', 300000, [300000], 200000],
    ['claude-haiku-5-5', 'subagent-resumed', null, null, 200000], // 0.5.0 WP3 D4 (was 400000, [400000])
  ];
  for (const [model, kind, at, note, adv] of cases) {
    const r = resolve({ model, kind });
    assert.deepEqual([v(r, 'rotate.adviceAtContext'), v(r, 'rotate.noteAtContext'), v(r, 'resume.adviceMinContext')], [at, note, adv], `${model} ${kind}`);
  }
  for (const kind of ['subagent-oneshot', 'subagent-background', 'main-interactive']) assert.equal(v(resolve({ model: 'claude-mythos-5-2', kind }), 'rotate.noteAtContext'), null, kind);
  const overlay = policy.validatePolicy({ version: 1, rules: [{ id: 'early-note', when: { kind: ['teammate'] }, set: { 'rotate.noteAtContext': [150000] } }] }, 'policy.json');
  const r = resolve({ model: 'claude-mythos-5-2', kind: 'teammate' }, { overlay });
  assert.deepEqual([v(r, 'rotate.noteAtContext'), src(r, 'rotate.noteAtContext')], [[150000], 'policy.json:early-note']);
  // STRONG keeps its 250k extra note (0.4.6 fix 1 FF3: not for r025 teammates; their resumed subagents keep it).
  assert.deepEqual(v(resolve({ model: 'claude-mythos-5-2', kind: 'teammate' }, { prof: 'strong' }), 'rotate.noteAtContext'), null);
  assert.deepEqual(v(resolve({ model: 'claude-mythos-5-2', kind: 'subagent-resumed' }, { prof: 'strong' }), 'rotate.noteAtContext'), [250000, 400000]);
});

test('item 4: the hunter-team lines and markers only while the hunter pack is enabled; members m1-..m5- and challengers r5- by name with hunter evidence (review Opus F7), hunter-* agents by type; the overlay wins', () => {
  packOn = true;
  const MARKERS = ['POC:', 'CONTROL:', 'PATHCHECK:', 'SAFETY-STOP:', 'DONE R', 'HANDOFF R'];
  const LONG3 = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'];
  for (const name of ['m1-parser', 'm5-crypto-2', 'r5-parser']) {
    const r = resolve({ model: 'claude-opus-5-5', kind: 'teammate', name, hunterText: true });
    assert.deepEqual([v(r, 'rules.pack'), v(r, 'rules.longAgentLines'), v(r, 'shape.bash.markers')], ['hunter-v2', LONG3, MARKERS], name);
  }
  // Review Opus F7: a seat name alone (another team's m1-…, spawn text unknown or without hunter words) is not enough.
  for (const hunterText of [false, undefined]) {
    const r = resolve({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm1-frontend', ...(hunterText === undefined ? {} : { hunterText }) });
    assert.deepEqual([v(r, 'rules.pack'), v(r, 'shape.bash.markers')], ['none', ['POC:', 'CONTROL:']], String(hunterText));
    assert.notEqual(src(r, 'rules.longAgentLines'), 'standard:hunter-team-members');
  }
  // A hunter-* type is evidence by itself (a hunter-finder teammate in seat m2).
  assert.equal(src(resolve({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm2-parser', agentType: 'hunter-finder' }), 'rules.pack'), 'standard:hunter-team-members');
  // What counts as hunter words in a spawn text (the hunter skill's T1/T2/T10 roles say so).
  for (const t of ['Use model claude-mythos-5-2. You are member m1 (agent a1), a hunter-finder on an authorized Acme bug bounty hunt.', 'You are the coverage critic for an authorized bug-bounty hunt.', 'Follow the hunter skill, TEAM-MODE.md.']) assert.equal(policy.hunterTextEvidence(t), true, t);
  for (const t of ['You are member m1 of the frontend team. Fix the login form.', 'Hunt down the flaky test.', '', null]) assert.equal(policy.hunterTextEvidence(t), false, String(t));
  assert.equal(policy.validatePolicy({ version: 1, rules: [{ id: 'x', when: { hunterEvidence: 'yes' }, set: { 'rules.level': 'lite' } }] }, 'policy.json').rules.length, 0, 'hunterEvidence is a checked boolean');
  const ver = resolve({ model: 'claude-opus-5-5', kind: 'subagent-oneshot', agentType: 'hunter-verifier' });
  assert.deepEqual([v(ver, 'shape.bash.markers'), src(ver, 'shape.bash.markers')], [MARKERS, 'standard:hunter-workflow-markers']);
  for (const name of ['m6-x', 'scout', 'r4-parser']) assert.deepEqual(v(resolve({ model: 'claude-opus-5-5', kind: 'teammate', name, hunterText: true }), 'shape.bash.markers'), ['POC:', 'CONTROL:'], name);
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'subagent-oneshot', name: 'm1-parser', hunterText: true }), 'rules.pack'), 'none', 'members are teammates');
  // The pack switched off: none of it.
  const off = { version: 2, rules: { packs: { hunter: { enabled: false, agentRegex: '^hunter-finder$', nameRegex: '', modelRegex: 'mythos' } } } };
  for (const facts of [{ kind: 'teammate', name: 'm1-parser', hunterText: true }, { kind: 'subagent-oneshot', agentType: 'hunter-verifier' }]) {
    const r = resolve({ model: 'claude-opus-5-5', ...facts }, { config: off });
    assert.deepEqual([v(r, 'rules.pack'), v(r, 'shape.bash.markers')], ['none', ['SAFETY-STOP:']], JSON.stringify(facts)); // 0.5.0 WP4: the pack's POC:/CONTROL: go with it
  }
  assert.deepEqual(policy.packsEnabledOf(core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(off), env: {} }).config), []);
  assert.deepEqual(policy.packsEnabledOf(DEFAULTS), [], '0.5.0 WP4: off by default (was [hunter])');
  assert.deepEqual(policy.packsEnabledOf(core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(withHunter()), env: {} }).config), ['hunter']);
  // The overlay (the example team-workflow file) still wins for the same seats.
  const EXAMPLE = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), 'utf8')), 'policy.json');
  const o = resolve({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm1-parser' }, { overlay: EXAMPLE });
  assert.equal(src(o, 'shape.bash.markers'), 'policy.json:team-members');
  assert.equal(src(o, 'rules.pack'), 'policy.json:team-members');
  // packEnabled is a checked condition.
  assert.equal(policy.validatePolicy({ version: 1, rules: [{ id: 'x', when: { packEnabled: ['nope'] }, set: { 'rules.level': 'lite' } }] }, 'policy.json').rules.length, 0);
});

test('item 4 review (Opus F7): the mod writes the spawn\'s hunter evidence into the agent record the hooks read (a hunter-* type or hunter words; never the text)', async () => {
  packOn = true;
  const s = setup();
  await mainRender(s);
  await spawnAgent(s, 'am1', { type: 'teammate', name: 'm1-parser', isTeammate: true, background: true, prompt: 'Use model claude-mythos-5-2. You are member m1 (agent am1), a hunter-finder on an authorized Acme bug bounty hunt.' });
  await spawnAgent(s, 'am2', { type: 'teammate', name: 'm1-frontend', isTeammate: true, background: true, prompt: 'You are member m1 of the frontend team. Fix the login form.' });
  await spawnAgent(s, 'am3', { type: 'hunter-verifier', prompt: 'Check the claim.' });
  await new Promise((r) => setTimeout(r, 20));
  const rec = (id) => JSON.parse(Object.entries(s.written).find(([k]) => k.endsWith(`/agents/${id}.json`))[1]);
  assert.deepEqual(['am1', 'am2', 'am3'].map((id) => rec(id).hunter), [true, false, true]);
  assert.equal(JSON.stringify(rec('am1')).includes('Acme'), false, 'no spawn text in the record');
});

test('item 3 and 1 cells: STANDARD refuses with a handoff only, keeps connectors for main; safe mode keeps both off', () => {
  for (const kind of policy.KINDS) {
    const r = resolve({ model: 'claude-opus-5-5', kind });
    assert.equal(v(r, 'resume.refuseOnce'), 'with-handoff', kind);
    assert.equal(v(r, 'prefix.agentConnectors'), 'keep', kind);
    assert.equal(v(resolve({ model: 'claude-opus-5-5', kind }, { prof: 'strong' }), 'resume.refuseOnce'), true, `${kind} STRONG`);
  }
  const safe = resolve({ model: 'claude-opus-5-5', kind: 'teammate' }, { prof: 'safe' });
  assert.deepEqual([v(safe, 'resume.refuseOnce'), v(safe, 'prefix.agentConnectors')], [false, 'keep']);
  assert.equal(policy.checkKnobValue('resume.refuseOnce', 'with-handoff'), null);
  assert.notEqual(policy.checkKnobValue('resume.refuseOnce', 'always'), null);
  assert.notEqual(policy.checkKnobValue('prefix.agentConnectors', 'drop'), null);
});

test('item 8: no lead role line in STANDARD or STRONG (the shared-brief premise is refuted); teammates keep the one-message line; an overlay naming the lead line still validates and gets it', () => {
  for (const prof of ['standard', 'strong']) {
    for (const kind of policy.KINDS) {
      const r = resolve({ model: 'claude-fable-5-2', kind, effort: 'max' }, { prof });
      assert.deepEqual(v(r, 'rules.roleLines'), kind === 'teammate' ? ['teammate-one-message'] : [], `${prof} ${kind}`);
    }
  }
  assert.equal(SHIPPED.standard.rules.some((r) => r.id === 'role-lines-lead'), false);
  assert.equal(policy.checkKnobValue('rules.roleLines', ['lead-shared-brief']), null);
  const o = policy.validatePolicy({ version: 1, rules: [{ id: 'old', when: { kind: ['main-interactive'] }, set: { 'rules.roleLines': ['lead-shared-brief'] } }] }, 'policy.json');
  assert.equal(o.rejected, false);
  assert.deepEqual(o.errors, [], 'the 0.4.0 id stays valid');
  const r = resolve({ model: 'claude-fable-5-2', kind: 'main-interactive' }, { overlay: o });
  assert.deepEqual(v(r, 'rules.roleLines'), ['lead-shared-brief']);
  assert.deepEqual(rulesLib.roleLinesFor(v(r, 'rules.roleLines')), ['lead-shared-brief']);
  assert.notEqual(policy.checkKnobValue('rules.roleLines', ['shared-brief']), null, 'unknown ids still fail');
});

// ================================================================ item 3: refuse-once with a handoff

const T0 = Date.parse('2026-11-24T10:00:00Z');
const HOUR = 3600000;
let now = T0;
const big = (ctx) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5, model: 'claude-mythos-5-2' });
function lsetup({ files = {}, config = null } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' }, files: { ...(config ? { '/data/config.json': JSON.stringify(config) } : {}), ...files }, cwd: '/w' });
  return { st, hooks, f };
}
async function lstep(s, agentId, usage) {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 3, ...(agentId ? { agentId } : {}) });
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    return { stopReason: 'end_turn', usage, toolUses: [] };
  });
  let r;
  do r = await g.next();
  while (!r.done);
}
async function lapsedMate(s, prompt, id = 'am2-z1', name = 'm2-z1', extra = {}) {
  await runStart(s.hooks, s.f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: `toolu_${id}`, subagentType: 'teammate', name, isTeammate: true, prompt, description: 'zone 1', parentModel: 'claude-opus-5-5', background: true, fork: false, ...extra }), { agentId: id, model: 'claude-mythos-5-2' });
  await lstep(s, id, big(400000));
  now = T0 + 2 * HOUR;
}
const lsend = (s, to, message = 'Open round 4.') => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: `toolu_s${now}`, to, message }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
const skipped = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'advice' && x.action === 'refuse-skipped').map((x) => x.reason);
const settle = () => new Promise((r) => setTimeout(r, 20));

test('item 3: STANDARD refuses a lapsed big agent once only when it declared a handoff file that exists (relative to the session folder, absolute, ~/); missing, empty or undeclared: the message goes, the reason logged', async () => {
  const declared = 'Work on zone z1.\nHandoff file: team/lanes/m2.md (section "Handoff")\nGo.';
  const yes = lsetup({ files: { '/w/team/lanes/m2.md': '# handoff\nstate' } });
  await lapsedMate(yes, declared);
  const r1 = await lsend(yes, 'm2-z1');
  assert.equal(r1.sent.length, 0, 'refused');
  assert.match(r1.returned.deny, /^usage-saver: not sent, asked once\./);
  assert.equal((await lsend(yes, 'm2-z1')).sent.length, 1, 'the repeat passes');
  for (const [p, file] of [['/srv/h/m2.md', '/srv/h/m2.md'], ['~/notes/m2.md', '/hm/u/notes/m2.md']]) {
    const s = lsetup({ files: { [file]: 'x' } });
    await lapsedMate(s, `Task.\nHandoff file: ${p}\n`);
    assert.equal((await lsend(s, 'm2-z1')).sent.length, 0, p);
  }
  for (const [name, files, prompt, reason] of [
    ['missing', {}, declared, 'handoff-missing'],
    ['empty', { '/w/team/lanes/m2.md': '' }, declared, 'handoff-missing'],
    ['a folder', { '/w/team/lanes/m2.md/x': 'y' }, declared, 'handoff-missing'],
    ['undeclared', { '/w/team/lanes/m2.md': 'x' }, 'Work on zone z1. Go.', 'no-handoff'],
  ]) {
    const s = lsetup({ files });
    await lapsedMate(s, prompt);
    const r = await lsend(s, 'm2-z1');
    assert.equal(r.sent.length, 1, `${name}: sent`);
    assert.equal(r.returned.deny, undefined, name);
    await settle();
    assert.ok(skipped(s).includes(reason), `${name}: ${skipped(s)}`);
  }
  // Review F5: an agent spawned in a worktree works in another folder: its relative path is not resolved from the
  // session's folder (sent, `handoff-missing`); an absolute path still counts.
  const wt = lsetup({ files: { '/w/team/lanes/m2.md': 'x' } });
  await lapsedMate(wt, declared, 'am2-z1', 'm2-z1', { isolation: 'worktree' });
  assert.equal((await lsend(wt, 'm2-z1')).sent.length, 1, 'worktree, relative: sent');
  await settle();
  assert.ok(skipped(wt).includes('handoff-missing'), String(skipped(wt)));
  const wa = lsetup({ files: { '/srv/h/m2.md': 'x' } });
  await lapsedMate(wa, 'Task.\nHandoff file: /srv/h/m2.md\n', 'am2-z1', 'm2-z1', { isolation: 'worktree' });
  assert.equal((await lsend(wa, 'm2-z1')).sent.length, 0, 'worktree, absolute: refused');
  // The default exempt prefixes pass with the handoff present.
  for (const m of ['SAFETY-STOP: stop writing', 'OPERATOR NOTE: new scope', 'BRIEF CHANGE: zone 2', 'SHUTDOWN now']) {
    const s = lsetup({ files: { '/w/team/lanes/m2.md': 'x' } });
    await lapsedMate(s, declared);
    assert.equal((await lsend(s, 'm2-z1', m)).sent.length, 1, m);
  }
  // STRONG (refuseOnce true) refuses without a handoff, as in 0.4.0; an explicit false is off.
  const strong = lsetup({ config: { version: 2, profile: 'strong' } });
  await lapsedMate(strong, 'Work on zone z1. Go.');
  assert.equal((await lsend(strong, 'm2-z1')).sent.length, 0);
  const off = lsetup({ config: { version: 2, resume: { refuseOnce: false } }, files: { '/w/team/lanes/m2.md': 'x' } });
  await lapsedMate(off, declared);
  assert.equal((await lsend(off, 'm2-z1')).sent.length, 1);
});

test('item 3: staleWakeDecision with-handoff: refuse needs a declared path (the file check is the mod\'s); true refuses without one', () => {
  const rec = { id: 'a', name: 'm2', kind: 'teammate', ctx: 400000, ttl: '1h', lastAt: T0, status: 'idle', handoff: null, model: 'claude-mythos-5-2', requests: 3 };
  const knobs = { adviceMin: 150000, refuseOnce: 'with-handoff', refuseMin: 200000 };
  const late = T0 + 2 * HOUR;
  const none = ledger.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: true, prices: null });
  assert.deepEqual([none.refuse, none.skip], [false, 'no-handoff']);
  const withPath = ledger.staleWakeDecision({ rec: { ...rec, handoff: { path: 'team/m2.md' } }, now: late, knobs, running: false, interactive: true, prices: null });
  assert.deepEqual([withPath.refuse, withPath.needsHandoffFile], [true, 'team/m2.md']);
  const always = ledger.staleWakeDecision({ rec, now: late, knobs: { ...knobs, refuseOnce: true }, running: false, interactive: true, prices: null });
  assert.equal(always.refuse, true);
});

// ================================================================ item 5: tight Bash spill below 100k

test('item 5: an agent\'s Bash output spills at 4k below 100k of its context (the ledger mirror), at 8k from 100k and when the context is unknown; main keeps 8k', () => {
  const base = tmpDir('ms-v041-bash-');
  try {
    const data = path.join(base, 'data');
    const pad = path.join(base, 'pad');
    fs.mkdirSync(pad, { recursive: true });
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => 1_000_000 });
    const out = Array.from({ length: 100 }, (_, i) => `entry ${String(i).padStart(5, '0')} ${'.'.repeat(50)}`).join('\n') + '\n'; // ~6k chars
    let n = 0;
    const bash = (who) => h.runHook('post-bash', { session_id: 'sess-1', cwd: base, scratchpad_dir: pad, tool_name: 'Bash', tool_use_id: `toolu_${++n}`, tool_input: { command: './run.sh' }, tool_response: { stdout: out, stderr: '', interrupted: false, isImage: false }, ...who }, ctx);
    const acted = (o) => !!(o && o.hookSpecificOutput && o.hookSpecificOutput.updatedToolOutput);
    const agent = { agent_id: 'g1', agent_type: 'general-purpose' };
    const mirror = (c) => write(path.join(data, 'state', core.shortId('sess-1'), 'ledger.json'), JSON.stringify({ v: ledger.LEDGER_SCHEMA, session: 'sess-1', savedAt: 1, pid: null, mainKind: 'main-interactive', agents: [{ id: 'g1', ctx: c }] }));
    assert.equal(acted(bash(agent)), false, 'no mirror: context unknown, not tight');
    mirror(80000);
    assert.equal(h.agentContextOf(ctx, { session_id: 'sess-1', agent_id: 'g1' }), 80000);
    assert.equal(acted(bash(agent)), true, '80k: tight (4k)');
    const ev = readEvents(data).filter((e) => e.component === 'spill').at(-1);
    assert.equal(ev.tight, true);
    assert.equal(ev.sources['shape.bash.tight'], 'standard:agents-tight-small');
    mirror(150000);
    assert.equal(acted(bash(agent)), false, '150k: 8k');
    mirror(99999);
    assert.equal(acted(bash(agent)), true, 'just below 100k');
    assert.equal(acted(bash({})), false, 'main: 8k');
    // A mirror of another session or an unknown agent: unknown.
    write(path.join(data, 'state', core.shortId('sess-1'), 'ledger.json'), JSON.stringify({ v: ledger.LEDGER_SCHEMA, session: 'sess-2', agents: [{ id: 'g1', ctx: 80000 }] }));
    assert.equal(h.agentContextOf(ctx, { session_id: 'sess-1', agent_id: 'g1' }), null);
    assert.equal(h.agentContextOf(ctx, { session_id: 'sess-1', agent_id: 'g9' }), null);
    write(path.join(data, 'state', core.shortId('sess-1'), 'ledger.json'), '{broken');
    assert.equal(h.agentContextOf(ctx, { session_id: 'sess-1', agent_id: 'g1' }), null);
    assert.equal(acted(bash(agent)), false);
  } finally {
    rm(base);
  }
});

test('item 5: a request that moves an agent into another context band writes the mirror at once (the 2 s throttle would hide it from the Bash hook); within a band the throttle stands', async () => {
  const s = lsetup();
  await runStart(s.hooks, s.f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_g', subagentType: 'general-purpose', prompt: 'Read the files.', description: 'read', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  const mirrorCtx = () => {
    const k = Object.keys(s.f.written).find((x) => x.endsWith('/ledger.json'));
    const m = k ? JSON.parse(s.f.written[k]) : null;
    const a = m ? m.agents.find((x) => x.id === 'ag1') : null;
    return a ? a.ctx : null;
  };
  const stepAt = async (ctx) => {
    const e = Object.freeze({ turnId: `t${now}`, index: 0, agentId: 'ag1', model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
    const g = s.hooks['turn.step'](s.f.$, e, async function* () {
      return { stopReason: 'tool_use', usage: { input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_5m_input_tokens: 1000, output_tokens: 5 }, toolUses: [] };
    });
    let r;
    do r = await g.next();
    while (!r.done);
    await settle();
  };
  await stepAt(30000);
  assert.equal(mirrorCtx(), 30000, 'first band: written');
  now += 500;
  await stepAt(45000);
  assert.equal(mirrorCtx(), 30000, 'same band within 2 s: throttled');
  now += 500;
  await stepAt(98000);
  assert.equal(mirrorCtx(), 98000, '50-100k: written at once');
  now += 500;
  await stepAt(101000);
  assert.equal(mirrorCtx(), 101000, '100k crossed: written at once');
});

test('probe finding: a Read of a file that does not exist yet passes to the engine without an error (it no longer counts against the read breaker); other stat failures still do', async () => {
  for (const [name, broken, errors] of [['missing', null, 0], ['unreadable', 'eacces', 1]]) {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/data/config.json': profile.applyChange(null, 'standard') } });
    await runStart(hooks, f.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
    const $ = broken ? breakMethod(f.$, 'fs.stat', broken) : f.$;
    const r = await runTool(hooks, $, deepFreeze({ tool: 'Read', tool_use_id: 'u1', file_path: '/w/team/handoff-m1.md', agentId: 'a1' }));
    assert.equal(r.sent.length, 1, name);
    assert.equal(r.returned, r.result, `${name}: the engine's answer`);
    await new Promise((x) => setTimeout(x, 20));
    assert.equal(modLines(st, f.written).filter((x) => x.component === 'error' && x.action === 'tool.call').length, errors, name);
  }
});

// ================================================================ item 6: a fork's after-stub check

// A history: `big` requests with 30k-char results after a 60-request head of small ones, then the answer.
function history() {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let n = 0; n < 65; n++) {
    const id = `toolu_r${n}`;
    const sz = n < 60 ? 1500 : 30000;
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Read', input: { file_path: `/w/f${n}.py` } }], handle: `a${n}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, isError: false, text: `result ${n}\n${'x'.repeat(sz)}` }], handle: `u${n}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}
async function forkStub({ fork = true, after = [] }) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' }, files: { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 }, compaction: { onAuto: 'stub', keepRecentRequests: 1 } }) } }); // 0.5.0 WP3 D11 (setup moved): an automatic stub needs a known window; STANDARD sets none
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runSpawn(hooks, f.$, Object.freeze({ subagentType: fork ? 'fork' : 'general-purpose', fork, prompt: 'p', description: 'd', background: false }), { agentId: 'afk1', model: 'claude-haiku-5-5' });
  // The fork's first request reads its parent's whole history (not its own system prompt and tools).
  await runStep(hooks, f.$, Object.freeze({ turnId: 'f0', index: 0, agentId: 'afk1', model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 80000, cache_creation_input_tokens: 3000 } });
  const e = Object.freeze({ trigger: 'auto', agentId: 'afk1', messages: history() });
  apiFor(f.$, e);
  const sent = [];
  await hooks['session.compact'](f.$, e, async (x) => (sent.push(x), { messages: [] }));
  assert.equal(sent.length, 0, 'answered with stubs');
  let i = 1;
  for (const usage of after) await runStep(hooks, f.$, Object.freeze({ turnId: `f${i}`, index: 0, agentId: 'afk1', model: 'claude-haiku-5-5', messageCount: 40 + i++ }), { usage });
  await new Promise((r) => setTimeout(r, 30));
  void st;
  return ['verified', 'tripped'].filter((k) => f.written[verdictPath('/data', '2.1.330', 'compaction-stub', k)]);
}

test('item 6: a fork\'s first request after the stub (its system prompt rebuilt: read 0, wrote all) is no verdict; its next request decides a fail only (read the prompt: no verified verdict, review F6; read nothing again: fail); a non-fork is judged at once as before', async () => {
  const r18 = { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 154484 };
  assert.deepEqual(await forkStub({ after: [r18] }), [], 'the rebuilt prompt alone: no verdict');
  assert.deepEqual(await forkStub({ after: [r18, { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 154484, cache_creation_input_tokens: 1038 }] }), [], 'review F6: prefix stability only, no verified verdict');
  assert.deepEqual(await forkStub({ after: [r18, { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 155000 }] }), ['tripped']);
  assert.deepEqual(await forkStub({ fork: false, after: [r18] }), ['tripped'], 'a plain subagent that read nothing: fail at once');
  // The fork marker on the agent record.
  const st = mod.resetForTest(() => 1);
  st.agents.set('x', { fork: true });
  st.agents.set('y', { type: 'fork' });
  st.agents.set('z', { type: 'general-purpose', fork: false });
  assert.deepEqual(['x', 'y', 'z', 'main', 'nope'].map((id) => mod.isForkLoop(st, id)), [true, true, false, false, false]);
});

// ================================================================ item 7: versions and repeated errors

test('item 7: the mod\'s own version equals plugin.json and rides in the heartbeat', async () => {
  const pj = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(mod.MOD_VERSION, pj.version);
  const s = setup();
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  await new Promise((r) => setTimeout(r, 20));
  const hb = Object.entries(s.written).filter(([k]) => /\/state\/(mod-pid-[^/]+\.json|[^/]+\/mod\.json)$/.test(k)).map(([, t]) => lifecycle.parseHeartbeat(t)).filter(Boolean);
  assert.ok(hb.length > 0, 'a heartbeat written');
  for (const x of hb) assert.equal(x.modVersion, mod.MOD_VERSION);
});

test('item 7 pure: version order, error signatures, sessions repeating one error', () => {
  assert.equal(doctor.versionOlder('0.4.0', '0.4.1'), true);
  assert.equal(doctor.versionOlder('0.2.1', '0.4.1'), true);
  assert.equal(doctor.versionOlder('0.4.1', '0.4.1'), false);
  assert.equal(doctor.versionOlder('0.10.0', '0.4.1'), false);
  assert.equal(doctor.versionOlder('garbage', '0.4.1'), false);
  assert.equal(doctor.errorSignature("TypeError: x (evaluating 'c.inject.textFile')\n    at validateConfig ([source:8]:300:15)"), "TypeError: x (evaluating 'c.inject.textFile')");
  assert.equal(doctor.errorSignature('timed out after 1200 ms'), doctor.errorSignature('timed out after 800 ms'));
  const nowMs = Date.parse('2026-11-25T12:00:00Z');
  const sigs = new Map([
    ['s1|A', { count: 717, first: nowMs - 20 * HOUR, last: nowMs - 2 * HOUR, actions: { 'turn.step': 655 }, config: true }],
    ['s1|B', { count: 30, first: nowMs - 3 * HOUR, last: nowMs - HOUR, actions: { x: 30 }, config: false }],
    ['s2|A', { count: 19, first: nowMs - HOUR, last: nowMs, actions: { x: 19 }, config: false }],
    ['s3|A', { count: 500, first: nowMs - 5 * 24 * HOUR, last: nowMs - 3 * 24 * HOUR, actions: { x: 500 }, config: false }],
  ]);
  const rep = doctor.repeatedErrorSessions(sigs, nowMs);
  assert.deepEqual(rep.map((x) => [x.session, x.signature, x.count]), [['s1', 'A', 717]], 'one row per session (its most repeated error); under 20 or ended over a day ago: none');
});

test('item 7 doctor: a running session on an older mod is told to restart; a session whose mod repeats one error is named with its project, count and span; a dead process is not listed', () => {
  const base = tmpDir('ms-v041-doc-');
  // 0.4.2: the "new" mod is the installed plugin's own version (read, not pinned).
  const CUR = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    const nowMs = Date.now();
    const sess = '00000000-0000-4000-8000-000000000002';
    write(path.join(cfg, 'projects', '-home-u-proj', `${sess}.jsonl`), '{}\n');
    const hb = (pid, session, modVersion, pluginVersion) => JSON.stringify(lifecycle.makeHeartbeat({ plan: { sessionId: session, pid, procStart: '1', outcome: 'applied', decisions: [] }, pluginVersion, modVersion, nowMs: nowMs - 60000 }));
    write(path.join(data, 'state', 'mod-pid-111.json'), hb('111', 'aaaa-old', null, '0.4.0'));
    write(path.join(data, 'state', 'mod-pid-222.json'), hb('222', 'bbbb-new', CUR, CUR));
    write(path.join(data, 'state', 'mod-pid-333.json'), hb('333', 'cccc-dead', '0.3.0', '0.3.0'));
    const lines = [];
    for (let i = 0; i < 25; i++) lines.push(JSON.stringify({ ts: new Date(nowMs - (25 - i) * 60000).toISOString(), session: sess, agent: null, agentType: null, component: 'error', action: i < 3 ? 'agent.spawn' : 'turn.step', message: "TypeError: undefined is not an object (evaluating 'c.inject.textFile')\n    at validateConfig ([source:8]:300:15)" }));
    write(path.join(data, 'events.jsonl'), lines.join('\n') + '\n');
    const alive = (pid) => (pid === '333' ? false : true);
    const mods = doctor.runningMods(data, alive);
    assert.deepEqual(mods.map((m) => [m.pid, m.version]).sort(), [['111', '0.4.0'], ['222', CUR]]);
    const d = doctor.diagnose({ args: { ...doctor.parseArgs(['--data', data]), procAlive: alive }, env: { HOME: base, CLAUDE_CONFIG_DIR: cfg }, nowMs, selftest: false });
    const row = (c) => d.rows.find((x) => x.check === c);
    const older = row('older mods');
    assert.equal(older.level, 'note');
    assert.match(older.detail, /session aaaa-old… \(pid 111\) runs mod 0\.4\.0/);
    assert.doesNotMatch(older.detail, /bbbb-new|cccc-dead/);
    assert.match(older.fix, new RegExp(`restart those sessions to load ${CUR.replace(/\./g, '\\.')}`));
    const rep = row('repeated errors');
    assert.equal(rep.level, 'warn');
    assert.match(rep.detail, /session 00000000… \(project -home-u-proj\): 25x config error \(turn\.step 22, agent\.spawn 3\) "TypeError: undefined is not an object \(evaluating 'c\.inject\.textFile'\)"/);
    assert.match(rep.detail, /its levers were inert all that time/);
    assert.match(rep.fix, new RegExp(`restart that session to load ${CUR.replace(/\./g, '\\.')}`));
    assert.notEqual(d.overall, 'RED', 'report only');
    const formatted = doctor.formatDoctor(d);
    assert.match(formatted, /older mods/);
    // Nothing old and nothing repeated: no rows.
    const clean = path.join(base, 'clean');
    write(path.join(clean, 'state', 'mod-pid-222.json'), hb('222', 'bbbb-new', CUR, CUR));
    const d2 = doctor.diagnose({ args: { ...doctor.parseArgs(['--data', clean]), procAlive: alive }, env: { HOME: base, CLAUDE_CONFIG_DIR: cfg }, nowMs, selftest: false });
    assert.equal(d2.rows.some((x) => x.check === 'older mods' || x.check === 'repeated errors'), false);
  } finally {
    rm(base);
  }
});

test('review Opus F9/F10 doctor: refuse-once mode resolved for a teammate cell (rule `when` and order count); off Linux only a recent heartbeat is a running mod; "levers were inert" only for a config error', () => {
  const base = tmpDir('ms-v041-doc2-');
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    const nowMs = Date.now();
    const lifeRow = (extra = {}) => {
      const d = doctor.diagnose({ args: { ...doctor.parseArgs(['--data', data]), procAlive: () => true }, env: { HOME: base, CLAUDE_CONFIG_DIR: cfg, ...extra }, nowMs, selftest: false });
      return d.rows.find((x) => x.check === 'lifecycle').detail;
    };
    fs.mkdirSync(data, { recursive: true });
    assert.match(lifeRow(), /refuse-once on for agents that declared a handoff file that exists/);
    // An overlay rule that sets true only for main sessions changes nothing for teammates (the old scan said "on").
    write(path.join(data, 'policy.json'), JSON.stringify({ version: 1, rules: [{ id: 'main-only', when: { kind: ['main-interactive'] }, set: { 'resume.refuseOnce': true } }] }));
    assert.match(lifeRow(), /refuse-once on for agents that declared a handoff file/);
    // One for Opus teammates only: both are said.
    write(path.join(data, 'policy.json'), JSON.stringify({ version: 1, rules: [{ id: 'opus', when: { family: ['opus'], kind: ['teammate'] }, set: { 'resume.refuseOnce': true } }] }));
    assert.match(lifeRow(), /refuse-once Fable teammates on for agents that declared a handoff file .*, Opus teammates on \(never in claude -p/);
    // A later rule switching it off for every cell wins (the old scan preferred any `true`).
    write(path.join(data, 'policy.json'), JSON.stringify({ version: 1, rules: [{ id: 'on', when: {}, set: { 'resume.refuseOnce': true } }, { id: 'off', when: {}, set: { 'resume.refuseOnce': false } }] }));
    assert.match(lifeRow(), /refuse-once off \(opt in/);
    fs.rmSync(path.join(data, 'policy.json'));
    // F10: alive unknown (not Linux): a fresh heartbeat counts, a two-day-old one does not.
    const hb = (pid, at) => JSON.stringify(lifecycle.makeHeartbeat({ plan: { sessionId: `s-${pid}`, pid, procStart: '1', outcome: 'applied', decisions: [] }, pluginVersion: '0.4.0', modVersion: '0.4.0', nowMs: at }));
    write(path.join(data, 'state', 'mod-pid-411.json'), hb('411', nowMs - 60000));
    write(path.join(data, 'state', 'mod-pid-412.json'), hb('412', nowMs - 2 * 86400000));
    assert.deepEqual(doctor.runningMods(data, () => null, 300, nowMs).map((m) => m.pid), ['411']);
    assert.deepEqual(doctor.runningMods(data, () => true, 300, nowMs).map((m) => m.pid).sort(), ['411', '412'], 'alive known: age does not matter');
    // F10: a repeated error that is not a config error is not called inert levers.
    const sess = 'e5e5e5e5-1111-2222-3333-444455556666';
    const lines = [];
    for (let i = 0; i < 22; i++) lines.push(JSON.stringify({ ts: new Date(nowMs - (22 - i) * 60000).toISOString(), session: sess, component: 'error', action: 'tool.call', message: 'EACCES: permission denied, open /x/y' }));
    write(path.join(data, 'events.jsonl'), lines.join('\n') + '\n');
    const d = doctor.diagnose({ args: { ...doctor.parseArgs(['--data', data]), procAlive: () => null }, env: { HOME: base, CLAUDE_CONFIG_DIR: cfg }, nowMs, selftest: false });
    const rep = d.rows.find((x) => x.check === 'repeated errors');
    assert.match(rep.detail, /22x error \(tool\.call 22\)/);
    assert.doesNotMatch(rep.detail, /inert/);
    assert.match(rep.detail, /each failing call passed through unchanged/);
  } finally {
    rm(base);
  }
});
