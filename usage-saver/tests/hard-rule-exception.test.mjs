// 0.4.0 item 2: the one narrow exception to the hard rule (SPEC-0.4.0 "Hard rule"). CLAUDE_CODE_MODEL_CAPABILITIES
// stays forbidden except the exact value `-mid_conv_system`, written only when the variable is unset. Proven here:
// no other value is ever written; nothing is written when the variable is already set (env, empty string, settings
// env, another process of this plugin, unreadable sources); every other forbidden name stays refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';
import { ENV_ALLOWLIST, FORBIDDEN_ENV, HARD_RULE_EXCEPTION, forbiddenOk } from './hard-rule-matrix.mjs';

const NAME = 'CLAUDE_CODE_MODEL_CAPABILITIES';
const VALUE = '-mid_conv_system';
const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
// Values that must never be written: near misses, lists, other capabilities, model and effort words.
// The shipped profiles leave the switch at keep (build probes i1, i2h on 2.1.332 and i2h331 on 2.1.331: a value set at
// session.start comes after Claude Code read its capabilities); a policy overlay opts in. Every write test opts in.
const OPT_IN = { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'caps-on', when: {}, set: { 'cache.midConvSystem': 'off' } }] }) };
const BAD_VALUES = ['', ' ', 'mid_conv_system', '+mid_conv_system', '-mid_conv_system ', ' -mid_conv_system', '-mid_conv_system,', '-mid_conv_system,-advisor', '-advisor', '-MID_CONV_SYSTEM', '-mid_conv_system\n', 'max', 'claude-opus-5-5', 'off', '1', 'true', '0', 'null', 'undefined'];

async function start(f, e = headless, now = 1_000_000) {
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const before = f.sets.length;
  const r = await runStart(hooks, f.$, e);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0], e, 'session.start passes the identical event');
  const lines = modLines(st, f.written);
  return { st, sets: f.sets.slice(before), life: lines.filter((x) => x.component === 'lifecycle') };
}
const capSets = (sets) => sets.filter(([n]) => n === NAME);

test('the first exception is one name and one value, the same in the code and in this test; the second is the skill listing budget (two forbidden-named switches in all)', () => {
  assert.deepEqual({ name: lc.HARD_RULE_EXCEPTIONS[0].name, value: lc.HARD_RULE_EXCEPTIONS[0].value }, { name: HARD_RULE_EXCEPTION.name, value: HARD_RULE_EXCEPTION.value });
  assert.ok(Object.isFrozen(lc.HARD_RULE_EXCEPTIONS));
  const forbiddenNamed = lc.SWITCHES.filter((sw) => FORBIDDEN_ENV.test(sw.name));
  assert.deepEqual(forbiddenNamed.map((sw) => sw.name), [NAME, 'SLASH_COMMAND_TOOL_CHAR_BUDGET'], 'the only forbidden-named switches');
  const sw = forbiddenNamed[0];
  assert.equal(sw.exception, true);
  assert.equal(sw.values(VALUE), true, 'its closed value set holds the one value');
  for (const v of BAD_VALUES) assert.equal(sw.values(v), false, `and nothing else: ${JSON.stringify(v)}`);
  assert.equal(lc.SWITCHES.filter((x) => x.exception).length, 2, 'two named exceptions');
  assert.equal(sw.knob, 'cache.midConvSystem');
  assert.equal(policy.isForbiddenName(sw.knob), false, 'the knob name carries no forbidden word');
  // The knob maps to the value or to nothing: keep -> nothing written, off -> the one value.
  assert.deepEqual(policy.KNOBS['cache.midConvSystem'].values, ['keep', 'off']);
  assert.equal(sw.env('keep'), null);
  assert.equal(sw.env('off'), VALUE);
  for (const v of [null, undefined, '', 'on', 'true', 1, VALUE]) assert.equal(sw.env(v), null, `knob value ${JSON.stringify(v)} writes nothing`);
});

test('no other value is ever allowed or written: allowedSwitchValue, setSwitch (before the engine), forbiddenOk', async () => {
  assert.equal(lc.allowedSwitchValue(NAME, VALUE), true);
  for (const v of BAD_VALUES) assert.equal(lc.allowedSwitchValue(NAME, v), false, JSON.stringify(v));
  for (const v of [undefined, null, 0, 1, true, ['-mid_conv_system'], { value: VALUE }]) assert.equal(lc.allowedSwitchValue(NAME, v), false, String(v));
  const f = fake({ env: {} });
  for (const v of [...BAD_VALUES, undefined, null]) assert.ok((await mod.setSwitch(f.$, NAME, v)).refused, JSON.stringify(v));
  assert.deepEqual(f.sets, [], 'nothing reached the engine');
  assert.deepEqual(await mod.setSwitch(f.$, NAME, VALUE), {});
  assert.deepEqual(f.sets, [[NAME, VALUE]]);
  for (const v of BAD_VALUES) assert.equal(forbiddenOk(NAME, v), false, JSON.stringify(v));
  assert.equal(forbiddenOk(NAME, VALUE), true);
});

