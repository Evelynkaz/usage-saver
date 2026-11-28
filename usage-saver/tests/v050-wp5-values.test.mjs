// 0.5.0 WP5 round 7 (D9, invariant I5): "your values win". Every variable, setting and flag by which the user fixes the
// compaction point or the cache lifetime is respected (the plugin's switch is not set) and logged once as
// lifecycle/respected-user-value with the NAME of the source and never the value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as core from '../lib/core.mjs';
import { emptyRecord } from '../lib/ledger.mjs';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir, rm, write, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, modLines, apiFor } from './mod-fake.mjs';

const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
// STANDARD sets no window; the keep-window example overlay is the plugin's own window (333000 for Haiku).
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };
const WIN = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const TTL = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL';
const TEAMS = { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' };
const MARK = 'ZZMARK-secret-7781';

async function start(f, e = headless, now = 1_000_000) {
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const before = f.sets.length;
  await runStart(hooks, f.$, e);
  const lines = modLines(st, f.written);
  return { st, lines, sets: Object.fromEntries(f.sets.slice(before)), life: lines.filter((x) => x.component === 'lifecycle') };
}
const respected = (r) => r.life.filter((x) => x.action === 'respected-user-value');
const text = (r) => JSON.stringify(r.lines);

test('DISABLE_COMPACT and CLAUDE_CODE_DISABLE_1M_CONTEXT count as the user deciding the window: not set, logged once with the name, never the value; empty, 0, false, no, off do not count', async () => {
  for (const name of ['DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT']) {
    for (const v of ['1', 'true', 'yes', 'on', MARK]) {
      const r = await start(fake({ env: { ...DATA, [name]: v }, files: KEEP }));
      assert.equal(r.sets[WIN], undefined, `${name}=${v}`);
      const x = respected(r);
      assert.deepEqual(x.map((y) => [y.name, y.source]), [[WIN, `env (related): ${name}`]], `${name}=${v}`);
      assert.ok(x[0].value === null || x[0].value === undefined, 'no value');
      assert.ok(!text(r).includes(MARK), 'the value never reaches a log line');
    }
    for (const v of ['', '0', 'false', 'FALSE', 'no', 'off', ' off ']) {
      const r = await start(fake({ env: { ...DATA, [name]: v }, files: KEEP }));
      assert.equal(r.sets[WIN], '333000', `${name}=${JSON.stringify(v)} is not a choice`);
      assert.deepEqual(respected(r), []);
    }
  }
  // the older name uses the same reading now: DISABLE_AUTO_COMPACT=0 is not "off"
  assert.equal((await start(fake({ env: { ...DATA, DISABLE_AUTO_COMPACT: '0' }, files: KEEP }))).sets[WIN], '333000');
  assert.equal((await start(fake({ env: { ...DATA, DISABLE_AUTO_COMPACT: 'true' }, files: KEEP }))).sets[WIN], undefined);
});

test('the user\'s window from these names is logged under STANDARD too (the policy asks for no window): once, name only', async () => {
  for (const name of ['DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT']) {
    const r = await start(fake({ env: { ...DATA, [name]: MARK } }));
    assert.deepEqual(respected(r).map((y) => y.source), [`env (related): ${name}`]);
    assert.ok(!text(r).includes(MARK));
  }
});

test('settings autoCompactEnabled: false is the user\'s choice (respected, no value logged); true is the default and no choice', async () => {
  const off = await start(fake({ env: DATA, files: KEEP, settings: { autoCompactEnabled: false } }));
  assert.equal(off.sets[WIN], undefined);
  assert.deepEqual(respected(off).map((y) => [y.name, y.source]), [[WIN, 'settings autoCompactEnabled']]);
  assert.ok(respected(off)[0].value === null || respected(off)[0].value === undefined);
  const on = await start(fake({ env: DATA, files: KEEP, settings: { autoCompactEnabled: true } }));
  assert.equal(on.sets[WIN], '333000');
  assert.deepEqual(respected(on), []);
  // not a boolean: not a choice either
  assert.equal((await start(fake({ env: DATA, files: KEEP, settings: { autoCompactEnabled: 'false' } }))).sets[WIN], '333000');
});

test('--autocompact on the command line of the process (/proc/<pid>/cmdline): respected, source "cli --autocompact"; a plain command line sets the window; no readable command line leaves the window unset and says why', async () => {
  for (const cmd of ['claude\u0000--autocompact\u0000300000\u0000', 'claude\u0000--autocompact=300k\u0000', 'claude\u0000-p\u0000--autocompact\u0000']) {
    const r = await start(fake({ env: DATA, files: { ...KEEP, '/proc/4242/cmdline': cmd } }));
    assert.equal(r.sets[WIN], undefined, JSON.stringify(cmd));
    assert.deepEqual(respected(r).map((y) => [y.name, y.source]), [[WIN, 'cli --autocompact']]);
    assert.ok(respected(r)[0].value === null || respected(r)[0].value === undefined);
    assert.ok(!text(r).includes('300000') && !text(r).includes('300k'), 'the flag\'s value is never logged');
  }
  for (const cmd of ['claude\u0000', 'claude\u0000--autocompactx\u0000', 'claude\u0000--model\u0000--autocompact-not\u0000']) {
    const r = await start(fake({ env: DATA, files: { ...KEEP, '/proc/4242/cmdline': cmd } }));
    assert.equal(r.sets[WIN], '333000', JSON.stringify(cmd));
    assert.deepEqual(respected(r), []);
  }
  // unknown: the file is absent, or the process id is not known: the window in force decides (the command line is no veto)
  for (const o of [{ files: { ...KEEP, '/proc/4242/cmdline': null } }, { hookEnv: {}, files: KEEP }]) {
    const r = await start(fake({ env: DATA, ...o }));
    assert.equal(r.sets[WIN], '333000', 'nothing in force shows a user value: the plugin sets its window as the previous build did');
    assert.deepEqual(r.life.filter((x) => x.name === WIN && (x.action === 'not-applied' || x.action === 'respected-user-value')), []);
    assert.equal(r.sets.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'off', 'the other switches still apply');
    // the plain note travels with the decision (heartbeat: profile show, the doctor) and the applied event (the log)
    const applied = r.life.find((x) => x.action === 'applied');
    assert.match(applied.notes[WIN], /command line of this process could not be read/);
    assert.match(applied.notes[WIN], /--autocompact auto/);
    assert.ok(!r.lines.some((x) => x.component === 'error'), 'no problem line for the normal state of such a host');
    // a window the window in force reports as a session value is the user's
    const s = await start(fake({ env: DATA, windowSource: 'settings', ...o }));
    assert.equal(s.sets[WIN], undefined);
    assert.deepEqual(respected(s).map((y) => [y.name, y.source]), [[WIN, 'session override (/autocompact or --autocompact)']]);
    assert.deepEqual(s.life.filter((x) => x.name === WIN && x.action === 'not-applied'), [], 'one window event per start, never two that contradict');
  }
  // neither can be read: left alone, one not-applied
  const f = fake({ env: DATA, files: { ...KEEP, '/proc/4242/cmdline': null } });
  f.$.session.usage = async () => {
    throw new Error('nope');
  };
  const u = await start(f);
  assert.equal(u.sets[WIN], undefined);
  const n = u.life.filter((x) => x.action === 'not-applied' && x.name === WIN);
  assert.equal(n.length, 1);
  assert.match(n[0].reason, /neither the command line of this process nor the window in force could be read/);
  assert.match(n[0].reason, /--autocompact/);
  assert.deepEqual(respected(u), []);
});

test('decideSwitches over the command-line read x the window in force: all twelve cells (action and source)', () => {
  const U = lc.UNKNOWN;
  const SESSION = 'session override (/autocompact or --autocompact)';
  const cell = (cliWindow, windowSource) => {
    const d = lc.decideSwitches({ desired: [{ name: WIN, value: 433000, rule: 'r' }], env: {}, settings: {}, windowSource, sessionId: 's', cliWindow }).find((x) => x.name === WIN);
    return [d.action, d.source];
  };
  const table = [
    [true, 'settings', 'respect', 'cli --autocompact'], [true, 'env', 'respect', 'cli --autocompact'], [true, 'model-default', 'respect', 'cli --autocompact'], [true, U, 'respect', 'cli --autocompact'],
    [false, 'settings', 'respect', SESSION], [false, 'env', 'respect', 'env'], [false, 'model-default', 'set', undefined], [false, U, 'unknown', undefined],
    [U, 'settings', 'respect', SESSION], [U, 'env', 'respect', 'env'], [U, 'model-default', 'set', undefined], [U, U, 'unknown', undefined],
  ];
  for (const [c, w, action, source] of table) assert.deepEqual(cell(c, w), [action, source], `cli ${String(c)} / window ${w}`);
  assert.equal(table.length, 12);
  // the unknown decision names both reads; the set decision with an unreadable command line carries the plain note
  const both = lc.decideSwitches({ desired: [{ name: WIN, value: 1, rule: 'r' }], settings: {}, windowSource: U, cliWindow: U }).find((x) => x.name === WIN);
  assert.match(both.note, /neither the command line of this process nor the window in force could be read: a --autocompact value may exist/);
  const set = lc.decideSwitches({ desired: [{ name: WIN, value: 1, rule: 'r' }], settings: {}, windowSource: 'model-default', cliWindow: U }).find((x) => x.name === WIN);
  assert.match(set.note, /the command line of this process could not be read; the window in force showed no session value \(a --autocompact auto would not be seen here\)/);
  const none = lc.decideSwitches({ desired: [{ name: WIN, value: 1, rule: 'r' }], settings: {}, windowSource: 'model-default', cliWindow: false }).find((x) => x.name === WIN);
  assert.equal(none.note, undefined);
});

test('one window event per session start: a flag on the command line plus a session value in force is one respected event, an unreadable command line plus one is one too', async () => {
  const flag = await start(fake({ env: DATA, windowSource: 'settings', files: { ...KEEP, '/proc/4242/cmdline': 'claude\u0000--autocompact\u0000300000\u0000' } }));
  assert.deepEqual(respected(flag).map((y) => y.source), ['cli --autocompact']);
  const unread = await start(fake({ env: DATA, windowSource: 'settings', files: { ...KEEP, '/proc/4242/cmdline': null } }));
  assert.equal(respected(unread).length, 1);
  assert.equal(unread.life.filter((x) => x.name === WIN && x.action === 'not-applied').length, 0);
});

test('under STANDARD a command line with --autocompact and empty settings: exactly one respected event, source "cli --autocompact", no value; with a settings key or the variable too, one event and not the flag', async () => {
  const r = await start(fake({ env: DATA, files: { '/proc/4242/cmdline': 'claude\u0000--autocompact\u0000300000\u0000' } }));
  assert.deepEqual(respected(r).map((y) => [y.name, y.source]), [[WIN, 'cli --autocompact']]);
  assert.ok(respected(r)[0].value === null || respected(r)[0].value === undefined);
  assert.ok(!text(r).includes('300000'));
  const none = await start(fake({ env: DATA }));
  assert.deepEqual(respected(none), [], 'control: no flag, nothing logged');
  // F9: another source found: that one only
  const s = await start(fake({ env: DATA, settings: { autoCompactEnabled: false }, files: { '/proc/4242/cmdline': 'claude\u0000--autocompact\u0000300000\u0000' } }));
  assert.deepEqual(respected(s).map((y) => y.source), ['settings autoCompactEnabled']);
  const e = await start(fake({ env: { ...DATA, DISABLE_COMPACT: '1' }, files: { '/proc/4242/cmdline': 'claude\u0000--autocompact=1\u0000' } }));
  assert.deepEqual(respected(e).map((y) => y.source), ['env (related): DISABLE_COMPACT']);
});

test('CLAUDE_CODE_PROMPT_CACHE_TTL (env) and promptCacheTtl (settings) are the user\'s TTL choice: the plugin\'s subagent TTL switch is not set; logged with the name only', async () => {
  const ctl = await start(fake({ env: { ...DATA, ...TEAMS }, files: KEEP }), interactive);
  assert.equal(ctl.sets[TTL], '1h', 'control: nothing set, the switch is set');
  const env = await start(fake({ env: { ...DATA, ...TEAMS, CLAUDE_CODE_PROMPT_CACHE_TTL: MARK }, files: KEEP }), interactive);
  assert.equal(env.sets[TTL], undefined);
  assert.deepEqual(respected(env).map((y) => [y.name, y.source]), [[TTL, 'env (related): CLAUDE_CODE_PROMPT_CACHE_TTL']]);
  assert.ok(!text(env).includes(MARK));
  const set = await start(fake({ env: { ...DATA, ...TEAMS }, files: KEEP, settings: { promptCacheTtl: '1h' } }), interactive);
  assert.equal(set.sets[TTL], undefined);
  assert.deepEqual(respected(set).map((y) => [y.name, y.source]), [[TTL, 'settings promptCacheTtl']]);
});

test('ENABLE_PROMPT_CACHING_1H_BEDROCK is still respected; its log line says it is deprecated; the other cache names do not say so', async () => {
  const b = await start(fake({ env: { ...DATA, ...TEAMS, ENABLE_PROMPT_CACHING_1H_BEDROCK: '1' }, files: KEEP }), interactive);
  assert.equal(b.sets[TTL], undefined);
  const x = respected(b);
  assert.equal(x.length, 1);
  assert.equal(x[0].source, 'env (related): ENABLE_PROMPT_CACHING_1H_BEDROCK');
  assert.equal(x[0].deprecated, true);
  const o = await start(fake({ env: { ...DATA, ...TEAMS, ENABLE_PROMPT_CACHING_1H: '1' }, files: KEEP }), interactive);
  assert.equal(respected(o)[0].deprecated, undefined);
  assert.deepEqual(lc.DEPRECATED_RELATED, ['ENABLE_PROMPT_CACHING_1H_BEDROCK']);
});

test('each name is logged once per session start: a user with several of them gets one event per switch, naming the first source', async () => {
  const r = await start(fake({ env: { ...DATA, DISABLE_COMPACT: '1', CLAUDE_CODE_DISABLE_1M_CONTEXT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' }, files: KEEP }));
  assert.equal(respected(r).filter((y) => y.name === WIN).length, 1);
});

test('the shipped lists: RELATED holds the new names; the mod reads each by one literal $.env.get line and never sets any of them', () => {
  assert.ok(lc.RELATED[WIN].includes('DISABLE_COMPACT') && lc.RELATED[WIN].includes('CLAUDE_CODE_DISABLE_1M_CONTEXT'));
  assert.ok(lc.RELATED[TTL].includes('CLAUDE_CODE_PROMPT_CACHE_TTL'));
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  for (const n of ['DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'CLAUDE_CODE_PROMPT_CACHE_TTL']) {
    assert.equal(src.split('\n').filter((l) => l.includes(`$.env.get('${n}')`)).length, 1, n);
    // (0.5.0 `ttl.main`: the plugin now sets the main cache lifetime variable itself, by one literal line; the other two are never set)
    if (n !== 'CLAUDE_CODE_PROMPT_CACHE_TTL') assert.ok(!src.includes(`$.env.set('${n}'`), n);
  }
});

test('frontmatterWindow reads an agent definition\'s autoCompactWindow the way Claude Code does: digits, digit groups with _, an exponent form, at least 100000, no maximum; a k / M suffix is not a number; anything else is null', () => {
  const doc = (v) => `---\nname: a\nautoCompactWindow: ${v}\nmodel: haiku\n---\nbody\nautoCompactWindow: 111111\n`;
  assert.equal(core.frontmatterWindow(doc('600000')), 600000);
  assert.equal(core.frontmatterWindow(doc('"600000"')), 600000);
  assert.equal(core.frontmatterWindow(doc('600_000')), 600000);
  assert.equal(core.frontmatterWindow(doc('6e5')), 600000);
  assert.equal(core.frontmatterWindow(doc('6.5E5')), 650000);
  assert.equal(core.frontmatterWindow(doc('1e+6')), 1000000);
  assert.equal(core.frontmatterWindow(doc('600000.0')), 600000);
  assert.equal(core.frontmatterWindow(doc('2000000')), 2000000, 'no maximum in the parser: the loop\'s own model window caps it where it is used');
  assert.equal(core.frontmatterWindow(doc('600000 # why')), 600000);
  // groups of three after a 1-3 digit head with ONE kind of separator
  for (const v of ['600,000', '600 000', '600 000', '"600_000"', '1,000,000', '1_000_000']) assert.equal(core.frontmatterWindow(doc(v)), v.includes('1') && v.length > 7 ? 1000000 : 600000, JSON.stringify(v));
  // four rarer forms Claude Code takes: a narrow no-break space (U+202F) between the groups, a leading `+`, a quoted value with
  // spaces round the number, a hex form (0x927C0 = 600000, 0xF4240 = 1000000)
  assert.equal(core.frontmatterWindow(doc('600 000')), 600000);
  assert.equal(core.frontmatterWindow(doc('1 000 000')), 1000000);
  assert.equal(core.frontmatterWindow(doc('+600000')), 600000);
  assert.equal(core.frontmatterWindow(doc('"+600000"')), 600000);
  assert.equal(core.frontmatterWindow(doc('+6e5')), 600000);
  assert.equal(core.frontmatterWindow(doc('"  600000 "')), 600000);
  assert.equal(core.frontmatterWindow(doc("' 600_000 '")), 600000);
  assert.equal(core.frontmatterWindow(doc('0x927C0')), 600000);
  assert.equal(core.frontmatterWindow(doc('0xf4240')), 1000000);
  // F10 (fix round W7): the hex form is a YAML number, so only an UNQUOTED one without a sign counts; a quoted hex form and `+0x...`
  // read as ignored (changed: `"0x927C0"` was 600000, now null: no evidence that Claude Code reads a quoted hex string or a signed one).
  // The `+` is stripped for the decimal forms only; the hex form is tested on the value as written.
  assert.equal(core.frontmatterWindow(doc('0XF4240')), 1000000);
  for (const v of ['"0x927C0"', "'0xf4240'", '+0x927C0', '+0xF4240', '"+0x927C0"']) assert.equal(core.frontmatterWindow(doc(v)), null, JSON.stringify(v));
  // the same minimum for each, and the mixed or malformed forms stay null
  for (const v of ['99 999', '+99999', '"  99999 "', '0x1869F', '0x', '+', '+-600000', '600 000_000', '600  000', '"600000 abc"x', '0x927G0']) assert.equal(core.frontmatterWindow(doc(v)), null, JSON.stringify(v));
  // else the leading-integer prefix: a suffix is cut off, so `600k` reads as 600 (below the minimum); `600000k` as 600000
  assert.equal(core.frontmatterWindow(doc('600000k')), 600000);
  assert.equal(core.frontmatterWindow(doc('600000_')), 600000);
  assert.equal(core.frontmatterWindow(doc('"600000.5"')), 600000);
  for (const v of ['600k', '1M', '0.5m', '600K', '99999', 'abc', '', '-5', '1e400', '6e', '_600000', '60_0000', '6000_000', '600,000_000', '600_00', '600000.5']) assert.equal(core.frontmatterWindow(doc(v)), null, v);
  assert.equal(core.frontmatterWindow('no frontmatter\nautoCompactWindow: 600000\n'), null);
  assert.equal(core.frontmatterWindow('---\nname: a\n---\nautoCompactWindow: 600000\n'), null, 'only inside the frontmatter');
  assert.equal(core.frontmatterWindow(null), null);
  // the key, whatever its value (a definition with the key that is not a number is not held back for)
  const key = core.frontmatterHasWindowKey;
  assert.equal(key(doc('600k')), true);
  assert.equal(key(doc('')), true);
  assert.equal(key(doc('600000')), true);
  assert.equal(key('---\nname: a\n---\nautoCompactWindow: 600000\n'), false);
  assert.equal(key('---\nname: a\nmodel: x\n---\n'), false);
  assert.equal(key(null), false);
});

test('the doctor says which of your values the plugin stood back for (names and sources, never a value); no row when it stood back for none', async () => {
  const doctor = await import('../scripts/doctor.mjs');
  const hb = (switches) => ({ pid: '4242', switches });
  const rows = doctor.environmentNotes({ env: { HOME: '/x' }, settings: [], hb: hb({ [WIN]: { action: 'respect', source: 'cli --autocompact' }, [TTL]: { action: 'respect', source: 'env (related): CLAUDE_CODE_PROMPT_CACHE_TTL', value: undefined }, CLAUDE_CODE_TOTAL_TOKENS_REMINDER: { action: 'set', value: 'off' } }) });
  const row = rows.find((r) => r.check === 'your values');
  assert.ok(row, JSON.stringify(rows));
  assert.equal(row.level, 'note');
  assert.match(row.detail, /CLAUDE_CODE_AUTO_COMPACT_WINDOW \(cli --autocompact\)/);
  assert.match(row.detail, /CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL \(env \(related\): CLAUDE_CODE_PROMPT_CACHE_TTL\)/);
  assert.ok(!row.detail.includes('CLAUDE_CODE_TOTAL_TOKENS_REMINDER'), 'a value the plugin set is not listed');
  assert.equal(doctor.environmentNotes({ env: { HOME: '/x' }, settings: [], hb: hb({ [WIN]: { action: 'set', value: '333000' } }) }).find((r) => r.check === 'your values'), undefined);
  // a window set while the command line could not be read: the plain note, and the way out (the variable or a settings key)
  const note = 'the command line of this process could not be read; the window in force showed no session value (a --autocompact auto would not be seen here)';
  const nrow = doctor.environmentNotes({ env: { HOME: '/x' }, settings: [], hb: hb({ [WIN]: { action: 'set', value: '333000', result: 'set', note } }) }).find((r) => r.check === 'your values');
  assert.ok(nrow && nrow.level === 'note');
  assert.match(nrow.detail, /command line of this process could not be read/);
  assert.match(nrow.detail, /CLAUDE_CODE_AUTO_COMPACT_WINDOW or a settings key/);
  assert.ok(!nrow.detail.includes('333000'));
});

test('profile show lists the plain note under a window set while the command line could not be read; a window set with the command line read has none', () => {
  const base = tmpDir('ms-m7f-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), path.join(data, 'policy.json'));
    const note = 'the command line of this process could not be read; the window in force showed no session value (a --autocompact auto would not be seen here)';
    const show = (n) => {
      write(path.join(data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 's', atMs: 1, model: 'claude-haiku-5-5', isInteractive: false, switches: { [WIN]: { action: 'set', value: '333000', result: 'set', rule: 'r', ...(n ? { note: n } : {}) } } }));
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, 'show'], { encoding: 'utf8', cwd: base, env: isolatedEnv(base, { CLAUDE_PID: '4242', [WIN]: '333000' }), timeout: 30000 });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    assert.ok(show(note).includes(`      note: ${note}`));
    assert.ok(!show(null).includes('note: the command line'));
  } finally {
    rm(base);
  }
});

// ---- the per-subagent window (an agent definition's own autoCompactWindow)

const history = (n = 16, size = 6000) => {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
};
const DEF = (w) => `---\nname: worker\nmodel: claude-fable-5-2\n${w === null ? '' : `autoCompactWindow: ${w}\n`}---\nDo the work.\n`;

async function agentSetup({ def, spawn = {}, agentId = 'fa' }) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { ...DATA, CLAUDE_PROJECT_DIR: '/proj' }, files: { ...KEEP, '/data/config.json': JSON.stringify({ version: 2 }), ...(def === undefined ? {} : { '/proj/.claude/agents/worker.md': def }) }, agents: [{ id: agentId, contextWindowSize: 1000000 }] });
  await runStart(hooks, f.$, headless);
  assert.equal(f.env[WIN], '333000');
  await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'worker', prompt: 'p', description: 'd', ...spawn }), { agentId, model: 'claude-fable-5-2' });
  const step = (i, cr) => runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: i, agentId, model: 'claude-fable-5-2', effort: 'high', messageCount: 3 + 2 * i }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: cr, cache_creation_input_tokens: 2000 } });
  const compactWith = async () => {
    const e = Object.freeze({ trigger: 'auto', agentId, messages: history() });
    const sent = [];
    apiFor(f.$, e);
    const returned = await hooks['session.compact'](f.$, e, async (x) => (sent.push(x), { messages: [], tokensBefore: 1, tokensAfter: 1 }));
    return { sent, returned };
  };
  return { st, hooks, f, step, compactWith };
}
const ownWindowEvents = (a) => modLines(a.st, a.f.written).filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.source === 'agent definition autoCompactWindow');

