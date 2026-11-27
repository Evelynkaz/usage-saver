// B3 mechanism accounting on fixtures (PLAN §8 D.1, A6 row B3: "net >= 0 on fixtures"): the spill, fold and
// outline events the real hook and the real mod write, priced by B5's accounting (lib/accounting.mjs
// leverRows) over a fixture agent's later requests, with the read-backs an agent following the rules makes
// (a ranged Read or a search of the saved file; ranged Reads of the outlined document). Net >= 0 for every
// lever on every price class; a negative control (the agent reads the spill back whole, twice) shows the
// accounting sees the loss.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as acc from '../lib/accounting.mjs';
import * as tel from '../lib/telemetry.mjs';
import * as mod from '../hooks/mod.mjs';
import { DEFAULTS, tmpDir, rm, readEvents, bigMarkdown, spillFileOf, saltOf } from './helpers.mjs';
import { fake, capture, runTool, modLines } from './mod-fake.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const MODELS = ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5'];
const T0 = Date.parse('2026-11-24T10:00:00Z');

// `count` later requests of agent `agent`, a context of `ctx` tokens each, 1h writes; `uses` maps a request
// index to its tool calls.
function requests({ agent = 'g1', model, count = 30, ctx = 60000, uses = {} }) {
  return Array.from({ length: count }, (_, i) => ({ session: 'sess-1', agent, ts: T0 + 1000 * (i + 1), model, in: 3, cr: ctx, cw: 800, cw5: 0, cw1: 800, out: 300, think: null, uses: uses[i] || [] }));
}

// The events the hook wrote (B5 review F5: paths as salted hashes), the salt, and the files the views named.
function hookEvents(fn) {
  const base = tmpDir('ms-acc-');
  try {
    const data = path.join(base, 'data');
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => T0 });
    const files = fn(ctx, base);
    const events = readEvents(data).map((e) => ({ ...e, ts: new Date(T0).toISOString() }));
    return { events, files, salt: saltOf(data) };
  } finally {
    rm(base);
  }
}

const BUILD_LOG = Array.from({ length: 1200 }, (_, i) => (i === 640 ? 'error: test vault::withdraw failed' : `   Compiling crate-${i} v0.${i % 9}.${i % 5} (registry) ${'.'.repeat(30)}`)).join('\n') + '\n';
const NOISY = Array.from({ length: 300 }, (_, i) => `\x1b[32m  ${i % 101}% |${'█'.repeat(10 + (i % 20))}${' '.repeat(30)}| ${i}/300 [00:01<00:10, 9.1it/s]\x1b[0m`).join('\n') + '\nDone.\n';

function spillAndFold() {
  return hookEvents((ctx, base) => {
    // In the session scratchpad, as in a real session (its files are named ".../usage-saver-spill/...").
    const pad = path.join(base, 'pad');
    fs.mkdirSync(pad, { recursive: true });
    const run = (id, stdout) => h.runHook('post-bash', { session_id: 'sess-1', agent_id: 'g1', agent_type: 'general-purpose', cwd: '/w', scratchpad_dir: pad, tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'cargo test' }, tool_response: { stdout, stderr: '', interrupted: false } }, ctx);
    const a = run('toolu_spill', BUILD_LOG);
    const b = run('toolu_fold', NOISY);
    assert.ok(a.hookSpecificOutput && b.hookSpecificOutput);
    return { spill: spillFileOf(a.hookSpecificOutput.updatedToolOutput.stdout), fold: spillFileOf(b.hookSpecificOutput.updatedToolOutput.stdout) };
  });
}

test('net >= 0: a spill read back once by range, a noise fold with no read-back, on every price class', () => {
  const { events, files, salt } = spillAndFold();
  const spill = events.find((e) => e.action === 'spill');
  const fold = events.find((e) => e.action === 'fold');
  assert.ok(spill && fold, 'both levers acted on the fixtures');
  for (const model of MODELS) {
    // The agent follows the saved-output line: one ranged Read of the spill file three requests later.
    const uses = { 3: [{ ...tel.toolUseRecord('Read', { file_path: files.spill, offset: 630, limit: 20 }, [], salt), id: 'u1' }] };
    const reqs = requests({ model, uses });
    reqs[3].resultChars = { u1: 1500 };
    const rows = acc.leverRows({ requests: reqs, agents: [], events, prices: PRICES, salt });
    const s = rows.find((r) => r.lever === 'spill');
    const f = rows.find((r) => r.lever === 'fold');
    assert.equal(s.readBacks, 1, model);
    assert.ok(s.usdNet >= 0, `${model}: spill net ${s.usdNet}`);
    assert.ok(f.usdNet >= 0, `${model}: fold net ${f.usdNet}`);
    assert.ok(s.tokensKeptOut > 10000, `${model}: kept out ${s.tokensKeptOut}`);
    // The lever sums group by lever.
    const sum = acc.sumLevers(rows, (r) => ({ lever: r.lever }));
    assert.ok(sum.every((x) => x.usdNet >= 0), model);
  }
});

