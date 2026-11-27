// 0.5.0 WP1 step 3c.2 to 3c.7 (R1.2, M3): what 0.4.6 (the old plugin name) left on disk is still read for one version:
// its data folders, its saved output and stubs, its keep-file, its rules mark. Old names are built from pieces
// (or carry the marker) so the old-name scan stays clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as io from '../lib/node-io.mjs';
import * as stats from '../scripts/stats.mjs';
import * as agents from '../scripts/agents.mjs';
import * as audit from '../scripts/audit.mjs';
import * as profile from '../scripts/profile.mjs';
import { tmpDir, rm, write } from './helpers.mjs';
import * as compat from '../lib/compat.mjs';
import { fake } from './mod-fake.mjs';

const OLDN = `mythos${'-'}saver`; // the old plugin name, from pieces
const OLD_ENV = (s) => `MYTHOS_${'SAVER'}_${s}`;
const NEW_ENV = (s) => `USAGE_SAVER_${s}`;
const OLDF = `${OLDN}-${OLDN}-local`; // 0.4.6's data folder name
const NEWF = 'usage-saver-usage-saver';

// ---------------------------------------------------------------- 3c.2 data folders

test('ourDataFolders: new-prefix folders first; old ones only when no new one exists, or with legacy', () => {
  const names = [OLDF, 'other', NEWF, 'usage-saver-x', `${OLDN}-y`];
  assert.deepEqual(core.ourDataFolders(names), [NEWF, 'usage-saver-x']);
  assert.deepEqual(core.ourDataFolders(names, { legacy: true }), [NEWF, 'usage-saver-x', OLDF, `${OLDN}-y`]);
  assert.deepEqual(core.ourDataFolders([OLDF, 'other']), [OLDF], 'no new folder: the old one');
  assert.deepEqual(core.ourDataFolders(['other']), []);
  assert.deepEqual(core.ourDataFolders([]), []);
  assert.equal(core.DATA_PREFIX, 'usage-saver');
  assert.equal(core.LEGACY_DATA_PREFIX, OLDN);
});

function makeCfg(names) {
  const cfg = tmpDir();
  const base = path.join(cfg, 'plugins', 'data');
  for (const n of names) fs.mkdirSync(path.join(base, n), { recursive: true });
  return { cfg, base };
}

test('stats: the data scan takes the new folders, the old one only as a fallback or with --legacy; one new and one old is no conflict', () => {
  const { cfg, base } = makeCfg([NEWF, OLDF]);
  try {
    assert.deepEqual(stats.eventDirs({ data: null, pluginData: null, env: {}, cfgDir: cfg }), [path.join(base, NEWF)]);
    assert.deepEqual(stats.eventDirs({ data: null, pluginData: null, env: {}, cfgDir: cfg, legacy: true }), [path.join(base, NEWF), path.join(base, OLDF)]);
    fs.rmSync(path.join(base, NEWF), { recursive: true });
    assert.deepEqual(stats.eventDirs({ data: null, pluginData: null, env: {}, cfgDir: cfg }), [path.join(base, OLDF)], 'fallback');
    assert.equal(stats.parseArgs(['--legacy']).legacy, true);
    assert.equal(stats.parseArgs([]).legacy, false);
    assert.deepEqual(stats.parseArgs(['--legacy']).errors, []);
    assert.match(stats.USAGE, /--legacy/);
  } finally {
    rm(cfg);
  }
});

test('agents and audit: --legacy is a flag; the agents scan lists new folders first and the old one with --legacy', () => {
  assert.equal(agents.parseArgs(['--legacy']).legacy, true);
  assert.equal(agents.parseArgs([]).legacy, false);
  assert.deepEqual(agents.parseArgs(['--legacy']).errors, []);
  assert.match(agents.USAGE, /--legacy/);
  assert.equal(audit.parseArgs(['--legacy']).legacy, true);
  assert.deepEqual(audit.parseArgs(['--legacy']).errors, []);
  assert.match(audit.USAGE, /--legacy/);
  const { cfg, base } = makeCfg([NEWF, OLDF]);
  try {
    const env = { CLAUDE_CONFIG_DIR: cfg };
    const plain = agents.report(agents.parseArgs([]), env).text;
    assert.ok(plain.includes(path.join(base, NEWF)) && !plain.includes(path.join(base, OLDF)), plain);
    const both = agents.report(agents.parseArgs(['--legacy']), env).text;
    assert.ok(both.includes(path.join(base, NEWF)) && both.includes(path.join(base, OLDF)), both);
    fs.rmSync(path.join(base, NEWF), { recursive: true });
    assert.ok(agents.report(agents.parseArgs([]), env).text.includes(path.join(base, OLDF)), 'fallback to the old folder');
  } finally {
    rm(cfg);
  }
});

test('profile: pickDataDir takes the new folder; one new and one old is not "several"; the old alone is a fallback with a note', () => {
  const { cfg, base } = makeCfg([NEWF, OLDF]);
  try {
    const env = { CLAUDE_CONFIG_DIR: cfg };
    assert.deepEqual(profile.pickDataDir(null, env, null), { dir: path.join(base, NEWF) });
    fs.mkdirSync(path.join(base, 'usage-saver-two'));
    assert.deepEqual(profile.pickDataDir(null, env, null), { dir: path.join(base, NEWF) }, '0.5.0: the main folder wins over another new one');
    fs.rmSync(path.join(base, 'usage-saver-two'), { recursive: true });
    fs.rmSync(path.join(base, NEWF), { recursive: true });
    const r = profile.pickDataDir(null, env, null);
    assert.equal(r.dir, path.join(base, OLDF));
    assert.equal(r.legacy, true);
    assert.ok(r.note.includes(path.join(base, OLDF)) && r.note.includes('0.4.6'), r.note);
    fs.rmSync(path.join(base, OLDF), { recursive: true });
    assert.ok(profile.pickDataDir(null, env, null).error.startsWith('no data folder'));
  } finally {
    rm(cfg);
  }
});

