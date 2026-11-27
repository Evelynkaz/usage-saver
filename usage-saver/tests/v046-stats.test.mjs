// 0.4.6 item 4b (SPEC-0.4.6 "## 4"): honest stats, on fixture transcripts and data folders.
// (1) read-backs: the salt of the session's own data folder, each read-back counted once (the latest saved event
// of that file and agent owns it); (2) the compaction block; (3) hidden requests; (4) the counterfactual and
// `stats --vs-off`; (5) the lever table's title.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as tel from '../lib/telemetry.mjs';
import * as stats from '../scripts/stats.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, isolatedEnv } from './helpers.mjs';

const SID = 'c4600000-0000-4000-8000-000000000001';
const SALT_A = 'a'.repeat(32);
const SALT_B = 'b'.repeat(32);
const T0 = Date.UTC(2026, 10, 26, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const M = 60000;
const MODEL = 'claude-mythos-5-2';

// A fixture: CLAUDE_CONFIG_DIR with two data folders (the first one, alphabetically, is another install's with its
// own salt and no record of this session), and a project transcript of the session.
function fixture({ rows, events = [], records = [], subagents = {}, single = false } = {}) {
  const base = tmpDir();
  const cfg = path.join(base, 'cfg');
  const other = path.join(cfg, 'plugins', 'data', 'usage-saver-inline');
  const own = path.join(cfg, 'plugins', 'data', 'usage-saver-usage-saver');
  for (const [d, s] of single ? [[own, SALT_B]] : [[other, SALT_A], [own, SALT_B]]) {
    fs.mkdirSync(path.join(d, 'state'), { recursive: true });
    fs.writeFileSync(path.join(d, 'state', 'telemetry-salt'), s);
  }
  if (!single) fs.writeFileSync(path.join(other, 'events.jsonl'), JSON.stringify({ ts: iso(T0), session: 'another-session', component: 'lifecycle', action: 'applied' }) + '\n');
  fs.writeFileSync(path.join(own, 'events.jsonl'), events.map((e) => JSON.stringify({ session: SID, agent: null, ...e })).join('\n') + (events.length ? '\n' : ''));
  const tdir = path.join(own, 'telemetry', SID);
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, 'load1-0.jsonl'), records.map((r) => JSON.stringify({ session: SID, load: 'load1', ...r })).join('\n') + (records.length ? '\n' : ''));
  const proj = path.join(cfg, 'projects', '-work');
  fs.mkdirSync(proj, { recursive: true });
  const main = path.join(proj, `${SID}.jsonl`);
  fs.writeFileSync(main, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  for (const [id, list] of Object.entries(subagents)) {
    const sd = path.join(proj, SID, 'subagents');
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, `agent-${id}.jsonl`), list.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  return { base, cfg, own, other, main, env: { CLAUDE_CONFIG_DIR: cfg, USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '', HOME: base } };
}

let mid = 0;
// One request of the transcript: its usage and its tool calls.
function req(ms, { cr = 20000, cw = 1000, cw5 = 0, out = 100, think = 40, uses = [], model = MODEL, text } = {}) {
  mid++;
  const content = [...(text ? [{ type: 'text', text }] : []), ...uses.map((u, i) => ({ type: 'tool_use', id: `toolu_${mid}_${i}`, name: u.name, input: u.input }))];
  return { type: 'assistant', timestamp: iso(ms), message: { id: `msg_${mid}`, model, stop_reason: uses.length ? 'tool_use' : 'end_turn', content, usage: { input_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, cache_creation: { ephemeral_5m_input_tokens: cw5, ephemeral_1h_input_tokens: cw - cw5 }, output_tokens: out, output_tokens_details: { thinking_tokens: think } } } };
}
const boundary = (ms, meta = {}) => ({ type: 'system', subtype: 'compact_boundary', timestamp: iso(ms), compactMetadata: { trigger: 'auto', preTokens: 400000, postTokens: 20000, ...meta } });
const summaryRow = (ms) => ({ type: 'user', isCompactSummary: true, timestamp: iso(ms), message: { role: 'user', content: 'SECRET-SUMMARY-TEXT' } });

async function report(fx, argv) {
  const args = stats.parseArgs(['--session', SID, '--transcript', fx.main, ...argv]);
  return stats.buildReport(args, fx.env);
}

