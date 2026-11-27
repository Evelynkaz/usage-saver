// Release fixes (0.3.0, after the RC1 final review): F5 the after-stub cache check can fail again (a request that
// read no more than the system prompt and tools while a reachable head before the first stub was not read), without
// the M6 false fail on code-heavy histories and without a false fail where the API's lookback cannot reach the head;
// F7 the `off` / `disable` fallback config names effort.profile off; the max-measured overlay (project decision
// 2026-11-24): every measured saver on, rules text level and the effort governor untouched.
//
// PRINT_CELLS=1 node --test tests/release-fixes.test.mjs   also prints the effective knobs of the sample cells.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as compact from '../lib/compact.mjs';
import * as profile from '../scripts/profile.mjs';
import { verdictPath } from '../lib/compat.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStep, runStart, apiFor, modLines } from './mod-fake.mjs';
const modLinesOf = (st, f) => modLines(st, f.written);
import { shippedPolicies } from './policy-grid.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const OVERLAY_FILE = path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json');
const OVERLAY_RAW = JSON.parse(fs.readFileSync(OVERLAY_FILE, 'utf8'));
const OVERLAY = policy.validatePolicy(OVERLAY_RAW, 'policy.json');
const SHIPPED = shippedPolicies();
// The config the install leaves for the user's 0.2.1 file ({"effort":{"profile":"off"}}): profile standard,
// effort.profile kept, shape.neverTrim.dirs with re/ and bin/.
const INSTALLED_CONFIG = JSON.stringify({ effort: { profile: 'off' }, version: 2, profile: 'standard', shape: { neverTrim: { dirs: ['src', 'src-latest', 're', 'bin'] } } });
// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the 0.4.6 install had it; now it is a switch in the config).
let packOn = false;
afterEach(() => {
  packOn = false;
});
const installedConfig = () => (packOn ? JSON.stringify({ ...JSON.parse(INSTALLED_CONFIG), rules: { packs: { hunter: { enabled: true } } } }) : INSTALLED_CONFIG);

// ---------------------------------------------------------------- F5 (pure)

// A history: `head` requests whose results are under the stub size (never stubbed), then `big` requests with
// results of `size` chars, then the final answer.
function history({ head = 0, headSize = 1500, big = 5, size = 30000, fill = 'x' } = {}) {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  let n = 0;
  const call = (sz) => {
    const id = `toolu_r${n}`;
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Read', input: { file_path: `/w/f${n}.py` } }], handle: `a${n}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, isError: false, text: `result ${n}\n${fill.repeat(Math.ceil(sz / fill.length)).slice(0, sz)}` }], handle: `u${n}` });
    n++;
  };
  for (let i = 0; i < head; i++) call(headSize);
  for (let i = 0; i < big; i++) call(size);
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}