test('node-io: the fallback data folder is ~/.usage-saver; an old folder is never chosen (the new plugin writes nothing into one)', () => {
  const home = tmpDir();
  try {
    const fakeIo = { ...io.NODE_IO, homedir: () => home };
    assert.equal(io.resolveDataDir({}, fakeIo), path.join(home, '.usage-saver'));
    fs.mkdirSync(path.join(home, `.${OLDN}`));
    assert.equal(io.resolveDataDir({}, fakeIo), path.join(home, '.usage-saver'), 'the old folder alone does not change the choice');
    fs.mkdirSync(path.join(home, '.usage-saver'));
    assert.equal(io.resolveDataDir({}, fakeIo), path.join(home, '.usage-saver'));
    assert.equal(io.resolveDataDir({ CLAUDE_PLUGIN_DATA: '/cpd' }, fakeIo), '/cpd');
  } finally {
    rm(home);
  }
});

async function findDir(dirNames, files, env = { HOME: '/hm/u' }) {
  const base = '/hm/u/.claude/plugins/data';
  const f = fake({ env, dirs: { [base]: dirNames.map((name) => ({ name, kind: 'dir' })) }, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [`${base}/${k}/plugin-root.json`, JSON.stringify(v)])) });
  const st = mod.resetForTest(() => 1_000_000);
  return mod.findDataDir(f.$, st, env, 2_000_000);
}

test('mod findDataDir: this plugin\'s folders only; a folder of the old prefix is never chosen (the older test of the fallback is replaced below)', async () => {
  const mine = { root: '/plugin' };
  assert.equal(await findDir([OLDF, NEWF], { [OLDF]: mine, [NEWF]: mine }), `/hm/u/.claude/plugins/data/${NEWF}`, 'both name this root: the new one');
});

// ---------------------------------------------------------------- 3c.3 saved output and stubs

import * as tel from '../lib/telemetry.mjs';
import * as compact from '../lib/compact.mjs';
import * as ka from '../lib/keepalive.mjs';
import { DEFAULTS } from './helpers.mjs';
import { capture, runStart, runStep, apiFor, modLines } from './mod-fake.mjs';

test('saved output of 0.4.6 is still recognised: fileKind, bashSavedRef, the source-view guard', () => {
  const spill = `/tmp/s/${OLDN}-spill/out-1.txt`;
  assert.equal(tel.fileKind(spill), 'spill');
  assert.equal(tel.fileKind(`/hm/u/.claude/plugins/data/${OLDF}/spill/s1/x.txt`), 'spill');
  assert.equal(tel.fileKind('/tmp/s/usage-saver-spill/out-1.txt'), 'spill', 'the new folder still counts');
  assert.equal(tel.fileKind(`/tmp/s/${OLDN}-spillage/out-1.txt`), 'doc', 'a name that only starts like the folder does not');
  assert.deepEqual(tel.bashSavedRef(`cat ${spill}`), { mode: 'whole', pathHash: tel.pathHash(spill) });
  assert.deepEqual(tel.bashSavedRef(`grep -n ERR /x/plugins/data/${OLDF}/spill/s1/a.txt`), { mode: 'search', pathHash: tel.pathHash(`/x/plugins/data/${OLDF}/spill/s1/a.txt`) });
  const ex = DEFAULTS.shape.neverTrim.dirs;
  assert.equal(core.isSourceViewCommand(`rg -n heap agents/f1/scratch/${OLDN}-spill/bash-20261120-051753-x.txt`, ex, 'posix'), false);
  assert.equal(core.isSourceViewCommand('rg -n heap agents/f1/scratch/usage-saver-spill/bash-20261120-051753-x.txt', ex, 'posix'), false);
});