// ---------------------------------------------------------------- (1) read-backs

test('4b(1): read-backs are joined with the salt of the session\'s own data folder, not the first folder that has a salt (two installs: inline and marketplace)', async () => {
  const fx0 = fixture({ rows: [] });
  const spillFile = path.join(fx0.own, 'spill', 'c46', 'out-1.txt');
  rm(fx0.base);
  const rows = [req(T0), req(T0 + 2 * M, { uses: [{ name: 'Read', input: { file_path: spillFile, offset: 1, limit: 50 } }] }), req(T0 + 3 * M)];
  const events = [{ ts: iso(T0 + M), component: 'spill', action: 'spill', pathHash: tel.pathHash(spillFile, SALT_B), chars: 40000, savedChars: 36000 }];
  const fx = fixture({ rows, events });
  try {
    const rep = await report(fx, ['--json']);
    assert.ok(!rep.error, rep.error);
    assert.deepEqual(rep.eventDirs, [fx.other, fx.own], 'both folders read');
    const spill = rep.levers.byLever.find((x) => x.lever === 'spill');
    assert.equal(spill.readBacks, 1, 'the ranged Read of the spill file is a read-back');
    assert.equal(rep.g7.spill.readBack, 1);
  } finally {
    rm(fx.base);
  }
});

test('4b(1): each read-back is counted once, under the latest earlier spill or outline event of that file and agent (a file outlined twice, a spill file outlined)', async () => {
  const doc = '/work/docs/big.md';
  const fx0 = fixture({ rows: [] });
  const spillFile = path.join(fx0.own, 'spill', 'c46', 'out-2.txt');
  rm(fx0.base);
  const R = (ms, input) => req(ms, { uses: [{ name: 'Read', input }] });
  const rows = [
    R(T0, { file_path: doc }), // outlined (e1)
    R(T0 + 2 * M, { file_path: doc, offset: 100, limit: 50 }), // read-back of e1
    R(T0 + 4 * M, { file_path: doc }), // read-back of e1; outlined again (e2)
    R(T0 + 6 * M, { file_path: doc, offset: 300, limit: 50 }), // read-back of e2 only
    R(T0 + 8 * M, { file_path: spillFile }), // read-back of the spill (s1); outlined (e3)
    R(T0 + 10 * M, { file_path: spillFile, offset: 5, limit: 5 }), // read-back of e3 only
    req(T0 + 12 * M),
  ];
  const H = (p) => tel.pathHash(p, SALT_B);
  const events = [
    { ts: iso(T0 + 30000), component: 'outline', action: 'outline', pathHash: H(doc), chars: 50000, savedChars: 40000, outlineChars: 1000 },
    { ts: iso(T0 + 4 * M + 30000), component: 'outline', action: 'outline', pathHash: H(doc), chars: 50000, savedChars: 40000, outlineChars: 1000 },
    { ts: iso(T0 + 7 * M), component: 'spill', action: 'spill', pathHash: H(spillFile), chars: 30000, savedChars: 26000 },
    { ts: iso(T0 + 8 * M + 30000), component: 'outline', action: 'outline', pathHash: H(spillFile), chars: 30000, savedChars: 20000, outlineChars: 900 },
  ];
  const fx = fixture({ rows, events });
  try {
    const rep = await report(fx, ['--json']);
    const rows2 = rep.levers.rows.filter((x) => x.lever === 'outline' || x.lever === 'spill');
    assert.deepEqual(rows2.map((x) => [x.lever, x.readBacks]), [['outline', 2], ['outline', 1], ['spill', 1], ['outline', 1]]);
    assert.equal(rep.levers.byLever.find((x) => x.lever === 'outline').readBacks, 4);
    assert.deepEqual(rep.g7.outline, { outlined: 3, readAgain: 3 });
    const text = stats.formatReport(rep, {});
    assert.match(text, /outline read-back share: 3 of 3 outlined reads read again/);
  } finally {
    rm(fx.base);
  }
});

