// telemetry-chaos: telemetry never slows or breaks a request. Disk full, an unwritable folder, a write
// that hangs, huge and malformed inputs, the new hooks (session.measure, session.end) on a broken engine, the
// hook-side records on failing I/O, and stats over corrupt record files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import * as t from '../lib/telemetry.mjs';
import * as h from '../lib/handlers.mjs';
import * as stats from '../scripts/stats.mjs';
import { ROOT, tmpDir, rm, hookInput, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStep, runSpawn, runStart, breakMethod, modLines, MOD_METHODS, MODES, CLOCK_SCALE } from './mod-fake.mjs';

const ENV = { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' };
const u = (cr, cw) => ({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, model: 'claude-haiku-5-5' });
const step = (i, extra = {}) => Object.freeze({ turnId: 't', index: i, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 + i, agentId: 'a1', ...extra });
const isTel = (p) => String(p).startsWith('/data/telemetry/');

function checkStep(r, e) {
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0], e);
  assert.equal(r.returned, r.result);
  assert.deepEqual(r.yielded.map((c, i) => c === r.chunks[i]), r.chunks.map(() => true));
}

for (const [label, code] of [
  ['disk full (ENOSPC)', 'ENOSPC'],
  ['unwritable folder (EACCES)', 'EACCES'],
]) {
  test(`chaos: ${label} on the telemetry folder: requests by identity; first failure logged, the writer trips after ${t.LIMITS.writeFailuresTrip} and drops what follows (counted)`, async () => {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: ENV });
    const real = f.$.fs.write;
    let attempts = 0;
    f.$.fs.write = async (p, text) => {
      if (isTel(p)) {
        attempts++;
        throw Object.assign(new Error(`${code}: no space or no access, write '${p}'`), { code });
      }
      return real(p, text);
    };
    await runStart(hooks, f.$);
    for (let i = 0; i < 8; i++) {
      const e = step(i);
      checkStep(await runStep(hooks, f.$, e, { usage: u(i * 10, 5) }), e);
      await mod.flushTelemetryForTest(f.$);
    }
    const sink = mod.telemetryStateForTest().sink;
    assert.equal(sink.tripped, true);
    assert.equal(attempts, t.LIMITS.writeFailuresTrip, 'no write after the trip');
    assert.ok(sink.dropped >= 8 - t.LIMITS.writeFailuresTrip, 'records after the trip are dropped and counted');
    const lines = modLines(st, f.written);
    const errs = lines.filter((x) => x.component === 'error');
    assert.equal(errs.filter((x) => x.action === 'telemetry.write').length, 1, 'the first failure is logged once');
    assert.equal(errs.filter((x) => x.action === 'telemetry').length, 1, 'the trip is an error event');
    assert.equal(lines.filter((x) => x.component === 'telemetry' && x.action === 'tripped').length, 1);
    // B5 review F6: the code only, never a message or a stack (they can name a path).
    const tripErr = errs.find((x) => x.action === 'telemetry');
    assert.equal(tripErr.code, code);
    assert.equal(tripErr.message, undefined);
    assert.equal(lines.find((x) => x.component === 'telemetry' && x.action === 'tripped').reason, code);
    for (const x of errs.filter((y) => /^telemetry/.test(y.action))) assert.equal(x.message, undefined);
  });
}

test('chaos: a telemetry write that hangs is bounded (writeMs): counted as a failure, the request never waits, one write in flight', async () => {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV });
  const real = f.$.fs.write;
  let started = 0;
  f.$.fs.write = (p, text) => (isTel(p) ? (started++, new Promise(() => {})) : real(p, text));
  await runStart(hooks, f.$);
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) {
    const e = step(i);
    checkStep(await runStep(hooks, f.$, e, { usage: u(0, 1) }), e);
  }
  assert.ok(Date.now() - t0 < 1000, 'three requests while every write hangs');
  await new Promise((r) => setTimeout(r, (t.LIMITS.writeMs / CLOCK_SCALE) * 8 + 50));
  const sink = mod.telemetryStateForTest().sink;
  assert.ok(sink.failedWrites >= 1, 'the hung write timed out and counted');
  assert.ok(started <= sink.failedWrites + 1, 'never more than one write in flight');
});

