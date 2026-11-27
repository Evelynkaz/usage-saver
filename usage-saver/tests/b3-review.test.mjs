// B3 review fixes F1-F16 (after B6). Each test names its finding; the blockers were
// mutation-checked (the build notes "B3 review fixes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as shape from '../lib/shape.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as acc from '../lib/accounting.mjs';
import * as rules from '../lib/rules.mjs';
import * as mod from '../hooks/mod.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, bigMarkdown, spillFileOf, timed, HUNTER_DEFAULTS } from './helpers.mjs';
import { fake, capture, runTool, readResult, modLines, withOrigin } from './mod-fake.mjs';

const BASH_OPTS = { minChars: 8000, tight: false, noise: true, markerRe: null, headLines: 40, tailLines: 30, maxLineChars: 400, maxEvidenceLines: 150, maxEvidenceChars: 8000, maxMarkerLines: 100, maxMarkerChars: 6000, stderrLine: null, path: '/tmp/x.txt' };

// ---------------------------------------------------------------- F1

test('F1: clip and snippet never cut inside a surrogate pair; every shape view and Read message is well-formed, on emoji-heavy text at every cut', () => {
  const emoji = '😀🎉👍🏽x'.repeat(60);
  for (let max = 1; max < 140; max++) {
    assert.ok(c.clip(emoji, max).isWellFormed(), `clip ${max}`);
    for (const at of [0, 1, 2, 3, 50, 101, 200]) assert.ok(c.snippet(emoji, at, max).isWellFormed(), `snippet ${at} ${max}`);
  }
  assert.equal(c.safeEnd('a😀', 2), 1, 'an end between the halves moves back');
  assert.equal(c.safeStart('a😀b', 2), 3, 'a start between the halves moves on');
  // Bash views: long emoji lines (clipped at 400), evidence inside them, a spill and a fold.
  const lines = [];
  for (let i = 0; i < 600; i++) lines.push(i % 7 === 0 ? `ERROR ${'😀'.repeat(300 + (i % 5))} ${i}` : `step ${i} ${'🎉'.repeat(i % 250)}`);
  const s = shape.shapeBash(lines.join('\n'), BASH_OPTS);
  assert.equal(s.action, 'spill');
  assert.ok(s.view.isWellFormed());
  const rep = Array.from({ length: 300 }, () => 'same line 😀😀😀').join('\n') + '\n' + 'tail 🎉'.repeat(400);
  const f = shape.shapeBash(rep, { ...BASH_OPTS, minChars: 1e6 });
  if (f.view) assert.ok(f.view.isWellFormed());
  // A Read plan's message with emoji headings.
  const md = ['# Guide 😀', ''];
  for (let k = 1; k <= 30; k++) md.push(`## Section ${k} ${'👍🏽'.repeat(k)}`, ...Array.from({ length: 30 }, () => `text 🎉 ${'x'.repeat(60)}`));
  const p = shape.readPlan('/w/g.md', md.join('\n'), { minChars: 24000, minLines: 400, headLines: 80, maxEntries: 120 });
  assert.ok(p.message && p.message.isWellFormed());
  // A lone surrogate already in the input does not reach the model either.
  const bad = shape.shapeBash(['\ud800 broken', ...lines].join('\n'), BASH_OPTS);
  assert.ok(bad.view.isWellFormed());
});

// ---------------------------------------------------------------- F2

test('F2: tool.call shapes only the model\'s own calls (next.origin = the engine); a Read another plugin makes with $.tool.call passes untouched', async () => {
  for (const [origin, shaped] of [[{ plugin: 'engine', tier: 'core' }, true], [{ plugin: 'other-plugin', tier: 'user' }, false], [undefined, false]]) {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/w/docs/BIG.md': bigMarkdown(12, 40) } });
    const e = Object.freeze({ tool: 'Read', file_path: '/w/docs/BIG.md', tool_use_id: 'u1' });
    let r;
    if (origin) r = await runTool(hooks, f.$, e, readResult, origin);
    else {
      const sent = [];
      const returned = await hooks['tool.call'](f.$, e, async (x) => (sent.push(x), readResult(x)));
      r = { sent, returned };
    }
    if (shaped) assert.deepEqual(r.sent[0], { ...e, limit: 80 });
    else assert.equal(r.sent[0], e, `origin ${JSON.stringify(origin)}: identical call`);
    // The diet's "used in this session" counts only the model's calls too.
    assert.equal(st.diet.used.has('Read'), shaped);
  }
});