test('static: the mod writes the name in one place, with the value as a literal, behind its own value check', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const lines = src.split('\n').filter((l) => /\benv\s*\.\s*set\s*\(\s*'CLAUDE_CODE_MODEL_CAPABILITIES'/.test(l));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\s*return \$\.env\.set\('CLAUDE_CODE_MODEL_CAPABILITIES', '-mid_conv_system'\);$/);
  // The case refuses any other value before the set (a second check beside allowedSwitchValue).
  assert.match(src, /case 'CLAUDE_CODE_MODEL_CAPABILITIES':\n\s*if \(value !== '-mid_conv_system'\) return \{ refused: [^}]+\};\n\s*return \$\.env\.set\('CLAUDE_CODE_MODEL_CAPABILITIES', '-mid_conv_system'\);/);
  // No other source file names the variable in a write.
  for (const dir of ['hooks', 'lib', 'scripts']) {
    for (const file of fs.readdirSync(path.join(ROOT, dir)).filter((x) => x.endsWith('.mjs'))) {
      const code = fs.readFileSync(path.join(ROOT, dir, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
      if (`${dir}/${file}` === 'hooks/mod.mjs') continue;
      assert.doesNotMatch(code, /env\s*\.\s*set\s*\(/, `${dir}/${file}`);
      assert.doesNotMatch(code, /process\.env\.CLAUDE_CODE_MODEL_CAPABILITIES\s*=[^=]/, `${dir}/${file}`);
    }
  }
});

test('written only when unset and opted in: the shipped STANDARD and STRONG write nothing; with the knob off the one value is written on a clean environment', async () => {
  for (const profile of ['standard', 'strong']) {
    for (const e of [interactive, headless]) {
      const shipped = await start(fake({ env: { ...DATA, USAGE_SAVER_PROFILE: profile }, model: 'claude-fable-5-2' }), e);
      assert.deepEqual(capSets(shipped.sets), [], `${profile} shipped`);
      const f = fake({ env: { ...DATA, USAGE_SAVER_PROFILE: profile }, model: 'claude-fable-5-2', files: OPT_IN });
      const r = await start(f, e);
      assert.deepEqual(capSets(r.sets), [[NAME, VALUE]], `${profile} ${e.isInteractive ? 'interactive' : 'headless'}`);
      for (const [n, v] of r.sets) assert.ok(forbiddenOk(n, v) && ENV_ALLOWLIST.includes(n), `${n}=${v}`);
    }
  }
});

test('nothing is written when the variable is already set: any env value (the empty string too), settings env, a value another process of this plugin set', async () => {
  for (const v of [VALUE, '', 'x', '+mid_conv_system', '-advisor', 'none']) {
    const f = fake({ env: { ...DATA, [NAME]: v }, files: OPT_IN });
    const r = await start(f, interactive);
    assert.deepEqual(capSets(r.sets), [], `env ${JSON.stringify(v)}`);
    assert.equal(f.env[NAME], v, 'the user value stays');
    const d = r.life.find((x) => x.name === NAME);
    assert.ok(d && /respect|inherited/.test(d.action), `logged as the user's (${d && d.action})`);
  }
  for (const v of [VALUE, '', '-advisor']) {
    const f = fake({ env: DATA, settings: { env: { [NAME]: v } }, files: OPT_IN });
    const r = await start(f, interactive);
    assert.deepEqual(capSets(r.sets), [], `settings env ${JSON.stringify(v)}`);
  }
});

test('nothing is written when the knob says keep, the levers are off, or the sources cannot be read', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'keep-caps', when: {}, set: { 'cache.midConvSystem': 'keep' } }] });
  const cases = [
    ['knob keep (overlay)', { env: DATA, files: { '/data/policy.json': overlay } }],
    ['profile off', { env: { ...DATA, USAGE_SAVER_PROFILE: 'off' }, files: OPT_IN }],
    ['disabled', { env: { ...DATA, USAGE_SAVER_DISABLE: '1' }, files: OPT_IN }],
    ['safe profile', { env: { ...DATA, USAGE_SAVER_PROFILE: 'safe' }, files: OPT_IN }],
  ];
  for (const [name, opts] of cases) {
    const f = fake(opts);
    const r = await start(f, interactive);
    assert.deepEqual(capSets(r.sets), [], name);
  }
  // Unreadable environment or settings: the switch is not set.
  const fe = fake({ env: DATA, files: OPT_IN });
  const get = fe.$.env.get;
  fe.$.env.get = async (n) => {
    if (n === NAME) throw new Error('EACCES');
    return get(n);
  };
  assert.deepEqual(capSets((await start(fe, interactive)).sets), [], 'env unreadable');
  const fs2 = fake({ env: DATA, files: OPT_IN });
  fs2.$.settings.read = async () => {
    throw new Error('EACCES');
  };
  assert.deepEqual(capSets((await start(fs2, interactive)).sets), [], 'settings unreadable');
});

test('every other forbidden name stays refused, with the exception value too', async () => {
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cc-2.1.330-env-model-effort-thinking.json'), 'utf8'));
  const f = fake({ env: {} });
  let n = 0;
  for (const name of fx.names) {
    if (name === NAME) continue;
    n++;
    assert.equal(lc.SWITCH_NAMES.includes(name), false, name);
    for (const v of [VALUE, ...BAD_VALUES.slice(0, 6)]) {
      assert.equal(lc.allowedSwitchValue(name, v), false, `${name}=${v}`);
      assert.ok((await mod.setSwitch(f.$, name, v)).refused, `${name}=${v}`);
      assert.equal(forbiddenOk(name, v), false, `${name}=${v}`);
    }
  }
  assert.ok(n >= 50);
  assert.deepEqual(f.sets, []);
  // Names built to look like the exception are refused as well.
  for (const name of ['CLAUDE_CODE_MODEL_CAPABILITIES_X', 'CLAUDE_CODE_SUBAGENT_MODEL_CAPABILITIES', 'ANTHROPIC_MODEL_CAPABILITIES', 'claude_code_model_capabilities']) {
    assert.equal(lc.allowedSwitchValue(name, VALUE), false, name);
    assert.ok((await mod.setSwitch(f.$, name, VALUE)).refused, name);
  }
  assert.deepEqual(f.sets, []);
});
