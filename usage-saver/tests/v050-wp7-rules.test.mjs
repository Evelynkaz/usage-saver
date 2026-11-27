// WP7 W4 (rule texts): the public wording ("The user prefers", the general rule text only; the hunter pack keeps its
// own), the three code lines (`rules.code`: off | min; config/rules/code-min.txt), their default per profile, and
// the lite block for a headless main session in STANDARD (one class-free rule).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as rules from '../lib/rules.mjs';
import * as io from '../lib/node-io.mjs';
import * as h from '../lib/handlers.mjs';
import * as profile from '../scripts/profile.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, readEvents } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';

// The one place the default of `rules.code` in the STANDARD base cell is stated for the tests (flip with the one line
// of config/policy.standard.json).
const STANDARD_CODE_DEFAULT = 'min';

const SHIPPED = shippedPolicies();
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const loaded = io.loadRuleTexts({ root: ROOT });
const { pieces } = rules.parsePieces(loaded.texts);
const compose = (knobs, shaping = { bash: true, read: true }) => rules.composeRules({ knobs: { level: 'lite', strongLines: [], longAgentLines: [], pack: 'none', ...knobs }, pieces, shaping });
const CODE_FILE = path.join(ROOT, 'config', 'rules', 'code-min.txt');
const CODE_SHA = '8e7f0a4f8c4d039055323a8afed4f15a2e4acc8c58b8e28c400d8a744c33a67b';
const LONG3 = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'];

function resolve(facts, { profile: prof = 'standard', fileText = null, overlay = null, env = {} } = {}) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText, env: { USAGE_SAVER_PROFILE: prof, ...env } });
  const cell = policy.makeCell(facts, r.config);
  return policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay });
}
const codeOf = (facts, opts) => resolve(facts, opts).knobs['rules.code'];
const levelOf = (facts, opts) => resolve(facts, opts).knobs['rules.level'];
const FABLE = 'claude-fable-5-2'; // class r025
const OPUS = 'claude-opus-5-5'; // class r05
const HAIKU = 'claude-haiku-5-5'; // class r10

// ---------------------------------------------------------------- A: the wording

test('wording: no shipped rule file and no composed built-in cell says "operator"; line 2 of lite and full starts "The user prefers decide-then-act"', () => {
  for (const file of fs.readdirSync(path.join(ROOT, 'config', 'rules'))) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'config', 'rules', file), 'utf8'), /\boperator\b/i, file);
  for (const level of rules.LEVELS) for (const code of ['off', 'min']) assert.doesNotMatch(compose({ level, strongLines: ['tools', 'scope'], longAgentLines: LONG3, roleLines: ['teammate-one-message'], code }).text, /\boperator\b/i, `${level} ${code}`);
  assert.match(pieces.lite[1], /^- The user prefers decide-then-act: /);
  assert.match(pieces.full[1], /^- The user prefers decide-then-act: /);
});

test('wording: the hunter pack keeps its own wording ("The operator prefers"; ruling L-a)', () => {
  assert.match(core.buildRuleBlock(DEFAULTS), /^- The operator prefers /m);
});

// ---------------------------------------------------------------- B: the file

