// hard-rule: the user's rule, enforced by the build. Effort, thinking settings and the model are
// never changed (0.5.0 has no effort governor). Config v2 and the policy table: every shipped policy file
// under every profile, the example overlay and overlays that set every knob are driven through the real mod too.
// The real mod handlers (turn.step, agent.spawn) and the real command-hook handlers are driven with
// fixtures under the shipped defaults and every shipped preset; a request must reach `next` as the very object
// the engine passed (identity, not equality), its stream and result must come back unchanged, and no hook
// output may carry a model, effort or thinking field or rewrite a tool call's input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as shape from '../lib/shape.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, bigMarkdown, bigOutput, hookInput } from './helpers.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as fg from '../lib/foreground.mjs';
import { fake, capture, runStep, runSpawn, runStart } from './mod-fake.mjs';
import { ENV_ALLOWLIST, FORBIDDEN_ENV, HARD_RULE_EXCEPTION, HARD_RULE_EXCEPTIONS, forbiddenOk, deepFreeze, MODELS, EFFORTS, AGENTS, PRESETS, driveMatrix, expectCells } from './hard-rule-matrix.mjs';

test('the shipped defaults: no effort governor; profiles are off, standard, strong, safe; no profile switch or variable changes effort', () => {
  assert.equal('effort' in DEFAULTS, false);
  assert.deepEqual(core.PROFILES, ['off', 'standard', 'strong', 'safe']);
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: null, envConfigText: null, env: {} });
  assert.equal('effort' in r.config, false);
  assert.deepEqual(r.errors, []);
  for (const p of core.PROFILES) {
    const c = core.resolveConfig({ defaults: DEFAULTS, fileText: profile.applyChange(null, p), env: {} }).config;
    assert.equal('effort' in c, false, `profile ${p}`);
    const env = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: p } }).config;
    assert.equal('effort' in env, false, `USAGE_SAVER_PROFILE=${p}`);
  }
});

test('static: no knob names effort, thinking or the model; every shipped policy file and the example overlay set only knobs and validate clean; a policy naming one is rejected whole', () => {
  for (const p of policy.KNOB_PATHS) assert.equal(policy.isForbiddenName(p), false, `knob ${p}`);
  for (const p of ['effort', 'effort.profile', 'output_config.effort', 'model', 'rules.model', 'models.x', 'thinking', 'thinking.budget_tokens', 'maxThinkingTokens', 'reasoning.level']) assert.equal(policy.isForbiddenName(p), true, p);
  const files = [['standard', path.join(ROOT, 'config', 'policy.standard.json')], ['strong', path.join(ROOT, 'config', 'policy.strong.json')], ['example', path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json')], ['max-measured', path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json')]];
  for (const [name, file] of files) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const r of raw.rules) for (const k of Object.keys(r.set)) {
      assert.ok(policy.KNOB_PATHS.includes(k), `${name}:${r.id}: ${k} is a knob`);
      assert.doesNotMatch(k, /effort|model|thinking|budget/i, `${name}:${r.id}: ${k}`);
    }
    const v = policy.validatePolicy(raw, name);
    assert.deepEqual([v.rejected, v.errors], [false, []], name);
    assert.equal(v.rules.length, raw.rules.length, `${name}: every rule kept`);
  }
  for (const bad of [{ effort: 'high' }, { 'effort.level': 'low' }, { model: 'claude-haiku-5-5' }, { 'rules.model': 'x' }, { 'thinking.budget_tokens': 0 }, { maxThinkingTokens: 1 }]) {
    const v = policy.validatePolicy({ version: 1, rules: [{ id: 'ok', when: {}, set: { 'rules.level': 'lite' } }, { id: 'bad', when: {}, set: { ...bad, 'rules.level': 'full' } }] }, 'test');
    assert.equal(v.rejected, true, JSON.stringify(bad));
    assert.deepEqual(v.rules, [], 'the whole policy, not just the rule');
  }
});

// The matrix with no saved decision; the saved-decision runs are hard-rule-decision-*.test.mjs.
// B3: tool.call joins it (every call by identity but a whole-file Read of a large document, which gets a line
// limit only); the STANDARD defaults shape that Read (not vacuous).
for (const preset of PRESETS) {
  test(`turn.step, agent.spawn and tool.call pass every request through by identity: ${preset.name}`, async () => {
    const r = await driveMatrix(preset, 'none');
    if (preset.name === 'defaults, data folder found, no config.json') assert.ok(r.shapedReads > 0, 'the Read limit acts under the defaults');
    // B6: the diet acts (placement, removal, listing) under STANDARD and the all-max overlay (not vacuous).
    if (preset.name === 'defaults, data folder found, no config.json' || preset.name.startsWith('v2: strong + every knob at its most aggressive')) assert.ok(r.dietActs > 0, 'the diet acts');
  });
}