test('chaos: huge and malformed inputs: every record within its bound, the request and the spawn pass by identity, prompt hashing bounded', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV });
  await runStart(hooks, f.$);
  const big = 'Z'.repeat(1_000_000);
  const spawnE = Object.freeze({ tool_use_id: 'tu', subagentType: 'x'.repeat(10000), name: 'n'.repeat(10000), prompt: ('line of a very large prompt that repeats\n').repeat(150000), description: 'd', parentModel: big });
  const t0 = Date.now();
  const s = await runSpawn(hooks, f.$, spawnE, { agentId: 'a'.repeat(5000), model: big });
  assert.equal(s.sent[0], spawnE);
  assert.ok(Date.now() - t0 < 2000, 'a 6 MB prompt is hashed within bounds');
  const e = Object.freeze({ turnId: big, index: 0, model: big, effort: 'medium', messageCount: 1e12, agentId: 'b'.repeat(5000) });
  const toolUses = Array.from({ length: 10000 }, (_, i) => ({ name: `mcp__${'s'.repeat(300)}__${i}`, input: { file_path: big, content: big, command: big } }));
  const weird = { input_tokens: NaN, output_tokens: -5, cache_read_input_tokens: 'lots', cache_creation_input_tokens: 1e300, ephemeral_5m_input_tokens: Infinity, output_tokens_details: { thinking_tokens: 'x' }, model: big };
  const res = { turnId: e.turnId, index: 0, answer: big, toolUses, stopReason: big, usage: weird };
  const sent = [];
  const next = async function* (x) {
    sent.push(x);
    yield { kind: 'text', text: 'a' };
    return res;
  };
  const g = hooks['turn.step'](f.$, e, next);
  let r;
  const t1 = Date.now();
  do r = await g.next();
  while (!r.done);
  assert.equal(sent[0], e);
  assert.equal(r.value, res);
  assert.ok(Date.now() - t1 < 1000, 'a response with 10,000 tool calls of 3 MB each is recorded within bounds');
  await mod.flushTelemetryForTest(f.$);
  const lines = Object.entries(f.written).filter(([k]) => isTel(k)).flatMap(([, v]) => v.split('\n').filter(Boolean));
  assert.ok(lines.length >= 2);
  for (const l of lines) {
    assert.ok(t.byteLength(l) <= t.LIMITS.recordBytes, `line of ${l.length} bytes`);
    assert.equal(l.includes('ZZZZZZZZZZ'), false, 'no argument or text of the response; an id longer than an id is not kept');
    JSON.parse(l);
  }
  void st;
});

for (const hookName of ['session.measure', 'session.end']) {
  test(`chaos-mod ${hookName}: each $ method x ${MODES.join('/')}: next once with the identical event, the result by identity, never a throw`, async () => {
    for (const method of MOD_METHODS) {
      for (const mode of MODES) {
        mod.resetForTest(() => 1_000_000);
        const { hooks } = capture();
        const healthy = fake({ env: ENV });
        await runStart(hooks, healthy.$);
        await runStep(hooks, healthy.$, step(0), { usage: u(0, 1) });
        const $ = breakMethod(healthy.$, method, mode);
        const e = Object.freeze(hookName === 'session.end' ? { reason: 'other', sessionId: 'sess-1' } : { rateLimits: [{ kind: 'five_hour', percentUsed: 5 }], context: {}, changed: ['cost'] });
        const sent = [];
        const res = Object.freeze({ ok: true });
        const t0 = Date.now();
        const out = await hooks[hookName]($, e, async (x) => (sent.push(x), res));
        assert.equal(sent.length, 1, `${method}:${mode}: next once`);
        assert.equal(sent[0], e, `${method}:${mode}: identical event`);
        assert.equal(out, res, `${method}:${mode}: result by identity`);
        assert.ok(Date.now() - t0 < 2000, `${method}:${mode}: within the bound`);
      }
    }
  });
}

