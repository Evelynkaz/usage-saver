// policy: the pure engine of lib/policy.mjs and the shipped tables (PLAN §3, §4; lead addendum G3, G5,
// G6, G8). Every documented cell of the §4 grid resolves to its documented values; precedence;
// rejection of forbidden and unknown knobs; model classes; bands; name matching; telemetry hooks; and
// a golden grid compared with the checked-in snapshots (plugin-v3/tools/policy-grid.mjs --write).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import { ROOT, DEFAULTS, HUNTER_DEFAULTS, clone, withHunter } from './helpers.mjs';
import { shippedPolicies, gridText } from './policy-grid.mjs';

const SHIPPED = shippedPolicies();
const EXAMPLE = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), 'utf8')), 'policy.json');

// The effective value of every knob for one cell under a profile (shipped defaults, no user files
// unless given).
// 0.5.0 WP4: the hunter pack is off by default; these tests are about the 0.4.6 policy table, so they turn it on
// (`hunter: false` is the default config).
function resolve(facts, { profile = 'standard', fileText = null, overlay = null, hunter = true } = {}) {
  const text = hunter ? JSON.stringify(withHunter(fileText ? JSON.parse(fileText) : null)) : fileText;
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: text, env: { USAGE_SAVER_PROFILE: profile } });
  const cell = policy.makeCell(facts, r.config);
  return policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay });
}
const v = (res, knob) => res.knobs[knob].value;
const src = (res, knob) => res.knobs[knob].source;

const SUBAGENT_KINDS = ['subagent-oneshot', 'subagent-resumed', 'subagent-background'];
const AGENT_KINDS = [...SUBAGENT_KINDS, 'teammate'];
const LONG3 = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'];
const LONG6 = [...LONG3, 'lean-one-off-scripts', 'notes-once-cite-path', 'no-code-repeated-in-prose'];
const CLASS_OF = { 'claude-mythos-5-2': 'r025', 'claude-fable-5-2': 'r025', 'claude-fable-5-1': 'r025', 'claude-opus-5-5': 'r05', 'claude-sonnet-5-5': 'r05', 'claude-opus-4-8': 'r10', 'claude-opus-5': 'r10', 'claude-sonnet-5': 'r10', 'claude-haiku-5-5': 'r10', 'claude-fable-5': 'r10' };

// ---------------------------------------------------------------- the shipped tables

test('the shipped tables: STANDARD rules 1-9 (14 ids, the skill-listing rule of B1 review F10 included) and STRONG S1-S6 + D8 (13 ids) + the two B9 notes (handoff-note, spawn-size-note: PLAN K9 STRONG column), in PLAN order, each validated clean', () => {
  // 0.4.0: v040-levers (items 1-4, 6, 8, 10a) after base; role-lines-teammate (item 9; 0.4.1 item 8: role-lines-lead gone).
  // 0.4.1: rotate-long-agents* (item 2), refuse-with-handoff (item 3), agents-tight-small
  // (item 5), hunter-team-* / hunter-workflow-markers (item 4); STRONG handoff-note-r05 (item 2).
  assert.deepEqual(SHIPPED.standard.rules.map((r) => r.id), ['base', 'v040-levers', 'skill-listing-agents', 'r025-rules', 'headless-lite', 'code-lines-readers', 'code-lines-builders', 'teams-ttl', 'hunter-pack', 'long-agent-lines', 'rotate-long-agents', 'rotate-long-agents-r025', 'rotate-long-agents-r05', 'rotate-off-r025-teammates', 'refuse-with-handoff', 'agents-tight-small', 'hunter-team-members', 'hunter-team-challengers', 'hunter-workflow-markers', 'role-lines-teammate', 'keepalive', 'keepalive-subagents', 'keepalive-resumed', 'keepalive-main-r05', 'keepalive-not-teammates', 'keepalive-r10', 'per-agent-ttl']); // B9b: keepalive-resumed after the Fable measurement
  assert.deepEqual(SHIPPED.strong.rules.map((r) => r.id), ['strong-window', 'strong-r10-window', 'headless-full-r025', 'r025-strong', 'r025-strong-pack','r025-strong-review', 'r025-high', 'others-full', 'agents-tight', 'cold-compact', 'cold-compact-resumed', 'long-agent-strong', 'strong-diet', 'rotate-advice', 'refuse-once', 'handoff-note', 'handoff-note-r05', 'rotate-off-r025-teammates-strong', 'spawn-size-note', 'refuse-once-r025-teammates']); // 0.4.6 fix 1 FF3
  for (const p of Object.values(SHIPPED)) assert.deepEqual([p.rejected, p.errors], [false, []]);
  // Every knob has its built-in constant in config/defaults.json, and that constant is a valid value.
  for (const k of policy.KNOB_PATHS) {
    const d = policy.getPath(DEFAULTS, k);
    assert.notEqual(d, undefined, `${k} in defaults.json`);
    assert.equal(policy.checkKnobValue(k, d), null, `${k}: default ${JSON.stringify(d)}`);
  }
  // STANDARD's base rule names every knob of PLAN §4 rule 1 (and G3's note knob, off).
  // (prefix.skillListing moved to its own rule for agent kinds: F10.)
  assert.deepEqual(Object.keys(SHIPPED.standard.rules[0].set).sort(), ['background.awayRecap', 'background.countdown', 'background.suggestions', 'compaction.instructions', 'compaction.onAuto', 'prefix.toolDiet', 'resume.adviceMinContext', 'rotate.adviceAtContext', 'rotate.adviceAtRequests', 'rotate.noteAtContext', 'rules.code', 'rules.level', 'shape.bash.minChars', 'shape.bash.tight', 'shape.noise', 'shape.read.code', 'shape.read.minChars', 'ttl.session']); // 0.5.0 WP3: window.tokens left the base rule
});

