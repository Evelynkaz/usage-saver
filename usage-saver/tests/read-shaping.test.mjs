// B3 Read shaping through the real mod (`tool.call`, PLAN K6): a whole-file Read of a large document gets its
// first lines and an outline of the whole file in ONE round trip (the call goes on with a line limit; the
// outline rides along as context); a ranged Read, allow_large and the same whole-file Read again run as
// asked; source files are never outlined (opt-in shape.read.code aside); every other tool call passes by
// identity; per policy cell; fail open (chaos); the head + outline plan itself (lib/shape.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as shape from '../lib/shape.mjs';
import * as c from '../lib/core.mjs';
import * as tel from '../lib/telemetry.mjs';
import { DEFAULTS, bigMarkdown, bigJson } from './helpers.mjs';
import { fake, capture, breakMethod, runTool, runSpawn, runStart, readResult, modLines, MOD_METHODS, MODES } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const DOC = '/w/docs/BIG.md';
const MD = bigMarkdown(12, 40);
const read = (o = {}) => Object.freeze({ tool: 'Read', tool_use_id: 'toolu_r1', file_path: DOC, ...o });
const outlineEvents = (st, f) => modLines(st, f.written).filter((x) => x.component === 'outline');

function setup({ env = ENV, files = {}, agents = [] } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env, files: { [DOC]: MD, ...files }, agents });
  return { st, hooks, f };
}

// ---------------------------------------------------------------- the plan (pure)