test('a subagent whose definition sets autoCompactWindow: its loop is skipped until THAT window (600000), not the cell\'s 433000; the event is logged once with the name only; without the setting the loop passes at the same size', async () => {
  // 390000 tokens: past the cell's own firing point (433000 - 33000 - 20000 = 380000), well below 600000's
  const ctl = await agentSetup({ def: DEF(null) });
  await ctl.step(0, 388000);
  const c = await ctl.compactWith();
  assert.equal(c.sent.length, 1, 'control: no setting in the definition, the loop is at the cell\'s own firing point: passes');
  assert.deepEqual(ownWindowEvents(ctl), []);

  const a = await agentSetup({ def: DEF('600000') });
  await a.step(0, 388000);
  const r = await a.compactWith();
  assert.equal(r.sent.length, 0);
  assert.match(r.returned.skip, /own window \(600000\)/);
  await a.step(1, 389000);
  const r2 = await a.compactWith();
  assert.equal(r2.sent.length, 0);
  const ev = ownWindowEvents(a);
  assert.equal(ev.length, 1, 'once per agent');
  assert.equal(ev[0].name, WIN);
  assert.ok(ev[0].value === null || ev[0].value === undefined, 'no value');
  assert.ok(!JSON.stringify(ev).includes('600000'));
});

