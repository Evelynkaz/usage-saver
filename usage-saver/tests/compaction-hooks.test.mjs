// B7: the PreCompact instructions (PLAN K2, synergy G4): the shipped seven-part text (pinned, in budget,
// statements, byte-stable), the project keep-file after it (byte-stable, cut at its limit, refused when not
// text), who gets them (plugin on, the cell's compaction.instructions, clean config and policy, the
// component on; never in safe mode, profile off, disabled), the hook process printing plain text; the rules
// re-send after a stub compaction (B2 left); the doctor's compaction row and B7 components.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as h from '../lib/handlers.mjs';
import * as compact from '../lib/compact.mjs';
import * as compat from '../lib/compat.mjs';
import { ROOT, tmpDir, rm, write, readEvents, hookInput, isolatedEnv } from './helpers.mjs';

const TEXT_FILE = path.join(ROOT, 'config', 'compact', 'instructions.txt');
const PINNED = '0b747ca1aa37bd4e8dec8186117debee6bf32b22a05924bfc0961cc201d7c8c8';
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');

let base;
let data;
let now;
beforeEach(() => {
  base = tmpDir('ms-b7-');
  data = path.join(base, 'data');
  now = 5_000_000;
});
afterEach(() => rm(base));

const ctxWith = (env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now });
const pre = (fields = {}, env = {}) => h.runHook('compact', hookInput({ hook_event_name: 'PreCompact', trigger: 'auto', cwd: base, agent_id: undefined, agent_type: undefined, ...fields }), ctxWith(env));
const compEvents = () => readEvents(data).filter((e) => e.component === 'compaction');

