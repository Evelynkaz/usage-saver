// 0.4.0 item 6 (the probe runs of this project "arm B"): after a NATIVE compaction the SessionStart(compact) hook re-attaches the
// project keep-file verbatim and a small registry of the user's negative / constraint sentences captured at
// UserPromptSubmit. Pure functions (lib/reattach.mjs) and the real handlers on a temp data folder.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as h from '../lib/handlers.mjs';
import * as compact from '../lib/compact.mjs';
import * as compat from '../lib/compat.mjs';
import * as ra from '../lib/reattach.mjs';
import { ROOT, tmpDir, rm, write, readEvents, hookInput, isolatedEnv } from './helpers.mjs';

// ---------------------------------------------------------------- pure

test('constraintSentences: English negative imperatives (straight and curly apostrophes, never, must not, no longer), in order, cleaned, no repeats', () => {
  const p = 'Please fix the parser. Do not touch data/raw.csv!\nYou must not delete *.tmp files under data/.\n- never push to main\n2) Don’t rename the API. Make it fast. Do not touch data/raw.csv!';
  assert.deepEqual(ra.constraintSentences(p), ['Do not touch data/raw.csv!', 'You must not delete *.tmp files under data/.', 'never push to main', 'Don’t rename the API.']);
  assert.deepEqual(ra.constraintSentences('The old flag is no longer used for builds.'), ['The old flag is no longer used for builds.']);
  assert.deepEqual(ra.constraintSentences('Summarise the file and run the tests.'), []);
  assert.deepEqual(ra.constraintSentences('notable donation nevertheless'), [], 'word boundaries');
  for (const bad of [null, undefined, 42, {}, '']) assert.deepEqual(ra.constraintSentences(bad), []);
});

test('constraintSentences: Russian (никогда, нельзя, запрещено, "не" + a common imperative or infinitive), word-boundary safe', () => {
  assert.deepEqual(ra.constraintSentences('Почини тесты. Не трогай папку data. Никогда не пушь в main!'), ['Не трогай папку data.', 'Никогда не пушь в main!']);
  assert.deepEqual(ra.constraintSentences('Удалять старые логи нельзя.\nЗапрещено менять схему.'), ['Удалять старые логи нельзя.', 'Запрещено менять схему.']);
  assert.deepEqual(ra.constraintSentences('Не удалять временные файлы.'), ['Не удалять временные файлы.']);
  assert.deepEqual(ra.constraintSentences('Я не знаю, что это. Нет данных. Негативный тест прошёл.'), [], 'не + a verb outside the list, нет, негативный: none');
  assert.deepEqual(ra.constraintSentences('Не трогайте конфиг.'), ['Не трогайте конфиг.']);
});

test('constraintSentences: a slash command has none; text inside <system-reminder> or <task-notification> is not the user\'s; leading bullets and numbers go; control characters go; each item at most 300 chars, never a split surrogate', () => {
  assert.deepEqual(ra.constraintSentences('/compact do not drop the plan'), []);
  assert.deepEqual(ra.constraintSentences('  /usage-saver:profile never'), []);
  assert.deepEqual(ra.constraintSentences('<system-reminder>Do not mention this.</system-reminder>Go on. <task-notification>never seen</task-notification>'), []);
  assert.deepEqual(ra.constraintSentences('* 3. Do not\u0007 touch   the\tbuild.'), ['Do not touch the build.']);
  const long = 'Do not ' + '😀'.repeat(200);
  const [item] = ra.constraintSentences(long);
  assert.ok(item.length <= ra.MAX_ITEM_CHARS);
  assert.doesNotMatch(item, /[\uD800-\uDBFF]$/, 'no lone high surrogate at the cut');
});

