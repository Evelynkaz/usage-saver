import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as stats from '../scripts/stats.mjs';
import * as profile from '../scripts/profile.mjs';
import * as c from '../lib/core.mjs';
import { ROOT, tmpDir, rm, write, bigMarkdown, DEFAULTS, isolatedEnv, HUNTER_ON } from './helpers.mjs';

let base;
beforeEach(() => (base = tmpDir()));
afterEach(() => rm(base));

function runHook(name, stdin, env = {}) {
  const args = name === undefined ? [path.join(ROOT, 'scripts', 'hook.mjs')] : [path.join(ROOT, 'scripts', 'hook.mjs'), name];
  const r = spawnSync(process.execPath, args, {
    input: stdin,
    encoding: 'utf8',
    env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), ...env }),
    timeout: 20000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('hook CLI: prints the handler output as JSON and exits 0', () => {
  const r = runHook('subagent-start', JSON.stringify({ session_id: 's', agent_id: 'a', agent_type: 'hunter-finder', hook_event_name: 'SubagentStart' }), { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /^Working notes from the usage-saver plugin/);
});

test('hook CLI: outline through the real entry point', () => {
  const ws = path.join(base, 'ws');
  const file = write(path.join(ws, 'brief.md'), bigMarkdown());
  const input = JSON.stringify({ session_id: 's', agent_id: 'a', agent_type: 'hunter-finder', cwd: ws, tool_name: 'Read', tool_input: { file_path: file } });
  // B3: the refusal is the hooks-only fallback, off by default (the mod answers Reads).
  const off = runHook('pre-read', input);
  assert.equal(off.code, 0);
  assert.deepEqual(JSON.parse(off.out), {});
  const r = runHook('pre-read', input, { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, shape: { read: { refusalFallback: true } } }) });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).hookSpecificOutput.permissionDecision, 'deny');
});

test('hook CLI: garbage, empty stdin and unknown handlers print {} and exit 0', () => {
  for (const [name, stdin] of [
    ['pre-read', 'not json'],
    ['post-bash', ''],
    ['nope', '{}'],
    [undefined, '{}'],
  ]) {
    const r = runHook(name, stdin);
    assert.equal(r.code, 0, String(name));
    assert.equal(r.out, '{}', String(name));
  }
});

test('hook CLI: USAGE_SAVER_DISABLE=1 turns every hook into a pass', () => {
  const r = runHook('subagent-start', JSON.stringify({ session_id: 's', agent_type: 'hunter-finder' }), { USAGE_SAVER_DISABLE: '1' });
  assert.equal(r.out, '{}');
});

// ---------------------------------------------------------------- stats

