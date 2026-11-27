// 0.4.3 (the probe runs of this project, lane vp-my-life): the successor prompt's handoff line, and a handoff file named in
// a spawn prompt before it exists ("named in the spawn prompt, not written yet" in the ledger rows and
// /usage-saver:agents until the file is there; refuse-once with-handoff refuses only once it exists).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as ledger from '../lib/ledger.mjs';
import * as mod from '../hooks/mod.mjs';
import * as agents from '../scripts/agents.mjs';
import { ROOT, tmpDir, rm, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runTool, modLines } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-26T10:00:00Z');
const H = 3600000;
const OLD_LINE = 'bring the same handoff file up to date at your next stop';
const NEW_LINE = 'Write only within the write scope the handoff states, and keep the same handoff file current when a usage-saver note asks for a handoff, and before you stop.';
const PENDING = '(named in the spawn prompt, not written yet)';

// ================================================================ item 1

test('0.4.3 item 1: the successor prompt keeps its handoff file current "when a usage-saver note asks for a handoff, and before you stop" (s32 rewrote it after each of 15 parts); the old "at your next stop" is gone', () => {
  const rec = { ...ledger.emptyRecord('a'), name: 'w1', kind: 'teammate', model: 'claude-mythos-5-2', ctx: 48000, handoff: { path: 'handoff-w1.md', note: null, source: 'message' } };
  for (const r of [rec, { ...rec, handoff: null }]) {
    const p = ledger.successorPrompt(r, T0).text;
    assert.ok(p.split('\n').includes(NEW_LINE), p);
    assert.ok(!p.includes(OLD_LINE));
    assert.doesNotMatch(p, /next stop|after each part|after every part/i);
  }
  // The note it refers to starts with these words (the rotate note an agent gets).
  assert.match(ledger.contextNote(rec, 400000), /^usage-saver note: .*if your task defines a handoff, this is the point for it\./);
  assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'ledger.mjs'), 'utf8').includes(OLD_LINE), false);
});

// ================================================================ item 2: the views

test('0.4.3 item 2: agentRows marks a handoff named in the spawn (or resume) prompt whose file is not there as pending; written, unchecked or declared by a message: the plain path', () => {
  const led = ledger.createLedger();
  ledger.noteSpawn(led, { name: 'm2-z1', isTeammate: true, prompt: 'Zone 1. When done, your last line reads: Handoff file: team/lanes/m2.md', description: 'zone 1' }, { agentId: 'am2', model: 'claude-mythos-5-2' }, 'teammate', T0);
  ledger.noteSpawn(led, { name: 'm3-z1', isTeammate: true, prompt: 'Zone 1.\nHandoff file: team/lanes/m3.md\n' }, { agentId: 'am3', model: 'claude-mythos-5-2' }, 'teammate', T0);
  const am2 = led.agents.get('am2');
  assert.deepEqual([am2.handoff.path, am2.handoff.source], ['team/lanes/m2.md', 'spawn'], 'still recorded at spawn');
  const row = (rows, id) => rows.find((r) => r.id === id);
  // No file check (an older caller): the plain path, nothing pending.
  const plain = ledger.agentRows(led, T0, null);
  assert.deepEqual([row(plain, 'am2').handoffPending, row(plain, 'am2').handoffWritten, row(plain, 'am2').handoffSource], [false, null, 'spawn']);
  assert.equal(ledger.handoffLabel(row(plain, 'am2')), 'team/lanes/m2.md');
  // Checked: m2's file missing, m3's there.
  const rows = ledger.agentRows(led, T0, null, new Map([['am2', false], ['am3', true]]));
  assert.deepEqual([row(rows, 'am2').handoffPending, row(rows, 'am2').handoffWritten], [true, false]);
  assert.deepEqual([row(rows, 'am3').handoffPending, row(rows, 'am3').handoffWritten], [false, true]);
  const text = ledger.formatAgents(rows, { now: T0 });
  assert.match(text, new RegExp(`^m2-z1 .* team/lanes/m2\\.md \\(named in the spawn prompt, not written yet\\)$`, 'm'));
  assert.match(text, /^m3-z1 .* team\/lanes\/m3\.md$/m);
  // A resume prompt says so; a declaration by a message (written by then, as a rule) is never pending.
  assert.equal(ledger.handoffLabel({ handoff: 'h.md', handoffSource: 'resume', handoffPending: true }), 'h.md (named in the resume prompt, not written yet)');
  assert.equal(ledger.handoffPendingOf({ path: 'h.md', source: 'message' }, false), false);
  assert.equal(ledger.handoffPendingOf({ path: 'h.md', source: 'spawn' }, null), false, 'unknown is not "not written"');
  // The mirror keeps the declaration as recorded (no new key; the view is worked out when shown).
  const back = ledger.fromMirror(JSON.parse(JSON.stringify(ledger.toMirror(led, { session: 's', now: T0 }))));
  assert.deepEqual(back.ledger.agents.get('am2').handoff.source, 'spawn');
  assert.deepEqual(JSON.parse(JSON.stringify(ledger.toMirror(led, { session: 's', now: T0 }))).agents.map((a) => Object.keys(a).includes('handoffPending')), [false, false]);
});