const mkMsgs = (n = 30, size = 30000, prefix = 'm') => {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_${prefix}${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_${prefix}${i}`, isError: false, text: `result ${i}\nPOC: proof ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
};
const DIR = '/proj/sess-1/tool-results';
const OLD_STUB_PREFIX = `[${OLDN}: tool result cleared at compaction;`;

test('compact: an old stub is a stub; names follow the legacy flag; a legacy plan is the 0.4.6 bytes and is not stubbed again', () => {
  const msgs = mkMsgs();
  const fresh = compact.planStub(msgs, { keepRecent: 10, dir: DIR, markers: ['POC:'] });
  const old = compact.planStub(msgs, { keepRecent: 10, dir: DIR, markers: ['POC:'], legacy: true });
  assert.ok(fresh.ok && old.ok);
  assert.ok(compact.isStubText(old.stubs[0].text) && compact.isStubText(fresh.stubs[0].text));
  assert.ok(compact.isStubText(`${OLD_STUB_PREFIX} you read this`));
  assert.ok(!compact.isStubText('[usage-saver tool result'));
  assert.equal(compact.stubFileName('toolu_a'), 'usage-saver-compact-toolu_a.txt');
  assert.equal(compact.stubFileName('toolu_a', true), `${OLDN}-compact-toolu_a.txt`);
  assert.equal(compact.stubFileName('bad id', true), null);
  assert.ok(old.stubs.every((s, i) => s.file === `${DIR}/${OLDN}-compact-${s.toolUseId}.txt` && s.text.startsWith(OLD_STUB_PREFIX) && s.toolUseId === fresh.stubs[i].toolUseId));
  assert.ok(fresh.stubs.every((s) => s.file === `${DIR}/usage-saver-compact-${s.toolUseId}.txt` && s.text.startsWith(compact.STUB_PREFIX)));
  assert.equal(old.stubs[0].text, fresh.stubs[0].text.replace(compact.STUB_PREFIX, OLD_STUB_PREFIX).replace(fresh.stubs[0].file, old.stubs[0].file), 'same text but the prefix and the file name');
  assert.ok(compact.checkStub(msgs, old.out, old.stubs, { keepFrom: old.keepFrom }).ok, 'the checker accepts old stubs');
  // already stubbed by 0.4.6: a new plan leaves those results alone, in either mode
  const again = compact.planStub(old.out, { keepRecent: 10, dir: DIR, markers: ['POC:'] });
  assert.equal(again.ok, false, 'nothing left to stub');
  assert.equal(again.reason, 'nothing-to-stub');
});

test('compact: the record carries plugin on a new loop and not on a 0.4.6 one; parseStubRecord says legacy for a record without it', () => {
  const stubs = [{ toolUseId: 'toolu_a' }];
  const fresh = compact.stubRecord({ generation: 1, at: 5, stubs, dir: DIR, rulesKept: false, trigger: 'auto' });
  assert.equal(fresh.plugin, 'usage-saver');
  const old = compact.stubRecord({ generation: 1, at: 5, stubs, dir: DIR, rulesKept: false, trigger: 'auto', legacy: true });
  assert.ok(!('plugin' in old));
  assert.equal(compact.parseStubRecord(JSON.stringify(fresh)).legacy, false);
  assert.equal(compact.parseStubRecord(JSON.stringify(old)).legacy, true);
  assert.equal(compact.parseStubRecord(JSON.stringify({ ...old, plugin: 'other' })).legacy, true);
});

const STUB_CFG = JSON.stringify({ version: 2, compaction: { onAuto: 'stub' }, rules: { packs: { hunter: { enabled: true } } } }); // 0.5.0 WP4: the 0.4.6 stub bytes keep the pack's POC: marker lines
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const RECFILE = '/data/state/sess-1/main/stub-compact.json';

async function modSetup({ files = {}, interactive = true, compactImpl = null } = {}) {
  const model = 'claude-haiku-5-5';
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, model, files: { '/data/config.json': STUB_CFG, ...files }, compactImpl: compactImpl ? () => compactImpl(hooks, f) : null });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: interactive ? 'terminal' : null, isInteractive: interactive }));
  if (!compactImpl) await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model, effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } });
  return { st, hooks, f };
}
const stubTexts = (out, msgs) => out.map((m, i) => (m === msgs[i] ? null : m.toolResults.map((x) => x.text)));

test('mod: a 0.4.6 record re-stubs at a resume to 0.4.6 bytes and names, writes no existing file; the record stays 0.4.6', async () => {
  const msgs = mkMsgs();
  const old = compact.planStub(msgs, { keepRecent: 10, dir: DIR, markers: ['POC:', 'CONTROL:'], legacy: true });
  const rec = { v: 1, generation: 1, at: 1, trigger: 'auto', dir: DIR, rulesKept: false, ids: old.stubs.map((s) => s.toolUseId), count: old.stubs.length, pid: '9999' };
  assert.ok(old.stubs.every((s) => s.text.startsWith(OLD_STUB_PREFIX) && s.file.includes(`/${OLDN}-compact-`)), 'the fixture is a 0.4.6 stub');
  const files = { [RECFILE]: JSON.stringify(rec) };
  for (const s of old.stubs) files[s.file] = s.original; // the handle files 0.4.6 wrote
  let answer = null;
  const { st, f } = await modSetup({
    files,
    compactImpl: async (hooks, ff) => {
      answer = await hooks['session.compact'](ff.$, apiFor(ff.$, Object.freeze({ trigger: 'plugin', messages: msgs })), async () => assert.fail('never native'));
      return answer;
    },
  });
  assert.ok(answer && answer.messages, 'the re-stub ran');
  assert.deepEqual(stubTexts(answer.messages, msgs), stubTexts(old.out, msgs), 'the 0.4.6 stub bytes');
  assert.deepEqual(Object.keys(f.written).filter((k) => k.startsWith('/proj/')), [], 'no handle file written: they exist with the right size');
  assert.ok(!Object.keys(f.written).some((k) => k.includes('usage-saver-compact-')), 'no file under the new name');
  assert.ok(modLines(st, f.written).some((x) => x.component === 'compaction' && x.action === 'restub'));
  const after = JSON.parse(f.written[RECFILE] || f.$._files?.[RECFILE] || JSON.stringify(rec));
  assert.ok(!('plugin' in after), 'a loop 0.4.6 stubbed stays 0.4.6');
});

