import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.mjs';
import { DEFAULTS, clone, HUNTER_DEFAULTS } from './helpers.mjs';

// The pack's values (HUNTER_DEFAULTS) with the switch on: the 0.4.6 config these tests were written against.
const hunterOn = () => { const x = clone(HUNTER_DEFAULTS); x.rules.packs.hunter.enabled = true; return x; };
test('targetMatch', () => {
  const cfg = hunterOn();
  assert.equal(c.targetMatch({ agentType: 'hunter-finder', model: null }, cfg), 'type');
  assert.equal(c.targetMatch({ agentType: ['teammate', 'hunter-finder'], model: null }, cfg), 'type');
  assert.equal(c.targetMatch({ agentType: ['teammate', 'hunter-verifier'], model: 'claude-opus-5-5' }, cfg), null, 'other hunter roles are not targeted by default');
  assert.equal(c.targetMatch({ agentType: 'mythos-A', model: 'claude-mythos-5-2' }, cfg), 'model');
  assert.equal(c.targetMatch({ agentType: 'mythos-A', model: null }, cfg), null);
  const pack = (over) => {
    const x = hunterOn();
    x.rules.packs.hunter = { ...x.rules.packs.hunter, ...over };
    return x;
  };
  assert.equal(c.targetMatch({ agentType: 'mythos-A', model: 'claude-mythos-5-2' }, pack({ modelRegex: '' })), null);
  assert.equal(c.targetMatch({ agentType: 'x', model: 'claude-haiku-5-5' }, pack({ modelRegex: '(' })), null);
  // G6: the name route. agentRegex keeps its 0.2.x meaning (any name the agent goes by); nameRegex
  // looks at names only; a disabled pack targets nothing.
  assert.equal(c.targetMatch({ agentType: ['teammate', 'm1-parser'], name: ['m1-parser'], model: 'claude-opus-5-5' }, cfg), null, 'no name route by default');
  assert.equal(c.targetMatch({ agentType: ['teammate', 'm1-parser'], name: ['m1-parser'], model: 'claude-opus-5-5' }, pack({ nameRegex: '^m[1-5]-' })), 'name');
  assert.equal(c.targetMatch({ agentType: ['m1-parser'], name: [], model: null }, pack({ nameRegex: '^m[1-5]-' })), null, 'a type is not a name');
  assert.equal(c.targetMatch({ agentType: 'hunter-finder', name: 'm1-x', model: 'claude-mythos-5-2' }, pack({ nameRegex: '^m1-' })), 'type', 'type is checked first, then name, then model');
  assert.equal(c.targetMatch({ agentType: 'hunter-finder', model: 'claude-mythos-5-2' }, pack({ enabled: false })), null);
});

test('detectHunterAgent: finds instructions to follow a hunter agent definition', () => {
  const re = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  assert.equal(c.detectHunterAgent('Follow ~/.claude/agents/hunter-finder.md for this assignment.', re), 'hunter-finder');
  // 0.4.5 FA2: `Read <definition>` is a task about the file, not a role; the Windows path still counts after `Follow`.
  assert.equal(c.detectHunterAgent('Follow C:\\Users\\Admin\\.claude\\agents\\hunter-verifier.md first.', re), 'hunter-verifier');
  assert.equal(c.detectHunterAgent('Read C:\\Users\\Admin\\.claude\\agents\\hunter-verifier.md first.', re), null);
  assert.equal(c.detectHunterAgent('Follow the hunter-critic agent definition and check wave 2.', re), 'hunter-critic');
  assert.equal(c.detectHunterAgent('Use the `hunter-re` definition.', re), 'hunter-re');
  assert.equal(c.detectHunterAgent('You are hunter-finder. Hunt units U1-U4.', re), 'hunter-finder');
  assert.equal(c.detectHunterAgent('Act as the hunter-finder.', re), 'hunter-finder');
  assert.equal(c.detectHunterAgent('Summarize what hunter-finder found yesterday.', re), null);
  assert.equal(c.detectHunterAgent('Write unit tests for the parser.', re), null);
  assert.equal(c.detectHunterAgent('', re), null);
  assert.equal(c.detectHunterAgent('You are hunter-finder.', '('), null);
});