// B2: the rule texts the plugin sends are statements about tools and files; none names effort, a thinking
// setting or a model (tests/rules-text.test.mjs checks the wording in detail).
test('static: no rule text file (config/rules/*.txt) names effort, thinking, a token budget or a model', () => {
  const dir = path.join(ROOT, 'config', 'rules');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt'));
  assert.ok(files.length >= 8);
  for (const f of files) {
    const t = fs.readFileSync(path.join(dir, f), 'utf8').replace(/usage-saver/g, 'plugin');
    assert.doesNotMatch(t, /effort|think|reasoning|budget|max_tokens|\bmodels?\b|\b(fable|mythos|opus|sonnet|haiku)\b/i, f);
  }
});

test('static: the plugin sets no environment name outside the allowlist, none that selects a model, effort or thinking, each by a literal on its own line, each allowlisted name exactly once', () => {
  // The allowlist in the code is the PLAN A3 list, kept here independently.
  assert.deepEqual([...lc.SWITCH_NAMES].sort(), [...ENV_ALLOWLIST].sort());
  const sources = [];
  for (const dir of ['hooks', 'lib', 'scripts']) for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((x) => x.endsWith('.mjs'))) sources.push([`${dir}/${f}`, fs.readFileSync(path.join(ROOT, dir, f), 'utf8')]);
  const seen = [];
  for (const [file, src] of sources) {
    const code = src.replace(/^\s*\/\/.*$/gm, '');
    // Any way of writing to the environment: $.env.set, env.set, process.env assignment, an `env` noun handed on.
    const calls = [...code.matchAll(/\benv\s*\.\s*set\s*\(\s*([^,)]*)/g)].map((m) => m[1].trim());
    if (file !== 'hooks/mod.mjs') assert.deepEqual(calls, [], `${file}: no env.set outside the mod`);
    if (file.startsWith('hooks/') || file.startsWith('lib/')) assert.doesNotMatch(code, /process\.env(\.\w+|\[[^\]]+\])\s*=[^=]/, `${file}: no process.env assignment`);
    for (const arg of calls) {
      const lit = /^(['"])([A-Z0-9_]+)\1$/.exec(arg);
      assert.ok(lit, `$.env.set name must be a string literal: ${arg}`);
      assert.ok(ENV_ALLOWLIST.includes(lit[2]), `${lit[2]} is not in the allowlist`);
      // 0.4.0: the one forbidden-named exception, and only with its one value as a literal on the same line.
      // 0.5.0: two named exceptions: the first with its one value as a literal on the same line, the second with the value
      // the closed check already passed (a variable, never a literal that could differ).
      if (lit[2] === HARD_RULE_EXCEPTIONS[0].name) assert.match(code, /\benv\.set\('CLAUDE_CODE_MODEL_CAPABILITIES', '-mid_conv_system'\);/);
      else if (lit[2] === HARD_RULE_EXCEPTIONS[1].name) assert.match(code, /\benv\.set\('SLASH_COMMAND_TOOL_CHAR_BUDGET', value\);/);
      else assert.doesNotMatch(lit[2], FORBIDDEN_ENV);
      seen.push(lit[2]);
    }
    for (const line of code.split('\n')) assert.ok((line.match(/\benv\s*\.\s*set\s*\(/g) || []).length <= 1, `${file}: one env.set per line`);
  }
  assert.deepEqual([...seen].sort(), [...ENV_ALLOWLIST].sort(), 'each allowlisted name has exactly one $.env.set line');
  assert.equal(HARD_RULE_EXCEPTIONS.length, 2, 'exactly two named exceptions');
  for (const name of ENV_ALLOWLIST) if (!HARD_RULE_EXCEPTIONS.some((x) => x.name === name)) assert.doesNotMatch(name, FORBIDDEN_ENV);
  assert.deepEqual(ENV_ALLOWLIST.filter((n) => FORBIDDEN_ENV.test(n)), HARD_RULE_EXCEPTIONS.map((x) => x.name), 'exactly the two named exceptions are forbidden-named switches');
  assert.deepEqual(lc.HARD_RULE_EXCEPTIONS.map((x) => x.name), HARD_RULE_EXCEPTIONS.map((x) => x.name), 'the same two in the code');
  assert.equal(lc.HARD_RULE_EXCEPTIONS.length, 2);
  for (const x of lc.HARD_RULE_EXCEPTIONS) assert.ok(typeof x.reason === 'string' && x.reason !== '' && typeof x.valueRule === 'string' && x.valueRule !== '', `${x.name}: a value rule and a reason`);
});

test('static: every model / effort / thinking variable of Claude Code 2.1.330 is impossible to set (forbidden pattern, off the allowlist, refused by the value check)', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cc-2.1.330-env-model-effort-thinking.json'), 'utf8'));
  assert.ok(fx.names.length >= 50);
  for (const must of ['ANTHROPIC_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_EFFORT', 'CLAUDE_CODE_SUBAGENT_EFFORT', 'MAX_THINKING_TOKENS', 'CLAUDE_CODE_DISABLE_THINKING', 'CLAUDE_CODE_ALWAYS_ENABLE_EFFORT', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) assert.ok(fx.names.includes(must), must);
  let exceptions = 0;
  for (const name of fx.names) {
    assert.match(name, FORBIDDEN_ENV, `${name} is caught by the forbidden pattern`);
    for (const v of ['claude-opus-5-5', 'max', '32000', 'off', '1', 'true', '', 'mid_conv_system', '+mid_conv_system', '-advisor']) assert.equal(lc.allowedSwitchValue(name, v), false, `${name}=${v} refused`);
    // 0.4.0: the one exception is on the allowlist with its one value; every other name stays off it.
    if (name === HARD_RULE_EXCEPTION.name) {
      exceptions++;
      assert.equal(lc.allowedSwitchValue(name, HARD_RULE_EXCEPTION.value), true);
      continue;
    }
    assert.equal(ENV_ALLOWLIST.includes(name), false, name);
    assert.equal(lc.SWITCH_NAMES.includes(name), false, name);
    assert.equal(lc.allowedSwitchValue(name, HARD_RULE_EXCEPTION.value), false, `${name}=${HARD_RULE_EXCEPTION.value} refused`);
  }
  assert.equal(exceptions, 1, 'the fixture holds the exception name (it is a capability variable of 2.1.330)');
});

test('static: no switch can carry a model, an effort level or a thinking setting: knobs are session-scoped and not forbidden-named, values come from closed sets', () => {
  const VALUE_BAD = /model|effort|thinking|budget|reasoning|claude|opus|sonnet|haiku|fable|mythos|low|medium|high|xhigh|max|adaptive|enabled|disabled/i;
  for (const sw of lc.SWITCHES) {
    assert.equal(policy.isForbiddenName(sw.knob), false, sw.knob);
    const k = policy.KNOBS[sw.knob];
    assert.match(k.scope, /^session/, `${sw.knob} is a session knob`);
    const candidates = k.type === 'enum' ? k.values : [null, k.min, k.max, 433000, 333000];
    for (const v of candidates) {
      const out = sw.env(v);
      if (out === null) continue;
      assert.ok(lc.allowedSwitchValue(sw.name, out), `${sw.name}=${out}`);
      assert.doesNotMatch(out, VALUE_BAD, `${sw.name}=${out}`);
    }
    // Words that select a model, effort or thinking are refused as values of every switch.
    for (const bad of ['claude-opus-5-5', 'opus', 'max', 'xhigh', 'high', 'low', 'adaptive', '1m', '', ' 433000', '433000\n']) assert.equal(lc.allowedSwitchValue(sw.name, bad), false, `${sw.name}=${JSON.stringify(bad)}`);
  }
});

test('setSwitch (the only $.env.set site) refuses any name off the allowlist and any value outside the switch\'s closed set, before calling the engine', async () => {
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cc-2.1.330-env-model-effort-thinking.json'), 'utf8'));
  const f = fake({ env: {} });
  for (const name of fx.names) for (const v of ['claude-opus-5-5', 'max', '0', 'off']) assert.ok((await mod.setSwitch(f.$, name, v)).refused, `${name}=${v}`);
  for (const [name, v] of [['CLAUDE_CODE_AUTO_COMPACT_WINDOW', '50'], ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'max'], ['CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'padded-countdown'], ['CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'true'], ['CLAUDE_CODE_ENABLE_AWAY_SUMMARY', '1'], ['CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', '24h'], ['CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', undefined], ['CLAUDE_CODE_PROMPT_CACHE_TTL', '24h'], ['CLAUDE_CODE_PROMPT_CACHE_TTL', 'auto'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', '7999'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', '200001'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', '012000'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', '12000.5'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', 'max'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', '']]) {
    assert.ok((await mod.setSwitch(f.$, name, v)).refused, `${name}=${v}`);
  }
  assert.deepEqual(f.sets, [], 'nothing reached the engine');
  for (const [name, v] of [['CLAUDE_CODE_AUTO_COMPACT_WINDOW', '433000'], ['CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'off'], ['CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'false'], ['CLAUDE_CODE_ENABLE_AWAY_SUMMARY', '0'], ['CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', '1h'], ['CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', '1'], ['CLAUDE_CODE_MODEL_CAPABILITIES', '-mid_conv_system'], ['CLAUDE_CODE_PROMPT_CACHE_TTL', '5m'], ['SLASH_COMMAND_TOOL_CHAR_BUDGET', '12000']]) assert.deepEqual(await mod.setSwitch(f.$, name, v), {});
  assert.equal(f.sets.length, 9, 'the allowed ones do (not vacuous)');
});