test('readPlan: a large Markdown document gets the first 80 lines and an outline of the whole file; the context says how to get the rest', () => {
  const p = shape.readPlan(DOC, MD, { minChars: 24000, minLines: 400, headLines: 80, maxEntries: 120, code: false });
  assert.equal(p.kind, 'markdown');
  assert.equal(p.headLines, 80);
  assert.equal(p.lines, c.splitLines(MD).length);
  assert.match(p.message, /^usage-saver: this whole-file Read returned lines 1-80 of 535 /);
  assert.match(p.message, /Read the ranges you need with offset \(first line\) and limit \(line count\); repeating this exact Read once returns the whole file\./);
  assert.match(p.message, /^\d+-\d+  ## Section 12$/m);
  assert.ok(p.savedChars >= Math.max(shape.READ.minGainChars, shape.READ.minGainShare * MD.length), 'worth it');
  assert.equal(p.headChars, c.splitLines(MD).slice(0, 80).join('\n').length + 1);
  // Every heading of the file is in the outline, with the line it starts on.
  const lines = c.splitLines(MD);
  for (const m of p.message.matchAll(/^(\d+)-(\d+)  (#+ .*)$/gm)) assert.equal(lines[Number(m[1]) - 1], m[3]);
});

test('readPlan: JSON gets a key outline; small, few-line, flat and source files are skipped (never code unless shape.read.code)', () => {
  const big = JSON.stringify({ items: Array.from({ length: 900 }, (_, i) => ({ id: i, name: `n${i}`, text: 'x'.repeat(20) })) }, null, 2);
  assert.equal(shape.readPlan('/w/data.json', big, { minChars: 24000, minLines: 400, headLines: 80 }).kind, 'json');
  const o = { minChars: 24000, minLines: 400, headLines: 80, code: false };
  assert.equal(shape.readPlan(DOC, '# t\n'.repeat(50), o).skip, 'small');
  assert.equal(shape.readPlan(DOC, 'plain line of text\n'.repeat(2000), o).skip, 'no-structure');
  assert.equal(shape.readPlan('/w/a.json', JSON.stringify({ x: 'y'.repeat(40000) }), o).skip, 'few-lines');
  const code = Array.from({ length: 900 }, (_, i) => (i % 30 === 0 ? `function f${i}(a, b) {` : `  return a + b + ${i}; // ${'z'.repeat(30)}`)).join('\n');
  for (const f of ['/w/x.js', '/w/x.ts', '/w/x.py', '/w/x.c', '/w/Makefile', '/w/x.yaml', '/w/x.patch']) assert.equal(shape.readPlan(f, code, o).skip, 'not-a-document', f);
  // A source file named .md is never mistaken for code, and code is never a document.
  assert.equal(shape.readKind('/w/a.md', false), 'markdown');
  assert.equal(shape.readKind('/w/a.c', false), null);
  // Opt-in (shape.read.code): code gets a definitions outline.
  const pc = shape.readPlan('/w/x.js', code, { ...o, code: true });
  assert.equal(pc.kind, 'code');
  assert.match(pc.message, /^Definitions \(line: first line of the definition\):$/m);
  assert.match(pc.message, /^31  function f30\(a, b\) \{$/m);
});

test('wholeFileRead and headCall: only a whole-file Read is shaped, and the shaped call differs only by `limit`', () => {
  assert.equal(shape.wholeFileRead({ file_path: '/a.md' }), true);
  for (const x of [{ file_path: '/a.md', offset: 5 }, { file_path: '/a.md', limit: 9 }, { file_path: '/a.pdf', pages: '1-2' }, { file_path: '/a.md', allow_large: true }, { file_path: '' }, {}]) assert.equal(shape.wholeFileRead(x), false, JSON.stringify(x));
  const e = read();
  const h = shape.headCall(e, { headLines: 80 });
  assert.deepEqual(h, { ...e, limit: 80 });
});

// ---------------------------------------------------------------- through the mod

test('main session: the whole-file Read goes on with limit 80 and comes back with the outline as context, once; the same Read again runs as asked', async () => {
  const { st, hooks, f } = setup();
  await runStart(hooks, f.$);
  const e = read();
  const r = await runTool(hooks, f.$, e);
  assert.equal(r.sent.length, 1, 'next once');
  assert.deepEqual(r.sent[0], { ...e, limit: 80 });
  assert.equal(r.returned.result, r.result.result, 'the result itself by identity');
  assert.equal(r.returned.ref, r.result.ref, 'core keeps its messages (ref)');
  assert.equal(r.returned.context.length, 1);
  assert.match(r.returned.context[0], /^usage-saver: this whole-file Read returned lines 1-80 of 535/);
  assert.match(r.returned.context[0], /^File: \/w\/docs\/BIG\.md$/m);
  const ev = outlineEvents(st, f).find((x) => x.action === 'outline');
  assert.equal(ev.via, 'mod');
  // B5 review F5: the path as its salted hash (the mod's salt, created at the first config read).
  assert.equal(ev.file, undefined);
  assert.match(st.salt, /^[0-9a-f]{32}$/);
  assert.equal(ev.pathHash, tel.pathHash(DOC, st.salt));
  assert.equal(f.written['/data/state/telemetry-salt'].trim(), st.salt, 'the salt is kept in the data folder');
  assert.ok(!JSON.stringify(modLines(st, f.written)).includes(st.salt), 'the salt is never logged');
  assert.equal(ev.agent, null);
  assert.equal(ev.headLines, 80);
  assert.equal(ev.chars, MD.length);
  assert.ok(ev.savedChars > 20000);
  assert.equal(ev.savedChars, MD.length - ev.headChars - ev.outlineChars);
  assert.equal(ev.cell.kind, 'main-headless');
  assert.deepEqual(ev.sources, { 'shape.read.minChars': 'standard:base', 'shape.read.code': 'standard:base' });
  // The same whole-file Read again: the identical call, the identical answer.
  const again = await runTool(hooks, f.$, e);
  assert.equal(again.sent[0], e);
  assert.equal(again.returned, again.result);
  assert.ok(outlineEvents(st, f).some((x) => x.action === 'pass-repeat'));
  // After a reload of the mod (memory gone), the marker file still says this loop had the outline.
  const st2 = mod.resetForTest(() => 1_000_000);
  const { hooks: h2 } = capture();
  const third = await runTool(h2, f.$, e);
  assert.equal(third.sent[0], e, 'reload: still the whole file');
  assert.ok(outlineEvents(st2, f).some((x) => x.action === 'pass-repeat' && x.marker === true));
});

test('the same Read again runs whole also when the marker file cannot be written (this load remembers it); another loop still gets its own outline', async () => {
  const { hooks, f } = setup();
  const $ = breakMethod(f.$, 'fs.write', 'eacces');
  const e = read();
  assert.deepEqual((await runTool(hooks, $, e)).sent[0], { ...e, limit: 80 });
  assert.equal((await runTool(hooks, $, e)).sent[0], e, 'remembered in memory');
  const other = read({ agentId: 'x9' });
  assert.deepEqual((await runTool(hooks, $, other)).sent[0], { ...other, limit: 80 }, 'per loop');
});

test('every kind: a subagent and a teammate get the head + outline, each once for its own loop', async () => {
  const { st, hooks, f } = setup();
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'toolu_s', subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'g1', model: 'claude-opus-5-5' });
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'toolu_t', subagentType: 'teammate', name: 'scout', isTeammate: true, prompt: 'p', description: 'd' }), { agentId: 't1', model: 'claude-fable-5-2' });
  for (const agentId of ['g1', 't1']) {
    const e = read({ agentId });
    const r = await runTool(hooks, f.$, e);
    assert.deepEqual(r.sent[0], { ...e, limit: 80 }, agentId);
    assert.equal(r.returned.context.length, 1, agentId);
  }
  const evs = outlineEvents(st, f).filter((x) => x.action === 'outline');
  assert.deepEqual(evs.map((x) => [x.agent, x.cell.kind]), [['g1', 'subagent-oneshot'], ['t1', 'teammate']]);
});

