// scripts/profile.mjs v2 (PLAN A4, T5): show, profile switches, set/unset of one key,
// the per-cell explain view, the whole table, set-cell (validated, shown as a diff) and reset. Every
// refused change writes nothing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as profile from '../scripts/profile.mjs';
import { ROOT, tmpDir, rm, write, isolatedEnv, DEFAULTS, HUNTER_ON } from './helpers.mjs';

let base;
let data;
beforeEach(() => {
  base = tmpDir();
  data = path.join(base, 'data');
});
afterEach(() => rm(base));

const run = (args, extraEnv = {}, withData = true) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), ...(withData ? ['--data', data] : []), ...args], { encoding: 'utf8', env: isolatedEnv(base, extraEnv) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const cfgFile = () => path.join(data, 'config.json');
const readCfg = () => JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
const polFile = () => path.join(data, 'policy.json');

test('show on a fresh data folder: profile standard, the 0.2.x components, every knob with its source and step', () => {
  const r = run(['show']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^usage-saver enabled; profile: standard \(from defaults\)$/m);
  assert.match(r.out, /^policy: policy\.standard\.json \(27 rules\); per-cell overrides: none$/m); // WP7 W4 fix round: 26 -> 27 (code-lines-builders in); 0.5.0 WP7 A3: 25 -> 24 (headless-main out); W4: 24 -> 26 (headless-lite, code-lines-readers in)
  // B2 review F11: B2 and B4 act; rules.* reach the main session and agents.
  assert.match(r.out, /^ {2}background\.suggestions +off +standard:base +session; acting$/m);
  assert.match(r.out, /^ {2}rules\.level +\S+ +\S+ +agent and main session; acting$/m);
  // B6: the tool-pool diet acts.
  assert.match(r.out, /^ {2}prefix\.toolDiet +.*; acting$/m);
  assert.match(r.out, /^ {2}rotate\.noteAtContext +null +standard:base +agent; acting$/m); // B9 acts now
  assert.doesNotMatch(r.out, /config problem/);
  assert.equal(fs.existsSync(cfgFile()), false, 'show writes nothing');
  // Without any data folder a read-only action still shows the shipped defaults.
  const none = run(['show'], {}, false);
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /data folder: \(none found: shipped defaults only\)/);
  assert.match(run(['show'], { USAGE_SAVER_PROFILE: 'strong' }).out, /profile: strong \(from USAGE_SAVER_PROFILE\)[\s\S]*note: USAGE_SAVER_PROFILE=strong overrides config\.json for this session/);
  assert.equal(run(['strong'], {}, false).code, 1, 'a change needs a data folder');
});

test('show keeps the "overrides config.json" note when USAGE_SAVER_SAFE=1 also applies; lean and an unknown word give no such note', () => {
  const both = run(['show'], { USAGE_SAVER_PROFILE: 'strong', USAGE_SAVER_SAFE: '1' }).out;
  assert.match(both, /profile: safe \(from USAGE_SAVER_SAFE\)/);
  assert.match(both, /^note: USAGE_SAVER_PROFILE=strong overrides config\.json for this session$/m);
  assert.match(run(['show'], { USAGE_SAVER_PROFILE: ' Strong ', USAGE_SAVER_SAFE: '1' }).out, /^note: USAGE_SAVER_PROFILE= Strong  overrides config\.json/m);
  assert.doesNotMatch(run(['show'], { USAGE_SAVER_PROFILE: 'lean' }).out, /overrides config\.json/);
  assert.doesNotMatch(run(['show'], { USAGE_SAVER_PROFILE: 'bogus' }).out, /overrides config\.json/);
});

