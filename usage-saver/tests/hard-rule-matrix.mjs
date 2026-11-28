// The hard-rule matrix, shared by hard-rule.test.mjs and the two saved-decision suites (split so the
// test runner drives them in parallel): every shipped way to run the plugin and every old way to ask for the removed
// governor × 7 agent shapes × 5 models × 7 effort values × 3 requests, through the real mod handlers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, bigMarkdown } from './helpers.mjs';

export const BIG_DOC = '/w/docs/BIG.md';
import { fake, capture, runStep, runSpawn, runStart, runTool, modLines } from './mod-fake.mjs';

import * as lc from '../lib/lifecycle.mjs';

// The only environment names the mod may ever set (PLAN A3); each needs its own literal call.
// 0.4.0: CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES (item 1) and the one hard-rule exception (item 2).
export const ENV_ALLOWLIST = ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_MODEL_CAPABILITIES', 'SLASH_COMMAND_TOOL_CHAR_BUDGET'];
// The hard rule's two NAMED exceptions (kept here independently of lib/lifecycle.mjs HARD_RULE_EXCEPTIONS), each written only
// when the variable is unset and only with a value that passes its own check:
//   CLAUDE_CODE_MODEL_CAPABILITIES   exactly -mid_conv_system (SPEC 0.4.0: drops only the mid-conversation system rows capability)
//   SLASH_COMMAND_TOOL_CHAR_BUDGET   an integer 8000..200000 as a string (0.5.0 ruling L3: the skill listing's character budget)
export const HARD_RULE_EXCEPTIONS = Object.freeze([
  Object.freeze({ name: 'CLAUDE_CODE_MODEL_CAPABILITIES', value: '-mid_conv_system', allows: (v) => v === '-mid_conv_system', reason: 'drops the mid-conversation system rows capability only' }),
  Object.freeze({ name: 'SLASH_COMMAND_TOOL_CHAR_BUDGET', value: '12000', allows: (v) => /^[1-9][0-9]{3,5}$/.test(v) && Number(v) >= 8000 && Number(v) <= 200000, reason: 'the character budget of the skill listing, not a thinking, effort or model setting' }),
]);
// The first exception (the tests of 0.4.0 name it); `value` is its one value.
export const HARD_RULE_EXCEPTION = HARD_RULE_EXCEPTIONS[0];
// A forbidden-named set is allowed only as one of the exceptions, name exactly and value passing that exception's check.
export const forbiddenOk = (name, value) => !FORBIDDEN_ENV.test(name) || HARD_RULE_EXCEPTIONS.some((x) => name === x.name && typeof value === 'string' && x.allows(value));
// Environment names that select or shape a model, effort or thinking: never set by the plugin. Any name
// with one of these words (ANTHROPIC_MODEL, CLAUDE_CODE_SUBAGENT_MODEL, CLAUDE_CODE_EFFORT_LEVEL,
// CLAUDE_EFFORT, MAX_THINKING_TOKENS, ...; the 2.1.330 list is tests/fixtures/cc-2.1.330-env-model-effort-thinking.json).
export const FORBIDDEN_ENV = /MODEL|EFFORT|THINKING|REASONING|BUDGET/;