test('F5: the after-stub check fails a request that read no more than the system prompt and tools when a reachable head was not read; pass and the old absolute rule as before', () => {
  // As before (no system prompt + tools known): pass from half the estimate, fail only under 2,048 tokens read.
  assert.equal(compact.cacheVerdict(20000, 33000), 'pass');
  assert.equal(compact.cacheVerdict(1500, 30000), 'fail');
  assert.equal(compact.cacheVerdict(7330, 142000), null, 'M6: 300k of code, 7.3k read, nothing else known: no verdict');
  // Broken history: 7,330 = system prompt + tools read, the head before the first stub (~23k counted low) reachable
  // but not read, under a tenth of the estimate.
  const head = { headLow: 22800, blocksAfter: 11, reachable: true };
  assert.equal(compact.cacheVerdict(7330, 107000, { sysTools: 7330, head }), 'fail');
  assert.equal(compact.cacheVerdict(7330 * 1.1, 107000, { sysTools: 7330, head }), 'fail', 'up to 1.1 x system + tools');
  assert.equal(compact.cacheVerdict(8100, 107000, { sysTools: 7330, head }), null, 'more than 1.1 x: some history was read');
  assert.equal(compact.cacheVerdict(11000, 107000, { sysTools: 7330, head }), null, 'not under a tenth of the estimate');
  // M6 (code-heavy, the head is the task alone): reading system + tools is a whole cache, never a fail.
  assert.equal(compact.cacheVerdict(7330, 142000, { sysTools: 7330, head: { headLow: 25, blocksAfter: 13, reachable: true } }), null);
  // The head lies beyond the API's lookback (about 20 blocks back from the request's end): every stub re-writes it.
  assert.equal(compact.cacheVerdict(7330, 107000, { sysTools: 7330, head: { ...head, blocksAfter: 25, reachable: false } }), null);
  // Unknown system prompt + tools or head: only the absolute rule.
  assert.equal(compact.cacheVerdict(7330, 107000, { sysTools: null, head }), null);
  assert.equal(compact.cacheVerdict(7330, 107000, { sysTools: 7330, head: null }), null);
  assert.equal(compact.cacheVerdict(500, 107000, { sysTools: 7330, head: { ...head, reachable: false } }), 'fail', 'nothing read: fails as before');
  assert.equal(compact.cacheVerdict(60000, 107000, { sysTools: 7330, head }), 'pass');
  // headReach: the head counted low (4 chars per token), the blocks from the call of the first stub to the end.
  const h = history({ head: 3, big: 2 });
  const r = compact.headReach(h, 8);
  assert.equal(r.headLow, Math.floor(compact.historyChars(h.slice(0, 8)) / compact.HEAD_CHARS_PER_TOKEN_LOW));
  assert.equal(r.blocksAfter, 1 + 1 + 2 + 1, 'call 3, its result, call 4 and its result, the final text');
  assert.equal(r.reachable, true);
  assert.equal(compact.headReach(history({ big: 12 }), 2).reachable, false, '12 calls + results after the first stub');
  for (const bad of [[null, 1], [h, 0], [h, 99], [h, 1.5]]) assert.equal(compact.headReach(...bad), null);
  assert.equal(compact.LOOKBACK_BLOCKS, 16);
  assert.equal(compact.SYS_TOOLS_SLACK, 1.1);
});

// ---------------------------------------------------------------- F5 (through the mod)

async function stubAndNext({ msgs, keepRecent = 1, first, next }) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub', keepRecentRequests: keepRecent } }) } });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: first });
  const e = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(f.$, e);
  const sent = [];
  const returned = await hooks['session.compact'](f.$, e, async (x) => (sent.push(x), { messages: [] }));
  if (sent.length) console.log(JSON.stringify(modLinesOf(st, f).filter((x) => x.component === 'compaction').at(-1)));
  assert.equal(sent.length, 0, 'answered with stubs');
  assert.ok(returned && Array.isArray(returned.messages));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', messageCount: msgs.length }), { usage: next });
  await new Promise((r) => setTimeout(r, 30));
  void st;
  return ['verified', 'tripped'].filter((k) => f.written[verdictPath('/data', '2.1.330', 'compaction-stub', k)]);
}