test('passes by identity: ranged reads, allow_large, pages, small and flat docs, source files, excluded folders, other tools', async () => {
  const code = Array.from({ length: 2000 }, (_, i) => `int f${i}(void) { return ${i}; }`).join('\n');
  const { st, hooks, f } = setup({ files: { '/w/small.md': '# t\n'.repeat(40), '/w/flat.md': 'plain text line\n'.repeat(3000), '/w/main.c': code, '/w/src/README.md': MD, '/w/notes.txt': MD } });
  const cases = [
    read({ offset: 1, limit: 50 }),
    read({ limit: 2000 }),
    read({ allow_large: true }),
    read({ file_path: '/w/a.pdf', pages: '1-3' }),
    read({ file_path: '/w/small.md' }),
    read({ file_path: '/w/flat.md' }),
    read({ file_path: '/w/main.c' }),
    read({ file_path: '/w/src/README.md' }),
    read({ file_path: '/w/notes.txt' }),
    read({ file_path: '/w/missing.md' }),
    Object.freeze({ tool: 'Bash', tool_use_id: 'b', command: 'cat /w/docs/BIG.md' }),
    Object.freeze({ tool: 'Edit', tool_use_id: 'ed', file_path: DOC, old_string: 'a', new_string: 'b' }),
    Object.freeze({ tool: 'Agent', tool_use_id: 'ag', subagent_type: 'Explore', prompt: 'p' }),
  ];
  for (const e of cases) {
    const r = await runTool(hooks, f.$, e);
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0], e, JSON.stringify(e));
    assert.equal(r.returned, r.result);
  }
  const acts = outlineEvents(st, f).map((x) => x.action);
  assert.deepEqual(acts, ['skip-no-structure'], 'only a large document without structure is worth a line');
  // A non-Read call touches no `$` method at all.
  const before = { ...f.calls };
  await runTool(hooks, f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'b2', command: 'ls' }));
  assert.deepEqual(f.calls, before);
});

