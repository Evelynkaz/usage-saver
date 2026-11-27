// B8 review fixes F1-F13 (refs from .snapshots/b8; located by content in the live tree, after B7). The blocker
// F1 was mutation-checked (each half reverted -> its test here fails), and so were the others where cheap
// (the build notes "B8 review fixes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as core from '../lib/core.mjs';
import * as compat from '../lib/compat.mjs';
import * as diet from '../lib/diet.mjs';
import * as shape from '../lib/shape.mjs';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as profile from '../scripts/profile.mjs';
import * as accounting from '../lib/accounting.mjs';
import { ROOT, tmpDir, rm, write, readEvents, bigOutput, hookInput, bigMarkdown, isolatedEnv, spillFileOf, timed, HUNTER_ON } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, runTool, readResult, modLines, withOrigin, apiFor } from './mod-fake.mjs';

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};
const DOC = bigMarkdown(30, 25);
const LISTING = ['The following skills are available for use with the Skill tool:', '', `- alpha: ${'a'.repeat(300)}`, `- beta: ${'b'.repeat(300)}`, ''].join('\n');
const settle = () => new Promise((r) => setTimeout(r, 30));

let clockNow = 1_000_000;
function setup({ profileName = 'standard', version = '2.1.331', interactive = false, files = {}, env = {}, clock = 1_000_000 } = {}) {
  clockNow = clock;
  const st = mod.resetForTest(() => clockNow);
  const { hooks } = capture();
  const f = { '/w/GUIDE.md': DOC, '/w/OTHER.md': DOC, ...files };
  if (profileName && !f['/data/config.json']) f['/data/config.json'] = profile.applyChange(null, profileName);
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...env }, files: f });
  if (version) fk.$.session = { ...fk.$.session, version: async () => ({ version, base: version }) };
  return { st, hooks, interactive, ...fk };
}
const describeAll = async (s) => {
  for (const [tool, deferred] of [['Agent', false], ['Skill', false], ['EnterWorktree', true], ['AskUserQuestion', false], ['Read', false], ['Bash', false], ['ToolSearch', false]]) await s.hooks['tool.describe'](s.$, deepFreeze({ tool, description: 'x'.repeat(300), provider: ENGINE, ...(deferred ? { isDeferred: true } : {}) }), async () => (deferred ? { description: 'x', isDeferred: true } : { description: 'x' }));
};
const start = async (s) => {
  const r = await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: s.interactive }));
  if (!s.interactive) await describeAll(s);
  return r;
};
const wholeRead = (file = '/w/GUIDE.md', agentId) => deepFreeze({ tool: 'Read', file_path: file, ...(agentId ? { agentId } : {}) });
const verdictFiles = (written, version) => Object.keys(written).filter((k) => k.startsWith(`/data/compat/${version}/`)).map((k) => k.split('/').pop()).sort();
// tool.offer as 2.1.331 asks it (`for`: list | call); without `for` as 2.1.330 asks it (list time).
const offerAs = (s, tool, agentId, forWhat) => s.hooks['tool.offer'](s.$, deepFreeze({ tool, provider: ENGINE, ...(agentId ? { agentId, subagentType: 'general-purpose' } : {}), ...(forWhat ? { for: forWhat } : {}) }), async () => ({ isOffered: true }));
const step0 = (agentId) => deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, ...(agentId ? { agentId } : {}) });
// turn.step with a result of our choosing (stop reason, usage, tool uses).
async function stepWith(s, e, result) {
  const g = s.hooks['turn.step'](s.$, e, async function* () {
    yield { kind: 'text', text: 'a' };
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], ...result };
  });
  let r;
  do r = await g.next();
  while (!r.done);
  return r.value;
}
const spawnGp = (s, id) => runSpawn(s.hooks, s.$, deepFreeze({ tool_use_id: `t-${id}`, subagentType: 'general-purpose', prompt: 'count lines', description: 'd', background: false, fork: false }), { agentId: id, model: 'claude-haiku-5-5' });

// ---------------------------------------------------------------- F1 (blocker)

