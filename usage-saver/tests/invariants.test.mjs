// B7 `invariants` (PLAN §9 R3): the stub compaction answer on generated histories. For every history the
// answer keeps every message it did not stub as the engine's own object (handle kept), keeps every
// tool_use / tool_result pair and error flag, never touches message 0 or the last K requests, stubs only
// large non-error text results, names a file that holds each cleared text byte for byte (the handle is
// resolvable), is byte-stable across planning runs and compaction generations, and `checkStub` catches every
// kind of violation (so a faulty plan falls back to the native summary). Plus acceptance, the per-agent
// window rule, the keep-file text and the scale budget (4,000 messages / ~1M tokens < 200 ms).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as compact from '../lib/compact.mjs';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
// B7 review F4: tools outside the allowlist (Agent, WebFetch, an MCP tool, Edit) are in the mix and never stubbed.
const TOOLS = ['Bash', 'Bash', 'Read', 'Read', 'Grep', 'Glob', 'Agent', 'WebFetch', 'mcp__srv__q', 'Edit'];
const LINES = ['plain output line', 'POC: marker kept here', 'CONTROL: baseline', '  error: x.c:12: failed', 'ünïcödé 日本 😀 line', 'tab\there\r', 'DONE R2'];

function body(r, n) {
  const out = [];
  let len = 0;
  while (len < n) {
    // B7 review F2: a safety stop now and then, anywhere in a line (such a result is never stubbed).
    const l = r() < 0.002 ? `${r() < 0.5 ? '' : 'note: '}SAFETY-STOP: never touch prod (zone A)` : r() < 0.15 ? pick(r, LINES) : `${pick(r, ['row', 'item', 'log'])} ${Math.floor(r() * 1e6)} ${'x'.repeat(Math.floor(r() * 120))}`;
    out.push(l);
    len += l.length + 1;
  }
  return out.join(r() < 0.1 ? '\r\n' : '\n');
}

// A generated history in the engine's SessionMessage shape (handles on every engine message).
function history(seed, turns = 30) {
  const r = rng(seed);
  let h = 0;
  const msgs = [{ role: 'user', text: 'the task: do X, then Y', toolUses: [], handle: `h${h++}` }];
  let id = 0;
  for (let t = 0; t < turns; t++) {
    if (r() < 0.1) msgs.push({ role: 'user', text: `a new prompt ${t}`, toolUses: [], handle: `h${h++}` });
    const n = r() < 0.15 ? 0 : 1 + Math.floor(r() * 3);
    const uses = Array.from({ length: n }, () => ({ tool_use_id: `toolu_${seed}_${id++}`, tool: pick(r, TOOLS), input: { command: 'cmd '.repeat(Math.floor(r() * 5)) } }));
    // B7 review F3: one request's answer stored as several assistant rows (its text, then each tool call).
    if (n > 0 && r() < 0.3) {
      msgs.push({ role: 'assistant', text: `aloud ${t}`, toolUses: [], handle: `h${h++}` });
      for (const u of uses) msgs.push({ role: 'assistant', text: '', toolUses: [u], handle: `h${h++}` });
    } else msgs.push({ role: 'assistant', text: r() < 0.5 ? `aloud ${t}` : '', toolUses: uses, handle: `h${h++}` });
    if (n === 0) continue;
    const results = uses.map((u) => {
      const kind = r();
      if (kind < 0.07) return { tool_use_id: u.tool_use_id, isError: true, text: body(r, 3000) };
      if (kind < 0.12) return { tool_use_id: u.tool_use_id, isError: false, text: '' };
      if (kind < 0.15) return { tool_use_id: u.tool_use_id, isError: false, text: 'img', result: { type: 'image' } };
      if (kind < 0.2) return { tool_use_id: u.tool_use_id, isError: false, text: compact.STUB_PREFIX + ' Bash output, 9 chars, 1 lines; first line: "x"; the whole text is in /old/f.txt]' };
      return { tool_use_id: u.tool_use_id, isError: false, text: body(r, Math.floor(r() < 0.5 ? r() * 1500 : 1500 + r() * 18000)), meta: r() < 0.1 ? { k: 1 } : undefined };
    });
    msgs.push({ role: 'user', text: r() < 0.2 ? '<system-reminder>note</system-reminder>' : '', toolUses: [], toolResults: results, handle: `h${h++}` });
  }
  msgs.push({ role: 'assistant', text: 'last answer', toolUses: [], handle: `h${h++}` });
  return msgs.map((m) => Object.freeze({ ...m, toolResults: m.toolResults ? Object.freeze(m.toolResults.map((x) => Object.freeze(x))) : undefined }));
}

