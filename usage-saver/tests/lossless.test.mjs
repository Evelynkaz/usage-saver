// B3 `lossless` suite (PLAN §9 R3): 500 generated Bash outputs through the real PostToolUse hook. For each:
// the spill file is byte-identical to the output (stdout, then `--- stderr ---` and stderr); the view names
// that file; every evidence line of the original is shown or counted as omitted (and the view says so);
// marker lines (G5) are all shown while under their cap, else counted; a noise fold expands back to the
// original line count and each folded range holds only what its note says; nothing acts on a source view.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as c from '../lib/core.mjs';
import * as shape from '../lib/shape.mjs';
import { tmpDir, rm, readEvents, spillFileOf, saltOf } from './helpers.mjs';
import * as tel from '../lib/telemetry.mjs';

// B3 review F6: marker lines are literal prefixes (the example team overlay's list).
const TEAM_MARKERS = ['POC:', 'CONTROL:', 'PATHCHECK:', 'SAFETY-STOP:', 'DONE R', 'HANDOFF R'];

// A small seeded PRNG (mulberry32): the same 500 outputs on every run.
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

const EVIDENCE = [
  '==4242==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x602000000011',
  '    #0 0x4f2c3a in parse_header /work/mocked/parse.c:118:9',
  'Traceback (most recent call last):',
  'thread \'main\' panicked at src/lib.rs:10:5',
  'FAILED tests/test_vault.py::test_withdraw - AssertionError',
  'make: *** [Makefile:12: all] Error 2',
  'test result: FAILED. 3 passed; 1 failed; 0 ignored',
  'Segmentation fault (core dumped)',
  'Process exited with exit code 3',
];
const MARKERS = ['POC: attacker balance 1000000', 'CONTROL: honest path balance 0', 'PATHCHECK: reached withdraw() via /api/v1', 'SAFETY-STOP: no write outside scratch', 'DONE R2 zone z1', 'HANDOFF R3 next: m2'];

function generate(seed) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const n = 40 + Math.floor(r() * 1400);
  const out = [];
  while (out.length < n) {
    const x = r();
    if (x < 0.5) out.push(`step ${out.length}: ${'lorem ipsum '.repeat(1 + Math.floor(r() * 8))}${Math.floor(r() * 1e6)}`);
    else if (x < 0.58) out.push(`\x1b[3${Math.floor(r() * 8)}m${pick(['compiling', 'linking', 'testing'])} unit ${out.length}\x1b[0m`);
    else if (x < 0.62) out.push(Array.from({ length: 2 + Math.floor(r() * 30) }, (_, i) => `Downloading ${i * 3}% [${'#'.repeat(i)}${' '.repeat(30 - i)}]`).join('\r'));
    else if (x < 0.66) {
      const k = 4 + Math.floor(r() * 40);
      for (let i = 0; i < k; i++) out.push(`  ${Math.min(100, i * 3)}% |${'█'.repeat(Math.floor(i / 2) + 4)}${' '.repeat(25)}| ${i}/${k} [00:0${i % 10}<00:10, 3.2it/s]`);
    } else if (x < 0.72) {
      const k = 3 + Math.floor(r() * 80);
      const line = pick(['warning: unused variable `x`', '.', '', 'WARN deprecated API', '\x1b[33mretrying...\x1b[0m']);
      for (let i = 0; i < k; i++) out.push(line);
    } else if (x < 0.78) out.push(pick(EVIDENCE));
    else if (x < 0.82) out.push((r() < 0.3 ? '   ' : '') + pick(MARKERS));
    else if (x < 0.84) out.push('long ' + 'x'.repeat(500 + Math.floor(r() * 3000)) + (r() < 0.5 ? ' ERROR in the tail' : ''));
    else if (x < 0.86) out.push('unicode ✓ données Größe 漢字 ' + out.length);
    // B3 review F1: emoji-heavy lines (surrogate pairs) long enough to be clipped at any offset.
    else if (x < 0.87) out.push('emoji ' + '😀🎉👍🏽x'.repeat(5 + Math.floor(r() * 70)) + (r() < 0.3 ? ' ERROR 😀' : ''));
    // B3 review F4: a marker or an error a progress bar overwrote with carriage returns.
    else if (x < 0.88) out.push(pick([...MARKERS, ...EVIDENCE]) + '\r' + `Downloading ${Math.floor(r() * 100)}% [${'#'.repeat(5)}     ]`);
    else out.push(`row ${out.length} ${Math.floor(r() * 1e9).toString(36)}`);
  }
  const stdout = out.join('\n') + (r() < 0.8 ? '\n' : '');
  const stderr = r() < 0.3 ? Array.from({ length: 1 + Math.floor(r() * 60) }, (_, i) => (i % 7 === 3 ? 'error: could not compile `vault` (lib)' : `stderr note ${i}: ${'y'.repeat(Math.floor(r() * 90))}`)).join('\n') + '\n' : '';
  const knobs = { minChars: pick([8000, 8000, 4000, 12000, 3000]), tight: r() < 0.25, noise: r() < 0.85, markers: r() < 0.5 ? ['POC:', 'CONTROL:'] : TEAM_MARKERS };
  return { stdout, stderr, knobs, kind: pick(['main', 'subagent', 'teammate']) };
}

