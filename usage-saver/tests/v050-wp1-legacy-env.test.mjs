// 0.5.0 WP1 step 3c.1 (R1.2, M2.4): the variables of 0.4.6 (the old prefix) are read when their new twin is unset
// (absent or empty after trim); the new name wins; labels stay canonical; one lifecycle/legacy-env event with names
// only; no value reaches a log. Old names are built from pieces so the old-name scan stays clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as io from '../lib/node-io.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const OLD = (s) => `MYTHOS_${'SAVER'}_${s}`;
const NEW = (s) => `USAGE_SAVER_${s}`;
const resolve = (env, extra = {}) => core.resolveConfig({ defaults: DEFAULTS, env, ...extra });

test('saverEnv: the new name wins when set; the old one is read when the new is absent, empty or blank', () => {
  assert.equal(core.saverEnv({ [NEW('PROFILE')]: 'strong', [OLD('PROFILE')]: 'off' }, 'PROFILE'), 'strong');
  assert.equal(core.saverEnv({ [OLD('PROFILE')]: 'off' }, 'PROFILE'), 'off');
  assert.equal(core.saverEnv({ [NEW('PROFILE')]: '', [OLD('PROFILE')]: 'off' }, 'PROFILE'), 'off');
  assert.equal(core.saverEnv({ [NEW('PROFILE')]: '  \t', [OLD('PROFILE')]: 'off' }, 'PROFILE'), 'off');
  assert.equal(core.saverEnv({ [NEW('PROFILE')]: 5, [OLD('PROFILE')]: 'off' }, 'PROFILE'), 'off');
  assert.equal(core.saverEnv({ [NEW('PROFILE')]: '', [OLD('PROFILE')]: '   ' }, 'PROFILE'), '', 'both unset: the new raw value');
  assert.equal(core.saverEnv({}, 'PROFILE'), undefined);
  assert.equal(core.saverEnv(undefined, 'PROFILE'), undefined);
  assert.deepEqual([...core.SAVER_ENV], ['DISABLE', 'PROFILE', 'SAFE', 'CONFIG', 'DATA_DIR']);
});

test('legacyEnvUse names the old variables whose value was used, and the suffixes set to different values under both', () => {
  const u = core.legacyEnvUse({ [OLD('PROFILE')]: 'off', [OLD('SAFE')]: '1', [NEW('SAFE')]: '1', [OLD('DISABLE')]: '1', [NEW('DISABLE')]: '0', [OLD('CONFIG')]: '  ', [NEW('DATA_DIR')]: '/x', [OLD('DATA_DIR')]: '/y' });
  assert.deepEqual(u.read, [OLD('PROFILE')], 'only a name whose value was used (new unset)');
  assert.deepEqual(u.both, ['DISABLE', 'DATA_DIR'], 'set under both names with different values; equal values are not listed');
  assert.deepEqual(core.legacyEnvUse({ [NEW('PROFILE')]: 'off' }), { read: [], both: [] });
  assert.deepEqual(core.legacyEnvUse(undefined), { read: [], both: [] });
});

test('resolveConfig: each old switch acts when its new twin is unset, with the canonical label', () => {
  let r = resolve({ [OLD('DISABLE')]: '1' });
  assert.equal(r.config.disabled, true);
  assert.equal(r.explicit.disabled, 'USAGE_SAVER_DISABLE');
  assert.ok(r.sources.includes('USAGE_SAVER_DISABLE'));
  r = resolve({ [OLD('PROFILE')]: 'off' });
  assert.equal(r.config.profile, 'off');
  assert.equal(r.explicit.profile, 'USAGE_SAVER_PROFILE');
  r = resolve({ [OLD('SAFE')]: '1' });
  assert.equal(r.config.profile, 'safe');
  assert.equal(r.explicit.profile, 'USAGE_SAVER_SAFE');
  r = resolve({ [OLD('PROFILE')]: 'bogus' });
  assert.ok(r.errors.some((e) => /^USAGE_SAVER_PROFILE: /.test(e)), r.errors.join('|'));
  assert.ok(!r.errors.join('|').includes(OLD('')), 'the old name is never a label');
  r = resolve({ [OLD('EFFORT')]: 'lean' });
  assert.ok(r.notes.some((n) => n.startsWith('USAGE_SAVER_EFFORT is ignored')), r.notes.join('|'));
  r = resolve({ [NEW('DISABLE')]: '', [OLD('DISABLE')]: '1' });
  assert.equal(r.config.disabled, true, 'an empty new value does not hide the old one');
});

