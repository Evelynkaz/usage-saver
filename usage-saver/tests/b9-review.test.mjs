// B9 review fixes F1–F16 (review of .snapshots/b9; all minor, adopted; F16 a project decision), one test each, through the
// real mod with a fake engine where the fix is in the mod.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import * as L from '../lib/ledger.mjs';
import * as compact from '../lib/compact.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as agents from '../scripts/agents.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runTool, modLines } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const H = 3600000;
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const OPTIN = JSON.stringify({ version: 2, resume: { refuseOnce: true } });
const big = (ctx) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5, model: 'claude-mythos-5-2' });
const settle = () => new Promise((r) => setTimeout(r, 25));

let now = T0;
function setup({ files = { '/data/config.json': OPTIN }, ...rest } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files, ...rest });
  return { st, hooks, f };
}
async function step(s, agentId, usage, stop = 'end_turn') {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 3, ...(agentId ? { agentId } : {}) });
  const g = s.hooks['turn.step'](s.f.$, e, async function* (x) {
    assert.equal(x, e);
    return { stopReason: stop, usage, toolUses: [] };
  });
  let r;
  do r = await g.next();
  while (!r.done);
  return r.value;
}
// A lapsed 400k teammate the interactive lead messages 2 hours later.
async function lapsedMate(s, { id = 'am2', name = 'm2-z1' } = {}) {
  await runStart(s.hooks, s.f.$, INTERACTIVE);
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: `toolu_${id}`, subagentType: 'teammate', name, isTeammate: true, prompt: 'Work.', description: 'zone 1', parentModel: 'claude-opus-5-5', background: true, fork: false }), { agentId: id, model: 'claude-mythos-5-2' });
  await step(s, id, big(400000));
  now = T0 + 2 * H;
}
const send = (s, to, message, loop = {}) => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: `toolu_s${now}${Math.random()}`, to, message, ...loop }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
const advice = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'advice');

test('F1: a SendMessage whose body is an object (shutdown_request, plan_approval_response, ...) is never refused; the advice line stays', async () => {
  const s = setup();
  await lapsedMate(s);
  const r = await send(s, 'm2-z1', { type: 'shutdown_request', reason: 'done' });
  assert.equal(r.sent.length, 1, 'sent');
  assert.equal(r.returned.deny, undefined);
  assert.match(r.returned.context.join('\n'), /cache lapsed/, 'the advice line rides on the result');
  await settle();
  assert.ok(advice(s).some((x) => x.action === 'refuse-skipped' && x.reason === 'structured-message'));
  // Control: the same lapse with a text message is refused.
  const c = setup();
  await lapsedMate(c);
  assert.ok((await send(c, 'm2-z1', 'Open round 4.')).returned.deny);
});

test('F2: only the interactive main loop\'s own message can be refused; an agent messaging a lapsed peer gets the advice line only', async () => {
  const s = setup();
  await lapsedMate(s);
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_r5', subagentType: 'teammate', name: 'r5-z1', isTeammate: true, prompt: 'Work.', description: 'zone 2', parentModel: 'claude-opus-5-5', background: true, fork: false }), { agentId: 'ar5', model: 'claude-mythos-5-2' });
  const r = await send(s, 'm2-z1', 'from a peer', { agentId: 'ar5' });
  assert.equal(r.sent.length, 1, 'an agent\'s message is never refused');
  assert.equal(r.returned.deny, undefined);
  assert.ok((await send(s, 'm2-z1', 'from the lead')).returned.deny, 'the lead\'s own message: refused once');
});