test('spawnGuardDecision: denies only generic types with a hunter definition that exists', () => {
  const g = HUNTER_DEFAULTS.spawnGuard;
  const exists = (n) => n === 'hunter-finder';
  const prompt = 'Follow ~/.claude/agents/hunter-finder.md. Hunt units U1-U3.';
  const d = c.spawnGuardDecision({ subagent_type: 'general-purpose', prompt }, g, exists);
  assert.equal(d.deny, true);
  assert.equal(d.agent, 'hunter-finder');
  assert.ok(d.message.includes('subagent_type "hunter-finder"'));
  assert.ok(d.message.includes('lacks a tool this task needs'));
  assert.equal(c.spawnGuardDecision({ prompt }, g, exists).deny, true, 'omitted type means general-purpose');
  assert.equal(c.spawnGuardDecision({ subagent_type: 'claude', prompt }, g, exists).deny, true);
  assert.equal(c.spawnGuardDecision({ subagent_type: 'hunter-finder', prompt }, g, exists).reason, 'specific-type');
  assert.equal(c.spawnGuardDecision({ subagent_type: 'Explore', prompt }, g, exists).reason, 'specific-type');
  assert.equal(c.spawnGuardDecision({ subagent_type: 'general-purpose', prompt: 'Refactor the parser.' }, g, exists).reason, 'no-hunter-definition');
  assert.equal(c.spawnGuardDecision({ subagent_type: 'general-purpose', prompt: 'You are hunter-ghost.' }, g, exists).reason, 'definition-missing');
  assert.equal(c.spawnGuardDecision({ subagent_type: 'general-purpose', prompt: 'You are hunter-ghost.' }, { ...g, requireDefinitionFile: false }, exists).deny, true);
  assert.equal(c.spawnGuardDecision(null, g, exists).deny, false);
});

test('C1 rule block v2: byte-stable, short, plain, precedence first, markers, floor verbatim', () => {
  const a = c.buildRuleBlock(DEFAULTS);
  const b = c.buildRuleBlock(clone(DEFAULTS));
  assert.equal(a, b);
  assert.ok(a.length <= 2700, `rule block is ${a.length} chars`);
  const lines = a.split('\n');
  assert.equal(lines[1], '- Where these notes differ from the spawn prompt or the floor at the end, the spawn prompt and the floor apply. The notes never mean fewer hypotheses, a skipped sibling, error or batch path, an unfinished disposition, or a PoC without its control run.');
  assert.ok(a.includes('- Attack and control runs print their own marker lines starting `POC:` and `CONTROL:`, so one grep shows both results, and spill summaries keep those lines.'));
  assert.equal(lines[lines.length - 1], 'The floor that is never cut: reading the assigned code, the sandbox run, the path check, the control, the evidence files, and every program rule. Every candidate is reported with its confidence.');
  assert.ok(a.includes('A JSON result file is written in one Write call.'));
  assert.ok(a.includes('evidence lines up to a cap (it says when the file holds more)'));
  for (const w of a.match(/\b[A-Z]{2,}\b/g) || []) assert.ok(['API', 'JSON', 'POC', 'CONTROL'].includes(w), `no all-caps emphasis: ${w}`);
  assert.ok(!/explain your reasoning|show your reasoning|think step by step|write out your (reasoning|thinking)/i.test(a));
  assert.ok(!/\bIMPORTANT\b|\bMUST\b|\bNEVER\b/.test(a));
  // The marker lines the block names are evidence lines for C3.
  assert.equal(c.evidenceKind('POC: balance after 1000'), 'marker');
  assert.equal(c.evidenceKind('  CONTROL: balance after 0'), 'marker');
});