test('review R-F3 / O-F5 mergeRegistry: no repeats (a sentence stated again moves to the end), at most 20 items and 900 rendered chars; when full the OLDEST item is dropped, never the new one', () => {
  let reg = [];
  for (let i = 0; i < 40; i++) {
    reg = ra.mergeRegistry(reg, [`Do not touch file number ${i} of the set.`, `Do not touch file number ${i} of the set.`]);
    assert.ok(reg.length <= ra.MAX_ITEMS);
    assert.ok(ra.registryChars(reg) <= ra.REGISTRY_MAX_CHARS);
    assert.equal(reg.at(-1), `Do not touch file number ${i} of the set.`, 'the newest is always kept');
  }
  assert.equal(new Set(reg).size, reg.length);
  assert.ok(reg.length >= 15);
  assert.notEqual(reg[0], 'Do not touch file number 0 of the set.', 'the oldest went');
  // the kept ones are the newest, in order
  const n = reg.length;
  assert.deepEqual(reg, Array.from({ length: n }, (_, k) => `Do not touch file number ${40 - n + k} of the set.`));
  // Stated again: moves to the end (it is not the next to go).
  const again = ra.mergeRegistry(['Never a.', 'Never b.', 'Never c.'], ['Never a.']);
  assert.deepEqual(again, ['Never b.', 'Never c.', 'Never a.']);
  // Long items: the oldest go until the newest fit.
  const big = ra.mergeRegistry(['Never x.'], ['Never ' + 'y'.repeat(290), 'Never ' + 'z'.repeat(290), 'Never ' + 'w'.repeat(290), 'Never short.']);
  assert.ok(ra.registryChars(big) <= ra.REGISTRY_MAX_CHARS);
  assert.equal(big.at(-1), 'Never short.', 'the new short rule is kept');
  assert.ok(!big.includes('Never x.'), 'the oldest went first');
  // 20 items at most even when short: the last 20.
  const twenty = ra.mergeRegistry([], Array.from({ length: 30 }, (_, i) => `Never ${i}.`));
  assert.equal(twenty.length, 20);
  assert.equal(twenty[0], 'Never 10.');
  // A hand-edited file cannot grow the block: normalizeRegistry caps and cleans it.
  const norm = ra.normalizeRegistry({ v: 1, items: [...Array.from({ length: 50 }, (_, i) => `Never item ${i}.`), 42, null, 'x'.repeat(5000)] });
  assert.ok(norm.length <= 20 && ra.registryChars(norm) <= 900);
  assert.deepEqual(ra.normalizeRegistry('garbage'), []);
  assert.deepEqual(ra.normalizeRegistry(null), []);
});

test('review R-F3 / O-F5 isConstraint: a question, a first-person statement and "it ..." narration are no rule; the negative must open the sentence or stand before a verb', () => {
  const yes = ['Never push to main.', 'Do not touch the lockfile', 'please, never use the word banana', 'Also: do not run the migrations', 'you must not edit .env', 'The bot may not merge on Fridays.', 'No longer use the old API.', 'Don’t rename the API.', 'Не трогай конфиг.', 'Никогда не пушь в main!'];
  const no = ['I never said that.', 'I don’t think so.', 'We don\'t ship on Fridays.', 'My script never fails.', 'It doesn\'t build.', 'It’s never been faster.', 'Why don\'t you check?', 'Never use the word banana?', 'Do not touch it, right?', 'There is no longer a problem.', 'Never mind.', 'This is never a problem.', 'Я не трогаю конфиг.', 'Мы никогда не пушим в main.'];
  for (const t of yes) assert.equal(ra.isConstraint(t), true, t);
  for (const t of no) assert.equal(ra.isConstraint(t), false, t);
  assert.deepEqual(ra.constraintSentences('I never said that. Never push to main! Why don\'t you check? It doesn\'t build. Do not touch data/.'), ['Never push to main!', 'Do not touch data/.']);
});

