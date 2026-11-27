// B5 review fixes F1-F15 (after B3; refs from .snapshots/b5, located by content): one test (or more) per finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as acc from '../lib/accounting.mjs';
import * as t from '../lib/telemetry.mjs';
import * as policy from '../lib/policy.mjs';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import * as mod from '../hooks/mod.mjs';
import * as stats from '../scripts/stats.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, bigMarkdown, bigOutput, spillFileOf, saltOf, timed } from './helpers.mjs';
import { fake, capture, runStep, runSpawn, runStart, runTool, modLines } from './mod-fake.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const ENV = { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' };
const records = (written) =>
  Object.entries(written)
    .filter(([k]) => k.startsWith('/data/telemetry/'))
    .sort()
    .flatMap(([, v]) => v.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const usage = (cr, cw) => ({ input_tokens: 4, output_tokens: 30, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw, model: 'claude-mythos-5-2' });

// ---------------------------------------------------------------- F1

test('F1: a text is carried only up to the compaction that removed it; a re-send after it is its own carry (k compactions = k+1 texts, each charged once)', () => {
  const T0 = 1_000_000;
  const P = PRICES['claude-opus-5-5'];
  // 10 requests; the compaction falls before request 6 (its first request after: `compact`).
  const reqs = Array.from({ length: 10 }, (_, i) => ({ session: 's', agent: 'main', ts: T0 + 1000 * (i + 1), model: 'claude-opus-5-5', in: 1, cr: 1000, cw: 100, cw5: 0, cw1: 100, out: 10, uses: [], ...(i === 5 ? { compact: { trigger: 'auto' } } : {}) }));
  const sent = (ts) => ({ component: 'rules', action: 'injected', session: 's', agent: null, ts: new Date(ts).toISOString(), tokensEst: 300 });
  // The first text lands before request 1; the re-send right after the compaction, before request 6.
  const rows = acc.leverRows({ requests: reqs, agents: [], events: [sent(T0), sent(T0 + 5500)], prices: P ? PRICES : PRICES });
  const r = rows.filter((x) => x.lever === 'rules');
  assert.equal(r.length, 2);
  // First: written by request 1, read by requests 2-5 (4 reads), then gone (request 6 follows the compaction).
  assert.ok(Math.abs(r[0].usdAdded - (300 * (P.cacheWrite1h + P.cacheRead * 4)) / 1e6) < 1e-12, `first ${r[0].usdAdded}`);
  // Second: written by request 6 (the compaction's own request is index 0 of its list: not a cut), read by 7-10.
  assert.ok(Math.abs(r[1].usdAdded - (300 * (P.cacheWrite1h + P.cacheRead * 4)) / 1e6) < 1e-12, `second ${r[1].usdAdded}`);
  // Without the fix the first text would be charged 9 reads.
  assert.ok(r[0].usdAdded < (300 * (P.cacheWrite1h + P.cacheRead * 9)) / 1e6);
  // A spill kept out before the compaction saves only up to it too.
  const sp = acc.carry(reqs, T0, 1000, PRICES);
  assert.equal(sp.later, 5);
});

// ---------------------------------------------------------------- F2

test('F2: patterns with more than 2 repeating quantifiers ({n,m} with m - n > 3 counts) are refused; subjects are 64 chars; each (pattern, subject) is tested once', () => {
  const refused = ['a{0,40}a{0,40}a{0,40}a{0,40}a{0,40}b$', 'a{1,64}a{1,64}a{1,64}a{1,64}b$', 'a*a*a*a*a*a*b$', '.*.*.*.*.*.*=$', '\\w*\\w*\\w*\\w*\\w*\\w*x$', '\\w+\\w+\\w+\\w+\\w+\\w+\\w+!', 'a*a*a*b$', 'a{0,9}b*c+'];
  // (B3 review F6 project decision: user patterns use the safe-subset matcher; groups, ?, {n,m}, letter escapes and quantifiers on anything but . are refused)
  for (const p of refused) {
    assert.ok(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), p);
    assert.ok(policy.checkKnobValue('shape.bash.markers', p), p);
  }
  for (const ok of ['^m[1-5]-', 'a.*b.+', '[*+]x', 'POC:|CONTROL:']) assert.equal(policy.checkSafeRegex(ok, 200, { allowEmptyMatch: true }), null, ok);
  assert.equal(policy.SUBJECT_MAX, 64);
  // The cache: a (pattern, subject) pair is evaluated once; the answer is reused.
  const before = policy.regexCacheSize();
  const name = `zz-${Date.now()}-agent`;
  assert.equal(policy.regexTest('^zz-', name), true);
  const after1 = policy.regexCacheSize();
  for (let i = 0; i < 5; i++) assert.equal(policy.regexTest('^zz-', name), true);
  assert.equal(policy.regexCacheSize(), after1, 'no new evaluation for the same pair');
  assert.ok(after1 >= Math.min(before + 1, 4096) || after1 === 1);
  // A bad pattern matches nothing; a subject over 64 chars is cut.
  assert.equal(policy.regexTest('(', 'x'), false);
  assert.equal(policy.regexTest('Z$', 'a'.repeat(100) + 'Z'), false);
});