test('code-min.txt: pinned (SHA-256, size), 3 lines, printable ASCII, one trailing newline, statements; the floor line is the last', () => {
  const bytes = fs.readFileSync(CODE_FILE);
  assert.equal(sha(bytes.toString('utf8')), CODE_SHA);
  assert.equal(bytes.length, 486);
  assert.equal(rules.RULE_FILES.codeMin, 'code-min.txt');
  assert.equal(rules.PINNED_SHA256.codeMin, CODE_SHA);
  assert.equal(loaded.sha256.codeMin, CODE_SHA);
  const t = bytes.toString('utf8');
  assert.match(t, /^[\x20-\x7e\n]+$/);
  assert.ok(t.endsWith('\n') && !t.endsWith('\n\n'));
  assert.equal(pieces.codeMin.length, 3);
  for (const l of pieces.codeMin) assert.match(l, /^- [A-Z]/);
  for (const l of pieces.codeMin) assert.doesNotMatch(l, /^- (Use|Do|Don't|Never|Always|Avoid|Read|Write|Run|Keep|Prefer|Make|Try|Be|Think|Stop|Skip|Note|Remember|Ensure|Add|Name|Reuse|Check)\b/, l);
  assert.match(pieces.codeMin[2], /^- Nothing above trims input handling \(bad, missing or empty values\), error handling, security checks, accessibility, tests or anything else the task asks for\.$/);
  // No file of the pair "full" exists: the longer text was measured to cost more and is not shipped.
  assert.ok(!fs.existsSync(path.join(ROOT, 'config', 'rules', 'code-full.txt')));
  assert.deepEqual(rules.CODE_LEVELS, ['off', 'min']);
  // The numbers the profile and the doctor say are the file's.
  const body = pieces.codeMin.join('\n');
  assert.deepEqual(rules.CODE_FACTS.min, { lines: 3, chars: body.length, tokens: rules.tokenEstimate(body) });
  assert.equal(body.length, 485);
});

// ---------------------------------------------------------------- B: composeRules

test('composeRules: code min adds the three lines after the level lines and the strong lines, before the long-agent and role lines; off and absent add none', () => {
  const base = compose({ level: 'lite' });
  assert.equal(compose({ level: 'lite', code: 'off' }).text, base.text);
  assert.equal(base.lines.code, null);
  const on = compose({ level: 'lite', code: 'min' });
  assert.equal(on.text, `${base.text}\n${pieces.codeMin.join('\n')}`);
  assert.equal(on.lines.code, 'min');
  assert.equal(compose({ level: 'lite', code: 'full' }).text, base.text, 'an unknown value adds nothing');
  const full = compose({ level: 'full', code: 'min' });
  assert.equal(full.text, `${compose({ level: 'full' }).text}\n${pieces.codeMin.join('\n')}`);
  // Order with the add-ons: level, strong, code, long-agent, role.
  const all = compose({ level: 'lite', strongLines: [], code: 'min', longAgentLines: LONG3, roleLines: ['teammate-one-message'] });
  assert.equal(all.text, [compose({ level: 'lite' }).text, ...pieces.codeMin, ...pieces.longAgent.slice(0, 3), pieces.roles[1]].join('\n'));
});

test('composeRules: level strong with code on drops the scope line and keeps tools; without code both stay; a pack gets no code line', () => {
  const strongNo = compose({ level: 'strong', strongLines: ['tools', 'scope'] });
  assert.ok(strongNo.text.includes(pieces.strong[1]));
  const strong = compose({ level: 'strong', strongLines: ['tools', 'scope'], code: 'min' });
  assert.ok(strong.text.includes(pieces.strong[0]));
  assert.ok(!strong.text.includes(pieces.strong[1]), 'scope dropped');
  assert.ok(strong.text.endsWith(pieces.codeMin.join('\n')));
  assert.deepEqual(strong.lines.strong, ['tools']);
  assert.equal(strong.lines.code, 'min');
  const idx = (t, s) => t.indexOf(s);
  assert.ok(idx(strong.text, pieces.strong[0]) < idx(strong.text, pieces.codeMin[0]));
  // A pack: its block stays byte-identical and no code line is added.
  const pack = core.buildRuleBlock(DEFAULTS);
  const withPack = rules.composeRules({ knobs: { level: 'lite', pack: 'hunter-v2', code: 'min' }, pieces, shaping: { bash: true, read: true }, packText: pack });
  assert.equal(withPack.text, pack);
  assert.equal(withPack.lines.code, null);
});

test('composeAddOn never carries the code lines', () => {
  const add = rules.composeAddOn({ pieces, longAgentLines: LONG3, sentLongAgent: [] });
  assert.ok(!add.text.includes(pieces.codeMin[0]));
});

// ---------------------------------------------------------------- budgets

test('budgets: code-min <= 165 tokens; lite + saved-output + code <= 190 + 165; full + code <= 450 + 165; every combination under the 10,000-char limit', () => {
  assert.equal(rules.BUDGETS.codeMin, 165);
  assert.ok(rules.tokenEstimate(pieces.codeMin.join('\n')) <= rules.BUDGETS.codeMin);
  assert.ok(rules.tokenEstimate(compose({ level: 'lite', code: 'min' }).text) <= rules.BUDGETS.liteWithSavedOutput + rules.BUDGETS.codeMin);
  assert.ok(rules.tokenEstimate(compose({ level: 'full', code: 'min' }).text) <= rules.BUDGETS.full + rules.BUDGETS.codeMin);
  assert.ok(rules.tokenEstimate(compose({ level: 'strong', strongLines: ['tools', 'scope'], code: 'min' }).text) <= rules.BUDGETS.strong + rules.BUDGETS.codeMin);
  for (const level of rules.LEVELS) for (const bash of [true, false]) for (const read of [true, false]) {
    const r = compose({ level, strongLines: ['tools', 'tools-middle', 'scope'], longAgentLines: [...LONG3, 'lean-one-off-scripts', 'notes-once-cite-path', 'no-code-repeated-in-prose'], roleLines: ['lead-shared-brief', 'teammate-one-message'], code: 'min' }, { bash, read });
    assert.ok(r.text.length <= rules.CONTEXT_LIMIT_CHARS);
  }
});

// ---------------------------------------------------------------- policy

test('policy: the knob rules.code takes off | min only; defaults.json says off; safe constrains it to off', () => {
  assert.deepEqual(policy.KNOBS['rules.code'].values, ['off', 'min']);
  assert.equal(policy.KNOBS['rules.code'].type, 'enum');
  assert.equal(policy.KNOBS['rules.code'].step, '0.5.0');
  assert.equal(DEFAULTS.rules.code, 'off');
  assert.ok(policy.SAFE_CONSTRAINTS.some((c) => c.knob === 'rules.code' && c.value === 'off'));
  assert.ok(policy.checkKnobValue('rules.code', 'full'), 'full is not a value');
  assert.equal(policy.checkKnobValue('rules.code', 'min'), null);
});

test('policy: STANDARD base cell rules.code is the declared default (source standard:base) and the base.set line says so', () => {
  const base = SHIPPED.standard.rules.find((r) => r.id === 'base');
  assert.equal(base.set['rules.code'], STANDARD_CODE_DEFAULT);
  const k = codeOf({ model: FABLE, kind: 'main-interactive' });
  assert.deepEqual([k.value, k.source], [STANDARD_CODE_DEFAULT, 'standard:base']);
  for (const model of [FABLE, OPUS, HAIKU]) for (const kind of ['main-interactive', 'main-headless', 'subagent-oneshot', 'teammate']) assert.equal(codeOf({ model, kind, agentType: kind.startsWith('main') ? null : 'general-purpose' }).value, STANDARD_CODE_DEFAULT, `${model} ${kind}`);
});

test('policy: agents that only read (explore, plan, review, verify, critic, research, guide, search types) get off, in both profiles; builders and the main session do not', () => {
  for (const prof of ['standard', 'strong']) {
    for (const agentType of ['Explore', 'Plan', 'code-reviewer', 'verifier', 'critic', 'research-agent', 'claude-code-guide', 'search-agent', 'explore', 'plan']) {
      const k = codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType }, { profile: prof });
      assert.equal(k.value, 'off', `${prof} ${agentType}`);
      assert.match(k.source, /code-lines-readers/, `${prof} ${agentType}`);
    }
    assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'general-purpose' }, { profile: prof }).value, 'min', prof);
    assert.equal(codeOf({ model: FABLE, kind: 'main-interactive' }, { profile: prof }).value, 'min', prof);
  }
});

