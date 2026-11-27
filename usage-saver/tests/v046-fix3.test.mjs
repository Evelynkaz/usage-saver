// 0.4.6 fix round 3 (FINDINGS-0.4.6.md, "c46b-opus" and "Lead decision, fix round 3"). Each test names its finding id;
// the defect tests fail on the tree before the round (.snapshots/pre-0.4.6-fix3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as L from '../lib/ledger.mjs';
import * as core from '../lib/core.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as h from '../lib/handlers.mjs';
import { DEFAULTS, tmpDir, rm, readEvents, hookInput } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const M = 60000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const MARK = 'ZZMARK-tok-1234';
// 0.5.0 WP3 (setup moved): STANDARD sets no window, so it has no window decision to log; these tests need the window switch asked for
// (a config key), so the user's related variables are respected and logged (the privacy assertions are unchanged).
const WIN_CFG = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 } }) };

// ---------------------------------------------------------------- CB N1 (privacy)

// Everything the mod logged or wrote at session start: events, lines, state/<sid>/mod.json, mod-pid-*.json.
async function startWith(env) {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const f = fake({ env: { ...ENV, ...env }, files: WIN_CFG });
  await runStart(hooks, f.$);
  await new Promise((r) => setTimeout(r, 30));
  const lines = modLines(st, f.written);
  const all = JSON.stringify(lines) + JSON.stringify(st.lines) + JSON.stringify(st.life.events) + JSON.stringify(st.sessionPlan || null) + Object.entries(f.written).map(([k, v]) => `${k}\n${v}`).join('\n');
  return { st, f, lines, all };
}
const respected = (lines, name) => lines.find((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === name);

test('CB N1: a percent override that is short plain text is never logged (events, lines, mod.json, mod-pid); the parsed number in (0,100] is', async () => {
  const r = await startWith({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: MARK });
  const ev = respected(r.lines, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  assert.ok(ev, 'the window switch is left to the user (related variable)');
  assert.equal(ev.value, '<set>');
  assert.equal(r.all.includes('ZZMARK'), false, 'the text appears nowhere the mod wrote');
  assert.ok(Object.keys(r.f.written).some((k) => /mod-pid-|mod\.json/.test(k)), 'the state files were written (and checked)');
  const ok = await startWith({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' });
  assert.equal(respected(ok.lines, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').value, 70);
  for (const v of ['150', '0', `50${MARK}`]) {
    const x = await startWith({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: v });
    const want = v === `50${MARK}` ? 50 : '<set>';
    assert.equal(respected(x.lines, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').value, want, v);
    assert.equal(x.all.includes('ZZMARK'), false, v);
  }
});

test('CB N1: every other environment value the mod logs is what it parses to (a number, a flag word, a TTL, a value the plugin sets), else <set>', async () => {
  const r = await startWith({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: MARK, DISABLE_AUTO_COMPACT: MARK, CLAUDE_CODE_TOTAL_TOKENS_REMINDER: MARK });
  assert.equal(r.all.includes('ZZMARK'), false);
  assert.equal(respected(r.lines, 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER').value, '<set>', 'a switch the user set');
  assert.equal(respected(r.lines, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').value, '<set>', 'a related flag');
  const ok = await startWith({ CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' });
  assert.equal(respected(ok.lines, 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER').value, 'off');
  assert.equal(respected(ok.lines, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').value, '433000', 'the window stays readable for stats --vs-off');
  const flag = await startWith({ DISABLE_AUTO_COMPACT: '1' });
  assert.equal(respected(flag.lines, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').value, '1');
  // The library rule, per variable.
  assert.equal(lc.envValue('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', ' 85 '), 85);
  assert.equal(lc.envValue('DISABLE_AUTO_COMPACT', 'TRUE'), 'true');
  assert.equal(lc.envValue('ENABLE_PROMPT_CACHING_1H', '1'), '1');
  assert.equal(lc.envValue('CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'off'), 'off');
  assert.equal(lc.envValue('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', '1h'), '1h');
  assert.equal(lc.envValue('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', MARK), '<set>');
  assert.equal(lc.envValue('CLAUDE_CODE_ENABLE_AWAY_SUMMARY', ''), '');
  // The 5m-teammate alarm's TTL variable.
  const alarm = lc.teammate5mAlarm({ kind: 'teammate', cw5: 100, related: { ENABLE_PROMPT_CACHING_1H: '1' }, ttlVar: MARK });
  assert.equal(alarm.ttlVar, '<set>');
});

test('CB N1: USAGE_SAVER_PROFILE / _EFFORT / _CONFIG text never reaches a config error or the inert-by-env event', () => {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: null, envConfigText: `{"profile": ${MARK}}`, env: { USAGE_SAVER_PROFILE: MARK, USAGE_SAVER_EFFORT: MARK } });
  const text = JSON.stringify(r);
  assert.equal(text.includes('ZZMARK') || text.includes('zzmark'), false, text);
  assert.ok(r.errors.some((e) => /^USAGE_SAVER_PROFILE: the value set is not one of /.test(e)), r.errors.join(' | '));
  assert.equal(r.errors.some((e) => /USAGE_SAVER_EFFORT/.test(e)), false, "the retired effort variable is not read, so it has no error");
  assert.ok(r.errors.some((e) => /^USAGE_SAVER_CONFIG: not valid JSON \(unexpected token; the text is not shown\); ignored$/.test(e)), r.errors.join(' | '));
  assert.equal(r.config.profile, 'off', 'still inert');
  const base = tmpDir('ms-cbn1-');
  try {
    const data = path.join(base, 'data');
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, USAGE_SAVER_PROFILE: MARK }, cfgDir: path.join(base, 'cfg'), home: base });
    h.runHook('session-start', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup' }), ctx);
    const ev = readEvents(data);
    const inert = ev.find((e) => e.component === 'session' && e.action === 'inert-by-env');
    assert.ok(inert, 'the event is still logged');
    assert.equal(inert.value, '<set>');
    assert.equal(JSON.stringify(ev).toLowerCase().includes('zzmark'), false);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- CB N2

test('CB N2: the main session window read from the session is remembered 10 minutes, then read again (a 1M -> 200k change is reported)', async () => {
  let t = T0;
  const st = mod.resetForTest(() => t);
  const { hooks } = capture();
  const g = fake({ env: { ...ENV } });
  await runStart(hooks, g.$);
  delete g.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  let window = 1000000;
  let reads = 0;
  g.$.session.usage = async () => (reads++, { context: { window } });
  const main = { ...L.emptyRecord('main'), kind: 'main-interactive', model: 'claude-opus-5-5', ctx: 50000, requests: 5 };
  const miss = () => mod.lifeKnobs(g.$, st, main, 'main-interactive', (t += 31000));
  await miss();
  assert.equal(reads, 1);
  window = 200000;
  await miss();
  await miss();
  assert.equal(reads, 1, 'inside 10 minutes: remembered');
  const above = () => st.life.events.filter((x) => x.component === 'rotate' && x.action === 'above-firing-point');
  assert.equal(above().length, 0, 'at 1M nothing is above the point');
  t += 10 * M;
  await miss();
  assert.equal(reads, 2, 'read again after 10 minutes');
  assert.equal(above().length, 1, 'the 200k window is reported');
  assert.deepEqual([above()[0].window, above()[0].point], [200000, 167000]);
});

// ---------------------------------------------------------------- CB N3

test('CB N3: an agents view whose defaults.json read is cut by the interrupt is served again by the loop, not answered "disabled"', async () => {
  const st = mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const r = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  r.$.process.run = async () => ({ stdout: 'LOOP\n', stderr: '', exitCode: 0 });
  await runStart(hooks, r.$);
  const f = fake({ env: ENV });
  const read = f.$.fs.read;
  f.$.fs.read = async (p, o) => {
    if (String(p).endsWith('defaults.json')) throw new Error(`usage-saver: $.fs.read(${p}) aborted`);
    return read(p, o);
  };
  st.cfg = null;
  const before = r.calls['agent.list'] || 0;
  const ac = new AbortController();
  ac.abort();
  const next = Object.assign(async () => ({ text: 'markdown ran' }), { signal: ac.signal });
  const out = await hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:agents', args: '', origin: { kind: 'composer' }, presentation: {} }), next);
  assert.doesNotMatch(String(out.text), /disabled/);
  assert.ok((r.calls['agent.list'] || 0) > before, 'the loop\'s $ served the view');
  // A hook path keeps failing open: getConfig on the same cut read answers null (nothing thrown).
  st.cfg = null;
  assert.equal(await mod.getConfig(f.$, st, Date.now()), null);
  await new Promise((res) => setTimeout(res, 30));
});

// c46b-opus's hostile-value run (its scr/pct.mjs, copied): 23 values of the percent override, with the window switch
// set and not; no text of any of them is logged, and a logged pct is always a number in (0, 100].
test('CB N1 + CO N1: 23 hostile CLAUDE_AUTOCOMPACT_PCT_OVERRIDE values: none is logged as text anywhere; a pct is only ever a number in (0,100]', async () => {
  const vals = ['sk-ant-api03-ZZMARKsecretvalue0123456789', 'ZZMARK-tok-1234', 'ZZMARK', '1e400', '99999999999999999999', '-5', '-0', '50%', '   ', '\t\n', ' 50 ', '', '0x32', 'Infinity', '1e-320', '100.0000001', '100', '50ZZMARK', '50 ZZMARK-secret', 'ZZMARK 50', '５０', '{"ZZMARK":1}', 'NaN'];
  const rec = () => ({ ...L.emptyRecord('as1'), kind: 'subagent-resumed', type: 'general-purpose', model: 'claude-mythos-5-2', effort: 'max', ctx: 200000, requests: 30, contextWindow: 1000000 });
  for (const v of vals) {
    for (const win of ['433000', null]) {
      const st = mod.resetForTest(() => T0);
      const { hooks } = capture();
      const env = { ...ENV, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: v };
      if (win) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = win;
      const f = fake({ env });
      await runStart(hooks, f.$);
      if (!win) delete f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      await mod.lifeKnobs(f.$, st, rec(), 'subagent-resumed', T0);
      await mod.lifeKnobs(f.$, st, { ...L.emptyRecord('main'), kind: 'main-interactive', model: 'claude-haiku-5-5', ctx: 50000, requests: 5 }, 'main-interactive', T0 + 1);
      const all = JSON.stringify(st.life.events) + JSON.stringify(st.lines) + JSON.stringify(modLines(st, f.written)) + Object.values(f.written).join('\n') + JSON.stringify(st.sessionPlan || null);
      const label = `${JSON.stringify(v)} window ${win || 'none'}`;
      assert.equal(all.includes('ZZMARK'), false, label);
      if (v.trim() && v !== '100' && v !== '-5') assert.equal(all.includes(JSON.stringify(v)), false, `${label}: the raw value`);
      for (const e of st.life.events.filter((x) => x.action === 'above-firing-point')) if ('pct' in e) assert.ok(typeof e.pct === 'number' && e.pct > 0 && e.pct <= 100, `${label}: pct ${e.pct}`);
    }
  }
});