test('4b(1): a tool call that the transcript repeats in later rows of its message is counted once (the long-session replay: read-backs and "repeated" Writes that were counted more than once)', async () => {
  const fx0 = fixture({ rows: [], single: true });
  const spillFile = path.join(fx0.own, 'spill', 'c46', 'out-3.txt');
  rm(fx0.base);
  const one = req(T0 + 2 * M, { uses: [{ name: 'Read', input: { file_path: spillFile, offset: 1, limit: 9 } }, { name: 'Write', input: { file_path: '/work/notes.md', content: 'x'.repeat(500) } }] });
  // The engine writes a row per content block; here each later row repeats the earlier blocks of the message.
  const rows = [req(T0), { ...one, message: { ...one.message, content: one.message.content.slice(0, 1) } }, one, one, req(T0 + 3 * M)];
  const events = [{ ts: iso(T0 + M), component: 'spill', action: 'spill', pathHash: tel.pathHash(spillFile, SALT_B), chars: 40000, savedChars: 36000 }];
  const fx = fixture({ rows, events, single: true });
  try {
    const rep = await report(fx, ['--json']);
    assert.equal(rep.levers.byLever.find((x) => x.lever === 'spill').readBacks, 1);
    assert.equal(rep.g7.writes.repeats, 0, 'one Write');
    assert.equal(rep.totals.requests, 3);
  } finally {
    rm(fx.base);
  }
});

// ---------------------------------------------------------------- (2) compaction block, (3) hidden, (5) title

function compactionFixture() {
  // A teammate-like loop: a stub (the plugin's event), a second stub (re-stub), then a native summary.
  const rows = [
    req(T0, { cr: 10000, cw: 380000 }),
    req(T0 + M, { cr: 390000, cw: 2000 }),
    boundary(T0 + 2 * M, { durationMs: 300 }),
    req(T0 + 2 * M + 5000, { cr: 10831, cw: 110000 }),
    req(T0 + 3 * M, { cr: 120000, cw: 280000 }),
    boundary(T0 + 4 * M, { durationMs: 250 }),
    req(T0 + 4 * M + 5000, { cr: 10831, cw: 150000 }),
    req(T0 + 5 * M, { cr: 160000, cw: 240000 }),
    boundary(T0 + 6 * M, { durationMs: 70000 }),
    summaryRow(T0 + 6 * M + 10),
    req(T0 + 6 * M + 5000, { cr: 10831, cw: 40000 }),
    req(T0 + 7 * M, { cr: 50000, cw: 1000 }),
  ];
  const events = [
    { ts: iso(T0 + 2 * M - 200), component: 'compaction', action: 'stub', trigger: 'auto', generation: 1, ctx: 392000 },
    { ts: iso(T0 + 4 * M - 200), component: 'compaction', action: 'stub', trigger: 'auto', generation: 2, ctx: 400000 },
    { ts: iso(T0 + 6 * M - 70000), component: 'compaction', action: 'native', reason: 'below-share', trigger: 'auto' },
  ];
  return { rows, events };
}

test('4b(2): a "compaction" block: per compaction the rewrite tokens and $ of the first request after it, split stub / re-stub / native; usage numbers only', async () => {
  const { rows, events } = compactionFixture();
  const fx = fixture({ rows, events });
  try {
    const rep = await report(fx, ['--json']);
    const c = rep.compaction;
    assert.deepEqual(c.list.map((x) => [x.type, x.rewrite, x.ctxAfter, x.preTokens]), [['stub', 110000, 120841, 400000], ['re-stub', 150000, 160841, 400000], ['native', 40000, 50841, 400000]]);
    const P = 16 / 1e6;
    assert.ok(Math.abs(c.list[0].usd - 110000 * P) < 1e-9);
    assert.deepEqual(Object.keys(c.byType).sort(), ['native', 're-stub', 'stub']);
    assert.equal(c.byType.stub.n, 1);
    assert.equal(c.byType['re-stub'].rewrite, 150000);
    assert.ok(Math.abs(c.byType.native.usd - 40000 * P) < 1e-9);
    const text = stats.formatReport(rep, {});
    assert.match(text, /^Compactions \(3\): stub 1 · re-stub 1 · native 1 /m);
    assert.match(text, /^ {2}re-stub +1 +150,000 +\$2\.4000 +160,841/m);
    assert.doesNotMatch(text + JSON.stringify(rep), /SECRET-SUMMARY-TEXT/, 'no summary text');
  } finally {
    rm(fx.base);
  }
});

