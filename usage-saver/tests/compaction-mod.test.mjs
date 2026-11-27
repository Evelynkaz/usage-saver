// B7: the mod's session.compact hook through the real hooks with a fake engine: defaults pass the identical
// event and the engine's result; the opt-in stub answer (files first, invariants, acceptance, record,
// telemetry); every fallback to the native summary; precompute; the per-agent window skip; the re-stub at an
// interactive resume; verify on first use (pass, cache fail, 400); chaos on every `$` method.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as compact from '../lib/compact.mjs';
import * as compat from '../lib/compat.mjs';
import { fake, capture, breakMethod, runStep, runStart, runSpawn, modLines, MOD_METHODS, MODES, apiFor, rowsToApi } from './mod-fake.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';
// 0.5.0 (WP3): STANDARD sets no window; the per-agent window test gets the plugin's own from the keep-window example overlay.
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const STUB_CFG = JSON.stringify({ version: 2, compaction: { onAuto: 'stub' }, rules: { packs: { hunter: { enabled: true } } } }); // the POC: marker lines in the stubs are the hunter pack's
const DIR = '/proj/sess-1/tool-results';

function history(n = 30, size = 30000, prefix = 'm') {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_${prefix}${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_${prefix}${i}`, isError: false, text: `result ${i}\nPOC: proof ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}

async function setup({ env = ENV, cfg = STUB_CFG, files = {}, model = 'claude-haiku-5-5', interactive = true, usage = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 }, fakeOpts = {} } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env, files: { ...(cfg ? { '/data/config.json': cfg } : {}), ...files }, model, ...fakeOpts });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: interactive ? 'terminal' : null, isInteractive: interactive }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model, effort: 'medium', messageCount: 3 }), { usage });
  return { st, hooks, f };
}

async function compactWith(hooks, $, e, result = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 })) {
  const sent = [];
  apiFor($, e);
  const returned = await hooks['session.compact']($, e, async (x) => (sent.push(x), result));
  return { sent, returned, result };
}
const events = (st, f) => modLines(st, f.written).filter((x) => x.component === 'compaction');
const flush = () => new Promise((r) => setTimeout(r, 30));

test('defaults (STANDARD, compaction.onAuto native): the identical event goes to next and the engine\'s compaction comes back by identity; nothing written but the log', async () => {
  const { st, hooks, f } = await setup({ cfg: null });
  for (const trigger of ['auto', 'manual', 'precompute', 'plugin']) {
    const e = Object.freeze({ trigger, messages: history() });
    const r = await compactWith(hooks, f.$, e);
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0], e);
    assert.equal(r.returned, r.result);
  }
  assert.equal(Object.keys(f.written).filter((k) => k.startsWith('/proj')).length, 0);
  const ev = events(st, f);
  assert.ok(ev.length >= 3 && ev.every((x) => x.action === 'native'), JSON.stringify(ev.map((x) => x.reason)));
  assert.ok(ev.some((x) => x.reason === 'policy-native'));
});

