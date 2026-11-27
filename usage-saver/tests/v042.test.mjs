// 0.4.2: Mythos 5.2 and Opus 4.8 join the stub model gate (the probe runs of this project: Mythos effort max on 2.1.332;
// the probe runs of this project: Opus 4.8 xhigh on 2.1.332; each: stub at auto compaction interactive / headless / one-shot
// subagent, cold cut, re-stub at -p --resume, effort and thinking identical). One gate serves the stub answer, the cold
// cut and both re-stub arms; a model nobody probed (Opus 4.7, an older Mythos) still keeps the native summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import { normalizeModelId } from '../lib/policy.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, modLines, apiFor } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const STUB_CFG = JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } });
const STRONG = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 } });
const MYTHOS = 'claude-mythos-5-2';
const OPUS48 = 'claude-opus-4-8';
const NEW_MODELS = [MYTHOS, OPUS48];
const H = 3600000;

function history(n = 30, size = 30000, tool = 'Bash') {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool, input: tool === 'Read' ? { file_path: `/w/f${i}.py` } : { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}
const stubbedCount = (msgs, out) => out.filter((m, i) => m !== msgs[i]).length;
const compEv = (st, f) => modLines(st, f.written).filter((x) => x.component === 'compaction');

async function setup({ model = MYTHOS, interactive = true, cfg = STUB_CFG, now = () => 1_000_000, files = {}, ...fakeOpts } = {}) {
  const st = mod.resetForTest(now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { '/data/config.json': cfg, ...files }, model, ...fakeOpts });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: interactive ? 'terminal' : null, isInteractive: interactive }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model, effort: 'max', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 1000 } });
  return { st, hooks, f };
}
async function compactWith(hooks, $, e) {
  const sent = [];
  apiFor($, e);
  const returned = await hooks['session.compact']($, e, async (x) => (sent.push(x), { messages: [], tokensBefore: 1, tokensAfter: 1 }));
  return { sent, returned };
}

test('0.4.2 gate: Mythos 5.2 and Opus 4.8 join Haiku 5.5, Sonnet 5.5, Opus 5.5 and Fable 5.2; Opus 4.7, older Mythos and look-alikes stay out', () => {
  for (const m of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', MYTHOS, OPUS48]) assert.ok(mod.STUB_MODELS.test(m), m);
  for (const m of ['claude-opus-4-7', 'claude-opus-4-8-x', 'claude-opus-4', 'claude-mythos-5-1', 'claude-mythos-5', 'claude-fable-5', 'claude-mythos-5-2-preview', 'xclaude-mythos-5-2', '']) assert.equal(mod.STUB_MODELS.test(m), false, m);
  // The gate sees normalised ids: the [1m] suffix and a dated or provider form of Mythos 5.2 pass.
  for (const m of ['claude-mythos-5-2[1m]', 'claude-mythos-5-2-20261101', 'anthropic.claude-mythos-5-2-v1:0', 'claude-opus-4-8[1m]', 'us.anthropic.claude-opus-4-8-v1:0']) assert.ok(mod.STUB_MODELS.test(normalizeModelId(m)), m);
  // The source has exactly one gate, used by the stub answer, the cold cut and the subagent re-stub arm.
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.equal((src.match(/STUB_MODELS = /g) || []).length, 1);
  // 0.4.5 OP1(a): the gate is one function (STUB_MODELS + compaction.stubModelsExtra), used at the same three places.
  assert.equal((src.match(/STUB_MODELS\.test\(/g) || []).length, 1);
  // 0.5.0 WP5 round 5: the three uses ask `stubGateOf` (the same ids plus the card's verdict); `stubModelOk` stays as the export.
  assert.equal((src.match(/stubModelOk\(/g) || []).length, 1, 'its definition');
  assert.equal((src.match(/stubGateOf\(/g) || []).length, 4, 'the card-reading gate: its definition and the three uses');
});

test('0.4.2: an automatic compaction on Mythos 5.2 and on Opus 4.8 is answered with stubs (interactive main, headless main, one-shot subagent); Opus 4.7 keeps the native summary', async () => {
  for (const model of NEW_MODELS) for (const interactive of [true, false]) {
    const { st, hooks, f } = await setup({ model, interactive });
    const msgs = history();
    const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
    assert.equal(r.sent.length, 0, `${model}: no native summary (interactive ${interactive})`);
    assert.ok(stubbedCount(msgs, r.returned.messages) > 0);
    const ev = compEv(st, f).find((x) => x.action === 'stub');
    assert.ok(ev && ev.freedShare >= 0.35, JSON.stringify(compEv(st, f).map((x) => [x.action, x.reason])));
  }
  for (const model of NEW_MODELS) {
    // 0.5.0 WP3 D11 (setup moved): no window of its own now (STANDARD sets none), so the agent's model window comes from $.agent.list().
    const { st, hooks, f } = await setup({ model, interactive: false, agents: [{ id: 'ma', contextWindowSize: 1000000 }] });
    await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'ma', model });
    await runStep(hooks, f.$, Object.freeze({ turnId: 'a', index: 0, agentId: 'ma', model, effort: 'xhigh', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 20000, cache_creation_input_tokens: 2000 } });
    const msgs = history();
    const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', agentId: 'ma', messages: msgs }));
    assert.equal(r.sent.length, 0, `${model} one-shot subagent: no native summary`);
    assert.ok(stubbedCount(msgs, r.returned.messages) > 0);
    assert.ok(compEv(st, f).some((x) => x.action === 'stub'));
  }
  {
    const { st, hooks, f } = await setup({ model: 'claude-opus-4-7' });
    const e = Object.freeze({ trigger: 'auto', messages: history() });
    const r = await compactWith(hooks, f.$, e);
    assert.equal(r.sent[0], e, 'Opus 4.7: the identical event goes to the native summary');
    assert.equal(compEv(st, f).at(-1).reason, 'model-not-probed');
  }
});

test('0.4.2: the cold cut arms on Mythos 5.2 and on Opus 4.8 (STRONG, interactive main, cache lapsed); the effort the turn carried is untouched', async () => {
  for (const model of NEW_MODELS) {
    let now = 1_000_000;
    const { st, hooks, f } = await setup({ model, cfg: STRONG, now: () => now, manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }] });
    const windows = () => f.sets.filter(([n]) => n === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').map(([, v]) => v);
    const own = windows()[0];
    const e = Object.freeze({ turnId: 't1', index: 0, model, effort: 'max', messageCount: 5 });
    const sent = [];
    const g = hooks['turn.step'](f.$, e, async function* (x) {
      sent.push(x);
      return { stopReason: 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: 128990, cache_creation_input_tokens: 1000, ephemeral_5m_input_tokens: 1000, output_tokens: 5 }, toolUses: [] };
    });
    let x;
    do x = await g.next();
    while (!x.done);
    assert.equal(sent[0], e, 'turn.step passes the identical request (effort max as sent)');
    now += 2 * H;
    const got = [];
    await hooks['prompt.submit'](f.$, Object.freeze({ text: 'continue' }), async (p) => (got.push(p), { text: p.text }));
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(windows(), [own, '100000'], 'lowered for the check');
    assert.equal(mod.coldStateForTest().pending.loop, 'main');
    const msgs = history(30, 30000, 'Read');
    const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
    assert.equal(r.sent.length, 0, 'never a native summary');
    assert.ok(stubbedCount(msgs, r.returned.messages) > 0);
    assert.equal(windows().at(-1), own, 'the plugin\'s window is back');
    assert.ok(compEv(st, f).some((y) => y.action === 'cold-stub'), model);
  }
});