test('instructions text: pinned (SHA and size, here and in compact.mjs), printable ASCII with LF, the seven handoff parts in order, inside 500 tokens at 3.0 chars, statements without effort/model/thinking words, no date or id', () => {
  const raw = fs.readFileSync(TEXT_FILE, 'utf8');
  assert.equal(sha(raw), PINNED);
  assert.equal(compact.INSTRUCTIONS_SHA256, PINNED);
  assert.equal(Buffer.byteLength(raw), 1393);
  assert.match(raw, /^[\x20-\x7e\n]+$/);
  assert.ok(raw.endsWith('\n') && !raw.includes('\r'));
  const g = compact.parseInstructions(raw);
  assert.equal(g.problem, null);
  let at = -1;
  for (const p of compact.SCHEMA_PARTS) {
    const i = g.text.indexOf(p);
    assert.ok(i > at, `${p} in order`);
    at = i;
  }
  assert.ok(g.text.length / compact.CHARS_PER_TOKEN <= compact.INSTRUCTIONS_MAX_TOKENS, `${g.text.length} chars`);
  assert.doesNotMatch(g.text, /effort|thinking|reasoning|budget|\bmodel\b|max_tokens/i);
  assert.doesNotMatch(g.text, /\b20\d\d-\d\d-\d\d\b|toolu_|sess-/);
  // Statements of what the summary keeps, not orders to the agent; the safety-stop and user-words clauses.
  assert.match(g.text, /a safety stop is kept word for word and is never reopened/);
  assert.match(g.text, /the user's own words, never a paraphrase/);
  assert.match(g.text, /Raw tool output is not copied into the summary; the path of the file that holds it is\./);
  assert.doesNotMatch(g.text, /\b(skip|omit|no need to|do not verify)\b/i);
  // Broken files are refused.
  assert.equal(compact.parseInstructions(null).problem, 'missing');
  assert.equal(compact.parseInstructions(raw.replace('4. Read map:', '4. Map:')).problem, 'schema part missing: 4. Read map:');
  assert.equal(compact.parseInstructions('x\u0001' + raw).problem, 'control characters');
});

test('PreCompact (STANDARD): the main session and an agent get the generic text, byte-identical every time; the event names sizes and hashes only', () => {
  const a = pre();
  const b = pre({ agent_id: 'a1', agent_type: 'general-purpose', trigger: 'manual' });
  const text = compact.parseInstructions(fs.readFileSync(TEXT_FILE, 'utf8')).text + '\n';
  assert.equal(a.compactInstructions, text);
  assert.equal(b.compactInstructions, text);
  assert.equal(pre().compactInstructions, text, 'byte-stable');
  const ev = compEvents().filter((e) => e.action === 'instructions');
  assert.equal(ev.length, 3);
  assert.equal(ev[0].textSha256, sha(text.slice(0, -1)));
  assert.equal(ev[0].pinned, true);
  assert.equal(ev[0].keepFile, null);
  assert.equal(ev[0].chars, text.length);
  assert.ok(!JSON.stringify(ev).includes('Task table'), 'never the text in the log');
});

test('PreCompact with the project keep-file: appended after the generic text under its header, byte for byte; over 1,500 chars cut at a line break with the note; binary, a folder, over 64 KB: not used, said in the event; outside the working directory: never read', () => {
  const keep = path.join(base, '.usage-saver', 'compact-keep.md');
  const items = '# Hunter keep list\n\n1. Lane team/lanes/m1.md, last marker DONE R3.\n5. SAFETY-STOP: never touch the live chain (zone B).\n';
  write(keep, items);
  const out = pre().compactInstructions;
  assert.ok(out.endsWith(`\n\n${compact.KEEP_HEADER}\n${items.trimEnd()}\n`));
  assert.equal(pre().compactInstructions, out, 'byte-stable');
  const ev = compEvents().at(-1);
  assert.deepEqual({ ...ev.keepFile, sha256: undefined }, { chars: items.trimEnd().length, sha256: undefined, cut: false, used: true, problem: null });
  assert.equal(ev.keepFile.sha256, sha(items.trimEnd()));
  // The hunter skill's template fits.
  const long = Array.from({ length: 60 }, (_, i) => `${i}. keep item ${'z'.repeat(30)}`).join('\n');
  write(keep, long);
  const cut = pre().compactInstructions;
  assert.ok(cut.includes(compact.KEEP_CUT_NOTE) && cut.length <= compact.HOOK_OUTPUT_MAX);
  assert.equal(compEvents().at(-1).keepFile.cut, true);
  write(keep, 'bad\u0000binary');
  assert.ok(!pre().compactInstructions.includes(compact.KEEP_HEADER));
  assert.equal(compEvents().at(-1).keepFile.problem, 'not text');
  fs.rmSync(keep);
  fs.mkdirSync(keep);
  assert.ok(!pre().compactInstructions.includes(compact.KEEP_HEADER));
  assert.equal(compEvents().at(-1).keepFile.problem, 'not a file');
  fs.rmdirSync(keep);
  write(keep, 'x'.repeat(70000));
  pre();
  assert.equal(compEvents().at(-1).keepFile.problem, 'over 64 KB');
  // A relative cwd is never resolved (no keep-file read outside the session's own folder).
  assert.ok(!pre({ cwd: 'relative/dir' }).compactInstructions.includes(compact.KEEP_HEADER));
});

test('PreCompact acts only with the plugin on and the component on: profile off, disabled, safe mode (class B), compaction.instructions false, a broken config or policy, a tripped breaker → no output; telemetry still counts the compaction', () => {
  assert.deepEqual(pre({}, { USAGE_SAVER_PROFILE: 'off' }), {});
  assert.deepEqual(pre({}, { USAGE_SAVER_DISABLE: '1' }), {});
  assert.deepEqual(pre({}, { USAGE_SAVER_SAFE: '1' }), {});
  assert.deepEqual(pre({}, { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, compaction: { instructions: false } }) }), {});
  write(path.join(data, 'config.json'), '{ broken');
  assert.deepEqual(pre(), {});
  assert.ok(readEvents(data).some((e) => e.component === 'error' && e.action === 'compaction-blocked'));
  fs.rmSync(path.join(data, 'config.json'));
  write(path.join(data, 'policy.json'), '{"version":1,"rules":[{"id":"x","when":{},"set":{"model":"opus"}}]}');
  assert.deepEqual(pre(), {});
  fs.rmSync(path.join(data, 'policy.json'));
  write(compat.breakerTripPath(data, 'sess-1', 'compaction-instructions'), JSON.stringify(compat.makeBreakerTrip({ id: 'compaction-instructions', session: 'sess-1', nowMs: now, errors: 2, reason: 'test' })));
  assert.deepEqual(pre(), {});
  assert.ok(readEvents(data).filter((e) => e.component === 'telemetry' && e.action === 'compact').length >= 6);
  // Another session is not affected by this one's breaker.
  assert.ok(pre({ session_id: 'sess-2' }).compactInstructions);
});

test('PreCompact as a process: hook.mjs prints the plain instructions (never JSON) and exits 0; a broken input prints nothing', () => {
  const env = isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data });
  const run = (input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'compact'], { input, encoding: 'utf8', env });
  const r = run(JSON.stringify({ session_id: 's', hook_event_name: 'PreCompact', trigger: 'auto', cwd: base }));
  assert.equal(r.status, 0);
  assert.ok(r.stdout.startsWith("Summary format from the usage-saver plugin."));
  assert.equal(r.stdout, fs.readFileSync(TEXT_FILE, 'utf8'));
  assert.equal(run('not json').stdout, '');
  assert.equal(run(JSON.stringify({ hook_event_name: 'SessionStart' })).stdout, '');
});