test('policy: the readers rule also takes the capital forms and audit, architect, analyst names, in both profiles; the built-in types stay as they are', () => {
  for (const prof of ['standard', 'strong']) {
    for (const agentType of ['Auditor', 'security-auditor', 'code-Audit', 'Architect', 'system-architect', 'Analyst', 'data-analyst', 'PlanReader', 'Verifier', 'Critic', 'Researcher', 'ReviewBot', 'Searcher', 'Guide', 'Explorer']) {
      const k = codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType }, { profile: prof });
      assert.equal(k.value, 'off', `${prof} ${agentType}`);
      assert.equal(k.source, 'standard:code-lines-readers', `${prof} ${agentType}`);
    }
    for (const agentType of ['Explore', 'Plan', 'claude-code-guide']) assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType }, { profile: prof }).value, 'off', `${prof} ${agentType}`);
    assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'general-purpose' }, { profile: prof }).value, 'min', prof);
  }
});

test('policy: rule code-lines-builders (after the readers rule) gives min to agent types and names with implement, execut, fixer, builder, engineer, developer, coder in both capitalisations', () => {
  const ids = SHIPPED.standard.rules.map((r) => r.id);
  assert.ok(ids.indexOf('code-lines-builders') > ids.indexOf('code-lines-readers'), 'after the readers rule');
  const rule = SHIPPED.standard.rules.find((r) => r.id === 'code-lines-builders');
  assert.deepEqual(rule.set, { 'rules.code': 'min' });
  assert.equal(rule.when.agentType, 'implement|Implement|execut|Execut|fixer|Fixer|builder|Builder|engineer|Engineer|developer|Developer|coder|Coder');
  assert.ok(!/\d|\.mjs|WP|\bF\d/.test(rule.basis), 'no counts or internal names in the basis');
  for (const prof of ['standard', 'strong']) {
    for (const agentType of ['plan-executor', 'Plan-Executor', 'review-fixer', 'ReviewFixer', 'implementer', 'Implementer', 'search-implement', 'executor', 'Executor', 'bug-fixer', 'Fixer', 'builder', 'Builder', 'research-builder', 'engineer', 'Engineer', 'verify-engineer', 'developer', 'Developer', 'review-developer', 'coder', 'Coder', 'explore-coder', 'plan-Coder']) {
      for (const kind of ['subagent-oneshot', 'teammate']) {
        const k = codeOf({ model: FABLE, kind, agentType }, { profile: prof });
        assert.equal(k.value, 'min', `${prof} ${kind} ${agentType}`);
        assert.equal(k.source, 'standard:code-lines-builders', `${prof} ${kind} ${agentType}`);
      }
    }
    // A teammate is matched by its name too.
    // (a teammate's hook agent_type is its name: the `agentType` condition tests it as typeOrName)
    assert.equal(codeOf({ model: FABLE, kind: 'teammate', typeOrName: 'plan-executor' }, { profile: prof }).value, 'min', `${prof} name`);
    assert.equal(codeOf({ model: FABLE, kind: 'teammate', typeOrName: 'Reviewer-fixer' }, { profile: prof }).value, 'min', `${prof} name`);
    assert.equal(codeOf({ model: FABLE, kind: 'teammate', typeOrName: 'data-analyst' }, { profile: prof }).value, 'off', `${prof} name`);
    // Unchanged: the built-in types and a plain reader name.
    for (const agentType of ['Explore', 'Plan', 'claude-code-guide', 'code-reviewer', 'verifier']) assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType }, { profile: prof }).value, 'off', `${prof} ${agentType}`);
    assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'general-purpose' }, { profile: prof }).value, 'min', prof);
  }
  // A user's own value still wins over the shipped rule.
  const off = codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'plan-executor' }, { fileText: JSON.stringify({ version: 2, rules: { code: 'off' } }) });
  assert.deepEqual([off.value, off.source], ['off', 'config.json']);
  // The safe profile keeps the lines off for a builder.
  assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'plan-executor' }, { profile: 'safe' }).value, 'off');
});