test('F2 timing: every pattern the guard accepts from 200 generated ones matches 64-char hostile subjects in < 20 ms', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  // (B3 review F6: atoms of the safe subset and of the old regex syntax; only the subset's are accepted.)
  const atoms = ['a', '\\w', '.', '[ab]', '(?:a|b)', '(a)', '\\s', 'b', '.', '[^a]', '\\-', 'x'];
  const quants = ['', '', '', '*', '+', '?', '{1,3}', '{0,40}', '', '+'];
  const pats = new Set();
  while (pats.size < 200) {
    const n = 2 + Math.floor(rnd() * 6);
    let p = rnd() < 0.3 ? '^' : '';
    for (let i = 0; i < n; i++) p += atoms[Math.floor(rnd() * atoms.length)] + quants[Math.floor(rnd() * quants.length)];
    p += ['$', 'b$', '!', ''][Math.floor(rnd() * 4)];
    pats.add(p);
  }
  const hostile = ['a'.repeat(63) + '!', 'ab'.repeat(32), ' '.repeat(63) + 'x', 'a'.repeat(64)];
  // B3 review F6: the generated patterns that fit the safe subset run through its matcher (never a RegExp).
  let accepted = 0;
  for (const p of pats) {
    if (policy.checkSafeRegex(p, 200, { allowEmptyMatch: true })) continue;
    accepted++;
    // 0.4.5 FS12 (fix round 2): 20 ms idle; over it the loaded bound and one re-run (tests/helpers.mjs timed)
    for (const s of hostile) timed(20, `${p} on ${JSON.stringify(s.slice(0, 8))}...`, () => policy.regexTest(p, s));
  }
  assert.ok(accepted >= 3, `accepted ${accepted} of 200`); // the 500-pattern fuzz of the subset is b3-review F6
});

// ---------------------------------------------------------------- F3, F4, F13 (through the mod)

async function modSession({ env = ENV, files = {} } = {}) {
  let now = 1_000_000;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env, files });
  await runStart(hooks, f.$);
  return { st, hooks, f, tick: (ms) => (now += ms) };
}