function transcriptFixture() {
  const cfg = path.join(base, 'cfg');
  const project = path.join(base, 'proj');
  const sid = '11111111-2222-3333-4444-555555555555';
  const pdir = path.join(cfg, 'projects', project.replace(/[^A-Za-z0-9]/g, '-'));
  const row = (id, model, usage, extra = {}) => JSON.stringify({ type: 'assistant', effort: extra.effort, message: { id, model, usage, content: [] } });
  const u = (i, cw, cr, o, th) => ({ input_tokens: i, cache_creation_input_tokens: cw, cache_read_input_tokens: cr, output_tokens: o, output_tokens_details: { thinking_tokens: th }, cache_creation: { ephemeral_5m_input_tokens: cw, ephemeral_1h_input_tokens: 0 } });
  write(
    path.join(pdir, `${sid}.jsonl`),
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      row('m1', 'claude-opus-5-5', u(2, 1000, 0, 50, 10)),
      row('m1', 'claude-opus-5-5', u(2, 1000, 0, 120, 30)),
      row('m2', 'claude-opus-5-5', u(1, 10, 1000, 5, 0)),
      row('m3', '<synthetic>', u(0, 0, 0, 0, 0)),
      'not json',
    ].join('\n') + '\n',
  );
  const sub = path.join(pdir, sid, 'subagents');
  write(path.join(sub, 'agent-a1.jsonl'), [row('s1', 'claude-mythos-5-2', u(3, 2000, 0, 400, 300), { effort: 'xhigh' }), row('s2', 'claude-mythos-5-2', u(1, 100, 2000, 80, 40), { effort: 'high' })].join('\n') + '\n');
  write(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'hunter-finder', description: 'hunt' }));
  write(path.join(sub, 'agent-a2.jsonl'), row('h1', 'claude-haiku-9-9', u(1, 10, 10, 10, 0)) + '\n');
  const data = path.join(base, 'data');
  const ev = (o) => JSON.stringify({ ts: '2026-11-19T10:00:00Z', session: sid, agent: 'a1', agentType: 'hunter-finder', ...o });
  write(
    path.join(data, 'events.jsonl'),
    [
      ev({ component: 'inject', action: 'rules' }),
      ev({ component: 'outline', action: 'outline', chars: 40000, outlineChars: 2000 }),
      ev({ component: 'outline', action: 'pass-repeat' }),
      ev({ component: 'spill', action: 'spill', savedChars: 15000, evidenceLines: 3 }),
      ev({ component: 'guard', action: 'deny', agent: null, agentType: null }),
      ev({ component: 'error', action: 'post-bash' }),
      JSON.stringify({ ts: 'x', session: 'other', component: 'inject', action: 'rules' }),
    ].join('\n') + '\n',
  );
  write(path.join(data, 'events-mod-abc-0.jsonl'), [ev({ component: 'effort', action: 'applied', reason: 'lean' }), ev({ component: 'effort', action: 'skip', reason: 'not-targeted' })].join('\n') + '\n');
  return { cfg, project, sid, data, env: { CLAUDE_CONFIG_DIR: cfg, USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' } };
}

test('stats parseArgs: flags, values, unsubstituted placeholders and errors', () => {
  const a = stats.parseArgs(['--session', 'abc', '--data', '${CLAUDE_PLUGIN_DATA}', '--json']);
  assert.equal(a.session, 'abc');
  assert.equal(a.data, null);
  assert.equal(a.json, true);
  assert.deepEqual(stats.parseArgs(['--session']).errors, ['--session needs a value']);
  assert.deepEqual(stats.parseArgs(['--x']).errors, ['unknown argument: --x']);
});

test('stats: usage per agent deduplicated by message id, cost estimate and event summary (v2 report shape, B5)', async () => {
  const f = transcriptFixture();
  const rep = await stats.buildReport({ session: f.sid, project: f.project, data: f.data }, f.env);
  assert.equal(rep.error, undefined);
  const main = rep.agents.find((a) => a.agent === 'main');
  assert.equal(main.totals.requests, 2, 'two message ids, synthetic row skipped');
  assert.equal(main.totals.out, 125, 'max per id: 120 + 5');
  assert.equal(main.totals.think, 30);
  assert.equal(main.totals.cw, 1010);
  assert.equal(main.totals.cr, 1000);
  const finder = rep.agents.find((a) => a.type === 'hunter-finder');
  assert.equal(finder.totals.requests, 2);
  assert.equal(finder.effort, 'xhigh', 'the agent\'s effort is its first request\'s');
  const expected = (3 * 8 + 480 * 40 + 2100 * 10 + 2000 * 0.2 + 1 * 8) / 1e6;
  assert.ok(Math.abs(finder.totals.usd - expected) < 1e-9, `${finder.totals.usd} vs ${expected}`);
  const unpriced = rep.agents.find((a) => a.agent === 'a2');
  assert.equal(unpriced.totals.unpriced, 1, 'unpriced model counted, its cost left out');
  assert.equal(rep.totals.unpriced, 1);
  assert.equal(rep.totals.requests, 5);
  assert.equal(rep.byModel.length, 3);
  const e = rep.events;
  assert.equal(e.total, 8, 'other session filtered out');
  assert.equal(e.counts['effort:applied'], 1);
  assert.equal(e.spillSavedChars, 15000);
  assert.equal(e.outlineSavedChars, 38000);
  const text = stats.formatReport(rep);
  for (const s of ['usage-saver stats v2', 'outline 1, repeat reads passed 1', 'spill 1', 'effort held 1, skipped 1', 'guard denials 1', 'post-bash: 1', 'G7 counters', 'Lifecycle']) assert.ok(text.includes(s), s);
  assert.ok(stats.formatReport(rep, { byAgent: true }).includes('hunter-finder'));
});

test('stats: newest session of the project is used when no session is given; errors are reported', async () => {
  const f = transcriptFixture();
  const rep = await stats.buildReport({ project: f.project, data: f.data }, f.env);
  assert.equal(rep.sessionId, f.sid);
  const bad = await stats.buildReport({ session: 'nope', project: f.project }, f.env);
  assert.match(bad.error, /session nope not found/);
  const none = await stats.buildReport({ project: path.join(base, 'empty') }, f.env);
  assert.match(none.error, /no transcripts/);
});

test('stats CLI: --json prints a report, a missing session exits 1', () => {
  const f = transcriptFixture();
  const env = isolatedEnv(base, { ...f.env, CLAUDE_CODE_SESSION_ID: '' });
  const ok = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'stats.mjs'), '--session', f.sid, '--project', f.project, '--data', f.data, '--json'], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).sessionId, f.sid);
  const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'stats.mjs'), '--session', 'zzz', '--project', f.project], { encoding: 'utf8', env });
  assert.equal(bad.status, 1);
});