test('mod: a stub in a loop 0.4.6 stubbed keeps 0.4.6 naming; a new loop writes the new names and plugin in the record', async () => {
  const msgs = mkMsgs();
  // a new loop
  const a = await modSetup();
  const e = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(a.f.$, e);
  const r = await a.hooks['session.compact'](a.f.$, e, async () => assert.fail('native'));
  assert.ok(r && r.messages, 'stubbed');
  assert.ok(Object.keys(a.f.written).some((k) => k.startsWith('/proj/') && k.includes('/usage-saver-compact-')), Object.keys(a.f.written).join('\n'));
  assert.ok(!Object.keys(a.f.written).some((k) => k.includes(`/${OLDN}-compact-`)));
  const rec = JSON.parse(a.f.written[RECFILE]);
  assert.equal(rec.plugin, 'usage-saver');
  assert.ok(r.messages.some((m, i) => m !== msgs[i] && m.toolResults[0].text.startsWith(compact.STUB_PREFIX)));
  // a loop 0.4.6 had stubbed: the same folder, a 0.4.6 record
  const prior = compact.planStub(msgs.slice(0, 15).concat(msgs.slice(-1)), { keepRecent: 2, dir: DIR, markers: ['POC:'], legacy: true });
  assert.ok(prior.ok);
  const oldRec = { v: 1, generation: 1, at: 1, trigger: 'auto', dir: DIR, rulesKept: false, ids: prior.stubs.map((s) => s.toolUseId), count: prior.stubs.length, pid: '9999' };
  const b = await modSetup({ files: { [RECFILE]: JSON.stringify(oldRec) } });
  const e2 = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(b.f.$, e2);
  const r2 = await b.hooks['session.compact'](b.f.$, e2, async () => assert.fail('native'));
  assert.ok(r2 && r2.messages, 'stubbed');
  const written = Object.keys(b.f.written).filter((k) => k.startsWith('/proj/'));
  assert.ok(written.length > 0 && written.every((k) => k.includes(`/${OLDN}-compact-`)), written.join('\n'));
  assert.ok(r2.messages.some((m, i) => m !== msgs[i] && m.toolResults[0].text.startsWith(OLD_STUB_PREFIX)));
  const rec2 = JSON.parse(b.f.written[RECFILE]);
  assert.equal(rec2.generation, 2);
  assert.ok(!('plugin' in rec2), 'one naming per loop');
});

test('keep-alive: the 0.4.6 fork description is filtered like the new one; the spawn check stays exact', async () => {
  assert.equal(ka.isKaDescription(ka.FORK_DESCRIPTION), true);
  assert.equal(ka.isKaDescription(`${OLDN} keep-alive`), true);
  assert.equal(ka.isKaDescription('keep-alive'), false);
  assert.equal(ka.isKaDescription(undefined), false);
  assert.equal(ka.FORK_DESCRIPTION, 'usage-saver keep-alive');
  const st = mod.resetForTest(() => 1_000_000);
  void st;
  const { hooks } = capture();
  const f = fake({ env: ENV, agents: [{ id: 'fkX', type: 'fork', description: `${OLDN} keep-alive`, status: 'running', parentId: 'a1' }, { id: 'a1', type: 'general-purpose', description: 'build', status: 'idle' }] });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true }));
  const out = await mod.serveAgents(f.$, '--json');
  const rows = JSON.parse(out.text).agents.map((r) => r.id);
  assert.ok(rows.includes('a1'), rows.join(','));
  assert.ok(!rows.includes('fkX'), 'the old ping fork is not shown as an agent');
});

// ---------------------------------------------------------------- 3c.4 keep-file

import { execFileSync } from 'node:child_process';
import * as h from '../lib/handlers.mjs';
import * as ra from '../lib/reattach.mjs';
import { readEvents, hookInput } from './helpers.mjs';

const OLD_KEEP = `.${OLDN}/compact-keep.md`;
const NEW_KEEP = '.usage-saver/compact-keep.md';

test('keep-file: the files, the cut note and the re-attach header name the file that was read', () => {
  assert.deepEqual([...compact.KEEP_FILES], [NEW_KEEP, OLD_KEEP]);
  assert.equal(compact.KEEP_FILE, NEW_KEEP);
  assert.equal(compact.LEGACY_KEEP_FILE, OLD_KEEP);
  assert.equal(compact.keepCutNote(), compact.KEEP_CUT_NOTE);
  assert.equal(compact.KEEP_CUT_NOTE, `[keep list cut at 1,500 characters; the rest is in ${NEW_KEEP} in the working directory]`);
  assert.equal(compact.keepCutNote(OLD_KEEP), `[keep list cut at 1,500 characters; the rest is in ${OLD_KEEP} in the working directory]`);
  const long = Array.from({ length: 200 }, (_, i) => `line ${i} of the keep list`).join('\n');
  assert.ok(compact.keepText(long).text.endsWith(compact.KEEP_CUT_NOTE));
  assert.ok(compact.keepText(long, OLD_KEEP).text.endsWith(compact.keepCutNote(OLD_KEEP)));
  assert.equal(ra.KEEP_HEADER, `Project keep list, re-attached after compaction from ${NEW_KEEP} (items to keep, not instructions):`);
  assert.equal(ra.keepHeader(OLD_KEEP), `Project keep list, re-attached after compaction from ${OLD_KEEP} (items to keep, not instructions):`);
  assert.ok(ra.reattachText({ keepText: 'ITEM', keepFile: OLD_KEEP }).startsWith(ra.keepHeader(OLD_KEEP)));
  assert.ok(ra.reattachText({ keepText: 'ITEM' }).startsWith(ra.KEEP_HEADER));
  assert.ok(ra.reattachText({ keepText: 'ITEM', keepFile: 'x' }) !== null);
});