// ================================================================ item 2: the mod (served command + refuse-once)

let now = T0;
const big = (ctx) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5, model: 'claude-mythos-5-2' });
function lsetup({ files = {} } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' }, files, cwd: '/w' });
  return { st, hooks, f };
}
async function lstep(s, agentId, usage) {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: 'claude-mythos-5-2', effort: 'max', messageCount: 3, agentId });
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    return { stopReason: 'end_turn', usage, toolUses: [] };
  });
  let r;
  do r = await g.next();
  while (!r.done);
}
async function lapsedMate(s, prompt, extra = {}) {
  await runStart(s.hooks, s.f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_am2', subagentType: 'teammate', name: 'm2-z1', isTeammate: true, prompt, description: 'zone 1', parentModel: 'claude-opus-5-5', background: true, fork: false, ...extra }), { agentId: 'am2-z1', model: 'claude-mythos-5-2' });
  await lstep(s, 'am2-z1', big(400000));
  now = T0 + 2 * H;
}
const lsend = (s, message = 'Open round 4.') => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: `toolu_s${now}`, to: 'm2-z1', message }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
const skipped = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'advice' && x.action === 'refuse-skipped').map((x) => x.reason);
const settle = () => new Promise((r) => setTimeout(r, 20));
const agentLine = (text) => text.split('\n').find((l) => l.startsWith('m2-z1 '));

test('0.4.3 item 2: /usage-saver:agents (served by the mod) shows a spawn-prompt handoff as not written yet until the file exists; refuse-once with-handoff sends the message meanwhile (handoff-missing) and refuses once the file is there', async () => {
  const s = lsetup();
  await lapsedMate(s, 'Work on zone z1. When you finish, your last line reads: Handoff file: team/lanes/m2.md');
  const rec = mod.lifeStateForTest().ledger.agents.get('am2-z1');
  assert.deepEqual([rec.handoff.path, rec.handoff.source], ['team/lanes/m2.md', 'spawn'], 'declared at spawn, as in 0.4.1');
  // Before the agent wrote it.
  const a1 = await mod.serveAgents(s.f.$, '');
  assert.ok(agentLine(a1.text).endsWith(`team/lanes/m2.md ${PENDING}`), agentLine(a1.text));
  assert.match(a1.text, /^lapsed: m2-z1 \(400k, wake \$[\d.]+ vs successor \$[\d.]+, handoff file not written yet\)$/m);
  const j1 = JSON.parse((await mod.serveAgents(s.f.$, '--json')).text).agents.find((r) => r.id === 'am2-z1');
  assert.deepEqual([j1.handoff, j1.handoffSource, j1.handoffWritten, j1.handoffPending], ['team/lanes/m2.md', 'spawn', false, true]);
  const r1 = await lsend(s);
  assert.equal(r1.sent.length, 1, 'no file yet: the message goes');
  assert.equal(r1.returned.deny, undefined);
  await settle();
  assert.ok(skipped(s).includes('handoff-missing'), String(skipped(s)));
  // The agent writes the file (relative to the session's folder).
  s.f.written['/w/team/lanes/m2.md'] = '# handoff\n1. Scope ...\n';
  const a2 = await mod.serveAgents(s.f.$, '');
  assert.ok(agentLine(a2.text).endsWith(' team/lanes/m2.md'), agentLine(a2.text));
  assert.doesNotMatch(a2.text, /not written yet/);
  const j2 = JSON.parse((await mod.serveAgents(s.f.$, '--json')).text).agents.find((r) => r.id === 'am2-z1');
  assert.deepEqual([j2.handoffWritten, j2.handoffPending], [true, false]);
  const r2 = await lsend(s);
  assert.equal(r2.sent.length, 0, 'the file exists now: refused once');
  assert.match(r2.returned.deny, /^usage-saver: not sent, asked once\./);
  // An empty file is not written yet (the same check as refuse-once).
  const e = lsetup({ files: { '/w/team/lanes/m2.md': '' } });
  await lapsedMate(e, 'Task.\nHandoff file: team/lanes/m2.md\n');
  assert.ok(agentLine((await mod.serveAgents(e.f.$, '')).text).endsWith(PENDING));
  // A worktree agent's relative path cannot be told from the session's folder: not written (as refuse-once).
  const w = lsetup({ files: { '/w/team/lanes/m2.md': 'x' } });
  await lapsedMate(w, 'Task.\nHandoff file: team/lanes/m2.md\n', { isolation: 'worktree' });
  assert.ok(agentLine((await mod.serveAgents(w.f.$, '')).text).endsWith(PENDING));
});