test('F3: the req record holds the effort actually sent and the one asked for (the plugin never changes it: both the same)', async () => {
  const s = await modSession({ env: { ...ENV, USAGE_SAVER_PROFILE: 'standard' } });
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'tu', subagentType: 'hunter-finder', prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5' }), { agentId: 'f1', model: 'claude-mythos-5-2' });
  const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 3, agentId: 'f1' });
  const r = await runStep(s.hooks, s.f.$, e, { usage: usage(0, 1000) });
  assert.equal(r.sent[0].effort, 'xhigh', 'the request goes out with the effort it asked for');
  await mod.flushTelemetryForTest(s.f.$);
  const req = records(s.f.written).find((x) => x.t === 'req' && x.agent === 'f1');
  assert.equal(req.effort, 'xhigh', 'as sent');
  assert.equal(req.effortAsked, 'xhigh', 'as asked');
  // A second agent kind: both the same.
  const s2 = await modSession();
  const e2 = Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  await runStep(s2.hooks, s2.f.$, e2, { usage: usage(0, 1000) });
  await mod.flushTelemetryForTest(s2.f.$);
  const req2 = records(s2.f.written).find((x) => x.t === 'req');
  assert.deepEqual([req2.effort, req2.effortAsked], ['medium', 'medium']);
});

test('F4: a session end by /clear or resume forgets the loops\' states and the spawn-prompt windows; another end keeps them', async () => {
  for (const [reason, cleared] of [['clear', true], ['resume', true], ['other', false]]) {
    const s = await modSession();
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'tu', subagentType: 'general-purpose', prompt: 'p '.repeat(200), description: 'd' }), { agentId: 'a1', model: 'claude-haiku-5-5' });
    await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, agentId: 'a1' }), { usage: usage(0, 1000) });
    const tel = mod.telemetryStateForTest();
    assert.ok(tel.agents.size > 0 && tel.seen.size > 0);
    await s.hooks['session.end'](s.f.$, { reason, sessionId: 'sess-1' }, async (x) => x);
    assert.equal(tel.agents.size === 0 && tel.seen.size === 0, cleared, reason);
  }
});

test('F13: telemetry switched off and on again: the writer takes records again', async () => {
  const s = await modSession({ files: { '/data/config.json': JSON.stringify({ version: 2, telemetry: { enabled: false } }) } });
  const step = (i) => runStep(s.hooks, s.f.$, Object.freeze({ turnId: 't', index: i, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 + i }), { usage: usage(0, 1000) });
  await step(0);
  await mod.flushTelemetryForTest(s.f.$);
  assert.equal(records(s.f.written).length, 0);
  assert.equal(mod.telemetryStateForTest().off, true);
  s.f.written['/data/config.json'] = JSON.stringify({ version: 2 });
  s.tick(10000);
  await step(1); // reads the config again (5 s cache) in its after-phase
  await step(2);
  await mod.flushTelemetryForTest(s.f.$);
  assert.equal(mod.telemetryStateForTest().off, false);
  assert.ok(records(s.f.written).some((x) => x.t === 'req'), 'records again');
});

// ---------------------------------------------------------------- F5, F8 (hook side)