test('profile switches: strong, off (the plugin inert), standard, disable/enable; lean and effort are refused and write nothing', () => {
  assert.equal(run(['strong']).code, 0);
  assert.deepEqual([readCfg().profile, readCfg().version], ['strong', 2]);
  assert.match(run(['show']).out, /policy: policy\.standard\.json \(27 rules\) \+ policy\.strong\.json \(20 rules\)/); // WP7 W4 fix round: 26 -> 27 (code-lines-builders in); 0.5.0 WP7 W4: 24 -> 26 and 19 -> 20 (headless-lite and code-lines-readers; headless-full-r025); WP7 A3: 25 -> 24 (headless-main out); 0.5.0 WP3: 26 -> 25 and 17 -> 19 rules (window rule out, two window rules into STRONG); 0.4.6 fix 1 FF3: + rotate-off-r025-teammates-strong
  const before = fs.readFileSync(cfgFile(), 'utf8');
  for (const args of [['lean'], ['effort', 'lean'], ['effort', 'off'], ['effort', 'max'], ['governor']]) {
    const r = run(args);
    assert.equal(r.code, 1, args.join(' '));
    if (args[0] !== 'governor') assert.match(r.err, /the effort governor was removed in 0\.5\.0; the plugin never changes effort/);
  }
  assert.equal(fs.readFileSync(cfgFile(), 'utf8'), before, 'a refused action writes nothing');
  assert.equal(run(['off']).code, 0);
  assert.equal(readCfg().profile, 'off');
  const off = run(['show']).out;
  assert.match(off, /C1 rules: {3}off \(profile off\)/);
  assert.doesNotMatch(off, /governor/);
  assert.match(off, /policy: profile off: no rules, nothing acts/);
  assert.equal(run(['standard']).code, 0);
  assert.equal(readCfg().profile, 'standard');
  assert.equal(run(['disable']).code, 0);
  assert.equal(readCfg().disabled, true);
  assert.match(run(['show']).out, /^usage-saver disabled/m);
  assert.equal(run(['enable']).code, 0);
  assert.equal(readCfg().disabled, false);
});

test('set and unset: one key, validated first (knob ranges, safe regex, types); a refusal writes nothing', () => {
  assert.equal(run(['set', 'window.tokens', '300000']).code, 0);
  assert.equal(readCfg().window.tokens, 300000);
  assert.match(run(['show']).out, /explicit keys \(win over the profile in every cell\): window\.tokens=300000 \(config\.json\)/);
  assert.equal(run(['set', 'rotate.noteAtContext', 'null']).code, 0);
  assert.equal(readCfg().rotate.noteAtContext, null);
  assert.equal(run(['set', 'rules.packs.hunter.nameRegex', '^m[1-5]-']).code, 0);
  assert.equal(readCfg().rules.packs.hunter.nameRegex, '^m[1-5]-');
  assert.equal(run(['set', 'stats.pricesPerMTok.claude-x', '{"input":1,"output":2,"cacheWrite5m":1.25,"cacheWrite1h":2,"cacheRead":0.1}']).code, 0);
  // 0.4.5 FL2: config.json holds the one entry; the shipped ones stay in force (the map merges entry by entry).
  const prices = readCfg().stats.pricesPerMTok;
  assert.deepEqual(Object.keys(prices), ['claude-x'], 'only the entry set is written');
  assert.match(run(['show']).out, /explicit keys \(win over the profile in every cell\): [^\n]*stats\.pricesPerMTok\.claude-x=/);
  const before = fs.readFileSync(cfgFile(), 'utf8');
  for (const [args, want] of [
    [['set', 'window.tokens', '50'], /window\.tokens: out of range/],
    [['set', 'shape.bash.markers', '^POC:'], /shape\.bash\.markers: expected a list of 1-20 line prefixes/], // B3 review F6: literal prefixes
    [['set', 'rules.level', 'ultra'], /rules\.level: expected one of lite, full, strong/],
    [['set', 'effort.level', 'low'], /effort\.level is not a config key/],
    [['set', 'model', 'claude-haiku-5-5'], /model is not a config key/],
    [['set', 'shape', '{}'], /shape is a section/],
    [['set', 'rules.enabled', 'yes'], /rules\.enabled: expected boolean/],
    [['set', 'profile', 'turbo'], /profile: "turbo" not one of/],
    [['set', 'window.tokens'], /set needs <key> <value>/],
  ]) {
    const r = run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, want, args.join(' '));
  }
  assert.equal(fs.readFileSync(cfgFile(), 'utf8'), before, 'refused changes wrote nothing');
  assert.equal(run(['unset', 'window.tokens']).code, 0);
  assert.equal(readCfg().window, undefined, 'the emptied section goes too');
  assert.match(run(['unset', 'window.tokens']).err, /not set in config\.json/);
});