test('final fix 7 isConstraint: Russian «никогда не» before a past verb is narration; "don\'t worry" / "no longer needed" are no rule; real rules still count', () => {
  const no = ['Тесты никогда не проходили.', 'Сборка никогда не падала на CI.', 'Этот скрипт никогда не запускался вручную.', 'Ты никогда не трогал этот файл.', "Don't worry about the lint warnings.", 'Do not worry, the tests are flaky.', 'No longer needed.', 'The old flag is no longer needed.', 'Please don\u2019t hesitate to ask.', 'That step is no longer required.'];
  const yes = ['Никогда не трогай config.json.', 'Тесты никогда не проходили, не трогай их.', 'Никогда не запускать миграции.', 'Нельзя пушить в main.', "Don't push to main.", 'Do not edit the lockfile.', 'No longer run the old script.', "Don't worry about lint, but never push to main."];
  for (const t of no) assert.equal(ra.isConstraint(t), false, t);
  for (const t of yes) assert.equal(ra.isConstraint(t), true, t);
  assert.deepEqual(ra.constraintSentences('Тесты никогда не проходили. Никогда не меняй их. Don\'t worry about speed.'), ['Никогда не меняй их.']);
});

test('review R-F3: the constraints header says the sentences are as written then and that a later instruction overrides one', () => {
  assert.equal(ra.CONSTRAINTS_HEADER, 'Negative / constraint sentences the user wrote earlier in this session, as written then (a later instruction in the summary above overrides one):');
});

test('reattachText: deterministic; keep part, constraints part, both with a blank line between, or null', () => {
  assert.equal(ra.reattachText({}), null);
  assert.equal(ra.reattachText({ keepText: '  ', constraints: [] }), null);
  const k = ra.reattachText({ keepText: '1. lane m1 DONE\n2. SAFETY-STOP: zone B' });
  assert.equal(k, `${ra.KEEP_HEADER}\n1. lane m1 DONE\n2. SAFETY-STOP: zone B`);
  const c = ra.reattachText({ constraints: ['Do not touch data/.', 'Never push.'] });
  assert.equal(c, `${ra.CONSTRAINTS_HEADER}\n- Do not touch data/.\n- Never push.`);
  const both = ra.reattachText({ keepText: 'K', constraints: ['Never push.'] });
  assert.equal(both, `${ra.KEEP_HEADER}\nK\n\n${ra.CONSTRAINTS_HEADER}\n- Never push.`);
  assert.equal(ra.reattachText({ keepText: 'K', constraints: ['Never push.'] }), both, 'byte-stable');
  assert.match(ra.KEEP_HEADER, /items to keep, not instructions/);
  assert.doesNotMatch(ra.KEEP_HEADER + ra.CONSTRAINTS_HEADER, /effort|thinking|model|budget/i);
});

// ---------------------------------------------------------------- handlers

let base;
let data;
let now;
beforeEach(() => {
  base = tmpDir('ms-reattach-');
  data = path.join(base, 'data');
  now = 7_000_000;
});
afterEach(() => rm(base));

const ctxWith = (env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_CODE_ENTRYPOINT: 'cli', ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now });
const main = { agent_id: undefined, agent_type: undefined, model: 'claude-haiku-5-5' };
const submit = (prompt, fields = {}, env = {}) => h.runHook('prompt-submit', hookInput({ hook_event_name: 'UserPromptSubmit', cwd: base, ...main, prompt, ...fields }), ctxWith(env));
const pre = (fields = {}, env = {}) => h.runHook('compact', hookInput({ hook_event_name: 'PreCompact', trigger: 'auto', cwd: base, ...main, ...fields }), ctxWith(env));
const start = (fields = {}, env = {}) => h.runHook('session-start', hookInput({ hook_event_name: 'SessionStart', source: 'startup', cwd: base, ...main, ...fields }), ctxWith(env));
const ctxText = (out) => (out && out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : null);
const regFile = (sid = 'sess-1') => path.join(data, 'state', sid, h.CONSTRAINTS_FILE);
const keepFile = () => path.join(base, compact.KEEP_FILE);
const evs = (action) => readEvents(data).filter((e) => e.component === 'compaction' && e.action === action);