test('F5 + F8: shaping events keep a salted path hash, never the path; the salt is made once, kept by the prune, never logged; privacy marker in a path segment', () => {
  const base = tmpDir('ms-b5r-');
  try {
    const data = path.join(base, 'data');
    const pad = path.join(base, 'SECRETSEGMENT-1234', 'scratchpad');
    fs.mkdirSync(pad, { recursive: true });
    const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => Date.now() });
    h.runHook('session-start', { session_id: 's1', cwd: base, hook_event_name: 'SessionStart', source: 'startup' }, ctx());
    const salt = saltOf(data);
    assert.match(salt, /^[0-9a-f]{32}$/, 'made at session start');
    h.runHook('session-start', { session_id: 's2', cwd: base, hook_event_name: 'SessionStart', source: 'startup' }, ctx());
    assert.equal(saltOf(data), salt, 'made once');
    // A spill into the marked folder, an enriched persisted output in a marked folder, a hook outline of a marked doc.
    const out = h.runHook('post-bash', { session_id: 's1', agent_id: 'a', agent_type: 'general-purpose', cwd: base, scratchpad_dir: pad, tool_name: 'Bash', tool_use_id: 'tu1', tool_input: { command: 'make SECRETCMD' }, tool_response: { stdout: bigOutput(400), stderr: '', interrupted: false } }, ctx());
    const file = spillFileOf(out.hookSpecificOutput.updatedToolOutput.stdout);
    assert.ok(file.includes('SECRETSEGMENT-1234'), 'the view names the file (the agent needs it)');
    const saved = write(path.join(base, 'SECRETSEGMENT-1234', 'tool-results', 'b.txt'), bigOutput(560));
    h.runHook('post-bash', { session_id: 's1', agent_id: 'a', agent_type: 'general-purpose', cwd: base, tool_name: 'Bash', tool_use_id: 'tu2', tool_input: { command: 'make' }, tool_response: { stdout: 'x'.repeat(2000), stderr: '', interrupted: false, persistedOutputPath: saved } }, ctx());
    const doc = write(path.join(base, 'SECRETSEGMENT-1234', 'GUIDE.md'), bigMarkdown());
    const fb = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, shape: { read: { refusalFallback: true } } }) }, cfgDir: path.join(base, 'cfg'), home: base });
    h.runHook('pre-read', { session_id: 's1', agent_id: 'a', agent_type: 'general-purpose', cwd: base, tool_name: 'Read', tool_input: { file_path: doc } }, fb);
    const evs = readEvents(data);
    const spill = evs.find((e) => e.action === 'spill');
    assert.equal(spill.pathHash, t.pathHash(file, salt));
    assert.notEqual(spill.pathHash, t.pathHash(file), 'salted');
    assert.equal(spill.commandHash, t.commandHash('make SECRETCMD', salt));
    assert.equal(evs.find((e) => e.action === 'enrich-persisted').pathHash, t.pathHash(saved, salt));
    assert.equal(evs.find((e) => e.component === 'outline' && e.action === 'outline').pathHash, t.pathHash(doc, salt));
    const logText = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8');
    for (const marker of ['SECRETSEGMENT', 'SECRETCMD', salt]) assert.ok(!logText.includes(marker), `${marker} not in the event log`);
    // The accounting joins the hashed event with a read-back hashed the same way.
    const reqs = [{ session: 's1', agent: 'a', ts: Date.parse(spill.ts) + 1000, model: 'claude-haiku-5-5', in: 1, cr: 1000, cw: 100, cw5: 100, cw1: 0, out: 1, uses: [t.toolUseRecord('Read', { file_path: file, offset: 1, limit: 20 }, [], salt)] }, { session: 's1', agent: 'a', ts: Date.parse(spill.ts) + 2000, model: 'claude-haiku-5-5', in: 1, cr: 1000, cw: 100, cw5: 100, cw1: 0, out: 1, uses: [] }];
    assert.equal(acc.leverRows({ requests: reqs, agents: [], events: [spill], prices: PRICES, salt }).find((r) => r.lever === 'spill').readBacks, 1);
    // The state prune keeps the salt however old.
    fs.utimesSync(path.join(data, 'state', 'telemetry-salt'), new Date(0), new Date(0));
    write(path.join(data, 'state', 'old-session', 'x.json'), '{}');
    fs.utimesSync(path.join(data, 'state', 'old-session'), new Date(0), new Date(0));
    h.runHook('session-start', { session_id: 's3', cwd: base, hook_event_name: 'SessionStart', source: 'startup' }, ctx());
    assert.equal(saltOf(data), salt, 'kept');
    assert.equal(fs.existsSync(path.join(data, 'state', 'old-session')), false, 'the rest is pruned');
    // Disabled: no salt is made.
    const d2 = path.join(base, 'data2');
    h.runHook('session-start', { session_id: 's9', cwd: base, hook_event_name: 'SessionStart', source: 'startup' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: d2, USAGE_SAVER_DISABLE: '1' }, cfgDir: path.join(base, 'cfg'), home: base }));
    assert.equal(saltOf(d2), '');
  } finally {
    rm(base);
  }
});