test('stub opt-in: old large results become stubs naming a file that holds each text byte for byte; every other message is the engine\'s own; the record, the event and the telemetry say what happened', async () => {
  const { st, hooks, f } = await setup();
  const msgs = history();
  const e = Object.freeze({ trigger: 'auto', messages: msgs });
  const r = await compactWith(hooks, f.$, e);
  assert.equal(r.sent.length, 0, 'no native summary');
  const out = r.returned.messages;
  assert.equal(out.length, msgs.length);
  const plan = compact.planStub(msgs, { keepRecent: 10, dir: DIR, markers: ['POC:', 'CONTROL:'] });
  assert.ok(compact.checkStub(msgs, out, plan.stubs, { keepFrom: plan.keepFrom }).ok);
  assert.deepEqual(out.map((m, i) => (m === msgs[i] ? 'same' : 'stub')).filter((x) => x === 'stub').length, plan.stubs.length);
  for (const s of plan.stubs) {
    assert.equal(f.written[s.file], s.original, `${s.file} holds the whole result`);
    assert.ok(out[s.index].toolResults[s.j].text.includes('POC: proof'), 'marker lines kept in the stub');
  }
  const rec = compact.parseStubRecord(f.written['/data/state/sess-1/main/stub-compact.json']);
  assert.equal(rec.generation, 1);
  assert.deepEqual(rec.ids, plan.stubs.map((s) => s.toolUseId));
  assert.equal(rec.dir, DIR);
  const ev = events(st, f).find((x) => x.action === 'stub');
  assert.ok(ev && ev.stubbed === plan.stubs.length && ev.freedShare >= 0.35 && ev.where === 'tool-results' && ev.generation === 1, JSON.stringify(ev));
  await mod.flushTelemetryForTest(f.$);
  const recs = Object.entries(f.written).filter(([k]) => k.includes('/telemetry/')).flatMap(([, v]) => v.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const c = recs.find((x) => x.t === 'compact');
  assert.ok(c && c.action === 'stub' && c.stubbed === plan.stubs.length && typeof c.freedShare === 'number', JSON.stringify(c));
  // A second generation: the earlier stubs are kept byte for byte (the engine hands them back with handles).
  const gen2 = [...out.map((m, i) => (m.handle ? m : { ...m, handle: `g${i}` })), ...history(12, 6000, 'n').slice(1)];
  const r2 = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: gen2 }));
  assert.equal(r2.sent.length, 0);
  for (let i = 0; i < out.length; i++) if (out[i] !== msgs[i]) assert.equal(r2.returned.messages[i], gen2[i], 'an earlier stub is not rebuilt again');
  const rec2 = compact.parseStubRecord(f.written['/data/state/sess-1/main/stub-compact.json']);
  assert.equal(rec2.generation, 2);
  // Every result stubbed so far (generation 1 and 2): a resume brings all their originals back.
  for (const id of rec.ids) assert.ok(rec2.ids.includes(id), `${id} kept in the record`);
  assert.ok(rec2.ids.length > rec.ids.length);
});

// B7 review F6: a last prompt consistent with the history (about 300k of tool results + a 20k prefix).
const BIG_USAGE = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 318000, cache_creation_input_tokens: 500 };

test('verify on first use: the request after a stub that reads its cache verifies the component on this version; one that rewrites most of its prompt trips it (session and version); the next compaction is native', async () => {
  {
    const { hooks, f } = await setup({ usage: BIG_USAGE });
    await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: history() }));
    await runStep(hooks, f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 900 } });
    await flush();
    assert.ok(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'verified')], 'verified on 2.1.330');
  }
  {
    // B7 review F6: between a tenth and a half of the estimated prefix read: no verdict either way.
    const { hooks, f } = await setup({ usage: BIG_USAGE });
    await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: history() }));
    await runStep(hooks, f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 5000, cache_creation_input_tokens: 90000 } });
    await flush();
    assert.equal(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'verified')], undefined);
    assert.equal(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], undefined);
  }
  {
    const { st, hooks, f } = await setup({ usage: BIG_USAGE });
    await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: history() }));
    await runStep(hooks, f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20000 } });
    await flush();
    assert.ok(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], 'tripped on the version');
    const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: history(16, 6000, 'q') }));
    assert.equal(r.sent.length, 1, 'native from now on');
    assert.match(events(st, f).at(-1).reason, /^component-/);
  }
});

test('verify on first use: a request more than 4.5 minutes after the stub answer cannot tell (a lapsed cache is no failure): no verdict', async () => {
  let now = 1_000_000;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { '/data/config.json': STUB_CFG } });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } });
  await compactWith(hooks, f.$, Object.freeze({ trigger: 'manual', messages: history() }));
  now += 300000;
  await runStep(hooks, f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000 } });
  await flush();
  assert.equal(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], undefined);
  assert.equal(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'verified')], undefined);
  void st;
});

