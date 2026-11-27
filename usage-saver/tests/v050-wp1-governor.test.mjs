// 0.5.0 step G: the effort governor is gone. The plugin never changes effort; every old way of asking for it
// is tolerated (a config key, the EFFORT variable, PROFILE=lean, a leftover state file, an old compat file)
// and changes nothing. What stays: the effort facts and the `when.effort` key, keep-alive's effort check, the
// forbidden-knob guard, telemetry's effort / effortAsked, and the doctor's hard-rule scan.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as compat from '../lib/compat.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as profile from '../scripts/profile.mjs';
import * as io from '../lib/node-io.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, HUNTER_ON } from './helpers.mjs';

const P = (p) => String(p).replace(/\\/g, '/');

function fake({ env = {}, files = {} } = {}) {
  const store = { '/plugin/config/defaults.json': JSON.stringify(DEFAULTS) };
  for (const [k, v] of Object.entries(files)) store[P(k)] = v;
  const written = {};
  const $ = {
    plugin: { name: 'usage-saver', root: '/plugin' },
    env: { get: (n) => Promise.resolve(env[n]) },
    fs: {
      read: async (p) => {
        const k = P(p);
        if (k in written) return written[k];
        if (k in store) return store[k];
        throw new Error('ENOENT ' + k);
      },
      write: async (p, t) => {
        written[P(p)] = t;
      },
      list: async (p) => {
        throw new Error('ENOENT ' + P(p));
      },
    },
    agent: { list: async () => [] },
    session: { id: async () => 'sess-1', messages: async () => [{ role: 'user', text: 'p', toolUses: [] }] },
  };
  return { $, written };
}

function capture() {
  const hooks = {};
  mod.register((event, hook) => {
    hooks[event] = hook;
    return { catch: () => {} };
  });
  return { hooks };
}

async function runStep(hooks, $, e) {
  const sent = [];
  const next = async function* (x) {
    sent.push(x);
    yield { kind: 'engine', ref: 1 };
    return { turnId: x.turnId, index: x.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 1, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, model: x.model } };
  };
  const gen = hooks['turn.step']($, e, next);
  for (;;) {
    const r = await gen.next();
    if (r.done) break;
  }
  return sent;
}

const modLog = (written) =>
  Object.keys(written)
    .filter((k) => /events-mod-.*\.jsonl$/.test(k))
    .flatMap((k) => written[k].split('\n').filter(Boolean).map((l) => JSON.parse(l)));

const resolve = (over = {}) => core.resolveConfig({ defaults: DEFAULTS, fileText: null, envConfigText: null, env: {}, ...over });
const retired = (r) => r.notes.filter((n) => /effort governor/.test(n));

beforeEach(() => mod.resetForTest(() => 1_000_000));

test('no governor exports: core, the mod and the shipped defaults hold nothing of it', () => {
  for (const n of ['governorOn', 'decideAgentEffort', 'isLowerLevel', 'effortRank', 'effortDecisionPath', 'leanTargeted', 'EFFORT_PROFILES', 'LEAN_LEVELS']) assert.equal(n in core, false, `core.${n}`);
  for (const n of ['planStep', 'effortFor', 'afterStep']) assert.equal(n in mod, false, `mod.${n}`);
  assert.equal('effort' in DEFAULTS, false, 'defaults.json has no effort section');
  assert.equal(compat.COMPONENT_IDS.includes('governor'), false);
  assert.equal(core.PROFILE_WRITE_ACTIONS.includes('lean') || core.PROFILE_WRITE_ACTIONS.includes('effort'), false);
  for (const f of ['hooks/mod.mjs']) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /USAGE_SAVER_EFFORT/);
});