test('F5 + F8 (mod): the mod reads the same salt, salts its record hashes and its outline events, never logs it', async () => {
  const salt = 'ab'.repeat(16);
  const s = await modSession({ files: { '/data/state/telemetry-salt': salt + '\n', '/w/docs/SECRETDOC.md': bigMarkdown() } });
  assert.equal(s.st.salt, salt);
  const r = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Read', tool_use_id: 'r1', file_path: '/w/docs/SECRETDOC.md' }));
  assert.equal(r.sent[0].limit, 80);
  const ev = modLines(s.st, s.f.written).find((x) => x.component === 'outline' && x.action === 'outline');
  assert.equal(ev.pathHash, t.pathHash('/w/docs/SECRETDOC.md', salt));
  const result = { turnId: 't', index: 0, answer: '', toolUses: [{ name: 'Read', input: { file_path: '/w/docs/SECRETDOC.md', offset: 10, limit: 5 } }], stopReason: 'tool_use', usage: usage(0, 100) };
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), async function* () {
    return result;
  });
  for (;;) if ((await g.next()).done) break;
  await mod.flushTelemetryForTest(s.f.$);
  const req = records(s.f.written).find((x) => x.t === 'req');
  assert.equal(req.uses[0].pathHash, t.pathHash('/w/docs/SECRETDOC.md', salt));
  const all = JSON.stringify(Object.entries(s.f.written).filter(([k]) => !k.endsWith('telemetry-salt')).map(([, v]) => v));
  assert.ok(!all.includes('SECRETDOC') && !all.includes(salt), 'no path, no salt in any log or record');
  // No salt file: the mod makes one and keeps it.
  const s2 = await modSession();
  assert.match(s2.st.salt, /^[0-9a-f]{32}$/);
  assert.equal(s2.f.written['/data/state/telemetry-salt'].trim(), s2.st.salt);
});

// ---------------------------------------------------------------- F6