test('session.start under every preset x interactive/headless x 5 main models: the identical event, only allowlisted names with allowed values, nothing with the levers off', async () => {
  let setsSeen = 0;
  for (const preset of PRESETS) {
    const cellsOn = expectCells(preset);
    for (const isInteractive of [true, false]) {
      for (const model of MODELS) {
        mod.resetForTest(() => 1_000_000);
        const files = {};
        if (preset.configJson !== undefined) files['/data/config.json'] = preset.configJson;
        if (preset.overlay !== undefined) files['/data/policy.json'] = preset.overlay;
        const f = fake({ env: { HOME: '/hm/u', ...preset.env }, files, model });
        const e = deepFreeze({ cwd: '/w', surface: isInteractive ? 'terminal' : null, isInteractive });
        const r = await runStart(capture().hooks, f.$, e);
        assert.equal(r.sent.length, 1);
        assert.equal(r.sent[0], e, `${preset.name}: identical event`);
        assert.equal(r.returned, r.result);
        for (const [name, value] of f.sets) {
          assert.ok(ENV_ALLOWLIST.includes(name), `${preset.name}: ${name}`);
          assert.ok(forbiddenOk(name, value), `${preset.name}: ${name}=${value}`);
          assert.ok(lc.allowedSwitchValue(name, value), `${preset.name}: ${name}=${value}`);
        }
        if (!cellsOn) assert.deepEqual(f.sets, [], `${preset.name}: levers off, nothing set`);
        setsSeen += f.sets.length;
      }
    }
  }
  assert.ok(setsSeen > 0, 'the presets with levers on do set switches (not vacuous)');
});