test('F5 through the mod: a stub whose next request read only the system prompt and tools while a reachable head was not read trips the component; the code-heavy M6 shape and a head beyond the lookback do not', async () => {
  // Broken history: system + tools 3,000 (the loop's first request read them), a ~91k-char head of small results,
  // five 30k results stubbed, keepRecent 1 (11 blocks after the head: reachable); the next request read 3,000.
  const broken = await stubAndNext({ msgs: history({ head: 60, big: 5 }), first: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3000, cache_creation_input_tokens: 80000 }, next: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3000, cache_creation_input_tokens: 60000 } });
  assert.deepEqual(broken, ['tripped']);
  // The same request after a stub that read the head as well: no fail (here no verdict: under half the estimate).
  const fine = await stubAndNext({ msgs: history({ head: 60, big: 5 }), first: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3000, cache_creation_input_tokens: 80000 }, next: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 26000, cache_creation_input_tokens: 2000 } });
  assert.equal(fine.includes('tripped'), false);
  // M6 at 300k of code: system + tools 7,330, the head is the task alone, six 80k results; the 3-chars-per-token
  // estimate is ~137k; the next request read 7,330 = the whole readable prefix: never a fail.
  const m6 = await stubAndNext({ msgs: history({ head: 0, big: 6, size: 80000, fill: 'def f(x): return x\n' }), first: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7330, cache_creation_input_tokens: 290000 }, next: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7330, cache_creation_input_tokens: 40000 } });
  assert.equal(m6.includes('tripped'), false);
  // The broken shape but twelve results stubbed (25 blocks after the head: beyond the lookback): cannot tell.
  const far = await stubAndNext({ msgs: history({ head: 60, big: 12, size: 15000 }), first: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3000, cache_creation_input_tokens: 90000 }, next: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3000, cache_creation_input_tokens: 60000 } });
  assert.deepEqual(far, []);
});

// ---------------------------------------------------------------- F7

test("F7: off and disable over a config.json they cannot change write a minimal fallback (profile off, or disabled), with no effort key", () => {
  assert.deepEqual(profile.fallbackConfig('off'), { version: 2, profile: 'off' });
  assert.deepEqual(profile.fallbackConfig('disable'), { version: 2, disabled: true });
  for (const action of ['off', 'disable']) {
    const base = tmpDir('ms-f7-');
    try {
      const data = path.join(base, 'data');
      const cfg = write(path.join(data, 'config.json'), '{broken');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, action], { encoding: 'utf8', cwd: base, env: isolatedEnv(base, {}) });
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /effort/);
      const j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
      assert.equal(j.effort, undefined, action);
      const now = core.resolveConfig({ defaults: DEFAULTS, fileText: fs.readFileSync(cfg, 'utf8'), env: {} });
      assert.deepEqual(now.errors, []);
      assert.equal(core.leversOn(now.config), false);
    } finally {
      rm(base);
    }
  }
});

// ---------------------------------------------------------------- the max-measured overlay

function resolve(facts, { overlay = OVERLAY, fileText = installedConfig() } = {}) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText, env: {} });
  const cell = policy.makeCell(facts, r.config);
  return policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay });
}
const val = (res, knob) => res.knobs[knob].value;
const srcOf = (res, knob) => res.knobs[knob].source;
// The knobs the overlay may change; everything else (rules level and strong lines, windows, switches, shaping
// thresholds, keep-alive) stays as STANDARD has it.
const OVERLAY_KNOBS = new Set(['prefix.agentConnectors', 'compaction.onAuto', 'compaction.onCold', 'prefix.toolDiet', 'resume.refuseOnce', 'resume.refuseExemptPrefixes', 'resume.refuseMinContext', 'resume.adviceMinContext', 'rotate.adviceAtContext', 'rotate.noteAtContext', 'rules.pack', 'rules.longAgentLines', 'shape.bash.markers']);
const PROBED = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-4-8']; // 0.4.2: Mythos 5.2 and Opus 4.8 probed (the probe runs of this project, the probe runs of this project)
const MARKERS = ['POC:', 'CONTROL:', 'PATHCHECK:', 'SAFETY-STOP:', 'DONE R', 'HANDOFF R'];

export const SAMPLE_CELLS = [
  ['Fable 5.2 main interactive, max, 150k', { model: 'claude-fable-5-2', kind: 'main-interactive', effort: 'max', ctxTokens: 150000 }],
  ['Mythos 5.2 teammate m1-parser, max', { model: 'claude-mythos-5-2', kind: 'teammate', effort: 'max', name: 'm1-parser' }],
  ['Opus 5.5 one-shot subagent (general-purpose), xhigh', { model: 'claude-opus-5-5', kind: 'subagent-oneshot', effort: 'xhigh', agentType: 'general-purpose' }],
];