test('compose: a user-set strongLines keeps the scope line with the code lines on (keepScope); the shipped default drops it', () => {
  const both = compose({ level: 'strong', strongLines: ['tools', 'scope'], code: 'min', keepScope: true });
  assert.deepEqual(both.lines.strong, ['tools', 'scope']);
  assert.ok(both.text.includes(pieces.strong[0]) && both.text.includes(pieces.strong[1]));
  assert.ok(both.text.endsWith(pieces.codeMin.join('\n')));
  assert.deepEqual(compose({ level: 'strong', strongLines: ['tools', 'scope'], code: 'min' }).lines.strong, ['tools']);
  assert.deepEqual(compose({ level: 'strong', strongLines: ['tools', 'scope'], code: 'min', keepScope: false }).lines.strong, ['tools']);
  // rulesKnobs reads it from the source of the knob.
  const keep = (fileText, prof = 'strong') => rules.rulesKnobs(resolve({ model: FABLE, kind: 'main-interactive', effort: 'max' }, { profile: prof, fileText }).knobs).keepScope;
  assert.equal(keep(undefined), false);
  assert.equal(keep(JSON.stringify({ version: 2, rules: { strongLines: ['tools', 'scope'] } })), true);
  assert.equal(keep(undefined, 'standard'), false);
});