test('a definition window at or below the floor changes nothing for the skip (Claude Code takes the lowest), yet it is still logged as the user\'s; an unreadable value is no choice', async () => {
  const low = await agentSetup({ def: DEF('200000') });
  await low.step(0, 300000);
  assert.equal((await low.compactWith()).sent.length, 1, 'no skip: the agent\'s own window is below the floor');
  assert.equal(ownWindowEvents(low).length, 1);
  // control for the next test: no key at all, the plugin waits for the cell's own window
  const none = await agentSetup({ def: DEF(null) });
  await none.step(0, 300000);
  assert.match((await none.compactWith()).returned.skip, /own window \(433000\)/);
});

const notReadable = (a) => modLines(a.st, a.f.written).filter((x) => x.component === 'lifecycle' && x.action === 'not-applied' && x.name === WIN && /autoCompactWindow/.test(x.reason || ''));

test('a definition with an autoCompactWindow key Claude Code ignores (a suffix form, a word, a value below the minimum): it has no effect, so the cell\'s hold-back stands as before; one note per agent type with the true reason, never the value, and no choice of the user\'s claimed', async () => {
  for (const v of ['banana', '600k', '1M', '0.5m', '99999', '']) {
    const bad = await agentSetup({ def: DEF(v) });
    await bad.step(0, 300000);
    const r = await bad.compactWith();
    assert.match(r.returned.skip, /own window \(433000\)/, `${JSON.stringify(v)}: held back for the cell's window as before`);
    await bad.compactWith();
    assert.deepEqual(ownWindowEvents(bad), [], 'not logged as the user\'s window');
    const n = notReadable(bad);
    assert.equal(n.length, 1, `${JSON.stringify(v)}: once`);
    assert.match(n[0].reason, /not a value Claude Code reads \(a plain number of at least 100000\): it has no effect; the plugin waits for its cell's window as before/);
    if (v) assert.ok(!JSON.stringify(n).includes(v), 'never the value');
  }
  // a second agent of the same type: still one note in all
  const a = await agentSetup({ def: DEF('banana') });
  await a.step(0, 300000);
  await a.compactWith();
  await runSpawn(a.hooks, a.f.$, Object.freeze({ subagentType: 'worker', prompt: 'p', description: 'd' }), { agentId: 'fb', model: 'claude-fable-5-2' });
  const e = Object.freeze({ trigger: 'auto', agentId: 'fb', messages: history() });
  apiFor(a.f.$, e);
  await a.hooks['session.compact'](a.f.$, e, async () => ({ messages: [], tokensBefore: 1, tokensAfter: 1 }));
  assert.equal(notReadable(a).length, 1, 'once per agent type');
});

test('an agent that comes from a plugin (its type holds a colon) is held back for its cell\'s window exactly as before; one note per agent type says its own window cannot be seen', async () => {
  const held = await agentSetup({ def: DEF(null) });
  await held.step(0, 350000);
  assert.equal((await held.compactWith()).sent.length, 0, 'control: a user\'s agent without its own window waits for the cell\'s window');
  assert.deepEqual(notReadable(held), []);
  const plug = await agentSetup({ def: DEF(null), spawn: { subagentType: 'acme:worker' } });
  await plug.step(0, 350000);
  const r = await plug.compactWith();
  assert.equal(r.sent.length, 0);
  assert.match(r.returned.skip, /own window \(433000\)/);
  await plug.compactWith();
  const n = modLines(plug.st, plug.f.written).filter((x) => x.component === 'lifecycle' && x.action === 'not-applied' && x.name === WIN && /comes from a plugin/.test(x.reason || ''));
  assert.equal(n.length, 1, 'once per agent type');
  assert.match(n[0].reason, /this agent comes from a plugin: its own autoCompactWindow, if it has one, cannot be seen; the plugin waits for its cell's window as before/);
  assert.deepEqual(ownWindowEvents(plug), []);
});

test('a teammate whose own window is at or below the process window is logged as the user\'s once per agent type (it is the value in force)', async () => {
  const a = await agentSetup({ def: DEF('200000'), spawn: { isTeammate: true, name: 'mate' }, agentId: 'tm' });
  await a.step(0, 150000);
  await a.compactWith();
  await a.compactWith();
  assert.equal(ownWindowEvents(a).length, 1);
  assert.ok(ownWindowEvents(a)[0].value === null || ownWindowEvents(a)[0].value === undefined);
  assert.ok(!JSON.stringify(ownWindowEvents(a)).includes('200000'));
  assert.deepEqual(modLines(a.st, a.f.written).filter((x) => x.action === 'not-applied' && /agent definition/.test(x.reason || '')), [], 'the "lowest" note is for a window above the process window');
  // a second teammate of the same type: no second event
  await runSpawn(a.hooks, a.f.$, Object.freeze({ subagentType: 'worker', prompt: 'p', description: 'd', isTeammate: true, name: 'mate2' }), { agentId: 'tm2', model: 'claude-fable-5-2' });
  const e = Object.freeze({ trigger: 'auto', agentId: 'tm2', messages: history() });
  apiFor(a.f.$, e);
  await a.hooks['session.compact'](a.f.$, e, async () => ({ messages: [], tokensBefore: 1, tokensAfter: 1 }));
  assert.equal(ownWindowEvents(a).length, 1, 'once per agent type');
});

test('a teammate with such a definition gets a not-applied note (the process window is lower and Claude Code takes the lowest), once', async () => {
  const a = await agentSetup({ def: DEF('600000'), spawn: { isTeammate: true, name: 'mate' }, agentId: 'tm' });
  await a.step(0, 300000);
  await a.compactWith();
  await a.compactWith();
  const notes = modLines(a.st, a.f.written).filter((x) => x.component === 'lifecycle' && x.action === 'not-applied' && x.name === WIN && /agent definition/.test(x.reason || ''));
  assert.equal(notes.length, 1);
  assert.match(notes[0].reason, /lowest/);
  assert.ok(!JSON.stringify(notes).includes('600000'));
});

// ---- the report "a threshold sits above the compaction point" and which variables mean "auto compaction is off"

test('the above-firing-point report: DISABLE_AUTO_COMPACT and DISABLE_COMPACT mean no compaction point (no report); CLAUDE_CODE_DISABLE_1M_CONTEXT does not (compaction still runs at the 200K boundary: reported)', async () => {
  const once = async (extra) => {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { ...DATA, ...extra }, files: { '/data/config.json': JSON.stringify({ version: 2 }) } });
    await runStart(hooks, f.$, headless);
    delete f.env[WIN];
    f.$.session.usage = async () => ({ context: { window: 200000 } });
    const main = { ...emptyRecord('main'), kind: 'main-interactive', model: 'claude-opus-5-5', ctx: 50000, requests: 5 };
    await mod.lifeKnobs(f.$, st, main, 'main-interactive', 1_031_000);
    return st.life.events.filter((x) => x.component === 'rotate' && x.action === 'above-firing-point').length;
  };
  assert.equal(await once({}), 1, 'control: a 200k window with the default thresholds is reported');
  assert.equal(await once({ DISABLE_AUTO_COMPACT: '1' }), 0);
  assert.equal(await once({ DISABLE_COMPACT: '1' }), 0);
  assert.equal(await once({ CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }), 1);
  assert.equal(await once({ DISABLE_COMPACT: '0' }), 1, '0 is not off');
});