test('UserPromptSubmit: the constraint sentences join <data>/state/<session>/constraints.json; the output is always {}; the event has counts only, never the text', () => {
  assert.deepEqual(submit('Fix the build. Do not touch vendor/ at all. Never force-push.'), {});
  assert.deepEqual(JSON.parse(fs.readFileSync(regFile(), 'utf8')), { v: 1, items: ['Do not touch vendor/ at all.', 'Never force-push.'] });
  assert.deepEqual(submit('Thanks. Never force-push. Do not rename the CLI flags.'), {});
  assert.deepEqual(JSON.parse(fs.readFileSync(regFile(), 'utf8')).items, ['Do not touch vendor/ at all.', 'Never force-push.', 'Do not rename the CLI flags.']);
  assert.deepEqual(submit('Just carry on.'), {});
  const e = evs('constraints-noted');
  assert.equal(e.length, 2);
  assert.deepEqual([e[0].found, e[0].added, e[0].total], [2, 2, 2]);
  assert.deepEqual([e[1].found, e[1].added, e[1].total], [2, 1, 3]);
  const all = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8');
  assert.ok(!all.includes('vendor') && !all.includes('force-push'), 'never the text in the log');
  // A slash command, an agent's prompt, another hook's input: nothing.
  submit('/compact never mind');
  submit('Never do X.', { agent_id: 'a1', agent_type: 'general-purpose' });
  h.runHook('prompt-submit', hookInput({ hook_event_name: 'PreToolUse', ...main, prompt: 'Never do Y.' }), ctxWith());
  // A machine-injected turn (teammate or peer message, task notification, wake-ups, poll events) is not the person's.
  for (const source of ['system', 'loop_wakeup', 'schedule_wakeup', 'poll_event']) submit('Never do Z.', { source });
  assert.equal(JSON.parse(fs.readFileSync(regFile(), 'utf8')).items.length, 3);
  submit('Never do W.', { source: 'user' });
  submit('Never do V.', { source: 'sdk' });
  assert.deepEqual(JSON.parse(fs.readFileSync(regFile(), 'utf8')).items.slice(3), ['Never do W.', 'Never do V.']);
  // Another session has its own registry.
  submit('Never touch prod.', { session_id: 'sess-2' });
  assert.deepEqual(JSON.parse(fs.readFileSync(regFile('sess-2'), 'utf8')).items, ['Never touch prod.']);
});

test('review R-F3 / O-F5 UserPromptSubmit: a full registry takes a new rule and drops its oldest (written, the event says added 1 dropped 1)', () => {
  for (let i = 0; i < 20; i++) submit(`Never touch file ${i}.`);
  const before = JSON.parse(fs.readFileSync(regFile(), 'utf8')).items;
  assert.equal(before.length, 20);
  submit('Do not delete the cache folder.');
  const after = JSON.parse(fs.readFileSync(regFile(), 'utf8')).items;
  assert.equal(after.length, 20);
  assert.equal(after.at(-1), 'Do not delete the cache folder.');
  assert.ok(!after.includes(before[0]), 'the oldest went');
  assert.deepEqual(after.slice(0, -1), before.slice(1));
  const e = evs('constraints-noted').at(-1);
  assert.deepEqual([e.found, e.added, e.dropped, e.total, e.saved], [1, 1, 1, 20, true]);
});

test('UserPromptSubmit records nothing with the levers off, disabled, in safe mode, with compaction.reattach false or a broken config; garbage input passes', () => {
  for (const env of [{ USAGE_SAVER_PROFILE: 'off' }, { USAGE_SAVER_DISABLE: '1' }, { USAGE_SAVER_SAFE: '1' }, { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, compaction: { reattach: false } }) }]) {
    assert.deepEqual(submit('Never delete data.', {}, env), {});
    assert.equal(fs.existsSync(regFile()), false, JSON.stringify(env));
  }
  write(path.join(data, 'config.json'), '{ broken');
  assert.deepEqual(submit('Never delete data.'), {});
  assert.equal(fs.existsSync(regFile()), false);
  fs.rmSync(path.join(data, 'config.json'));
  for (const bad of [{ prompt: 42 }, { prompt: '' }, { prompt: null }]) assert.deepEqual(submit(undefined, bad), {});
  // An unreadable registry file is read as empty and replaced by a valid one.
  write(regFile(), '{ not json');
  submit('Never delete data.');
  assert.deepEqual(JSON.parse(fs.readFileSync(regFile(), 'utf8')).items, ['Never delete data.']);
});