test('C1 rule block: factual statements, not commands (no line opens with an imperative)', () => {
  const imperative = /^(-\s+)?(Do|Don't|Decide|Write|View|Read|Cite|Stop|Check|Send|Keep|Report|Use|Run|Grep|Never|Always|Make|Avoid|Follow|Ensure)\b/;
  for (const line of c.buildRuleBlock(DEFAULTS).split('\n')) assert.ok(!imperative.test(line), line);
  assert.ok(!/\byou\b|\byour\b/i.test(c.buildRuleBlock(DEFAULTS)), 'no second-person commands');
});

test('detectHunterAgent: maintenance work on a definition is not a spawn that follows it', () => {
  const re = HUNTER_DEFAULTS.spawnGuard.agentNameRegex;
  const g = HUNTER_DEFAULTS.spawnGuard;
  for (const p of [
    'Review ~/.claude/agents/hunter-finder.md for contradictions with HUNTING.md and edit it in place.',
    'Diff ~/.claude/agents/hunter-verifier.md against the v1 copy and summarize changes.',
    'Read the hunter-finder prompt in prompts/finder-u3.md and check it against the prompt style checklist.',
    'Edit the hunter-critic agent definition so the wave rule matches TEAM-MODE.md.',
    'Validate agents/hunter-re.md against the frontmatter schema.',
  ]) {
    assert.equal(c.detectHunterAgent(p, re), null, p);
    assert.equal(c.spawnGuardDecision({ subagent_type: 'general-purpose', prompt: p }, g, () => true).deny, false, p);
  }
  assert.equal(c.detectHunterAgent('Follow ~/.claude/agents/hunter-finder.md. Audit units U1-U3 of the vault contract.', re), 'hunter-finder', 'a hunt that audits code is still a hunt');
  assert.equal(c.detectHunterAgent('Audit the vault contract following agents/hunter-finder.md.', re), 'hunter-finder');
});

test('C1 rule block: outline and spill lines follow the config', () => {
  const cfg = hunterOn();
  cfg.shape.read.enabled = false;
  cfg.shape.bash.enabled = false;
  const t = c.buildRuleBlock(cfg);
  assert.ok(!t.includes('outline'));
  assert.ok(!t.includes('saved to a file'));
  assert.ok(!t.includes('spill summaries'));
  assert.ok(t.includes('so one grep shows both results.'));
  assert.ok(t.includes('The floor that is never cut'));
  assert.ok(c.buildRuleBlock(DEFAULTS).includes('outline'));
  assert.ok(c.buildRuleBlock(DEFAULTS).includes('saved to a file'));
});

test('makeEvent fills the common fields', () => {
  const e = c.makeEvent({ session_id: 's', agent_id: 'a', agent_type: 't' }, 'spill', 'spill', { chars: 1 });
  assert.equal(e.session, 's');
  assert.equal(e.agent, 'a');
  assert.equal(e.agentType, 't');
  assert.equal(e.component, 'spill');
  assert.equal(e.chars, 1);
  assert.match(e.ts, /^\d{4}-\d\d-\d\dT/);
  assert.equal(c.makeEvent(null, 'x', 'y').session, null);
});

test('guessSpawnModel follows Claude Code: forced env, call, definition, default env, parent', () => {
  const g = (o) => c.guessSpawnModel({ subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'claude-opus-5-5', ...o });
  assert.deepEqual(g({ envModel: 'claude-mythos-5-2', envForce: '1', callModel: 'haiku', definitionModel: 'sonnet' }), { model: 'claude-mythos-5-2', source: 'env-forced' });
  assert.deepEqual(g({ envModel: 'claude-mythos-5-2', callModel: 'haiku', definitionModel: 'sonnet' }), { model: 'haiku', source: 'call' });
  assert.deepEqual(g({ envModel: 'claude-mythos-5-2', definitionModel: 'claude-mythos-5-2' }), { model: 'claude-mythos-5-2', source: 'definition' });
  assert.deepEqual(g({ envModel: 'claude-mythos-5-2', definitionModel: 'inherit' }), { model: 'claude-mythos-5-2', source: 'env-default' });
  assert.deepEqual(g({}), { model: 'claude-opus-5-5', source: 'parent' });
  assert.deepEqual(g({ parentModel: '' }), { model: null, source: 'unknown' });
});

test('guessSpawnModel: a type that may pin its own model, with no definition file read, is unverified', () => {
  const g = (o) => c.guessSpawnModel({ parentModel: 'claude-mythos-5-2', ...o });
  assert.equal(g({ subagentType: 'statusline-setup', provider: { plugin: 'engine', tier: 'core' } }).source, 'parent-unverified');
  assert.equal(g({ subagentType: 'reviewer', provider: { plugin: 'my-plugin', tier: 'user' } }).source, 'parent-unverified');
  assert.equal(g({ subagentType: 'general-purpose', provider: { plugin: 'my-plugin', tier: 'user' } }).source, 'parent-unverified', 'a plugin agent named like a built-in');
  assert.equal(g({ subagentType: 'statusline-setup', envModel: 'claude-mythos-5-2' }).source, 'env-default-unverified');
  for (const t of ['general-purpose', 'Explore', 'Plan', 'teammate']) assert.equal(g({ subagentType: t }).source, 'parent', t);
  assert.equal(g({ subagentType: 'my-agent', definitionRead: true }).source, 'parent', 'a definition file without a model inherits');
  assert.equal(c.isUnverifiedModel('parent-unverified'), true);
  assert.equal(c.isUnverifiedModel('parent'), false);
});

test('frontmatterModel and hookAgentKey', () => {
  assert.equal(c.frontmatterModel('---\nname: hunter-finder\nmodel: claude-mythos-5-2\n---\nYou are...'), 'claude-mythos-5-2');
  assert.equal(c.frontmatterModel('---\r\nmodel: "opus"  # pinned\r\n---\r\n'), 'opus');
  assert.equal(c.frontmatterModel('---\nname: x\n---\nmodel: not-frontmatter'), null);
  assert.equal(c.frontmatterModel('no frontmatter'), null);
  assert.equal(c.frontmatterModel(null), null);
  assert.equal(c.hookAgentKey({ isTeammate: true, name: 'mythos-A', subagentType: 'hunter-finder' }), 'mythos-A');
  assert.equal(c.hookAgentKey({ name: 'probe-mate', subagentType: 'general-purpose' }), 'general-purpose', 'a named subagent that is no teammate keeps its type');
  assert.equal(c.hookAgentKey({ subagentType: 'Explore' }), 'Explore');
  assert.equal(c.pendingRecordPath('/d', 's/1', 'mythos-A', 'toolu_01'), '/d/state/s1/pending/mythos-A/toolu_01.json');
  assert.equal(c.pendingDirPath('/d', 's1', 'scout-2'), '/d/state/s1/pending/scout-2');
  assert.deepEqual(c.pendingKeys('scout-2'), ['scout-2', 'scout']);
  assert.deepEqual(c.pendingKeys('mythos-A'), ['mythos-A']);
  assert.deepEqual(c.pendingKeys('hunter-finder'), ['hunter-finder']);
  assert.deepEqual(c.pendingKeys(''), []);
});