test('0.4.2: a headless resume of a stubbed Mythos 5.2 or Opus 4.8 session arms the re-stub at its first check and answers with the recorded stubs', async () => {
  for (const model of NEW_MODELS) {
    // Generation 1 in an earlier process.
    const first = await setup({ model, interactive: false });
    const msgs = history();
    await compactWith(first.hooks, first.f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
    const rec = JSON.parse(first.f.written['/data/state/sess-1/main/stub-compact.json']);
    rec.pid = '9999';
    const seeded = { '/data/state/sess-1/main/stub-compact.json': JSON.stringify(rec) };
    for (const [k, v] of Object.entries(first.f.written)) if (k.startsWith('/proj/')) seeded[k] = v;
    // The resumed process.
    const st = mod.resetForTest(() => 2_000_000);
    const { hooks } = capture();
    const f = fake({ env: ENV, files: { '/data/config.json': STUB_CFG, ...seeded }, model });
    await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: null, isInteractive: false }));
    assert.deepEqual(modLines(st, f.written).filter((x) => x.action === 'restub-at-resume').map((x) => [x.result, x.ids]), [['armed-first-check', rec.ids.length]]);
    const round = Object.freeze(msgs.slice(0, -1));
    const a = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: round }));
    assert.equal(a.sent.length, 0, 'no native summary');
    assert.ok(stubbedCount(round, a.returned.messages) > 0);
    assert.equal(compEv(st, f).filter((x) => x.action === 'restub').length, 1, model);
  }
});

test('0.4.2: shipped texts no longer say Mythos keeps the native summary; the version (0.4.2 or later) is the same in plugin.json and the mod', () => {
  const files = ['scripts/doctor.mjs', 'config/examples/max-measured.overlay.json', 'hooks/mod.mjs'];
  for (const rel of files) {
    const t = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(t, /Mythos (keeps|stays native|stays on the native)|until a stub probe|Mythos included: not run|Mythos — нативн|Mythos остаётся/, rel);
  }
  const overlay = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json'), 'utf8'));
  for (const id of ['stub-auto', 'cold-cut-main']) {
    const r = overlay.rules.find((x) => x.id === id);
    assert.ok(r && NEW_MODELS.every((m) => r.when.model.includes(m)) && !r.when.model.includes('claude-opus-4-7'), id);
    assert.doesNotMatch(r.basis, /until probed/i, id);
  }
  const pj = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  // 0.4.3: tests/v043.test.mjs pins the version; here it only has to be 0.4.2 or later.
  assert.match(pj.version, /^0\.(4\.([2-9]|\d{2,})|[5-9]\.\d+)$/);
  assert.equal(mod.MOD_VERSION, pj.version);
});