test('an answer that is not the head: a deny or an error comes back as it is; an image or a longer text gets one line saying the Read was limited', async () => {
  for (const [answer, limitedLine] of [
    [() => ({ deny: 'no' }), false],
    [() => ({ isError: true, result: 'File does not exist.', text: 'File does not exist.' }), false],
    [() => ({ ref: 1, result: { type: 'image', file: { base64: 'x', type: 'image/png', originalSize: 1 } } }), true],
    [(x) => readResult({ ...x, limit: 500 }), true],
  ]) {
    const { st, hooks, f } = setup();
    const r = await runTool(hooks, f.$, read(), answer);
    if (!limitedLine) assert.equal(r.returned, r.result);
    else {
      const { context, ...rest } = r.returned;
      assert.deepEqual(rest, r.result);
      assert.equal(context.length, 1);
      assert.match(context[0], /^usage-saver: this Read was limited to lines 1-80 of \/w\/docs\/BIG\.md; Read with offset\/limit or repeat it for the whole file\.$/);
      // The same Read again runs whole.
      const again = await runTool(hooks, f.$, read(), answer);
      assert.equal(again.sent[0].limit, undefined);
    }
    assert.ok(outlineEvents(st, f).some((x) => x.action === 'head-unexpected'));
  }
});

test('per cell: profile off, disabled, no data folder, kinds.main off and Read shaping off: identity; an overlay threshold for one teammate name; shape.read.code opt-in', async () => {
  const code = Array.from({ length: 900 }, (_, i) => (i % 30 === 0 ? `export function f${i}(a) {` : `  return a + ${i}; // ${'z'.repeat(40)}`)).join('\n');
  for (const [label, env, files] of [
    ['profile off', { ...ENV, USAGE_SAVER_PROFILE: 'off' }, {}],
    ['disabled', { ...ENV, USAGE_SAVER_DISABLE: '1' }, {}],
    ['no data folder', { HOME: '/hm/u' }, {}],
    ['kinds.main off', ENV, { '/data/config.json': JSON.stringify({ version: 2, kinds: { main: false } }) }],
    ['read shaping off', ENV, { '/data/config.json': JSON.stringify({ version: 2, shape: { read: { enabled: false } } }) }],
  ]) {
    const { hooks, f } = setup({ env, files });
    const e = read();
    const r = await runTool(hooks, f.$, e);
    assert.equal(r.sent[0], e, label);
    assert.equal(r.returned, r.result, label);
  }
  // Overlay: teammates named `big-*` read documents whole up to 100k chars.
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'big-readers', when: { kind: ['teammate'], name: '^big-' }, set: { 'shape.read.minChars': 100000 } }, { id: 'code-outline', when: { name: '^coder$' }, set: { 'shape.read.code': true } }] });
  const { st, hooks, f } = setup({ files: { '/data/policy.json': overlay, '/w/lib.js': code } });
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'a', subagentType: 'teammate', name: 'big-reader', isTeammate: true, prompt: 'p' }), { agentId: 'b1', model: 'claude-opus-5-5' });
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'b', subagentType: 'teammate', name: 'scout', isTeammate: true, prompt: 'p' }), { agentId: 's1', model: 'claude-opus-5-5' });
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'c', subagentType: 'teammate', name: 'coder', isTeammate: true, prompt: 'p' }), { agentId: 'c1', model: 'claude-opus-5-5' });
  // MD has 535 lines (> 400): the line threshold still applies, so a doc of 300 long lines (> 24k chars).
  const doc2 = '/w/docs/MID.md';
  f.written[doc2] = Array.from({ length: 300 }, (_, i) => (i % 25 === 0 ? `## Part ${i / 25}` : `${'word '.repeat(24)}${i}`)).join('\n');
  assert.ok(f.written[doc2].length > 24000 && f.written[doc2].length < 100000);
  const e1 = read({ agentId: 'b1', file_path: doc2 });
  assert.equal((await runTool(hooks, f.$, e1)).sent[0], e1, 'the overlay raised the threshold for big-*');
  const e2 = read({ agentId: 's1', file_path: doc2 });
  assert.deepEqual((await runTool(hooks, f.$, e2)).sent[0], { ...e2, limit: 80 }, 'scout keeps the shipped 24k');
  const e3 = read({ agentId: 'c1', file_path: '/w/lib.js' });
  const r3 = await runTool(hooks, f.$, e3);
  assert.deepEqual(r3.sent[0], { ...e3, limit: 80 }, 'code outline opt-in for coder');
  assert.match(r3.returned.context[0], /^Definitions/m);
  const e4 = read({ agentId: 's1', file_path: '/w/lib.js' });
  assert.equal((await runTool(hooks, f.$, e4)).sent[0], e4, 'never code for the others');
  const evs = outlineEvents(st, f).filter((x) => x.action === 'outline');
  assert.equal(evs.find((x) => x.agent === 'c1').sources['shape.read.code'], 'policy.json:code-outline');
});