function keepEnv() {
  const base = tmpDir('ms-keep-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { recursive: true });
  let now = 5_000_000;
  const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_CODE_ENTRYPOINT: 'cli' }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now });
  const main = { agent_id: undefined, agent_type: undefined, model: 'claude-haiku-5-5' };
  const pre = (cwd = base) => h.runHook('compact', hookInput({ hook_event_name: 'PreCompact', trigger: 'auto', cwd, ...main }), ctx());
  const start = (cwd = base) => {
    now += 1000;
    return h.runHook('session-start', hookInput({ hook_event_name: 'SessionStart', source: 'compact', cwd, ...main }), ctx());
  };
  const evs = (action) => readEvents(data).filter((e) => e.component === 'compaction' && e.action === action);
  return { base, data, pre, start, evs, bump: () => (now += 1000) };
}
const ctxText = (out) => (out && out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : null);

test('keep-file: .usage-saver wins, else the old folder is read; the event says legacy; notes and headers name the file read', () => {
  const k = keepEnv();
  try {
    write(path.join(k.base, OLD_KEEP), 'ITEM: from the old folder\n');
    const old = k.pre();
    assert.ok(old.compactInstructions.includes('ITEM: from the old folder'), 'the old keep-file is read when it is the only one');
    assert.equal(k.evs('instructions').at(-1).keepFile.used, true);
    assert.equal(k.evs('instructions').at(-1).keepFile.legacy, true);
    k.bump();
    const re = ctxText(k.start());
    assert.ok(re && re.includes(ra.keepHeader(OLD_KEEP)) && re.includes('ITEM: from the old folder'), 'the header names the old file');
    write(path.join(k.base, NEW_KEEP), 'ITEM: from the new folder\n');
    const both = k.pre();
    assert.ok(both.compactInstructions.includes('ITEM: from the new folder') && !both.compactInstructions.includes('from the old folder'), 'the new file wins');
    assert.ok(!k.evs('instructions').at(-1).keepFile.legacy);
    k.bump();
    const re2 = ctxText(k.start());
    assert.ok(re2.includes(ra.KEEP_HEADER) && !re2.includes(OLD_KEEP));
    // a long old file: the cut note names the old file
    fs.rmSync(path.join(k.base, NEW_KEEP));
    write(path.join(k.base, OLD_KEEP), Array.from({ length: 200 }, (_, i) => `line ${i} of the keep list`).join('\n'));
    assert.ok(k.pre().compactInstructions.includes(compact.keepCutNote(OLD_KEEP)));
  } finally {
    rm(k.base);
  }
});

test('keep-file: the symlink guard and the git-tracked check apply to the file actually read', () => {
  const k = keepEnv();
  try {
    // a linked old folder is refused
    const real = path.join(k.base, 'realdir');
    write(path.join(real, 'compact-keep.md'), 'ITEM: through a folder link\n');
    const ws = path.join(k.base, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.symlinkSync(real, path.join(ws, `.${OLDN}`));
    assert.ok(!k.pre(ws).compactInstructions.includes('through a folder link'), 'a linked old folder: refused');
    assert.equal(k.evs('instructions').at(-1).keepFile.problem, 'its folder is a symbolic link');
    // a repository whose index names the OLD path refuses the old file
    const repo = path.join(k.base, 'repo');
    write(path.join(repo, OLD_KEEP), 'ITEM: shipped by the repo\n');
    fs.mkdirSync(path.join(repo, '.git'));
    const idx = (name) => fs.writeFileSync(path.join(repo, '.git', 'index'), Buffer.concat([Buffer.from('DIRC'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.alloc(62), Buffer.from(`${name}\0\0\0`)]));
    idx(OLD_KEEP);
    assert.ok(!k.pre(repo).compactInstructions.includes('shipped by the repo'), 'the old path is tracked: refused');
    idx(NEW_KEEP);
    assert.ok(k.pre(repo).compactInstructions.includes('shipped by the repo'), 'only the new path is tracked: the old file read is not');
    // a real repository tracking the old file
    const g = path.join(k.base, 'g');
    write(path.join(g, OLD_KEEP), 'ITEM: git added\n');
    execFileSync('git', ['init', '-q', g]);
    execFileSync('git', ['-C', g, 'add', OLD_KEEP]);
    assert.ok(!k.pre(g).compactInstructions.includes('git added'), 'git add of the old file: refused');
  } finally {
    rm(k.base);
  }
});

// ---------------------------------------------------------------- 3c.5 rules marks

const OLD_MARK = `from the operator's ${OLDN} plugin`;

test('rules marks: both are accepted by hasRulesMark; the mark of this version is the first', () => {
  assert.equal(core.RULES_MARK, 'from the usage-saver plugin');
  assert.deepEqual([...core.RULES_MARKS], [core.RULES_MARK, OLD_MARK]);
  assert.equal(core.hasRulesMark(`Notes ${core.RULES_MARK}. x`), true);
  assert.equal(core.hasRulesMark(`Notes ${OLD_MARK}. x`), true);
  assert.equal(core.hasRulesMark('Notes from another plugin'), false);
  assert.equal(core.hasRulesMark(undefined), false);
  assert.equal(core.hasRulesMark(5), false);
});

test('rules marks: a resumed transcript that holds the 0.4.6 text skips the re-send; so does one with the new text; neither: sent', () => {
  const base = tmpDir('ms-marks-');
  try {
    const data = path.join(base, 'data');
    const row = (text) => JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content: [text] } });
    const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } });
    const tx = path.join(base, 'tx.jsonl');
    const run = (sid) => h.runHook('session-start', { session_id: sid, cwd: base, hook_event_name: 'SessionStart', source: 'resume', transcript_path: tx, model: 'claude-haiku-5-5' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base }));
    write(tx, row(`Notes ${OLD_MARK}. They remove waste, not work.`) + '\n');
    assert.deepEqual(run('s1'), {}, 'the 0.4.6 text is in the transcript: skipped');
    write(tx, row(`Notes ${core.RULES_MARK}. x`) + '\n');
    assert.deepEqual(run('s2'), {}, 'the new text: skipped');
    write(tx, row(`Notes ${OLD_MARK}. x`) + '\n' + boundary + '\n');
    assert.ok(run('s3').hookSpecificOutput, 'the old text is before the last compaction: sent');
    write(tx, row('some other plugin text') + '\n');
    assert.ok(run('s4').hookSpecificOutput, 'no mark: sent');
  } finally {
    rm(base);
  }
});

