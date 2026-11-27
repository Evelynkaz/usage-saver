// 0.5.0 WP4 (plan D7, T21-T23): `/usage-saver:profile pack` lists and switches the hunter pack; `cell --hunter` says so
// when the pack is off. FF = fails first on the tree as WP3 left it.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir, rm, write, isolatedEnv, HUNTER_ON } from './helpers.mjs';

let base;
let data;
beforeEach(() => {
  base = tmpDir();
  data = path.join(base, 'data');
});
afterEach(() => rm(base));

const run = (args, extraEnv = {}) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, ...args], { encoding: 'utf8', env: isolatedEnv(base, extraEnv) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const cfgFile = () => path.join(data, 'config.json');
const readCfg = () => JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
const seedHunter = () => {
  write(path.join(base, 'home', '.claude', 'skills', 'hunter', 'SKILL.md'), '# hunter');
  write(path.join(base, 'home', '.claude', 'agents', 'hunter-x.md'), '# x');
  write(path.join(base, 'home', '.claude', 'agents', 'other.md'), '# o');
};

test('FF T21 `pack` says hunter: off (default); with a hunter skill and agent definitions under the user folder it lists both and the command; --json has the installer\'s shape', () => {
  const r = run(['pack']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^ {2}hunter: off \(default\)$/m);
  assert.match(r.out, /\/usage-saver:profile pack hunter on/);
  assert.equal(fs.existsSync(cfgFile()), false, 'listing writes nothing');
  assert.deepEqual(JSON.parse(run(['pack', '--json']).out), { packs: [{ name: 'hunter', on: false, source: 'default', explicitOff: false, detected: [] }] });
  seedHunter();
  const d = run(['pack']);
  assert.match(d.out, /skills\/hunter\/SKILL\.md/);
  assert.match(d.out, /agents\/hunter-x\.md/);
  assert.doesNotMatch(d.out, /other\.md/);
  const j = JSON.parse(run(['pack', '--json']).out).packs[0];
  assert.equal(j.on, false);
  assert.equal(j.detected.length, 2);
  // a project folder is seen too (the doctor and the served command know it)
  const proj = path.join(base, 'proj');
  write(path.join(proj, '.claude', 'agents', 'hunter-y.md'), '# y');
  assert.equal(JSON.parse(run(['pack', '--json'], { CLAUDE_PROJECT_DIR: proj }).out).packs[0].detected.length, 3);
  // an explicit false is an opt-out the installer must keep
  write(cfgFile(), JSON.stringify({ version: 2, rules: { packs: { hunter: { enabled: false } } } }));
  const off = JSON.parse(run(['pack', '--json']).out).packs[0];
  assert.deepEqual([off.on, off.source, off.explicitOff], [false, 'config.json', true]);
  write(cfgFile(), JSON.stringify(HUNTER_ON));
  const on = JSON.parse(run(['pack', '--json']).out).packs[0];
  assert.deepEqual([on.on, on.source, on.explicitOff], [true, 'config.json', false]);
  assert.match(run(['pack']).out, /^ {2}hunter: on \(config\.json\)$/m);
});

test('FF T22 `pack hunter on` writes rules.packs.hunter.enabled true and keeps other keys, rewrites a v1 file as v2 with .v1.bak, is idempotent; off writes false; `pack nope on` exits 1 and writes nothing; `set rules.packs.hunter.defaults.x 1` is refused', () => {
  write(cfgFile(), JSON.stringify({ version: 2, profile: 'strong', shape: { neverTrim: { dirs: ['x'] } } }));
  const on = run(['pack', 'hunter', 'on']);
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /within 30 s/);
  assert.deepEqual(readCfg(), { version: 2, profile: 'strong', shape: { neverTrim: { dirs: ['x'] } }, rules: { packs: { hunter: { enabled: true } } } });
  const before = fs.readFileSync(cfgFile(), 'utf8');
  assert.equal(run(['pack', 'hunter', 'on']).code, 0);
  assert.equal(fs.readFileSync(cfgFile(), 'utf8'), before, 'idempotent');
  assert.equal(run(['pack', 'hunter', 'off']).code, 0);
  assert.equal(readCfg().rules.packs.hunter.enabled, false, 'an explicit false, not an unset');
  const bad = run(['pack', 'nope', 'on']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /the only shipped pack is hunter/);
  assert.equal(readCfg().rules.packs.hunter.enabled, false, 'nothing written');
  assert.equal(run(['pack', 'hunter', 'maybe']).code, 1);
  const refused = run(['set', 'rules.packs.hunter.defaults.x', '1']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /the pack's own values/);
  const section = run(['set', 'rules.packs.hunter.defaults', '{}']);
  assert.equal(section.code, 1);
  // a version 1 file
  fs.rmSync(cfgFile());
  write(cfgFile(), JSON.stringify({ version: 1, agentRegex: '^hunter-finder$' }));
  const v1 = run(['pack', 'hunter', 'on']);
  assert.equal(v1.code, 0, v1.err);
  assert.equal(readCfg().version, 2);
  assert.equal(readCfg().rules.packs.hunter.enabled, true);
  assert.equal(readCfg().rules.packs.hunter.agentRegex, '^hunter-finder$', 'the v1 value moved with the file');
  assert.equal(fs.existsSync(`${cfgFile()}.v1.bak`), true);
});

test('FF T23 `cell --kind teammate --name m2-z1 --model claude-mythos-5-2 --hunter true`: off gives rules.pack none and a note; on gives hunter-v2 from standard:hunter-team-members', () => {
  const off = run(['cell', '--kind', 'teammate', '--name', 'm2-z1', '--model', 'claude-mythos-5-2', '--hunter', 'true']);
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /^note: --hunter: the hunter pack is off/m);
  assert.match(off.out, /rules\.pack\s+none\b/);
  assert.doesNotMatch(off.out, /hunter-v2/);
  write(cfgFile(), JSON.stringify(HUNTER_ON));
  const on = run(['cell', '--kind', 'teammate', '--name', 'm2-z1', '--model', 'claude-mythos-5-2', '--hunter', 'true']);
  assert.doesNotMatch(on.out, /^note: --hunter/m);
  assert.match(on.out, /rules\.pack\s+hunter-v2\s+standard:hunter-team-members/);
  // show names the state and the guard without a pattern
  assert.match(run(['show']).out, /C5 guard: +on/, 'pack on: the guard has its pattern');
  fs.rmSync(cfgFile());
  const show = run(['show']).out;
  assert.match(show, /^hunter pack off: \/usage-saver:profile pack hunter on/m);
  assert.match(show, /C5 guard: +off \(no name pattern; the hunter pack sets one\)/);
});

