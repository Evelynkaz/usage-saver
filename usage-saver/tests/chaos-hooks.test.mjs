// chaos-hooks: every command-hook handler, driven down its acting path, with each `ctx.io`
// operation it uses made to fail at each of its calls in turn (and at every call), plus bad JSON and
// empty files, an environment that throws, and a clock that throws or lies. Fail-open means: the
// handler returns `{}` (the call or result passes unchanged) or a well-formed answer for its event;
// nothing throws; a spill answer always names a file that holds the whole original output; and a
// failure the handler did not absorb by design is logged as an `error` event. The process level is
// covered too: hook.mjs exits 0 with `{}` on broken data folders, configs and stdin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import { ROOT, tmpDir, rm, write, readEvents, bigMarkdown, bigOutput, hookInput, isolatedEnv, HUNTER_ON } from './helpers.mjs';

const EVENT_OF = { 'session-start': 'SessionStart', 'mod-check': 'SessionStart', 'subagent-start': 'SubagentStart', compact: 'PreCompact', 'pre-read': 'PreToolUse', 'pre-agent': 'PreToolUse', 'post-bash': 'PostToolUse' };
const OUTPUT = bigOutput(600);

// Each fixture builds its files under `base` and returns [handler, input, config overrides].
const FIXTURES = {
  'session-start': (base) => ['session-start', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup' })],
  // The heartbeat check, on its acting path: the mod's heartbeat of this process is there (mod-alive).
  'mod-check': (base, data) => {
    write(path.join(data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 'sess-1', atMs: 2_000_000, outcome: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '433000', result: 'set' } } }));
    return ['mod-check', hookInput({ cwd: base, agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' }), null, { CLAUDE_PID: '4242' }];
  },
  'subagent-start': (base, data) => {
    write(c.agentRecordPath(data, 'sess-1', 'agent-1'), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: 'agent-1', subagentType: 'hunter-finder', model: 'claude-mythos-5-2' })));
    return ['subagent-start', hookInput({ cwd: base, hook_event_name: 'SubagentStart' })];
  },
  'subagent-start textFile': (base) => {
    const f = write(path.join(base, 'notes.txt'), 'my notes');
    return ['subagent-start', hookInput({ cwd: base, hook_event_name: 'SubagentStart' }), { inject: { textFile: f } }];
  },
  'subagent-start pending': (base, data) => {
    write(c.pendingRecordPath(data, 'sess-1', 'hunter-finder', 'toolu_1'), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: null, subagentType: 'hunter-finder', model: 'claude-mythos-5-2', modelSource: 'definition', at: new Date(1_000_000).toISOString() })));
    return ['subagent-start', hookInput({ cwd: base, hook_event_name: 'SubagentStart' })];
  },
  compact: (base) => ['compact', hookInput({ cwd: base, hook_event_name: 'PreCompact', trigger: 'auto' })],
  // 0.4.0 item 6: the registry of the user's constraint sentences (always {}), and the re-attach after a native
  // compaction (the keep-file and the registry ride with the main session's rules re-send).
  'prompt-submit': (base) => ['prompt-submit', hookInput({ cwd: base, agent_id: undefined, agent_type: undefined, hook_event_name: 'UserPromptSubmit', prompt: 'Fix it. Never touch prod. Do not rename the flags.' }), null, { CLAUDE_CODE_ENTRYPOINT: 'cli' }],
  'session-start reattach': (base, data) => {
    write(path.join(base, '.usage-saver', 'compact-keep.md'), 'KEEP: lane m1 DONE\n');
    write(path.join(data, 'state', 'sess-1', 'constraints.json'), JSON.stringify({ v: 1, items: ['Never touch prod.'] }));
    write(path.join(data, 'state', 'sess-1', 'main', 'native-compact.json'), JSON.stringify({ at: 999_000, event: 'PreCompact', trigger: 'auto' }));
    return ['session-start', hookInput({ cwd: base, agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'compact' }), null, { CLAUDE_CODE_ENTRYPOINT: 'cli' }];
  },
  // B3: the hook's Read refusal is the hooks-only fallback, switched on here (off by default).
  'pre-read': (base) => {
    const doc = write(path.join(base, 'ws', 'brief.md'), bigMarkdown());
    return ['pre-read', hookInput({ cwd: path.join(base, 'ws'), hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: doc } }), { version: 2, shape: { read: { refusalFallback: true } } }];
  },
  'pre-agent': (base) => {
    write(path.join(base, 'cfg', 'agents', 'hunter-finder.md'), '---\nname: hunter-finder\n---\n');
    return ['pre-agent', hookInput({ cwd: base, agent_id: undefined, agent_type: undefined, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', description: 'hunt', prompt: 'Follow ~/.claude/agents/hunter-finder.md. Hunt U1.' } }), HUNTER_ON];
  },
  'post-bash spill': (base) => ['post-bash', hookInput({ cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'make test' }, tool_response: { stdout: OUTPUT, stderr: '', interrupted: false } })],
  'post-bash scratch': (base) => {
    fs.mkdirSync(path.join(base, 'agents', 'f1', 'scratch'), { recursive: true });
    return ['post-bash', hookInput({ cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_2', tool_input: { command: 'bash audit-sandbox.sh --work agents/f1/scratch -- ./poc.sh' }, tool_response: { stdout: OUTPUT, stderr: '', interrupted: false } })];
  },
  // B3: the session scratchpad Claude Code names in the hook input; the main session (no agent_id: its model
  // and kind from the process and the settings); a noisy output that is folded.
  'post-bash scratchpad': (base) => {
    fs.mkdirSync(path.join(base, 'pad'), { recursive: true });
    return ['post-bash', hookInput({ cwd: base, scratchpad_dir: path.join(base, 'pad'), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_4', tool_input: { command: 'make test' }, tool_response: { stdout: OUTPUT, stderr: '', interrupted: false } })];
  },
  'post-bash main': (base) => ['post-bash', hookInput({ cwd: base, agent_id: undefined, agent_type: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_5', tool_input: { command: 'make test' }, tool_response: { stdout: OUTPUT, stderr: '', interrupted: false } }), null, { CLAUDE_PID: '4242', CLAUDE_CODE_ENTRYPOINT: 'cli' }],
  'post-bash persisted': (base) => {
    const saved = write(path.join(base, 'tool-results', 'b1.txt'), OUTPUT);
    return ['post-bash', hookInput({ cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_3', tool_input: { command: 'make test' }, tool_response: { stdout: OUTPUT.slice(0, 2000), stderr: '', interrupted: false, persistedOutputPath: saved } })];
  },
};

// Failures a handler absorbs by design (its documented fallback), as `fixture:op`, with no error
// event: the answer is the same kind as without the failure, or `{}` where the input is not usable.
const ABSORBED = {
  // A once-marker or touch that cannot be written never costs the injection (handlers.mjs).
  'subagent-start:writeText': 'once marker not written: the block is still injected',
  'subagent-start:mkdirp': 'once marker folder not made: the block is still injected',
  'subagent-start:setTimes': 'state folder not touched: only the prune age is affected',
  'subagent-start pending:writeText': 'once marker not written: the block is still injected',
  'subagent-start pending:mkdirp': 'once marker folder not made: the block is still injected',
  'subagent-start pending:setTimes': 'state folder not touched',
  'subagent-start textFile:writeText': 'once marker not written: the block is still injected',
  'subagent-start textFile:mkdirp': 'once marker folder not made: the block is still injected',
  'subagent-start textFile:setTimes': 'state folder not touched',
  // Unreadable records count as absent (readJsonOrNull): the agent is then targeted by type alone.
  'subagent-start:readText': 'record unreadable: v2 text by agent type',
  'subagent-start pending:readText': 'record unreadable: v2 text by agent type',
  'subagent-start pending:readdir': 'pending folder unreadable: targeted by agent type',
  'subagent-start textFile:readText': 'textFile unreadable: logged as error inject-text-file, built-in text used',
  // B2: session-start also sends the main session's rules text. Its once marker (readText #6, after
  // defaults, config.json and the three policy files) unreadable is taken as absent: the text is sent;
  // the marker that cannot be written (mkdirp #3, writeText #2) or the state folder not touched never
  // cost the text. mkdirp #2 is the event log's folder for the session/start line: appendEvent fails
  // quietly there (the logger is the failing operation) and the rules line after it is written.
  'session-start:readText#6': 'main once marker unreadable: taken as absent, the text is sent',
  // #7-#9: the settings files read for the main model (SessionStart carries none at startup); one that
  // cannot be read or parsed names no model: the next source, else the conservative branch (lite).
  'session-start:readText#7': 'project settings.local.json unreadable: no model from it',
  'session-start:readText#8': 'project settings.json unreadable: no model from it',
  'session-start:readText#9': 'user settings.json unreadable: no model from it',
  'session-start:mkdirp#2': 'the session/start line cannot be logged (the event log folder); later lines are',
  'session-start:mkdirp#3': 'once marker folder not made: the text is still sent',
  'session-start:writeText#2': 'once marker not written: the text is still sent',
  'session-start:setTimes': 'state folder not touched: only the prune age is affected',
  // Pruning skips what it cannot read or remove.
  'session-start:readdir': 'prune skips an unreadable folder',
  'session-start:stat': 'prune skips an entry it cannot stat',
  'session-start:remove': 'prune skips an entry it cannot remove',
  // 0.5.0 R1.5: the two-savers guard reads the settings files, the plugin registry, /proc/<pid> and the old plugin's
  // heartbeat through readBytes (and lists plugins/data); a read that fails is "no other saver", by design.
  'session-start:readBytes': 'two-savers guard: an unreadable settings file, registry, /proc entry or heartbeat is no other saver',
  'mod-check:readBytes': 'two-savers guard: an unreadable settings file, registry, /proc entry or heartbeat is no other saver',
  'prompt-submit:readBytes': 'two-savers guard: an unreadable settings file, registry, /proc entry or heartbeat is no other saver',
  'mod-check:readdir': 'two-savers guard: an unlistable plugins/data folder is no other saver',
  'prompt-submit:readdir': 'two-savers guard: an unlistable plugins/data folder is no other saver',
  // A file the hook cannot stat or read is not a document to outline: the Read runs as asked.
  'pre-read:stat': 'Read passes whole',
  // The definition file cannot be seen: the guard lets the spawn run (skip-definition-missing).
  'pre-agent:stat': 'spawn runs unguarded',
  // A scratch folder that cannot be checked or written falls back to the data folder.
  'post-bash scratch:stat': 'spill goes to the data folder',
  'post-bash scratch:writeText': 'spill goes to the data folder',
  'post-bash scratch:mkdirp': 'spill goes to the data folder',
  // A saved output the hook cannot stat keeps Claude Code's own preview (logged skip-already-persisted).
  'post-bash persisted:stat': 'Claude Code preview kept',
  // PreCompact only records state; the user's config is read and its problems logged as an
  // error once per session by session-start (readText #2 is config.json).
  'compact:readText#2': 'config.json unreadable or broken: defaults used; session-start logs it as an error',
  // stat is used here only by the event log's size check, which skips rotation and appends anyway.
  'compact:stat': 'log rotation check skipped; the line is still appended',
  // B5: the first log of PreCompact is the telemetry/compact record; its folder failing loses that one
  // line (appendEvent swallows it); the state note and the rules event after it still land.
  'compact:mkdirp#1': 'the telemetry/compact line is lost; the rest of the path runs',
  // The heartbeat check: #2 is config.json (session-start logs its problems); #3 is /proc/<pid>/stat (B4
  // review F8: unreadable = the start time is unknown, the pid and freshness decide); #4 and #5 are the
  // two heartbeat files, a read that fails is tried again at the next poll, and a heartbeat never read is
  // reported as lifecycle/mod-missing.
  'mod-check:readText#2': 'config.json unreadable or broken: defaults used; session-start logs it as an error',
  'mod-check:readText#3': '/proc stat unreadable: process start time unknown',
  'mod-check:readText#4': 'session heartbeat read failed: read again at the next poll',
  'mod-check:readText#5': 'process heartbeat read failed: read again at the next poll',
  'mod-check:stat': 'log rotation check skipped; the line is still appended',
  // B5 review F8: the telemetry salt made at the end of session-start (state folder #4, the exclusive write
  // #3, the random bytes): when it cannot be made this hook's events use none (they join nothing) and the
  // mod makes the salt at its first config read.
  'session-start:mkdirp#4': 'telemetry salt folder not made: the mod makes the salt',
  'session-start:writeText#3': 'telemetry salt not written: the mod makes the salt',
  'session-start:randomHex': 'no random bytes: no salt from this hook; the mod makes it',
  // B8: the clock read inside a component-state check (rules #6, spill for the text's saved-output line
  // #8) failing: the state is taken as absent (on: no trip known), the text is sent.
  'session-start:now#6': 'rules component state unreadable: taken as on',
  'session-start:now#8': 'spill component state unreadable: taken as on (the saved-output line stays)',
  // B8: mod-check removes a stale hooks-only mark when the mod is alive; one that cannot be removed is
  // overruled by the heartbeat (hooksOnly() checks both).
  'mod-check:remove': 'stale hooks-only mark not removed: the live heartbeat overrules it',
  // 0.4.0 item 6, UserPromptSubmit: #6-#8 are the settings files read for the main model (one that cannot be read
  // names no model: the conservative branch); the clock of the component-state check (taken as on); the event log's
  // rotation check (skipped, the line is still appended). The registry itself unreadable is read as empty (merged
  // into a new valid file); not writable: error constraints-not-saved.
  'prompt-submit:readText#6': 'managed settings unreadable: no model from it',
  'prompt-submit:readText#7': 'project settings.local.json unreadable: no model from it',
  'prompt-submit:readText#8': 'project settings.json unreadable: no model from it',
  'prompt-submit:now': 'compaction-instructions component state unreadable: taken as on',
  'prompt-submit:stat': 'log rotation check skipped; the line is still appended',
  // The log itself failing: nothing can be logged, the call still passes.
  '*:appendText': 'the event log is the failing operation',
};
// mkdirp failing at every call, or at its last call (handlers log last), takes the event log's folder:
// nothing can be logged.
const absorbed = (fixture, op, nth, count) =>
  ABSORBED[`${fixture}:${op}#${nth}`] || ABSORBED[`${fixture}:${op}`] || ABSORBED[`*:${op}`] || (op === 'mkdirp' && (nth === 0 || nth === count) && 'the event log folder cannot be made');
// Handlers whose answer is always {} (they only record state): the acting path is their side effect,
// so every failing cell of theirs must show in the log as an `error` event (or be absorbed above).
const SILENT = new Set(['session-start', 'mod-check', 'prompt-submit']); // B7: compact answers with the summary instructions now

function counting(real) {
  const calls = {};
  const x = { ...real };
  for (const op of io.IO_OPERATIONS) {
    if (typeof real[op] !== 'function') continue;
    x[op] = (...a) => {
      calls[op] = (calls[op] || 0) + 1;
      return real[op](...a);
    };
  }
  return { io: x, calls };
}

// `op` fails at its `nth` call (0: every call) in `mode`.
function failing(real, op, nth, mode) {
  const x = { ...real };
  let n = 0;
  x[op] = (...a) => {
    n++;
    if (nth === 0 || n === nth) {
      if (mode === 'garbage') return '{"not json';
      if (mode === 'empty') return '';
      throw Object.assign(new Error(`EACCES: chaos ${op} #${n}`), { code: 'EACCES' });
    }
    return real[op](...a);
  };
  return x;
}

function setup(fixture) {
  const base = tmpDir('ms-chaos-');
  const data = path.join(base, 'data');
  const [name, input, cfg, extraEnv] = FIXTURES[fixture](base, data);
  const env = { USAGE_SAVER_DATA_DIR: data, ...(cfg ? { USAGE_SAVER_CONFIG: JSON.stringify(cfg) } : {}), ...(extraEnv || {}) };
  return { base, data, name, input, env };
}

function run(s, ioOverride) {
  const ctx = h.makeContext({ env: s.env, cfgDir: path.join(s.base, 'cfg'), home: s.base, now: () => 1_000_000, modCheck: { polls: 2, pollMs: 0 } });
  if (ioOverride) ctx.io = { ...ioOverride(ctx.io), env: ctx.io.env };
  return h.runHook(s.name, s.input, ctx);
}

function filesUnder(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

function checkOutput(s, out, label) {
  assert.ok(out && typeof out === 'object', `${label}: an object`);
  JSON.stringify(out);
  if (Object.keys(out).length === 0) return 'pass';
  // B7: PreCompact answers with the summary instructions (plain text; hook.mjs prints it as is).
  if (s.name === 'compact') {
    assert.deepEqual(Object.keys(out), ['compactInstructions'], `${label}: the instructions only`);
    assert.ok(typeof out.compactInstructions === 'string' && out.compactInstructions.length <= 10000 && out.compactInstructions.startsWith('Summary format from'), `${label}: the instructions text`);
    return 'acted';
  }
  assert.equal(out.hookSpecificOutput.hookEventName, EVENT_OF[s.name], `${label}: well-formed answer`);
  const upd = out.hookSpecificOutput.updatedToolOutput;
  if (upd) {
    // Never lose information: the summary names a file that holds the whole original output.
    // (Claude Code's own saved file is named by the result's persistedOutputPath.)
    const holders = filesUnder(s.base).filter((f) => fs.readFileSync(f, 'utf8') === OUTPUT && (upd.stdout.includes(f) || upd.persistedOutputPath === f));
    assert.ok(holders.length >= 1, `${label}: the spill summary names a file with the full output`);
  }
  return 'acted';
}

for (const fixture of Object.keys(FIXTURES)) {
  test(`chaos-hooks ${fixture}: each ctx.io operation failing at each call fails open`, () => {
    // Baseline on healthy I/O, counting the operations this path uses.
    const b = setup(fixture);
    let base;
    let calls;
    try {
      base = run(b, (real) => {
        const r = counting(real);
        calls = r.calls;
        return r.io;
      });
    } finally {
      rm(b.base);
    }
    if (!SILENT.has(fixture)) assert.notDeepEqual(base, {}, `${fixture}: the fixture drives the acting path`);
    else assert.ok((calls.writeText || 0) + (calls.appendText || 0) > 0, `${fixture}: the fixture records state`);
    const unexplained = [];
    let cells = 0;
    for (const [op, count] of Object.entries(calls)) {
      if (op === 'env') continue;
      const modes = op === 'readText' ? ['throw', 'garbage', 'empty'] : ['throw'];
      for (const mode of modes) {
        for (const nth of [0, ...Array.from({ length: Math.min(count, 8) }, (_, i) => i + 1)]) {
          const s = setup(fixture);
          try {
            const label = `${fixture} ${op}#${nth || 'all'} ${mode}`;
            const out = run(s, (real) => failing(real, op, nth, mode));
            const kind = checkOutput(s, out, label);
            cells++;
            // Handlers that always answer {} are checked on every failing cell: their failure is
            // visible only in the log.
            if ((kind === 'pass' && mode === 'throw') || (SILENT.has(fixture) && mode !== 'empty')) {
              const errors = readEvents(s.data).filter((e) => e.component === 'error');
              if (errors.length === 0 && !absorbed(fixture, op, nth, count)) unexplained.push(label);
            }
          } finally {
            rm(s.base);
          }
        }
      }
    }
    assert.ok(cells > 0);
    assert.deepEqual(unexplained, [], 'a failure that turned the answer into a pass-through is logged as an error, or is a documented fallback');
  });
}

test('chaos-hooks: an environment that throws on every read, and a clock that throws or lies, fail open in every handler', () => {
  const throwingEnv = new Proxy({}, { get: () => { throw new Error('chaos: env'); }, has: () => { throw new Error('chaos: env'); } });
  for (const fixture of Object.keys(FIXTURES)) {
    for (const [what, patch] of [
      ['env', (x) => ({ ...x, env: throwingEnv })],
      ['now throws', (x) => ({ ...x, now: () => { throw new Error('chaos: clock'); } })],
      ['now NaN', (x) => ({ ...x, now: () => NaN })],
      ['cwd throws', (x) => ({ ...x, cwd: () => { throw new Error('chaos: cwd'); } })],
    ]) {
      const s = setup(fixture);
      try {
        const ctx = h.makeContext({ env: s.env, cfgDir: path.join(s.base, 'cfg'), home: s.base, now: () => 1_000_000, modCheck: { polls: 2, pollMs: 0 } });
        ctx.io = patch(ctx.io);
        ctx.env = ctx.io.env;
        const out = h.runHook(s.name, s.input, ctx);
        checkOutput(s, out, `${fixture} ${what}`);
      } finally {
        rm(s.base);
      }
    }
  }
});

test('chaos-hooks: main() with stdin that fails, hangs past its deadline or is cut short passes the call through', async () => {
  for (const name of Object.keys(h.HANDLERS)) {
    const env = { USAGE_SAVER_DATA_DIR: path.join(tmpDir('ms-chaos-'), 'data') };
    assert.deepEqual(await h.main(name, { env, io: { readStdin: async () => { throw new Error('chaos: stdin'); } } }), {});
    assert.deepEqual(await h.main(name, { env, io: { readStdin: async () => '{"session_id":"s","tool_name":"Re' } }), {});
    assert.deepEqual(await h.main(name, { env, io: { readStdin: async () => '' } }), {});
    assert.deepEqual(await h.main(name, { env, io: { readStdin: async () => '\u0000�\uD800' } }), {});
    rm(path.dirname(env.USAGE_SAVER_DATA_DIR));
  }
  // The real reader resolves what arrived when stdin never ends.
  const stream = new PassThrough();
  stream.write('{"partial":');
  const t0 = Date.now();
  assert.equal(await io.readStdin(40, stream), '{"partial":');
  assert.ok(Date.now() - t0 < 2000);
  stream.destroy();
});

test('chaos-hooks: hook.mjs exits 0 with a pass-through on a data folder that is a file, an unreadable or broken config.json, and garbage stdin', () => {
  const base = tmpDir('ms-chaos-');
  try {
    const asFile = write(path.join(base, 'data-is-a-file'), 'x');
    const unreadable = path.join(base, 'locked');
    write(path.join(unreadable, 'config.json'), '{"effort":{"profile":"lean"}}');
    fs.chmodSync(path.join(unreadable, 'config.json'), 0o000);
    const broken = path.join(base, 'broken');
    write(path.join(broken, 'config.json'), '{broken');
    const doc = write(path.join(base, 'ws', 'brief.md'), bigMarkdown());
    const inputs = {
      'session-start': { session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: base },
      'subagent-start': { session_id: 's', agent_id: 'a', agent_type: 'hunter-finder', hook_event_name: 'SubagentStart', cwd: base },
      compact: { session_id: 's', agent_id: 'a', hook_event_name: 'PreCompact', trigger: 'auto', cwd: base },
      'prompt-submit': { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: 'Never touch prod.', cwd: base },
      'pre-read': { session_id: 's', agent_id: 'a', agent_type: 'hunter-finder', cwd: path.join(base, 'ws'), tool_name: 'Read', tool_input: { file_path: doc } },
      'pre-agent': { session_id: 's', cwd: base, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'Follow agents/hunter-finder.md' } },
      'post-bash': { session_id: 's', agent_id: 'a', agent_type: 'hunter-finder', cwd: base, tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: { stdout: OUTPUT, stderr: '' } },
    };
    for (const [name, input] of Object.entries(inputs)) {
      for (const [label, data, stdin] of [['data folder is a file', asFile, JSON.stringify(input)], ['unreadable config.json', unreadable, JSON.stringify(input)], ['broken config.json', broken, JSON.stringify(input)], ['garbage stdin', broken, '\u0000{{not json']]) {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), name], { input: stdin, encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data }), timeout: 20000 });
        assert.equal(r.status, 0, `${name} / ${label}: exit 0 (${r.stderr})`);
        if (name === 'compact') assert.equal(r.stdout, '', `${name} / ${label}: PreCompact prints nothing`);
        else {
          const out = JSON.parse(r.stdout);
          assert.ok(Object.keys(out).length === 0 || (out.hookSpecificOutput && out.hookSpecificOutput.hookEventName) || typeof out.compactInstructions === 'string', `${name} / ${label}: {} or a well-formed answer`);
        }
      }
    }
  } finally {
    try {
      fs.chmodSync(path.join(base, 'locked', 'config.json'), 0o600);
    } catch (e) {
      // already gone
    }
    rm(base);
  }
});

test('F6: session-start with an unreadable or broken config.json exits 0 with {} and logs an error event naming the file', () => {
  const base = tmpDir('ms-chaos-');
  try {
    const cases = [];
    const locked = path.join(base, 'locked');
    write(path.join(locked, 'config.json'), '{"disabled":true}');
    fs.chmodSync(path.join(locked, 'config.json'), 0o000);
    cases.push(['unreadable', locked, /^config\.json: cannot be read \(EACCES\); ignored$/]);
    const broken = path.join(base, 'broken');
    write(path.join(broken, 'config.json'), '{broken');
    cases.push(['broken', broken, /config\.json: .*; ignored/]);
    const fine = path.join(base, 'fine');
    write(path.join(fine, 'config.json'), '{}');
    cases.push(['readable', fine, null]);
    for (const [label, data, want] of cases) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'session-start'], { input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: base }), encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data }), timeout: 20000 });
      assert.equal(r.status, 0, label);
      const errors = readEvents(data).filter((e) => e.component === 'error');
      if (want) {
        // B2: the user's config is unknown, so no rules text goes out either (rules-blocked).
        assert.equal(r.stdout, '{}', label);
        assert.deepEqual(errors.map((e) => e.action), ['config', 'rules-blocked'], `${label}: the config error, then the rules held back`);
        assert.match(errors[0].message, want);
      } else {
        assert.equal(JSON.parse(r.stdout).hookSpecificOutput.hookEventName, 'SessionStart', `${label}: the main session's rules text`);
        assert.deepEqual(errors, [], `${label}: no error`);
      }
    }
  } finally {
    try {
      fs.chmodSync(path.join(base, 'locked', 'config.json'), 0o600);
    } catch (e) {
      // gone
    }
    rm(base);
  }
});