test('a version 1 config.json is rewritten as version 2 on the first change, same values, the original kept as config.json.v1.bak', () => {
  const v1 = JSON.stringify({ version: 1, agentRegex: '^hunter-', spill: { minChars: 9000 }, effort: { profile: 'lean' } });
  write(cfgFile(), v1);
  const show = run(['show']);
  assert.match(show.out, /note: config\.json: a version 1 file read as version 2 in memory/);
  assert.equal(fs.readFileSync(cfgFile(), 'utf8'), v1, 'show never rewrites');
  const r = run(['strong']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /config\.json was version 1: rewritten as version 2 \(same values\)/);
  assert.equal(fs.readFileSync(`${cfgFile()}.v1.bak`, 'utf8'), v1);
  assert.deepEqual(readCfg(), { version: 2, rules: { packs: { hunter: { agentRegex: '^hunter-' } } }, shape: { bash: { minChars: 9000 } }, effort: { profile: 'lean' }, profile: 'strong' });
});

test('cell: every knob of one cell with the rule behind it; --family, --ctx 300k, --requests, --name; unknown facts are said', () => {
  write(cfgFile(), JSON.stringify(HUNTER_ON)); // 0.5.0 WP4: the seat and Mythos rows below are the hunter pack's
  const r = run(['cell', '--model', 'claude-mythos-5-2', '--kind', 'teammate', '--effort', 'max', '--ctx', '300k', '--requests', '64', '--name', 'm1-parser', '--hunter', 'true']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^cell: model claude-mythos-5-2 \(mythos, class r025\) · kind teammate · effort max · ctx 200-400k · requests 31-100 · name m1-parser · hunter evidence yes · packs hunter$/m);
  assert.match(r.out, /^ {2}rules\.level +full +standard:r025-rules /m);
  // 0.4.1 item 4: a team seat (m1-..m5-, r5-) gets the lines from the hunter-team rule while the pack is enabled.
  assert.match(r.out, /^ {2}rules\.longAgentLines +patch-data-files,save-rerun-scripts,no-bash-description +standard:hunter-team-members /m);
  // 0.4.6 item 4a (the long-session replay): rotation off for r025 teammates.
  assert.match(r.out, /^ {2}rotate\.adviceAtContext +null +standard:rotate-off-r025-teammates /m);
  assert.match(r.out, /^ {2}shape\.bash\.markers +POC:,CONTROL:,PATHCHECK:,SAFETY-STOP:,DONE R,HANDOFF R +standard:hunter-team-members /m);
  assert.match(r.out, /^ {2}keepalive\.enabled +false +standard:keepalive-not-teammates /m);
  // 0.4.1 review (Opus F7): the seat name without hunter evidence gets none of the hunter-team rule.
  const bare = run(['cell', '--model', 'claude-mythos-5-2', '--kind', 'teammate', '--name', 'm1-parser']);
  assert.doesNotMatch(bare.out, /standard:hunter-team-members/);
  assert.match(run(['cell', '--kind', 'teammate', '--name', 'm1-parser', '--hunter', 'false']).out, /· hunter evidence no/);
  const fam = run(['cell', '--family', 'fable', '--kind', 'main-interactive', '--teams']);
  assert.match(fam.out, /note: --family fable: shown for claude-fable-5-2/);
  assert.match(fam.out, /^ {2}ttl\.session +1h +standard:teams-ttl /m);
  const unknown = run(['cell']);
  assert.match(unknown.out, /model unknown \(family unknown, class unknown: model unknown: class rules wait for its first priced requests\)/); // WP5 round 3: was "model unknown, safest class"
  assert.match(unknown.out, /kind unknown · effort unknown · ctx unknown · requests unknown/);
  assert.match(run(['cell', '--model', 'claude-mythos-5-2', '--kind', 'teammate', '--effort', 'max'], { USAGE_SAVER_PROFILE: 'strong' }).out, /^ {2}rules\.level +strong +strong:r025-strong /m);
  assert.match(run(['cell', '--kind', 'boss']).out, /--kind boss: not one of/);
  assert.equal(run(['cell', '--model']).code, 1);
});