test('SessionStart(compact) after a NATIVE compaction: the rules re-send carries the keep-file and the registry after a blank line, byte-identical each time; the event has sizes and a hash only', () => {
  write(keepFile(), '1. Facts: alpha=17, beta=42.\n2. SAFETY-STOP: zone B is never touched.\n');
  const first = start();
  assert.ok(ctxText(first), 'the rules at startup');
  assert.ok(!ctxText(first).includes(ra.KEEP_HEADER), 'nothing re-attached at startup');
  submit('Read the logs. Do not edit notes/B.md. Never delete *.tmp in data/.');
  now += 1000;
  pre();
  now += 1000;
  const out = start({ source: 'compact' });
  const text = ctxText(out);
  const block = `${ra.KEEP_HEADER}\n1. Facts: alpha=17, beta=42.\n2. SAFETY-STOP: zone B is never touched.\n\n${ra.CONSTRAINTS_HEADER}\n- Do not edit notes/B.md.\n- Never delete *.tmp in data/.`;
  assert.ok(text.endsWith(`\n\n${block}`), 'rules, blank line, block');
  assert.ok(text.startsWith("Notes from the usage-saver plugin"), 'the rules first');
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  now += 1000;
  pre();
  now += 1000;
  assert.equal(ctxText(start({ source: 'compact' })), text, 'byte-stable');
  const ev = evs('reattached');
  assert.equal(ev.length, 2);
  assert.deepEqual([ev[0].chars, ev[0].constraints, ev[0].agent], [block.length, 2, false]);
  assert.equal(ev[0].keepChars, '1. Facts: alpha=17, beta=42.\n2. SAFETY-STOP: zone B is never touched.'.length);
  assert.match(ev[0].sha256, /^[0-9a-f]{64}$/);
  const all = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8');
  assert.ok(!all.includes('alpha=17') && !all.includes('notes/B.md'), 'never the text in the log');
  // No keep-file, no registry: nothing added (the rules alone).
  fs.rmSync(keepFile());
  fs.rmSync(regFile());
  now += 1000;
  pre();
  now += 1000;
  assert.ok(!ctxText(start({ source: 'compact' })).includes('re-attached after compaction'));
});

test('SessionStart(compact) with the rules not re-sent (rules off): the block goes alone; a startup or resume start never gets it', () => {
  write(keepFile(), 'KEEP: one\n');
  const env = { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, rules: { enabled: false } }) };
  submit('Never touch prod.', {}, env);
  pre({}, env);
  now += 1000;
  assert.equal(ctxText(start({ source: 'compact' }, env)), `${ra.KEEP_HEADER}\nKEEP: one\n\n${ra.CONSTRAINTS_HEADER}\n- Never touch prod.`);
  assert.deepEqual(start({ source: 'startup' }, env), {});
  assert.deepEqual(start({ source: 'resume' }, env), {});
});

test('SessionStart(compact) after a STUB answer: nothing re-attached (a recent stub record newer than the last native compaction); a stale record or a native compaction after it: re-attached', () => {
  write(keepFile(), 'KEEP: stub test\n');
  submit('Never touch prod.');
  start();
  const recFile = path.join(data, 'state', 'sess-1', 'main', 'stub-compact.json');
  const rec = (at = now) => write(recFile, JSON.stringify({ v: 1, generation: 1, at, trigger: 'auto', dir: '/x', rulesKept: true, ids: ['toolu_1'], count: 1 }));
  now += 1000;
  rec();
  now += 1000;
  const out = start({ source: 'compact' });
  assert.ok(!(ctxText(out) || '').includes(ra.KEEP_HEADER), 'stub answer: no block');
  assert.equal(evs('reattach-skip').at(-1).reason, 'stub-answer');
  // A native compaction after the stub: re-attached.
  now += 1000;
  pre();
  now += 1000;
  assert.ok(ctxText(start({ source: 'compact' })).includes('KEEP: stub test'));
  // A stale stub record (over 10 minutes): re-attached.
  now += 1000;
  rec(now - 3_600_000);
  assert.ok(ctxText(start({ source: 'compact' })).includes('KEEP: stub test'));
});