test('stats priceFor strips context suffixes and date stamps', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  assert.equal(stats.priceFor('claude-mythos-5-2[1m]', prices).output, 40);
  assert.equal(stats.priceFor('claude-opus-5-5-20261101', prices).input, 4);
  assert.equal(stats.priceFor('claude-haiku-5-5', prices).input, 0.1, 'config v2 prices every current model');
  assert.equal(stats.priceFor('claude-haiku-9-9', prices), null);
  assert.equal(stats.priceFor(null, prices), null);
});

// ---------------------------------------------------------------- profile

test('profile applyChange: sets the profile or the switch, keeps other keys, writes version 2 (a v1 file migrated losslessly)', () => {
  const t = profile.applyChange(JSON.stringify({ spill: { minChars: 9000 }, rules: { text: 'x' } }), 'strong');
  const o = JSON.parse(t);
  assert.equal(o.version, 2);
  assert.equal(o.profile, 'strong');
  assert.equal(o.rules.text, 'x');
  assert.equal(o.shape.bash.minChars, 9000, 'the v1 spill.minChars moved to shape.bash.minChars, same value');
  assert.equal('spill' in o, false);
  assert.equal(JSON.parse(profile.applyChange(null, 'disable')).disabled, true);
  assert.equal(JSON.parse(profile.applyChange('{"disabled":true}', 'enable')).disabled, false);
  const off = JSON.parse(profile.applyChange('{"profile":"strong","rules":{"text":"x"}}', 'off'));
  assert.deepEqual([off.profile, off.rules.text], ['off', 'x'], 'off: the plugin inert; other keys kept');
  const std = JSON.parse(profile.applyChange('{"profile":"off"}', 'standard'));
  assert.equal(std.profile, 'standard');
  assert.throws(() => profile.applyChange('{broken', 'strong'), /fix or delete it/);
  assert.throws(() => profile.applyChange('[1]', 'strong'), /not a JSON object/);
});

test('profile pickDataDir: argument, env, single folder under plugins/data, or an error', () => {
  const cfg = path.join(base, 'cfg');
  assert.deepEqual(profile.pickDataDir('/x', {}), { dir: '/x' });
  assert.deepEqual(profile.pickDataDir(null, { USAGE_SAVER_DATA_DIR: '/y' }), { dir: '/y' });
  assert.match(profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }).error, /no data folder/);
  fs.mkdirSync(path.join(cfg, 'plugins', 'data', 'usage-saver-inline'), { recursive: true });
  assert.equal(profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }).dir, path.join(cfg, 'plugins', 'data', 'usage-saver-inline'));
  fs.mkdirSync(path.join(cfg, 'plugins', 'data', 'usage-saver'), { recursive: true });
  assert.match(profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }).error, /several data folders/);
});

test('profile CLI: switching writes config.json and show reports it; bad args exit 1', () => {
  const data = path.join(base, 'data');
  const env = isolatedEnv(base);
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, ...args], { encoding: 'utf8', env });
  const refused = run('lean');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /the effort governor was removed in 0\.5\.0; the plugin never changes effort/);
  assert.equal(fs.existsSync(path.join(data, 'config.json')), false, 'a refused action writes nothing');
  const sw = run('strong');
  assert.equal(sw.status, 0, sw.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).profile, 'strong');
  assert.equal(run('pack', 'hunter', 'on').status, 0, 'the 0.4.6 lines below describe the hunter pack: switched on here');
  const show = run('show');
  assert.match(show.stdout, /profile: strong \(from config.json\)/);
  assert.match(show.stdout, /config sources \(later wins\): defaults <- pack:hunter <- config.json/);
  assert.match(show.stdout, /targets of the hunter pack: type or name ~ \/\^hunter-finder\$\/ or model ~ \/mythos\//);
  // B2: the level text by cell; the pack's two v0.2.1 variants as before.
  assert.match(show.stdout, /C1 rules: {3}on \(built-in by cell: level lite \/ full \/ strong \(config\/rules\/\), the hunter pack v2, 2425 chars; main session at SessionStart, agents at SubagentStart; once per agent, again after its compaction; code lines: min \(3 lines, 485 chars\) in the base cell\)/);
  const bal = run('balanced');
  assert.equal(bal.status, 1);
  assert.match(bal.stderr, /effort profile "balanced": it was removed: on Claude Code 2\.1\.328/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).profile, 'strong', 'a refused switch writes nothing');
  assert.equal(run('turbo').status, 1);
  // B8: `safe` is a profile now (class B components off): it writes profile safe.
  assert.equal(run('safe').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).profile, 'safe');
  write(path.join(data, 'config.json'), '{broken');
  assert.equal(run('lean').status, 1);
  assert.equal(fs.readFileSync(path.join(data, 'config.json'), 'utf8'), '{broken', 'a broken file is never overwritten');
});
