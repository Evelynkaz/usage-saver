// 0.5.0 WP5 fix round 5: the cold cut and the re-stub arm obey the card's FAILED verdict of the running
// Claude Code version for a listed id (no arm, reason `model-failed-here`, no window lowered); the check word of a card
// verdict is the check that ran; a card that cannot take a verdict never trips the component for every model.
// Fixed clock; the fake's own short flushes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, modLines, apiFor } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const H = 3600000;
const M = 60000;
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const NEW = 'claude-newmodel-1';
const CTX = { now: T0, ccVersion: '2.1.330' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const KEEP_RULES = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8')).rules;
const withKeep = (rules = []) => JSON.stringify({ version: 1, rules: [...KEEP_RULES, ...rules] });
const cardFile = (key) => `/data/models/${mc.cardFileName(key)}`;
const settle = () => new Promise((r) => setTimeout(r, 25));
const usage = (ctx) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000, output_tokens: 5 });
const windowSets = (s) => s.f.sets.filter(([n]) => n === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').map(([, v]) => v);
const coldNot = (s) => modLines(s.st, s.f.written).filter((x) => x.action === 'cold-not-armed').map((x) => x.reason);
let now = T0;

function listedCard({ failed }) {
  let c = mc.emptyCard(NEW, CTX);
  c.class = { value: 'r10', readShare: 0.1, at: T0 };
  c.ccKnows = { window: true, price: true, label: true };
  if (failed) c = mc.setStubVerdict(c, '2.1.330', 'failed', CTX, 'next-request-cache');
  return c;
}
function setup({ files = {}, model, cards = [], ...rest }) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const cardFiles = Object.fromEntries(cards.map((c) => [cardFile(c.key), mc.serializeCard(c)]));
  const f = fake({ env: ENV, files: { ...cardFiles, ...files }, model, manualTimers: true, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], modelLabel: 'New Model', ...rest });
  return { st, hooks, f, model };
}
const start = (s) => runStart(s.hooks, s.f.$, INTERACTIVE);
async function turn(s, { ctx = 130000, agentId } = {}) {
  const ids = agentId ? { agentId } : {};
  await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: `t${now}`, ...ids }), async (x) => ({ turnId: x.turnId }));
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: s.model, effort: 'medium', messageCount: 3, ...ids });
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    return { stopReason: 'end_turn', usage: usage(ctx), toolUses: [] };
  });
  let r;
  do r = await g.next();
  while (!r.done);
  await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: `t${now}`, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false, ...ids }), async () => ({ text: 'OK' }));
  await settle();
}
const submit = async (s) => {
  await s.hooks['prompt.submit'](s.f.$, Object.freeze({ text: 'continue' }), async (x) => ({ text: x.text }));
  await settle();
};

// ---------------------------------------------------------------- F4 / F5 the cold cut

const STRONG_LISTED = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 }, compaction: { stubModelsExtra: [NEW] } });

test('F5 cold cut (STRONG, a LISTED id whose card says failed for this version): not armed, reason model-failed-here, no window lowered; the same id without the verdict is armed', async () => {
  const ok = setup({ model: NEW, files: { '/data/config.json': STRONG_LISTED }, cards: [listedCard({ failed: false })] });
  await start(ok);
  await turn(ok);
  now = T0 + 2 * H;
  await submit(ok);
  assert.ok(windowSets(ok).includes('100000'), `control: a listed id without a verdict is armed: ${JSON.stringify(windowSets(ok))} ${JSON.stringify(coldNot(ok))}`);
  const bad = setup({ model: NEW, files: { '/data/config.json': STRONG_LISTED }, cards: [listedCard({ failed: true })] });
  await start(bad);
  await turn(bad);
  now = T0 + 2 * H;
  await submit(bad);
  assert.ok(!windowSets(bad).includes('100000'), 'the window is not lowered');
  assert.equal(mod.coldStateForTest().pending, null);
  assert.deepEqual(coldNot(bad), ['model-failed-here']);
});

test('F5 cold cut: an id nobody listed (no verdict, no card) still says model-not-probed', async () => {
  const s = setup({ model: NEW, files: { '/data/config.json': STRONG_LISTED.replace(NEW, 'claude-other-9') }, cards: [listedCard({ failed: false })] });
  await start(s);
  await turn(s);
  now = T0 + 2 * H;
  await submit(s);
  assert.ok(!windowSets(s).includes('100000'));
  assert.deepEqual(coldNot(s), ['model-not-probed']);
});

// ---------------------------------------------------------------- F5 the re-stub arm, the card not in memory yet

test('F5 re-stub arm at a resume: a resumed agent on a LISTED id whose card (on disk, not in memory when the gate asks) says failed: not armed, reason model-failed-here, the window stays; without the verdict it is armed', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `toolu_r${i}`);
  const record = JSON.stringify({ v: 1, generation: 1, at: T0, trigger: 'auto', dir: '/data/spill/sess-1/compact', rulesKept: false, ids, count: ids.length, pid: '999' });
  const stubCell = withKeep([{ id: 'stub-agents', when: { kind: ['subagent-oneshot'] }, set: { 'compaction.onAuto': 'stub' } }]);
  const run = async (failed) => {
    const s = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5', cards: [listedCard({ failed })], files: { '/data/policy.json': stubCell, '/data/config.json': JSON.stringify({ version: 2, compaction: { stubModelsExtra: [NEW] } }), '/data/state/sess-1/b1/stub-compact.json': record } });
    await start(s);
    await turn(s, { ctx: 60000 });
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_b', subagentType: 'general-purpose', prompt: 'build it', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'b1', model: NEW });
    s.model = NEW;
    await turn(s, { ctx: 140000, agentId: 'b1' });
    s.model = 'claude-haiku-5-5';
    now = T0 + 10 * M;
    // the card is not in memory when the gate asks: it has to read the file (bounded) before it answers
    s.st.cards.delete(NEW);
    s.st.cardMeta.tried.delete(NEW);
    const before = windowSets(s).length;
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_c', subagentType: 'general-purpose', prompt: 'more', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false, resume: { agentId: 'b1' } }), { agentId: 'b1', model: NEW });
    await settle();
    return { s, armed: windowSets(s).length > before, ev: modLines(s.st, s.f.written).filter((x) => /^restub-/.test(x.action) || x.action === 'restub-not-armed') };
  };
  const bad = await run(true);
  assert.equal(bad.armed, false);
  assert.deepEqual(bad.ev.filter((x) => x.action === 'restub-not-armed').map((x) => x.reason), ['model-failed-here'], JSON.stringify(bad.ev));
  const ok = await run(false);
  assert.equal(ok.armed, true, `control: ${JSON.stringify(ok.ev)}`);
});