test('a policy layer with errors or a config that does not parse: nothing is shaped, one error per load', async () => {
  for (const files of [{ '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'bad', when: { bogus: 1 }, set: { 'shape.read.minChars': 1 } }] }) }, { '/data/config.json': '{ not json' }]) {
    const { st, hooks, f } = setup({ files });
    const e = read();
    assert.equal((await runTool(hooks, f.$, e)).sent[0], e);
    assert.equal((await runTool(hooks, f.$, read({ tool_use_id: 'x2' }))).sent.length, 1);
    const errs = modLines(st, f.written).filter((x) => x.component === 'error' && x.action === 'shape-blocked');
    assert.equal(errs.length, 1);
  }
});

// ---------------------------------------------------------------- chaos (fail open)

test('chaos tool.call: each $ method x throw/reject/hang/eacces/garbage: next once, with the call as asked or the head call only; the answer as given or with the outline only', async () => {
  for (const method of MOD_METHODS) {
    for (const mode of MODES) {
      const cell = `${method}:${mode}`;
      const { hooks, f } = setup();
      const $ = breakMethod(f.$, method, mode);
      const e = read();
      const r = await runTool(hooks, $, e);
      assert.equal(r.sent.length, 1, `${cell}: next once`);
      if (r.sent[0] !== e) assert.deepEqual(r.sent[0], { ...e, limit: 80 }, `${cell}: only the line limit`);
      if (r.returned !== r.result) {
        const { context, ...rest } = r.returned;
        assert.deepEqual(rest, r.result, `${cell}: only context added`);
        assert.equal(context.length, 1);
        assert.equal(r.sent[0].limit, 80, `${cell}: context only with the head call`);
      }
      // Another tool on the broken engine: identity.
      const b = Object.freeze({ tool: 'Bash', tool_use_id: 'b', command: 'ls' });
      const rb = await runTool(hooks, $, b);
      assert.equal(rb.sent[0], b, cell);
      assert.equal(rb.returned, rb.result, cell);
    }
  }
});

test('chaos tool.call: every $ method hangs at once (the clock aside): the Read runs as asked within the deadline and the timeout is logged', async () => {
  const { st, hooks, f } = setup();
  let $ = f.$;
  for (const m of MOD_METHODS) if (m !== 'clock.after') $ = breakMethod($, m, 'hang');
  const e = read();
  const t0 = Date.now();
  const r = await runTool(hooks, $, e);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.sent[0], e);
  assert.equal(r.returned, r.result);
  assert.ok(st.lines.map((l) => JSON.parse(l)).some((x) => x.component === 'error' && /timed out/.test(x.message)));
});

test('a plan that finishes after its deadline decides nothing (the Read already ran as asked)', async () => {
  const { hooks, f } = setup();
  let release;
  const gate = new Promise((res) => (release = res));
  const slow = { ...f.$, fs: { ...f.$.fs, read: async (p) => (String(p) === DOC ? (await gate, f.$.fs.read(p)) : f.$.fs.read(p)) } };
  const e = read();
  const r = await runTool(hooks, slow, e);
  assert.equal(r.sent[0], e, 'past the deadline: as asked');
  release();
  await new Promise((res) => setTimeout(res, 20));
  // The late plan left nothing behind: the next Read of the same file is shaped normally (not taken as a repeat).
  const r2 = await runTool(hooks, f.$, read({ tool_use_id: 'r2' }));
  assert.deepEqual(r2.sent[0], { ...read({ tool_use_id: 'r2' }), limit: 80 });
});

void DEFAULTS;
void bigJson;