test('§4 STANDARD rule 1 (base) on every cell: the values the PLAN lists, user decisions included (suggestions and away recap off)', () => {
  for (const model of Object.keys(CLASS_OF)) {
    for (const kind of policy.KINDS) {
      const r = resolve({ model, kind, effort: 'xhigh' });
      assert.equal(r.active, true);
      assert.equal(v(r, 'compaction.onAuto'), 'native');
      assert.equal(v(r, 'compaction.instructions'), true);
      assert.equal(v(r, 'shape.bash.minChars'), 8000);
      assert.equal(v(r, 'shape.bash.tight'), false);
      assert.equal(v(r, 'shape.noise'), true);
      assert.equal(v(r, 'shape.read.minChars'), 24000);
      assert.equal(v(r, 'shape.read.code'), false);
      for (const b of ['suggestions', 'awayRecap', 'countdown']) assert.equal(v(r, `background.${b}`), 'off', `${model} ${kind} background.${b}`);
      // 0.4.1 item 2: rotation for teammates and resumed subagents (r025 400k, r05 300k, others 400k); stale-wake advice
      // from 150k (r025) / 200k (others) for them, 300k for every other kind.
      const long = ['teammate', 'subagent-resumed'].includes(kind);
      const cls = CLASS_OF[model];
      assert.equal(v(r, 'resume.adviceMinContext'), long ? (cls === 'r025' ? 150000 : 200000) : 300000, `${model} ${kind} advice`);
      // 0.4.6 item 4a: off for r025 teammates (the long-session replay).
      // 0.5.0 WP3 (D4): the 400k advice and note left STANDARD with the window (they sat at its compaction point); r05 keeps 300k.
      const rot = long && cls === 'r05';
      assert.equal(v(r, 'rotate.adviceAtContext'), rot ? 300000 : null, `${model} ${kind} rotate`);
      assert.deepEqual(v(r, 'rotate.noteAtContext'), rot ? [300000] : null, `${model} ${kind} note`);
      assert.equal(v(r, 'rotate.adviceAtRequests'), null);
      assert.equal(v(r, 'prefix.agentConnectors'), 'keep', `${kind}: connectors (0.5.0: keep everywhere)`);
      assert.equal(v(r, 'prefix.skillListing'), kind.startsWith('main') ? 'keep' : 'names-only', `${kind}: the listing is trimmed for agents only`);
      assert.equal(v(r, 'ttl.perAgent'), 'off');
      assert.equal(v(r, 'resume.refuseOnce'), 'with-handoff', '0.4.1 item 3: refuse-once only with a declared handoff in STANDARD');
      assert.equal(v(r, 'compaction.onCold'), 'off');
      assert.deepEqual(v(r, 'shape.bash.markers'), ['POC:', 'CONTROL:']); // B3 review F6: literal prefixes (the hunter pack on, as 0.4.6)
      assert.deepEqual(v(resolve({ model, kind, effort: 'xhigh' }, { hunter: false }), 'shape.bash.markers'), ['SAFETY-STOP:'], 'WP4: the pack off, the generic marker');
    }
  }
});

test('§4 STANDARD rules 2-4: rules level by price class, the window by class, the diet defers for every main (0.5.0 WP7 A3: headless too)', () => {
  for (const [model, cls] of Object.entries(CLASS_OF)) {
    for (const kind of policy.KINDS) {
      const r = resolve({ model, kind, effort: 'max' });
      assert.equal(r.cell.class, cls, model);
      // 0.5.0 WP7 W4: a headless main session gets the lite block for every class (rule headless-lite).
      const headless = kind === 'main-headless';
      assert.equal(v(r, 'rules.level'), cls === 'r025' && !headless ? 'full' : 'lite', `${model} ${kind}: rules level`);
      assert.equal(src(r, 'rules.level'), headless ? 'standard:headless-lite' : cls === 'r025' ? 'standard:r025-rules' : 'standard:base');
      assert.equal(v(r, 'window.tokens'), null, `${model} ${kind}: no window in STANDARD (0.5.0 WP3; was 433000, 333000 for r10)`);
      const st = resolve({ model, kind, effort: 'max' }, { profile: 'strong' });
      assert.equal(v(st, 'window.tokens'), cls === 'r10' ? 333000 : 433000, `${model} ${kind}: STRONG sets the window by class`);
      assert.equal(v(r, 'prefix.toolDiet'), 'defer', `${model} ${kind}: diet (0.5.0 WP7 A3: a headless main defers too; was off)`);
      assert.deepEqual(v(r, 'rules.strongLines'), []);
    }
  }
});

test('§4 STANDARD rule 5: ttl 1h only for an interactive main session with agent teams on; keep everywhere else', () => {
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'main-interactive', teams: true }), 'ttl.session'), '1h');
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'main-interactive', teams: false }), 'ttl.session'), 'keep');
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'main-interactive' }), 'ttl.session'), 'keep', 'teams unknown: the rule does not match');
  for (const kind of ['main-headless', ...AGENT_KINDS]) assert.equal(v(resolve({ model: 'claude-opus-5-5', kind, teams: true }), 'ttl.session'), 'keep', kind);
});