test('verify on first use: an invalid-request error on the request after a stub trips the component; the error itself passes on unchanged', async () => {
  const { hooks, f } = await setup();
  await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: history() }));
  const err = Object.assign(new Error('400 invalid_request_error: messages.3.content'), { status: 400 });
  const g = hooks['turn.step'](f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), async function* () {
    yield { kind: 'text', text: 'a' };
    throw err;
  });
  await assert.rejects(async () => {
    for (;;) if ((await g.next()).done) break;
  }, (x) => x === err);
  await flush();
  assert.ok(f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')]);
});

test('fallbacks to the native summary (next with the identical event): too little to free, too big after, nothing large, an unprobed model, a resumable subagent, /compact with instructions, unwritable or unconfirmed files, a hung write, safe mode, profile off, disabled, a broken policy', async () => {
  const cases = [
    ['below-share', { usage: { input_tokens: 900000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, { trigger: 'auto', messages: history() }],
    ['nothing-to-stub', {}, { trigger: 'auto', messages: history(16, 500) }],
    ['too-short', {}, { trigger: 'auto', messages: history(4) }],
    ['model-not-probed', { model: 'claude-opus-4-7' }, { trigger: 'auto', messages: history() }],
    ['instructions-given', {}, { trigger: 'manual', instructions: 'keep the plan', messages: history() }],
    ['trigger-plugin', {}, { trigger: 'plugin', messages: history() }],
    // Safe mode: the constraint holds compaction.onAuto at native (class B off).
    ['policy-native', { env: { ...ENV, USAGE_SAVER_SAFE: '1' } }, { trigger: 'auto', messages: history() }],
    ['blocked', { files: { '/data/policy.json': '{"version":1,"rules":[{"id":"x","when":{},"set":{"effort.level":"low"}}]}' } }, { trigger: 'auto', messages: history() }],
  ];
  for (const [reason, opts, ev] of cases) {
    const { st, hooks, f } = await setup(opts);
    const e = Object.freeze(ev);
    const r = await compactWith(hooks, f.$, e);
    assert.equal(r.sent.length, 1, reason);
    assert.equal(r.sent[0], e, reason);
    assert.equal(r.returned, r.result, reason);
    const last = events(st, f).at(-1);
    assert.equal(last && last.reason, reason, `${reason}: ${JSON.stringify(last)}`);
  }
  for (const env of [{ ...ENV, USAGE_SAVER_PROFILE: 'off' }, { ...ENV, USAGE_SAVER_DISABLE: '1' }]) {
    const { st, hooks, f } = await setup({ env });
    const e = Object.freeze({ trigger: 'auto', messages: history() });
    const r = await compactWith(hooks, f.$, e);
    assert.equal(r.sent[0], e);
    assert.equal(r.returned, r.result);
    assert.equal(events(st, f).length, 0);
  }
  // A resumed (or background) subagent: the policy constraint keeps the native summary (its resume brings the originals back).
  {
    const { st, hooks, f } = await setup();
    await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd', resume: { agentId: 'r1' } }), { agentId: 'r1', model: 'claude-haiku-5-5' });
    await runStep(hooks, f.$, Object.freeze({ turnId: 'r', index: 0, agentId: 'r1', model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }));
    const e = Object.freeze({ trigger: 'auto', agentId: 'r1', messages: history() });
    const r = await compactWith(hooks, f.$, e);
    assert.equal(r.sent[0], e);
    assert.ok(['policy-native', 'resumable-subagent'].includes(events(st, f).at(-1).reason));
  }
  // The cleared texts cannot be written, or a write is not confirmed by its size, or it hangs: never an answer naming a file that does not hold the text.
  for (const [method, mode] of [['fs.write', 'reject'], ['fs.write', 'garbage'], ['fs.stat', 'garbage'], ['fs.write', 'hang']]) {
    const { st, hooks, f } = await setup();
    const $ = breakMethod(f.$, method, mode);
    const e = Object.freeze({ trigger: 'auto', messages: history() });
    const r = await compactWith(hooks, $, e);
    assert.equal(r.sent.length, 1, `${method} ${mode}`);
    assert.equal(r.sent[0], e);
    assert.equal(f.written['/data/state/sess-1/main/stub-compact.json'], undefined, `${method} ${mode}: no record`);
    void st;
  }
});

test('precompute: skipped only where the loop will be stubbed (no summary paid for and thrown away); otherwise it passes', async () => {
  const { st, hooks, f } = await setup();
  const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'precompute', messages: history() }));
  assert.equal(r.sent.length, 0);
  assert.equal(typeof r.returned.skip, 'string');
  assert.equal(Object.keys(f.written).filter((k) => k.startsWith('/proj')).length, 0, 'nothing written at a precompute');
  assert.equal(events(st, f).at(-1).action, 'precompute-skip');
  const small = Object.freeze({ trigger: 'precompute', messages: history(16, 500) });
  const r2 = await compactWith(hooks, f.$, small);
  assert.equal(r2.sent[0], small);
});