test('net >= 0 also for a search of the spill file (grep -n) and with a short agent life (5 later requests)', () => {
  const { events, files, salt } = spillAndFold();
  const spill = events.find((e) => e.action === 'spill');
  for (const model of MODELS) {
    const uses = { 1: [tel.toolUseRecord('Bash', { command: `grep -n "error" ${files.spill}` }, [], salt)] };
    const rows = acc.leverRows({ requests: requests({ model, count: 5, uses }), agents: [], events, prices: PRICES, salt });
    const s = rows.find((r) => r.lever === 'spill');
    assert.equal(s.readBacks, 1, `${model}: the search is counted as a read-back`);
    assert.ok(s.usdNet >= 0, `${model}: ${s.usdNet}`);
  }
});

test('negative control: an agent that reads the spill back whole, twice, makes the lever lose money (the accounting sees it)', () => {
  const { events, files, salt } = spillAndFold();
  const spill = events.find((e) => e.action === 'spill');
  const uses = { 1: [tel.toolUseRecord('Read', { file_path: files.spill }, [], salt)], 2: [tel.toolUseRecord('Read', { file_path: files.spill }, [], salt)] };
  const rows = acc.leverRows({ requests: requests({ model: 'claude-opus-5-5', uses }), agents: [], events, prices: PRICES, salt });
  const s = rows.find((r) => r.lever === 'spill');
  assert.equal(s.readBacks, 2);
  assert.ok(s.usdNet < 0, `net ${s.usdNet}`);
});

test('net >= 0: the mod head + outline of a large document, followed by two ranged Reads of it, on every price class', async () => {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const doc = '/w/docs/GUIDE.md';
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' }, files: { [doc]: bigMarkdown(30, 40) } });
  const r = await runTool(hooks, f.$, Object.freeze({ tool: 'Read', tool_use_id: 'r1', agentId: 'g1', file_path: doc }));
  assert.equal(r.sent[0].limit, 80);
  const ev = modLines(st, f.written).find((x) => x.component === 'outline' && x.action === 'outline');
  assert.ok(ev.savedChars > 50000);
  const events = [{ ...ev, ts: new Date(T0).toISOString() }];
  for (const model of MODELS) {
    const uses = { 1: [tel.toolUseRecord('Read', { file_path: doc, offset: 300, limit: 45 }, [], st.salt)], 4: [tel.toolUseRecord('Read', { file_path: doc, offset: 900, limit: 45 }, [], st.salt)] };
    const rows = acc.leverRows({ requests: requests({ model, uses }), agents: [], events, prices: PRICES });
    const o = rows.find((x) => x.lever === 'outline');
    assert.equal(o.readBacks, 2, model);
    assert.ok(o.usdNet >= 0, `${model}: outline net ${o.usdNet}`);
    // savedChars (head and outline subtracted) is what is priced, not the whole file.
    assert.ok(Math.abs(o.tokensKeptOut - ev.savedChars / tel.TOOL_CHARS_PER_TOKEN) < 1, model);
  }
});

test('a search of a spill file in a custom data folder (USAGE_SAVER_DATA_DIR) counts as a read-back when the data folder is known', () => {
  const cmd = 'grep -n "TOKEN:" /custom/data/spill/sess-1/bash-20261124-000000-x.txt';
  assert.equal(tel.bashSavedRef(cmd), null, 'no marker in the path: unknown without the folder');
  const r = tel.bashSavedRef(cmd, 's'.repeat(32), ['/custom/data/spill']);
  assert.equal(r.mode, 'search');
  assert.equal(r.pathHash, tel.pathHash('/custom/data/spill/sess-1/bash-20261124-000000-x.txt', 's'.repeat(32)));
  assert.equal(tel.toolUseRecord('Bash', { command: cmd }, ['/custom/data/spill']).saved.mode, 'search');
});