test('chaos-hooks: PreCompact and SubagentStop records on failing I/O answer {} and never throw; a data folder that cannot be written still exits 0 with {}', () => {
  const base = tmpDir('b5-chaos-hooks');
  try {
    const data = path.join(base, 'data');
    const inputs = {
      compact: hookInput({ hook_event_name: 'PreCompact', trigger: 'auto', agent_id: 'a1' }),
      'compact-main': hookInput({ hook_event_name: 'PreCompact', trigger: 'manual' }),
      'subagent-stop': hookInput({ hook_event_name: 'SubagentStop', agent_id: 'f1', agent_type: '' }),
    };
    for (const [name, input] of Object.entries(inputs)) {
      const handler = name.startsWith('compact') ? 'compact' : name;
      for (const op of ['mkdirp', 'appendText', 'writeText', 'stat', 'readText', 'readdir']) {
        const ctx = h.makeContext({ dataDir: data, env: { HOME: base }, io: { [op]: () => { throw Object.assign(new Error('ENOSPC: chaos'), { code: 'ENOSPC' }); } } });
        const out = h.runHook(handler, input, ctx);
        // B7: PreCompact may still answer with the summary instructions (plain text) when only the logs fail.
        if (handler === 'compact' && out.compactInstructions !== undefined) assert.ok(typeof out.compactInstructions === 'string' && Object.keys(out).length === 1, `${name} ${op}`);
        else assert.deepEqual(out, {}, `${name} ${op}`);
      }
    }
    fs.mkdirSync(data, { recursive: true });
    fs.chmodSync(data, 0o500);
    for (const [name, input] of Object.entries(inputs)) {
      const handler = name.startsWith('compact') ? 'compact' : name;
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), handler], { input: JSON.stringify(input), encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data }) });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      // PreCompact prints no JSON (its stdout joins the summary instructions): the instructions or nothing.
      if (handler === 'compact') assert.ok(r.stdout === '' || r.stdout.startsWith('Summary format from'), r.stdout.slice(0, 60));
      else assert.equal(r.stdout.trim(), '{}');
    }
    fs.chmodSync(data, 0o700);
  } finally {
    try {
      fs.chmodSync(path.join(base, 'data'), 0o700);
    } catch (e) {
      // gone
    }
    rm(base);
  }
});

test('chaos-stats: corrupt record files (garbage, binary, a 3 MB line, wrong types) and events do not stop the report', async () => {
  const base = tmpDir('b5-chaos-stats');
  try {
    const data = path.join(base, 'data');
    const dir = path.join(data, 'telemetry', 'sess-x');
    fs.mkdirSync(dir, { recursive: true });
    const good = JSON.stringify({ t: 'req', v: 1, ts: '2026-11-23T10:00:00Z', start: Date.parse('2026-11-23T10:00:00Z'), session: 'sess-x', agent: null, model: 'claude-haiku-5-5', in: 1, cr: 2, cw: 3, out: 4, think: null, uses: [] });
    fs.writeFileSync(path.join(dir, 'L-0.jsonl'), ['not json', '\u0000\u0001\u0002', 'x'.repeat(3_000_000), JSON.stringify({ t: 'req', session: 'sess-x', in: 'many', uses: 'nope', start: 'later' }), JSON.stringify([1, 2]), 'null', good].join('\n'));
    fs.writeFileSync(path.join(dir, 'L-1.jsonl'), Buffer.from([0xff, 0xfe, 0x00, 0x10]));
    fs.writeFileSync(path.join(data, 'events.jsonl'), ['{', JSON.stringify({ session: 'sess-x', component: 'spill', action: 'spill', savedChars: 'lots', file: 7 }), JSON.stringify({ session: 'sess-x', component: 'rules', action: 'injected', level: 'lite', tokensEst: 'x', cell: 'bad' })].join('\n'));
    const env = { CLAUDE_CONFIG_DIR: path.join(base, 'cfg'), USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '' };
    const rep = await stats.buildReport({ session: 'sess-x', data }, env);
    assert.equal(rep.error, undefined, rep.error);
    assert.equal(rep.totals.requests, 2);
    assert.ok(Number.isFinite(rep.totals.in));
    assert.ok(stats.formatReport(rep, { byAgent: true, byCell: true, byModel: true, levers: true }).length > 0);
    assert.ok(stats.formatReport(rep).length > 0);
  } finally {
    rm(base);
  }
});