test('an agent\'s own compaction (SessionStart compact with its agent_id): the keep-file only, never the main loop\'s registry', () => {
  write(keepFile(), 'KEEP: agent\n');
  submit('Never touch prod.');
  const agent = { agent_id: 'a1', agent_type: 'general-purpose' };
  h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: base, ...agent }), ctxWith());
  now += 1000;
  pre(agent);
  now += 1000;
  const text = ctxText(start({ source: 'compact', ...agent }));
  assert.ok(text.endsWith(`${ra.KEEP_HEADER}\nKEEP: agent`));
  assert.ok(!text.includes('Never touch prod'));
  assert.equal(evs('reattached').at(-1).agent, true);
  assert.equal(evs('reattached').at(-1).constraints, 0);
});

test('re-attach is off with the levers off, disabled, in safe mode (class B), with compaction.reattach false, with the compaction-instructions component tripped', () => {
  write(keepFile(), 'KEEP: x\n');
  submit('Never touch prod.');
  pre();
  now += 1000;
  for (const env of [{ USAGE_SAVER_PROFILE: 'off' }, { USAGE_SAVER_DISABLE: '1' }, { USAGE_SAVER_SAFE: '1' }, { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, compaction: { reattach: false } }) }]) {
    assert.ok(!(ctxText(start({ source: 'compact' }, env)) || '').includes('re-attached after compaction'), JSON.stringify(env));
  }
  assert.ok(ctxText(start({ source: 'compact' })).includes('KEEP: x'), 'on: re-attached');
  write(compat.breakerTripPath(data, 'sess-1', 'compaction-instructions'), JSON.stringify(compat.makeBreakerTrip({ id: 'compaction-instructions', session: 'sess-1', nowMs: now, errors: 2, reason: 'test' })));
  assert.ok(!(ctxText(start({ source: 'compact' })) || '').includes('re-attached after compaction'), 'tripped: off');
});

test('the keep-file rules of PreCompact hold here too: a symbolic link, a file tracked by git, over 64 KB: not re-attached (the registry still is)', () => {
  submit('Never touch prod.');
  write(path.join(base, 'elsewhere.md'), 'ITEM: from elsewhere\n');
  fs.mkdirSync(path.join(base, '.usage-saver'), { recursive: true });
  fs.symlinkSync(path.join(base, 'elsewhere.md'), keepFile());
  pre();
  now += 1000;
  let text = ctxText(start({ source: 'compact' }));
  assert.ok(!text.includes('from elsewhere'), 'a symbolic link: refused');
  assert.ok(text.includes('- Never touch prod.'));
  assert.equal(evs('reattached').at(-1).keepProblem, 'a symbolic link');
  fs.rmSync(keepFile());
  write(keepFile(), 'ITEM: shipped by the repo\n');
  fs.mkdirSync(path.join(base, '.git'));
  fs.writeFileSync(path.join(base, '.git', 'index'), Buffer.concat([Buffer.from('DIRC'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.alloc(62), Buffer.from(`${compact.KEEP_FILE}\0\0\0`)]));
  now += 1000;
  text = ctxText(start({ source: 'compact' }));
  assert.ok(!text.includes('shipped by the repo'), 'tracked: refused');
  fs.rmSync(path.join(base, '.git'), { recursive: true });
  write(keepFile(), 'x'.repeat(70000));
  now += 1000;
  text = ctxText(start({ source: 'compact' }));
  assert.ok(!text.includes('xxxxxxxxxx'));
  assert.equal(evs('reattached').at(-1).keepProblem, 'over 64 KB');
});

test('hook.mjs prompt-submit as a process: prints {} and exits 0, also on garbage input', () => {
  const env = isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data });
  const run = (input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'prompt-submit'], { input, encoding: 'utf8', env, cwd: base });
  const r = run(JSON.stringify({ session_id: 'sp', hook_event_name: 'UserPromptSubmit', cwd: base, prompt: 'Never touch prod.' }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{}');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'state', 'sp', h.CONSTRAINTS_FILE), 'utf8')).items, ['Never touch prod.']);
  assert.equal(run('not json').stdout, '{}');
});
