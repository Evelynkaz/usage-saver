// WP6 item 1: the session-start switches are set before the heartbeat scan (which only labels a log line), in
// SET_ORDER (the window where the profile sets one, then the TTL switch, then the rest); the decisions keep SWITCHES order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };
const WINDOW = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const TTL = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL';
const COUNTDOWN = 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER';
const never = () => new Promise(() => {});

// `$` with fs.list of the heartbeat folder replaced; `counter.n` counts the calls on it.
function withList($, impl, counter) {
  return { ...$, fs: { ...$.fs, list: (p, ...rest) => {
    if (/^\/data\/state\/?$/.test(String(p))) {
      if (counter) counter.n += 1;
      if (impl) return impl(p, ...rest);
    }
    return $.fs.list(p, ...rest);
  } } };
}

// `$` whose 3000 ms session deadline never fires by itself (a loaded machine cannot make it a true timeout); the
// shorter waits, such as the heartbeat scan's own bound, fire after their scaled time as usual.
function calm($) {
  return { ...$, clock: { ...$.clock, after: (ms, fn) => (ms >= 3000 ? { cancel() {} } : $.clock.after(ms, fn)) } };
}

async function start($, f, e = headless, now = 1_000_000) {
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const before = f.sets.length;
  await runStart(hooks, $, e);
  const lines = modLines(st, f.written);
  return { st, sets: f.sets.slice(before), life: lines.filter((x) => x.component === 'lifecycle') };
}

test('a heartbeat folder listing that never settles does not stop the switches from being set', async () => {
  const files = { ...KEEP };
  const base = fake({ env: { ...DATA }, files });
  const ok = await start(base.$, base);
  const want = ok.sets.map((s) => s[0]).sort();
  assert.ok(want.length >= 3 && want.includes(WINDOW), want.join());
  const f = fake({ env: { ...DATA }, files });
  const r = await start(calm(withList(f.$, never)), f);
  assert.deepEqual(r.sets.map((s) => s[0]).sort(), want);
  const applied = r.life.find((x) => x.action === 'applied');
  assert.ok(applied, 'an applied line');
  assert.deepEqual([...applied.set].sort(), want);
  assert.ok(r.st.sessionPlan.decisions.filter((d) => d.action === 'set').every((d) => d.result === 'set'));
});

test('the set calls come in SET_ORDER; the decisions stay in SWITCHES order', async () => {
  const f = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, files: { ...KEEP } });
  const r = await start(f.$, f, interactive);
  const names = r.sets.map((s) => s[0]);
  assert.deepEqual(names.slice(0, 3), [WINDOW, TTL, COUNTDOWN], names.join());
  const order = (a) => a.map((n) => lc.SWITCH_NAMES.indexOf(n));
  const dec = r.st.sessionPlan.decisions.map((d) => d.name);
  assert.deepEqual(dec, lc.SWITCH_NAMES.filter((n) => dec.includes(n)), 'decisions in SWITCHES order');
  assert.ok(order(dec).every((x, i, a) => i === 0 || a[i - 1] < x));
  // No window set by the profile: the TTL comes first.
  const g = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } });
  const s = await start(g.$, g, interactive);
  const n2 = s.sets.map((x) => x[0]);
  assert.ok(!n2.includes(WINDOW), n2.join());
  assert.equal(n2[0], TTL, n2.join());
});

test('SET_ORDER holds exactly the nine switch names, each once, window first, the main lifetime second and the helper TTL third', () => {
  assert.equal(lc.SET_ORDER.length, 9);
  assert.deepEqual([...lc.SET_ORDER].sort(), [...lc.SWITCH_NAMES].sort());
  assert.equal(new Set(lc.SET_ORDER).size, 9);
  assert.deepEqual(lc.SET_ORDER.slice(0, 3), [WINDOW, 'CLAUDE_CODE_PROMPT_CACHE_TTL', TTL]);
  assert.ok(Object.isFrozen(lc.SET_ORDER));
});

