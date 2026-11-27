// B8 `stream` and `reload` suites (PLAN §9 R3). stream: turn.step passes the response chunk by chunk,
// unchanged and in order, also when the telemetry code throws; an engine stream that fails mid-way fails
// as the engine's own (never swallowed, never retried); a consumer that stops early stops cleanly.
// reload: a reload in the middle of an agent's life changes no tool.offer answer and no listing byte for
// it, keeps the breakers and verdicts (files), and runs no verify-on-first-use check twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as profile from '../scripts/profile.mjs';
import { fake, capture, runStart, runSpawn, runStep } from './mod-fake.mjs';

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const step = (o = {}) => Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, ...o });

async function drive(hooks, $, e, next, stopAfter = Infinity) {
  const g = hooks['turn.step']($, e, next);
  const got = [];
  for (;;) {
    if (got.length >= stopAfter) {
      await g.return(undefined);
      return { got, stopped: true };
    }
    const r = await g.next();
    if (r.done) return { got, value: r.value };
    got.push(r.value);
  }
}

test('stream: 1,000 chunks pass by identity and in order; the result by identity; with telemetry throwing (usage getters that throw, writes that throw) the stream is the same', async () => {
  for (const broken of [false, true]) {
    mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { HOME: '/h', USAGE_SAVER_DATA_DIR: '/data' } });
    if (broken) f.$.fs.write = async () => {
      throw new Error('EIO');
    };
    await runStart(hooks, f.$);
    const chunks = Array.from({ length: 1000 }, (_, i) => Object.freeze({ kind: 'text', text: String(i) }));
    const usage = broken ? new Proxy({}, { get: () => { throw new Error('usage getter throws'); } }) : { input_tokens: 5, output_tokens: 7 };
    const result = { turnId: 't', index: 0, answer: '', toolUses: [], stopReason: 'end_turn', usage };
    const e = step();
    let sent = 0;
    const r = await drive(hooks, f.$, e, async function* (x) {
      sent++;
      assert.equal(x, e, 'the identical request');
      for (const c of chunks) yield c;
      return result;
    });
    assert.equal(sent, 1);
    assert.equal(r.got.length, 1000);
    assert.ok(r.got.every((c, i) => c === chunks[i]), 'chunk by chunk, by identity, in order');
    assert.equal(r.value, result, 'the result by identity');
  }
});

test('stream: an engine stream that fails mid-way fails as the engine\'s own (the error passes, next once, chunks before it delivered); a consumer that stops early stops the engine stream', async () => {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { HOME: '/h', USAGE_SAVER_DATA_DIR: '/data' } });
  await runStart(hooks, f.$);
  const boom = new Error('stream broke');
  let calls = 0;
  const g = hooks['turn.step'](f.$, step(), async function* () {
    calls++;
    yield { kind: 'text', text: 'a' };
    throw boom;
  });
  assert.equal((await g.next()).value.text, 'a');
  await assert.rejects(g.next(), (err) => err === boom);
  assert.equal(calls, 1, 'never retried');
  let finished = false;
  const r = await drive(hooks, f.$, step({ index: 1 }), async function* () {
    try {
      for (let i = 0; i < 100; i++) yield { kind: 'text', text: String(i) };
      return { stopReason: 'end_turn', usage: null };
    } finally {
      finished = true;
    }
  }, 3);
  assert.equal(r.stopped, true);
  assert.equal(r.got.length, 3);
  assert.equal(finished, true, 'the engine stream was closed');
  // No response (usage null, stopReason null): returned by identity, no verdict recorded (cannot tell).
  const none = { turnId: 't', index: 2, answer: '', toolUses: [], stopReason: null, usage: null };
  const out = await drive(hooks, f.$, step({ index: 2 }), async function* () {
    return none;
  });
  assert.equal(out.value, none);
  assert.equal(Object.keys(f.written).some((k) => k.includes('telemetry.not-effective')), false);
});

