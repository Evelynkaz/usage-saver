// telemetry-mod: the mod's records through the real hooks on the fake engine: what is written where,
// that the request path never waits for it, when nothing is kept, and /usage-saver:stats served by the mod.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as t from '../lib/telemetry.mjs';
import * as stats from '../scripts/stats.mjs';
import { tmpDir, rm } from './helpers.mjs';
import { fake, capture, runStep, runSpawn, runStart } from './mod-fake.mjs';

const ENV = { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' };
const usage = (cr, cw, extra = {}) => ({ input_tokens: 4, output_tokens: 30, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw, model: extra.model || 'claude-haiku-5-5' });
const records = (written) =>
  Object.entries(written)
    .filter(([k]) => k.startsWith('/data/telemetry/'))
    .sort()
    .flatMap(([, v]) => v.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const measure = (hooks, $, e) => hooks['session.measure']($, e, async (x) => ({ changed: x.changed }));
const end = (hooks, $, e) => hooks['session.end']($, e, async (x) => ({ sessionId: x.sessionId }));

async function session({ env = ENV, files = {}, steps = 3 } = {}) {
  let now = 1_000_000;
  mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env, files });
  await runStart(hooks, f.$);
  const brief = 'Shared brief: read the plan at docs/PLAN.md and keep every claim tied to a file and line. '.repeat(3);
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'tu1', subagentType: 'general-purpose', prompt: `task one\n${brief}`, description: 'd', parentModel: 'claude-opus-5-5' }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'tu2', name: 'm1-zone', isTeammate: true, prompt: `task two\n${brief}`, description: 'd', parentModel: 'claude-opus-5-5' }), { agentId: 'a2', model: 'claude-haiku-5-5' });
  const out = [];
  for (let i = 0; i < steps; i++) {
    const e = Object.freeze({ turnId: 't1', index: i, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 5 + i, agentId: 'a1' });
    out.push({ e, r: await runStep(hooks, f.$, e, { usage: usage(i ? 40000 : 0, i ? 800 : 40000) }) });
    now += 2000;
  }
  const main = Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  out.push({ e: main, r: await runStep(hooks, f.$, main, { usage: usage(0, 20000) }) });
  return { ...f, hooks, out, setNow: (v) => (now = v), getNow: () => now };
}

test('records end to end: req per request, spawn with shared prompt chars, limits, end; one file per session and load; each line bounded', async () => {
  const s = await session();
  await measure(s.hooks, s.$, { rateLimits: [{ kind: 'five_hour', percentUsed: 12.5 }], cost: { usd: 0.02 }, context: { percent: 4 }, changed: ['cost', 'rateLimits'] });
  await end(s.hooks, s.$, { reason: 'other', sessionId: 'sess-1' });
  await mod.flushTelemetryForTest(s.$);
  const files = Object.keys(s.written).filter((k) => k.startsWith('/data/telemetry/'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^\/data\/telemetry\/sess-1\/[a-z0-9]+-0\.jsonl$/);
  for (const line of s.written[files[0]].trim().split('\n')) assert.ok(t.byteLength(line) <= t.LIMITS.recordBytes);
  const recs = records(s.written);
  const by = (type) => recs.filter((r) => r.t === type);
  assert.equal(by('req').length, 4);
  assert.equal(by('spawn').length, 2);
  assert.equal(by('limits').length, 1);
  assert.equal(by('end').length, 1);
  const [sp1, sp2] = by('spawn');
  assert.equal(sp1.sharedChars, 0);
  assert.ok(sp2.sharedChars >= 128, 'the brief both prompts carry is counted as shared');
  assert.equal(sp2.kind, 'teammate');
  assert.equal(sp2.name, 'm1-zone');
  const reqs = by('req').filter((r) => r.agent === 'a1');
  assert.deepEqual(reqs.map((r) => r.reqIndex), [0, 1, 2]);
  assert.equal(reqs[0].kind, 'subagent-oneshot');
  assert.equal(reqs[0].effort, 'medium', 'effort as sent');
  assert.equal(reqs[0].profile, 'standard');
  assert.equal(reqs[1].gapMs, 2000);
  assert.equal(reqs[1].miss, false);
  assert.equal(reqs[0].ttl, '1h');
  assert.deepEqual(reqs[0].cell, { family: 'haiku', class: 'r10', kind: 'subagent-oneshot', effort: 'medium', ctxBand: '0-50k', reqBand: '0-10' });
  const mainReq = by('req').find((r) => r.agent === null);
  assert.equal(mainReq.kind, 'main-headless', 'the main loop kind comes from session.start');
  assert.deepEqual(by('limits')[0].rate, [{ kind: 'five_hour', pct: 12.5 }]);
  assert.equal(by('end')[0].dropped, 0);
  assert.equal(by('end')[0].records, 8);
});

test('the request path does not wait for telemetry: next gets the identical event, chunks and result come back by identity while a write is still pending', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let now = 1_000_000;
  mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: ENV });
  const realWrite = f.$.fs.write;
  let pending = 0;
  f.$.fs.write = async (p, text) => {
    if (String(p).startsWith('/data/telemetry/')) {
      pending++;
      await gate;
      pending--;
    }
    return realWrite(p, text);
  };
  await runStart(hooks, f.$);
  const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'high', messageCount: 3 });
  const r = await runStep(hooks, f.$, e, { usage: usage(0, 100) });
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0], e, 'identical event');
  assert.equal(r.returned, r.result, 'identical result');
  assert.deepEqual(r.yielded.map((c, i) => c === r.chunks[i]), [true, true]);
  assert.equal(pending, 1, 'the request returned while its record was still being written');
  // A second request while the first write hangs: one write in flight, the record waits in memory.
  const e2 = Object.freeze({ ...e, index: 1 });
  assert.equal((await runStep(hooks, f.$, e2, { usage: usage(100, 10) })).sent[0], e2);
  assert.equal(pending, 1, 'no second write while one is in flight');
  release();
  await mod.flushTelemetryForTest(f.$);
  assert.equal(records(f.written).filter((x) => x.t === 'req').length, 2, 'both records land once the write goes through');
});