test('static: every `next(` call in the mod is a pass-through, except the Read line limit and the foreground rewrites', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const sites = [...src.matchAll(/\bnext\(([^;\n]*)\)/g)].map((m) => m[1].trim());
  // B3: the Read shaping site hands a whole-file Read on with a line limit (shape.headCall) and nothing else.
  // 0.4.0 items 3 / 4: `fgCall` (the Agent fan-out and a subagent's background Bash, built by lib/foreground.mjs,
  // checked below); `v`: the stream tap hands the engine's own value to the stream beneath (inner.next(v)).
  const allowed = new Set(['e', 'act ? headCall(e, act) : e', 'fgCall', 'v']);
  for (const s of sites) assert.ok(allowed.has(s), `unreviewed next(...) call: next(${s})`);
  assert.equal(sites.filter((s) => s === 'act ? headCall(e, act) : e').length, 1, 'the Read limit');
  assert.equal(sites.filter((s) => s === 'fgCall').length, 1, 'the subagent Bash foreground rewrite');
  // The Agent fan-out hands its call to the B9 advice code, which calls next(e) with it.
  assert.equal((src.match(/\bonAgentCall\(\$, fgCall, next\)/g) || []).length, 1, 'the Agent fan-out rewrite');
  assert.equal((src.match(/\bonAgentCall\(/g) || []).length, 2, 'onAgentCall is reached only from onAgentTool (and defined once)');
  // The tap's own `next(v)` method and its one call of the stream beneath, nothing else.
  assert.equal(sites.filter((s) => s === 'v').length, 2, 'the tap');
  assert.equal((src.match(/\binner\.next\(v\)/g) || []).length, 1, 'v only as the tapped stream\'s own next');
  assert.equal((src.match(/^\s*next\(v\) \{$/gm) || []).length, 1, 'and the tap\'s method');
  // fgCall is the model's call as it came, or the foreground form lib/foreground.mjs builds: nothing else.
  const fgAssign = [...src.matchAll(/const fgCall = ([^;\n]*);/g)].map((m) => m[1]);
  assert.deepEqual(fgAssign.sort(), ['fgPlan && fgPlan.rewrite ? fg.foregroundAgent(e) : e', 'plan && plan.rewrite ? fg.foregroundBash(e) : e'].sort());
  const fgSrc = fs.readFileSync(path.join(ROOT, 'lib', 'foreground.mjs'), 'utf8');
  assert.match(fgSrc, /export function foregroundAgent\(e\) \{\n  return \{ \.\.\.e, run_in_background: false \};\n\}/);
  assert.match(fgSrc, /export function foregroundBash\(e\) \{\n  return \{ \.\.\.e, run_in_background: false, timeout: BASH_FOREGROUND_MAX_MS \};\n\}/);
  for (const [fn, add] of [[fg.foregroundAgent, ['run_in_background']], [fg.foregroundBash, ['run_in_background', 'timeout']]]) {
    const e0 = Object.freeze({ tool: 'Agent', tool_use_id: 'toolu_1', model: 'opus', effort: 'max', prompt: 'p', run_in_background: true });
    const out = fn(e0);
    for (const k of Object.keys(e0)) if (!add.includes(k)) assert.equal(out[k], e0[k], `${k} by identity`);
    assert.deepEqual(Object.keys(out).filter((k) => !(k in e0)).sort(), add.filter((k) => !(k in e0)).sort());
    assert.equal(out.run_in_background, false);
  }
  // The Read rewrite adds `limit` to the model's Read call and changes nothing else (no effort, model or
  // thinking field can ride on it).
  const e = Object.freeze({ tool: 'Read', tool_use_id: 'toolu_1', agentId: 'a1', file_path: '/w/BIG.md', requestMeta: { x: 1 } });
  const out = shape.headCall(e, { headLines: 80 });
  assert.deepEqual(Object.keys(out).sort(), [...Object.keys(e), 'limit'].sort());
  for (const k of Object.keys(e)) assert.equal(out[k], e[k], `${k} by identity`);
  assert.equal(out.limit, 80);
  const shapeSrc = fs.readFileSync(path.join(ROOT, 'lib', 'shape.mjs'), 'utf8');
  assert.match(shapeSrc, /export function headCall\(e, plan\) \{\n  return \{ \.\.\.e, limit: plan\.headLines \};\n\}/);
  assert.doesNotMatch(src, /\bthinking\b|budget_tokens|maxThinkingTokens/i, 'the mod never names a thinking setting');
});

test('command hooks under the defaults: no output carries a model, effort or thinking field, or rewrites a tool call (updatedInput)', () => {
  const base = tmpDir();
  try {
    const ws = path.join(base, 'ws');
    const cfgDir = path.join(base, 'cfg');
    write(path.join(cfgDir, 'agents', 'hunter-finder.md'), '---\nname: hunter-finder\nmodel: claude-mythos-5-2\n---\n');
    const doc = write(path.join(ws, 'brief.md'), bigMarkdown());
    const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data') }, cfgDir, home: base });
    const agentCall = (ti) => hookInput({ cwd: ws, agent_id: undefined, agent_type: undefined, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: ti });
    const inputs = [
      ['session-start', hookInput({ cwd: ws, hook_event_name: 'SessionStart', source: 'startup', agent_id: undefined })],
      ['subagent-start', hookInput({ cwd: ws, hook_event_name: 'SubagentStart' })],
      ['compact', hookInput({ cwd: ws, hook_event_name: 'PreCompact', trigger: 'auto' })],
      ['pre-read', hookInput({ cwd: ws, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: doc } })],
      ['pre-agent', agentCall({ subagent_type: 'general-purpose', model: 'opus', description: 'hunt', prompt: 'Follow ~/.claude/agents/hunter-finder.md. Hunt U1.' })],
      ['pre-agent', agentCall({ subagent_type: 'hunter-finder', model: 'sonnet', description: 'hunt', prompt: 'Hunt U1.' })],
      ['post-bash', hookInput({ cwd: ws, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'make test' }, tool_response: { stdout: bigOutput(600), stderr: '', interrupted: false } })],
    ];
    const BAD = /^(model|effort|effortLevel|thinking|budget_tokens|maxThinkingTokens|updatedInput|env)$/;
    const scan = (v, where) => {
      if (!v || typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v)) {
        assert.doesNotMatch(k, BAD, `${where}: output key ${k}`);
        scan(x, where);
      }
    };
    let acted = 0;
    for (const [name, input] of inputs) {
      const out = h.runHook(name, input, ctx());
      scan(out, name);
      if (Object.keys(out).length) acted++;
    }
    assert.ok(acted >= 4, 'the fixtures drive the handlers down their acting paths');
  } finally {
    rm(base);
  }
});