test('per-agent window: an auto trigger of a subagent whose cell wants a higher window than the floor this plugin set is answered { skip } while it is clearly below its own firing point; a teammate, the main session, a user-set floor or a large loop pass', async () => {
  // Haiku main (floor 333k set by the plugin); a Fable subagent wants 433k.
  // B7 review F5: the model's window comes from $.agent.list() (contextWindowSize).
  const { st, hooks, f } = await setup({ cfg: null, files: KEEP, interactive: false, fakeOpts: { agents: [{ id: 'fa', contextWindowSize: 1000000 }, { id: 'tm', contextWindowSize: 1000000 }] } });
  assert.equal(f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000');
  await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'fa', model: 'claude-fable-5-2' });
  await runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: 0, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 300000, cache_creation_input_tokens: 2000 } });
  const e = Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history(16, 6000) });
  const r = await compactWith(hooks, f.$, e);
  assert.equal(r.sent.length, 0);
  assert.match(r.returned.skip, /own window \(433000\)/);
  assert.equal(events(st, f).at(-1).action, 'skip');
  // Its next request reads its cache: window-skip verified on this version.
  await runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: 1, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 5 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 302000, cache_creation_input_tokens: 3000 } });
  await flush();
  assert.ok(f.written[compat.verdictPath('/data', '2.1.330', 'window-skip', 'verified')]);
  // Near its own firing point (400k - 20k): the trigger passes.
  await runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: 2, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 7 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 385000, cache_creation_input_tokens: 0 } });
  const near = Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history(16, 6000) });
  assert.equal((await compactWith(hooks, f.$, near)).sent[0], near);
  // A huge history (a prompt too long) passes whatever the last request said.
  await runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: 3, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 9 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 } });
  const huge = Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history(20, 60000) });
  assert.equal((await compactWith(hooks, f.$, huge)).sent[0], huge);
  // The main session (its cell set the floor): passes.
  const main = Object.freeze({ trigger: 'auto', messages: history(16, 6000) });
  assert.equal((await compactWith(hooks, f.$, main)).sent[0], main);
  // A teammate never skips (its wake-time check is the engine's own summary).
  await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'general-purpose', name: 'mate', isTeammate: true, prompt: 'p', description: 'd' }), { agentId: 'tm', model: 'claude-fable-5-2' });
  await runStep(hooks, f.$, Object.freeze({ turnId: 'm', index: 0, agentId: 'tm', model: 'claude-fable-5-2', effort: 'high', messageCount: 3 }));
  const tm = Object.freeze({ trigger: 'auto', agentId: 'tm', messages: history(16, 6000) });
  assert.equal((await compactWith(hooks, f.$, tm)).sent[0], tm);
  // A floor the user set (the plugin left it): never raised.
  const u = await setup({ cfg: null, files: KEEP, interactive: false, env: { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }, fakeOpts: { agents: [{ id: 'fa', contextWindowSize: 1000000 }] } });
  await runSpawn(u.hooks, u.f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'fa', model: 'claude-fable-5-2' });
  await runStep(u.hooks, u.f.$, Object.freeze({ turnId: 'f', index: 0, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 3 }));
  const ue = Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history(16, 6000) });
  assert.equal((await compactWith(u.hooks, u.f.$, ue)).sent[0], ue);
});

