// C3: the POC:/CONTROL: marker lines are evidence, and disassembler output, views of disassembly
// listings and views of code copied into scratch are never spilled (F10/K2).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import { DEFAULTS, tmpDir, rm, readEvents, HUNTER_ON } from './helpers.mjs';

const ex = DEFAULTS.shape.neverTrim.dirs;
let base;
let ctx;
// 0.5.0 WP4: the hunter pack is off; a case that needs its markers builds the ctx with it.
const ctxOf = (packOn) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } : {}) }, cfgDir: path.join(base, 'cfg'), home: base });
beforeEach(() => {
  base = tmpDir();
  ctx = ctxOf(false);
});
afterEach(() => rm(base));

const bash = (command, stdout) => ({
  session_id: 's',
  agent_id: 'a',
  agent_type: 'hunter-finder',
  cwd: base,
  tool_name: 'Bash',
  tool_use_id: 'toolu_m1',
  tool_input: { command },
  tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
});

// A long PoC run: attack and control markers in the middle, far from the head and the tail.
function pocRun() {
  const L = [];
  for (let i = 1; i <= 500; i++) {
    if (i === 200) L.push('POC: attacker balance after = 1000000 (expected 0)');
    if (i === 260) L.push('CONTROL: attacker balance after = 0 (honest path)');
    if (i === 300) L.push('   POC: second attempt reverted as expected');
    L.push(`step ${i}: ${'.'.repeat(60)}`);
  }
  return L.join('\n');
}

test('evidenceKind: lines starting POC: or CONTROL: are marker evidence; mid-line mentions are not', () => {
  assert.equal(c.evidenceKind('POC: drained 1000'), 'marker');
  assert.equal(c.evidenceKind('CONTROL: drained 0'), 'marker');
  assert.equal(c.evidenceKind('\tPOC: indented'), 'marker');
  assert.equal(c.evidenceKind('the POC: line below'), null);
  assert.equal(c.evidenceKind('poc: lower case'), null);
  assert.equal(c.evidenceKind('CONTROLS: plural'), null);
});

test('spill summary keeps every POC:/CONTROL: line with its line number', () => {
  ctx = ctxOf(true);
  const text = pocRun();
  assert.ok(text.length > DEFAULTS.shape.bash.minChars);
  const out = h.runHook('post-bash', bash('bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch -- ./poc.sh', text), ctx);
  const s = out.hookSpecificOutput.updatedToolOutput.stdout;
  assert.match(s, /^200: POC: attacker balance after = 1000000/m);
  assert.match(s, /^261: CONTROL: attacker balance after = 0/m);
  assert.match(s, /^302: {4}POC: second attempt reverted/m);
  // B3: markers have their own section (G5: they always survive, under their own cap).
  assert.match(s, /plus 3 marker lines/);
  assert.match(s, /^--- marker lines \(line: text\) ---$/m);
  const ev = readEvents(ctx.dataDir).find((e) => e.action === 'spill');
  assert.equal(ev.evidenceKinds.marker, 3);
});

test('isSourceViewCommand: disassemblers count anywhere, also inside the sandbox and behind wrappers', () => {
  const yes = [
    'objdump -d ./mocked',
    'objdump -D -M intel /tmp/x/mocked | head -800',
    'objdump --disassemble=main ./mocked',
    'objdump --disassemble-all ./mocked',
    'objdump -dr mocked',
    'objdump -S mocked',
    'llvm-objdump -d mocked',
    'r2 -qc "pdf @ main" ./mocked',
    'radare2 -A -q -c "pdf @@ fcn.*" mocked',
    'rizin -qc pdf mocked',
    'ndisasm -b 64 blob.bin',
    "gdb -batch -ex 'disassemble main' ./mocked",
    'gdb -q -batch -ex "disas /r read_name" mocked',
    "gdb -batch -ex run -ex 'x/40i $pc' ./mocked",
    "bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch -- objdump -d /work/mocked",
    "timeout 60 gdb -batch -ex 'disassemble cmd_stub' ./mocked",
    'cd agents/f1/scratch && objdump -d mocked > mocked.dis && grep -n call mocked.dis',
    'LC_ALL=C objdump -d mocked',
    "sudo timeout 30s r2 -qc pdf mocked",
    "bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch -- sh -c 'objdump -d /work/mocked | head -400'",
  ];
  const no = [
    'objdump -h ./mocked',
    'objdump -t ./mocked | grep main',
    "gdb -batch -ex run -ex bt ./mocked",
    "bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch -- gdb -batch -ex run -ex bt ./poc",
    'make && ./mocked --selftest',
    'echo r2 done',
    'git checkout r2',
    'grep -n objdump notes/plan.md',
  ];
  for (const cmd of yes) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), true, cmd);
  for (const cmd of no) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), false, cmd);
});