test('4b(2): without the plugin\'s events a compaction is native when it took over 5 s, was precomputed or wrote a summary row; else unknown', async () => {
  const rows = [req(T0), boundary(T0 + M, { durationMs: 9000 }), req(T0 + M + 5000, { cw: 30000 }), boundary(T0 + 2 * M, { durationMs: 200, precomputed: true }), req(T0 + 2 * M + 5000, { cw: 31000 }), boundary(T0 + 3 * M, { durationMs: 200 }), req(T0 + 3 * M + 5000, { cw: 32000 })];
  const fx = fixture({ rows });
  try {
    const rep = await report(fx, ['--json']);
    assert.deepEqual(rep.compaction.list.map((x) => x.type), ['native', 'native', 'unknown']);
  } finally {
    rm(fx.base);
  }
});

test('4b(3): hidden requests = the engine cost counter minus the transcript sum minus the plugin\'s keep-alive pings; n/a when the counter covers less', async () => {
  const rows = [req(T0, { cr: 100000, cw: 10000, out: 1000 }), req(T0 + M, { cr: 110000, cw: 1000, out: 1000 })];
  const fx1 = fixture({ rows: [] });
  rm(fx1.base);
  const p = { input: 8, output: 40, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2 };
  const sumUsd = rows.reduce((s, r) => s + tel.costOf(tel.usageOf(r.message.usage), p), 0);
  const records = [
    { t: 'limits', ts: iso(T0 - 1000), usd: 0, rate: [] },
    { t: 'ping', ts: iso(T0 + 30000), agent: null, usd: 0.05 },
    { t: 'limits', ts: iso(T0 + 2 * M), usd: sumUsd + 1.25, rate: [] },
  ];
  const fx = fixture({ rows, records });
  try {
    const rep = await report(fx, ['--json']);
    assert.ok(Math.abs(rep.hidden.usd - 1.2) < 1e-6, JSON.stringify(rep.hidden));
    assert.ok(Math.abs(rep.hidden.engineUsd - (sumUsd + 1.25)) < 1e-6);
    assert.ok(Math.abs(rep.hidden.pingsUsd - 0.05) < 1e-9);
    assert.equal(rep.hidden.loads, 1);
    const text = stats.formatReport(rep, {});
    assert.match(text, /hidden requests \(summaries, precomputes\): \$1\.2000 = engine cost counter \$\d+\.\d{4} - transcripts \$\d+\.\d{4} - keep-alive pings \$0\.0500 \(estimate/);
  } finally {
    rm(fx.base);
  }
  const low = fixture({ rows, records: [{ t: 'limits', ts: iso(T0 - 1000), usd: 0 }, { t: 'limits', ts: iso(T0 + 2 * M), usd: sumUsd / 2 }] });
  try {
    const rep = await report(low, ['--json']);
    assert.equal(rep.hidden.usd, null);
    assert.match(rep.hidden.note, /covers less than the transcripts/);
  } finally {
    rm(low.base);
  }
});

test('4b(5): the lever table says it is partial: it leaves out the window and the compaction mode, see --vs-off', async () => {
  const fx = fixture({ rows: [req(T0), req(T0 + M)] });
  try {
    const rep = await report(fx, ['--json']);
    assert.match(stats.formatReport(rep, {}), /^Levers \(partial: excludes the window and the compaction mode; see --vs-off\)/m);
    assert.match(stats.formatReport(rep, { levers: true }), /^Levers per agent \(partial: excludes the window and the compaction mode; see --vs-off\)/m);
  } finally {
    rm(fx.base);
  }
});

// ---------------------------------------------------------------- (4) counterfactual

// A long teammate (Mythos, 1h) that grew 8k a request and compacted at the 433k window's 400k point: stubs that
// keep the prefix and a quarter of the rest (each re-stub keeps more, as on the long-session replay), or native summaries to 50k.
function longLoop({ stubs = true } = {}) {
  const rows = [];
  let ctx = 20000;
  let t = T0;
  let P = 10831;
  rows.push(req(t, { cr: 10831, cw: ctx - 10831, out: 2000, think: 1200, text: 'SECRET-ANSWER-TEXT' }));
  const events = [];
  for (let i = 1; i < 110; i++) {
    t += 40000;
    if (ctx >= 400000) {
      rows.push(boundary(t - 1000, { durationMs: stubs ? 300 : 60000, preTokens: ctx }));
      if (stubs) events.push({ ts: iso(t - 1200), component: 'compaction', action: 'stub', trigger: 'auto', agent: null, generation: 1 });
      else rows.push(summaryRow(t - 990));
      const after = stubs ? Math.round(P + 0.25 * (ctx - P)) : 50000;
      P = after;
      rows.push(req(t, { cr: 10831, cw: after - 10831, out: 2000, think: 1200 }));
      ctx = after;
      continue;
    }
    rows.push(req(t, { cr: ctx, cw: 8000, out: 2000, think: 1200 }));
    ctx += 8000;
  }
  return { rows, events: [{ ts: iso(T0 - 1000), component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } }, ...events] };
}