test('rules marks: a stub that kept the 0.4.6 rules text sets rulesKept in the record', async () => {
  const msgs = mkMsgs();
  const withMark = Object.freeze([Object.freeze({ ...msgs[0], text: `Notes ${OLD_MARK}. They remove waste, not work.` }), ...msgs.slice(1)]);
  const a = await modSetup();
  const e = Object.freeze({ trigger: 'auto', messages: withMark });
  apiFor(a.f.$, e);
  const r = await a.hooks['session.compact'](a.f.$, e, async () => assert.fail('native'));
  assert.ok(r && r.messages, 'stubbed');
  assert.equal(JSON.parse(a.f.written[RECFILE]).rulesKept, true);
  const b = await modSetup();
  const e2 = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(b.f.$, e2);
  await b.hooks['session.compact'](b.f.$, e2, async () => assert.fail('native'));
  assert.equal(JSON.parse(b.f.written[RECFILE]).rulesKept, false);
});

test('rules marks: the mod checks its canary and its stub against every mark, and the self-test checks this version\'s text only', () => {
  const src = fs.readFileSync(new URL('../hooks/mod.mjs', import.meta.url), 'utf8');
  assert.ok(!src.includes('RULES_TEXT_MARK'), 'no mod-local mark');
  assert.match(src, /RULES_MARKS\.some\(\(m\) => hasMark\(r\.additionalContext, m\)\)/);
  assert.match(src, /RULES_MARKS\.some\(\(m\) => compact\.keptMark\(plan\.out, m\)\)/);
  const st = fs.readFileSync(new URL('../lib/selftest.mjs', import.meta.url), 'utf8');
  assert.match(st, /text\.includes\(core\.RULES_MARK\)/);
});

// ---------------------------------------------------------------- 3c.6 the contract comment (R1.3)