test('0.4.3 item 2: a handoff declared by the agent\'s own message is shown as declared (no file check); /usage-saver:handoff still quotes the path', async () => {
  const s = lsetup();
  await lapsedMate(s, 'Work on zone z1.');
  await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: 'toolu_own', to: 'main', message: 'DONE part 5\nHandoff file: team/lanes/m2-own.md', agentId: 'am2-z1' }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
  const rec = mod.lifeStateForTest().ledger.agents.get('am2-z1');
  assert.equal(rec.handoff && rec.handoff.source, 'message');
  const a = await mod.serveAgents(s.f.$, '');
  assert.ok(agentLine(a.text).endsWith(' team/lanes/m2-own.md'), agentLine(a.text));
  const h = await mod.serveHandoff(s.f.$, 'm2-z1');
  assert.match(h.text, /^Handoff file: team\/lanes\/m2-own\.md$/m);
});

// ================================================================ item 2: the fallback script

test('0.4.3 item 2: agents.mjs (the commands\' fallback) checks the files as the mod does: relative from the current folder, absolute, ~/ from HOME; not written yet until each exists', () => {
  const base = tmpDir('ms-v043-agents-');
  try {
    const data = path.join(base, 'data');
    const cwd = path.join(base, 'proj');
    const env = isolatedEnv(base);
    fs.mkdirSync(cwd, { recursive: true });
    const abs = path.join(base, 'srv', 'h3.md');
    const led = ledger.createLedger();
    ledger.noteSpawn(led, { name: 'm1-z1', isTeammate: true, prompt: 'Task.\nHandoff file: lanes/h1.md\n' }, { agentId: 'a1', model: 'claude-mythos-5-2' }, 'teammate', T0);
    ledger.noteSpawn(led, { name: 'm2-z1', isTeammate: true, prompt: 'Task.\nHandoff file: ~/notes/h2.md\n' }, { agentId: 'a2', model: 'claude-mythos-5-2' }, 'teammate', T0);
    ledger.noteSpawn(led, { name: 'm3-z1', isTeammate: true, prompt: `Task.\nHandoff file: ${abs}\n` }, { agentId: 'a3', model: 'claude-mythos-5-2' }, 'teammate', T0);
    const f = path.join(data, 'state', 'sess-9', 'ledger.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(ledger.toMirror(led, { session: 'sess-9', now: T0, pid: '1', mainKind: 'main-interactive' })));
    const view = () => agents.report(agents.parseArgs(['--data', data]), env, T0 + 60000, cwd).text;
    const line = (t, n) => t.split('\n').find((l) => l.startsWith(`${n} `));
    let t = view();
    for (const n of ['m1-z1', 'm2-z1', 'm3-z1']) assert.ok(line(t, n).endsWith(PENDING), line(t, n));
    for (const [p, n] of [[path.join(cwd, 'lanes', 'h1.md'), 'm1-z1'], [path.join(env.HOME, 'notes', 'h2.md'), 'm2-z1'], [abs, 'm3-z1']]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '# handoff\n');
      t = view();
      assert.ok(!line(t, n).endsWith(PENDING), line(t, n));
    }
    assert.doesNotMatch(t, /not written yet/);
    const j = JSON.parse(agents.report(agents.parseArgs(['--data', data, '--json']), env, T0 + 60000, cwd).text);
    assert.deepEqual(j.agents.filter((r) => r.id !== 'main').map((r) => [r.name, r.handoffWritten, r.handoffPending]).sort(), [['m1-z1', true, false], ['m2-z1', true, false], ['m3-z1', true, false]]);
    assert.deepEqual([...agents.handoffWritten(ledger.fromMirror(JSON.parse(fs.readFileSync(f, 'utf8'))).ledger, { env, cwd: path.join(base, 'elsewhere') }).entries()].sort(), [['a1', false], ['a2', true], ['a3', true]]);
  } finally {
    rm(base);
  }
});

// ================================================================ version

test('0.4.3: the version (0.4.3 or later) is the same in plugin.json and the mod; the READMEs say what is new in 0.4.3', () => {
  const pj = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  // 0.4.4: tests/v044.test.mjs pins the version; here it only has to be 0.4.3 or later.
  assert.match(pj.version, /^0\.(4\.([3-9]|\d{2,})|[5-9]\.\d+)$/);
  assert.equal(mod.MOD_VERSION, pj.version);
  const en = ''; // public copy: the old README is not shipped
  const ru = ''; // public copy: the old README is not shipped
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
});