test('§4 STANDARD rule 6: the hunter pack for the agents 0.2.x targeted (hunter-finder by type, any Mythos agent by model), never the main session', () => {
  for (const kind of AGENT_KINDS) {
    assert.equal(v(resolve({ model: 'claude-opus-5-5', kind, agentType: 'hunter-finder' }), 'rules.pack'), 'hunter-v2', `hunter-finder on Opus, ${kind}`);
    assert.equal(v(resolve({ model: 'claude-mythos-5-2', kind, agentType: 'general-purpose' }), 'rules.pack'), 'hunter-v2', `any Mythos agent, ${kind}`);
    assert.equal(v(resolve({ model: 'claude-opus-5-5', kind, agentType: 'hunter-verifier' }), 'rules.pack'), 'none', 'other hunter roles are not in the pack');
    assert.equal(v(resolve({ model: 'claude-fable-5-2', kind, agentType: 'general-purpose' }), 'rules.pack'), 'none', 'Fable is not Mythos');
  }
  for (const kind of ['main-interactive', 'main-headless']) assert.equal(v(resolve({ model: 'claude-mythos-5-2', kind }), 'rules.pack'), 'none', kind);
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'teammate', typeOrName: 'hunter-finder' }), 'rules.pack'), 'hunter-v2', 'a hook agent_type of unknown role counts for agentRegex');
});

test('§4 STANDARD rule 7 and the add-on: three long-agent lines for teammates and resumed subagents only', () => {
  for (const kind of policy.KINDS) {
    const want = ['teammate', 'subagent-resumed'].includes(kind) ? LONG3 : [];
    for (const model of ['claude-mythos-5-2', 'claude-opus-5-5', 'claude-haiku-5-5']) assert.deepEqual(v(resolve({ model, kind }), 'rules.longAgentLines'), want, `${model} ${kind}`);
  }
});

test('§4 STANDARD rules 8, 8s, 8a, 8b, 8c: keep-alive on for the interactive main, 4 pings on r05; subagents the lead woke before (B9b, measured on Fable) from 200k; one-shot and background subagents off; never for teammates', () => {
  for (const [model, cls] of Object.entries(CLASS_OF)) {
    const main = resolve({ model, kind: 'main-interactive' });
    assert.deepEqual([v(main, 'keepalive.enabled'), v(main, 'keepalive.maxPings'), v(main, 'keepalive.minContext')], [true, cls === 'r05' ? 4 : 2, 50000], `${model} main`);
    for (const kind of SUBAGENT_KINDS) {
      const s = resolve({ model, kind });
      assert.deepEqual([v(s, 'keepalive.enabled'), v(s, 'keepalive.maxPings'), v(s, 'keepalive.minContext')], [kind === 'subagent-resumed', 2, 200000], `${model} ${kind}`);
    }
    assert.equal(v(resolve({ model, kind: 'teammate' }), 'keepalive.enabled'), false, `${model} teammate`);
    assert.equal(v(resolve({ model, kind: 'main-headless' }), 'keepalive.enabled'), false, `${model} headless`);
  }
});

test('§4 grid, STANDARD: the family × kind cells as the PLAN describes them', () => {
  const tm = resolve({ model: 'claude-mythos-5-2', kind: 'teammate', effort: 'xhigh', name: 'mythos-A' });
  assert.deepEqual([v(tm, 'rules.level'), v(tm, 'rules.longAgentLines'), v(tm, 'window.tokens'), v(tm, 'prefix.toolDiet'), v(tm, 'rules.pack')], ['full', LONG3, null, 'defer', 'hunter-v2'], 'Mythos teammate: full + long-agent lines, no window (0.5.0), toolDiet');
  const one = resolve({ model: 'claude-fable-5-2', kind: 'subagent-oneshot', effort: 'max' });
  assert.deepEqual([v(one, 'rules.level'), v(one, 'window.tokens'), v(one, 'rules.longAgentLines')], ['full', null, []], 'Fable one-shot: full, no window (0.5.0)');
  const opusMain = resolve({ model: 'claude-opus-5-5', kind: 'main-interactive', effort: 'xhigh' });
  assert.deepEqual([v(opusMain, 'rules.level'), v(opusMain, 'window.tokens'), v(opusMain, 'background.suggestions'), v(opusMain, 'prefix.toolDiet')], ['lite', null, 'off', 'defer'], 'Opus 5.5 interactive main: lite, no window (0.5.0), suggestions off, toolDiet');
  const o4 = resolve({ model: 'claude-opus-4-8', kind: 'main-interactive' });
  assert.deepEqual([v(o4, 'rules.level'), v(o4, 'window.tokens')], ['lite', null], 'Opus 4.x main: lite, no window (0.5.0)');
  assert.equal(v(resolve({ model: 'claude-sonnet-5', kind: 'subagent-resumed' }), 'window.tokens'), null, 'Sonnet 5 resumed: no window (0.5.0)');
  assert.equal(v(resolve({ model: 'claude-sonnet-5', kind: 'subagent-resumed' }, { profile: 'strong' }), 'window.tokens'), 333000, 'Sonnet 5 resumed under STRONG: 333k');
  assert.equal(v(resolve({ model: 'claude-sonnet-5-5', kind: 'subagent-resumed' }, { profile: 'strong' }), 'window.tokens'), 433000, 'Sonnet 5.5 resumed under STRONG: 433k');
  const haiku = resolve({ model: 'claude-haiku-5-5', kind: 'subagent-oneshot' });
  assert.deepEqual([v(haiku, 'rules.level'), v(haiku, 'window.tokens')], ['lite', null], 'Haiku 5.5: nothing Haiku-specific, no window (0.5.0)');
});