// 0.4.0 item 5 (verify P14, D18; build probe i5h): a headless resume (-p --resume / --continue) re-stubs as well, at
// its first automatic check (the engine refuses $.session.compact in a headless session).
test('re-stub at a resume: interactive, before the first request ($.session.compact); headless, at the first automatic check (no $.session.compact call, never deferred); both exactly the recorded stubs (byte-identical); the same process, or no record: nothing; nothing to re-stub: a skip, never a native summary', async () => {
  const msgs = history();
  const first = await setup();
  const r1 = await compactWith(first.hooks, first.f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
  const rec = JSON.parse(first.f.written['/data/state/sess-1/main/stub-compact.json']);
  rec.pid = '9999';
  const seeded = { '/data/state/sess-1/main/stub-compact.json': JSON.stringify(rec) };
  for (const [k, v] of Object.entries(first.f.written)) if (k.startsWith('/proj/')) seeded[k] = v;
  const stubBytes = (out) => out.map((m, i) => (m === msgs[i] ? null : m.toolResults.map((x) => x.text)));
  for (const [label, interactive, files, expectCall] of [['interactive resume', true, seeded, true], ['headless resume', false, seeded, false], ['same process', true, { ...seeded, '/data/state/sess-1/main/stub-compact.json': JSON.stringify({ ...rec, pid: '4242' }) }, false], ['no record', true, {}, false]]) {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    let answer = null;
    const f = fake({ env: ENV, files: { '/data/config.json': STUB_CFG, ...files }, compactImpl: async () => {
      const sent = [];
      answer = await hooks['session.compact'](f.$, apiFor(f.$, Object.freeze({ trigger: 'plugin', messages: msgs })), async (x) => (sent.push(x), { messages: [] }));
      assert.equal(sent.length, 0, 'the re-stub call never reaches core');
      return answer;
    } });
    await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: interactive ? 'terminal' : null, isInteractive: interactive }));
    assert.equal(!!f.calls['session.compact'], expectCall, label);
    if (expectCall) {
      assert.deepEqual(stubBytes(answer.messages), stubBytes(r1.returned.messages), 'the same stub bytes as generation 1');
      assert.ok(modLines(st, f.written).some((x) => x.component === 'compaction' && x.action === 'restub'));
    }
    if (label === 'headless resume') {
      assert.deepEqual(modLines(st, f.written).filter((x) => x.action === 'restub-at-resume').map((x) => [x.result, x.ids]), [['armed-first-check', rec.ids.length]]);
      // The first automatic check: the recorded stubs, at once (the history ends in a tool round: no deferral).
      const round = Object.freeze(msgs.slice(0, -1));
      const a = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: round }));
      assert.equal(a.sent.length, 0, 'no native summary');
      const got = stubBytes(a.returned.messages);
      const want = stubBytes(r1.returned.messages);
      // (the recent-request window still holds: with the reply missing, the newest recorded result stays whole)
      assert.equal(got.filter(Boolean).length, want.filter(Boolean).length - 1);
      got.forEach((x, i) => x && assert.deepEqual(x, want[i], `the same stub bytes as generation 1 at ${i}`));
      assert.equal(modLines(st, f.written).filter((x) => x.component === 'compaction' && x.action === 'restub').length, 1);
      // One attempt: the next check is planned as usual.
      const b = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: round }));
      assert.notEqual(modLines(st, f.written).filter((x) => x.component === 'compaction').at(-1).action, 'restub');
      void b;
    }
  }
  // The request after a re-stub at a resume misses the cache by construction (the resumed process re-writes
  // its prefix): that is no failure of the stub (measured on 2.1.330 and 2.1.331); an invalid request would be.
  {
    const st2 = mod.resetForTest(() => 1_000_000);
    const { hooks: h2 } = capture();
    const f2 = fake({ env: ENV, files: { '/data/config.json': STUB_CFG, ...seeded }, compactImpl: async () => h2['session.compact'](f2.$, apiFor(f2.$, Object.freeze({ trigger: 'plugin', messages: msgs })), async () => assert.fail('never native')) });
    await runStart(h2, f2.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
    await runStep(h2, f2.$, Object.freeze({ turnId: 'r', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), { usage: { input_tokens: 4, output_tokens: 1, cache_read_input_tokens: 9402, cache_creation_input_tokens: 50560 } });
    await flush();
    assert.equal(f2.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], undefined, 'no trip after a resume re-stub');
    assert.equal(f2.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'verified')], undefined, 'nor a pass: cannot tell');
    void st2;
  }
  // A re-stub with none of the recorded results present answers a skip.
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  let answer = null;
  const f = fake({ env: ENV, files: { '/data/config.json': STUB_CFG, ...seeded }, compactImpl: async () => (answer = await hooks['session.compact'](f.$, apiFor(f.$, Object.freeze({ trigger: 'plugin', messages: history(16, 6000, 'other') })), async () => assert.fail('never native'))) });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  assert.equal(typeof answer.skip, 'string');
  void st;
});