const DIR = '/proj/sess/tool-results';

function assertInvariants(msgs, p, keepRecent, label) {
  assert.ok(p.ok, `${label}: ${p.reason}`);
  const chk = compact.checkStub(msgs, p.out, p.stubs, { keepFrom: p.keepFrom });
  assert.ok(chk.ok, `${label}: ${chk.problems.join('; ')}`);
  assert.equal(p.out.length, msgs.length, `${label}: count`);
  assert.equal(p.out[0], msgs[0], `${label}: message 0`);
  assert.equal(p.keepFrom, compact.keepFromIndex(msgs, keepRecent));
  assert.ok(compact.checkStub(msgs, p.out, p.stubs, { keepRecent }).ok, `${label}: checkStub computes the same kept part`);
  // A request = a run of consecutive assistant rows: the last keepRecent runs are kept, and the kept part starts
  // at a run's first row.
  let runs = 0;
  for (let i = msgs.length - 1; i >= p.keepFrom; i--) if (msgs[i].role === 'assistant' && !(msgs[i - 1] && msgs[i - 1].role === 'assistant')) runs++;
  assert.ok(runs >= keepRecent, `${label}: the last ${keepRecent} requests kept`);
  assert.ok(!(msgs[p.keepFrom - 1] && msgs[p.keepFrom - 1].role === 'assistant'), `${label}: never a request cut in two`);
  const toolOf = new Map();
  for (const m of msgs) if (m.role === 'assistant') for (const u of m.toolUses || []) toolOf.set(u.tool_use_id, u.tool);
  const stubbedIdx = new Set(p.stubs.map((s) => s.index));
  const files = new Set();
  for (let i = 0; i < msgs.length; i++) {
    if (!stubbedIdx.has(i)) {
      assert.equal(p.out[i], msgs[i], `${label}: message ${i} handed back as the engine's own`);
      continue;
    }
    assert.ok(i >= 1 && i < p.keepFrom);
    const a = msgs[i];
    const b = p.out[i];
    assert.equal(b.handle, undefined);
    assert.equal(b.role, 'user');
    assert.equal(b.text, a.text);
    assert.equal(b.toolResults.length, a.toolResults.length);
    assert.ok(a.toolResults.every((x) => x.text !== '' && !(x.result && x.result.type === 'image')), `${label}: a message with a non-text result is never rebuilt`);
    for (let j = 0; j < a.toolResults.length; j++) {
      assert.equal(b.toolResults[j].tool_use_id, a.toolResults[j].tool_use_id);
      assert.equal(!!b.toolResults[j].isError, !!a.toolResults[j].isError);
      if (b.toolResults[j].text === a.toolResults[j].text) {
        assert.equal(b.toolResults[j], a.toolResults[j], `${label}: an untouched result is the same object`);
        continue;
      }
      assert.ok(!a.toolResults[j].isError, `${label}: never an error result`);
      assert.ok(a.toolResults[j].text.length >= compact.STUB.minChars, `${label}: never a short result`);
      assert.ok(compact.STUB_TOOLS.includes(toolOf.get(a.toolResults[j].tool_use_id)), `${label}: only a tool of the allowlist`);
      assert.ok(!a.toolResults[j].text.includes('SAFETY-STOP'), `${label}: never a result holding a safety stop`);
      assert.ok(compact.isStubText(b.toolResults[j].text));
    }
  }
  for (const s of p.stubs) {
    assert.equal(s.original, msgs[s.index].toolResults[s.j].text, `${label}: the stub keeps the text it replaced`);
    assert.ok(s.text.includes(s.file));
    assert.ok(s.file.startsWith(DIR + '/usage-saver-compact-'));
    assert.ok(!files.has(s.file), `${label}: one file per result`);
    files.add(s.file);
    assert.ok(!s.original.includes('SAFETY-STOP'), `${label}: a safety stop is never cleared`);
  }
}