test('rules after a STUB compaction (B2 left): SessionStart(compact) does not re-send when a recent stub record is newer than the last native compaction and the rules text is still in context (the mod found it in a kept message, or the transcript holds it after the last boundary); it does otherwise', () => {
  const tr = path.join(base, 'transcript.jsonl');
  const start = (fields = {}) => h.runHook('session-start', hookInput({ hook_event_name: 'SessionStart', source: 'startup', cwd: base, agent_id: undefined, agent_type: undefined, model: 'claude-haiku-5-5', transcript_path: tr, ...fields }), ctxWith({ CLAUDE_CODE_ENTRYPOINT: 'cli' }));
  const RULES_ROW = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content: ["Notes from the usage-saver plugin. They remove waste, not work"] } });
  const BOUNDARY = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });
  // As measured (2.1.331): after a stub boundary the engine writes the kept history with its attachments again.
  write(tr, [RULES_ROW, '{"type":"user"}', BOUNDARY, RULES_ROW, '{"type":"user"}'].join('\n') + '\n');
  assert.ok(start().hookSpecificOutput, 'the text at startup');
  const recFile = path.join(data, 'state', 'sess-1', 'main', 'stub-compact.json');
  const rec = (rulesKept, at = now) => write(recFile, JSON.stringify({ v: 1, generation: 1, at, trigger: 'auto', dir: '/x', rulesKept, ids: ['toolu_1'], count: 1 }));
  now += 1000;
  rec(false);
  now += 1000;
  assert.deepEqual(start({ source: 'compact' }), {}, 'the transcript holds the text after the stub boundary: no re-send');
  assert.ok(readEvents(data).some((e) => e.component === 'rules' && e.action === 'skip-after-stub'));
  // The text is NOT after the last boundary (a native summary replaced it): re-sent.
  write(tr, [RULES_ROW, '{"type":"user"}', BOUNDARY, '{"type":"user","isCompactSummary":true}'].join('\n') + '\n');
  now += 1000;
  rec(false);
  now += 1000;
  assert.ok(start({ source: 'compact' }).hookSpecificOutput, 'not in context: re-sent');
  // The mod's own finding suffices (no transcript).
  now += 1000;
  rec(true);
  now += 1000;
  assert.deepEqual(start({ source: 'compact', transcript_path: undefined }), {});
  // A native compaction after the stub (PreCompact writes its note): re-sent.
  write(tr, [RULES_ROW, BOUNDARY, RULES_ROW].join('\n') + '\n');
  now += 1000;
  rec(true);
  now += 1000;
  pre();
  now += 1000;
  assert.ok(start({ source: 'compact' }).hookSpecificOutput);
  // A stale record: re-sent.
  now += 1000;
  rec(true, now - 3_600_000);
  assert.ok(start({ source: 'compact' }).hookSpecificOutput, 'a stale stub record: re-sent');
  // No stub record at all (a native compaction): re-sent as before.
  fs.rmSync(recFile);
  now += 1000;
  assert.ok(start({ source: 'compact' }).hookSpecificOutput);
});

test('doctor: the compaction row (instructions as shipped, the keep-file of the folder, the stub opt-in) and the B7 components with their classes', () => {
  const env = isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data });
  write(path.join(base, 'proj', '.usage-saver', 'compact-keep.md'), '1. keep this\n');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'doctor.mjs'), '--data', data, '--json'], { encoding: 'utf8', env, cwd: path.join(base, 'proj') });
  const d = JSON.parse(r.stdout);
  const row = d.rows.find((x) => x.check === 'compaction');
  assert.equal(row.level, 'ok');
  assert.match(row.detail, /summary instructions as shipped \(1392 chars, seven parts\); project keep-file .*compact-keep\.md \(12 chars\); stub answer off/);
  const ids = d.components.map((c) => c.id);
  for (const id of ['compaction-instructions', 'compaction-stub', 'window-skip']) assert.ok(ids.includes(id), id);
  assert.equal(d.components.find((c) => c.id === 'compaction-stub').status, 'not in use');
  assert.equal(d.components.find((c) => c.id === 'compaction-instructions').class, 'B');
  write(path.join(data, 'config.json'), JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }));
  const r2 = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'doctor.mjs'), '--data', data, '--json'], { encoding: 'utf8', env, cwd: path.join(base, 'proj') });
  const d2 = JSON.parse(r2.stdout);
  assert.match(d2.rows.find((x) => x.check === 'compaction').detail, /stub answer opted in/);
  assert.notEqual(d2.components.find((c) => c.id === 'compaction-stub').status, 'not in use');
});