test('table: one line per cell that differs from the base cell, with the rule that set each value', () => {
  write(cfgFile(), JSON.stringify(HUNTER_ON)); // 0.5.0 WP4: the Mythos teammate rows are the hunter pack's
  const r = run(['table']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.ok(lines.length > 400, `${lines.length} lines`);
  assert.match(lines[0], /^profile standard; base cell \(nothing known\): rules\.level=lite /);
  assert.ok(lines.some((l) => /^claude-opus-5-5 main-interactive xhigh ctx 50-100k: .*keepalive\.maxPings=4\(standard:keepalive-main-r05\)/.test(l)), 'r05 main: 4 pings');
  assert.ok(lines.some((l) => /^claude-mythos-5-2 teammate max: .*rules\.pack=hunter-v2\(standard:hunter-pack\)/.test(l)));
});

test('set-cell: validated first, appended to policy.json, shown as a diff with its effect; forbidden or bad rules write nothing', () => {
  const r = run(['set-cell', '--family', 'mythos', '--kind', 'teammate', '--effort', 'max', 'rules.level=strong', 'rotate.noteAtContext=300000']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\+ {3}"id": "cell-1",$/m);
  assert.match(r.out, /^ {2}rules\.level: full \(standard:r025-rules\) -> strong \(policy\.json:cell-1\)$/m);
  assert.match(r.out, /^ {2}rotate\.noteAtContext: null \(standard:rotate-off-r025-teammates\) -> 300000 \(policy\.json:cell-1\)$/m); // 0.4.6 item 4a
  const pol = JSON.parse(fs.readFileSync(polFile(), 'utf8'));
  assert.deepEqual(pol.rules, [{ id: 'cell-1', when: { family: ['mythos'], kind: ['teammate'], effort: ['max'] }, set: { 'rules.level': 'strong', 'rotate.noteAtContext': 300000 } }]);
  assert.match(run(['cell', '--model', 'claude-mythos-5-2', '--kind', 'teammate', '--effort', 'max']).out, /^ {2}rules\.level +strong +policy\.json:cell-1 /m);
  const n = run(['set-cell', '--name', '^r5-', '--kind', 'teammate,subagent-resumed', 'resume.adviceMinContext=150000', '--id', 'challengers']);
  assert.equal(n.code, 0, n.err);
  const before = fs.readFileSync(polFile(), 'utf8');
  for (const [args, want] of [
    [['set-cell', '--kind', 'teammate', 'effort.level=low'], /not knobs; the whole policy is rejected/],
    [['set-cell', '--kind', 'teammate', 'model=claude-haiku-5-5'], /not knobs/],
    [['set-cell', '--kind', 'teammate', 'thinking.budget_tokens=0'], /not knobs/],
    [['set-cell', '--kind', 'boss', 'rules.level=full'], /"kind": unknown "boss"/],
    // B3 review F6: the safe-subset reasons.
    [['set-cell', '--name', '(', 'rules.level=full'], /"name": "\(" is not a pattern the plugin runs \(`\(`/],
    [['set-cell', '--name', '(a|aa)+$', 'rules.level=full'], /is not a pattern the plugin runs \(`\(`/],
    [['set-cell', '--agent-type', '(x+)+', 'rules.level=full'], /is not a pattern the plugin runs \(`\(`/],
    [['set-cell', '--kind', 'teammate,', 'rules.level=full'], /--kind "teammate,": an empty item in the list/],
    [['set-cell', '--ctx', ',400-700k', 'rules.level=full'], /--ctx ",400-700k": an empty item in the list/],
    [['set-cell', '--kind', 'teammate', 'window.tokens=5'], /out of range/],
    [['set-cell', '--kind', 'teammate', 'shape.bash.markers=[""]'], /is not a prefix of 1-40 printable characters/],
    [['set-cell', '--kind', 'teammate', 'nonsense'], /not knob=value/],
    [['set-cell', '--id', 'challengers', 'rules.level=full'], /a rule with id challengers exists/],
  ]) {
    const x = run(args);
    assert.equal(x.code, 1, args.join(' '));
    assert.match(x.err, want, args.join(' '));
  }
  assert.equal(fs.readFileSync(polFile(), 'utf8'), before, 'refused rules wrote nothing');
  // A policy.json that is not a policy is never overwritten.
  write(polFile(), '{broken');
  assert.match(run(['set-cell', '--kind', 'teammate', 'rules.level=full']).err, /is not a policy file/);
  assert.equal(fs.readFileSync(polFile(), 'utf8'), '{broken');
  assert.match(run(['show']).out, /config problem: policy\.json: .*; ignored/);
});

test('reset: one rule, every rule (kept as policy.json.bak), and --all also drops the knob keys of config.json', () => {
  run(['set-cell', '--kind', 'teammate', 'rules.level=full', '--id', 'a']);
  run(['set-cell', '--kind', 'teammate', 'rules.level=lite', '--id', 'b']);
  assert.equal(run(['reset', 'a']).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(polFile(), 'utf8')).rules.map((r) => r.id), ['b']);
  assert.match(run(['reset', 'zzz']).err, /no per-cell rule with id zzz/);
  assert.equal(run(['set', 'window.tokens', '300000']).code, 0);
  assert.equal(run(['set', 'rules.enabled', 'false']).code, 0);
  const all = run(['reset', '--all']);
  assert.equal(all.code, 0, all.err);
  assert.equal(fs.existsSync(polFile()), false);
  assert.ok(fs.existsSync(`${polFile()}.bak`));
  assert.deepEqual(readCfg(), { version: 2, rules: { enabled: false } }, 'knob keys gone, other keys kept');
  assert.match(run(['reset']).out, /no per-cell rules to remove/);
});

test('parseArgs and parseValue', () => {
  const a = profile.parseArgs(['--data', '/d', 'cell', '--model', 'm', '--teams', '--ctx', '300k']);
  assert.deepEqual([a.action, a.data, a.flags], ['cell', '/d', { model: 'm', teams: true, ctx: '300k' }]);
  assert.deepEqual(profile.parseArgs(['cell', '--teams', 'false']).flags, { teams: false });
  assert.match(profile.parseArgs(['balanced']).errors[0], /it was removed/);
  assert.match(profile.parseArgs(['--bogus']).errors[0], /unknown option/);
  assert.deepEqual(['300000', 'true', 'null', '["a"]', '^m1-', 'off'].map(profile.parseValue), [300000, true, null, ['a'], '^m1-', 'off']);
  assert.equal(profile.parseArgs(['--data', '${CLAUDE_PLUGIN_DATA}']).data, null, 'an unsubstituted placeholder is no folder');
  // B4 review F2: the mod serves the command (arguments on stdin, no shell); the command file is only the
  // fallback for a session without the mod: its one `!` line takes no argument placeholder at all.
  const cmd = fs.readFileSync(path.join(ROOT, 'commands', 'profile.md'), 'utf8');
  assert.match(cmd, /!`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/profile\.mjs" --plugin-data "\$\{CLAUDE_PLUGIN_DATA\}" --fallback show`/);
  assert.doesNotMatch(cmd, /\$ARGUMENTS|\$\d|\$\{?ARGUMENTS/, 'no argument placeholder anywhere in the command file');
  assert.equal(profile.parseArgs(['--fallback', 'show']).fallback, true);
  assert.match(cmd, /argument-hint: .*no shell.*double quotes/);
  assert.equal(DEFAULTS.profile, 'standard');
});