test('a user rules.strongLines [tools, scope] under STRONG with the code lines on sends both lines and the event says so; the shipped STRONG default drops scope; a re-send keeps what was sent', () => {
  const strongCfg = (rules_ = {}) => ({ USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, profile: 'strong', rules: rules_ }), CLAUDE_CODE_ENTRYPOINT: 'cli' });
  const mine = textOf(sessionStart({ model: FABLE, effort: { level: 'max' } }, strongCfg({ strongLines: ['tools', 'scope'] })));
  assert.ok(mine.includes([pieces.strong[0], pieces.strong[1], ...pieces.codeMin].join('\n')), 'tools, scope, then the code lines');
  assert.deepEqual(lastInjected().lines.strong, ['tools', 'scope']);
  assert.equal(lastInjected().lines.code, 'min');
  const dflt = textOf(sessionStart({ session_id: 'sess-d', model: FABLE, effort: { level: 'max' } }, strongCfg()));
  assert.ok(dflt.includes(pieces.strong[0]) && !dflt.includes(pieces.strong[1]));
  assert.deepEqual(lastInjected().lines.strong, ['tools']);
  // After a compaction the same text goes again.
  const again = h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'compact', model: FABLE, effort: { level: 'max' } }, ctxWith(strongCfg({ strongLines: ['tools', 'scope'] })));
  assert.ok(textOf(again), 'the re-send sends text');
  assert.ok(textOf(again).includes(pieces.strong[1]), 'the re-send keeps the scope line');
});

test('policy: STRONG gives min to the main session and to a general-purpose agent, off to Explore; safe gives off everywhere, whatever a user key says', () => {
  assert.equal(codeOf({ model: FABLE, kind: 'main-interactive', effort: 'xhigh' }, { profile: 'strong' }).value, 'min');
  assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'general-purpose' }, { profile: 'strong' }).value, 'min');
  assert.equal(codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'Explore' }, { profile: 'strong' }).value, 'off');
  for (const kind of ['main-interactive', 'main-headless', 'subagent-oneshot', 'teammate']) {
    const k = codeOf({ model: FABLE, kind, agentType: 'general-purpose' }, { profile: 'safe', fileText: JSON.stringify({ version: 2, rules: { code: 'min' } }) });
    assert.equal(k.value, 'off', kind);
  }
});