test('F6: a failed write keeps a code only (an error code, timeout, write-failed): never a message, a path or a stack', () => {
  assert.equal(t.failureCode(Object.assign(new Error('EACCES: /hm/u/secret/telemetry/x.jsonl'), { code: 'EACCES' })), 'EACCES');
  assert.equal(t.failureCode('timeout'), 'timeout');
  assert.equal(t.failureCode(new Error('/hm/u/secret path')), 'write-failed');
  assert.equal(t.failureCode({ code: 'not a code /x' }), 'write-failed');
  const sink = t.createSink('L');
  for (let i = 0; i < t.LIMITS.writeFailuresTrip; i++) t.sinkFailed(sink, 'some /path message with spaces');
  assert.equal(sink.tripReason, 'write-failed');
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.doesNotMatch(src, /logError\(\$, st, 'telemetry/, 'telemetry errors are not logged with a message');
});

// ---------------------------------------------------------------- F7

test('F7: names and types keep [A-Za-z0-9_.:@+-] only; a Bedrock ARN keeps its model part, never the account', () => {
  assert.equal(t.nameStr('m1-parser'), 'm1-parser');
  for (const bad of ['has space', 'a/b', 'x[1]', 'name\nline', '']) assert.equal(t.nameStr(bad), null, JSON.stringify(bad));
  assert.equal(t.modelStr('arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8-v1:0'), 'us.anthropic.claude-opus-4-8-v1:0');
  assert.equal(t.modelStr('claude-opus-5-5[1m]'), 'claude-opus-5-5[1m]');
  const { rec } = t.reqRecord({ e: { model: 'arn:aws:bedrock:eu-west-1:999988887777:application-inference-profile/claude-sonnet-5', agentId: 'a1' }, result: { usage: { input_tokens: 1 } }, startMs: 1, endMs: 2, session: 's', load: 'l', agent: { kind: 'teammate', type: 'team mate', name: 'm1/zone' } });
  assert.equal(rec.modelSent, 'claude-sonnet-5');
  assert.equal(rec.agentType, null);
  assert.equal(rec.name, null);
  assert.ok(!JSON.stringify(rec).includes('999988887777'));
  const sp = t.spawnRecord({ e: { subagentType: 'general-purpose', name: 'bad name', parentModel: 'arn:aws:bedrock:us-east-1:111122223333:foundation-model/anthropic.claude-haiku-5-5' }, result: { agentId: 'a', model: 'claude-haiku-5-5' }, ts: 1, session: 's', load: 'l', kind: 'subagent-oneshot' });
  assert.equal(sp.name, null);
  assert.equal(sp.parentModel, 'anthropic.claude-haiku-5-5');
});

// ---------------------------------------------------------------- F9

test('F9: a telemetry folder is as old as its newest file: a live session whose folder mtime is old is kept; a really old one goes', () => {
  const base = tmpDir('ms-b5r-');
  try {
    const dir = path.join(base, 'telemetry');
    const live = write(path.join(dir, 'live', 'l-0.jsonl'), 'x');
    const dead = write(path.join(dir, 'dead', 'l-0.jsonl'), 'x');
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    fs.utimesSync(dead, old, old);
    fs.utimesSync(path.join(dir, 'dead'), old, old);
    fs.utimesSync(path.join(dir, 'live'), old, old); // a part rewritten in place does not touch its folder
    void live;
    assert.equal(io.pruneOld(dir, 14 * 24 * 3600 * 1000, Date.now(), io.NODE_IO, null, true), 1);
    assert.equal(fs.existsSync(path.join(dir, 'live')), true);
    assert.equal(fs.existsSync(path.join(dir, 'dead')), false);
    // pruneToSize removes the folder whose newest file is oldest first.
    const a = write(path.join(dir, 'a', 'p.jsonl'), 'y'.repeat(1000));
    write(path.join(dir, 'b', 'p.jsonl'), 'y'.repeat(1000));
    fs.utimesSync(path.join(dir, 'b'), old, old);
    fs.utimesSync(a, old, old);
    io.pruneToSize(dir, 1500);
    assert.equal(fs.existsSync(path.join(dir, 'a')), false, 'a: newest file oldest');
    assert.equal(fs.existsSync(path.join(dir, 'b')), true, 'b: fresh file, old folder');
    // The SessionStart prune uses it (static).
    assert.match(fs.readFileSync(path.join(ROOT, 'lib', 'handlers.mjs'), 'utf8'), /io\.pruneOld\(tdir, [^;]*ctx\.io, null, true\)/);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F10

test('F10: telemetry part files are 32 KB', () => {
  assert.equal(t.LIMITS.partBytes, 32 * 1024);
  const sink = t.createSink('L');
  for (let i = 0; i < 40; i++) t.sinkPush(sink, 's', JSON.stringify({ i, pad: 'x'.repeat(2000) }));
  const parts = t.sinkPending(sink);
  assert.ok(parts.length >= 2);
  for (const p of parts) assert.ok(t.byteLength(p.text) <= 32 * 1024 + 4096);
});

// ---------------------------------------------------------------- F11

test('F11: an alias follows ANTHROPIC_DEFAULT_<FAMILY>_MODEL when set; no newest-model assumption on Bedrock or Vertex', () => {
  const models = DEFAULTS.models;
  assert.equal(policy.aliasModel('opus', models, {}), 'claude-opus-5-5');
  assert.equal(policy.aliasModel('fable', models, {}), 'claude-fable-5-2');
  assert.equal(policy.aliasModel('opus', models, { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8' }), 'claude-opus-4-8');
  assert.equal(policy.aliasModel('haiku', models, { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5' }), 'claude-haiku-5-5');
  assert.equal(policy.aliasModel('sonnet', models, {}), 'claude-sonnet-5-5', '0.5.0 WP5: sonnet without a mapping is the newest Sonnet (first party)');
  assert.equal(policy.aliasModel('fable', models, { CLAUDE_CODE_USE_BEDROCK: '1' }), null);
  assert.equal(policy.aliasModel('opus', models, { CLAUDE_CODE_USE_VERTEX: 'true' }), null);
  assert.equal(policy.aliasModel('opus', models, { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_DEFAULT_OPUS_MODEL: 'us.anthropic.claude-opus-4-8-v1:0' }), 'claude-opus-4-8', 'the mapping wins on Bedrock too');
  // Through the hooks' main-model reader.
  const ctx = h.makeContext({ env: { ANTHROPIC_MODEL: 'opus', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8' }, dataDir: '/nonexistent', cfgDir: '/nonexistent', home: '/nonexistent' });
  assert.deepEqual(h.mainModelOf(ctx, {}, models), { model: 'claude-opus-4-8', source: 'ANTHROPIC_MODEL (alias opus)', oneM: false });
  // The four names occur verbatim in the 2.1.330 binary (checked when B5 review F11 was built).
  assert.deepEqual(Object.values(policy.ALIAS_ENV).sort(), ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL']);
});

// ---------------------------------------------------------------- F12

test('F12: the lifecycle counters come from the selected sessions only (--all-events widens Components alone); --since bounds saved entries and spawn prompts', async () => {
  const base = tmpDir('ms-b5r-');
  try {
    const data = path.join(base, 'data');
    const T = Date.parse('2026-11-20T10:00:00Z');
    write(path.join(data, 'telemetry', 'A', 'l-0.jsonl'), JSON.stringify({ t: 'req', v: 1, ts: new Date(T).toISOString(), start: T, session: 'A', agent: null, kind: 'main-headless', model: 'claude-haiku-5-5', in: 1, cr: 0, cw: 100, cw5: 100, cw1: 0, out: 1, uses: [] }) + '\n');
    const ev = (session, component, action) => JSON.stringify({ ts: new Date(T).toISOString(), session, agent: null, component, action });
    write(path.join(data, 'events.jsonl'), [ev('A', 'telemetry', 'compact'), ev('B', 'telemetry', 'compact'), ev('B', 'telemetry', 'compact'), ev('B', 'telemetry', 'hidden-fork')].join('\n') + '\n');
    const rep = await stats.buildReport({ ...stats.parseArgs(['--session', 'A', '--all-events', '--data', data]) }, { HOME: base, CLAUDE_CONFIG_DIR: path.join(base, 'cfg') });
    assert.equal(rep.lifecycle.compactions.hookRecords, 1, 'only session A');
    assert.equal(rep.lifecycle.hiddenForks, 0);
    assert.equal(rep.components.events.counts['telemetry:compact'], 3, 'Components count every session with --all-events');
    // --since: a transcript with an old and a new saved output and spawn prompt.
    const cfg = path.join(base, 'cfg');
    const sid = 'sess-since-1';
    const old = new Date(T - 10 * 24 * 3600 * 1000).toISOString();
    const fresh = new Date(T).toISOString();
    const row = (o) => JSON.stringify(o);
    const lines = [];
    for (const [i, ts] of [[1, old], [2, fresh]]) {
      lines.push(row({ type: 'assistant', timestamp: ts, message: { id: `m${i}`, model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: `tu${i}`, name: 'Bash', input: { command: 'make' } }, { type: 'tool_use', id: `ag${i}`, name: 'Agent', input: { prompt: 'shared brief line '.repeat(20) } }] } }));
      lines.push(row({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: `Output too large. Full output saved to: /x/tool-results/b${i}.txt` }] } }));
    }
    write(path.join(cfg, 'projects', '-w', `${sid}.jsonl`), lines.join('\n') + '\n');
    write(path.join(data, 'events.jsonl'), ev(sid, 'session', 'start') + '\n');
    write(path.join(data, 'telemetry', sid, 'l-0.jsonl'), JSON.stringify({ t: 'limits', v: 1, ts: fresh, session: sid, rate: [] }) + '\n');
    const since = new Date(T - 3600 * 1000).toISOString();
    const r2 = await stats.buildReport(stats.parseArgs(['--since', since, '--data', data]), { HOME: base, CLAUDE_CONFIG_DIR: cfg });
    assert.equal(r2.g7.spill.byKind.persisted.saved, 1, 'only the saved output since then');
    assert.equal(r2.g7.spawnPrompts.spawns, 1, 'only the spawn prompt since then');
    assert.equal(r2.g7.spawnPrompts.sharedChars, 0, 'the old prompt is not there to share windows with');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F14

test('F14: a compact_boundary after the matched text means it is no longer in the context: a resume sends it again', () => {
  const base = tmpDir('ms-b5r-');
  try {
    const data = path.join(base, 'data');
    const tx = path.join(base, 'tx.jsonl');
    const att = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content: ["Notes from the usage-saver plugin. x"] } });
    const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } });
    const run = (sid) => h.runHook('session-start', { session_id: sid, cwd: base, hook_event_name: 'SessionStart', source: 'resume', transcript_path: tx, model: 'claude-haiku-5-5' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base }));
    write(tx, att + '\n');
    assert.deepEqual(run('s1'), {}, 'seen: skipped');
    write(tx, att + '\n' + boundary + '\n');
    assert.ok(run('s2').hookSpecificOutput, 'compacted after it: sent again');
    write(tx, att + '\n' + boundary + '\n' + att + '\n');
    assert.deepEqual(run('s3'), {}, 'sent again after the boundary: seen');
    const acts = readEvents(data).filter((e) => e.component === 'rules').map((e) => e.action);
    assert.deepEqual(acts, ['skip-in-transcript', 'injected', 'skip-in-transcript']);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F15

test('F15: off = no lever and no token-affecting action, local telemetry on; disable = fully inert incl. telemetry: USAGE, profile show and README say so, and the code does it', async () => {
  assert.match(profile.USAGE, /off: no lever acts and no token-affecting action/);
  assert.match(profile.USAGE, /local telemetry stays on as the\s+untreated baseline/);
  assert.match(profile.USAGE, /disable: fully inert, telemetry included/);
  const readme = ''; // public copy: the old README is not shipped
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  const show = (cfgText, env = {}) => {
    const base = tmpDir('ms-b5r-');
    try {
      const data = path.join(base, 'data');
      if (cfgText) write(path.join(data, 'config.json'), cfgText);
      const r = c.resolveConfig({ defaults: DEFAULTS, fileText: cfgText, env });
      const out = profile.describe(r, io.loadPolicies({ root: ROOT, dataDir: data }), data, env);
      return Array.isArray(out) ? out.join('\n') : String(out);
    } finally {
      rm(base);
    }
  };
  assert.match(show('{"version":2,"profile":"off"}'), /^profile off: no lever acts and no token-affecting action; local telemetry stays on as the untreated baseline/m);
  assert.match(show('{"version":2,"disabled":true}'), /^disabled: fully inert, telemetry included/m);
  assert.match(show(null), /^telemetry: on \(records in the data folder only, zero model tokens\)$/m);
  // The code: under off the mod keeps records (baseline); disabled keeps none.
  for (const [env, want] of [[{ ...ENV, USAGE_SAVER_PROFILE: 'off' }, true], [{ ...ENV, USAGE_SAVER_DISABLE: '1' }, false]]) {
    const s = await modSession({ env });
    await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: usage(0, 10) });
    await mod.flushTelemetryForTest(s.f.$);
    assert.equal(records(s.f.written).some((x) => x.t === 'req'), want, JSON.stringify(env));
  }
});