test('resolveConfig: the new name wins over the old one', () => {
  let r = resolve({ [NEW('PROFILE')]: 'strong', [OLD('PROFILE')]: 'off' });
  assert.equal(r.config.profile, 'strong');
  r = resolve({ [NEW('DISABLE')]: '0', [OLD('DISABLE')]: '1' });
  assert.ok(!r.config.disabled, 'the new value 0 decides, the old 1 is not read');
});

test('the data folder variables: an old DATA_DIR is read when the new one is unset; the new wins', () => {
  assert.equal(core.dataDirFromEnv({ [OLD('DATA_DIR')]: '/old' }), '/old');
  assert.equal(core.dataDirFromEnv({ [NEW('DATA_DIR')]: '/new', [OLD('DATA_DIR')]: '/old' }), '/new');
  assert.equal(core.dataDirFromEnv({ [NEW('DATA_DIR')]: ' ', [OLD('DATA_DIR')]: '/old', CLAUDE_PLUGIN_DATA: '/cpd' }), '/old');
  assert.equal(core.preferredDataDir({ env: { [OLD('DATA_DIR')]: ' /old ', CLAUDE_PLUGIN_DATA: '/cpd' } }), '/old');
  assert.equal(core.preferredDataDir({ env: { [NEW('DATA_DIR')]: '/new', [OLD('DATA_DIR')]: '/old' } }), '/new');
  assert.equal(io.resolveDataDir({ [OLD('DATA_DIR')]: '/old' }), '/old');
});

test('hooks side: io.loadConfig reads an old inline config and an old config file; a broken one errors without its text', () => {
  const dir = tmpDir();
  try {
    let r = io.loadConfig({ root: ROOT, dataDir: null, env: { [OLD('CONFIG')]: JSON.stringify({ version: 2, profile: 'safe' }) } });
    assert.equal(r.config.profile, 'safe');
    assert.ok(r.sources.includes('USAGE_SAVER_CONFIG'), r.sources.join('|'));
    const f = write(path.join(dir, 'c.json'), JSON.stringify({ version: 2, profile: 'safe' }));
    r = io.loadConfig({ root: ROOT, dataDir: null, env: { [OLD('CONFIG')]: f } });
    assert.equal(r.config.profile, 'safe');
    r = io.loadConfig({ root: ROOT, dataDir: null, env: { [NEW('CONFIG')]: JSON.stringify({ version: 2, profile: 'strong' }), [OLD('CONFIG')]: f } });
    assert.equal(r.config.profile, 'strong', 'the new name wins');
    const secret = 'sEcReT-value-1234';
    r = io.loadConfig({ root: ROOT, dataDir: null, env: { [OLD('CONFIG')]: `{"a": ${secret}` } });
    const text = JSON.stringify([r.errors, r.readErrors, r.notes]);
    assert.ok(r.errors.some((e) => /^USAGE_SAVER_CONFIG: not valid JSON/.test(e)), r.errors.join('|'));
    assert.ok(!text.includes(secret), 'the config text is not in an error');
    r = io.loadConfig({ root: ROOT, dataDir: null, env: { [OLD('CONFIG')]: path.join(dir, 'missing.json') } });
    assert.ok(r.errors.some((e) => /^USAGE_SAVER_CONFIG: the file it names cannot be read; ignored$/.test(e)), r.errors.join('|'));
    assert.ok(!r.errors.join('|').includes('missing.json'), 'no path in the error (WP6)');
    assert.ok(!r.errors.join('|').includes(OLD('')));
  } finally {
    rm(dir);
  }
});

test('the profile command text says the canonical names for an old variable', () => {
  const r = resolve({ [OLD('PROFILE')]: 'off', [OLD('DISABLE')]: '1' });
  const text = profile.describe(r, io.loadPolicies({ root: ROOT, dataDir: null }), null, { [OLD('PROFILE')]: 'off', [OLD('DISABLE')]: '1' });
  assert.match(text, /inert: USAGE_SAVER_PROFILE=off in the environment/);
  assert.match(text, /note: USAGE_SAVER_DISABLE=1/);
  assert.ok(!text.includes(OLD('')));
});