test('reload mid-agent: the tool.offer answers and the listing bytes stay the same for a running agent; breakers and verdicts survive (files); no check runs twice', async () => {
  const files = { '/data/config.json': profile.applyChange(null, 'strong') };
  const LISTING = ['The following skills are available for use with the Skill tool:', '', `- alpha: ${'a'.repeat(300)}`, `- beta: ${'b'.repeat(300)}`, ''].join('\n');
  const TOOLS = ['Agent', 'Skill', 'EnterWorktree', 'Read', 'Bash', 'ToolSearch', 'SendMessage'];
  const answers = async (hooks, $) => {
    const out = {};
    for (const t of TOOLS) out[t] = (await hooks['tool.offer']($, Object.freeze({ tool: t, provider: ENGINE, agentId: 'ag1', subagentType: 'general-purpose' }), async () => ({ isOffered: true }))).isOffered;
    out.listing = (await hooks['prompt.attachment']($, Object.freeze({ type: 'skill_listing', text: LISTING, agentId: 'ag1' }), async () => ({ text: LISTING }))).text;
    return out;
  };
  mod.resetForTest(() => 1_000_000);
  let c = capture();
  const f = fake({ env: { HOME: '/h', USAGE_SAVER_DATA_DIR: '/data' }, files });
  f.$.session = { ...f.$.session, version: async () => ({ version: '2.1.331', base: '2.1.331' }) };
  await runStart(c.hooks, f.$);
  // B6 review F2: the first render tells which tools the engine keeps in front.
  for (const tool of ['Agent', 'Skill', 'EnterWorktree', 'Read', 'Bash', 'ToolSearch', 'SendMessage']) await c.hooks['tool.describe'](f.$, Object.freeze({ tool, description: 'x'.repeat(300), provider: ENGINE, ...(tool === 'EnterWorktree' ? { isDeferred: true } : {}) }), async () => (tool === 'EnterWorktree' ? { description: 'x', isDeferred: true } : { description: 'x' }));
  await runSpawn(c.hooks, f.$, Object.freeze({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  const before = await answers(c.hooks, f.$);
  assert.equal(before.Skill, false, 'not vacuous: STRONG removed Skill');
  await runStep(c.hooks, f.$, step({ agentId: 'ag1' }));
  await new Promise((r) => setTimeout(r, 30));
  const verifiedWrites = Object.keys(f.written).filter((k) => k.endsWith('.verified.json')).sort();
  assert.ok(verifiedWrites.includes('/data/compat/2.1.331/tool-remove.verified.json'));
  // A breaker of another component in this session, then the reload (fresh module state, same files).
  f.written['/data/state/sess-1/breaker/read/tripped.json'] = JSON.stringify({ v: 1, component: 'read', session: 'sess-1', atMs: 1_000_000, untilMs: 1_000_000 + 3600_000, errors: 3, reason: 'EACCES' });
  mod.resetForTest(() => 1_000_500);
  c = capture();
  await runStart(c.hooks, f.$);
  const after = await answers(c.hooks, f.$);
  assert.deepEqual(after, before, 'identical answers and listing bytes after the reload');
  // The read breaker is seen by the new load: a Read is not shaped.
  f.written['/w/GUIDE.md'] = 'x\n'.repeat(1000) + '# a\n';
  const n0 = Object.keys(f.written).filter((k) => k.endsWith('.verified.json')).length;
  await runStep(c.hooks, f.$, step({ agentId: 'ag1', index: 1 }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(Object.keys(f.written).filter((k) => k.endsWith('.verified.json')).length, n0, 'no verified record written twice');
  const sent = [];
  await c.hooks['tool.call'](f.$, Object.freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }), Object.assign(async (x) => (sent.push(x), { ref: 1 }), { origin: ENGINE }));
  assert.equal(sent[0].limit, undefined, 'the breaker of this session holds after the reload');
});