test('a deadline that passes after the first set: the window is set, the call in flight is not confirmed, the rest are not-set with the note', async () => {
  const f = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, files: { ...KEEP } });
  let n = 0;
  const $ = { ...f.$, env: { ...f.$.env, set: (a, b) => (++n === 2 ? never() : f.$.env.set(a, b)) } };
  const r = await start($, f, interactive);
  const dec = Object.fromEntries(r.st.sessionPlan.decisions.map((d) => [d.name, d]));
  assert.equal(dec[WINDOW].result, 'set');
  assert.notEqual(dec[TTL].result, 'set');
  for (const name of [COUNTDOWN, 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION']) {
    assert.equal(dec[name].result, 'not-set', name);
    assert.match(dec[name].note, /session-start deadline passed first/);
  }
  assert.deepEqual(r.sets.map((s) => s[0]), [WINDOW], 'only the window reached the engine');
});

test('F5 through the new order: another process\'s value is logged inherited; with that read hanging it is the user\'s, nothing is set for it, the rest are set', async () => {
  const other = { heartbeat: 1, pid: '777', session: 'parent', atMs: 1, switches: { [WINDOW]: { action: 'set', value: '333000', result: 'set' }, [COUNTDOWN]: { action: 'set', value: 'off', result: 'set' } } };
  const files = { ...KEEP, '/data/state/mod-pid-777.json': JSON.stringify(other) };
  const env = { ...DATA, [WINDOW]: '333000', [COUNTDOWN]: 'off' };
  const f = fake({ env, files });
  const r = await start(f.$, f);
  assert.deepEqual(r.life.filter((x) => x.action === 'inherited').map((x) => `${x.name}:${x.source}`), [`${WINDOW}:process 777`, `${COUNTDOWN}:process 777`]);
  assert.equal(r.life.filter((x) => x.action === 'respected-user-value').length, 0);
  const g = fake({ env, files });
  const h = await start(calm(withList(g.$, never)), g);
  assert.equal(h.life.filter((x) => x.action === 'inherited').length, 0);
  assert.deepEqual(h.life.filter((x) => x.action === 'respected-user-value').map((x) => x.name).sort(), [COUNTDOWN, WINDOW].sort());
  assert.deepEqual(h.sets.map((s) => s[0]).sort(), r.sets.map((s) => s[0]).sort());
  assert.ok(h.sets.length >= 1);
});

test('no heartbeat folder listing happens before next(e) when no switch variable is set', async () => {
  const f = fake({ env: { ...DATA }, files: { ...KEEP } });
  const counter = { n: 0 };
  const $ = withList(f.$, null, counter);
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  let atNext = null;
  await hooks['session.start']($, headless, async (x) => {
    atNext = counter.n;
    return { cwd: x.cwd };
  });
  assert.equal(atNext, 0);
  assert.ok(st.sessionPlan.decisions.some((d) => d.result === 'set'));
});

test('lifecycle/applied carries firstSetMs, a non-negative number', async () => {
  const f = fake({ env: { ...DATA }, files: { ...KEEP } });
  const r = await start(f.$, f);
  const applied = r.life.find((x) => x.action === 'applied');
  assert.equal(typeof applied.firstSetMs, 'number');
  assert.ok(applied.firstSetMs >= 0 && Number.isFinite(applied.firstSetMs));
});