test('policy: a user key rules.code wins in every cell and says where it came from (I5); a user overlay rule wins too', () => {
  const off = codeOf({ model: FABLE, kind: 'main-interactive' }, { fileText: JSON.stringify({ version: 2, rules: { code: 'off' } }) });
  assert.deepEqual([off.value, off.source], ['off', 'config.json']);
  const readers = codeOf({ model: FABLE, kind: 'subagent-oneshot', agentType: 'Explore' }, { fileText: JSON.stringify({ version: 2, rules: { code: 'min' } }) });
  assert.deepEqual([readers.value, readers.source], ['min', 'config.json']);
  const ov = policy.validatePolicy({ version: 1, rules: [{ id: 'mine', when: { kind: ['main-interactive'] }, set: { 'rules.code': 'off' } }] }, 'policy.json');
  assert.deepEqual([codeOf({ model: FABLE, kind: 'main-interactive' }, { overlay: ov }).value, codeOf({ model: FABLE, kind: 'main-interactive' }, { overlay: ov }).source], ['off', 'policy.json:mine']);
});

// ---------------------------------------------------------------- C: headless main gets lite in STANDARD

test('policy: STANDARD headless main gets the lite block for every class (the r025 class too); interactive main on r025 keeps full; other classes keep lite', () => {
  const rule = SHIPPED.standard.rules.find((r) => r.id === 'headless-lite');
  assert.ok(rule, 'rule headless-lite');
  assert.deepEqual(rule.when, { kind: ['main-headless'] });
  assert.deepEqual(rule.set, { 'rules.level': 'lite' });
  const ids = SHIPPED.standard.rules.map((r) => r.id);
  assert.ok(ids.indexOf('headless-lite') > ids.indexOf('r025-rules'), 'after the rule that gives r025 the full block');
  for (const model of [FABLE, 'claude-mythos-5-2', OPUS, HAIKU, 'claude-sonnet-5-5']) {
    const k = levelOf({ model, kind: 'main-headless' });
    assert.equal(k.value, 'lite', model);
  }
  assert.deepEqual([levelOf({ model: FABLE, kind: 'main-headless' }).source], ['standard:headless-lite']);
  assert.equal(levelOf({ model: FABLE, kind: 'main-interactive' }).value, 'full');
  assert.equal(levelOf({ model: FABLE, kind: 'main-interactive' }).source, 'standard:r025-rules');
  assert.equal(levelOf({ model: OPUS, kind: 'main-interactive' }).value, 'lite');
  assert.equal(levelOf({ model: FABLE, kind: 'subagent-oneshot' }).value, 'full');
  assert.equal(levelOf({ model: FABLE, kind: 'teammate' }).value, 'full');
});

test('policy: STRONG keeps every level it has today on headless main cells; a user rules.level and a byModel entry win over the headless rule', () => {
  for (const effort of [null, 'low', 'high', 'xhigh', 'max']) {
    const want = { [FABLE]: effort === 'xhigh' || effort === 'max' ? 'strong' : 'full', [OPUS]: 'full', [HAIKU]: 'full' };
    for (const model of [FABLE, OPUS, HAIKU]) assert.equal(levelOf({ model, kind: 'main-headless', effort }, { profile: 'strong' }).value, want[model], `strong ${model} ${effort}`);
  }
  assert.equal(levelOf({ model: 'claude-fable-5-2', kind: 'main-headless' }, { profile: 'strong' }).value, 'full');
  const own = levelOf({ model: FABLE, kind: 'main-headless' }, { fileText: JSON.stringify({ version: 2, rules: { level: 'full' } }) });
  assert.deepEqual([own.value, own.source], ['full', 'config.json']);
  const by = levelOf({ model: FABLE, kind: 'main-headless' }, { fileText: JSON.stringify({ version: 2, rules: { byModel: { fable: 'strong' } } }) });
  assert.equal(by.value, 'strong');
});