test('max-measured overlay: validates clean, sets only knobs, never a rules level, strong lines, the governor, effort, thinking or the model', () => {
  assert.deepEqual([OVERLAY.rejected, OVERLAY.errors], [false, []]);
  assert.deepEqual(OVERLAY.rules.map((r) => r.id), ['stub-auto', 'cold-cut-main', 'cold-cut-not-resumed', 'strong-diet', 'refuse-once', 'refuse-once-r025-teammates', 'team-members', 'team-challengers', 'team-seats-r025-no-rotate', 'workflow-markers', 'agent-connectors-0.4.6']); // 0.4.6 item 4a
  for (const r of OVERLAY_RAW.rules) for (const k of Object.keys(r.set)) {
    assert.ok(OVERLAY_KNOBS.has(k), `${r.id}: ${k} is one of the overlay's knobs`);
    assert.equal(policy.isForbiddenName(k), false, k);
    assert.doesNotMatch(k, /^rules\.(level|strongLines)$|effort|model|thinking|budget|reasoning/i);
  }
  assert.doesNotMatch(JSON.stringify(OVERLAY_RAW.rules.map((r) => r.set)), /effort|thinking|budget|reasoning|"rules\.level"|strongLines/i);
  // The team-workflow rules are the example's, unchanged.
  const team = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), 'utf8')).rules;
  for (const t of team) {
    const o = OVERLAY_RAW.rules.find((r) => r.id === t.id);
    assert.deepEqual([o.when, o.set], [t.when, t.set], t.id);
  }
  // The config the install leaves: profile standard, and no effort section (the plugin never changes effort).
  const cfg = core.resolveConfig({ defaults: DEFAULTS, fileText: INSTALLED_CONFIG, env: {} });
  assert.deepEqual(cfg.errors, []);
  assert.equal(cfg.config.profile, 'standard');
  assert.equal(cfg.config.effort, undefined);
  assert.deepEqual(cfg.config.shape.neverTrim.dirs, ['src', 'src-latest', 're', 'bin']);
});