test('invariants: 300 generated histories x keepRecent 1/3/10: only large non-error text results become stubs; everything else is the engine\'s own message; checkStub agrees', () => {
  let planned = 0;
  let stubs = 0;
  const reasons = {};
  for (let seed = 1; seed <= 300; seed++) {
    const msgs = history(seed, 10 + (seed % 40));
    for (const keepRecent of [1, 3, 10]) {
      const p = compact.planStub(msgs, { keepRecent, dir: DIR, markers: ['POC:', 'CONTROL:'] });
      if (!p.ok) {
        reasons[p.reason] = (reasons[p.reason] || 0) + 1;
        assert.ok(['nothing-to-stub', 'too-short'].includes(p.reason), p.reason);
        continue;
      }
      planned++;
      stubs += p.stubs.length;
      assertInvariants(msgs, p, keepRecent, `seed ${seed} k ${keepRecent}`);
    }
  }
  assert.ok(planned >= 600 && stubs >= 3000, `coverage: ${planned} plans, ${stubs} stubs, ${JSON.stringify(reasons)}`);
});

test('invariants: handles are resolvable: each named file, written as the mod writes it, holds the cleared text byte for byte', () => {
  for (let seed = 400; seed < 440; seed++) {
    const msgs = history(seed, 40);
    const p = compact.planStub(msgs, { keepRecent: 3, dir: DIR });
    if (!p.ok) continue;
    const fsMap = new Map(p.stubs.map((s) => [s.file, Buffer.from(s.original, 'utf8')]));
    for (const s of p.stubs) {
      const m = /the whole text is in (\S+) \((?:Read it|Read that file)/.exec(s.text);
      assert.ok(m, 'the stub names its file');
      assert.equal(fsMap.get(m[1]).toString('utf8'), msgs[s.index].toolResults[s.j].text);
    }
  }
});

test('invariants: byte-stable: the same history gives the same stub bytes; a later compaction keeps every earlier stub byte-identical and adds stubs only after them', () => {
  for (let seed = 500; seed < 560; seed++) {
    const msgs = history(seed, 30);
    const a = compact.planStub(msgs, { keepRecent: 3, dir: DIR, markers: ['POC:'] });
    const b = compact.planStub(msgs, { keepRecent: 3, dir: DIR, markers: ['POC:'] });
    if (!a.ok) continue;
    assert.deepEqual(a.stubs.map((s) => s.text), b.stubs.map((s) => s.text));
    // Generation 2: the stubbed history goes on (engine handles on the rebuilt messages now) and grows.
    const gen1 = a.out.map((m, i) => (m.handle ? m : { ...m, handle: `g1-${i}` }));
    const more = history(seed + 10000, 12).slice(1).map((m) => ({ ...m, handle: `n-${m.handle}` }));
    const grown = [...gen1, ...more];
    const c = compact.planStub(grown, { keepRecent: 3, dir: DIR, markers: ['POC:'] });
    if (!c.ok) {
      assert.equal(c.reason, 'nothing-to-stub');
      continue;
    }
    assertInvariants(grown, { ...c }, 3, `gen2 seed ${seed}`);
    for (const s of c.stubs) assert.ok(s.index >= 1, 'only results that were whole are stubbed now');
    for (let i = 0; i < gen1.length; i++) if (a.stubs.some((s) => s.index === i)) assert.equal(c.out[i], grown[i], 'an earlier stub is never rebuilt again');
    // Re-stub after a resume: the originals come back; re-stubbing exactly the recorded ids gives the bytes of generation 1.
    const ids = new Set(a.stubs.map((s) => s.toolUseId));
    const re = compact.planStub(msgs, { keepRecent: 3, dir: DIR, markers: ['POC:'], onlyIds: ids });
    assert.ok(re.ok);
    assert.deepEqual(re.stubs.map((s) => s.text), a.stubs.map((s) => s.text), 'a re-stub is byte-identical');
  }
});

// Each mutation of a valid answer must fail the check (and so fall back to the native summary).
test('invariants: checkStub catches every kind of violation of a valid answer', () => {
  const msgs = history(7, 40);
  const p = compact.planStub(msgs, { keepRecent: 3, dir: DIR });
  assert.ok(p.ok && p.stubs.length >= 3);
  const s0 = p.stubs[0];
  const clone = () => p.out.slice();
  const editStub = (f) => {
    const o = clone();
    const m = o[s0.index];
    o[s0.index] = { ...m, toolResults: m.toolResults.map((x, j) => (j === s0.j ? f(x) : x)) };
    return o;
  };
  const shortIdx = msgs.findIndex((m, i) => i < p.keepFrom && i > 0 && m.role === 'user' && m.toolResults && m.toolResults.some((x) => x.text.length > 0 && x.text.length < 500 && !x.isError));
  const errIdx = msgs.findIndex((m, i) => i < p.keepFrom && i > 0 && m.role === 'user' && m.toolResults && m.toolResults.some((x) => x.isError));
  const cases = {
    'a kept message changed': () => {
      const o = clone();
      o[o.length - 1] = { ...o[o.length - 1] };
      return [o, p.stubs];
    },
    'a kept user message rebuilt without its handle (same content)': () => {
      const o = clone();
      const i = o.findIndex((m, k) => k >= p.keepFrom && m.role === 'user' && Array.isArray(m.toolResults) && m.toolResults.length);
      assert.ok(i > 0, 'the kept part holds a result message');
      o[i] = { role: 'user', text: o[i].text, toolUses: [], toolResults: o[i].toolResults };
      return [o, p.stubs];
    },
    'message 0 changed': () => {
      const o = clone();
      o[0] = { ...o[0] };
      return [o, p.stubs];
    },
    'a message dropped': () => [clone().slice(0, -1), p.stubs],
    'a message added': () => [[...clone(), { role: 'user', text: 'x', toolUses: [] }], p.stubs],
    'tool_use_id changed': () => [editStub((x) => ({ ...x, tool_use_id: 'toolu_other' })), p.stubs],
    'isError flipped': () => [editStub((x) => ({ ...x, isError: true })), p.stubs],
    'stub without its file': () => [editStub((x) => ({ ...x, text: compact.STUB_PREFIX + ' gone]' })), p.stubs],
    'result replaced by prose': () => [editStub((x) => ({ ...x, text: 'summary of it' })), p.stubs],
    'user text changed': () => {
      const o = clone();
      o[s0.index] = { ...o[s0.index], text: 'changed' };
      return [o, p.stubs];
    },
    'a handle on a rebuilt message': () => {
      const o = clone();
      o[s0.index] = { ...o[s0.index], handle: 'stolen' };
      return [o, p.stubs];
    },
    'an assistant message rebuilt': () => {
      const o = clone();
      const i = o.findIndex((m, k) => k > 0 && k < p.keepFrom && m.role === 'assistant');
      o[i] = { role: 'assistant', text: o[i].text, toolUses: o[i].toolUses };
      return [o, p.stubs];
    },
    'tool calls on a rebuilt user message': () => {
      const o = clone();
      o[s0.index] = { ...o[s0.index], toolUses: [{ tool_use_id: 'x', tool: 'Bash', input: {} }] };
      return [o, p.stubs];
    },
    'a stub not listed': () => [clone(), p.stubs.slice(1)],
    'a listed stub with another original': () => [clone(), p.stubs.map((s, i) => (i === 0 ? { ...s, original: 'other' } : s))],
    'a short result stubbed': () => {
      const o = clone();
      const m = msgs[shortIdx];
      const j = m.toolResults.findIndex((x) => x.text.length > 0 && x.text.length < 500 && !x.isError);
      const file = `${DIR}/f.txt`;
      o[shortIdx] = { role: 'user', text: m.text, toolUses: [], toolResults: m.toolResults.map((x, k) => (k === j ? { ...x, text: compact.STUB_PREFIX + ' ' + file + ']' } : x)) };
      return [o, [...p.stubs, { index: shortIdx, j, file, original: m.toolResults[j].text }]];
    },
    'an error result stubbed': () => {
      const o = clone();
      const m = msgs[errIdx];
      const j = m.toolResults.findIndex((x) => x.isError);
      const file = `${DIR}/e.txt`;
      o[errIdx] = { role: 'user', text: m.text, toolUses: [], toolResults: m.toolResults.map((x, k) => (k === j ? { ...x, text: compact.STUB_PREFIX + ' ' + file + ']' } : x)) };
      return [o, [...p.stubs, { index: errIdx, j, file, original: m.toolResults[j].text }]];
    },
  };
  // B7 review F11: checkStub's own rules.
  const disallowedIdx = msgs.findIndex((m, i) => i > 0 && i < p.keepFrom && m.role === 'user' && m.toolResults && m.toolResults.length === 1 && m.toolResults[0].text.length >= 2000 && !m.toolResults[0].isError && msgs[i - 1].toolUses && msgs[i - 1].toolUses.some((u) => !compact.STUB_TOOLS.includes(u.tool) && u.tool_use_id === m.toolResults[0].tool_use_id));
  if (disallowedIdx > 0) {
    cases['a result of a tool outside the allowlist stubbed'] = () => {
      const o = clone();
      const m = msgs[disallowedIdx];
      const file = `${DIR}/d.txt`;
      o[disallowedIdx] = { role: 'user', text: m.text, toolUses: [], toolResults: [{ ...m.toolResults[0], text: compact.STUB_PREFIX + ' ' + file + ']' }] };
      return [o, [...p.stubs, { index: disallowedIdx, j: 0, file, original: m.toolResults[0].text }]];
    };
  }
  cases['a row outside allowIds rebuilt'] = () => [clone(), p.stubs, { allowIds: new Set() }];
  cases['a kept part other than keepRecent gives'] = () => [clone(), p.stubs, { keepRecent: 1 }];
  assert.ok(shortIdx > 0 && errIdx > 0, 'the fixture holds a short and an error result before the kept part');
  for (const [name, make] of Object.entries(cases)) {
    const [o, stubs, extra] = make();
    assert.equal(compact.checkStub(msgs, o, stubs, { keepFrom: p.keepFrom, ...(extra || {}) }).ok, false, name);
  }
  // A SAFETY-STOP result stubbed (a hand-made history) and a rebuilt row holding a non-text result.
  const ss = [msgs[0], { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'toolu_ss', tool: 'Bash', input: {} }], handle: 'a' }, { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_ss', isError: false, text: `x\nlog: SAFETY-STOP: never\n${'y'.repeat(4000)}` }], handle: 'b' }, { role: 'assistant', text: 'z', toolUses: [], handle: 'c' }];
  const ssOut = [ss[0], ss[1], { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_ss', isError: false, text: `${compact.STUB_PREFIX} ${DIR}/s.txt]` }] }, ss[3]];
  assert.equal(compact.checkStub(ss, ssOut, [{ index: 2, j: 0, file: `${DIR}/s.txt`, original: ss[2].toolResults[0].text }], { keepFrom: 3 }).ok, false, 'a safety stop stubbed');
  assert.equal(compact.planStub(ss, { keepRecent: 1, dir: DIR }).reason, 'nothing-to-stub', 'never planned');
  const img = [msgs[0], ss[1], { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_ss', isError: false, text: 'y'.repeat(4000), result: { type: 'image' } }], handle: 'b' }, ss[3]];
  const imgOut = [img[0], img[1], { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_ss', isError: false, text: `${compact.STUB_PREFIX} ${DIR}/i.txt]` }] }, img[3]];
  assert.equal(compact.checkStub(img, imgOut, [{ index: 2, j: 0, file: `${DIR}/i.txt`, original: img[2].toolResults[0].text }], { keepFrom: 3 }).ok, false, 'a non-text result rebuilt');
  // keepFrom itself is checked.
  assert.equal(compact.checkStub(msgs, p.out, p.stubs, { keepFrom: 1 }).ok, false);
});

test('invariants: bad inputs never plan (native): not an array, too short, too long, a message of another shape, no folder', () => {
  const msgs = history(3, 20);
  assert.equal(compact.planStub(null, { dir: DIR }).reason, 'bad-input');
  assert.equal(compact.planStub(msgs.slice(0, 2), { dir: DIR }).reason, 'too-short');
  assert.equal(compact.planStub([...msgs, { role: 'system', text: '' }], { dir: DIR }).reason, 'bad-input');
  assert.equal(compact.planStub([...msgs, null], { dir: DIR }).reason, 'bad-input');
  assert.equal(compact.planStub(msgs, { dir: '' }).reason, 'no-folder');
  assert.equal(compact.planStub(Array.from({ length: compact.STUB.maxMessages + 1 }, () => ({ role: 'user', text: '' })), { dir: DIR }).reason, 'too-long');
  // A tool_use_id that cannot name a file leaves its result whole.
  const odd = [msgs[0], { role: 'assistant', text: '', toolUses: [{ tool_use_id: '../../etc', tool: 'Bash', input: {} }], handle: 'a' }, { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: '../../etc', isError: false, text: 'x'.repeat(9000) }], handle: 'b' }, { role: 'assistant', text: 'z', toolUses: [], handle: 'c' }];
  assert.equal(compact.planStub(odd, { dir: DIR, keepRecent: 1 }).reason, 'nothing-to-stub');
});

test('acceptance: the stubs must free at least the share asked (never below 35 %) and leave the loop below its firing point; a /compact needs only the share', () => {
  const a = compact.acceptStub({ ctxTokens: 100000, totalChars: 0, freedChars: 120000, window: 200000, minFreedShare: 0.35 });
  assert.equal(a.ok, true);
  assert.equal(a.freedTokens, 40000);
  assert.equal(a.share, 0.4);
  assert.equal(compact.acceptStub({ ctxTokens: 100000, freedChars: 100000, window: 200000, minFreedShare: 0.35 }).reason, 'below-share');
  assert.equal(compact.acceptStub({ ctxTokens: 100000, freedChars: 110000, window: 200000, minFreedShare: 0.1 }).need, 0.35, 'never below 35 %');
  assert.equal(compact.acceptStub({ ctxTokens: 100000, freedChars: 150000, window: 200000, minFreedShare: 0.6 }).reason, 'below-share');
  assert.equal(compact.acceptStub({ ctxTokens: 400000, freedChars: 420003, window: 300000, minFreedShare: 0.35 }).reason, 'too-big-after', 'after 259,999 is within 10k of the firing point 267,000');
  assert.equal(compact.acceptStub({ ctxTokens: 400000, freedChars: 450000, window: 300000, minFreedShare: 0.35 }).ok, true, 'after 250,000');
  assert.equal(compact.acceptStub({ ctxTokens: 400000, freedChars: 420003, window: 300000, minFreedShare: 0.35, manual: true }).ok, true);
  const est = compact.acceptStub({ ctxTokens: null, totalChars: 300000, freedChars: 150000, window: null, minFreedShare: 0.35 });
  assert.equal(est.ctxSource, 'estimate');
  assert.equal(est.ok, true);
});

test('firing point: window - 20k - 13k, or with a percent override the lower of (window - 20k) x pct and that (binary 2.1.330)', () => {
  assert.equal(compact.firingPoint(433000, null), 400000);
  assert.equal(compact.firingPoint(100000, '70'), 56000);
  assert.equal(compact.firingPoint(100000, 95), 67000);
  assert.equal(compact.firingPoint(100000, 'x'), 67000);
  assert.equal(compact.firingPoint(null, 50), null);
  assert.equal(compact.acceptStub({ ctxTokens: 60000, freedChars: 63000, window: 100000, pct: '70', minFreedShare: 0.35 }).ok, true, 'after 39,000 < 56,000 - 10,000');
  assert.equal(compact.acceptStub({ ctxTokens: 72000, freedChars: 75600, window: 100000, pct: '70', minFreedShare: 0.35 }).reason, 'too-big-after', 'after 46,800 >= 46,000');
});

test('per-agent window: skip only an auto trigger, never a teammate, only above the plugin\'s own floor, and 20k below the own firing point by an upper estimate', () => {
  const base = { trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 310000, modelWindow: 1000000 };
  assert.deepEqual(compact.windowSkip(base), { skip: true, reason: 'agent-window', firing: 400000 });
  // B7 review F5: the model's own window caps the firing point; unknown, a failed last request, or no request
  // since the previous skip: no skip.
  assert.deepEqual(compact.windowSkip({ ...base, modelWindow: 400000, size: 300000 }), { skip: true, reason: 'agent-window', firing: 367000 });
  assert.equal(compact.windowSkip({ ...base, modelWindow: 400000, size: 350000 }).reason, 'near-own-window', 'a 400k model: 350k is within 20k of 367k');
  for (const [k, v, reason] of [['modelWindow', null, 'model-window-unknown'], ['modelWindow', 0, 'model-window-unknown'], ['lastOk', false, 'last-request-failed'], ['sinceSkip', false, 'no-request-since-skip'], ['trigger', 'manual', 'not-auto'], ['trigger', 'precompute', 'not-auto'], ['kind', 'teammate', 'teammate'], ['kind', 'main-interactive', 'main-or-unknown-kind'], ['kind', null, 'main-or-unknown-kind'], ['floorIsOwn', false, 'floor-not-own'], ['wantWindow', 333000, 'no-higher-window'], ['wantWindow', null, 'no-higher-window'], ['size', 380000, 'near-own-window'], ['size', NaN, 'near-own-window']]) {
    assert.equal(compact.windowSkip({ ...base, [k]: v }).skip, false, `${k}=${v}`);
    assert.equal(compact.windowSkip({ ...base, [k]: v }).reason, reason);
  }
  // The upper estimate: the history at 2.5 chars per token + 20k, or the last request if larger.
  assert.equal(compact.sizeNow(100000, 250000), 120000);
  assert.equal(compact.sizeNow(300000, 1000), 300000);
  assert.equal(compact.sizeNow(null, 2500000), 1020000);
});

test('keep-file text: byte-stable, BOM and trailing blanks dropped, over 1,500 chars cut at a line break with a fixed note naming the file; NUL or replacement characters refused', () => {
  assert.deepEqual(compact.keepText('﻿a\r\nb\n\n'), { text: 'a\r\nb', chars: 4, cut: false, problem: null });
  const long = Array.from({ length: 100 }, (_, i) => `${i}. item ${'x'.repeat(20)}`).join('\n');
  const k = compact.keepText(long);
  assert.equal(k.cut, true);
  assert.ok(k.text.endsWith(compact.KEEP_CUT_NOTE));
  const kept = k.text.slice(0, -compact.KEEP_CUT_NOTE.length - 1);
  assert.ok(kept.length <= compact.KEEP_MAX_CHARS && long.startsWith(kept) && long[kept.length] === '\n', 'cut at a line break');
  assert.equal(compact.keepText(long).text, k.text, 'byte-stable');
  assert.equal(compact.keepText('a\u0000b').problem, 'not text');
  assert.equal(compact.keepText('bad �').problem, 'not text');
  assert.equal(compact.keepText('  \n').problem, 'empty');
  const emoji = '😀'.repeat(800);
  const e = compact.keepText(emoji);
  assert.ok(e.text.isWellFormed(), 'never cut inside a surrogate pair');
  assert.equal(compact.composeInstructions('G', null), 'G\n');
  assert.equal(compact.composeInstructions('G', 'K'), `G\n\n${compact.KEEP_HEADER}\nK\n`);
  assert.equal(compact.composeInstructions('G'.repeat(10001), null), null);
});

test('scale: a 4,000-message history of about 1M tokens is planned and checked within 200 ms, without serialising large results', () => {
  const msgs = [{ role: 'user', text: 'task', toolUses: [], handle: 'h0' }];
  const big = 'y'.repeat(1500);
  for (let i = 0; i < 2000; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_s${i}`, tool: 'Bash', input: { command: 'run' } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_s${i}`, isError: false, text: `line one ${i}\n${big}${i % 3 === 0 ? 'z'.repeat(3000) : ''}` }], handle: `u${i}` });
  }
  const chars = compact.historyChars(msgs);
  assert.ok(chars / 2.5 > 1_000_000 * 0.9, `≈ 1M tokens (${chars} chars)`);
  let best = Infinity;
  let p;
  for (let k = 0; k < 3; k++) {
    const t0 = performance.now();
    p = compact.planStub(msgs, { keepRecent: 10, dir: DIR, markers: ['POC:'] });
    const chk = compact.checkStub(msgs, p.out, p.stubs, { keepFrom: p.keepFrom });
    best = Math.min(best, performance.now() - t0);
    assert.ok(p.ok && chk.ok);
  }
  assert.ok(best < 200, `${best.toFixed(1)} ms`);
  assert.ok(p.stubs.length > 600);
});