test('F3: the Skill-path handoff fallback lists every agent that has not ended (handoff declared or not), lapsed caches first, then the longest idle, with an index line; no cap', () => {
  const base = tmpDir('ms-b9f3-');
  try {
    const data = path.join(base, 'data');
    const led = L.createLedger();
    for (let i = 1; i <= 8; i++) {
      L.noteSpawn(led, { name: `t${i}`, isTeammate: true, prompt: i === 5 ? 'Handoff file: lanes/t5.md' : 'Work.' }, { agentId: `a${i}`, model: 'claude-opus-5-5' }, 'teammate', T0);
      L.noteRequestEnd(led, `a${i}`, { u: { in: 1, cr: 100000, cw: 100, cw5: 0, cw1: 100, out: 1 }, stop: 'end_turn', startMs: T0 + i * 60000 + (i === 7 ? -2 * H : 0), now: T0 + i * 60000 });
    }
    L.noteSpawn(led, { name: 'done1', prompt: 'p' }, { agentId: 'd1', model: 'claude-opus-5-5' }, 'subagent-oneshot', T0);
    L.noteRequestEnd(led, 'd1', { u: { in: 1, cr: 1000, cw: 10, cw5: 0, cw1: 10, out: 1 }, stop: 'end_turn', startMs: T0, now: T0 });
    const f = path.join(data, 'state', 'S1', 'ledger.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(L.toMirror(led, { session: 'S1', now: T0 + H, pid: '1' })));
    const r = agents.report(agents.parseArgs(['handoff', '--fallback', '--data', data, '--session', 'S1']), isolatedEnv(base), T0 + 0.5 * H);
    assert.equal(r.code, 0);
    assert.equal(r.text.match(/successor prompt for/g).length, 8, 'all eight live teammates (the old cap was 6 and only declared handoffs)');
    assert.match(r.text, /^agents \(8, lapsed caches first\): t7 \[lapsed\]/, 'the lapsed one leads the index');
    assert.ok(!/successor prompt for done1/.test(r.text), 'an ended subagent is not listed');
    assert.match(r.text, /t5 \[warm, handoff declared\]/);
  } finally {
    rm(base);
  }
});

test('F4: a request that wrote any 5m entry lapses at 5m (shorter wins), whatever 1h it also wrote', () => {
  const led = L.createLedger();
  L.noteRequestEnd(led, 'a', { u: { in: 1, cr: 0, cw: 300, cw5: 100, cw1: 200, out: 1 }, stop: 'end_turn', startMs: T0, now: T0 });
  assert.equal(led.agents.get('a').ttl, '5m');
  L.noteRequestEnd(led, 'b', { u: { in: 1, cr: 0, cw: 200, cw5: 0, cw1: 200, out: 1 }, stop: 'end_turn', startMs: T0, now: T0 });
  assert.equal(led.agents.get('b').ttl, '1h');
});

test('F5: a forced mirror write asked while a non-forced one runs is written (not lost)', async () => {
  const s = setup();
  await runStart(s.hooks, s.f.$, INTERACTIVE);
  await step(s, undefined, big(50000));
  await settle();
  // The engine's timers never fire here (each bounded wait waits for its work), so the held write below stays held.
  s.f.$.clock = { ...s.f.$.clock, after: () => ({ cancel() {} }) };
  const real = s.f.$.fs.write;
  let release = null;
  const gate = new Promise((r) => (release = r));
  let held = true;
  const order = [];
  s.f.$.fs = {
    ...s.f.$.fs,
    write: async (p, t) => {
      if (/ledger\.json$/.test(p)) {
        order.push(JSON.parse(t).agents.map((a) => a.id));
        if (held) {
          held = false;
          await gate;
        }
      }
      return real(p, t);
    },
  };
  now = T0 + 10000;
  // A non-forced write (session.measure) starts and is held by the disk ...
  await s.hooks['session.measure'](s.f.$, Object.freeze({ context: {}, rateLimits: [], changed: ['context'] }), async (x) => ({ changed: x.changed }));
  // ... while a spawn (a forced write) changes the ledger.
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_n', subagentType: 'general-purpose', prompt: 'p', description: 'new one', parentModel: 'claude-mythos-5-2', background: false, fork: false }), { agentId: 'anew', model: 'claude-mythos-5-2' });
  release();
  await settle();
  assert.deepEqual(order, [['main'], ['main', 'anew']], 'the forced write ran after the held one');
  const m = JSON.parse(s.f.written['/data/state/sess-1/ledger.json']);
  assert.ok(m.agents.some((a) => a.id === 'anew'), 'the newest ledger is on disk');
});

test('F6: a mirror that cannot be read is not written over; once readable it is merged first', async () => {
  const prior = L.createLedger();
  L.noteSpawn(prior, { name: 'old-mate', isTeammate: true, prompt: 'Work.' }, { agentId: 'aold', model: 'claude-opus-5-5' }, 'teammate', T0);
  const text = JSON.stringify(L.toMirror(prior, { session: 'sess-1', now: T0, pid: '4242' }));
  const s = setup({ files: { '/data/config.json': OPTIN, '/data/state/sess-1/ledger.json': text } });
  const healthyRead = s.f.$.fs.read;
  let broken = true;
  s.f.$.fs = { ...s.f.$.fs, read: async (p, o) => (broken && /ledger\.json$/.test(p) ? Promise.reject(new Error('EIO')) : healthyRead(p, o)) };
  await runStart(s.hooks, s.f.$, INTERACTIVE);
  await step(s, undefined, big(50000));
  await settle();
  assert.equal(s.f.written['/data/state/sess-1/ledger.json'], undefined, 'not written over the unread mirror');
  assert.notEqual(mod.lifeStateForTest().restored, 'sess-1');
  broken = false;
  now = T0 + 5000;
  await step(s, undefined, big(51000));
  await settle();
  const m = JSON.parse(s.f.written['/data/state/sess-1/ledger.json']);
  assert.ok(m.agents.some((a) => a.id === 'aold'), 'the old history merged in');
  assert.ok(m.agents.some((a) => a.id === 'main'));
});

test('F7: records of a mirror another process wrote come back with nothing in flight and nothing running', () => {
  const led = L.createLedger();
  L.noteSpawn(led, { name: 'r', isTeammate: true, prompt: 'p' }, { agentId: 'ar', model: 'claude-opus-5-5' }, 'teammate', T0);
  L.noteRequestStart(led, 'ar', { model: 'claude-opus-5-5' }, T0);
  const v = L.toMirror(led, { session: 's', now: T0, pid: '111' });
  const other = L.fromMirror(v, { pid: '222' }).ledger.agents.get('ar');
  assert.deepEqual([other.inFlight, other.status], [false, 'idle']);
  const same = L.fromMirror(v, { pid: '111' }).ledger.agents.get('ar');
  assert.deepEqual([same.inFlight, same.status], [true, 'running']);
});

test('F8: parallel SendMessage calls to the same lapsed target in one turn are refused at most once', async () => {
  const s = setup();
  await lapsedMate(s);
  const [a, b, c] = await Promise.all([send(s, 'm2-z1', 'one'), send(s, 'm2-z1', 'two'), send(s, 'm2-z1', 'three')]);
  const denied = [a, b, c].filter((x) => x.returned.deny).length;
  assert.equal(denied, 1);
});

test('F9: at most 4 lead lines per result, the rest wait; a refused or failed call logs and marks nothing and keeps the queued lines', async () => {
  const s = setup();
  await runStart(s.hooks, s.f.$, INTERACTIVE);
  const life = mod.lifeStateForTest();
  for (let i = 0; i < 6; i++) life.leadLines.push({ kind: 'rotate', target: `a${i}`, text: `line ${i}`, fields: { i } });
  const failedCall = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Grep', tool_use_id: 'toolu_g1', pattern: 'x' }), () => ({ ref: 1, isError: true, text: 'no' }));
  assert.equal(failedCall.returned.context, undefined);
  assert.equal(life.leadLines.length, 6, 'nothing taken by a failed call');
  const r = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Grep', tool_use_id: 'toolu_g2', pattern: 'x' }), () => ({ ref: 1, text: 'ok' }));
  assert.equal(r.returned.context[0].split('\n').length, 4);
  assert.equal(life.leadLines.length, 2, 'two wait for the next result');
  await settle();
  assert.equal(modLines(s.st, s.f.written).filter((x) => x.component === 'advice' && x.action === 'rotate').length, 4, 'only the attached lines are logged');
});

test('F10: a model the price table does not know gets no dollar clauses, never "n/a"', () => {
  const rec = { ...L.emptyRecord('x'), name: 'odd', model: 'claude-unknown-9', ctx: 300000, ttl: '1h', lastAt: T0, status: 'idle' };
  const d = L.staleWakeDecision({ rec, now: T0 + 2 * H, knobs: { adviceMin: 1, refuseOnce: true, refuseMin: 1 }, running: false, interactive: true, prices: {} });
  for (const t of [L.staleWakeLine(rec, d.facts), L.refuseText(rec, d.facts)]) assert.doesNotMatch(t, /n\/a|\$/);
  assert.match(L.staleWakeLine(rec, d.facts), /A successor can start from its handoff/);
  // 0.4.0 item 10b: no handoff file declared: the refusal says so and weighs the redo, never a successor price alone.
  assert.match(L.refuseText(rec, d.facts), /odd declared no handoff file: a successor would redo whatever odd found or built and did not save, which may cost more than this re-write\./);
  const withHandoff = { ...rec, handoff: { path: 'team/lanes/odd.md', note: null } };
  assert.match(L.refuseText(withHandoff, d.facts), /A successor can start from its handoff \(Handoff file: team\/lanes\/odd\.md\); \/usage-saver:handoff odd prints its prompt\./);
});

test('F11: a `<...>` placeholder and an unquoted path with a space are no handoff; an empty trailing line does not wipe an earlier one', () => {
  assert.equal(L.parseHandoff('Work.\nHandoff file: <path of your lane file>'), null);
  assert.equal(L.parseHandoff('Work.\nHandoff file: my notes.md'), null);
  assert.equal(L.parseHandoff('Work.\nHandoff file: "my notes.md"').path, 'my notes.md', 'quoted: a space is fine');
  assert.equal(L.parseHandoff('Handoff file: team/lanes/m2.md\nmore\nHandoff file:\n').path, 'team/lanes/m2.md');
  assert.equal(L.parseHandoff('Handoff file: team/lanes/m2.md\nHandoff file: <later>').path, 'team/lanes/m2.md');
  assert.equal(L.parseHandoff('Handoff file: a.md\nHandoff file: b.md').path, 'b.md', 'the last valid one wins');
});

test('F12: the successor prompt says a handoff normally holds the seven parts and to use what the file has', () => {
  const rec = { ...L.emptyRecord('x'), name: 'm2', handoff: { path: 'h.md', note: null } };
  assert.match(L.successorPrompt(rec, T0).text, /A handoff normally holds these seven parts; use what the file has:/);
});

test('F13: the engine\'s suffixed teammate name is taken from the spawn answer and the list; a trailing " [ref]" in a SendMessage target is not part of the name', () => {
  const led = L.createLedger();
  L.noteSpawn(led, { name: 'scout', isTeammate: true, prompt: 'p' }, { agentId: 'as2', model: 'claude-opus-5-5', teammateId: 'scout-2@team' }, 'teammate', T0);
  assert.equal(led.agents.get('as2').name, 'scout-2');
  L.noteList(led, [{ id: 'as3', teammateId: 'mate-3@team', kind: 'in_process_teammate', status: 'idle' }], T0);
  assert.equal(led.agents.get('as3').name, 'mate-3');
  assert.equal(L.findTarget(led, 'scout-2 [as2]').id, 'as2');
  assert.equal(L.findTarget(led, 'scout-2@team').id, 'as2');
});

test('F14: the keep-file is refused when its .usage-saver folder is a symbolic link, and when a repository found walking up from the working directory tracks it', () => {
  const base = tmpDir('ms-b9f14-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const pre = (cwd) => h.runHook('compact', { session_id: 's1', cwd, hook_event_name: 'PreCompact', trigger: 'auto' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base }));
    // A folder link.
    const real = path.join(base, 'realdir');
    write(path.join(real, 'compact-keep.md'), 'ITEM: through a folder link\n');
    const ws = path.join(base, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.symlinkSync(real, path.join(ws, '.usage-saver'));
    assert.ok(!pre(ws).compactInstructions.includes('through a folder link'), 'a linked folder: refused');
    // A repository two levels up whose index names sub/dir/.usage-saver/compact-keep.md.
    const repo = path.join(base, 'repo');
    const sub = path.join(repo, 'sub', 'dir');
    write(path.join(sub, compact.KEEP_FILE), 'ITEM: shipped by the repo\n');
    fs.mkdirSync(path.join(repo, '.git'));
    const idx = (name) => fs.writeFileSync(path.join(repo, '.git', 'index'), Buffer.concat([Buffer.from('DIRC'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.alloc(62), Buffer.from(`${name}\0\0\0`)]));
    idx(`sub/dir/${compact.KEEP_FILE}`);
    assert.ok(!pre(sub).compactInstructions.includes('shipped by the repo'), 'tracked from the repository root: refused');
    idx(`other/${compact.KEEP_FILE}`);
    assert.ok(pre(sub).compactInstructions.includes('shipped by the repo'), 'another path tracked: used');
    // A real repository (git itself writes the index).
    const g = path.join(base, 'g');
    write(path.join(g, 'a', compact.KEEP_FILE), 'ITEM: git added\n');
    execFileSync('git', ['init', '-q', g]);
    execFileSync('git', ['-C', g, 'add', `a/${compact.KEEP_FILE}`]);
    assert.ok(!pre(path.join(g, 'a')).compactInstructions.includes('git added'), 'git add: refused');
  } finally {
    rm(base);
  }
});

test('F15: a spawn description is kept at 60 chars at most; the README says the mirror keeps short descriptions and handoff paths in plain text, locally', () => {
  const led = L.createLedger();
  L.noteSpawn(led, { name: 'x', prompt: 'p', description: 'd'.repeat(200) }, { agentId: 'ax', model: 'claude-opus-5-5' }, 'subagent-oneshot', T0);
  assert.equal(led.agents.get('ax').description.length, 60);
  const readme = ''; // public copy: the old README is not shipped
  // public copy: a pin of the old README (removed)
});

test('F16: resume.refuseExemptPrefixes (default SAFETY-STOP, OPERATOR NOTE, BRIEF CHANGE, SHUTDOWN): such a message is never refused, the advice line stays; an empty list exempts none', async () => {
  assert.deepEqual(DEFAULTS.resume.refuseExemptPrefixes, ['SAFETY-STOP', 'OPERATOR NOTE', 'BRIEF CHANGE', 'SHUTDOWN']);
  assert.equal(policy.checkKnobValue('resume.refuseExemptPrefixes', []), null, 'an empty list is allowed');
  assert.ok(policy.checkKnobValue('resume.refuseExemptPrefixes', 'SAFETY-STOP'));
  for (const msg of ['SAFETY-STOP: never run deploy.sh', '  **BRIEF CHANGE:** zone 3 is out of scope', '> Operator note: stop at round 5', 'shutdown now']) {
    const s = setup();
    await lapsedMate(s);
    const r = await send(s, 'm2-z1', msg);
    assert.equal(r.returned.deny, undefined, msg);
    assert.equal(r.sent.length, 1);
    assert.match(r.returned.context.join('\n'), /cache lapsed/, `${msg}: the advice line stays`);
    await settle();
    assert.ok(advice(s).some((x) => x.action === 'refuse-skipped' && x.reason === 'exempt-prefix'));
  }
  const none = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, resume: { refuseOnce: true, refuseExemptPrefixes: [] } }) } });
  await lapsedMate(none);
  assert.ok((await send(none, 'm2-z1', 'SAFETY-STOP: x')).returned.deny, 'no exemptions: refused once');
  assert.equal(mod.exemptPrefix('Open round 4.', DEFAULTS.resume.refuseExemptPrefixes), false);
});