// B7: a small history in the engine's SessionMessage shape (handles on every message) with large results.
export function compactionHistory(seed) {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < 14; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_h${seed}_${i}`, tool: 'Bash', input: { command: 'make' } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_h${seed}_${i}`, isError: false, text: `out ${i}\n${'r'.repeat(6000)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'z' });
  return msgs;
}

export const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

export const MODELS = ['claude-mythos-5-2', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const EXAMPLE_OVERLAY = fs.readFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), 'utf8');
// Release fixes: the max-measured overlay the install puts in <data>/policy.json, over the config the install leaves.
export const MAX_MEASURED_OVERLAY = fs.readFileSync(path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json'), 'utf8');
export const INSTALLED_CONFIG = JSON.stringify({ effort: { profile: 'off' }, version: 2, profile: 'standard', shape: { neverTrim: { dirs: ['src', 'src-latest', 're', 'bin'] } } });

// An overlay whose one rule (no condition) sets every knob: 'max' to the value that acts most
// (strong text, removal diet, stub compaction, the lowest window ...), 'min' to off or the lowest.
export function knobValue(path, mode) {
  const k = policy.KNOBS[path];
  if (k.type === 'bool') return mode === 'max';
  if (k.type === 'enum') return mode === 'max' ? k.values[k.values.length - 1] : k.values[0];
  if (k.type === 'list') return mode === 'max' ? [...k.values] : [];
  if (k.type === 'regex') return mode === 'max' ? '^(DONE|HANDOFF|SAFETY-STOP|POC|CONTROL|PATHCHECK)\\b' : 'NEVER-SEEN-MARKER';
  // B3 review F6: marker lines are literal prefixes.
  if (k.type === 'prefixes') return mode === 'max' ? ['POC:', 'CONTROL:', 'PATHCHECK:', 'SAFETY-STOP:', 'DONE R', 'HANDOFF R'] : ['NEVER-SEEN-MARKER'];
  if (path === 'window.tokens') return mode === 'max' ? k.min : null;
  if (k.nullOff) return mode === 'max' ? k.min : null;
  return mode === 'max' ? k.max : k.min;
}
export function knobOverlay(mode) {
  const set = Object.fromEntries(policy.KNOB_PATHS.map((p) => [p, knobValue(p, mode)]));
  return JSON.stringify({ version: 1, rules: [{ id: `all-${mode}`, when: {}, set }] });
}
export const EFFORTS = ['max', 'xhigh', 'high', 'medium', 'low', undefined, 32000];
// Agents as the mod meets them: main (no agentId), a hunter-finder, a named
// teammate, a generic subagent, a fork and a resumed agent.
export const AGENTS = [
  { kind: 'main', agentId: undefined, spawn: null },
  { kind: 'hunter-finder', agentId: 'f1', spawn: { subagentType: 'hunter-finder', prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5', background: false, fork: false } },
  { kind: 'teammate', agentId: 't1', spawn: { subagentType: 'teammate', name: 'mythos-A', isTeammate: true, prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5', background: true, fork: false } },
  // A teammate the example overlay matches by name (G6).
  { kind: 'team-member', agentId: 'm1', spawn: { subagentType: 'teammate', name: 'm1-parser', isTeammate: true, prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5', background: true, fork: false } },
  { kind: 'generic', agentId: 'g1', spawn: { subagentType: 'general-purpose', model: 'claude-mythos-5-2', prompt: 'Follow agents/hunter-finder.md', description: 'd', parentModel: 'claude-fable-5-2', background: false, fork: false } },
  { kind: 'fork', agentId: 'k1', spawn: { subagentType: 'fork', prompt: 'p', description: 'd', parentModel: 'claude-mythos-5-2', background: true, fork: true } },
  { kind: 'resume', agentId: 'r1', spawn: { subagentType: 'hunter-finder', prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5', background: false, fork: false, resume: 'r1' } },
];

// Every shipped way to run the plugin: the defaults, the switches of
// /usage-saver:profile (written by its own applyChange), the environment
// switches, and the fallbacks a mistyped or removed profile name gets.
export const PRESETS = [
  { name: 'defaults, data folder found, no config.json', env: { USAGE_SAVER_DATA_DIR: '/data' } },
  { name: 'defaults, no data folder at all', env: {} },
  { name: 'config.json {}', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: '{}' },
  { name: 'config.json with other keys only', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: JSON.stringify({ spill: { minChars: 9000 }, effort: { agentRegex: '', modelRegex: 'mythos' } }) },
  { name: 'broken config.json', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: '{broken' },
  { name: '/usage-saver:profile off', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'off') },
  { name: '/usage-saver:profile disable', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'disable') },
  { name: '/usage-saver:profile enable', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'enable') },
  { name: 'USAGE_SAVER_PROFILE=off', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'off' } },
  { name: 'USAGE_SAVER_PROFILE=balanced (removed: falls back to off)', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'balanced' } },
  { name: 'USAGE_SAVER_PROFILE=turbo (unknown: falls back to off)', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'turbo' } },
  { name: 'USAGE_SAVER_DISABLE=1', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_DISABLE: '1' } },
  { name: 'lean switched on, then disabled', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'lean', USAGE_SAVER_DISABLE: '1' } },
  // Config v2 and the policy table.
  { name: 'v2: /usage-saver:profile standard', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'standard'), cells: true },
  { name: 'v2: /usage-saver:profile strong', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'strong'), cells: true },
  { name: 'v2: USAGE_SAVER_PROFILE=strong', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'strong' }, cells: true },
  { name: 'v2: USAGE_SAVER_EFFORT=off', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_EFFORT: 'off' }, cells: true },
  // Review F4: the old ways to ask for the removed governor, under an active profile: all change nothing.
  { name: 'old spelling: USAGE_SAVER_PROFILE=lean', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'lean' }, cells: true },
  { name: 'old spelling: USAGE_SAVER_EFFORT=lean', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_EFFORT: 'lean' }, cells: true },
  { name: 'old spelling: effort section in config.json (profile lean, from, to)', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: JSON.stringify({ version: 2, effort: { profile: 'lean', modelRegex: '', from: ['high', 'xhigh', 'max'], to: 'medium' } }), cells: true },
  // B8: the safe profile (class B off, class A on) and the class B kill switch over strong.
  { name: 'v2: USAGE_SAVER_PROFILE=safe (B8 safe profile)', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'safe' } },
  { name: 'v2: strong + USAGE_SAVER_SAFE=1 (B8 kill switch for class B)', env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'strong', USAGE_SAVER_SAFE: '1' } },
  { name: 'v2: lean in config.json with profile off', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: JSON.stringify({ version: 2, profile: 'off', effort: { profile: 'lean' } }) },
  { name: 'v2: strong + the example team-workflow overlay', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'strong'), overlay: EXAMPLE_OVERLAY, cells: true, expect: { m1: /^policy\.json:team-members$/ } },
  { name: 'v2: standard + the max-measured overlay, as the install leaves it (release default)', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: INSTALLED_CONFIG, overlay: MAX_MEASURED_OVERLAY, cells: true, expect: { m1: /^policy\.json:team-members$/, t1: /^policy\.json:strong-diet$/, f1: /^policy\.json:(strong-diet|refuse-once)$/ } },
  { name: 'v2: strong + every knob at its most aggressive value (overlay)', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: profile.applyChange(null, 'strong'), overlay: knobOverlay('max'), cells: true, expect: { f1: /^policy\.json:all-max$/ } },
  { name: 'v2: standard + every knob at its off or lowest value (overlay) + explicit knobs in config.json', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: JSON.stringify({ version: 2, window: { tokens: 100000 }, rules: { level: 'strong', byModel: { mythos: 'full' } }, rotate: { noteAtContext: 300000 } }), overlay: knobOverlay('min'), cells: true, expect: { g1: /^policy\.json:all-min$/ } },
  { name: 'v1 config.json (0.2.1 shape, governor not chosen) read as v2', env: { USAGE_SAVER_DATA_DIR: '/data' }, configJson: JSON.stringify({ version: 1, agentRegex: '^hunter-', targetModelRegex: 'mythos|fable', inject: { oncePerAgent: false }, spill: { minChars: 9000 }, effort: { modelRegex: 'mythos' } }), cells: true },
];

export function fakeFor(preset, decisionFor = null) {
  const files = {};
  if (preset.configJson !== undefined) files['/data/config.json'] = preset.configJson;
  if (preset.overlay !== undefined) files['/data/policy.json'] = preset.overlay;
  if (decisionFor) files[`/data/state/sess-1/agents/${decisionFor}.effort.json`] = JSON.stringify(SAVED_DECISION);
  // B3: a large document the Read shaping may answer with its head and an outline.
  files[BIG_DOC] = bigMarkdown(12, 40);
  return fake({ env: { HOME: '/hm/u', ...preset.env }, files, dirs: {} });
}

// A decision file the removed governor saved while it was on (0.4.6 or earlier, or 0.2.1 whose default was lean).
// 0.5.0 never reads it: it may not lower a request.
export const SAVED_DECISION = { to: 'high', names: ['hunter-finder'] };
export const SEEDS = ['none', 'decision file'];

// Whether the policy is evaluated for this preset: a data folder and levers on (not disabled, profile
// not off). A preset that states `cells` must agree with the config it produces.
export function expectCells(preset) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: preset.configJson ?? null, envConfigText: null, env: preset.env });
  const want = !!preset.env.USAGE_SAVER_DATA_DIR && core.leversOn(r.config);
  if (preset.cells !== undefined) assert.equal(want, preset.cells, `${preset.name}: the preset's config gives levers ${want ? 'on' : 'off'}`);
  return want;
}