test('F7 `set-cell --hunter true` with the pack off writes the rule and says it cannot match until the pack is on; with the pack on it says nothing of the kind', () => {
  const off = run(['set-cell', '--kind', 'teammate', '--hunter', 'true', 'rules.level=strong']);
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /note: --hunter: the hunter pack is off, so no hunter evidence is gathered/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'policy.json'), 'utf8')).rules.length, 1, 'the rule is still written');
  assert.equal(run(['pack', 'hunter', 'on']).code, 0);
  const on = run(['set-cell', '--kind', 'teammate', '--hunter', 'false', '--id', 'second', 'rules.level=strong']);
  assert.equal(on.code, 0, on.err);
  assert.doesNotMatch(on.out, /the hunter pack is off/);
});

test('F8 `show` names the hunter pack in the C1 line only while it is on', () => {
  const off = run(['show']);
  assert.match(off.out, /C1 rules: +on \(built-in by cell: level lite \/ full \/ strong \(config\/rules\/\); main session/);
  assert.doesNotMatch(off.out, /the hunter pack v2/);
  assert.equal(run(['pack', 'hunter', 'on']).code, 0);
  assert.match(run(['show']).out, /C1 rules: +on \(built-in by cell: level lite \/ full \/ strong \(config\/rules\/\), the hunter pack v2, \d+ chars; main session/);
});