let base;
before(() => {
  base = tmpDir('ms-lossless-');
});
after(() => rm(base));

const OPTS = (k, b) => ({ minChars: k.minChars, tight: k.tight, noise: k.noise, markerRe: c.prefixMatcher(k.markers), headLines: b.headLines, tailLines: b.tailLines, maxLineChars: b.maxLineChars, maxEvidenceLines: b.maxEvidenceLines, maxEvidenceChars: b.maxEvidenceChars, maxMarkerLines: b.maxMarkerLines, maxMarkerChars: b.maxMarkerChars });

test('lossless: 500 generated outputs through the real hook: byte-identical spill files, evidence and markers shown or counted, folds expand back, gains as required', () => {
  let spills = 0;
  let folds = 0;
  let passes = 0;
  let foldedLines = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const g = generate(seed);
    const data = path.join(base, `d${seed}`);
    const pad = path.join(base, `pad${seed}`);
    fs.mkdirSync(pad, { recursive: true });
    const cfg = { version: 2, shape: { bash: { minChars: g.knobs.minChars, tight: g.knobs.tight, markers: g.knobs.markers }, noise: g.knobs.noise } };
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, USAGE_SAVER_CONFIG: JSON.stringify(cfg), CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, cfgDir: path.join(base, 'cfg'), home: base, now: () => 1_000_000 + seed });
    const who = g.kind === 'main' ? { agent_id: undefined, agent_type: undefined } : g.kind === 'teammate' ? { agent_id: `t${seed}`, agent_type: 'm1-z1' } : { agent_id: `a${seed}`, agent_type: 'general-purpose' };
    const input = { session_id: `s${seed}`, cwd: base, scratchpad_dir: pad, tool_name: 'Bash', tool_use_id: `toolu_${seed}`, tool_input: { command: 'make check' }, tool_response: { stdout: g.stdout, stderr: g.stderr, interrupted: false, isImage: false }, ...who };
    const out = h.runHook('post-bash', input, ctx);
    const text = c.combineOutput(g.stdout, g.stderr);
    const lines = c.splitLines(text);
    const label = `seed ${seed} (${text.length} chars, ${lines.length} lines, ${JSON.stringify(g.knobs)})`;
    // What the shaping function says, with the file the hook wrote (same inputs, same view).
    const ev = readEvents(data).find((x) => x.component === 'spill' && (x.action === 'spill' || x.action === 'fold'));
    if (!out.hookSpecificOutput) {
      passes++;
      assert.equal(ev, undefined, label);
      // Nothing written either.
      assert.equal(fs.existsSync(path.join(pad, 'usage-saver-spill')), false, label);
      continue;
    }
    const view = out.hookSpecificOutput.updatedToolOutput.stdout;
    assert.equal(out.hookSpecificOutput.updatedToolOutput.stderr, '', label);
    assert.equal(ev.where, 'scratchpad', label);
    // The view names the file; the event keeps only its salted hash.
    const file = spillFileOf(view);
    assert.ok(file && file.startsWith(path.join(pad, 'usage-saver-spill') + path.sep), label);
    assert.equal(ev.pathHash, tel.pathHash(file, saltOf(data)), label);
    assert.equal(ev.file, undefined, label);
    // Lossless: the file holds the output byte for byte.
    assert.equal(Buffer.compare(fs.readFileSync(file), Buffer.from(text, 'utf8')), 0, `${label}: spill file byte-identical`);
    assert.ok(view.length < text.length, label);
    const s = shape.shapeBash(text, { ...OPTS(g.knobs, ctx.loaded.config.shape.bash), stderrLine: shape.stderrStartLine(g.stdout, g.stderr), path: file });
    assert.equal(s.view, view, `${label}: the hook returned the shaping function's view`);
    assert.equal(s.action, ev.action, label);
    assert.equal(ev.savedChars, text.length - view.length, label);
    const markerRe = c.prefixMatcher(g.knobs.markers);
    // B3 review F4: evidence in any frame of a line counts (core.evidenceOfLine).
    const evidence = lines.map((l, i) => (c.evidenceOfLine(l, markerRe) ? i + 1 : 0)).filter(Boolean);
    const markers = lines.map((l, i) => (c.evidenceOfLine(l, markerRe) && c.evidenceOfLine(l, markerRe).hit.kind === 'marker' ? i + 1 : 0)).filter(Boolean);
    // B3 review F1: no view ever carries a lone surrogate.
    assert.ok(view.isWellFormed(), `${label}: the view is well-formed UTF-16`);
    if (s.action === 'spill') {
      spills++;
      assert.ok(ev.savedChars >= Math.max(g.knobs.tight ? shape.BASH.tightMinGainChars : shape.BASH.minGainChars, shape.BASH.minGainShare * text.length), `${label}: the gain the spill requires`);
      const shown = new Set(s.shown);
      const missing = evidence.filter((n) => !shown.has(n));
      assert.equal(missing.length, s.evidence.considered - s.evidence.shown, `${label}: every evidence line shown or counted as omitted`);
      if (missing.length) assert.match(view, /search the file for the rest/, label);
      for (const n of s.evidence.items.map((x) => x.n)) assert.ok(view.includes(`\n${n}: `), `${label}: evidence line ${n} numbered in the view`);
      const markersMissing = markers.filter((n) => !shown.has(n));
      if (markersMissing.length) assert.match(view, new RegExp(`marker lines ${s.evidence.markers.shown} of ${s.evidence.markers.considered}`), `${label}: markers over the cap are counted`);
      else for (const n of markers) assert.ok(shown.has(n), label);
      if (markers.length <= ctx.loaded.config.shape.bash.maxMarkerLines && markers.reduce((a, n) => a + Math.min(lines[n - 1].length, 400) + 8, 0) <= ctx.loaded.config.shape.bash.maxMarkerChars) assert.deepEqual(markersMissing, [], `${label}: all markers shown under the cap`);
      // stderr: its first and last lines are shown (in a section or elsewhere) unless the stderr is all evidence-shown.
      if (g.stderr) {
        const from = shape.stderrStartLine(g.stdout, g.stderr);
        assert.ok(shown.has(from) || shown.has(from + 1) || [...shown].some((n) => n >= from), `${label}: some stderr shown`);
        assert.ok(shown.has(lines.length), `${label}: the last stderr line is shown`);
      }
    } else {
      folds++;
      assert.ok(ev.savedChars >= Math.max(shape.BASH.foldMinGainChars, shape.BASH.foldMinGainShare * text.length), `${label}: the gain a fold requires`);
      // The fold view expands back: its plain lines plus every fold note's count = the original line count.
      const body = view.split('\n').slice(1);
      let count = 0;
      for (const l of body) {
        const m = /^\[usage-saver: lines (\d+)-(\d+) folded: (\d+) /.exec(l);
        count += m ? Number(m[3]) : 1;
        if (m) assert.equal(Number(m[2]) - Number(m[1]) + 1, Number(m[3]), `${label}: note range = count`);
      }
      assert.equal(count, lines.length, `${label}: fold expands back to the line count`);
      foldedLines += lines.length - body.length;
    }
    // Every fold (in either view) holds only what its note says.
    const keep = lines.map((l) => !!c.evidenceMatch(l, markerRe));
    const fold = shape.foldNoise(lines, keep);
    let total = 0;
    for (const e of fold.entries) {
      if (!e.fold) {
        total++;
        continue;
      }
      total += e.fold.count;
      const like = shape.cleanLine(lines[e.fold.like - 1]).text;
      for (let n = e.fold.from; n <= e.fold.to; n++) {
        const t = shape.cleanLine(lines[n - 1]).text;
        if (e.fold.kind === 'repeat') assert.equal(t, like, `${label}: line ${n} repeats line ${e.fold.like}`);
        else assert.ok(shape.isProgressLine(t), `${label}: line ${n} is a progress line`);
        assert.equal(keep[n - 1], false, `${label}: no marker or evidence line is folded`);
      }
    }
    assert.equal(total, lines.length, `${label}: foldNoise expands back`);
  }
  // Not vacuous: each path is taken many times.
  assert.ok(spills > 100, `spills ${spills}`);
  assert.ok(folds > 20, `folds ${folds}`);
  assert.ok(passes >= 15, `passes ${passes}`); // (B3 review F1/F4: the emoji and overwritten-marker lines shift the mix; was > 20)
  assert.ok(foldedLines > 1000, `folded lines ${foldedLines}`);
});