test('what is kept: profile off keeps records (named off: the untreated baseline); disable, telemetry.enabled false, perRequest false and no data folder keep none', async () => {
  const off = await session({ files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'off' }) } });
  await mod.flushTelemetryForTest(off.$);
  const offReqs = records(off.written).filter((r) => r.t === 'req');
  assert.equal(offReqs.length, 4);
  assert.ok(offReqs.every((r) => r.profile === 'off'));
  for (const [label, opts] of [
    ['USAGE_SAVER_DISABLE=1', { env: { ...ENV, USAGE_SAVER_DISABLE: '1' } }],
    ['telemetry.enabled false', { files: { '/data/config.json': JSON.stringify({ version: 2, telemetry: { enabled: false } }) } }],
    ['telemetry.perRequest false', { files: { '/data/config.json': JSON.stringify({ version: 2, telemetry: { perRequest: false } }) } }],
    ['disabled in config.json', { files: { '/data/config.json': JSON.stringify({ version: 2, disabled: true }) } }],
    ['no data folder', { env: { HOME: '/hm/u' } }],
  ]) {
    const s = await session(opts);
    await end(s.hooks, s.$, { reason: 'other', sessionId: 'sess-1' });
    await mod.flushTelemetryForTest(s.$);
    assert.deepEqual(Object.keys(s.written).filter((k) => k.includes('/telemetry/')), [], label);
    for (const { e, r } of s.out) assert.equal(r.sent[0], e, `${label}: request by identity`);
  }
});

test('session.end: the records still held are written within the bound; after /clear the next record looks the session id up again', async () => {
  const s = await session({ steps: 1 });
  const before = mod.telemetryStateForTest().sink.records;
  const r = await end(s.hooks, s.$, { reason: 'clear', sessionId: 'sess-1' });
  assert.deepEqual(r, { sessionId: 'sess-1' }, 'the result of next, unchanged');
  const sink = mod.telemetryStateForTest().sink;
  assert.equal(sink.records, before + 1);
  assert.equal(sink.unwritten, 0, 'written before next was called');
  // A session.end with no budget left writes nothing more and still calls next.
  let called = 0;
  const next = async (x) => (called++, { sessionId: x.sessionId });
  next.budget = { remainingMs: 100 };
  await s.hooks['session.end'](s.$, { reason: 'other', sessionId: 'sess-1' }, next);
  assert.equal(called, 1);
});