test('chaos: session.compact with the stub opted in x every $ method x throw/reject/hang/eacces/garbage: next at most once and with the identical event, else an answer whose every stub names a file holding the text; never a throw', async () => {
  let answered = 0;
  let passed = 0;
  for (const method of MOD_METHODS) {
    for (const mode of MODES) {
      const { hooks, f } = await setup();
      const $ = breakMethod(f.$, method, mode);
      const msgs = history();
      const e = Object.freeze({ trigger: 'auto', messages: msgs });
      const r = await compactWith(hooks, $, e);
      assert.ok(r.sent.length <= 1, `${method} ${mode}`);
      if (r.sent.length === 1) {
        assert.equal(r.sent[0], e);
        assert.equal(r.returned, r.result);
        passed++;
        continue;
      }
      answered++;
      const out = r.returned.messages;
      assert.equal(out.length, msgs.length);
      for (let i = 0; i < out.length; i++) {
        if (out[i] === msgs[i]) continue;
        for (let j = 0; j < out[i].toolResults.length; j++) {
          const t = out[i].toolResults[j].text;
          if (t === msgs[i].toolResults[j].text) continue;
          const file = /the whole text is in (\S+) \(Read it/.exec(t)[1];
          assert.equal(f.written[file], msgs[i].toolResults[j].text, `${method} ${mode}: ${file}`);
        }
      }
    }
  }
  assert.ok(answered > 0 && passed > 0, `${answered} answered, ${passed} passed`);
});

test('static: the compaction hook calls next only as next(e); an answer is built only from planCompaction\'s stub plan or a skip; compact.mjs never names effort, thinking or a model setting', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../hooks/mod.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function onCompaction('), src.indexOf('// session.start of a resume: re-stub'));
  assert.ok(body.length > 1000 && body.length < 20000, 'the section is found');
  assert.deepEqual([...body.matchAll(/next\(([^)]*)\)/g)].map((m) => m[1]), ['e']);
  const lib = fs.readFileSync(new URL('../lib/compact.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(lib, /\beffort\b|\bthinking\b|budget_tokens|\bmodel\b\s*:|reasoning/i);
});