test('max-measured overlay over the whole policy grid: only its knobs change; rules level and strong lines equal STANDARD everywhere; stub only for the probed models on main cells (0.4.6: teammates and one-shot subagents native); resumed and background stay native; the cold cut only for the interactive main session from 100k', () => {
  const r0 = core.resolveConfig({ defaults: DEFAULTS, fileText: INSTALLED_CONFIG, env: {} });
  const cells = [...policy.gridCells(r0.config)];
  for (const model of ['claude-mythos-5-2', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-haiku-5-5']) {
    for (const kind of policy.KINDS) for (const ctxTokens of [30000, 150000, 450000]) for (const name of [null, 'm1-zone', 'r5-zone', 'scout']) cells.push(policy.makeCell({ model, kind, effort: 'max', ctxTokens, name, agentType: kind.startsWith('subagent') ? 'hunter-verifier' : null }, r0.config));
  }
  let n = 0;
  for (const cell of cells) {
    const a = policy.resolveCell({ cell, cfg: r0.config, defaults: r0.defaults, explicit: r0.explicit, shipped: SHIPPED, overlay: OVERLAY });
    const b = policy.resolveCell({ cell, cfg: r0.config, defaults: r0.defaults, explicit: r0.explicit, shipped: SHIPPED, overlay: null });
    for (const k of policy.KNOB_PATHS) if (!OVERLAY_KNOBS.has(k)) assert.deepEqual(a.knobs[k].value, b.knobs[k].value, `${k} unchanged (${cell.model} ${cell.kind})`);
    assert.deepEqual([val(a, 'rules.level'), val(a, 'rules.strongLines')], [val(b, 'rules.level'), val(b, 'rules.strongLines')]);
    const stubKind = ['main-interactive', 'main-headless'].includes(cell.kind); // 0.4.6 item 4a (the long-session replay): main kinds only
    assert.equal(val(a, 'compaction.onAuto'), stubKind && PROBED.includes(cell.model) ? 'stub' : 'native', `${cell.model} ${cell.kind}`);
    const cold = cell.kind === 'main-interactive' && PROBED.includes(cell.model) && ['100-200k', '200-400k', '400-700k', '700k+'].includes(cell.ctx);
    assert.equal(val(a, 'compaction.onCold'), cold ? 'results' : 'off', `${cell.model} ${cell.kind} ${cell.ctx}`);
    if (cell.kind && cell.kind !== 'main-interactive' && cell.kind !== 'main-headless') assert.equal(val(a, 'prefix.toolDiet'), 'keep-list');
    if (cell.kind === 'main-interactive' || cell.kind === 'main-headless') assert.equal(val(a, 'prefix.toolDiet'), val(b, 'prefix.toolDiet'), 'the main session is never dieted by removal');
    assert.equal(val(a, 'resume.refuseOnce'), true);
    n++;
  }
  assert.ok(n > 700, `${n} cells`);
});

test('max-measured overlay: the sample cells (Fable main interactive, Mythos teammate, Opus one-shot subagent) resolve to the effective knobs in the build notes', () => {
  packOn = true;
  const [fable, mythos, opus] = SAMPLE_CELLS.map(([, f]) => resolve(f));
  assert.deepEqual(['compaction.onAuto', 'compaction.onCold', 'prefix.toolDiet', 'rules.level', 'resume.refuseOnce', 'resume.refuseMinContext', 'keepalive.enabled', 'window.tokens'].map((k) => val(fable, k)), ['stub', 'results', 'defer', 'full', true, 200000, true, null]); // 0.5.0 WP3: STANDARD sets no window (was 433000)
  assert.deepEqual([srcOf(fable, 'compaction.onAuto'), srcOf(fable, 'compaction.onCold'), srcOf(fable, 'rules.level')], ['policy.json:stub-auto', 'policy.json:cold-cut-main', 'standard:r025-rules']);
  assert.equal(val(resolve({ ...SAMPLE_CELLS[0][1], ctxTokens: 80000 }), 'compaction.onCold'), 'off', 'below 100k no cold cut');
  assert.deepEqual(['compaction.onAuto', 'prefix.toolDiet', 'rules.level', 'rules.pack', 'rules.longAgentLines', 'shape.bash.markers', 'rotate.noteAtContext', 'rotate.adviceAtContext', 'resume.adviceMinContext', 'resume.refuseMinContext', 'keepalive.enabled'].map((k) => val(mythos, k)), ['native', 'keep-list', 'full', 'hunter-v2', ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'], MARKERS, null, null, 150000, 150000, false]); // 0.4.6 item 4a: native, no rotation for an r025 seat
  assert.deepEqual(['compaction.onAuto', 'compaction.onCold', 'prefix.toolDiet', 'prefix.skillListing', 'rules.level', 'resume.refuseOnce', 'shape.bash.markers'].map((k) => val(opus, k)), ['native', 'off', 'keep-list', 'names-only', 'lite', true, ['POC:', 'CONTROL:']]);
  for (const res of [fable, mythos, opus]) for (const k of Object.keys(res.knobs)) assert.equal(policy.isForbiddenName(k), false);
  if (process.env.PRINT_CELLS) {
    for (const [label, facts] of SAMPLE_CELLS) {
      const res = resolve(facts);
      const base = resolve(facts, { overlay: null });
      console.log(`\n### ${label}\n${policy.formatCell(res)}`);
      console.log(`changed by the overlay: ${policy.KNOB_PATHS.filter((k) => JSON.stringify(val(res, k)) !== JSON.stringify(val(base, k))).map((k) => `${k}=${policy.formatValue(val(res, k))} (was ${policy.formatValue(val(base, k))})`).join('; ') || 'nothing'}`);
    }
  }
});