const SPELLINGS = [
  ['config.json effort.profile lean with its old filters', { files: { '/data/config.json': JSON.stringify({ effort: { profile: 'lean', modelRegex: '', from: ['high', 'xhigh', 'max'], to: 'medium' } }) } }],
  ['USAGE_SAVER_EFFORT=lean', { env: { USAGE_SAVER_EFFORT: 'lean' } }],
  ['USAGE_SAVER_PROFILE=lean', { env: { USAGE_SAVER_PROFILE: 'lean' } }],
  ['a leftover decision file and an old verdict naming the governor', {
    files: {
      '/data/config.json': JSON.stringify({ effort: { profile: 'lean' } }),
      '/data/state/sess-1/agents/a1.effort.json': JSON.stringify({ to: 'high', reason: 'lean', by: 'model', from: 'xhigh', profile: 'lean', names: ['hunter-finder'] }),
      '/data/compat/2.1.330/governor.tripped.json': JSON.stringify({ id: 'governor', verdict: 'tripped' }),
    },
  }],
];
for (const [label, extra] of SPELLINGS) {
  test(`effort passes unchanged, by identity, on every request of every agent: ${label}`, async () => {
    const { hooks } = capture();
    const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON), ...(extra.env || {}) }, files: extra.files }); // 0.5.0 WP4: the recorded hunter flag below needs the pack on
    await hooks['agent.spawn']($, { tool_use_id: 'toolu_a1', subagentType: 'hunter-finder', prompt: 'p', description: 'd' }, async () => ({ model: 'claude-mythos-5-2', agentId: 'a1' }));
    for (const [i, effort] of ['xhigh', 'max', 'high', undefined].entries()) {
      const e = Object.freeze({ turnId: 't1', index: i, model: 'claude-mythos-5-2', ...(effort === undefined ? {} : { effort }), messageCount: 9 + i, agentId: 'a1' });
      const sent = await runStep(hooks, $, e);
      assert.equal(sent.length, 1);
      assert.equal(sent[0], e, `request ${i} reaches next as the very object the engine passed`);
    }
    assert.deepEqual(modLog(written).filter((x) => x.component === 'effort'), [], 'no effort event');
    assert.deepEqual(Object.keys(written).filter((k) => /\.effort\.json$/.test(k)), [], 'no decision file written');
    assert.equal(JSON.parse(written['/data/state/sess-1/agents/a1.json']).hunter, true, 'the spawn is still recorded');
  });
}

test('config: effort.profile off is dropped silently; any other effort value is one note, never an error or a warning', () => {
  const quiet = resolve({ fileText: JSON.stringify({ effort: { profile: 'off' } }) });
  assert.deepEqual([quiet.errors, quiet.notes], [[], []]);
  assert.equal('effort' in quiet.config, false);
  assert.deepEqual(quiet.explicit, {});
  for (const text of [{ effort: { profile: 'lean' } }, { effort: { profile: 'off', to: 'medium' } }, { effort: { modelRegex: 'haiku' } }, { effort: 'lean' }, { version: 1, effort: { profile: 'lean' } }]) {
    const r = resolve({ fileText: JSON.stringify(text) });
    assert.deepEqual(r.errors, [], JSON.stringify(text));
    assert.equal(retired(r).length, 1, JSON.stringify(text));
    assert.equal('effort' in r.config, false);
    assert.equal(core.governorOn, undefined);
  }
  // The rest of such a file is read as before.
  const mixed = resolve({ fileText: JSON.stringify({ effort: { profile: 'lean' }, profile: 'strong' }) });
  assert.equal(mixed.config.profile, 'strong');
  assert.deepEqual(mixed.errors, []);
  // The same through the environment config.
  const env = resolve({ envConfigText: JSON.stringify({ effort: { profile: 'lean' } }) });
  assert.deepEqual(env.errors, []);
  assert.equal(retired(env).length, 1);
  // A version 1 file migrates without the key and without an error.
  const v1 = core.migrateConfig({ version: 1, effort: { profile: 'lean' }, agentRegex: 'x' }, 'config.json');
  assert.deepEqual(v1.errors, []);
});