test('tagInherited relabels only respect/env decisions named in inherited; never a set', () => {
  const env = { [COUNTDOWN]: 'off', [WINDOW]: '333000' };
  const ds = [
    { name: WINDOW, action: 'set', value: '433000', source: 'env' },
    { name: COUNTDOWN, action: 'respect', source: 'env', value: 'off' },
    { name: 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', action: 'respect', source: 'env', value: 'true' },
    { name: TTL, action: 'respect', source: 'settings subagentPromptCacheTtl', value: '1h' },
    { name: 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', action: 'kept', source: 'env', value: '0' },
  ];
  const before = JSON.stringify(ds);
  const out = lc.tagInherited(ds, { [COUNTDOWN]: '777', [WINDOW]: '777', [TTL]: '777', CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '777' }, env);
  assert.equal(JSON.stringify(ds), before, 'the input is not changed');
  assert.deepEqual(out.map((d) => d.action), ['set', 'inherited', 'respect', 'respect', 'kept']);
  assert.equal(out[1].source, 'process 777');
  assert.equal(out[1].value, 'off');
});

test('review F5: the heartbeat scan runs after the sets (every set is made when the folder is listed)', async () => {
  const f = fake({ env: { ...DATA, [COUNTDOWN]: 'off' }, files: { ...KEEP } });
  const seen = [];
  const $ = withList(f.$, (p, ...rest) => {
    seen.push(f.sets.length);
    return f.$.fs.list(p, ...rest);
  });
  const r = await start($, f);
  assert.ok(seen.length >= 1, 'the scan ran (a switch variable was set by the user)');
  assert.ok(r.sets.length >= 3);
  assert.deepEqual([...new Set(seen)], [r.sets.length]);
});

test('review F7: an empty window variable (no window asked for) starts no scan', async () => {
  const f = fake({ env: { ...DATA, [WINDOW]: '' } });
  const counter = { n: 0 };
  const r = await start(withList(f.$, null, counter), f);
  assert.equal(counter.n, 0);
  assert.ok(r.sets.length >= 1);
});

test('review F1: sets that spend the budget (virtual clock, 900 ms each) leave no time: the scan is skipped, no error, the window line is kept', async () => {
  const f = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', [WINDOW]: '500000', [COUNTDOWN]: 'off' } });
  let now = 1_000_000;
  const counter = { n: 0 };
  const timed = { ...f.$, env: { ...f.$.env, set: (a, b) => { now += 900; return f.$.env.set(a, b); } } };
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  await runStart(hooks, calm(withList(timed, never, counter)), interactive);
  const lines = modLines(st, f.written);
  assert.deepEqual(lines.filter((x) => x.component === 'error' && x.action === 'session.start'), []);
  assert.ok(lines.some((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === WINDOW));
  assert.ok(f.sets.length >= 3);
  assert.equal(counter.n, 0, 'no time left: the scan did not start');
});

test('review F1: a slow end of the sets and a hanging scan: no session-start error, the user\'s window line is kept', async () => {
  const f = fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', [WINDOW]: '500000', [COUNTDOWN]: 'off' } });
  // Simulated time, no sleeping: the sets resolve at once, and the first one moves the injected clock 2600 ms on, so
  // the sets "end late" (150 ms of the 3000 ms budget are left, less the 250 ms margin the scan keeps back: the scan is
  // skipped or cut by its own bound, never by the outer deadline).
  let jump = 0;
  // The deadlines run on simulated time too: the 3000 ms session deadline never fires by itself here (the injected clock
  // is what says how much of it is spent), every shorter wait fires after its scaled time. The wait lengths asked for
  // are recorded: the scan's bound must be the time left, not its fixed 1000 ms.
  const asked = [];
  const slow = { ...f.$, env: { ...f.$.env, set: (a, b) => { jump = 2600; return f.$.env.set(a, b); } }, clock: { ...f.$.clock, after: (ms, fn) => (asked.push(ms), ms >= 3000 ? { cancel() {} } : f.$.clock.after(ms, fn)) } };
  const st = mod.resetForTest(() => 1_000_000 + jump);
  const { hooks } = capture();
  await runStart(hooks, withList(slow, never), interactive);
  assert.ok(asked.includes(150), `the scan was bound by the time left (150 ms): ${asked.join()}`);
  const lines = modLines(st, f.written);
  assert.deepEqual(lines.filter((x) => x.component === 'error' && x.action === 'session.start'), [], 'no false deadline error');
  assert.ok(lines.some((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === WINDOW), 'the user window is respected in the log');
  assert.ok(f.sets.length >= 3, 'the switches were set');
});