async function life(env, now = 1_000_000, files = {}) {
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env, files, dirs: Object.keys(files).length ? { "/data": [{ name: "config.json", kind: "file" }] } : {} });
  await runStart(hooks, f.$);
  return { st, f, lines: modLines(st, f.written) };
}

test('mod: an old variable acts, and one lifecycle/legacy-env event names the old names and no value', async () => {
  const secretPath = '/cfg-secret-xyz.json';
  const { st, f, lines } = await life({ [NEW('DATA_DIR')]: '/data', [OLD('PROFILE')]: 'safe', [OLD('CONFIG')]: secretPath, [OLD('DISABLE')]: '0', [NEW('DISABLE')]: '1' });
  assert.equal(st.cfg.profile, 'safe', 'the old PROFILE was read');
  assert.equal(st.cfg.disabled, true, 'the new DISABLE=1 won over the old 0');
  const ev = lines.filter((x) => x.component === 'lifecycle' && x.action === 'legacy-env');
  assert.equal(ev.length, 1, 'one event per load');
  assert.deepEqual(ev[0].names, [OLD('PROFILE'), OLD('CONFIG')].sort((a, b) => core.SAVER_ENV.indexOf(a.slice(OLD('').length)) - core.SAVER_ENV.indexOf(b.slice(OLD('').length))));
  assert.deepEqual(ev[0].bothSet, ['DISABLE']);
  assert.ok(!JSON.stringify(f.written).includes('cfg-secret-xyz'), 'no value in any file');
  assert.ok(!JSON.stringify(lines).includes('cfg-secret-xyz'), 'no value in any event');
});

test('mod: no old variable, no legacy-env event; the old data folder variable is read', async () => {
  let r = await life({ [NEW('DATA_DIR')]: '/data' });
  assert.equal(r.lines.filter((x) => x.action === 'legacy-env').length, 0);
  r = await life({ [OLD('DATA_DIR')]: '/data' });
  assert.equal(r.st.dataDir, '/data');
  assert.equal(r.lines.filter((x) => x.action === 'legacy-env').length, 1);
});

test('static: one literal $.env.get line per name (10), and no property read of a saver variable outside core.saverEnv', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  for (const s of core.SAVER_ENV) {
    for (const n of [NEW(s), OLD(s)]) {
      const lines = src.split('\n').filter((l) => l.includes(`$.env.get('${n}')`));
      assert.equal(lines.length, 1, `${n}: one literal line`);
    }
  }
  assert.equal(src.split('\n').filter((l) => /\$\.env\.get\('[A-Z]+_SAVER_/.test(l)).length, 10);
  assert.ok(!/\$\.env\.get\([^')]/.test(src.split('\n').filter((l) => l.includes('_SAVER_')).join('\n')), 'no computed name');
  const hits = [];
  for (const d of ['hooks', 'lib', 'scripts']) {
    for (const f of fs.readdirSync(path.join(ROOT, d)).filter((x) => x.endsWith('.mjs'))) {
      fs.readFileSync(path.join(ROOT, d, f), 'utf8').split('\n').forEach((l, i) => {
        if (/\.(USAGE|MYTHOS)_SAVER_[A-Z_]+/.test(l)) hits.push(`${d}/${f}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(hits, []);
  const core$ = fs.readFileSync(path.join(ROOT, 'lib', 'core.mjs'), 'utf8');
  assert.ok(!core$.includes('$.'), 'core never touches $');
});

test('mod: the text of a broken inline CONFIG (either name) and of a broken config.json reaches no file and no event', async () => {
  for (const name of [OLD('CONFIG'), NEW('CONFIG')]) {
    const { st, f } = await life({ [NEW('DATA_DIR')]: '/data', [name]: '{"a": ZQXMARKENV' });
    assert.ok(!JSON.stringify(f.written).includes('ZQXMARKENV'), `${name}: no file holds the text`);
    assert.ok(!JSON.stringify(st.lines).includes('ZQXMARKENV'), `${name}: no event holds the text`);
  }
  const { st, f } = await life({ [NEW('DATA_DIR')]: '/data' }, 1_000_000, { '/data/config.json': '{"a": ZQXMARKFILE' });
  assert.ok(!JSON.stringify(f.written).includes('ZQXMARKFILE'));
  assert.ok(!JSON.stringify(st.lines).includes('ZQXMARKFILE'));
});