test('F1 (blocker) (a)+(c): ToolSearch missing from the main pool is "cannot tell": on 2.1.330 (known good) and 2.1.331 no tool-defer verdict, no breaker, no notice; the next session still defers', async () => {
  for (const version of ['2.1.330', '2.1.331']) {
    const d = setup({ interactive: true, version });
    await start(d);
    const dr = await d.hooks['tool.describe'](d.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
    assert.equal(dr.isDeferred, true, `${version}: deferred`);
    for (const t of ['Read', 'Bash']) await offerAs(d, t);
    await runStep(d.hooks, d.$, step0(), { usage: { input_tokens: 10, output_tokens: 2 } });
    await settle();
    assert.equal(d.written[`/data/compat/${version}/tool-defer.tripped.json`], undefined, `${version}: no tool-defer.tripped.json`);
    assert.deepEqual(verdictFiles(d.written, version).filter((f) => f.startsWith('tool-defer.')), [], `${version}: no verdict at all`);
    assert.equal(d.written['/data/state/sess-1/breaker/tool-defer/tripped.json'], undefined, `${version}: no session breaker`);
    assert.equal(Object.keys(d.written).filter((k) => /^\/data\/notices\/\d+-tool-defer\.json$/.test(k)).length, 0, `${version}: no notice`);
    const next = setup({ interactive: true, version, files: { ...d.written } });
    await start(next);
    assert.equal((await next.hooks['tool.describe'](next.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }))).isDeferred, true, `${version}: the next session still defers`);
  }
  // 2.1.331 asks tool.offer with `for`: a list-time pool holding ToolSearch verifies; call-time offers alone tell nothing.
  const ok = setup({ interactive: true });
  await start(ok);
  await ok.hooks['tool.describe'](ok.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
  for (const t of ['Read', 'ToolSearch']) await offerAs(ok, t, null, 'list');
  await runStep(ok.hooks, ok.$, step0(), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.equal(JSON.parse(ok.written['/data/compat/2.1.331/tool-defer.verified.json']).check, 'toolsearch-in-pool');
  const call = setup({ interactive: true });
  await start(call);
  await call.hooks['tool.describe'](call.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
  await offerAs(call, 'ToolSearch', null, 'call');
  await runStep(call.hooks, call.$, step0(), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.deepEqual(verdictFiles(call.written, '2.1.331').filter((f) => f.startsWith('tool-defer.')), [], 'no list-time pool seen: cannot tell');
});

test('F1 (blocker) (b): a failed check on a version where the component is known good trips only THIS SESSION and writes no version verdict; every component goes through canary(), B7 components (on no known-good list) keep their version verdicts', async () => {
  for (const version of ['2.1.330', '2.1.331']) {
    const s = setup({ version });
    await start(s);
    await settle();
    s.st.canaryDone.clear();
    for (const id of compat.COMPONENT_IDS) await mod.canary(s.$, s.st, id, 'fail', 'probe-check', s.st.cfg);
    await settle();
    const events = modLines(s.st, s.written).filter((x) => x.component === 'canary' && x.check === 'probe-check');
    for (const id of compat.COMPONENT_IDS) {
      const c = compat.COMPONENTS[id];
      const files = verdictFiles(s.written, version).filter((f) => f.startsWith(`${id}.`) && !f.endsWith('.verified.json'));
      const ev = events.find((x) => x.componentId === id);
      assert.ok(ev, `${version} ${id}: logged`);
      if (compat.knownGood(version, id)) {
        assert.deepEqual(files, [], `${version} ${id}: known good -> no version verdict`);
        assert.equal(ev.scope, 'session', `${version} ${id}: session scope`);
        assert.equal(ev.action, c.onFail === 'trip' ? 'tripped' : 'not-effective');
      } else {
        assert.deepEqual(files, [`${id}.${c.onFail === 'trip' ? 'tripped' : 'not-effective'}.json`], `${version} ${id}: version verdict`);
        assert.equal(ev.scope, undefined);
      }
      if (c.onFail === 'trip') assert.ok(s.written[`/data/state/sess-1/breaker/${id}/tripped.json`], `${version} ${id}: off for this session`);
    }
    if (version === '2.1.330') {
      for (const id of compat.UNLISTED) assert.equal(compat.knownGood('2.1.330', id), false, `${id} is on no known-good list`);
      assert.equal(s.written['/data/compat/2.1.330/tool-defer.tripped.json'], undefined, 'the reviewer\'s case: no tool-defer.tripped.json on 2.1.330');
      assert.equal(Object.keys(s.written).filter((k) => /^\/data\/notices\/.*-tool-defer\.json$/.test(k)).length, 1, 'one session-scope notice (the breaker), no version notice');
      assert.equal(JSON.parse(s.written[Object.keys(s.written).find((k) => /-tool-defer\.json$/.test(k) && k.startsWith('/data/notices/'))]).scope, 'session');
      // stats names it as that session's, not the version's.
      const health = accounting.componentHealth(events, []);
      assert.match(health.tripped.find((x) => x.component === 'tool-defer').reason, /^check failed in that session \(Claude Code 2\.1\.330, known good there\)/);
      assert.match(health.tripped.find((x) => x.component === 'window').reason, /^not taking effect in that session/);
    }
  }
  // The read check on 2.1.330: the engine ignores `limit` -> Read shaping is off for this session only.
  const r = setup({ version: '2.1.330' });
  await start(r);
  await runTool(r.hooks, r.$, wholeRead(), (x) => readResult({ ...x, limit: undefined }, 1000));
  await settle();
  assert.equal(r.written['/data/compat/2.1.330/read.tripped.json'], undefined);
  assert.ok(r.written['/data/state/sess-1/breaker/read/tripped.json']);
  assert.equal((await runTool(r.hooks, r.$, wholeRead('/w/OTHER.md'))).sent[0].limit, undefined, 'off for the rest of this session');
});

// ---------------------------------------------------------------- F2

test('F2: the read check fails only on a text result longer than the head; "File unchanged since last read" and other shapes cannot tell (no verdict, the check stays open)', async () => {
  const act = { headLines: 80 };
  assert.equal(mod.readCheck({ result: { type: 'text', file: { numLines: 80 } } }, act, true), 'pass');
  assert.equal(mod.readCheck({ result: { type: 'text', file: { numLines: 1000 } } }, act, 'limited'), 'fail');
  for (const r of [{ result: { type: 'file_unchanged', file: { filePath: '/w/GUIDE.md' } } }, { result: { type: 'image', file: { numLines: 900 } } }, { result: { type: 'text', file: {} } }, { result: { type: 'text' } }, { text: 'File unchanged since last read' }, {}]) assert.equal(mod.readCheck(r, act, 'limited'), null, JSON.stringify(r));
  const s = setup();
  await start(s);
  const unchanged = await runTool(s.hooks, s.$, wholeRead(), (x) => ({ result: { type: 'file_unchanged', file: { filePath: x.file_path } } }));
  assert.equal(unchanged.sent[0].limit, 80, 'the plugin limited it');
  await settle();
  assert.deepEqual(verdictFiles(s.written, '2.1.331').filter((f) => f.startsWith('read.')), [], 'no read verdict');
  assert.equal(mod.reliabilityStateForTest().canaryDone.has('read'), false, 'the check is still open');
  const next = await runTool(s.hooks, s.$, wholeRead('/w/OTHER.md'));
  assert.equal(next.sent[0].limit, 80, 'Read shaping still on');
  await settle();
  assert.ok(s.written['/data/compat/2.1.331/read.verified.json'], 'the next real head verifies it');
});

// ---------------------------------------------------------------- F3

test('F3: /usage-saver:doctor reset inside the session clears the mod\'s in-memory trips and failures for the named components (all for --all) and its cached verdicts; only after the doctor ran it (exit 0)', async () => {
  const s = setup();
  await start(s);
  await runTool(s.hooks, s.$, wholeRead(), (x) => readResult({ ...x, limit: undefined }, 1000));
  await settle();
  const rel = () => mod.reliabilityStateForTest();
  assert.ok(rel().trips.has('sess-1|read'), 'tripped in memory');
  assert.equal((await runTool(s.hooks, s.$, wholeRead('/w/OTHER.md'))).sent[0].limit, undefined, 'off');
  // A doctor that fails (exit 1) or a non-reset action changes nothing in memory.
  s.$.process.run = async () => ({ stdout: 'reset needs a component', stderr: '', exitCode: 1 });
  await s.hooks['command.run'](s.$, { command: 'usage-saver:doctor', args: 'reset read' }, async () => ({}));
  s.$.process.run = async () => ({ stdout: 'doctor: GREEN', stderr: '', exitCode: 0 });
  await s.hooks['command.run'](s.$, { command: 'usage-saver:doctor', args: '--json' }, async () => ({}));
  assert.ok(rel().trips.has('sess-1|read'), 'kept');
  // The doctor's reset removes the files (simulated here), then the mod drops what it holds.
  rel().trips.set('sess-1|tool-remove', compat.makeBreakerTrip({ id: 'tool-remove', session: 'sess-1', nowMs: clockNow, errors: 2, reason: 'x' }));
  s.$.process.run = async () => {
    for (const k of Object.keys(s.written)) if (k.includes('/breaker/read/') || k.endsWith('/read.tripped.json')) delete s.written[k];
    return { stdout: 'removed tripped of read', stderr: '', exitCode: 0 };
  };
  const out = await s.hooks['command.run'](s.$, { command: 'usage-saver:doctor', args: 'reset read' }, async () => ({}));
  assert.equal(out.exitCode, 0);
  assert.equal(rel().trips.has('sess-1|read'), false, 'own trip cleared');
  assert.equal([...rel().failures.keys()].some((k) => k.endsWith('|read')), false, 'failure count cleared');
  assert.equal(rel().compat.at, -Infinity, 'cached verdicts invalidated');
  assert.equal(rel().canaryDone.has('read'), false, 'it checks itself again on first use');
  assert.ok(rel().trips.has('sess-1|tool-remove'), 'a component not named stays');
  assert.equal((await runTool(s.hooks, s.$, wholeRead('/w/OTHER.md'))).sent[0].limit, 80, 'Read shaping acts again in this session');
  assert.deepEqual(mod.resetInMemory(rel(), 'reset --all --all-versions'), compat.COMPONENT_IDS);
  assert.equal(rel().trips.size, 0);
  assert.deepEqual(mod.resetInMemory(rel(), 'reset nonsense'), []);
});

// ---------------------------------------------------------------- F4

test('F4: not-effective verdicts expire (componentState honours it); the telemetry check runs only on a completed response; the rules check with no hook context at all cannot tell', async () => {
  const now = 5_000_000_000;
  const rec = compat.makeVerdict({ id: 'window', version: '2.1.331', verdict: 'not-effective', nowMs: now, check: 'breakdown-read-back' });
  assert.equal(rec.untilMs, now + compat.NOT_EFFECTIVE_MS);
  const st = (r, at) => compat.componentState({ id: 'window', version: '2.1.331', verdicts: { 'not-effective': r }, nowMs: at }).status;
  assert.equal(st(rec, now + 86400000), 'not-effective');
  assert.equal(st(rec, now + compat.NOT_EFFECTIVE_MS + 1), 'unverified', 'expired');
  const { untilMs, ...legacy } = rec;
  assert.equal(st(legacy, now + 1000), 'unverified', 'a record with no expiry (written before this fix) is absent');
  // The doctor: an expired not-effective is no YELLOW row.
  const base = tmpDir('ms-b8f4-');
  try {
    const data = path.join(base, 'data');
    write(compat.verdictPath(data, '2.1.331', 'window', 'not-effective'), JSON.stringify(compat.makeVerdict({ id: 'window', version: '2.1.331', verdict: 'not-effective', nowMs: Date.now() - 15 * 86400000, check: 'breakdown-read-back' })));
    const d = doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.331']), env: { HOME: '/nonexistent-home' } });
    assert.equal(d.components.find((c) => c.id === 'window').status, 'unverified');
    assert.equal(d.rows.some((r) => r.check === 'component window'), false);
  } finally {
    rm(base);
  }
  // Telemetry: an aborted / refused / paused response (no usage) tells nothing; a completed one checks.
  const s = setup();
  await start(s);
  for (const stopReason of ['refusal', 'pause_turn', 'model_context_window_exceeded', null]) await stepWith(s, step0(), { stopReason, usage: null });
  await settle();
  assert.deepEqual(verdictFiles(s.written, '2.1.331').filter((f) => f.startsWith('telemetry.')), [], 'nothing from incomplete responses');
  await stepWith(s, step0(), { stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.ok(s.written['/data/compat/2.1.331/telemetry.verified.json']);
  const m = setup();
  await start(m);
  await stepWith(m, step0(), { stopReason: 'max_tokens', usage: null });
  await settle();
  assert.ok(m.written['/data/compat/2.1.331/telemetry.not-effective.json'], 'a completed response without usage still fails it');
  assert.ok(JSON.parse(m.written['/data/compat/2.1.331/telemetry.not-effective.json']).untilMs > clockNow, 'with an expiry');
  // Rules: a fresh built-in text, a folded answer with no hook context at all (a guarded install) -> nothing.
  const g = setup();
  await start(g);
  await g.hooks['classic.SessionStart'](g.$, deepFreeze({ session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'startup' }), async () => {
    g.written['/data/state/sess-1/main/inject-once.json'] = JSON.stringify({ at: clockNow, source: 'builtin-lite' });
    return { additionalContext: [] };
  });
  await settle();
  assert.deepEqual(verdictFiles(g.written, '2.1.331').filter((f) => f.startsWith('rules.')), []);
});

// ---------------------------------------------------------------- F5

test('F5: a check that cannot observe the effect records nothing: tool-remove passes only on a list-time pool this load answered without the removed tools (and a first response calling none); skill-listing and switches never pass; an empty main pool tells nothing', async () => {
  // tool-remove, 2.1.331: list-time offers answered -> verified.
  const s = setup({ profileName: 'strong' });
  await start(s);
  await spawnGp(s, 'ag1');
  assert.equal((await offerAs(s, 'Skill', 'ag1', 'list')).isOffered, false, 'removed at list time');
  await offerAs(s, 'Read', 'ag1', 'list');
  await runStep(s.hooks, s.$, step0('ag1'), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.equal(JSON.parse(s.written['/data/compat/2.1.331/tool-remove.verified.json']).check, 'list-pool');
  // A reload: the persisted decision answers the call-time offer, but this load saw no list-time offer -> nothing.
  const r = setup({ profileName: 'strong', files: Object.fromEntries(Object.entries(s.written).filter(([k]) => !k.startsWith('/data/compat/'))) });
  await start(r);
  assert.equal((await offerAs(r, 'Skill', 'ag1', 'call')).isOffered, false, 'the same answer after a reload');
  await runStep(r.hooks, r.$, step0('ag1'), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.deepEqual(verdictFiles(r.written, '2.1.331').filter((f) => f.startsWith('tool-remove.')), [], 'cannot tell after a reload');
  // The first response calls a removed tool: no pass (the tool.call check decides the failure).
  const c = setup({ profileName: 'strong' });
  await start(c);
  await spawnGp(c, 'ag2');
  await offerAs(c, 'Skill', 'ag2', 'list');
  await stepWith(c, step0('ag2'), { stopReason: 'tool_use', usage: { input_tokens: 10, output_tokens: 2 }, toolUses: [{ name: 'Skill', input: {} }] });
  await settle();
  assert.deepEqual(verdictFiles(c.written, '2.1.331').filter((f) => f.startsWith('tool-remove.')), []);
  // skill-listing: the names-only listing was given and the request answered: still no pass.
  // 0.5.0 (WP3): STANDARD sets no window, so the window check has nothing to observe; the keep-window example overlay gives it one.
  const l = setup({ files: { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') } });
  await start(l);
  await spawnGp(l, 'ag3');
  const out = await l.hooks['prompt.attachment'](l.$, deepFreeze({ type: 'skill_listing', text: LISTING, agentId: 'ag3' }), async () => ({ text: LISTING }));
  assert.notEqual(out.text, LISTING, 'names only (control)');
  await runStep(l.hooks, l.$, step0('ag3'), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.deepEqual(verdictFiles(l.written, '2.1.331').filter((f) => f.startsWith('skill-listing.') || f.startsWith('switches.')), [], 'skill-listing and switches: no pass recorded');
  assert.ok(l.written['/data/compat/2.1.331/window.verified.json'], 'control: the window check observes the engine and passes');
  // A switch that does not read back still fails (not effective).
  const w = setup();
  const realGet = w.$.env.get;
  let asked = 0;
  // No user value before the set; after it, the engine's environment holds another value.
  w.$.env = { ...w.$.env, get: (n) => (n === 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER' && asked++ > 0 ? Promise.resolve('on') : realGet(n)) };
  await start(w);
  await settle();
  assert.ok(w.written['/data/compat/2.1.331/switches.not-effective.json']);
  // The doctor says which components no check can confirm (they stay unverified and act).
  const nb = tmpDir('ms-b8f5-');
  try {
    const d = doctor.diagnose({ args: doctor.parseArgs(['--data', path.join(nb, 'data'), '--engine-version', '2.1.331']), env: { HOME: '/nonexistent-home' } });
    const note = d.rows.find((r) => r.check === 'verify on first use').detail;
    assert.match(note, /until a check sees them take effect/);
    assert.match(note, /switches, skill-listing, spawn-guard, advice: no check can see them take effect, so they stay unverified there and act/);
  } finally {
    rm(nb);
  }
  // tool-defer with no pool seen at all.
  const e = setup({ interactive: true });
  await start(e);
  await e.hooks['tool.describe'](e.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
  await runStep(e.hooks, e.$, step0(), { usage: { input_tokens: 10, output_tokens: 2 } });
  await settle();
  assert.deepEqual(verdictFiles(e.written, '2.1.331').filter((f) => f.startsWith('tool-defer.')), []);
});

test('F5 / B7 canaries comply: compaction-instructions passes on a summary in >= 4 of the 7 parts and records nothing otherwise (never a failure)', async () => {
  const s = setup();
  await start(s);
  const pass = async (summary) => s.hooks['classic.PostCompact'](s.$, deepFreeze({ session_id: 'sess-1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: summary }), async () => ({}));
  await pass('1. Scope: x\n2. Task table: y\nfree text');
  await settle();
  assert.deepEqual(verdictFiles(s.written, '2.1.331').filter((f) => f.startsWith('compaction-instructions.')), [], '2 of 7: cannot tell');
  await pass('1. Scope\n2. Task table\n3. Negative knowledge\n4. Read map\n5. Environment');
  await settle();
  assert.deepEqual(verdictFiles(s.written, '2.1.331').filter((f) => f.startsWith('compaction-instructions.')), ['compaction-instructions.verified.json']);
});

test('F5 / B7 canaries: the stub cache test cannot tell when the loop was idle more than 4.5 min before the answer (its cache may have lapsed already); right after a request a cold prompt still fails it', async () => {
  const STUB_CFG = JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } });
  const history = () => {
    const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
    // (B7 review F13: acceptance sizes the loop by its history too, so the results are large; F6: the last prompt
    // matches the history, so the prefix estimate is about 20k.)
    for (let i = 0; i < 30; i++) {
      msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
      msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(30000)}` }], handle: `u${i}` });
    }
    msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
    return deepFreeze(msgs);
  };
  const cold = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000 };
  const run = async ({ idleMs }) => {
    let now = 1_000_000;
    mod.resetForTest(() => now);
    const { hooks } = capture();
    const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' }, files: { '/data/config.json': STUB_CFG } });
    await runStart(hooks, f.$, deepFreeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
    await runStep(hooks, f.$, deepFreeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 318000, cache_creation_input_tokens: 500 } });
    now += idleMs;
    const ce = deepFreeze({ trigger: 'auto', messages: history() });
    apiFor(f.$, ce);
    const r = await hooks['session.compact'](f.$, ce, async () => ({ messages: [] }));
    assert.ok(Array.isArray(r.messages) && r.messages.length > 1, 'stub answer');
    await runStep(hooks, f.$, deepFreeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 33 }), { usage: cold });
    await settle();
    return verdictFiles(f.written, '2.1.330').filter((x) => x.startsWith('compaction-stub.'));
  };
  assert.deepEqual(await run({ idleMs: 10 * 60000 }), [], 'idle 10 min before the answer: cannot tell');
  assert.deepEqual(await run({ idleMs: 1000 }), ['compaction-stub.tripped.json'], 'right after a request: a cold prompt is the stub\'s failure (on no known-good list: a version verdict)');
});

// ---------------------------------------------------------------- F6

test('F6: takeNotices removes EVERY notice file (the line shows the newest 20); a headless start (claude -p, SDK) consumes none', () => {
  const base = tmpDir('ms-b8f6-');
  const data = path.join(base, 'data');
  try {
    const nd = path.join(data, 'notices');
    for (let i = 0; i < 25; i++) write(path.join(nd, `${1000 + i}-${i % 2 ? 'read' : 'tool-remove'}.json`), JSON.stringify(compat.makeNotice({ id: i % 2 ? 'read' : 'tool-remove', scope: 'version', version: '2.1.331', reason: 'probe', nowMs: 1000 + i })));
    const ctx = (env) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, modCheck: { polls: 0, pollMs: 0 } });
    const startIn = (sid) => hookInput({ cwd: base, session_id: sid, agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' });
    for (const entry of ['sdk-cli', 'sdk-ts', 'sdk-py']) assert.equal(h.runHook('session-start', startIn(`p-${entry}`), ctx({ CLAUDE_CODE_ENTRYPOINT: entry })).systemMessage, undefined, `${entry}: not shown`);
    assert.equal(fs.readdirSync(nd).length, 25, 'kept for a person to see');
    const out = h.runHook('session-start', startIn('i-1'), ctx({ CLAUDE_CODE_ENTRYPOINT: 'cli' }));
    assert.match(out.systemMessage, /^usage-saver: switched off after a failed check/);
    assert.deepEqual(fs.readdirSync(nd), [], 'all 25 removed, not only the 20 shown');
    const ev = readEvents(data).find((e) => e.component === 'canary' && e.action === 'notice');
    assert.equal(ev.count, 20, 'the line was built from the newest 20');
    assert.equal(h.runHook('session-start', startIn('i-2'), ctx({ CLAUDE_CODE_ENTRYPOINT: 'cli' })).systemMessage, undefined, 'no stale line later');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F7

test('F7: in safe mode the hooks-only "running" list and the doctor drop the spawn guard', () => {
  const base = tmpDir('ms-b8f7-');
  const data = path.join(base, 'data');
  try {
    const mc = (sid) => hookInput({ cwd: base, session_id: sid, agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' });
    const ctx = (env) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4242', ...env }, cfgDir: path.join(base, 'cfg'), home: base, modCheck: { polls: 0, pollMs: 0 } });
    h.runHook('mod-check', mc('std'), ctx({ USAGE_SAVER_PROFILE: 'standard' }));
    h.runHook('mod-check', mc('safe'), ctx({ USAGE_SAVER_PROFILE: 'safe' }));
    h.runHook('mod-check', mc('safe2'), ctx({ USAGE_SAVER_SAFE: '1' }));
    const miss = (sid) => readEvents(data).find((e) => e.action === 'mod-missing' && e.session === sid).hooksOnly.running;
    assert.deepEqual(miss('std'), ['rules', 'spill', 'spawn-guard']);
    assert.deepEqual(miss('safe'), ['rules', 'spill']);
    assert.deepEqual(miss('safe2'), ['rules', 'spill']);
    write(path.join(data, 'state', 'sess-1', 'hooks-only.json'), JSON.stringify({ v: 1, atMs: Date.now() }));
    const row = (env) => doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.330', '--current-session', 'sess-1']), env: { HOME: '/nonexistent-home', CLAUDE_PID: String(process.pid), ...env } }).rows.find((r) => r.check === 'mod').detail;
    // 0.5.0 WP4: the guard has a name pattern only with the hunter pack on (off: "spawn guard (idle: no name pattern)")
    assert.match(row({ USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) }), /Running: rules, Bash spill, spawn guard\. Off:/);
    assert.match(row({ USAGE_SAVER_PROFILE: 'safe' }), /Running: rules, Bash spill\. Off:/);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F8

test('F8: a wrapper option cluster ending in a value-taking letter takes the next word (sudo -iu root); long forms too; any command substitution is "unsure" (no trim)', () => {
  const SRC = (c) => core.isSourceViewCommand(c, ['src', 'src-latest'], 'posix');
  for (const c of ['sudo -iu root cat a.c', 'sudo -nu root cat a.c', 'sudo -Eu root sed -n 1,99p x.go', 'sudo --user root cat main.c', 'sudo --user=root cat main.c', 'timeout --signal KILL 30 cat x.c', 'env --unset FOO cat b.go', 'echo $(cat a.c)', 'echo "$(cat a.c)"', 'echo `cat a.c`', 'diff <(cat a) b', 'x=$(cat notes.txt); echo "$x"', "sh -c 'echo $(cat a.c)'", 'cat $(git ls-files)', 'grep x $(find . -name "*.c")', 'echo $(<notes.txt)', 'echo $(']) assert.equal(SRC(c), true, c);
  // B7 review F7: a substitution that feeds no viewer and runs none is a build's or a tool's output.
  for (const c of ['make -j$(nproc)', 'tar czf x.tgz $(date +%F)', 'cd $(git rev-parse --show-toplevel) && make', 'echo $((1+2))']) assert.equal(SRC(c), false, c);
  for (const c of ['sudo -iu root make test', 'sudo -uroot make test', 'sudo -u root make test', "grep -n '$(' notes.txt", 'echo $((1+2)) && make', 'echo \\$(x) && make', 'make test']) assert.equal(SRC(c), false, c);
  assert.equal(core.hasCommandSubstitution("awk '{print $(NF)}' log"), false, 'single quotes are literal');
  // Through the real hook: the substitution's output passes whole; a plain build still spills.
  const base = tmpDir('ms-b8f8-');
  try {
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data') }, cfgDir: path.join(base, 'cfg'), home: base });
    const out = bigOutput(600);
    const call = (command) => h.runHook('post-bash', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_${command.length}`, tool_input: { command }, tool_response: { stdout: out, stderr: '', interrupted: false } }), ctx);
    assert.deepEqual(call('echo $(cat a.c)'), {});
    assert.deepEqual(call('sudo -iu root cat parse.c'), {});
    assert.match(call('make test').hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\]/);
  } finally {
    rm(base);
  }
  // Linear on a pathological command.
  // 0.4.5 FS12 (fix round 2): 1 s idle; over it the loaded bound and one re-run (tests/helpers.mjs timed)
  timed(1000, 'pathological command', () => core.isSourceViewCommand(`echo "${'$('.repeat(50000)}"` + "'".repeat(100000), ['src'], 'posix'));
});

// ---------------------------------------------------------------- F9

test('F9: a 10 MB, 5M-line Bash output is spilled whole (no noise folding) in under 2 s, the file byte for byte; a 10 MB saved output is previewed in under 2 s', () => {
  const base = tmpDir('ms-b8f9-');
  try {
    const data = path.join(base, 'data');
    const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
    const out = 'y\n'.repeat(5 * 1024 * 1024 - 2) + 'POC: leaked 0x41414141\nERROR: done\n';
    assert.ok(out.length > 10 * 1000 * 1000);
    // 0.4.5 FS12 (fix round 2): 2 s idle; over it the loaded bound and one re-run (tests/helpers.mjs timed)
    const r = timed(2000, 'post-bash of 10 MB', () => h.runHook('post-bash', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_big', tool_input: { command: 'yes | head' }, tool_response: { stdout: out, stderr: '', interrupted: false } }), ctx()));
    const view = r.hookSpecificOutput.updatedToolOutput.stdout;
    assert.match(view, /^\[usage-saver\] This output had 10,485,7\d\d characters/);
    assert.match(view, /POC: leaked 0x41414141/, 'the marker line is in the view');
    const file = spillFileOf(view);
    assert.equal(fs.readFileSync(file, 'utf8'), out, 'the whole output, byte for byte');
    const ev = readEvents(data).find((e) => e.component === 'spill' && e.action === 'spill');
    assert.equal(ev.big, true);
    assert.equal(ev.folded, null, 'no noise folding above the bound');
    // Claude Code saved it itself: the preview is built in under 2 s too (lines and evidence computed once).
    const saved = write(path.join(base, 'tool-results', 'big.txt'), Array.from({ length: 1500000 }, (_, i) => (i % 50 === 0 ? `ERROR: failed ${i}` : `ok line ${i}`)).join('\n'));
    const p = timed(2000, 'persisted preview of 1.5M lines', () => h.runHook('post-bash', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_saved', tool_input: { command: './run.sh' }, tool_response: { stdout: 'x'.repeat(2000), stderr: '', interrupted: false, persistedOutputPath: saved } }), ctx()));
    assert.match(p.hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\] \d+ characters, 1500000 lines/);
    // Below the bound noise is still folded (control).
    const small = Array.from({ length: 3000 }, (_, i) => `\x1b[32mok\x1b[0m ${i % 3 ? 'same line' : 'same line'}`).join('\n');
    const f = h.runHook('post-bash', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_small', tool_input: { command: './build.sh' }, tool_response: { stdout: small, stderr: '', interrupted: false } }), ctx());
    assert.ok(f.hookSpecificOutput, 'acted');
    const fe = readEvents(data).filter((e) => e.component === 'spill' && (e.action === 'spill' || e.action === 'fold')).pop();
    assert.ok(fe.folded && fe.folded.ansi > 0, 'folded below the bound');
    assert.equal(fe.big, undefined);
  } finally {
    rm(base);
  }
});

test('F9: the faster evidence paths give the same result: the union pre-test, the whole-text candidates, the newline split (differential); no quadratic run on blank lines', () => {
  let seed = 42;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  const pieces = ['ok', '  POC: x', 'CONTROL: y', 'ERROR: z', 'error[E0308]: m', '    #3 0x4f in f', '==12==ERROR: AddressSanitizer: heap-buffer-overflow', 'Traceback (most recent call last):', '  File "a.py", line 3', 'ValueError', 'FooError: bad', 'exit code 2', '3 passed', 'test result: ok', 'progress 50% ETA 3s', '', '   ', '\t', 'a\rERROR b', 'x\r\rPOC: q', ' ERROR', 'panic: boom', 'goroutine 7 [running]:', 'E   assert 1 == 2', '--- FAIL: TestX', 'Segmentation fault', 'Assertion `x\' failed', 'killed by signal 9', '*** [all] Error 2', 'SUMMARY: AddressSanitizer', 'a.c:3:4: error: no', '  --> src/x.rs:1:2', '✕ test', 'Exit status 1', 'RETURNED CODE 3', 'MARK: here', '   MARK: there'];
  const old = (line, markerRe) => {
    if (typeof line !== 'string' || line === '') return null;
    const custom = !!(markerRe && typeof markerRe.exec === 'function');
    if (custom) {
      markerRe.lastIndex = 0;
      const m = markerRe.exec(line);
      if (m) return { kind: 'marker', index: m.index };
    }
    for (const [kind, re] of core.EVIDENCE_PATTERNS) {
      if (kind === 'marker' && custom) continue;
      const m = re.exec(line);
      if (m) return { kind, index: m.index };
    }
    return null;
  };
  const opts = (markerRe) => ({ maxLineChars: 400, maxEvidenceLines: 1e9, maxEvidenceChars: 1e12, maxMarkerLines: 1e9, maxMarkerChars: 1e12, markerRe });
  for (let k = 0; k < 400; k++) {
    const n = 1 + rnd(60);
    const parts = [];
    for (let i = 0; i < n; i++) parts.push(pieces[rnd(pieces.length)] + (rnd(5) === 0 ? ' tail' : ''));
    const seps = parts.map(() => ['\n', '\r\n', '\n', '\n\n'][rnd(4)]);
    let text = parts.map((p, i) => p + (i < n - 1 || rnd(2) ? seps[i] : '')).join('');
    if (rnd(7) === 0) text += '\r';
    assert.deepEqual(core.splitLines(text), (() => {
      const l = text.split(/\r?\n/);
      if (l.length && l[l.length - 1] === '') l.pop();
      return l;
    })(), JSON.stringify(text));
    const lines = core.splitLines(text);
    for (const markerRe of [null, core.prefixMatcher(['MARK:', 'POC:'])]) {
      for (const l of lines) assert.deepEqual(core.evidenceMatch(l, markerRe), old(l, markerRe), JSON.stringify(l));
      assert.deepEqual(core.extractEvidence(lines, { ...opts(markerRe), text }), core.extractEvidence(lines, opts(markerRe)), JSON.stringify(text));
    }
  }
  // A long run of blank lines and spaces: one linear scan (no line-crossing backtracking).
  const blank = 'POC: start\n' + ' \n'.repeat(1500000) + '\n'.repeat(1500000) + '\t\n'.repeat(500000);
  // 0.4.5 FL6 (fix round 2): 1.5 s idle (one linear scan of 3.5M lines); over it the loaded bound and one re-run
  const c = timed(1500, 'evidence scan of 3.5M blank lines', () => core.evidenceCandidates(blank, core.splitLines(blank), null));
  assert.deepEqual(c, [0], 'only the marker line is a candidate');
  // A marker matcher without a prefix list: every line is tested (null).
  assert.equal(core.evidenceCandidates('a\nb', ['a', 'b'], /x/), null);
  // shape above the bound (the whole-text scan): every evidence line outside the head and tail is in the view.
  const big = Array.from({ length: 60000 }, (_, i) => (i % 997 === 0 ? `FAILED test_${i}` : `line ${i} ${'.'.repeat(30)}`)).join('\n');
  assert.ok(big.length > shape.BASH.bigChars);
  const o = { minChars: 12000, tight: false, noise: false, markerRe: core.prefixMatcher(['POC:']), headLines: 40, tailLines: 30, maxLineChars: 400, maxEvidenceLines: 150, maxEvidenceChars: 8000, maxMarkerLines: 100, maxMarkerChars: 6000, path: '/x/out.txt' };
  const sb = shape.shapeBash(big, o);
  const want = [];
  for (let i = 0; i < 60000; i += 997) if (i + 1 > 40 && i + 1 <= 60000 - 30) want.push(i + 1);
  assert.deepEqual(sb.evidence.items.map((x) => x.n), want);
  assert.equal(sb.evidence.kinds.fail, Math.ceil(60000 / 997));
  for (const n of want) assert.ok(sb.view.includes(`${n}: FAILED test_${n - 1}`), String(n));
});

// ---------------------------------------------------------------- F10

test('F10: tool search off as the engine reads it (names and values checked in the 2.1.330 / 2.1.331 binaries): 0/false/no/off, auto:N with N >= 100, CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS unless force; placement defers nothing then', async () => {
  const off = (env) => mod.toolSearchOff(env);
  for (const v of ['false', '0', 'no', 'OFF', ' False ', 'auto:100', 'auto:150', 'auto: 100']) assert.ok(off({ ENABLE_TOOL_SEARCH: v }), v);
  for (const v of [undefined, '', 'true', '1', 'auto', 'auto:0', 'auto:99', 'auto:x', 'force', 'tst']) assert.equal(off({ ENABLE_TOOL_SEARCH: v }), null, String(v));
  assert.ok(off({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' }));
  assert.ok(off({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: 'true', ENABLE_TOOL_SEARCH: 'auto' }));
  assert.equal(off({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', ENABLE_TOOL_SEARCH: 'force' }), null, 'force wins');
  assert.equal(off({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '' }), null);
  for (const [env, want] of [[{ ENABLE_TOOL_SEARCH: 'auto:100' }, undefined], [{ ENABLE_TOOL_SEARCH: 'no' }, undefined], [{ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' }, undefined], [{ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', ENABLE_TOOL_SEARCH: 'force' }, true], [{ ENABLE_TOOL_SEARCH: 'auto:99' }, true]]) {
    const s = setup({ interactive: true, version: '2.1.330', env });
    await start(s);
    const d = await s.hooks['tool.describe'](s.$, deepFreeze({ tool: 'Artifact', description: 'x'.repeat(20000), provider: ENGINE }), async () => ({ description: 'x' }));
    assert.equal(d.isDeferred, want, JSON.stringify(env));
  }
  // The new variable is read by a literal $.env.get line (authoring rule: literal names).
  assert.match(fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8'), /\$\.env\.get\('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'\)/);
});

// ---------------------------------------------------------------- F11

test('F11: --served --deep prints the terminal command instead of running the tests (the mod stops the doctor after 15 s)', () => {
  const base = tmpDir('ms-b8f11-');
  try {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'doctor.mjs'), '--data', path.join(base, 'data'), '--served', '--deep'], { encoding: 'utf8', env: isolatedEnv(base), timeout: 60000 });
    assert.ok(Date.now() - t0 < 10000, 'no test run');
    assert.match(r.stdout, /deep: the shipped unit tests take about 25 s, .*in a terminal: cd ".*" && node --test tests\/\*\.test\.mjs/);
    assert.doesNotMatch(r.stdout, /deep: shipped unit tests (pass|FAIL)/);
    assert.equal(doctor.DEEP_COMMAND, `cd "${ROOT}" && node --test tests/*.test.mjs`);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F12

test('F12: every command hook logs its duration (hook name and ms only); the doctor shows p50/p90 per hook over the last sessions and flags a hook waited on with p90 over 1 s', () => {
  const base = tmpDir('ms-b8f12-');
  try {
    const data = path.join(base, 'data');
    const env = isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data });
    for (let i = 0; i < 3; i++) {
      const input = JSON.stringify(hookInput({ cwd: base, session_id: 'dur-1', agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_${i}`, tool_input: { command: 'ls' }, tool_response: { stdout: 'short', stderr: '', interrupted: false } }));
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'post-bash'], { input, encoding: 'utf8', env, timeout: 20000 });
      assert.equal(r.stdout, '{}');
    }
    const durs = readEvents(data).filter((e) => e.component === 'hook' && e.action === 'duration');
    assert.equal(durs.length, 3);
    for (const d of durs) {
      assert.deepEqual(Object.keys(d).sort(), ['action', 'component', 'hook', 'ms', 'session', 'ts']);
      assert.equal(d.hook, 'post-bash');
      assert.ok(Number.isInteger(d.ms) && d.ms > 0 && d.ms < 20000, String(d.ms));
    }
    // In-process calls through main() time from their own start; nothing is logged with telemetry off.
    assert.equal(h.noteDuration({ loaded: { config: { telemetry: { enabled: false } } }, dataDir: data }, 'post-bash', {}, 5), false);
    assert.equal(h.noteDuration({ loaded: null, dataDir: data }, 'post-bash', {}, 5), false);
    assert.equal(h.noteDuration({ loaded: { config: { telemetry: { enabled: true } } }, dataDir: data, io: { now: () => Date.now() } }, 'no-such-hook', {}, 5), false);
    // p50 / p90 (nearest rank) over the last N sessions; async hooks shown, never flagged.
    const at = Date.now();
    const rows = [];
    for (let sidx = 0; sidx < 25; sidx++) for (let k = 1; k <= 10; k++) rows.push({ hook: 'post-bash', ms: sidx < 5 ? 9000 : k * 10, session: `s${sidx}`, at: at - (25 - sidx) * 1000 });
    for (let k = 1; k <= 10; k++) rows.push({ hook: 'mod-check', ms: k * 500, session: 's24', at });
    const stats = doctor.hookDurationStats(rows);
    assert.equal(stats.sessions, 20, 'the last 20 sessions');
    const pb = stats.hooks.find((x) => x.hook === 'post-bash');
    assert.deepEqual([pb.n, pb.p50, pb.p90], [200, 50, 90], 'the 5 oldest (slow) sessions are out');
    assert.deepEqual(stats.slow, [], 'mod-check (async, p90 4.5 s) is not flagged');
    assert.equal(stats.hooks.find((x) => x.hook === 'mod-check').async, true);
    const slow = doctor.hookDurationStats([...rows, ...Array.from({ length: 10 }, (_, k) => ({ hook: 'session-start', ms: k < 8 ? 100 : 1500, session: 's24', at }))]);
    assert.deepEqual(slow.slow.map((x) => x.hook), ['session-start']);
    // The doctor row: ok with the figures; warn naming the hook, with a fix line.
    let d = doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.330']), env: { HOME: '/nonexistent-home' } });
    const row = d.rows.find((r) => r.check === 'hook duration');
    assert.equal(row.level, 'ok');
    assert.match(row.detail, /^p50 \/ p90 over the last 1 session\(s\): post-bash \d+ \/ \d+ ms \(3\)$/);
    fs.appendFileSync(path.join(data, 'events.jsonl'), Array.from({ length: 10 }, (_, k) => JSON.stringify({ ts: new Date().toISOString(), session: 'dur-2', component: 'hook', action: 'duration', hook: 'subagent-start', ms: k < 5 ? 80 : 1800 })).join('\n') + '\n');
    d = doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.330']), env: { HOME: '/nonexistent-home' } });
    const warn = d.rows.find((r) => r.check === 'hook duration');
    assert.equal(warn.level, 'warn');
    assert.match(warn.detail, /over 1000 ms at p90: subagent-start$/);
    assert.match(warn.fix, /delays every call it runs on/);
    assert.equal(d.overall, 'YELLOW');
    assert.ok(d.hookDurations.hooks.length >= 2);
    // A fresh data folder: a note, still GREEN.
    const fresh = doctor.diagnose({ args: doctor.parseArgs(['--data', path.join(base, 'none'), '--engine-version', '2.1.330']), env: { HOME: '/nonexistent-home' } });
    assert.equal(fresh.rows.find((r) => r.check === 'hook duration').level, 'note');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F13

test('F13: AskUserQuestion is never removable, in every profile, even when the engine keeps it in front', async () => {
  assert.equal(diet.REMOVABLE.includes('AskUserQuestion'), false);
  assert.equal(diet.removable('AskUserQuestion', ENGINE), false);
  const d = diet.decideAgent({ mode: 'keep-list', skillListing: 'names-only', kind: 'teammate', factsKnown: true, fullPool: true, front: ['AskUserQuestion', 'Agent'] });
  assert.equal(diet.offerRemoves(d, 'AskUserQuestion', ENGINE), false);
  assert.equal(diet.offerRemoves(d, 'Agent', ENGINE), true, 'control');
  // A decision persisted before this fix that listed it in front: still offered.
  const legacy = diet.parseDecision(JSON.stringify({ v: 1, mode: 'keep-list', skillListing: 'keep', removal: true, keeps: [], front: ['AskUserQuestion', 'Agent'], why: {} }));
  assert.equal(diet.offerRemoves(legacy, 'AskUserQuestion', ENGINE), false);
  for (const profileName of ['standard', 'strong', 'safe']) {
    const s = setup({ profileName, version: '2.1.330' });
    await start(s);
    await spawnGp(s, 'ag1');
    assert.equal((await offerAs(s, 'AskUserQuestion', 'ag1')).isOffered, true, profileName);
    if (profileName === 'strong') assert.equal((await offerAs(s, 'Agent', 'ag1')).isOffered, false, 'control: STRONG removes Agent');
  }
});