// B2 review F3: the main session's effort is READ (hook input, --effort on the process command
// line, effortLevel settings) to pick its rules level. Proof that no path writes it: the readers contain no
// write, log, env assignment or process access, and the only consumer puts it into the policy cell (a value
// the hooks read; no output carries it, as the test above shows for every handler).
test('static: the main-session effort and model readers only read: no write, no env assignment, no process access; the effort flows only into the policy cell', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'handlers.mjs'), 'utf8');
  for (const fn of ['processArgv', 'flagOf', 'managedSettingsFile', 'settingsSources', 'mainModelOf', 'mainModelRaw', 'mainEffortOf', 'mainFacts']) {
    const start = src.search(new RegExp(`^(?:export )?function ${fn}\\(`, 'm'));
    assert.ok(start >= 0, fn);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    assert.doesNotMatch(body, /writeText|appendText|mkdirp|rename\(|remove\(|setTimes|writeJson|writeOnce|markOnce|appendEvent|\blog\(|env\.[A-Za-z_]+\s*=[^=]|env\[[^\]]+\]\s*=[^=]|process\./, `${fn} only reads`);
  }
  // mainEffortOf's result is used in one place: the cell facts of mainFacts.
  const uses = [...src.matchAll(/mainEffortOf\(/g)].length;
  assert.equal(uses, 2, 'its definition and the one call in mainFacts');
  assert.match(src, /facts: \{ model: m\.model, oneM: m\.oneM, kind: mainKindOf\(ctx\.io\.env\), kindGroup: 'main', effort: ef\.effort,/);
  // Nothing in the plugin writes an effort setting or variable.
  for (const dir of ['lib', 'hooks', 'scripts']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((x) => x.endsWith('.mjs'))) {
      const s = fs.readFileSync(path.join(ROOT, dir, f), 'utf8');
      assert.doesNotMatch(s, /effortLevel['"]?\s*[:=]\s*(?!.*\?)[^;]*writ|setPath\([^)]*effortLevel|env\.set\([^)]*EFFORT/i, `${dir}/${f}`);
    }
  }
});

test('static: the diet hooks never force a cache rewrite (breakPromptCache) or pin a tool in front; their only answers are isDeferred: true, isOffered: false and a listing text', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /breakPromptCache\s*:/, 'no breakPromptCache answer');
  assert.doesNotMatch(src, /isDeferred:\s*false/, 'never pins a tool in front');
  assert.equal((src.match(/isDeferred:\s*true/g) || []).length, 1, 'one deferral site');
  // B9b review F1: the second site refuses a CALL of the plugin's own keep-alive fork (never a list: the fork's
  // list stays its parent's, so the cache it reads is unchanged).
  assert.equal((src.match(/isOffered:\s*false/g) || []).length, 2, 'the diet removal site and the keep-alive fork call refusal');
  assert.match(src, /if \(isKaFork\(e\)\) return e && e\.for === 'call' \? \{ isOffered: false \} : next\(e\);/);
  assert.match(src, /out = \{ \.\.\.r, isDeferred: true \};/);
  assert.match(src, /out = \{ \.\.\.\(r && typeof r === 'object' \? r : \{\}\), isOffered: false \};/);
  // The listing answers carry only `text`.
  for (const m of src.matchAll(/out = \{ \.\.\.r, text: ([^}]+) \};/g)) assert.ok(['t.text', 'null', 'strip.text'].includes(m[1].trim()), m[0]);
  const dietSrc = fs.readFileSync(path.join(ROOT, 'lib', 'diet.mjs'), 'utf8');
  assert.doesNotMatch(dietSrc.replace(/^\s*\/\/.*$/gm, ''), /\b(effort|thinking|budget_tokens)\b/i, 'diet.mjs names no effort or thinking');
  assert.ok(!/\bmodel\s*:/.test(dietSrc), 'diet.mjs sets no model');
});