test('environment: EFFORT and PROFILE=lean give one note each and change nothing; the profile stays as configured', () => {
  const base = resolve();
  for (const env of [{ USAGE_SAVER_EFFORT: 'lean' }, { USAGE_SAVER_EFFORT: 'off' }, { USAGE_SAVER_EFFORT: 'balanced' }, { USAGE_SAVER_PROFILE: 'lean' }]) {
    const r = resolve({ env });
    assert.deepEqual(r.errors, [], JSON.stringify(env));
    assert.equal(retired(r).length, 1, JSON.stringify(env));
    assert.equal(r.config.profile, base.config.profile, 'profile unchanged');
    assert.equal(r.explicit.profile, undefined);
    assert.deepEqual(r.config, base.config);
    assert.equal(JSON.stringify(r.notes).includes('"lean"'), false);
  }
  // PROFILE=lean beside a real profile word is still only the profile word; a word the plugin never knew still turns the plugin off.
  assert.equal(resolve({ env: { USAGE_SAVER_PROFILE: 'strong' } }).config.profile, 'strong');
  const odd = resolve({ env: { USAGE_SAVER_PROFILE: 'turbo' } });
  assert.equal(odd.config.profile, 'off');
  assert.equal(odd.errors.length, 1);
  assert.doesNotMatch(odd.errors[0], /lean/);
  assert.equal(core.removedProfileMessage('balanced') !== null, true, 'balanced stays a removed profile name');
  assert.doesNotMatch(core.removedProfileMessage('balanced'), /lean/, 'no advice to use lean');
});

test('profile command: lean and effort are refused with the reason; unset effort removes a leftover key; set effort.profile is not a key', () => {
  for (const argv of [['lean'], ['effort', 'lean'], ['effort', 'off'], ['Lean']]) {
    const a = profile.parseArgs(argv);
    assert.equal(a.errors.length, 1, argv.join(' '));
    assert.match(a.errors[0], /the effort governor was removed in 0\.5\.0; the plugin never changes effort/);
  }
  assert.throws(() => profile.applyChange(null, 'lean'), /unknown change/);
  assert.throws(() => profile.applyChange(null, 'effort-lean'), /unknown change/);
  assert.throws(() => profile.applyChange(null, 'set', { key: 'effort.profile', value: 'lean', defaults: DEFAULTS }), /not a config key/);
  const left = JSON.stringify({ version: 2, profile: 'strong', effort: { profile: 'lean' } });
  const out = JSON.parse(profile.applyChange(left, 'unset', { key: 'effort' }));
  assert.deepEqual(out, { version: 2, profile: 'strong' });
  assert.equal('effort' in JSON.parse(profile.applyChange(null, 'off')), false);
  assert.equal('effort' in profile.fallbackConfig('off'), false);
  assert.equal('effort' in profile.fallbackConfig('disable'), false);
  assert.equal(core.commandWrites('profile', 'lean'), false);
  assert.equal(core.commandWrites('profile', 'strong'), true);
});

test('doctor: one note row for the retired settings (never warn or fail); a leftover verdict naming the governor changes nothing; the hard-rule scan still flags a sent effort that differs from the asked one', () => {
  const base = tmpDir('ms-gov-');
  const data = path.join(base, 'data');
  const run = (extra = [], env = {}) => doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.330', ...extra]), env: { HOME: '/nonexistent-home', ...env } });
  try {
    fs.mkdirSync(data, { mode: 0o700 });
    const clean = run();
    assert.equal(clean.overall, 'GREEN');
    assert.equal(clean.rows.filter((r) => /effort/i.test(r.check) && r.level !== 'ok').length, 0);
    assert.equal(clean.components.some((c) => c.id === 'governor'), false);
    assert.doesNotMatch(doctor.formatDoctor(clean), /governor/);
    // Each old way of asking: a note row, still GREEN.
    write(path.join(data, 'config.json'), JSON.stringify({ effort: { profile: 'lean' } }));
    for (const [label, d] of [['config.json', run()], ['the variable', (fs.rmSync(path.join(data, 'config.json')), run([], { USAGE_SAVER_EFFORT: 'lean' }))], ['PROFILE=lean', run([], { USAGE_SAVER_PROFILE: 'lean' })]]) {
      assert.equal(d.overall, 'GREEN', label);
      const rows = d.rows.filter((r) => r.level === 'note' && /effort governor/.test(r.detail));
      assert.equal(rows.length, 1, label);
      assert.match(rows[0].detail, /0\.5\.0 has no effort governor/);
      assert.equal(d.rows.filter((r) => r.level === 'warn' || r.level === 'fail').length, 0, label);
    }
    // A verdict file of the removed component, a leftover decision file: nothing.
    write(compat.verdictPath(data, '2.1.330', 'governor', 'tripped'), JSON.stringify({ id: 'governor', verdict: 'tripped', version: '2.1.330' }));
    write(path.join(data, 'state', 'sess-1', 'agents', 'a1.effort.json'), JSON.stringify({ to: 'high', names: [] }));
    const left = run();
    assert.equal(left.overall, 'GREEN');
    assert.equal(left.components.length, compat.COMPONENT_IDS.length);
    // The hard rule: effort sent must equal effort asked, whatever the config says.
    write(path.join(data, 'config.json'), JSON.stringify({ effort: { profile: 'lean' } }));
    write(path.join(data, 'telemetry', 'sess-1', 'l-0.jsonl'), JSON.stringify({ t: 'req', v: 1, effort: 'high', effortAsked: 'xhigh' }) + '\n' + JSON.stringify({ t: 'req', v: 1, effort: 'medium', effortAsked: 'medium' }) + '\n');
    const red = run(['--current-session', 'sess-1']);
    assert.equal(red.overall, 'RED');
    assert.match(red.rows.find((r) => r.check === 'hard rule').detail, /^1 of 2 requests/);
    fs.writeFileSync(path.join(data, 'telemetry', 'sess-1', 'l-0.jsonl'), JSON.stringify({ t: 'req', v: 1, effort: 'medium', effortAsked: 'medium' }) + '\n');
    assert.equal(run(['--current-session', 'sess-1']).rows.find((r) => r.check === 'hard rule').level, 'ok');
  } finally {
    rm(base);
  }
});