test('the basis texts of the new rules are public wording: no run counts, no dollar amounts, no dates, no file names', () => {
  const bases = [];
  for (const [file, ids] of [['standard', ['headless-lite', 'code-lines-readers']], ['strong', ['headless-full-r025']]]) for (const id of ids) {
    const r = SHIPPED[file].rules.find((x) => x.id === id);
    assert.ok(r, `${file}:${id}`);
    bases.push(r.basis);
  }
  for (const b of bases) {
    assert.ok(b.length > 20);
    assert.doesNotMatch(b, /\$\d|\b20\d\d-\d\d-\d\d\b|\bR\d+\b|\b\d+ (runs|sessions|agents|tasks)\b|\.md\b|\.mjs\b|\bF\d+\b/, b);
  }
});

// ---------------------------------------------------------------- injection event and channels

let base;
let data;
beforeEach(() => {
  base = tmpDir('ms-w4-');
  data = path.join(base, 'data');
});
afterEach(() => rm(base));
const ctxWith = (env = {}, ioOver = null) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => 1_000_000, ...(ioOver ? { io: ioOver } : {}) });
const sessionStart = (fields = {}, env = {}, ioOver = null) => h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'startup', ...fields }, ctxWith(env, ioOver));
const textOf = (out) => (out && out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : null);
const lastInjected = () => readEvents(data).filter((e) => e.component === 'rules' && e.action === 'injected').at(-1);

test('rules/injected carries lines.code and rules.code in sources; pinned stays true with the shipped files; an edited code file gives pinned false and is still used', () => {
  const out = sessionStart({ model: OPUS }, { CLAUDE_CODE_ENTRYPOINT: 'cli' });
  const want = [pieces.lite.join('\n'), pieces.savedOutput[0], ...pieces.codeMin].join('\n');
  assert.equal(textOf(out), want);
  const e = lastInjected();
  assert.equal(e.lines.code, 'min');
  assert.equal(e.pinned, true);
  assert.equal(e.sources['rules.code'], 'standard:base');
  const edited = pieces.codeMin.map((l, i) => (i === 0 ? l.replace('Code written here', 'Code written in this session') : l)).join('\n') + '\n';
  const nio = io.nodeIo();
  const out2 = sessionStart({ session_id: 'sess-2', model: OPUS }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }, { ...nio, readText: (f) => (f.endsWith('code-min.txt') ? edited : nio.readText(f)) });
  assert.match(textOf(out2), /Code written in this session covers the task/);
  assert.equal(lastInjected().pinned, false);
});

test('a user rules.code off sends no code line; the event says lines.code null; rules.textFile and rules.text replace the whole block (no code lines)', () => {
  const env = { CLAUDE_CODE_ENTRYPOINT: 'cli', USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, rules: { code: 'off' } }) };
  const out = sessionStart({ model: OPUS }, env);
  assert.ok(!textOf(out).includes(pieces.codeMin[0]));
  assert.equal(lastInjected().lines.code, null);
  const own = sessionStart({ session_id: 'sess-3', model: OPUS }, { CLAUDE_CODE_ENTRYPOINT: 'cli', USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, rules: { text: 'my own text' } }) });
  assert.equal(textOf(own), 'my own text');
});

test('a headless main session on the r025 class gets lite plus the code lines; an interactive one gets full plus the code lines', () => {
  const head = textOf(sessionStart({ model: FABLE }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }));
  assert.equal(head, [pieces.lite.join('\n'), pieces.savedOutput[0], ...pieces.codeMin].join('\n'));
  assert.equal(lastInjected().level, 'lite');
  const inter = textOf(sessionStart({ session_id: 'sess-2', model: FABLE }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }));
  assert.equal(inter, [pieces.full.join('\n'), ...pieces.codeMin].join('\n'));
  assert.equal(lastInjected().level, 'full');
});

// ---------------------------------------------------------------- profile and doctor