test('4b(4): counterfactual.mjs replays the session from usage numbers: the replay of the actual matches the bill; no plugin = the default window, native summaries, the kept-out tokens back; a range; every figure labelled an estimate', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const { rows, events } = longLoop();
  const fx = fixture({ rows, events });
  try {
    const rep = await report(fx, ['--json', '--vs-off']);
    const v = rep.vsOff;
    assert.ok(v, 'vsOff in the report');
    assert.equal(v.estimate, true);
    assert.equal(v.windowOn, 433000);
    assert.equal(v.windowOff, 1000000);
    // Calibration: the replay of what happened within 3% of the transcript bill (no hidden counter here).
    assert.ok(Math.abs(v.on.central - v.actual.usd) / v.actual.usd < 0.03, `on ${v.on.central} vs actual ${v.actual.usd}`);
    assert.ok(v.off.lo <= v.off.central && v.off.central <= v.off.hi);
    assert.ok(v.saving.lo <= v.saving.central && v.saving.central <= v.saving.hi);
    assert.ok(v.off.central > v.on.central, 'a 1M window costs more reads here');
    for (const k of ['window', 'compactionMode', 'notes', 'ttlSplit', 'diet', 'spillOutline', 'keepalive', 'rules']) assert.ok(v.levers[k], k);
    const text = stats.formatReport(rep, { vsOff: true });
    assert.match(text, /^Estimate vs no plugin \(counterfactual replay of the usage numbers; estimates, not measurements\)/m);
    assert.match(text, /^ {2}no plugin \(estimate\): \$[\d.]+ \(range \$[\d.]+-\$[\d.]+\)/m);
    assert.match(text, /^ {2}saving \(estimate\) = no plugin - replay with the plugin: -?\$[\d.]+ = -?[\d.]+% \(range /m);
    assert.match(text, /^ {4}window /m);
    assert.match(text, /^ {4}compaction mode /m);
    // The pure function: same input, same output; it never sees a text.
    const args = stats.parseArgs(['--session', SID, '--transcript', fx.main]);
    args.keepRequests = true;
    const full = await stats.buildReport(args, fx.env);
    const kinds = new Map(full.agents.map((a) => [`${a.session}|${a.agent}`, a.kind]));
    const input = cf.inputsFrom({ requests: full.requests, events: full.selectedEvents, prices: DEFAULTS.stats.pricesPerMTok, kinds, compactions: full.compaction.list, leverRows: full.levers.rows });
    assert.doesNotMatch(JSON.stringify({ ...input, loops: input.loops.map((L) => ({ ...L, bridged: [...L.bridged] })) }) + text + JSON.stringify(v), /SECRET/);
    assert.deepEqual(cf.evaluate(input, cf.CENTRAL), cf.evaluate(input, cf.CENTRAL));
    assert.ok(Math.abs(cf.evaluate(input, cf.CENTRAL).on - v.on.central) < 0.01);
  } finally {
    rm(fx.base);
  }
});