// ---------------------------------------------------------------- F3

const SOURCE_VIEWS = [
  '(cat src/a.c)',
  '{ cat parse.py; }',
  'if true; then cat main.go; fi',
  'for f in a b; do cat lib.rs; done',
  '! grep -n foo lib.rs',
  "sh -c 'cat a.c | head -50'",
  'bash -c "sed -n 1,50p x.ts"',
  "bash -lc 'cd src && grep -rn x .'",
  'sudo sh -c "cat /etc/app.conf"',
  `sh -c "bash -c 'cat y.c'"`,
  "find . -name '*.c' -exec cat {} \\;",
  'find src -type f -exec grep -n memcpy {} +',
  'find . -execdir head -20 {} \\;',
  'cat *.log',
  'cat $FILE',
  'head notes{1,2}.txt',
  'cat `ls | head -1`',
  'tail -n 50 out?.txt',
  'bat main.rs',
  'tac app.log.c',
  'pygmentize a.py',
  'highlight -O ansi b.c',
  'git log -U3',
  'git log --unified=5 -- lib',
  'git log -U',
  'gh pr diff 12',
  'svn diff',
  'svn diff -r 10:11',
  'hg diff',
  'cat config.xml',
  'cat app.ini',
  'cat nginx.conf',
  'cat setup.cfg',
  'cat app.properties',
  'cat Info.plist',
  'cat tsconfig.jsonc',
];
// (bat and batcat are viewers like cat: a view of a source file is never trimmed, of a text file it may be.)
const NOT_SOURCE_VIEWS = ['bat notes.txt', 'batcat README', 'cat build.log', 'make test', 'grep -n ERROR build.log', 'ls -la', 'git log --oneline', 'bash gen.sh', "sh -c 'make test'", 'find . -name x', 'find . -name "*.c"', 'gh pr list', 'svn log', 'hg log', 'tail -n 200 server.log', 'cat notes/brief.md'];

test('F3: source views the review found are never trimmed (wrappers, subshells, shell keywords, sh -c, find -exec, unknown files, more viewers, -U patch flags, gh/svn/hg diff, config sources); ordinary output still spills', () => {
  const ex = DEFAULTS.shape.neverTrim.dirs;
  for (const cmd of SOURCE_VIEWS) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), true, cmd);
  for (const cmd of NOT_SOURCE_VIEWS) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), false, cmd);
  // Depth: a shell is looked into twice; one nested deeper cannot be classified, so it is not trimmed.
  assert.equal(c.isSourceViewCommand(`sh -c "sh -c \\"sh -c 'cat z.c'\\""`, ex, 'posix'), true, 'unsure at depth 3: not trimmed');
  assert.equal(c.isSourceViewCommand(`sh -c "sh -c 'make test'"`, ex, 'posix'), false, 'two levels, a build: classified');
  for (const f of ['a.xml', 'b.ini', 'c.conf', 'd.cfg', 'e.properties', 'f.plist', 'g.jsonc']) assert.ok(c.isSourceFile(f), f);
});

test('final fix 9: a first word that names an Object.prototype key (constructor, __proto__, toString, ...) is an ordinary command: no TypeError (it was a spill failure in 0.3.0)', () => {
  const ex = DEFAULTS.shape.neverTrim.dirs;
  for (const w of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf']) {
    for (const cmd of [`${w} x`, `sudo ${w} x`, `sudo -u root ${w} diff`, `env ${w} --x`, `sh -c '${w} y'`, `${w}`]) {
      assert.doesNotThrow(() => c.isSourceViewCommand(cmd, ex, 'posix'), cmd);
      assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), false, cmd);
    }
  }
  assert.equal(c.isSourceViewCommand('gh pr diff 12', ex, 'posix'), true, 'the table still answers');
});