test('profile show: the rules line names the code lines of the base cell; a user text file or inline text says they have no effect', () => {
  const lines = (fileText, env = {}) => {
    const r = core.resolveConfig({ defaults: DEFAULTS, fileText, env });
    const res = policy.resolveCell({ cell: policy.makeCell({}, r.config), cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay: null });
    return profile.componentLines(r.config, res.knobs).join('\n');
  };
  assert.match(lines(undefined), /C1 rules:[^\n]*code lines: min \(3 lines, 485 chars\) in the base cell/);
  assert.match(lines(JSON.stringify({ version: 2, rules: { code: 'off' } })), /code lines: off/);
  assert.match(lines(JSON.stringify({ version: 2, rules: { text: 'x' } })), /code lines: no effect \(your own text replaces the block\)/);
  assert.match(lines(JSON.stringify({ version: 2, rules: { textFile: '/tmp/x.txt' } })), /code lines: no effect \(your own text replaces the block\)/);
});

test('doctor: one row "code lines" for on, off and a user text; ok for on and off, note for a text that replaces the block; never warn', () => {
  const dbase = tmpDir('ms-doc-w4-');
  const ddata = path.join(dbase, 'data');
  fs.mkdirSync(ddata, { mode: 0o700 });
  try {
    const rowOf = (config) => {
      const d = doctor.diagnose({ args: doctor.parseArgs(['--data', ddata, '--engine-version', '2.1.332']), env: { HOME: '/nonexistent-home', ...(config ? { USAGE_SAVER_CONFIG: JSON.stringify(config) } : {}) } });
      return d.rows.find((r) => r.check === 'code lines');
    };
    const on = rowOf(null);
    assert.equal(on.level, 'ok');
    assert.match(on.detail, /min \(3 lines, 485 chars, about 162 tokens\)/);
    assert.match(on.detail, /The notes say that nothing in them trims input handling, error handling, security checks, accessibility, tests or anything the task asks for/);
    assert.doesNotMatch(on.detail, /They never trim/);
    assert.match(on.detail, /\/usage-saver:profile set rules\.code off/);
    const off = rowOf({ version: 2, rules: { code: 'off' } });
    assert.equal(off.level, 'ok');
    assert.match(off.detail, /^off/);
    assert.match(off.detail, /\/usage-saver:profile set rules\.code min/);
    // Under the safe profile the knob is forced off: no advice that does nothing there.
    for (const cfgSafe of [{ version: 2, profile: 'safe' }, { version: 2, profile: 'safe', rules: { code: 'min' } }]) {
      const safe = rowOf(cfgSafe);
      assert.equal(safe.level, 'ok');
      assert.match(safe.detail, /^off \(safe mode keeps the code lines off; rules\.code is not used there\)/);
      assert.doesNotMatch(safe.detail, /On:|profile set rules\.code/);
    }
    for (const rules_ of [{ text: 'mine' }, { textFile: '/tmp/none.txt' }]) {
      const own = rowOf({ version: 2, rules: rules_ });
      assert.equal(own.level, 'note');
      assert.match(own.detail, /rules\.code has no effect: rules\.textFile \/ rules\.text replaces the built-in block/);
    }
  } finally {
    rm(dbase);
  }
});

test('NOTICE credits the code lines (ponytail entry) and the crewcut idea; no file named code-full', () => {
  const t = fs.readFileSync(path.join(ROOT, 'NOTICE'), 'utf8');
  assert.match(t, /config\/rules\/code-min\.txt/);
  assert.doesNotMatch(t, /code-full/);
  assert.match(t, /No ponytail file or code is reproduced; a few short phrases of its ruleset are shared\./);
  assert.doesNotMatch(t, /No ponytail text or code is reproduced/);
  assert.match(t, /Not taken: the persona, the levels, the Band, /);
  assert.match(t, /HermitOS\/crewcut \(MIT\): the note of what was left out only when code was\s+left out\./);
});