// B2: S1 selects both lines of PLAN §5's `strong` text (TOOLS and the scope limiter); packs and review
// roles keep the middle sentence only (rules.mjs also never sends `tools` or `scope` with a pack).
test('§4 STRONG S1-S3: strong text on Fable/Mythos 5.1-5.2 at xhigh/max (TOOLS and scope lines; the middle sentence for packs and review roles), full elsewhere', () => {
  for (const [model, cls] of Object.entries(CLASS_OF)) {
    for (const effort of policy.EFFORTS) {
      const r = resolve({ model, kind: 'subagent-oneshot', effort, agentType: 'general-purpose' }, { profile: 'strong' });
      const strong = cls === 'r025' && ['xhigh', 'max'].includes(effort);
      assert.equal(v(r, 'rules.level'), strong ? 'strong' : 'full', `${model} ${effort}`);
      // Any Mythos agent is in the hunter pack (its model route), so it gets the middle sentence only.
      assert.deepEqual(v(r, 'rules.strongLines'), strong ? (model.includes('mythos') ? ['tools-middle'] : ['tools', 'scope']) : [], `${model} ${effort}`);
    }
  }
  for (const agentType of ['hunter-finder', 'hunter-verifier', 'opus-reviewer', 'hunter-critic']) {
    const r = resolve({ model: 'claude-fable-5-2', kind: 'subagent-oneshot', effort: 'max', agentType }, { profile: 'strong' });
    assert.deepEqual(v(r, 'rules.strongLines'), ['tools-middle'], agentType);
  }
  const mythosAny = resolve({ model: 'claude-mythos-5-2', kind: 'teammate', effort: 'xhigh', name: 'mythos-A' }, { profile: 'strong' });
  assert.deepEqual([v(mythosAny, 'rules.level'), v(mythosAny, 'rules.strongLines'), src(mythosAny, 'rules.strongLines')], ['strong', ['tools-middle'], 'strong:r025-strong-pack'], 'any Mythos agent is in the hunter pack');
  assert.deepEqual(v(resolve({ model: 'claude-mythos-5-2', kind: 'teammate' }, { profile: 'strong' }), 'rules.strongLines'), [], 'effort unknown: S1 does not match');
});

test('§4 STRONG S4, S5, S5-r, S5b, S5d, S6, D8: tight caps for agents, cold cut for big interactive mains, six lines, removal diet, rotate advice, refuse-once', () => {
  for (const kind of policy.KINDS) {
    const r = resolve({ model: 'claude-mythos-5-2', kind, effort: 'max', ctxTokens: 250000 }, { profile: 'strong' });
    const agent = AGENT_KINDS.includes(kind);
    assert.equal(v(r, 'shape.bash.tight'), agent, `${kind} tight`);
    assert.equal(v(r, 'prefix.toolDiet'), agent ? 'keep-list' : 'defer', `${kind} diet (0.5.0 WP7 A3: main-headless defers; was off)`);
    assert.deepEqual(v(r, 'rules.longAgentLines'), ['teammate', 'subagent-resumed'].includes(kind) ? LONG6 : [], `${kind} lines`);
    assert.equal(v(r, 'compaction.onCold'), kind === 'main-interactive' ? 'results' : 'off', `${kind} cold cut`);
    const r025long = ['teammate', 'subagent-resumed'].includes(kind);
    // 0.4.6 fix 1 (FF3 / RL F2): no rotation note or advice for r025 teammates in STRONG either (the long-session replay).
    const rotates = kind === 'subagent-resumed';
    assert.equal(v(r, 'resume.adviceMinContext'), r025long ? 150000 : 300000, `${kind} advice`);
    assert.equal(v(r, 'rotate.adviceAtContext'), rotates ? 400000 : null, `${kind} rotate`);
    assert.equal(v(r, 'resume.refuseOnce'), true, `${kind} refuse-once on in STRONG`);
    // B9: PLAN K9's STRONG column has the handoff-now note at 250k / 400k for long agents (B1's "never set by
    // STRONG" read G3 alone); STANDARD keeps it off (G3: an overlay turns it on, e.g. the team-workflow example).
    assert.deepEqual(v(r, 'rotate.noteAtContext'), rotates ? [250000, 400000] : null, `${kind}: the running-agent note in STRONG (K9)`);
    assert.equal(v(r, 'spawn.noteAtFileTokens'), 60000, `${kind}: spawn-size note in STRONG (A7)`);
    assert.equal(v(r, 'resume.refuseMinContext'), kind === 'teammate' ? 150000 : 200000, `${kind} refuse floor`);
  }
  for (const ctxTokens of [10000, 60000, 99999]) assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'main-interactive', ctxTokens }, { profile: 'strong' }), 'compaction.onCold'), 'off', `${ctxTokens}: below 100k`);
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'main-interactive', ctxTokens: 100000 }, { profile: 'strong' }), 'compaction.onCold'), 'results');
  assert.equal(v(resolve({ model: 'claude-opus-5-5', kind: 'main-interactive' }, { profile: 'strong' }), 'compaction.onCold'), 'off', 'context unknown: the ctx rule does not match');
  const opusTm = resolve({ model: 'claude-opus-5-5', kind: 'teammate' }, { profile: 'strong' });
  assert.deepEqual([v(opusTm, 'resume.adviceMinContext'), v(opusTm, 'resume.refuseMinContext')], [200000, 200000], 'the 150k floors are for r025 only (0.4.1 item 2: other teammates 200k)');
  assert.deepEqual([v(opusTm, 'rotate.adviceAtContext'), v(opusTm, 'rotate.noteAtContext')], [300000, [250000, 300000]], '0.4.1 item 2: STRONG keeps its 250k extra note on top of the Opus mark');
});