test('lossless: CRLF, no trailing newline, a lone huge line, binary-ish bytes and an empty stderr keep the file byte-identical', () => {
  const cases = [
    { stdout: Array.from({ length: 900 }, (_, i) => `crlf line ${i} ${'z'.repeat(30)}`).join('\r\n') + '\r\n', stderr: '' },
    { stdout: Array.from({ length: 900 }, (_, i) => `no newline ${i} ${'z'.repeat(30)}`).join('\n'), stderr: 'warn\n' },
    { stdout: 'x'.repeat(50000) + '\n' + Array.from({ length: 300 }, (_, i) => `after ${i}`).join('\n'), stderr: '' },
    { stdout: Array.from({ length: 900 }, (_, i) => `bin ${String.fromCharCode(1, 2, 0xfffd)} ${i} ${'q'.repeat(30)}`).join('\n'), stderr: '' },
  ];
  cases.forEach((x, i) => {
    const data = path.join(base, `e${i}`);
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => 2_000_000 + i });
    const out = h.runHook('post-bash', { session_id: 'sx', agent_id: 'a', agent_type: 'general-purpose', cwd: base, tool_name: 'Bash', tool_use_id: `toolu_e${i}`, tool_input: { command: 'gen' }, tool_response: { ...x, interrupted: false } }, ctx);
    assert.ok(out.hookSpecificOutput, `case ${i} acts`);
    const ev = readEvents(data).find((e) => e.component === 'spill');
    const file = spillFileOf(out.hookSpecificOutput.updatedToolOutput.stdout);
    assert.equal(Buffer.compare(fs.readFileSync(file), Buffer.from(c.combineOutput(x.stdout, x.stderr), 'utf8')), 0, `case ${i}`);
    assert.equal(ev.where, 'data', 'no scratchpad named: the data folder');
  });
});
