import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.mjs';
import { DEFAULTS, bigOutput } from './helpers.mjs';

const S = DEFAULTS.shape.bash;

test('evidenceKind: sanitizer, valgrind, frames, signals, panics, tracebacks, FAIL/ERROR, asserts, exit codes, tests', () => {
  const cases = [
    ['==4242==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x6020', 'sanitizer'],
    ['SUMMARY: UndefinedBehaviorSanitizer: undefined-behavior parse.c:12:3', 'sanitizer'],
    ['parse.c:12:3: runtime error: signed integer overflow', 'sanitizer'],
    ['READ of size 4 at 0x602000000011 thread T0 heap-use-after-free', 'memory-bug'],
    ['==99== Invalid read of size 8', 'valgrind'],
    ['==99==    definitely lost: 48 bytes in 1 blocks', 'valgrind'],
    ['    #0 0x4f2c3a in parse_header /src/parse.c:118:9', 'frame'],
    ['#1  0x00005555 in main () at main.c:10', 'frame'],
    ['==99==    at 0x483B7F3: malloc (vg_replace_malloc.c:309)', 'frame'],
    ['Program received signal SIGSEGV, Segmentation fault.', 'signal'],
    ["thread 'main' panicked at 'index out of bounds', src/lib.rs:5:9", 'panic'],
    ['panic: runtime error: index out of range [3] with length 3', 'panic'],
    ['Traceback (most recent call last):', 'traceback'],
    ['  File "/x/poc.py", line 12, in <module>', 'traceback'],
    ['ValueError: bad input', 'traceback'],
    ['--- FAIL: TestParse (0.00s)', 'fail'],
    ['make: *** [all] Error 2', 'fail'],
    ['ERROR: build failed', 'fail'],
    ['poc: parse.c:40: parse: Assertion `len < 16\' failed.', 'assert'],
    ['Process exited with code 139', 'exit'],
    ['exit status 1', 'exit'],
    ['test result: FAILED. 3 passed; 1 failed', 'fail'],
    ['12 passed, 0 failed in 1.2s', 'tests'],
    ['progress 12: ........', null],
    ['', null],
  ];
  for (const [line, kind] of cases) assert.equal(c.evidenceKind(line), kind, line);
});

test('snippet keeps the match visible in a long line', () => {
  const line = 'x'.repeat(5000) + 'AddressSanitizer: heap-buffer-overflow' + 'y'.repeat(5000);
  const m = c.evidenceMatch(line);
  const s = c.snippet(line, m.index, 400);
  assert.ok(s.includes('AddressSanitizer'));
  assert.ok(s.length <= 406);
  assert.equal(c.snippet('short', 0, 400), 'short');
});

test('extractEvidence: caps on lines and chars, skip honoured, kinds counted', () => {
  const lines = Array.from({ length: 500 }, (_, i) => `ERROR ${i}`);
  const ev = c.extractEvidence(lines, { ...S, maxEvidenceLines: 10, skip: (i) => i < 5 });
  assert.equal(ev.items.length, 10);
  assert.equal(ev.items[0].n, 6);
  assert.equal(ev.considered, 495);
  assert.equal(ev.kinds.fail, 500);
  const ev2 = c.extractEvidence(lines, { ...S, maxEvidenceChars: 50 });
  assert.ok(ev2.items.length < 10);
});

test('combineOutput joins stdout and stderr with a marker', () => {
  assert.equal(c.combineOutput('a', ''), 'a');
  assert.equal(c.combineOutput('', 'b'), 'b');
  assert.equal(c.combineOutput('a\n', 'b'), 'a\n--- stderr ---\nb');
  assert.equal(c.combineOutput('a', 'b'), 'a\n--- stderr ---\nb');
  assert.equal(c.combineOutput(undefined, undefined), '');
});

test('spillCandidate: only plain Bash output over the threshold', () => {
  const big = 'x'.repeat(12001);
  assert.deepEqual(c.spillCandidate({ stdout: big, stderr: '' }, S).act, true);
  assert.equal(c.spillCandidate({ stdout: 'x'.repeat(6000), stderr: 'y'.repeat(6001) }, S).act, true);
  assert.equal(c.spillCandidate({ stdout: 'x'.repeat(12000), stderr: '' }, S).reason, 'below-threshold');
  assert.equal(c.spillCandidate({ stdout: big, isImage: true }, S).reason, 'image');
  assert.equal(c.spillCandidate({ stdout: big, backgroundTaskId: 'b1' }, S).reason, 'background');
  assert.equal(c.spillCandidate({ stdout: big, persistedOutputPath: '/x' }, S).reason, 'already-persisted');
  assert.equal(c.spillCandidate({ stdout: 3 }, S).reason, 'no-stdout');
  assert.equal(c.spillCandidate(null, S).reason, 'no-response');
});