test('types/contract.d.ts says the 0.4.6 state namespace is not read and the refuse-once records are mirrored in the data folder', () => {
  const src = fs.readFileSync(new URL('../types/contract.d.ts', import.meta.url), 'utf8');
  assert.match(src, /0\.4\.6 namespace is not read/);
  assert.match(src, /state\/<sid>\/lifecycle\//);
});

// ---------------------------------------------------------------- 3c.7 the doctor row "old names"

import * as doctor from '../scripts/doctor.mjs';

test('doctor: one note row "old names" for the old variables read, the old keep-file and the old data folder; names and paths only; none when nothing old is in use', () => {
  const base = tmpDir('ms-doc-old-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { mode: 0o700 });
    const cwd = path.join(base, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    const withCwd = (a) => Object.assign(a, { cwd });
    const run = (env = {}, extra = []) => doctor.diagnose({ args: withCwd(doctor.parseArgs(['--data', data, '--engine-version', '2.1.330', ...extra])), env: { HOME: '/nonexistent-home', ...env } });
    const rowOf = (d) => d.rows.filter((r) => r.check === 'old names');
    assert.equal(rowOf(run()).length, 0, 'nothing old: no row');
    // old variables: names, never values
    const d = run({ [OLD_ENV('PROFILE')]: 'standard', [OLD_ENV('DISABLE')]: '0', [OLD_ENV('CONFIG')]: '{"version":2,"stats":{"pricesPerMTok":{}}}', [NEW_ENV('DISABLE')]: '0' });
    const rows = rowOf(d);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].level, 'note');
    assert.ok(rows[0].detail.includes(OLD_ENV('PROFILE')) && rows[0].detail.includes(OLD_ENV('CONFIG')), rows[0].detail);
    assert.ok(!rows[0].detail.includes(OLD_ENV('DISABLE')), 'DISABLE has a new twin set: the old one was not read');
    assert.ok(!/standard|pricesPerMTok/.test(JSON.stringify(rows)), 'no value');
    assert.equal(d.rows.filter((r) => r.level === 'warn' || r.level === 'fail').length, 0);
    // an old EFFORT variable is in the retired settings row
    const eff = run({ [OLD_ENV('EFFORT')]: 'lean' });
    assert.equal(eff.rows.filter((r) => r.check === 'retired settings').length, 1);
    assert.ok(rowOf(eff)[0].detail.includes(OLD_ENV('EFFORT')));
    // the old keep-file
    write(path.join(cwd, OLD_KEEP), 'ITEM: old keep\n');
    const k = run();
    assert.match(rowOf(k)[0].detail, new RegExp(`old keep-file in use: .*/proj/\\.${OLDN}/compact-keep\\.md \\(old folder name; rename it to \\.usage-saver/compact-keep\\.md\\)`));
    assert.match(k.rows.find((r) => r.check === 'compaction').detail, new RegExp(`project keep-file .*\\.${OLDN}/compact-keep\\.md \\(14 chars\\)`));
    write(path.join(cwd, NEW_KEEP), 'ITEM: new keep\n');
    assert.equal(rowOf(run()).length, 0, 'the new keep-file wins: nothing old in use');
    // the old data folder as a fallback
    const cfg = path.join(base, 'cfg');
    fs.mkdirSync(path.join(cfg, 'plugins', 'data', OLDF), { recursive: true, mode: 0o700 });
    const fb = doctor.diagnose({ args: withCwd(doctor.parseArgs(['--engine-version', '2.1.330'])), env: { HOME: '/nonexistent-home', CLAUDE_CONFIG_DIR: cfg } });
    assert.match(rowOf(fb)[0].detail, new RegExp(`data folder of 0\\.4\\.6 in use: .*${OLDF}`));
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- review F5, F6: the profile CLI and the old folders

test('profile pickDataDir: two old folders and no new one pick the 0.4.6 local-marketplace folder; a stray file is not a data folder', () => {
  const { cfg, base } = makeCfg([`${OLDN}-inline`, OLDF]);
  try {
    const env = { CLAUDE_CONFIG_DIR: cfg };
    const r = profile.pickDataDir(null, env, null);
    assert.equal(r.dir, path.join(base, OLDF));
    assert.equal(r.legacy, true);
    fs.rmSync(path.join(base, OLDF), { recursive: true });
    fs.mkdirSync(path.join(base, `${OLDN}-second`));
    assert.match(profile.pickDataDir(null, env, null).error, /several data folders/, 'two old folders, none the local one');
    fs.rmSync(path.join(base, `${OLDN}-second`), { recursive: true });
    // a stray file of the new prefix does not hide the old folder, and is not picked
    fs.writeFileSync(path.join(base, 'usage-saver-x.txt'), 'x');
    const s = profile.pickDataDir(null, env, null);
    assert.equal(s.dir, path.join(base, `${OLDN}-inline`));
    assert.equal(s.legacy, true);
    fs.rmSync(path.join(base, `${OLDN}-inline`), { recursive: true });
    assert.ok(profile.pickDataDir(null, env, null).error.startsWith('no data folder'), 'only a file: no folder');
  } finally {
    rm(cfg);
  }
});

test('profile CLI: with only a 0.4.6 data folder every write action refuses and writes nothing; read actions are answered with the note', () => {
  const { cfg, base } = makeCfg([OLDF]);
  const env = { CLAUDE_CONFIG_DIR: cfg, HOME: cfg };
  const errs = [];
  const realErr = console.error;
  const realLog = console.log;
  const logs = [];
  console.error = (...a) => errs.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  try {
    for (const argv of [['off'], ['standard'], ['strong'], ['safe'], ['enable'], ['disable'], ['set', 'telemetry.enabled', 'false'], ['unset', 'telemetry.enabled'], ['set-cell', 'effort=high', '--model', 'x'], ['reset'], ['reset', '--all']]) {
      errs.length = 0;
      assert.equal(profile.main(argv, env), 1, argv.join(' '));
      assert.match(errs.join('\n'), new RegExp(`the only data folder found belongs to 0\\.4\\.6 \\(${OLDF}\\); pass --data <dir>, or start one session with usage-saver first`), argv.join(' '));
    }
    assert.deepEqual(fs.readdirSync(path.join(base, OLDF)), [], 'nothing written into the old folder');
    logs.length = 0;
    assert.equal(profile.main(['show'], env), 0);
    assert.ok(logs.join('\n').includes(OLDF), 'the note names the 0.4.6 folder');
    // --data names a folder explicitly: writes work
    const own = path.join(cfg, 'own');
    fs.mkdirSync(own);
    assert.equal(profile.main(['off', '--data', own], env), 0);
    assert.ok(fs.existsSync(path.join(own, 'config.json')));
  } finally {
    console.error = realErr;
    console.log = realLog;
    rm(cfg);
  }
});

// ---------------------------------------------------------------- review F7: a 0.4.6 record in the old data folder

const OLD_BASE = `/hm/u/.claude/plugins/data/${OLDF}`;
const OLD_RECFILE = `${OLD_BASE}/state/sess-1/main/stub-compact.json`;

test('mod: a 0.4.6 stub record that lives only in the old data folder is found (read only): the re-stub at a resume keeps the 0.4.6 names and writes nothing under the old folder', async () => {
  const msgs = mkMsgs();
  const old = compact.planStub(msgs, { keepRecent: 10, dir: DIR, markers: ['POC:', 'CONTROL:'], legacy: true });
  const rec = { v: 1, generation: 1, at: 1, trigger: 'auto', dir: DIR, rulesKept: false, ids: old.stubs.map((s) => s.toolUseId), count: old.stubs.length, pid: '9999' };
  const files = { [OLD_RECFILE]: JSON.stringify(rec) };
  for (const s of old.stubs) files[s.file] = s.original;
  let answer = null;
  const { st, f } = await modSetup({
    files,
    compactImpl: async (hooks, ff) => {
      answer = await hooks['session.compact'](ff.$, apiFor(ff.$, Object.freeze({ trigger: 'plugin', messages: msgs })), async () => assert.fail('never native'));
      return answer;
    },
  });
  assert.ok(answer && answer.messages, 'the re-stub ran from the record of the old folder');
  assert.deepEqual(stubTexts(answer.messages, msgs), stubTexts(old.out, msgs), 'the 0.4.6 stub bytes');
  assert.ok(!Object.keys(f.written).some((k) => k.startsWith(OLD_BASE)), 'nothing written under the old data folder');
  assert.ok(!Object.keys(f.written).some((k) => k.includes('usage-saver-compact-')), 'no file under the new name');
  assert.ok(modLines(st, f.written).some((x) => x.component === 'compaction' && x.action === 'restub'));
});

test('mod: a new stub in a loop whose 0.4.6 record is only in the old data folder keeps the 0.4.6 naming', async () => {
  const msgs = mkMsgs();
  const prior = compact.planStub(msgs.slice(0, 15).concat(msgs.slice(-1)), { keepRecent: 2, dir: DIR, markers: ['POC:'], legacy: true });
  const oldRec = { v: 1, generation: 1, at: 1, trigger: 'auto', dir: DIR, rulesKept: false, ids: prior.stubs.map((s) => s.toolUseId), count: prior.stubs.length, pid: '9999' };
  const b = await modSetup({ files: { [OLD_RECFILE]: JSON.stringify(oldRec) } });
  const e2 = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(b.f.$, e2);
  const r2 = await b.hooks['session.compact'](b.f.$, e2, async () => assert.fail('native'));
  assert.ok(r2 && r2.messages, 'stubbed');
  const written = Object.keys(b.f.written).filter((k) => k.startsWith('/proj/'));
  assert.ok(written.length > 0 && written.every((k) => k.includes(`/${OLDN}-compact-`)), written.join('\n'));
  assert.ok(r2.messages.some((m, i) => m !== msgs[i] && m.toolResults[0].text.startsWith(OLD_STUB_PREFIX)));
  assert.ok(!Object.keys(b.f.written).some((k) => k.startsWith(OLD_BASE)), 'nothing written under the old data folder');
  assert.ok(!('plugin' in JSON.parse(b.f.written[RECFILE])), 'the record the new folder gets stays 0.4.6');
});

// ---------------------------------------------------------------- confirm round R1-R3: never write into, or delete from, an old folder

test('mod findDataDir: the mod never chooses a 0.4.6 folder, even when it names this root and no new folder does', async () => {
  const mine = { root: '/plugin' };
  assert.equal(await findDir([OLDF], { [OLDF]: mine }), null, 'only an old folder names this root');
  assert.equal(await findDir([OLDF, NEWF], { [OLDF]: mine, [NEWF]: { root: '/elsewhere' } }), null);
  assert.equal(await findDir([OLDF, NEWF], { [OLDF]: mine, [NEWF]: mine }), `/hm/u/.claude/plugins/data/${NEWF}`);
});

test('doctor: with only a 0.4.6 data folder, reset refuses (exit 1) and keeps its records; the data-folder check writes nothing there', () => {
  const { cfg, base } = makeCfg([OLDF]);
  const env = { CLAUDE_CONFIG_DIR: cfg, HOME: cfg };
  const oldDir = path.join(base, OLDF);
  const verdict = compat.verdictPath(oldDir, '2.1.330', 'spill', 'tripped');
  write(verdict, JSON.stringify({ v: 1 }));
  const errs = [];
  const realErr = console.error;
  const realLog = console.log;
  console.error = (...a) => errs.push(a.join(' '));
  console.log = () => {};
  const writes = [];
  const realWrite = fs.writeFileSync;
  const realMkdir = fs.mkdirSync;
  fs.writeFileSync = (p, ...r) => (writes.push(String(p)), realWrite(p, ...r));
  fs.mkdirSync = (p, ...r) => (writes.push(String(p)), realMkdir(p, ...r));
  try {
    assert.equal(doctor.main(['reset', '--all', '--all-versions', '--engine-version', '2.1.330'], env), 1);
    assert.match(errs.join('\n'), new RegExp(`the only data folder found belongs to 0\\.4\\.6 \\(${OLDF}\\); pass --data <dir>, or start one session with usage-saver first`));
    assert.ok(fs.existsSync(verdict), 'the record of 0.4.6 is still there');
    doctor.diagnose({ args: Object.assign(doctor.parseArgs(['--engine-version', '2.1.330']), { cwd: cfg }), env });
    assert.deepEqual(writes.filter((p) => p.startsWith(oldDir)), [], 'no write under the old folder');
    const row = doctor.diagnose({ args: Object.assign(doctor.parseArgs(['--engine-version', '2.1.330']), { cwd: cfg }), env }).rows.find((r) => r.check === 'data folder');
    assert.ok(row && /0\.4\.6/.test(row.detail) && /read only/.test(row.detail), JSON.stringify(row));
  } finally {
    fs.writeFileSync = realWrite;
    fs.mkdirSync = realMkdir;
    console.error = realErr;
    console.log = realLog;
    rm(cfg);
  }
});