test('F3: through the real hook, a large source view by `sh -c` and by `find -exec` comes back whole ({}); a large log still spills', () => {
  const base = tmpDir('ms-b3r-f3-');
  try {
    const data = path.join(base, 'data');
    const big = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
    const run = (command) => h.runHook('post-bash', { hook_event_name: 'PostToolUse', session_id: 's1', cwd: base, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: big, stderr: '', interrupted: false, isImage: false } }, ctx);
    assert.deepEqual(run("sh -c 'cat main.c'"), {});
    assert.deepEqual(run('find . -name "*.c" -exec cat {} \\;'), {});
    assert.deepEqual(run('cat *.txt'), {});
    assert.ok(run('cat build.log').hookSpecificOutput, 'a log still spills');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F4, F5

test('F4: a marker or an error a progress bar overwrote is shown with its frames joined; a head line with frames counts as shown only when it had none', () => {
  const out = [];
  for (let i = 0; i < 400; i++) out.push(`build ${i} ${'.'.repeat(40)}`);
  out[200] = 'POC: attacker balance 1000000\r[=====>    ] 50%\r[==========] 100%';
  out[2] = 'FAILED early check\r[==] 10%';
  out[300] = 'Downloading\rDownloading 100%';
  const s = shape.shapeBash(out.join('\n'), BASH_OPTS);
  assert.equal(s.action, 'spill');
  assert.match(s.view, /201: POC: attacker balance 1000000 ⏎ \[=====>    \] 50% ⏎ \[==========\] 100%/);
  // Line 3 is in the head, but its first frame was overwritten: it is listed as evidence with its frames.
  assert.match(s.view, /3: FAILED early check ⏎ \[==\] 10%/);
  assert.ok(s.shown.includes(3) && s.shown.includes(201));
  assert.ok(s.view.isWellFormed());
  // The fold-only view keeps a marker line's frames too.
  const lines2 = Array.from({ length: 300 }, () => 'the same warning line, repeated by a noisy build step');
  lines2[150] = 'CONTROL: honest 0\r100%';
  const f = shape.shapeBash(lines2.join('\n'), { ...BASH_OPTS, minChars: 1e6 });
  assert.equal(f.action, 'fold');
  assert.match(f.view, /CONTROL: honest 0 ⏎ 100%/);
  // Evidence of any frame is found.
  assert.equal(c.evidenceOfLine('progress 1%\rSegmentation fault (core dumped)\rprogress 2%').hit.kind, 'signal');
  assert.equal(c.evidenceOfLine('plain line'), null);
});

test('F5: compiler, rustc, pytest, jest/vitest and Go failure lines are evidence, in the middle of a long output', () => {
  const lines = ['src/a.c:12:5: error: use of undeclared identifier', 'src/a.c:13:1: fatal error: x.h: No such file', 'error[E0308]: mismatched types', 'error: could not compile `vault`', '  --> src/main.rs:4:5', 'E   AssertionError: assert 1 == 2', '  ✕ withdraw rejects overdraft (5 ms)', '  ✗ parses header', '--- FAIL: TestWithdraw (0.00s)'];
  for (const l of lines) assert.ok(c.evidenceKind(l), l);
  const out = [];
  for (let i = 0; i < 500; i++) out.push(`step ${i} ${'.'.repeat(40)}`);
  lines.forEach((l, k) => (out[200 + k * 10] = l));
  const s = shape.shapeBash(out.join('\n'), BASH_OPTS);
  for (const [k, l] of lines.entries()) assert.ok(s.view.includes(`${201 + k * 10}: ${l}`), l);
});

// ---------------------------------------------------------------- F6

test('F6: no user pattern runs through RegExp: the safe subset (anchors, literals, escaped punctuation, classes, ., .*, .+, top-level |); the review\'s and the earlier slow patterns are refused; shipped patterns fit', () => {
  const refused = ['(a|aa)+$', '(x|xy){2,}', '(a+)+b', 'a*a*a*b$', '.*.*.*=$', 'a{0,40}a{0,40}b', '\\w+x', '\\d', 'x?', '(?:a|b)c', '(?!x)', '(?<=a)b', '\\1', 'a**', '[', '[]', '[z-a]', 'a$b', '^a^', '|x', 'x|', 'x'.repeat(201)];
  for (const p of refused) assert.ok(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), p);
  const accepted = ['^hunter-finder$', 'mythos', 'review|verif|critic', '^m[1-5]-', '^r5-', '^hunter-', 'hunter-[a-z].*', 'a\\.b', '[^a-c]x', 'x.+y', '^.*$', 'a\\|b', '[\\]x]'];
  for (const p of accepted) assert.equal(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), null, p);
  // Semantics: search unless anchored; classes, negation, escapes; full match for the guard's names.
  const t = policy.regexTest;
  assert.deepEqual([t('^m[1-5]-', 'm3-zone'), t('^m[1-5]-', 'm6-zone'), t('^m[1-5]-', 'xm3-'), t('verif', 'hunter-verifier'), t('x$', 'abx'), t('x$', 'axb'), t('a.+b', 'ab'), t('a.+b', 'acb'), t('a\\.b', 'a.b'), t('a\\.b', 'axb'), t('[^a-c]x', 'dx'), t('[^a-c]x', 'ax')], [true, false, false, true, true, false, false, true, true, false, true, false]);
  assert.equal(t('hunter-[a-z].*', 'hunter-finder', { full: true }), true);
  assert.equal(t('hunter-[a-z].*', 'xhunter-finder', { full: true }), false);
  // Every pattern the shipped files and the example overlay hold fits the subset.
  const pats = [];
  const walk = (o, key) => {
    if (typeof o === 'string' && /Regex$|^agentType$|^name$/.test(key || '') && o !== '') pats.push(o);
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(DEFAULTS);
  for (const f of ['policy.standard.json', 'policy.strong.json', path.join('examples', 'team-workflow.overlay.json'), path.join('examples', 'max-measured.overlay.json')]) walk(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', f), 'utf8')));
  assert.ok(pats.length >= 7);
  for (const p of pats) assert.equal(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), null, p);
  // Static: the matcher and the config checks never build a RegExp from a user value.
  const pol = fs.readFileSync(path.join(ROOT, 'lib', 'policy.mjs'), 'utf8');
  assert.doesNotMatch(pol.replace(/^\s*\/\/.*$/gm, ''), /new RegExp\((?!`\^claude-)/, 'policy.mjs: no RegExp but its own model-id pattern');
  const core = fs.readFileSync(path.join(ROOT, 'lib', 'core.mjs'), 'utf8');
  assert.doesNotMatch(core, /new RegExp\(src\)|new RegExp\(`\(\$\{nameRegexSrc\}\)`\)|\(\$\{nameRegexSrc\}\)/);
  const handlers = fs.readFileSync(path.join(ROOT, 'lib', 'handlers.mjs'), 'utf8');
  assert.doesNotMatch(handlers, /new RegExp\(src\)/);
});

test('F6 fuzz: 500 accepted patterns x 200-char hostile subjects match in < 5 ms each (the matcher has no backtracking)', () => {
  let seed = 11;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const atoms = ['a', 'b', '.', '.*', '.+', '[ab]', '[^a]', '\\-', 'x', '[a-z]', 'a', 'a'];
  const pats = new Set();
  while (pats.size < 500) {
    const alts = 1 + Math.floor(rnd() * 3);
    const parts = [];
    for (let k = 0; k < alts; k++) {
      let p = rnd() < 0.4 ? '^' : '';
      const n = 1 + Math.floor(rnd() * 12);
      for (let i = 0; i < n; i++) p += atoms[Math.floor(rnd() * atoms.length)];
      p += rnd() < 0.4 ? '$' : '';
      parts.push(p);
    }
    const p = parts.join('|');
    if (!policy.checkSafeRegex(p, 200, { allowEmptyMatch: true })) pats.add(p);
  }
  const hostile = ['a'.repeat(199) + '!', 'ab'.repeat(100), '-'.repeat(200), 'a'.repeat(200), ' '.repeat(199) + 'x'];
  let worst = 0;
  for (const p of pats) {
    const compiled = policy.compilePattern(p);
    for (const s of hostile) {
      for (const full of [false, true]) {
        // The best of three runs (a backtracking blow-up is slow every time; a scheduler pause under the
        // parallel test runner is not).
        let best = Infinity;
        for (let rep = 0; rep < 3; rep++) {
          const t0 = process.hrtime.bigint();
          policy.patternMatch(compiled, s, { full, uncut: true });
          best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
        }
        worst = Math.max(worst, best);
      }
    }
  }
  assert.ok(worst < 5, `worst ${worst.toFixed(2)} ms`);
});

test('F6: config patterns outside the subset are reported and match nothing; v1 patterns that fit migrate unchanged; the spawn guard\'s 0.2.x default is read as its subset equivalent; markers are literal prefixes', () => {
  const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 1, agentRegex: '^hunter-(finder|verifier)$', targetModelRegex: 'mythos|fable', spawnGuard: { agentNameRegex: 'hunter-[a-z][a-z0-9-]*' } }), envConfigText: null, env: {} });
  // B6 review F11 (via F3's rewrite): the v1 group `^hunter-(finder|verifier)$` is read as its alternation now
  // (it was refused and matched nothing); a pattern still outside the subset is reported as before.
  assert.ok(!r.errors.some((e) => /rules\.packs\.hunter\.agentRegex/.test(e)), r.errors.join(' | '));
  assert.equal(r.config.rules.packs.hunter.agentRegex, '^hunter-finder$|^hunter-verifier$');
  const still = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 1, agentRegex: '^hunter-(finder|verifier)+$' }), envConfigText: null, env: {} });
  assert.ok(still.errors.some((e) => /rules\.packs\.hunter\.agentRegex: .*not a pattern the plugin runs .*it matches nothing/.test(e)), still.errors.join(' | '));
  assert.equal(still.config.rules.packs.hunter.agentRegex, '');
  assert.equal(r.config.rules.packs.hunter.modelRegex, 'mythos|fable', 'a v1 pattern that fits stays');
  assert.equal(r.config.spawnGuard.agentNameRegex, 'hunter-[a-z].*');
  assert.ok(!r.errors.some((e) => /spawnGuard/.test(e)));
  // The guard finds names with the safe matcher.
  assert.equal(c.detectHunterAgent('Follow agents/hunter-finder.md for zone z1.', HUNTER_DEFAULTS.spawnGuard.agentNameRegex), 'hunter-finder');
  assert.equal(c.detectHunterAgent('Read agents/notes.md, then follow agents/hunter-critic.md', HUNTER_DEFAULTS.spawnGuard.agentNameRegex), 'hunter-critic');
  assert.equal(c.detectHunterAgent('Review agents/hunter-finder.md for typos.', HUNTER_DEFAULTS.spawnGuard.agentNameRegex), null);
  assert.equal(c.detectHunterAgent('You are HUNTER-VERIFIER. Begin.', HUNTER_DEFAULTS.spawnGuard.agentNameRegex), 'hunter-verifier');
  assert.equal(c.detectHunterAgent('Follow agents/hunter-finder.md', '(a|aa)+$'), null, 'a refused pattern finds nothing');
  // 0.4.5 fix round 2 (FS12): the idle bound; over it the loaded bound and one re-run (tests/helpers.mjs timed)
  timed(1000, 'a 200k hostile prompt is scanned quickly', () => c.detectHunterAgent(('you are ' + 'a'.repeat(60) + ' ').repeat(3000), HUNTER_DEFAULTS.spawnGuard.agentNameRegex));
  // Markers: prefixes after leading blanks.
  const m = c.prefixMatcher(['POC:', 'DONE R']);
  assert.deepEqual([!!m.exec('POC: x'), !!m.exec('   DONE R2 z1'), !!m.exec('xPOC:'), !!m.exec('DONE r2')], [true, true, false, false]);
  assert.equal(policy.checkKnobValue('shape.bash.markers', ['POC:']), null);
  assert.ok(policy.checkKnobValue('shape.bash.markers', '^\\s*POC:'));
});

// ---------------------------------------------------------------- F7, F13

test('F7: each read-back of a spill also costs its own request (context x cache read + output): a large-context agent that reads the spill back whole comes out negative', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const req = (i, over = {}) => ({ session: 's', agent: 'a1', ts: 1000 + i * 10, model: 'claude-fable-5-2', in: 2, cr: 300000, cw: 2000, cw5: 0, cw1: 2000, out: 300, uses: [], ...over });
  const list = [req(1), req(2, { uses: [{ tool: 'Read', pathHash: 'H', ranged: false }] }), req(3), req(4)];
  const ev = { component: 'spill', action: 'spill', session: 's', agent: 'a1', ts: 1005, savedChars: 9000, chars: 12000, pathHash: 'H' };
  const rows = acc.leverRows({ requests: list, agents: [], events: [ev], prices });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].readBacks, 1);
  const p = prices['claude-fable-5-2'];
  const trip = ((2 + 300000 + 2000) * p.cacheRead + 300 * p.output) / 1e6;
  assert.ok(rows[0].usdCounter > trip, 'the counter holds the read-back request');
  assert.ok(rows[0].usdNet < 0, `net ${rows[0].usdNet}`);
  assert.ok(Math.abs(acc.readBackTrip({ req: list[1] }, prices) - trip) < 1e-12);
});

test('F13: a spill, fold or outline is cut at a compaction from the first later request on; a rules text keeps its first request', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const req = (i, over = {}) => ({ session: 's', agent: 'a1', ts: 1000 + i * 10, model: 'claude-haiku-5-5', in: 2, cr: 1000, cw: 100, cw5: 100, cw1: 0, out: 10, uses: [], ...over });
  const list = [req(1, { compact: { trigger: 'auto' } }), req(2), req(3)];
  assert.equal(acc.carry(list, 1005 - 10, 1000, prices, 0).later, 0, 'a result before the compaction is gone');
  assert.equal(acc.carry(list, 1005 - 10, 1000, prices).later, 3, 'a rules text (cutFrom 1) is carried from its first request');
  const rows = acc.leverRows({ requests: list, agents: [], events: [{ component: 'spill', action: 'spill', session: 's', agent: 'a1', ts: 995, savedChars: 9000, chars: 12000, pathHash: 'H' }], prices });
  assert.equal(rows[0].usdSaved, 0);
});

// ---------------------------------------------------------------- F8, F9

test('F9: the rules line says what is true in every case; the predicate honours an inactive cell and an empty include list', () => {
  const t = fs.readFileSync(path.join(ROOT, 'config', 'rules', 'outline.txt'), 'utf8');
  assert.equal(t, '- A whole-file Read of a large document may return only its head and an outline; then read the parts you need with offset/limit.\n');
  assert.equal(rules.PINNED_SHA256.outline, '515ec8899e0362affa7de0d35c2a1888c137c69f256266e9dd74525cc8bff9b1');
  const cfg = c.resolveConfig({ defaults: DEFAULTS, env: {} }).config;
  assert.equal(h.outlineActsFor(null, {}, cfg), true);
  assert.equal(h.outlineActsFor(null, {}, cfg, { active: false }), false, 'inactive cell');
  assert.equal(h.outlineActsFor(null, {}, { ...cfg, shape: { ...cfg.shape, read: { ...cfg.shape.read, include: [] } } }), false, 'nothing included');
  assert.equal(h.outlineActsFor(null, {}, { ...cfg, shape: { ...cfg.shape, read: { ...cfg.shape.read, enabled: false } } }), false);
});

// ---------------------------------------------------------------- F10, F16

async function readSetup() {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/w/docs/BIG.md': bigMarkdown(12, 40), '/w/data/report.json': JSON.stringify({ a: Array.from({ length: 3000 }, (_, i) => ({ k: i })) }, null, 2) } });
  return { st, hooks, f };
}
const call = (hooks, f, e, answer) => runTool(hooks, f.$, Object.freeze({ tool_use_id: 'u', ...e }), answer || ((x) => (x.tool === 'Read' ? readResult(x) : { result: 'ok' })));

test('F10: JSON is not shaped by default; a file this loop wrote or edited is never shaped (another loop still is)', async () => {
  const { hooks, f } = await readSetup();
  assert.equal((await call(hooks, f, { tool: 'Read', file_path: '/w/data/report.json' })).sent[0].limit, undefined, 'JSON opt-in');
  await call(hooks, f, { tool: 'Edit', file_path: '/w/docs/BIG.md', old_string: 'a', new_string: 'b' });
  assert.equal((await call(hooks, f, { tool: 'Read', file_path: '/w/docs/BIG.md' })).sent[0].limit, undefined, 'edited by this loop: whole');
  assert.equal((await call(hooks, f, { tool: 'Read', file_path: '/w/docs/BIG.md', agentId: 'a7' })).sent[0].limit, 80, 'another loop: head + outline');
  await call(hooks, f, { tool: 'Write', file_path: '/w/docs/OTHER.md', content: 'x', agentId: 'a8' });
  f.written['/w/docs/OTHER.md'] = bigMarkdown(12, 40);
  assert.equal((await call(hooks, f, { tool: 'Read', file_path: '/w/docs/OTHER.md', agentId: 'a8' })).sent[0].limit, undefined, 'written by this loop: whole');
});

test('F16: a Write that replaces a file whose last Read in this loop the plugin limited is refused once with the reason; the same Write again runs; a full Read in between, an Edit, or another loop are not refused', async () => {
  const { st, hooks, f } = await readSetup();
  const file = '/w/docs/BIG.md';
  assert.equal((await call(hooks, f, { tool: 'Read', file_path: file })).sent[0].limit, 80);
  const w1 = await call(hooks, f, { tool: 'Write', file_path: file, content: 'DONE' });
  assert.equal(w1.sent.length, 0, 'the Write did not run');
  assert.deepEqual(w1.returned, { deny: mod.WRITE_GUARD_TEXT(80, file) });
  assert.match(w1.returned.deny, /you read only lines 1-80 of \/w\/docs\/BIG\.md; Read it fully \(or use Edit\) before replacing it/);
  const w2 = await call(hooks, f, { tool: 'Write', file_path: file, content: 'DONE' });
  assert.equal(w2.sent.length, 1, 'asked once: the same Write again runs');
  assert.ok(modLines(st, f.written).some((x) => x.component === 'outline' && x.action === 'write-guard'));
  // A full Read after the limited one clears it.
  const g = await readSetup();
  await call(g.hooks, g.f, { tool: 'Read', file_path: file });
  await call(g.hooks, g.f, { tool: 'Read', file_path: file }); // the same Read again runs whole
  assert.equal((await call(g.hooks, g.f, { tool: 'Write', file_path: file, content: 'x' })).sent.length, 1);
  // An Edit is never refused; another loop's Write is not either.
  const e = await readSetup();
  await call(e.hooks, e.f, { tool: 'Read', file_path: file });
  assert.equal((await call(e.hooks, e.f, { tool: 'Edit', file_path: file, old_string: 'a', new_string: 'b' })).sent.length, 1);
  assert.equal((await call(e.hooks, e.f, { tool: 'Write', file_path: file, content: 'x', agentId: 'other' })).sent.length, 1);
  // A plugin's own Write ($.tool.call) is never refused.
  const p = await readSetup();
  await call(p.hooks, p.f, { tool: 'Read', file_path: file });
  const sent = [];
  await p.hooks['tool.call'](p.f.$, Object.freeze({ tool: 'Write', file_path: file, content: 'x' }), withOrigin(async (x) => (sent.push(x), { ok: true }), { plugin: 'x', tier: 'user' }));
  assert.equal(sent.length, 1);
});

// ---------------------------------------------------------------- F11, F12, F14, F15

test('F11: a spill goes to Claude Code\'s own saved-output folder of the session (<transcript folder>/<session>/tool-results/) when no scratchpad is named, before the data folder', () => {
  const base = tmpDir('ms-b3r-f11-');
  try {
    const data = path.join(base, 'data');
    const proj = path.join(base, 'projects', '-w');
    fs.mkdirSync(proj, { recursive: true });
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
    const big = Array.from({ length: 1200 }, (_, i) => `build ${i} ${'.'.repeat(30)}`).join('\n');
    const out = h.runHook('post-bash', { hook_event_name: 'PostToolUse', session_id: 'sess-9', transcript_path: path.join(proj, 'sess-9.jsonl'), cwd: base, tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: { stdout: big, stderr: '', interrupted: false, isImage: false } }, ctx);
    const file = spillFileOf(out.hookSpecificOutput.updatedToolOutput.stdout);
    assert.ok(file.startsWith(path.join(proj, 'sess-9', 'tool-results') + path.sep), file);
    assert.equal(fs.readFileSync(file, 'utf8'), big);
    assert.equal(readEvents(data).find((x) => x.action === 'spill').where, 'tool-results');
    // Without a transcript path: the data folder, as before.
    const out2 = h.runHook('post-bash', { hook_event_name: 'PostToolUse', session_id: 'sess-9', cwd: base, tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: { stdout: big, stderr: '', interrupted: false, isImage: false } }, ctx);
    assert.ok(spillFileOf(out2.hookSpecificOutput.updatedToolOutput.stdout).startsWith(path.join(data, 'spill')));
  } finally {
    rm(base);
  }
});

test('F12: the universal never-trim folders are src/ and src-latest/; re/ and bin/ are in the team/hunter example config', () => {
  assert.deepEqual(DEFAULTS.shape.neverTrim.dirs, ['src'], '0.5.0: without the pack only src/ (src-latest/ is the hunter pack\'s)');
  assert.deepEqual(HUNTER_DEFAULTS.shape.neverTrim.dirs, ['src', 'src-latest']);
  const ex = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.config.json'), 'utf8'));
  assert.deepEqual(ex.shape.neverTrim.dirs, ['src', 'src-latest', 're', 'bin']);
  const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(ex), envConfigText: null, env: {} });
  assert.deepEqual(r.errors, [], 'the example is a valid config.json');
  assert.equal(c.isSourceViewCommand('strings -n 8 bin/mocked', DEFAULTS.shape.neverTrim.dirs, 'posix'), false);
  assert.equal(c.isSourceViewCommand('strings -n 8 bin/mocked', ex.shape.neverTrim.dirs, 'posix'), true);
});

test('F14: after the mod writes a new salt it reads the file back and uses what is there (another process may have won the race)', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' } });
  const winner = 'b'.repeat(32);
  const $ = { ...f.$, fs: { ...f.$.fs, write: async (p, t) => { f.written[p] = String(p).endsWith('telemetry-salt') ? winner + '\n' : t; } } };
  await mod.getConfig($, st, 1_000_000);
  assert.equal(st.salt, winner);
});

test('F15: a whole-file Read of a code file does no session or policy work unless some rule or the config can turn code outlines on', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const code = Array.from({ length: 3000 }, (_, i) => (i % 20 === 0 ? `static int handler_${i}(struct req *r)\n{` : `    x += r->v[${i}];`)).join('\n');
  const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/w/lib/vault.c': code } });
  await call(hooks, f, { tool: 'Read', file_path: '/w/docs/none.md' }); // warms the config
  const before = { ...f.calls };
  const r = await call(hooks, f, { tool: 'Read', file_path: '/w/lib/vault.c' });
  assert.equal(r.sent[0].limit, undefined);
  for (const m of ['session.id', 'agent.list', 'fs.stat']) assert.equal(f.calls[m] || 0, before[m] || 0, `${m}: not called`);
  assert.equal(st.codeAnywhere.value, false);
  // With an overlay rule that sets shape.read.code, the code file is planned (and outlined).
  const st2 = mod.resetForTest(() => 1_000_000);
  const g = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/w/lib/vault.c': code, '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'code', when: {}, set: { 'shape.read.code': true } }] }) } });
  const { hooks: h2 } = capture();
  const r2 = await call(h2, g, { tool: 'Read', file_path: '/w/lib/vault.c' });
  assert.equal(r2.sent[0].limit, 80);
  assert.equal(st2.codeAnywhere.value, true);
});