test('profile off and a disabled plugin: every cell inactive; the governor is never part of the table', () => {
  for (const kind of policy.KINDS) {
    assert.deepEqual([resolve({ model: 'claude-mythos-5-2', kind }, { profile: 'off' }).active, resolve({ model: 'claude-mythos-5-2', kind }, { profile: 'off' }).inactiveReason], [false, 'profile off']);
  }
  const r = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_DISABLE: '1' } });
  assert.equal(policy.cellActive(policy.makeCell({}, r.config), r.config).reason, 'disabled');
  assert.equal(policy.KNOB_PATHS.some((k) => /effort|model|thinking/i.test(k)), false);
});

// ---------------------------------------------------------------- precedence

test('precedence: built-in < profile rules (later wins) < config.json key < rules.byModel (family, then model id) < overlay rules (file order) < constraint', () => {
  const cell = { model: 'claude-mythos-5-2', kind: 'subagent-resumed', effort: 'max' };
  const base = resolve(cell, { profile: 'off' });
  assert.equal(src(base, 'rules.level'), 'default', 'profile off: no rules, the built-in constant');
  assert.equal(src(resolve(cell), 'rules.level'), 'standard:r025-rules', 'the later STANDARD rule wins over base');
  assert.equal(src(resolve(cell, { profile: 'strong' }), 'rules.level'), 'strong:r025-strong', 'STRONG rules come after STANDARD');
  const file = JSON.stringify({ rules: { level: 'lite', byModel: { mythos: 'full', 'claude-mythos-5-2': 'strong' } }, compaction: { onAuto: 'stub' } });
  const withFile = resolve(cell, { profile: 'strong', fileText: file });
  assert.deepEqual(withFile.knobs['rules.level'].trace.map((t) => t.source), ['default', 'standard:base', 'standard:r025-rules', 'strong:r025-strong', 'config.json', 'config:rules.byModel.mythos', 'config:rules.byModel.claude-mythos-5-2']);
  assert.equal(v(withFile, 'rules.level'), 'strong');
  const overlay = policy.validatePolicy({ version: 1, rules: [{ id: 'one', when: { family: ['mythos'] }, set: { 'rules.level': 'lite', 'compaction.onAuto': 'stub' } }, { id: 'two', when: { kind: ['subagent-resumed'] }, set: { 'rules.level': 'full' } }] }, 'policy.json');
  const withOverlay = resolve(cell, { profile: 'strong', fileText: file, overlay });
  assert.deepEqual([v(withOverlay, 'rules.level'), src(withOverlay, 'rules.level')], ['full', 'policy.json:two'], 'overlay after config, later overlay rule wins');
  assert.deepEqual([v(withOverlay, 'compaction.onAuto'), src(withOverlay, 'compaction.onAuto')], ['native', 'constraint:stub-scope'], 'a stub never reaches a resumed subagent (S5a), whatever any rule says');
  const oneShot = resolve({ ...cell, kind: 'subagent-oneshot' }, { profile: 'strong', fileText: file, overlay });
  assert.deepEqual([v(oneShot, 'compaction.onAuto'), src(oneShot, 'compaction.onAuto')], ['stub', 'policy.json:one'], 'stub allowed for one-shot subagents');
});