test('isSourceViewCommand: views of disassembly listings anywhere and of code copied into scratch', () => {
  const yes = [
    'cat agents/f1/scratch/mocked.dis',
    'sed -n "1,400p" /tmp/work/main.asm',
    'head -n 300 out/crt0.s',
    'tail -n 200 boot.S',
    'grep -n "call.*memcpy" notes/mocked.dis',
    'less listing.asm',
    'cat agents/f1/scratch/mocked.c',
    'grep -n memcpy agents/f1/scratch/copy/parse.h',
    'sed -n 100,220p /hm/u/run/agents/f2/scratch/Token.sol',
  ];
  const no = [
    'cat agents/f1/scratch/run.log',
    'cat notes/plan.md',
    'cat agents/f1/result.json',
    'node agents/f1/scratch/gen.js',
  ];
  for (const cmd of yes) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), true, cmd);
  for (const cmd of no) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), false, cmd);
  assert.equal(c.isSourceViewCommand('type C:\\w\\agents\\f1\\SCRATCH\\mocked.DIS', ex, 'win32'), true);
});

test('a 300-line objdump listing and a cat of a scratch .dis pass through untouched (skip-source-view)', () => {
  const dis = Array.from({ length: 600 }, (_, i) => `  ${(0x1220 + i * 4).toString(16)}:\t48 89 e5    \tmov    %rsp,%rbp   ; ERROR path ${i}`).join('\n');
  assert.ok(dis.length > DEFAULTS.shape.bash.minChars);
  assert.deepEqual(h.runHook('post-bash', bash('objdump -d bin/mocked', dis), ctx), {});
  assert.deepEqual(h.runHook('post-bash', bash('objdump -d /tmp/copy/mocked', dis), ctx), {});
  assert.deepEqual(h.runHook('post-bash', bash('cat agents/f1/scratch/mocked.dis', dis), ctx), {});
  assert.deepEqual(h.runHook('post-bash', bash("gdb -batch -ex 'disassemble main' ./mocked", dis), ctx), {});
  const acts = readEvents(ctx.dataDir).filter((e) => e.component === 'spill').map((e) => e.action);
  assert.deepEqual(acts, ['skip-source-view', 'skip-source-view', 'skip-source-view', 'skip-source-view']);
});

test('F1: a deep backtrace cannot push the POC:/CONTROL: lines out of the summary (own cap, reported)', () => {
  const L = ['POC: run start', '==1==ERROR: AddressSanitizer: stack-overflow on address 0x7ffd'];
  for (let i = 0; i < 250; i++) L.push(`    #${i} 0x55555555${i.toString(16).padStart(4, '0')} in parse_node /src/lib/parse.c:${100 + i}:7`);
  L.push('SUMMARY: AddressSanitizer: stack-overflow /src/lib/parse.c:120 in parse_node', 'POC: crashed=1 exit=1', 'CONTROL: patched build exit=0 crashed=0');
  for (let i = 0; i < 60; i++) L.push(`progress line ${i} ${'x'.repeat(60)}`);
  const s = c.buildSpillSummary(L.join('\n'), '/tmp/x', DEFAULTS.shape.bash).summary;
  assert.match(s, /^254: POC: crashed=1 exit=1$/m);
  assert.match(s, /^255: CONTROL: patched build exit=0 crashed=0$/m);
  assert.match(s, /of 215 \(marker lines 2 of 2, other 118 of 213\)/);
  // The frames still fill the shared cap.
  assert.ok((s.match(/^\d+: {5}#\d+ /gm) || []).length > 100);
});

test('F1: the marker cap holds on its own (maxMarkerLines) and in the persisted view markers come first', () => {
  const L = [];
  for (let i = 0; i < 300; i++) L.push(i % 2 ? `POC: attempt ${i}` : `filler ${i} ${'.'.repeat(50)}`);
  const ev = c.extractEvidence(L, { ...DEFAULTS.shape.bash, maxMarkerLines: 5 });
  assert.equal(ev.markers.shown, 5);
  assert.equal(ev.markers.considered, 150);
  const mixed = ['#0 0x1 in f a.c:1', 'POC: late marker'];
  const first = c.extractEvidence(mixed, { ...DEFAULTS.shape.bash, markersFirst: true });
  assert.deepEqual(first.items.map((x) => x.kind), ['marker', 'frame']);
  assert.deepEqual(c.extractEvidence(mixed, DEFAULTS.shape.bash).items.map((x) => x.kind), ['frame', 'marker']);
});

test('F2: searches over scratch and views of any source file are source views (never spilled)', () => {
  for (const cmd of ['grep -n memcpy -r agents/f1/scratch/', 'cd agents/f1/scratch && cat parse.c', 'cat ./parse.c', 'grep -n ERROR agents/f1/scratch/out.txt', 'rg -n alloc /w/agents/f2/scratch', 'head -80 lib/Token.sol']) {
    assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), true, cmd);
  }
  for (const cmd of ['cat agents/f1/scratch/run.log', 'node agents/f1/scratch/poc.js', 'cat notes/brief.md', 'grep -n ERROR build.log']) {
    assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), false, cmd);
  }
  const code = Array.from({ length: 600 }, (_, i) => `static int f${i}(void) { return memcpy(buf, src, ${i}) != 0; } /* ERROR */`).join('\n');
  for (const cmd of ['grep -n memcpy -r agents/f1/scratch/', 'cd agents/f1/scratch && cat parse.c', 'cat ./parse.c']) assert.deepEqual(h.runHook('post-bash', bash(cmd, code), ctx), {}, cmd);
  assert.deepEqual(readEvents(ctx.dataDir).filter((e) => e.component === 'spill').map((e) => e.action), ['skip-source-view', 'skip-source-view', 'skip-source-view']);
});