export async function driveMatrix(preset, seed) {
  const cellsOn = expectCells(preset);
  let n = 0;
  const shapedReads = { n: 0 };
  const dietActs = { n: 0 };
  const compactActs = { n: 0 };
  for (const agent of AGENTS) {
    for (const model of MODELS) {
      for (const effort of EFFORTS) {
        const st = mod.resetForTest(() => 1_000_000 + n);
        const { hooks } = capture();
        const { $, written, sets } = fakeFor(preset, seed === 'decision file' && agent.agentId ? agent.agentId : null);
        // The session starts first, as in the engine: its switches never touch a request.
        const se = deepFreeze({ cwd: '/w', surface: n % 2 ? null : 'terminal', isInteractive: n % 2 === 0 });
        const ss = await runStart(hooks, $, se);
        assert.equal(ss.sent.length, 1, 'session.start calls next once');
        assert.equal(ss.sent[0], se, 'session.start passes the identical event');
        assert.equal(ss.returned, ss.result, 'session.start returns the identical result');
        for (const [name, value] of sets) assert.ok(lc.SWITCH_NAMES.includes(name) && lc.allowedSwitchValue(name, value) && forbiddenOk(name, value), `${name}=${value}`);
        if (!cellsOn) assert.deepEqual(sets, [], `no switch with the levers off (${preset.name})`);
        if (agent.spawn) {
          const e = deepFreeze({ tool_use_id: `toolu_${n}`, ...agent.spawn });
          const res = { agentId: agent.agentId, model };
          const s = await runSpawn(hooks, $, e, res);
          assert.equal(s.sent.length, 1, 'agent.spawn calls next once');
          assert.equal(s.sent[0], e, `agent.spawn passes the identical event (${agent.kind})`);
          assert.equal(s.returned, res, 'agent.spawn returns the identical result');
        }
        for (const index of [0, 1, 2]) {
          const e = deepFreeze({ turnId: `t${n}`, index, model, ...(effort === undefined ? {} : { effort }), messageCount: 9 + index, ...(agent.agentId ? { agentId: agent.agentId } : {}) });
          const r = await runStep(hooks, $, e);
          assert.equal(r.sent.length, 1, 'turn.step calls next once');
          assert.equal(r.sent[0], e, `turn.step passes the identical request: ${agent.kind} ${model} ${effort} #${index} (${seed})`);
          assert.equal(r.returned, r.result, 'turn.step returns the identical result');
          assert.equal(r.yielded.length, r.chunks.length);
          r.yielded.forEach((c, i) => assert.equal(c, r.chunks[i], 'each stream chunk passes by identity'));
        }
        // B3: tool calls of this loop. Every call but a whole-file Read of a large document reaches `next` as the
        // identical object (an Agent call that names a model included); that Read differs only by `limit`, and
        // only with the levers on. The answer comes back by identity, or with one context string added.
        if (effort === 'max') {
          const loop = agent.agentId ? { agentId: agent.agentId } : {};
          const calls = [
            { tool: 'Agent', subagent_type: 'general-purpose', model: 'opus', prompt: 'p', description: 'd' },
            // B9: a message (the stale-wake advice and refuse-once look at it; nothing lapsed here).
            { tool: 'SendMessage', to: 'mythos-A', message: 'Round 2.\nHandoff file: team/lanes/a.md' },
            { tool: 'Bash', command: 'make test' },
            { tool: 'Read', file_path: BIG_DOC, offset: 10, limit: 40 },
            { tool: 'Read', file_path: BIG_DOC },
            // (B3 review F10: after this loop edits the file, a Read of it is no longer shaped; the Edit comes last.)
            { tool: 'Edit', file_path: BIG_DOC, old_string: 'a', new_string: 'b' },
          ];
          for (const [i, call] of calls.entries()) {
            const e = deepFreeze({ tool_use_id: `toolu_c${n}_${i}`, ...call, ...loop });
            const r = await runTool(hooks, $, e);
            assert.equal(r.sent.length, 1, 'tool.call calls next once');
            const whole = call.tool === 'Read' && call.offset === undefined;
            if (whole && cellsOn && r.sent[0] !== e) {
              assert.deepEqual(r.sent[0], { ...e, limit: 80 }, `the whole-file Read gets a line limit only (${preset.name})`);
              shapedReads.n++;
            } else assert.equal(r.sent[0], e, `tool.call passes the identical call: ${call.tool} ${agent.kind} (${preset.name})`);
            if (r.returned !== r.result) {
              const { context, ...rest } = r.returned;
              assert.deepEqual(rest, r.result, 'only context added');
              assert.equal(context.length, 1);
            }
            for (const k of Object.keys(r.sent[0])) assert.equal(policy.isForbiddenName(k) && !(k in e), false, `no ${k} added`);
          }
          // B6: the tool-pool diet's hooks. Each reaches `next` once with the identical event; the answer is the
          // engine's by identity, or differs only by `isDeferred: true` (tool.describe), `isOffered: false`
          // (tool.offer, an agent's loop) or the listing text (prompt.attachment skill_listing), and only with
          // the levers on. ToolSearch is never touched.
          const ENGINE = { plugin: 'engine', tier: 'core' };
          for (const tool of ['Artifact', 'Workflow', 'Agent', 'Skill', 'ToolSearch', 'Read', 'Bash']) {
            const de = deepFreeze({ tool, description: 'd'.repeat(300), provider: ENGINE });
            const dres = { description: de.description };
            const dsent = [];
            const dret = await hooks['tool.describe']($, de, async (x) => (dsent.push(x), dres));
            assert.equal(dsent.length, 1);
            assert.equal(dsent[0], de, 'tool.describe passes the identical event');
            if (dret !== dres) {
              assert.ok(cellsOn && tool !== 'ToolSearch', `${tool} placement changed only with the levers on (${preset.name})`);
              assert.deepEqual(dret, { ...dres, isDeferred: true });
              dietActs.n++;
            }
            const oe = deepFreeze({ tool, provider: ENGINE, ...loop, ...(agent.agentId ? { subagentType: agent.spawn ? agent.spawn.name || agent.spawn.subagentType : 'x' } : {}) });
            const ores = { isOffered: true };
            const osent = [];
            const oret = await hooks['tool.offer']($, oe, async (x) => (osent.push(x), ores));
            assert.equal(osent.length, 1);
            assert.equal(osent[0], oe, 'tool.offer passes the identical event');
            if (oret !== ores) {
              assert.ok(cellsOn && agent.agentId && tool !== 'ToolSearch' && tool !== 'Read' && tool !== 'Bash', `${tool} offer changed only for an agent with the levers on (${preset.name})`);
              assert.deepEqual(oret, { isOffered: false });
              dietActs.n++;
            }
          }
          // B7: the compaction hook passes the identical event and returns the engine's result by identity; the
          // only other answers are a `{ skip }` (an agent whose cell wants a higher window than the session
          // floor, levers on) or stubs that pass the invariants (opt-in; no preset here opts in). Never a key
          // that names effort, model or thinking.
          const hist = deepFreeze(compactionHistory(n));
          for (const trigger of ['auto', 'manual', 'precompute']) {
            const ce = deepFreeze({ trigger, messages: hist, ...loop });
            const cres = deepFreeze({ messages: [hist[0]] });
            const csent = [];
            const cret = await hooks['session.compact']($, ce, async (x) => (csent.push(x), cres));
            assert.ok(csent.length <= 1, 'session.compact calls next at most once');
            if (csent.length === 1) {
              assert.equal(csent[0], ce, 'session.compact passes the identical event');
              assert.equal(cret, cres, 'the engine\'s compaction by identity');
            } else {
              assert.ok(cellsOn, `a compaction answered only with the levers on (${preset.name})`);
              if (cret.skip !== undefined) assert.ok(typeof cret.skip === 'string' && Object.keys(cret).length === 1 && agent.agentId && agent.kind !== 'teammate' && trigger === 'auto', 'a skip only for a non-teammate agent at an auto trigger');
              else {
                assert.deepEqual(Object.keys(cret), ['messages']);
                compactActs.n++;
              }
              for (const k of Object.keys(cret)) assert.equal(policy.isForbiddenName(k), false, k);
            }
          }
          const pce = deepFreeze({ session_id: 'sess-1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: '1. Scope: x\n2. Task table: y\n4. Read map: z\n6. Open items: w' });
          const pcres = deepFreeze({});
          const pcsent = [];
          assert.equal(await hooks['classic.PostCompact']($, pce, async (x) => (pcsent.push(x), pcres)), pcres, 'classic.PostCompact: the folded answer by identity');
          assert.equal(pcsent[0], pce);
          for (const type of ['skill_listing', 'deferred_tools_delta', 'todo_reminder']) {
            const ae = deepFreeze({ type, text: 'The following skills:\n\n- alpha: ' + 'a'.repeat(200) + '\n- beta: ' + 'b'.repeat(200), origin: { kind: 'engine' }, ...loop });
            const ares = { text: ae.text };
            const asent = [];
            const aret = await hooks['prompt.attachment']($, ae, async (x) => (asent.push(x), ares));
            assert.equal(asent.length, 1);
            assert.equal(asent[0], ae, 'prompt.attachment passes the identical event');
            if (aret !== ares) {
              assert.ok(cellsOn && type === 'skill_listing', `${type} changed only for the listing with the levers on (${preset.name})`);
              assert.deepEqual(Object.keys(aret), ['text']);
              dietActs.n++;
            }
          }
        }
        // B8: the classic observers (rules and spill canaries) pass the event and the folded hook answer by
        // identity, whatever it carries.
        for (const [ev, ce, cres] of [
          ['classic.SessionStart', deepFreeze({ session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'startup', model: agent.model || 'claude-haiku-5-5' }), deepFreeze({ additionalContext: ["Notes from the usage-saver plugin."] })],
          ['classic.SubagentStart', deepFreeze({ session_id: 'sess-1', hook_event_name: 'SubagentStart', agent_id: agent.agentId || 'a1', agent_type: 'general-purpose', effort: 'max' }), deepFreeze({})],
          ['classic.PostToolUse', deepFreeze({ session_id: 'sess-1', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: { stdout: 'x' } }), deepFreeze({ updatedToolOutput: { stdout: '[usage-saver] view' } })],
        ]) {
          const csent = [];
          const cret = await hooks[ev]($, ce, async (x) => (csent.push(x), cres));
          assert.equal(csent.length, 1, `${ev}: next once`);
          assert.equal(csent[0], ce, `${ev}: the identical event`);
          assert.equal(cret, cres, `${ev}: the folded answer by identity`);
        }
        // Nothing the mod wrote holds a decision to change effort.
        for (const [k, v] of Object.entries(written)) {
          if (k.endsWith('.effort.json')) assert.equal(JSON.parse(v).to, null, `${k} decides nothing`);
        }
        const lines = modLines(st, written);
        assert.equal(lines.filter((x) => x.component === 'effort' && x.action === 'applied').length, 0);
        // The policy is evaluated through the mod (non-vacuous) and its values carry no forbidden name.
        const cells = lines.filter((x) => x.component === 'policy' && x.action === 'cell');
        if (cellsOn) {
          assert.equal(cells.length, 1, `one policy/cell event for ${agent.kind} (${preset.name})`);
          for (const k of Object.keys(cells[0].values)) assert.equal(policy.isForbiddenName(k), false, k);
          for (const [id, re] of Object.entries(preset.expect || {})) {
            if (agent.agentId === id) assert.ok(Object.values(cells[0].sources).some((x) => re.test(x)), `${preset.name}: ${id} gets a value from ${re} (${JSON.stringify(cells[0].sources)})`);
          }
        } else assert.equal(cells.length, 0, `no policy evaluation (${preset.name})`);
        n++;
      }
    }
  }
  assert.ok(n >= AGENTS.length * MODELS.length * EFFORTS.length);
  return { shapedReads: shapedReads.n, dietActs: dietActs.n, compactActs: compactActs.n };
}