test('buildSpillSummary: head, evidence from the middle, tail; line numbers match the file', () => {
  const text = bigOutput(400);
  const s = c.buildSpillSummary(text, '/spill/bash-1.txt', S);
  const lines = text.split('\n');
  assert.ok(s.summary.startsWith('[usage-saver] This output had'));
  assert.ok(s.summary.includes('/spill/bash-1.txt'));
  assert.ok(s.summary.includes('--- lines 1-40 ---'));
  assert.ok(s.summary.includes('--- lines 371-402 ---') || /--- lines \d+-402 ---/.test(s.summary));
  const evLine = s.summary.split('\n').find((l) => l.includes('AddressSanitizer'));
  assert.ok(evLine, 'sanitizer line kept');
  const n = Number(evLine.split(':')[0]);
  assert.equal(lines[n - 1], evLine.slice(String(n).length + 2));
  assert.ok(s.summary.includes('#0 0x4f2c3a in parse_header'));
  assert.ok(s.summary.includes(lines[0]));
  assert.ok(s.summary.includes(lines[401]));
  assert.ok(!s.summary.includes('progress 100:'));
  assert.ok(s.summary.length < text.length / 2);
});

test('buildSpillSummary: one huge line still shows the evidence window', () => {
  const text = 'a'.repeat(20000) + ' SUMMARY: AddressSanitizer: heap-buffer-overflow ' + 'b'.repeat(20000);
  const s = c.buildSpillSummary(text, '/s.txt', S);
  assert.ok(s.summary.includes('AddressSanitizer'));
  assert.ok(s.summary.length < 3000);
});

test('buildSpillSummary: evidence over the cap says how many exist', () => {
  const text = Array.from({ length: 1000 }, (_, i) => `FAIL case ${i}`).join('\n');
  const s = c.buildSpillSummary(text, '/s.txt', { ...S, maxEvidenceLines: 5 });
  assert.match(s.summary, /plus 5 evidence lines of \d+; Grep the file for the rest/);
});

test('detectScratchDir: --work forms and agents/<id>/scratch paths', () => {
  assert.equal(c.detectScratchDir('bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch --ro src:/src -- ./poc'), 'agents/f1/scratch');
  assert.equal(c.detectScratchDir('sandbox --work="D:\\h\\agents\\f1\\scratch" -- x'), 'D:\\h\\agents\\f1\\scratch');
  assert.equal(c.detectScratchDir("sandbox --work '/srv/h/agents/f1/scratch/' -- x"), '/srv/h/agents/f1/scratch');
  assert.equal(c.detectScratchDir("sandbox --work '/srv/h/agents/f 1/scratch' -- x"), null, 'agent ids have no spaces');
  assert.equal(c.detectScratchDir('sandbox --work /etc -- x'), null, '--work must name an agents/<id>/scratch folder');
  assert.equal(c.detectScratchDir('sandbox --work agents/../../x/scratch -- y'), null);
  assert.equal(c.detectScratchDir('cat ../../agents/f2/scratch/out.txt'), null, 'no parent-directory hops');
  assert.equal(c.detectScratchDir('cat agents/f2/scratch/out.txt | head'), 'agents/f2/scratch');
  assert.equal(c.detectScratchDir('ls /srv/h/agents/f3/scratch'), '/srv/h/agents/f3/scratch');
  assert.equal(c.detectScratchDir('make test'), null);
  assert.equal(c.detectScratchDir(undefined), null);
});

test('spillFileName: UTC stamp and sanitized tool id', () => {
  const n = c.spillFileName(Date.UTC(2026, 10, 19, 15, 4, 5), 'toolu_01ABC/../x');
  assert.equal(n, 'bash-20261119-150405-toolu_01ABCx.txt');
  assert.equal(c.spillFileName(0, ''), 'bash-19700101-000000-call.txt');
});

test('splitLines and clip', () => {
  assert.deepEqual(c.splitLines('a\r\nb\n'), ['a', 'b']);
  assert.deepEqual(c.splitLines(''), []);
  assert.equal(c.clip('abc', 10), 'abc');
  assert.ok(c.clip('x'.repeat(100), 40).length <= 40);
});