test('G6 precedence: name and type conditions are separate; among rules that match, the later one wins (the overlay after the profile)', () => {
  const overlay = policy.validatePolicy({
    version: 1,
    rules: [
      { id: 'by-type', when: { agentType: '^teammate$' }, set: { 'rotate.adviceAtContext': 200000 } },
      { id: 'by-name', when: { name: '^m[1-5]-' }, set: { 'rotate.adviceAtContext': 300000 } },
    ],
  }, 'policy.json');
  const member = resolve({ model: 'claude-opus-5-5', kind: 'teammate', agentType: 'teammate', name: 'm1-parser' }, { overlay });
  assert.deepEqual([v(member, 'rotate.adviceAtContext'), src(member, 'rotate.adviceAtContext')], [300000, 'policy.json:by-name']);
  const other = resolve({ model: 'claude-opus-5-5', kind: 'teammate', agentType: 'teammate', name: 'scout' }, { overlay });
  assert.deepEqual([v(other, 'rotate.adviceAtContext'), src(other, 'rotate.adviceAtContext')], [200000, 'policy.json:by-type']);
  const typeNamedLikeAMember = resolve({ model: 'claude-opus-5-5', kind: 'subagent-oneshot', agentType: 'm1-tool' }, { overlay });
  assert.equal(v(typeNamedLikeAMember, 'rotate.adviceAtContext'), null, 'a type is never tested by a name condition');
  const unknownRole = resolve({ model: 'claude-opus-5-5', kind: 'teammate', typeOrName: 'm2-x' }, { overlay });
  assert.equal(src(unknownRole, 'rotate.adviceAtContext'), 'policy.json:by-name', 'a hook agent_type of unknown role is tested by both');
  // The pack's own name route (rules.packs.hunter.nameRegex), off by default.
  const named = resolve({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm1-parser' }, { fileText: JSON.stringify({ rules: { packs: { hunter: { nameRegex: '^m[1-5]-' } } } }) });
  assert.deepEqual([named.cell.packs, v(named, 'rules.pack')], [['hunter'], 'hunter-v2']);
  assert.deepEqual(resolve({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm1-parser' }).cell.packs, []);
});

test('G8: the example team-workflow overlay validates and gives members and challengers (by name) the workflow numbers, pack and long-agent lines; nobody else', () => {
  // B3 (G5): the overlay also keeps the workflow's marker lines in spill previews (members, challengers, hunter-* agents).
  // 0.4.6 fix 1 (FF2): team-seats-r025-no-rotate (no rotation for Fable/Mythos seats, as in max-measured).
  assert.deepEqual([EXAMPLE.rejected, EXAMPLE.errors, EXAMPLE.rules.map((r) => r.id)], [false, [], ['team-members', 'team-challengers', 'team-seats-r025-no-rotate', 'workflow-markers', 'agent-connectors-0.4.6']]);
  for (const name of ['m1-parser', 'm5-crypto-2', 'r5-parser']) {
    const r = resolve({ model: 'claude-opus-5-5', kind: 'teammate', effort: 'xhigh', name }, { overlay: EXAMPLE });
    assert.deepEqual([v(r, 'resume.adviceMinContext'), v(r, 'rotate.adviceAtContext'), v(r, 'rotate.noteAtContext'), v(r, 'rules.pack'), v(r, 'rules.longAgentLines')], [150000, 300000, 300000, 'hunter-v2', LONG3], name);
  }
  // Everyone else keeps STANDARD's values (0.4.1 item 2: an Opus teammate's note at 300k; none for a one-shot agent).
  for (const [name, kind, want] of [['m6-x', 'teammate', [300000]], ['scout', 'teammate', [300000]], ['m1-parser', 'subagent-oneshot', null]]) {
    const r = resolve({ model: 'claude-opus-5-5', kind, name }, { overlay: EXAMPLE });
    assert.deepEqual(v(r, 'rotate.noteAtContext'), want, `${name} ${kind}`);
    assert.equal(r.knobs['rotate.noteAtContext'].source.startsWith('policy.json'), false, `${name} ${kind}`);
  }
  // Documentation only: nothing loads config/examples/ (the overlay is <data>/policy.json).
  assert.equal(Object.values(policy.POLICY_FILES).some((f) => f.includes('examples')), false);
});

// ---------------------------------------------------------------- rejection

test('rejection: a set that names effort, thinking or the model rejects the whole policy; unknown or bad knobs drop one assignment; unreadable conditions drop the rule', () => {
  for (const k of ['effort', 'effort.level', 'model', 'rules.model', 'thinking', 'thinking.type', 'budget_tokens', 'output_config.effort', 'reasoning.effort']) {
    const r = policy.validatePolicy({ version: 1, rules: [{ id: 'fine', set: { 'rules.level': 'full' } }, { id: 'x', when: { kind: ['teammate'] }, set: { [k]: 'low' } }] }, 'p');
    assert.equal(r.rejected, true, k);
    assert.deepEqual(r.rules, [], `${k}: no rule survives`);
    assert.match(r.errors[0], /not knobs; the whole policy is rejected/);
  }
  const r = policy.validatePolicy({
    version: 1,
    rules: [
      { id: 'mixed', set: { 'rules.level': 'full', 'window.size': 1, 'shape.bash.minChars': 0, 'rotate.noteAtContext': 'big' } },
      { id: 'mixed', set: { 'rules.level': 'lite' } },
      { id: 'bad id!', set: { 'rules.level': 'lite' } },
      { id: 'when-key', when: { mood: ['happy'] }, set: { 'rules.level': 'lite' } },
      { id: 'when-val', when: { kind: ['boss'] }, set: { 'rules.level': 'lite' } },
      { id: 'when-re', when: { name: '(' }, set: { 'rules.level': 'lite' } },
      { id: 'empty', set: {} },
      { id: 'all-bad', set: { 'rules.level': 'ultra' } },
      'not a rule',
      { id: 'ctx-dash', when: { ctx: ['50–100k'], requests: ['≤10'] }, set: { 'rules.level': 'lite' } },
    ],
  }, 'p');
  assert.equal(r.rejected, false);
  assert.deepEqual(r.rules.map((x) => x.id), ['mixed', 'ctx-dash']);
  assert.deepEqual(r.rules[0].set, { 'rules.level': 'full' }, 'only the valid assignment stays');
  assert.deepEqual(r.rules[1].when, { ctx: ['50-100k'], requests: ['0-10'] }, "the PLAN's en dash and ≤ are read (as the shell-safe ids)");
  for (const want of ['window.size: not a knob', 'shape.bash.minChars: out of range', 'rotate.noteAtContext: expected a number or null', 'duplicate id', '"id" must be', 'unknown condition "mood"', '"kind": unknown "boss"', '"name": "(" is not a pattern the plugin runs (`(`', '"set" must name at least one knob', 'no valid assignment left', 'not an object']) {
    assert.ok(r.errors.some((e) => e.includes(want)), `${want}: ${r.errors.join(' | ')}`);
  }
  for (const [obj, want] of [[null, 'not a JSON object'], [{ rules: {} }, '"rules" must be a list'], [{ version: 2, rules: [] }, 'version 2 is not 1']]) {
    const x = policy.validatePolicy(obj, 'p');
    assert.equal(x.rejected, true);
    assert.match(x.errors[0], new RegExp(want));
  }
});

test('a shipped file that is missing or rejected leaves its profile on the built-in constants and says so', () => {
  const r = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: 'strong' } });
  const res = policy.resolveCell({ cell: policy.makeCell({ model: 'claude-mythos-5-2', kind: 'teammate', effort: 'max' }, r.config), cfg: r.config, defaults: DEFAULTS, explicit: {}, shipped: { standard: SHIPPED.standard, strong: null } });
  assert.deepEqual(res.errors, ['policy.strong.json: not available; its rules are not applied']);
  assert.equal(v(res, 'rules.level'), 'full', 'the STANDARD layer still applies');
  const none = policy.resolveCell({ cell: policy.makeCell({ model: 'claude-mythos-5-2' }, r.config), cfg: r.config, defaults: DEFAULTS, explicit: {}, shipped: {} });
  assert.equal(none.errors.length, 2);
  for (const k of policy.KNOB_PATHS) assert.equal(none.knobs[k].source, 'default', k);
});

// ---------------------------------------------------------------- values, models, bands

test('knob values: types, ranges, null as off, lists without repeats, marker prefixes only (G5; B3 review F6); the default markers are 0.2.x\'s', () => {
  const ok = [['rules.level', 'strong'], ['window.tokens', null], ['window.tokens', 100000], ['rotate.noteAtContext', 300000], ['rotate.noteAtContext', null], ['keepalive.maxPings', 0], ['compaction.minFreedShare', 0.5], ['rules.longAgentLines', []], ['shape.bash.markers', ['DONE R', 'HANDOFF R']], ['ttl.perAgent', 'off']];
  for (const [k, val] of ok) assert.equal(policy.checkKnobValue(k, val), null, `${k}=${JSON.stringify(val)}`);
  const bad = [['rules.level', 'auto'], ['window.tokens', 99999], ['window.tokens', 0], ['window.tokens', 2e6], ['rotate.noteAtContext', 1.5], ['keepalive.maxPings', 9], ['keepalive.enabled', 'yes'], ['compaction.minFreedShare', 0.2], ['rules.strongLines', ['tools', 'x']], ['ttl.perAgent', 'on'], ['shape.bash.markers', ''], ['shape.bash.markers', []], ['shape.bash.markers', '^POC:'], ['shape.bash.markers', ['']], ['shape.bash.markers', ['x'.repeat(41)]], ['shape.bash.markers', ['a\nb']], ['shape.bash.markers', Array(21).fill('x')]];
  for (const [k, val] of bad) assert.notEqual(policy.checkKnobValue(k, val), null, `${k}=${JSON.stringify(val)}`);
  // The default prefixes reproduce 0.2.x's marker lines (`^\s*(POC|CONTROL):`) on sample lines.
  const m = core.prefixMatcher(HUNTER_DEFAULTS.shape.bash.markers); // the pack on: 0.2.x's POC: / CONTROL:
  const re = core.EVIDENCE_PATTERNS.find(([kind]) => kind === 'marker')[1];
  for (const line of ['POC: x', '  CONTROL: y', '\tPOC:', 'xPOC: no', 'POCX: no', 'poc: no', 'CONTROL no']) assert.equal(!!m.exec(line), re.test(line), line);
});

test('price classes: every current model, by its cache-read share of the input price; ids as Bedrock, Vertex and Claude Code spell them; unknown -> the safest class', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const want = { r025: 0.025, r05: 0.05, r10: 0.1 };
  for (const [id, entry] of Object.entries(DEFAULTS.models)) {
    assert.ok(prices[id], `${id} has prices`);
    assert.ok(Math.abs(prices[id].cacheRead / prices[id].input - want[entry.class]) < 1e-9, `${id}: read ${prices[id].cacheRead} / input ${prices[id].input} is class ${entry.class}`);
    assert.equal(policy.familyOf(id), entry.family, id);
  }
  for (const id of ['claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-mythos-5-2', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5']) assert.ok(DEFAULTS.models[id], `${id} in the table`);
  const info = (m) => policy.modelInfo(m, DEFAULTS.models);
  assert.deepEqual(info('claude-mythos-5-2'), { id: 'claude-mythos-5-2', family: 'mythos', class: 'r025', classSource: 'table', oneM: false });
  assert.equal(info('claude-fable-5').class, 'r10', 'Fable 5 reads cost 0.1x input: r10');
  for (const spelled of ['claude-opus-5-5[1m]', 'CLAUDE-OPUS-5-5', 'anthropic.claude-opus-5-5', 'us.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5@20261101', 'claude-opus-5-5-20261101']) assert.equal(info(spelled).class, 'r05', spelled);
  for (const unknown of ['claude-opus-6', 'opus', 'some-model', '', null, 42]) {
    const i = info(unknown);
    assert.equal(i.class, policy.SAFEST_CLASS, String(unknown));
    assert.notEqual(i.classSource, 'table');
  }
  assert.equal(info('claude-opus-6').family, 'opus', 'the family is still known');
  assert.equal(policy.modelInfo('claude-opus-6', { 'claude-opus-6': { family: 'opus', class: 'r05' } }).class, 'r05', 'config models adds a model');
});

test('bands and token parsing', () => {
  // Shell-safe ids: no <, >, = that a slash command's shell line would eat.
  assert.deepEqual([0, 49999, 50000, 99999, 100000, 199999, 200000, 399999, 400000, 699999, 700000, 5e6].map(policy.ctxBand), ['0-50k', '0-50k', '50-100k', '50-100k', '100-200k', '100-200k', '200-400k', '200-400k', '400-700k', '400-700k', '700k+', '700k+']);
  assert.deepEqual([0, 10, 11, 30, 31, 100, 101, 300, 301].map(policy.reqBand), ['0-10', '0-10', '11-30', '11-30', '31-100', '31-100', '101-300', '101-300', '300+']);
  for (const b of [...policy.CTX_BANDS, ...policy.REQ_BANDS]) assert.match(b.id, /^[0-9a-z+-]+$/, `${b.id} is safe to type in a shell`);
  // The older spellings stay accepted on input.
  for (const [old, id, list] of [['<50k', '0-50k', policy.CTX_BANDS], ['>700k', '700k+', policy.CTX_BANDS], ['<=10', '0-10', policy.REQ_BANDS], ['>300', '300+', policy.REQ_BANDS], ['≤10', '0-10', policy.REQ_BANDS], [' 700K+ ', '700k+', policy.CTX_BANDS]]) assert.equal(policy.bandId(old, list), id, old);
  for (const x of [-1, NaN, '5', null]) assert.equal(policy.ctxBand(x), null);
  assert.equal(policy.bandId('400–700k', policy.CTX_BANDS), '400-700k');
  assert.equal(policy.bandId('≤10', policy.REQ_BANDS), '0-10');
  assert.equal(policy.bandId('lots', policy.REQ_BANDS), null);
  assert.deepEqual(['300k', '1.2m', '450000', ' 50K ', 'x', '', -1].map(policy.parseTokens), [300000, 1200000, 450000, 50000, null, null, null]);
});

test('unknown facts match only rules that do not constrain them; config kinds and exclude switch cells off', () => {
  const r = resolve({});
  assert.deepEqual([r.cell.kind, r.cell.effort, r.cell.ctx, r.cell.class], [null, null, null, 'unknown']); // WP5 D2: was 'r10' (the safest class)
  assert.equal(v(r, 'keepalive.enabled'), false, 'kind unknown: the main-interactive rule does not match');
  assert.equal(v(r, 'prefix.toolDiet'), 'defer', 'the base rule still does');
  const cfg = (o) => core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(o), env: {} }).config;
  const off = cfg({ kinds: { teammate: false }, exclude: { agentRegex: '^scratch-', modelRegex: 'haiku' } });
  const cell = (f) => policy.makeCell(f, off);
  assert.equal(policy.cellActive(cell({ kind: 'teammate' }), off).reason, 'kinds.teammate is off');
  assert.equal(policy.cellActive(cell({ kindGroup: 'teammate' }), off).reason, 'kinds.teammate is off');
  assert.match(policy.cellActive(cell({ kind: 'subagent-oneshot', agentType: 'scratch-1' }), off).reason, /exclude\.agentRegex/);
  assert.match(policy.cellActive(cell({ kind: 'subagent-oneshot', model: 'claude-haiku-5-5' }), off).reason, /exclude\.modelRegex/);
  assert.equal(policy.cellActive(cell({ kind: 'subagent-oneshot', model: 'claude-opus-5-5' }), off).active, true);
});

// ---------------------------------------------------------------- telemetry hooks and views

test('telemetry hooks (T6): every record can carry the cell and the rule behind each acting knob', () => {
  const r = resolve({ model: 'claude-mythos-5-2', kind: 'teammate', effort: 'max', ctxTokens: 420000, requests: 64, name: 'm1-x' }, { profile: 'strong' });
  assert.deepEqual(policy.cellTag(r.cell), { family: 'mythos', class: 'r025', kind: 'teammate', effort: 'max', ctxBand: '400-700k', reqBand: '31-100' });
  const sources = policy.knobSources(r);
  assert.equal(sources['rules.level'], 'strong:r025-strong');
  assert.equal(sources['keepalive.enabled'], 'standard:keepalive-not-teammates');
  assert.equal('compaction.keepRecentRequests' in sources, false, 'built-in constants are not listed');
  assert.deepEqual(policy.cellTag(policy.makeCell({ kindGroup: 'main' }, DEFAULTS)).kind, 'main');
});

test('formatCell explains every knob with its source, scope and the step that will act on it; off says nothing acts', () => {
  const text = policy.formatCell(resolve({ model: 'claude-opus-5-5', kind: 'teammate', effort: 'high' }, { profile: 'strong' }));
  for (const k of policy.KNOB_PATHS) assert.match(text, new RegExp(`^  ${k.replace(/\./g, '\\.')} `, 'm'), k);
  assert.match(text, /window\.tokens +433000 +strong:strong-window +session floor; agent; acts from B4/); // 0.5.0: STRONG's rule (was standard:base)
  assert.match(text, /ttl\.perAgent .* no effect in this version$/m); // round B F12: was "not built (D9)"
  assert.match(policy.formatCell(resolve({ model: 'claude-opus-5-5' }, { profile: 'off' })), /inactive \(profile off\): nothing below acts/);
});

test('golden grid: the effective tables of the shipped profiles equal the checked-in snapshots, the hunter pack off (the default) and on (+hunter: the 0.4.6 grid) (regenerate: node plugin-v5/tools/policy-grid.mjs --write)', () => {
  for (const profile of ['standard', 'strong']) {
    for (const hunter of [false, true]) {
      const want = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', `policy-grid.${profile}${hunter ? '+hunter' : ''}.txt`), 'utf8');
      const got = gridText(profile, { hunter });
      if (got !== want) {
        const a = got.split('\n');
        const b = want.split('\n');
        const i = a.findIndex((l, n) => l !== b[n]);
        assert.fail(`${profile}${hunter ? '+hunter' : ''}: first difference at line ${i + 1}:\n  now:      ${a[i]}\n  snapshot: ${b[i]}`);
      }
    }
  }
  // The grid covers every kind, every effort, every class, the pack and the review role (the pack's cells with the pack on).
  const strong = gridText('strong', { hunter: true });
  for (const s of policy.KINDS) assert.ok(strong.includes(` ${s} `), s);
  for (const s of ['strong:r025-strong-pack', 'strong:r025-strong-review', 'standard:teams-ttl', 'strong:cold-compact', 'standard:keepalive-main-r05']) assert.ok(strong.includes(s), s);
});

test('clone safety: resolveCell returns lists the caller can change without touching the tables', () => {
  const r = resolve({ model: 'claude-mythos-5-2', kind: 'teammate' });
  r.knobs['rules.longAgentLines'].value.push('x');
  assert.deepEqual(v(resolve({ model: 'claude-mythos-5-2', kind: 'teammate' }), 'rules.longAgentLines'), LONG3);
  assert.deepEqual(DEFAULTS.rules.longAgentLines, []);
  const d = clone(DEFAULTS);
  assert.deepEqual(d, DEFAULTS);
});