test('4b(4): a loop that used native summaries: the compaction-mode lever is about zero; stubs that leave a large context cost more than native (the long-session replay finding, sign only)', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const nat = longLoop({ stubs: false });
  const fx = fixture(nat);
  try {
    const rep = await report(fx, ['--json', '--vs-off']);
    assert.ok(Math.abs(rep.vsOff.levers.compactionMode.central) < 0.01, JSON.stringify(rep.vsOff.levers.compactionMode));
  } finally {
    rm(fx.base);
  }
  const stub = longLoop({ stubs: true });
  const fs2 = fixture(stub);
  try {
    const rep = await report(fs2, ['--json', '--vs-off']);
    // Post-stub 110k against post-native 50k: native would have cost less: the lever is negative.
    assert.ok(rep.vsOff.levers.compactionMode.central < 0, JSON.stringify(rep.vsOff.levers.compactionMode));
    assert.ok(cf.CENTRAL.f > 0 && cf.CENTRAL.f < 1);
  } finally {
    rm(fs2.base);
  }
});

test('4b(4): scripts/counterfactual.mjs runs on its own (usage, --json); stats --vs-off as a command argument; unknown models are left out with a note', () => {
  const { rows, events } = longLoop();
  rows.push(req(T0 + 200 * 40000, { model: 'claude-unknown-9' }));
  const fx = fixture({ rows, events });
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'counterfactual.mjs'), '--session', SID, '--transcript', fx.main], { env: isolatedEnv(fx.base, fx.env), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Estimate vs no plugin/m);
    assert.match(r.stdout, /left out: 1 request\(s\) on models without a price/);
    const j = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'counterfactual.mjs'), '--session', SID, '--transcript', fx.main, '--json'], { env: isolatedEnv(fx.base, fx.env), encoding: 'utf8' });
    assert.equal(JSON.parse(j.stdout).estimate, true);
    const s = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'stats.mjs'), '--session', SID, '--transcript', fx.main, '--vs-off'], { env: isolatedEnv(fx.base, fx.env), encoding: 'utf8' });
    assert.equal(s.status, 0, s.stderr);
    assert.match(s.stdout, /^Estimate vs no plugin/m);
    assert.match(stats.USAGE, /--vs-off/);
  } finally {
    rm(fx.base);
  }
});

// ---------------------------------------------------------------- fix round 2: the live smoke (the probe runs of this project check 7)

test('fix 2 smoke46-7a: every view prints the bill, so every view shows the Compactions block (--levers --vs-off left it out)', async () => {
  const { rows, events } = compactionFixture();
  const fx = fixture({ rows, events });
  try {
    const rep = await report(fx, ['--json', '--vs-off']);
    for (const v of [{}, { levers: true, vsOff: true }, { levers: true }, { vsOff: true }, { byAgent: true }, { byCell: true }, { byModel: true }]) {
      const text = stats.formatReport(rep, v);
      const n = (text.match(/^Compactions \(3\): stub 1 · re-stub 1 · native 1 /gm) || []).length;
      assert.equal(n, 1, `${JSON.stringify(v)}: the block once`);
      assert.match(text, /^ {2}re-stub +1 +150,000 +\$2\.4000 +160,841/m, JSON.stringify(v));
      assert.doesNotMatch(text, /SECRET-SUMMARY-TEXT/);
    }
  } finally {
    rm(fx.base);
  }
});

test('fix 2 smoke46-7b: the lever tables say each row is a point estimate without a range and that the levers\' ranges are in --vs-off; the READMEs say so', async () => {
  const fx = fixture({ rows: [req(T0), req(T0 + M)] });
  const NOTE = '(each row a point estimate without a range; the levers\' ranges are in --vs-off)';
  const esc = (s) => s.replace(/[()$.?*+[\]\\^|{}]/g, '\\$&');
  try {
    const rep = await report(fx, ['--json']);
    const plain = stats.formatReport(rep, {});
    assert.match(plain, new RegExp(`^Levers \\(partial: excludes the window and the compaction mode; see --vs-off\\) ${esc(NOTE)}`, 'm'));
    const lev = stats.formatReport(rep, { levers: true });
    for (const h of ['Levers per agent \\(partial: excludes the window and the compaction mode; see --vs-off\\)', 'Levers per cell', 'Levers per model']) assert.match(lev, new RegExp(`^${h} ${esc(NOTE)}$`, 'm'), h);
  } finally {
    rm(fx.base);
  }
  const en = ''; // public copy: the old README is not shipped
  const ru = ''; // public copy: the old README is not shipped
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
});