test('what stays: the effort facts and the when.effort key still work, and a policy naming effort is still rejected whole', () => {
  assert.equal(policy.isForbiddenName('effort.profile'), true);
  assert.equal(policy.isForbiddenName('effort'), true);
  const ok = policy.validatePolicy({ version: 1, rules: [{ id: 'r1', when: { effort: ['xhigh', 'max'] }, set: { 'rules.level': 'lite' } }] }, 'test');
  assert.deepEqual([ok.rejected, ok.errors], [false, []]);
  const cell = policy.makeCell({ model: 'claude-mythos-5-2', effort: 'xhigh', kind: 'subagent-oneshot' }, DEFAULTS);
  assert.equal(cell.effort, 'xhigh');
  const bad = policy.validatePolicy({ version: 1, rules: [{ id: 'bad', when: {}, set: { effort: 'high' } }] }, 'test');
  assert.equal(bad.rejected, true);
  // Old files that carried the key: the shipped examples and policies validate clean.
  for (const f of ['config/policy.standard.json', 'config/policy.strong.json', 'config/examples/max-measured.overlay.json', 'config/examples/team-workflow.overlay.json']) {
    const v = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
    assert.deepEqual([v.rejected, v.errors], [false, []], f);
  }
});

test('review F2: USAGE_SAVER_PROFILE=lean is ignored: profile show says so once, no "overrides" note, and the sources list does not name it', () => {
  const env = { USAGE_SAVER_PROFILE: 'lean' };
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: '{"version":2,"profile":"strong"}', env });
  assert.equal(r.config.profile, 'strong');
  assert.equal(r.sources.includes('USAGE_SAVER_PROFILE'), false, r.sources.join(' <- '));
  const out = profile.describe(r, io.loadPolicies({ root: ROOT, dataDir: null }), null, env);
  const text = Array.isArray(out) ? out.join('\n') : String(out);
  assert.match(text, /USAGE_SAVER_PROFILE=lean is ignored/);
  assert.doesNotMatch(text, /overrides config\.json/);
  assert.doesNotMatch(text, /config sources[^\n]*USAGE_SAVER_PROFILE/);
  // A real profile word still overrides, and is a source.
  const r2 = core.resolveConfig({ defaults: DEFAULTS, fileText: '{"version":2,"profile":"strong"}', env: { USAGE_SAVER_PROFILE: 'standard' } });
  assert.equal(r2.sources.includes('USAGE_SAVER_PROFILE'), true);
  const t2 = profile.describe(r2, io.loadPolicies({ root: ROOT, dataDir: null }), null, { USAGE_SAVER_PROFILE: 'standard' });
  assert.match(Array.isArray(t2) ? t2.join('\n') : String(t2), /overrides config\.json/);
});