test('session.measure and session.end pass their events through unchanged', async () => {
  const s = await session({ steps: 0 });
  const e = Object.freeze({ rateLimits: [], context: {}, changed: ['context'] });
  const sent = [];
  const res = { changed: ['context'] };
  const out = await s.hooks['session.measure'](s.$, e, async (x) => (sent.push(x), res));
  assert.equal(sent[0], e);
  assert.equal(out, res);
  const e2 = Object.freeze({ reason: 'other', sessionId: 'sess-1' });
  const sent2 = [];
  const res2 = { sessionId: 'sess-1' };
  assert.equal(await s.hooks['session.end'](s.$, e2, async (x) => (sent2.push(x), res2)), res2);
  assert.equal(sent2[0], e2);
});

test('/usage-saver:stats is served by the mod: no shell, arguments verbatim on stdin, this session as the default; other commands pass by identity', async () => {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const runs = [];
  f.$.process.run = async (argv, init) => (runs.push({ argv, init }), { stdout: 'usage-saver stats v2 · session sess-1\n', stderr: '', exitCode: 0 });
  const attacks = ['--by-cell', '--since 7d $(touch /tmp/pwned) `id`', 'x\nUSAGE_SAVER_ARGS\necho PWNED', "--session ';rm -rf ~'"];
  for (const args of attacks) {
    let nextCalled = 0;
    const r = await hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:stats', args }), async () => (nextCalled++, { text: 'markdown ran' }));
    assert.equal(nextCalled, 0, 'the markdown fallback never runs');
    assert.equal(r.isTextDisplayOnly, true);
    assert.equal(r.exitCode, 0);
    assert.match(r.text, /stats v2/);
    const last = runs.at(-1);
    assert.deepEqual(last.argv, ['node', '/plugin/scripts/stats.mjs', '--plugin-data', '/pdata', '--current-session', 'sess-1', '--args-stdin']);
    assert.equal(last.init.stdin, args, 'stdin byte-identical');
    assert.ok(last.init.timeoutMs >= 20000);
  }
  // A failing run answers with the reason and logs it; it never falls back to a shell.
  f.$.process.run = async () => {
    throw new Error('spawn failed');
  };
  const bad = await hooks['command.run'](f.$, { command: 'usage-saver:stats', args: '' }, async () => ({ text: 'markdown ran' }));
  assert.equal(bad.exitCode, 1);
  assert.match(bad.text, /could not run \(spawn failed\)\. Nothing ran through a shell/);
  // Other commands: next(e) with the identical event.
  const other = Object.freeze({ command: 'help', args: '' });
  const seen = [];
  const res = { text: 'x' };
  assert.equal(await hooks['command.run'](f.$, other, async (x) => (seen.push(x), res)), res);
  assert.equal(seen[0], other);
});

test('stats over the mod\'s own records: a session whose transcript is gone is reported from its records', async () => {
  const s = await session();
  await end(s.hooks, s.$, { reason: 'other', sessionId: 'sess-1' });
  await mod.flushTelemetryForTest(s.$);
  const base = tmpDir('b5-records');
  try {
    const data = path.join(base, 'data');
    for (const [k, v] of Object.entries(s.written)) {
      if (!k.startsWith('/data/telemetry/')) continue;
      const p = path.join(data, k.slice('/data/'.length));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, v);
    }
    const env = { CLAUDE_CONFIG_DIR: path.join(base, 'cfg'), USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' };
    const rep = await stats.buildReport({ session: 'sess-1', data }, env);
    assert.equal(rep.error, undefined, rep.error);
    assert.deepEqual(rep.source, { 'sess-1': 'records' });
    assert.equal(rep.totals.requests, 4);
    assert.ok(rep.notes.some((n) => /transcript of sess-1 not found/.test(n)));
    assert.ok(rep.notes.some((n) => /thinking tokens unknown for 4 request/.test(n)));
    assert.equal(rep.g7.spawnPrompts.spawns, 2);
    assert.ok(rep.g7.spawnPrompts.sharedChars >= 128);
    const a1 = rep.agents.find((a) => a.agent === 'a1');
    assert.equal(a1.kind, 'subagent-oneshot');
    assert.equal(a1.effort, 'medium');
    assert.ok(rep.byCell.some((c) => c.kind === 'subagent-oneshot' && c.family === 'haiku'));
    assert.match(stats.formatReport(rep), /session sess-1 \(records\)/);
  } finally {
    rm(base);
  }
});
