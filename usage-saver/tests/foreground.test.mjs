// 0.4.0 items 3 and 4: the foreground rewrites. lib/foreground.mjs (pure) and the mod's use of it: the response
// stream is watched with every chunk passed by identity; an Agent call is rewritten only when its response holds two
// or more Agent calls and the call starts an unnamed subagent the model left without `run_in_background`; a
// subagent's background Bash only at a 1h cache TTL and never for a long-running command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as fg from '../lib/foreground.mjs';
import { fake, capture, runStart, runSpawn, runStep, runTool, withOrigin, modLines } from './mod-fake.mjs';

const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const agentCall = (id, extra = {}) => Object.freeze({ tool: 'Agent', tool_use_id: id, prompt: `task ${id}`, description: 'd', subagent_type: 'general-purpose', ...extra });
const okSpawn = (x) => ({ ref: 1, text: `done ${x.tool_use_id}` });

// ---------------------------------------------------------------- lib/foreground.mjs

test('fanOutCandidate: only an Agent call of an unnamed subagent with no run_in_background key; every other case names its reason', () => {
  assert.deepEqual(fg.fanOutCandidate(agentCall('a')), { ok: true, reason: null });
  const cases = [
    [{ tool: 'Task', tool_use_id: 'a' }, 'not-agent'],
    [{ tool: 'Bash', command: 'ls' }, 'not-agent'],
    [null, 'not-agent'],
    [agentCall('a', { run_in_background: false }), 'model-chose'],
    [agentCall('a', { run_in_background: true }), 'model-chose'],
    [agentCall('a', { run_in_background: undefined }), 'model-chose'],
    [agentCall('a', { name: 'w1' }), 'named'],
    [agentCall('a', { team_name: 't' }), 'teammate'],
    [agentCall('a', { resume: 'agent-1' }), 'resume'],
    [agentCall('a', { isolation: 'remote' }), 'remote'],
  ];
  for (const [e, reason] of cases) assert.deepEqual(fg.fanOutCandidate(e), { ok: false, reason }, JSON.stringify(e));
  // Empty name / team / resume values are no name.
  assert.equal(fg.fanOutCandidate(agentCall('a', { name: ' ', team_name: '', resume: '' })).ok, true);
  assert.equal(fg.fanOutCandidate(agentCall('a', { isolation: 'worktree' })).ok, true);
});

test('fanOutDecision: two or more Agent calls rewrite; one, a timeout or an open response does not', () => {
  assert.deepEqual(fg.fanOutDecision({ agents: 2, done: false, timedOut: false }), { rewrite: true, reason: 'fan-out' });
  assert.deepEqual(fg.fanOutDecision({ agents: 8, done: true, timedOut: false }), { rewrite: true, reason: 'fan-out' });
  assert.deepEqual(fg.fanOutDecision({ agents: 1, done: true, timedOut: false }), { rewrite: false, reason: 'single-agent' });
  assert.deepEqual(fg.fanOutDecision({ agents: 1, done: false, timedOut: true }), { rewrite: false, reason: 'wait-timeout' });
  assert.deepEqual(fg.fanOutDecision({ agents: 1, done: false, timedOut: false }), { rewrite: false, reason: 'unknown' });
  assert.deepEqual(fg.fanOutDecision({ agents: '3', done: true }), { rewrite: false, reason: 'single-agent' });
});

test('agentBashCandidate: a subagent (not a teammate, not main) at 1h, a background command that ends by itself', () => {
  const b = (command, extra = {}) => ({ tool: 'Bash', command, run_in_background: true, agentId: 'a1', ...extra });
  const one = { kind: 'subagent-oneshot', ttl: '1h' };
  assert.deepEqual(fg.agentBashCandidate(b('npm test'), one), { ok: true, reason: null });
  for (const kind of ['subagent-resumed', 'subagent-background']) assert.equal(fg.agentBashCandidate(b('make'), { kind, ttl: '1h' }).ok, true, kind);
  const cases = [
    [b('ls', { tool: 'Read' }), one, 'not-bash'],
    [b('ls', { run_in_background: false }), one, 'not-background'],
    [b('ls', { run_in_background: 'true' }), one, 'not-background'],
    [b('ls', { agentId: '' }), one, 'main'],
    [b('ls', { agentId: undefined }), one, 'main'],
    [b('ls'), { kind: 'teammate', ttl: '1h' }, 'teammate'],
    [b('ls'), { kind: 'main-interactive', ttl: '1h' }, 'kind-unknown'],
    [b('ls'), { kind: undefined, ttl: '1h' }, 'kind-unknown'],
    [b('ls'), { kind: 'subagent-oneshot', ttl: '5m' }, 'ttl-5m'],
    [b('ls'), { kind: 'subagent-oneshot', ttl: null }, 'ttl-unknown'],
    [b('  '), one, 'no-command'],
    [b('x'.repeat(20001)), one, 'long-command'],
  ];
  for (const [e, ctx, reason] of cases) assert.deepEqual(fg.agentBashCandidate(e, ctx), { ok: false, reason }, `${reason}: ${JSON.stringify(e).slice(0, 80)}`);
  // Commands that run until stopped stay in the background.
  for (const cmd of ['sleep 30 && ls', 'tail -f log.txt', 'tail --follow=name x', 'watch -n1 ls', 'jest --watch', 'nohup ./run.sh', './srv & ', 'python -m http.server 8000', 'npx serve dist', 'uvicorn app:app', 'npm run dev', 'yarn start', 'pnpm watch', 'docker compose up', 'docker logs -f c', 'kubectl port-forward svc/x 80', 'journalctl -u x -f', 'while true; do date; done', 'inotifywait -m .', 'vite', 'flask run']) {
    assert.deepEqual(fg.agentBashCandidate(b(cmd), one), { ok: false, reason: 'long-runner' }, cmd);
  }
  // Review O-F2: dev servers, one case per pattern.
  for (const cmd of ['./bin/server --port 80', 'python manage.py runserver 0.0.0.0:8000', 'cargo run --bin api', 'go run ./cmd/web', 'dotnet run --project Api', 'java -jar target/app.jar', 'php -S localhost:8000', 'node server.js', 'ruby server.rb', 'redis-server', 'json-server db.json']) {
    assert.deepEqual(fg.agentBashCandidate(b(cmd), one), { ok: false, reason: 'long-runner' }, cmd);
  }
  // Final fix 8: expo and streamlit; a generic entry script only with a server-ish word.
  for (const cmd of ['npx expo start', 'npx expo start --tunnel', 'streamlit run app.py', 'python3 app.py --port 8000', 'node index.js --host 0.0.0.0', 'deno run -A main.ts listen', 'PORT=3000 node index.js', 'cd api && PORT=8080 python3 main.py']) {
    assert.deepEqual(fg.agentBashCandidate(b(cmd), one), { ok: false, reason: 'long-runner' }, cmd);
  }
  for (const cmd of ['python3 main.py', 'node index.js', 'deno run -A main.ts', 'bun index.ts', 'python3 app.py', 'python3 main.py --input data.csv', 'node index.js > out.txt', 'npx expo export']) {
    assert.deepEqual(fg.agentBashCandidate(b(cmd), one), { ok: true, reason: null }, cmd);
  }
  for (const cmd of ['npm test', 'cargo build --release', 'pytest -q', 'make -j8', 'node build.mjs', 'grep -rn sleep src/', 'docker build .', 'go test ./...', 'python3 tools/check.py', 'node scripts/lint.mjs', 'java -version']) {
    // `grep -rn sleep` names the word: refused (the regex errs on the background side, never the foreground).
    const r = fg.agentBashCandidate(b(cmd), one);
    if (cmd.includes('sleep')) assert.equal(r.reason, 'long-runner', cmd);
    else assert.equal(r.ok, true, cmd);
  }
});

test('the rewritten calls: Agent adds run_in_background false only; Bash adds it with the 600 s foreground maximum; the input is never changed', () => {
  const a = agentCall('a', { model: 'sonnet', isolation: 'worktree' });
  const ra = fg.foregroundAgent(a);
  assert.deepEqual(ra, { ...a, run_in_background: false });
  assert.notEqual(ra, a);
  for (const k of Object.keys(a)) assert.equal(ra[k], a[k], k);
  const b = Object.freeze({ tool: 'Bash', command: 'npm test', run_in_background: true, timeout: 120000, description: 'tests', agentId: 'a1' });
  const rb = fg.foregroundBash(b);
  assert.deepEqual(rb, { ...b, run_in_background: false, timeout: 600000 });
  assert.equal(fg.BASH_FOREGROUND_MAX_MS, 600000);
  assert.equal(b.run_in_background, true, 'frozen input untouched');
  assert.deepEqual(fg.AGENT_TOOLS, ['Agent']);
  assert.ok(Object.isFrozen(fg.AGENT_TOOLS));
});

test('review R-F4 / O-F6: went-background verdicts come from the tool\'s own result record, never from free output', () => {
  const launched = { text: 'Async agent launched successfully.', result: { status: 'async_launched', agentId: 'a9', description: 'd' } };
  assert.equal(fg.agentWentBackground(agentCall('a'), launched), 'yes');
  assert.equal(fg.agentWentBackground(agentCall('a', { subagent_type: 'Explore' }), launched), 'yes');
  assert.equal(fg.agentWentBackground(agentCall('a', { subagent_type: undefined }), launched), 'yes', 'no type: general-purpose');
  // A type of its own may force the background in its definition: cannot tell.
  assert.equal(fg.agentWentBackground(agentCall('a', { subagent_type: 'my-plugin:worker' }), launched), null);
  assert.equal(fg.agentWentBackground(agentCall('a'), { result: { status: 'completed', content: [] } }), 'no');
  // The notice as free text (no record), or a record without a status: cannot tell.
  assert.equal(fg.agentWentBackground(agentCall('a'), { text: 'Async agent launched successfully.' }), null);
  assert.equal(fg.agentWentBackground(agentCall('a'), { result: { text: 'Async agent launched successfully.' } }), null);
  assert.equal(fg.agentWentBackground(agentCall('a'), null), null);
  const rec = (x) => ({ text: 'whatever', result: { stdout: '', stderr: '', interrupted: false, ...x } });
  assert.equal(fg.bashWentBackground(rec({ stdout: 'all tests passed' })), 'no');
  // Free stdout that prints the engine's notice is no background launch.
  assert.equal(fg.bashWentBackground(rec({ stdout: 'Command running in background with ID: b1. Output is being written to: /x' })), 'no');
  assert.equal(fg.bashWentBackground(rec({ backgroundTaskId: 'b7' })), 'yes');
  assert.equal(fg.bashWentBackground(rec({ subagentCapApplied: true })), 'yes', 'the 5m-tier cap applied: the TTL was not 1h');
  for (const why of [{ backgroundedByUser: true }, { backgroundedByTurnAbort: true }, { backgroundedToDeliverMessage: true }, { backgroundedForAgentReport: true }, { timedOutAfterMs: 600000 }]) {
    assert.equal(fg.bashWentBackground(rec({ backgroundTaskId: 'b7', ...why })), null, JSON.stringify(why));
  }
  assert.equal(fg.bashWentBackground({ text: 'Command running in background with ID: b1' }), null, 'text only: cannot tell');
  assert.equal(fg.bashWentBackground(null), null);
});

// ---------------------------------------------------------------- the mod: fan-out (item 3)

// The model's arguments of one call (what the input chunks of its block carry), in two pieces.
const argPieces = (c) => {
  const { tool, tool_use_id: id, ...args } = c;
  void tool;
  void id;
  const json = JSON.stringify(args);
  const k = Math.floor(json.length / 2);
  return [json.slice(0, k), json.slice(k)];
};
const blockOf = (c, index) => [{ kind: 'tool', index, id: c.tool_use_id, name: c.tool }, ...argPieces(c).map((json) => ({ kind: 'input', index, json }))];
// Drives one main-loop response like the engine: chunks stream one by one (a tick apart); each Agent block (its tool
// chunk, then its arguments as input chunks) is followed by its call, which starts at once while the stream goes on
// (as measured on 2.1.332); the response ends with a stop chunk.
async function fanTurn(hooks, $, { calls, extra = [], gapMs = 1, stop = true, agentId = undefined, toolChunkOf = null } = {}) {
  const e = Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, ...(agentId ? { agentId } : {}) });
  const chunks = [{ kind: 'text', text: 'spawning' }];
  calls.forEach((c, i) => chunks.push(...(toolChunkOf ? [toolChunkOf(c, i)] : blockOf(c, i + 1))));
  chunks.push(...extra);
  if (stop) chunks.push({ kind: 'stop', stopReason: 'tool_use', usage: { input_tokens: 5, output_tokens: 50 } });
  const result = { turnId: 't1', index: 0, answer: '', toolUses: [], stopReason: 'tool_use', usage: { input_tokens: 5, output_tokens: 50 } };
  const sent = [];
  const next = async function* (x) {
    sent.push(x);
    for (const c of chunks) {
      await new Promise((r) => setTimeout(r, gapMs));
      yield c;
    }
    return result;
  };
  const g = hooks['turn.step']($, e, next);
  const yielded = [];
  const tools = [];
  for (;;) {
    const r = await g.next();
    if (r.done) {
      assert.equal(r.value, result, 'the result by identity');
      break;
    }
    yielded.push(r.value);
    // (a call starts when its block's last chunk has passed)
    const v = r.value;
    const c = calls.find((x, i) => v && (toolChunkOf ? v.kind === 'tool' && v.id === x.tool_use_id : v.kind === 'input' && v.index === i + 1 && v.json === argPieces(x)[1]));
    if (c) tools.push(runTool(hooks, $, c, okSpawn));
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0], e, 'the request by identity');
  assert.equal(yielded.length, chunks.length);
  yielded.forEach((c, i) => assert.equal(c, chunks[i], `chunk ${i} by identity`));
  return { tools: await Promise.all(tools), e };
}

async function session(opts = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: DATA, model: 'claude-haiku-5-5', ...opts });
  await runStart(hooks, f.$, interactive);
  return { st, hooks, f };
}

test('fan-out: two or more unnamed Agent calls of one response go to the foreground, each only gaining run_in_background false', async () => {
  for (const n of [2, 3, 8]) {
    const s = await session();
    const calls = Array.from({ length: n }, (_, i) => agentCall(`toolu_${n}_${i}`));
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    tools.forEach((t, i) => {
      assert.equal(t.sent.length, 1);
      assert.deepEqual(t.sent[0], { ...calls[i], run_in_background: false }, `${n}: call ${i}`);
      assert.equal(t.returned, t.result, 'the result by identity');
    });
    const ev = modLines(s.st, s.f.written).filter((x) => x.component === 'foreground');
    assert.equal(ev.filter((x) => x.action === 'fan-out').length, n, `${n}: one event per call`);
    assert.ok(ev.every((x) => x.rule === 'standard:v040-levers'), 'named rule');
  }
});

test('fan-out: a single Agent call, a named or explicit or resumed or team call, and a call whose response this load did not see go as the model wrote them (identity)', async () => {
  // One Agent call in the response: the wait ends at the stop chunk; no rewrite.
  {
    const s = await session();
    const c = agentCall('toolu_single');
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls: [c] });
    assert.equal(tools[0].sent[0], c);
    assert.equal(modLines(s.st, s.f.written).filter((x) => x.component === 'foreground').length, 0, 'the common case logs nothing');
  }
  // Three Agent calls, none a candidate.
  {
    const s = await session();
    const calls = [agentCall('toolu_n', { name: 'w1' }), agentCall('toolu_rb', { run_in_background: true }), agentCall('toolu_rf', { run_in_background: false }), agentCall('toolu_r', { resume: 'a77' }), agentCall('toolu_t', { team_name: 'team', name: 'tm' })];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    tools.forEach((t, i) => assert.equal(t.sent[0], calls[i], calls[i].tool_use_id));
  }
  // Mixed: the candidates of a response with three Agent calls are rewritten, the named one is not.
  {
    const s = await session();
    const calls = [agentCall('toolu_m1'), agentCall('toolu_m2', { name: 'keep' }), agentCall('toolu_m3')];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    assert.equal(tools[0].sent[0].run_in_background, false);
    assert.equal(tools[1].sent[0], calls[1]);
    assert.equal(tools[2].sent[0].run_in_background, false);
  }
  // Review O-F3: one candidate and one named call: only candidates count, so no fan-out (the named agent's own call
  // runs as the model wrote it, and so does the one unnamed call).
  {
    const s = await session();
    const calls = [agentCall('toolu_o1'), agentCall('toolu_o2', { name: 'reviewer' })];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    tools.forEach((t, i) => assert.equal(t.sent[0], calls[i], calls[i].tool_use_id));
    const ev = modLines(s.st, s.f.written).filter((x) => x.component === 'foreground');
    assert.equal(ev.filter((x) => x.action === 'fan-out').length, 0);
  }
  // An Agent call with an id no response of this load held (a reload, a nested caller): no `$` call, identity.
  {
    const s = await session();
    const before = { ...s.f.calls };
    const c = agentCall('toolu_unseen');
    const t = await runTool(s.hooks, s.f.$, c, okSpawn);
    assert.equal(t.sent[0], c);
    assert.equal(s.f.calls['clock.after'] || 0, before['clock.after'] || 0, 'no wait');
  }
  // A call the plugin itself made (not the model's): passes as is.
  {
    const s = await session();
    const calls = [agentCall('toolu_p1'), agentCall('toolu_p2')];
    const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
    const g = s.hooks['turn.step'](s.f.$, e, async function* () {
      for (const c of calls) yield { kind: 'tool', index: 1, id: c.tool_use_id, name: 'Agent' };
      yield { kind: 'stop', stopReason: 'tool_use' };
      return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
    });
    for (let r = await g.next(); !r.done; r = await g.next());
    const sent = [];
    await s.hooks['tool.call'](s.f.$, calls[0], withOrigin(async (x) => (sent.push(x), { ok: true }), { plugin: 'other', tier: 'user' }));
    assert.equal(sent[0], calls[0]);
  }
});

test('fan-out: off in profile off, with the knob off, and when the component is switched off; the stream is watched by identity either way', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'no-fan', when: {}, set: { 'foreground.fanOut': false } }] });
  for (const [name, opts] of [
    ['profile off', { env: { ...DATA, USAGE_SAVER_PROFILE: 'off' } }],
    ['disabled', { env: { ...DATA, USAGE_SAVER_DISABLE: '1' } }],
    ['knob off', { files: { '/data/policy.json': overlay } }],
  ]) {
    const s = await session(opts);
    const calls = [agentCall('toolu_a'), agentCall('toolu_b')];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    tools.forEach((t, i) => assert.equal(t.sent[0], calls[i], `${name}: ${i}`));
  }
});

test('fan-out: the first call waits for the response\'s next block; a stream that stalls ends the wait (bounded) and the call goes as asked; review R-F2: a wait-timeout is logged only, never trips the component', async () => {
  const s = await session();
  // The response stalls after one Agent block (no stop chunk, nothing else): the wait ends after FANOUT_WAIT_MS
  // (75 ms at the fake's clock scale) without a chunk.
  const stall = async (id) => {
    const c = agentCall(id);
    const e = Object.freeze({ turnId: `t-${id}`, index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
    let release;
    const gate = new Promise((r) => (release = r));
    const g = s.hooks['turn.step'](s.f.$, e, async function* () {
      for (const ch of blockOf(c, 1)) yield ch;
      await gate;
      yield { kind: 'stop', stopReason: 'tool_use' };
      return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
    });
    for (let i = 0; i < 3; i++) await g.next();
    const t0 = Date.now();
    const t = await runTool(s.hooks, s.f.$, c, okSpawn);
    assert.ok(Date.now() - t0 < 2000, 'bounded');
    assert.equal(t.sent[0], c, 'sent as asked');
    release();
    for (let r = await g.next(); !r.done; r = await g.next());
    return t;
  };
  await stall('toolu_s1');
  await stall('toolu_s2');
  const ev = modLines(s.st, s.f.written).filter((x) => x.component === 'foreground');
  assert.deepEqual(ev.filter((x) => x.action === 'fan-out-skip').map((x) => [x.reason, x.stalled, x.candidates]), [['wait-timeout', true, 1], ['wait-timeout', true, 1]]);
  assert.equal(mod.compOn(s.st, 'foreground', s.st.cfg), true, 'still on');
  // A real fan-out afterwards is rewritten.
  const calls = [agentCall('toolu_after1'), agentCall('toolu_after2')];
  const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
  tools.forEach((t, i) => assert.equal(t.sent[0].run_in_background, false, String(i)));
});

test('review R-F2: while the response keeps streaming (a long second prompt) the first call keeps waiting, up to FANOUT_WAIT_ROUNDS stall periods; then wait-timeout with stalled false', async () => {
  // The second block's arguments arrive in many small pieces over about two stall periods (75 ms each here).
  const longTurn = async (s, pieces, gap) => {
    const c1 = agentCall('toolu_l1');
    const c2 = agentCall('toolu_l2', { prompt: 'p'.repeat(12000) });
    const e = Object.freeze({ turnId: `tl${pieces}`, index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
    const json2 = argPieces(c2).join('');
    const step = Math.ceil(json2.length / pieces);
    let first = null;
    const g = s.hooks['turn.step'](s.f.$, e, async function* () {
      for (const ch of blockOf(c1, 1)) yield ch;
      first = runTool(s.hooks, s.f.$, c1, okSpawn);
      yield { kind: 'tool', index: 2, id: c2.tool_use_id, name: 'Agent' };
      for (let i = 0; i < json2.length; i += step) {
        await new Promise((r) => setTimeout(r, gap));
        yield { kind: 'input', index: 2, json: json2.slice(i, i + step) };
      }
      yield { kind: 'stop', stopReason: 'tool_use' };
      return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
    });
    for (let r = await g.next(); !r.done; r = await g.next());
    return first;
  };
  const s = await session();
  const t = await longTurn(s, 10, 12); // ~120 ms of streaming: past one stall period, chunks all along
  assert.equal(t.sent[0].run_in_background, false, 'rewritten once the second candidate was whole');
  const s2 = await session();
  const t2 = await longTurn(s2, 80, 10); // ~800 ms: past FANOUT_WAIT_ROUNDS periods (300 ms)
  assert.equal(t2.sent[0].run_in_background, undefined, 'sent as asked');
  const ev = modLines(s2.st, s2.f.written).filter((x) => x.component === 'foreground' && x.action === 'fan-out-skip');
  assert.deepEqual(ev.map((x) => [x.reason, x.stalled, x.rounds]), [['wait-timeout', false, fg.FANOUT_WAIT_ROUNDS]], 'an Agent block still streaming: 4 periods');
  assert.equal(mod.compOn(s2.st, 'foreground', s2.st.cfg), true);
});

test('final fix 4: one candidate and a long later block that is no Agent call: the wait ends after FANOUT_WAIT_ROUNDS_ONE periods (2), not 4', async () => {
  const s = await session();
  const c1 = agentCall('toolu_o1');
  const e = Object.freeze({ turnId: 'to1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  let first = null;
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    for (const ch of blockOf(c1, 1)) yield ch;
    first = runTool(s.hooks, s.f.$, c1, okSpawn);
    yield { kind: 'tool', index: 2, id: 'toolu_w2', name: 'Write' };
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 10));
      yield { kind: 'input', index: 2, json: 'x' };
    }
    yield { kind: 'stop', stopReason: 'tool_use' };
    return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
  });
  for (let r = await g.next(); !r.done; r = await g.next());
  const t = await first;
  assert.equal(t.sent[0], c1, 'sent as asked');
  const ev = modLines(s.st, s.f.written).filter((x) => x.component === 'foreground' && x.action === 'fan-out-skip');
  assert.deepEqual(ev.map((x) => [x.reason, x.stalled, x.rounds, x.candidates]), [['wait-timeout', false, fg.FANOUT_WAIT_ROUNDS_ONE, 1]]);
  assert.equal(fg.FANOUT_WAIT_ROUNDS_ONE, 2);
  assert.equal(mod.compOn(s.st, 'foreground', s.st.cfg), true);
});

test('final fix 5: a custom type whose definition sets background: true is no candidate (it neither waits nor is rewritten, nor counts for another call); a custom type without it stays a candidate', async () => {
  const files = {
    '/hm/u/.claude/agents/bgw.md': '---\nname: bgw\ndescription: x\nbackground: true\n---\nbody',
    '/hm/u/.claude/agents/fgw.md': '---\nname: fgw\ndescription: x\n---\nbody',
  };
  // A general-purpose call with one bgw call: one candidate only; both go as written.
  {
    const s = await session({ files });
    const calls = [agentCall('toolu_b1'), agentCall('toolu_b2', { subagent_type: 'bgw' })];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    tools.forEach((t, i) => assert.equal(t.sent[0], calls[i], `call ${i} as written`));
    assert.equal(modLines(s.st, s.f.written).filter((x) => x.component === 'foreground').length, 0, 'no fan-out (a single candidate is not logged)');
  }
  // Two general-purpose calls and a bgw call: the two are rewritten, bgw goes as written.
  {
    const s = await session({ files });
    const calls = [agentCall('toolu_c1'), agentCall('toolu_c2', { subagent_type: 'bgw' }), agentCall('toolu_c3')];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    assert.equal(tools[0].sent[0].run_in_background, false);
    assert.equal(tools[1].sent[0], calls[1]);
    assert.equal(tools[2].sent[0].run_in_background, false);
  }
  // A custom type without background: a candidate like a built-in type (it gets no went-background verdict).
  {
    const s = await session({ files });
    const calls = [agentCall('toolu_d1', { subagent_type: 'fgw' }), agentCall('toolu_d2', { subagent_type: 'fgw' })];
    const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
    tools.forEach((t, i) => assert.deepEqual(t.sent[0], { ...calls[i], run_in_background: false }, String(i)));
  }
});

test('final fix 3: the outer bound of the fan-out plan (the wait plus 5 s) expires: the call goes as asked, the expiry is logged as tool.call.foreground-wait and never counts against the foreground component', async () => {
  const s = await session();
  // The wait's own periods never end (their timers do not fire) and the response stalls: only the outer bound ends it.
  const after = s.f.$.clock.after;
  s.f.$.clock.after = (ms, fn) => (ms === fg.FANOUT_WAIT_MS ? { cancel() {} } : after(ms, fn));
  const c = agentCall('toolu_ob1');
  const e = Object.freeze({ turnId: 't-ob', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  let release;
  const gate = new Promise((r) => (release = r));
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    for (const ch of blockOf(c, 1)) yield ch;
    await gate;
    yield { kind: 'stop', stopReason: 'tool_use' };
    return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
  });
  for (let i = 0; i < 3; i++) await g.next();
  const t = await runTool(s.hooks, s.f.$, c, okSpawn);
  assert.equal(t.sent[0], c, 'sent as asked');
  release();
  for (let r = await g.next(); !r.done; r = await g.next());
  await new Promise((r) => setTimeout(r, 20));
  const errs = modLines(s.st, s.f.written).filter((x) => x.component === 'error');
  assert.deepEqual(errs.map((x) => x.action), ['tool.call.foreground-wait']);
  assert.ok(/67000/.test(errs[0].message), errs[0].message);
  assert.equal([...s.st.failures.keys()].filter((k) => /\|foreground$/.test(k)).length, 0, 'no failure counted');
  assert.equal(mod.compOn(s.st, 'foreground', s.st.cfg), true);
});

test('final fix 5: a definition read that does not answer leaves the call a candidate (bounded)', async () => {
  const s = await session();
  const read = s.f.$.fs.read;
  s.f.$.fs.read = (p) => (/agents\/slow\.md$/.test(String(p)) ? new Promise(() => {}) : read(p));
  const calls = [agentCall('toolu_h1', { subagent_type: 'slow' }), agentCall('toolu_h2', { subagent_type: 'slow' })];
  const { tools } = await fanTurn(s.hooks, s.f.$, { calls });
  tools.forEach((t, i) => assert.deepEqual(t.sent[0], { ...calls[i], run_in_background: false }, String(i)));
});

test('review R-F5: a stream whose next() answers a plain value (no promise) passes through the tap unchanged', async () => {
  const s = await session();
  const e = Object.freeze({ turnId: 'tp', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  const chunks = [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }];
  const result = { stopReason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
  let i = 0;
  const g = s.hooks['turn.step'](s.f.$, e, () => ({
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: result }),
  }));
  const got = [];
  let r;
  for (r = await g.next(); !r.done; r = await g.next()) got.push(r.value);
  assert.deepEqual(got, chunks);
  got.forEach((c, k) => assert.equal(c, chunks[k]));
  assert.equal(r.value, result);
});

test('fan-out: an error thrown by the stream passes unchanged and ends any wait; a stream closed early is closed beneath', async () => {
  const s = await session();
  const e = Object.freeze({ turnId: 'tx', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  const boom = new Error('overloaded');
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    yield { kind: 'tool', index: 1, id: 'toolu_x1', name: 'Agent' };
    throw boom;
  });
  await g.next();
  const pending = runTool(s.hooks, s.f.$, agentCall('toolu_x1'), okSpawn);
  await assert.rejects(g.next(), (err) => err === boom);
  const t = await pending;
  assert.equal(t.sent[0].run_in_background, undefined, 'the response ended with one Agent call');
  // return() on the hook's generator reaches the engine's.
  let closed = false;
  const g2 = s.hooks['turn.step'](s.f.$, Object.freeze({ ...e, turnId: 'ty' }), async function* () {
    try {
      yield { kind: 'text', text: 'a' };
      yield { kind: 'text', text: 'b' };
    } finally {
      closed = true;
    }
    return { stopReason: 'end_turn' };
  });
  await g2.next();
  await g2.return(undefined);
  assert.equal(closed, true);
});

test('fan-out verify-on-first-use: a spawn of a rewritten call that starts in the foreground passes the foreground canary', async () => {
  const s = await session();
  const calls = [agentCall('toolu_c1'), agentCall('toolu_c2')];
  const e = Object.freeze({ turnId: 'tc', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    for (const [i, c] of calls.entries()) for (const ch of blockOf(c, i + 1)) yield ch;
    yield { kind: 'stop', stopReason: 'tool_use' };
    return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
  });
  for (let r = await g.next(); !r.done; r = await g.next());
  // The engine's Agent tool runs the spawn hook inside the call.
  const answer = (x) => ({ ref: 1, text: 'ok', spawned: x });
  const t = await s.hooks['tool.call'](s.f.$, calls[0], withOrigin(async (x) => {
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: x.tool_use_id, subagentType: 'general-purpose', prompt: x.prompt, description: 'd', parentModel: 'claude-haiku-5-5', background: x.run_in_background !== false ? true : false }), { agentId: 'ac1', model: 'claude-haiku-5-5' });
    return answer(x);
  }));
  assert.equal(t.spawned.run_in_background, false);
  await new Promise((r) => setTimeout(r, 20));
  const can = modLines(s.st, s.f.written).filter((x) => x.component === 'canary' && x.componentId === 'foreground');
  assert.deepEqual(can.map((x) => [x.action, x.check]), [['verified', 'spawn-foreground']]);
});

test('review R-F4: a rewritten Agent call whose result record is a background launch of a built-in type trips foreground (not foreground-bash); a custom type cannot tell', async () => {
  const launched = (x) => ({ ref: 1, text: 'Async agent launched successfully.', result: { status: 'async_launched', agentId: 'z', description: x.description } });
  const run = async (extra) => {
    const s = await session();
    const calls = [agentCall('toolu_g1', extra), agentCall('toolu_g2', extra)];
    const e = Object.freeze({ turnId: 'tg', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
    const g = s.hooks['turn.step'](s.f.$, e, async function* () {
      for (const [i, c] of calls.entries()) for (const ch of blockOf(c, i + 1)) yield ch;
      yield { kind: 'stop', stopReason: 'tool_use' };
      return { stopReason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
    });
    for (let r = await g.next(); !r.done; r = await g.next());
    const t = await runTool(s.hooks, s.f.$, calls[0], launched);
    assert.equal(t.sent[0].run_in_background, false);
    assert.equal(t.returned, t.result);
    await new Promise((r) => setTimeout(r, 20));
    return s;
  };
  const s = await run({});
  assert.deepEqual(modLines(s.st, s.f.written).filter((x) => x.component === 'canary').map((x) => [x.componentId, x.action, x.check]), [['foreground', 'tripped', 'spawn-background']]);
  assert.equal(mod.compOn(s.st, 'foreground', s.st.cfg), false);
  assert.equal(mod.compOn(s.st, 'foreground-bash', s.st.cfg), true, 'the other component stays on');
  const c = await run({ subagent_type: 'my-plugin:worker' });
  assert.equal(modLines(c.st, c.f.written).filter((x) => x.component === 'canary').length, 0, 'a custom type: no verdict');
});

// ---------------------------------------------------------------- the mod: a subagent's Bash (item 4)

const u1h = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 };
const u5m = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 1000, ephemeral_5m_input_tokens: 1000 };

async function withAgent(usage, spawn = {}) {
  const s = await session();
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_sp', subagentType: 'general-purpose', prompt: 'build it', description: 'd', parentModel: 'claude-haiku-5-5', ...spawn }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
  await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 'ta', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, agentId: 'ag1' }), { usage });
  return s;
}
const bash = (command, extra = {}) => Object.freeze({ tool: 'Bash', tool_use_id: 'toolu_b', command, run_in_background: true, description: 'run', agentId: 'ag1', ...extra });
const bashDone = () => ({ ref: 1, text: 'exit 0', result: { stdout: 'exit 0', stderr: '', interrupted: false } });

test('subagent Bash: at a 1h TTL a background command of a subagent runs in the foreground with the 600 s timeout; logged with its rule', async () => {
  const s = await withAgent(u1h);
  const c = bash('npm test', { timeout: 120000 });
  const t = await runTool(s.hooks, s.f.$, c, bashDone);
  assert.deepEqual(t.sent[0], { ...c, run_in_background: false, timeout: 600000 });
  assert.equal(t.returned, t.result);
  const ev = modLines(s.st, s.f.written).filter((x) => x.component === 'foreground');
  assert.deepEqual(ev.map((x) => [x.action, x.timeoutMs, x.rule]), [['agent-bash', 600000, 'standard:v040-levers']]);
});

test('subagent Bash: 5m TTL, a long runner, the main loop, a foreground call, a teammate, the knob off: the call goes as written (identity)', async () => {
  {
    const s = await withAgent(u5m);
    const c = bash('npm test');
    assert.equal((await runTool(s.hooks, s.f.$, c, bashDone)).sent[0], c, '5m');
    assert.equal(modLines(s.st, s.f.written).find((x) => x.component === 'foreground').reason, 'ttl-5m');
  }
  {
    const s = await withAgent(u1h);
    for (const cmd of ['sleep 300; echo done', 'npm run dev', 'tail -f out.log']) {
      const c = bash(cmd);
      assert.equal((await runTool(s.hooks, s.f.$, c, bashDone)).sent[0], c, cmd);
    }
    const main = bash('npm test', { agentId: undefined });
    assert.equal((await runTool(s.hooks, s.f.$, main, bashDone)).sent[0], main, 'main loop');
    const fgc = bash('npm test', { run_in_background: false });
    assert.equal((await runTool(s.hooks, s.f.$, fgc, bashDone)).sent[0], fgc, 'already foreground');
    const unknown = bash('npm test', { agentId: 'not-in-ledger' });
    assert.equal((await runTool(s.hooks, s.f.$, unknown, bashDone)).sent[0], unknown, 'unknown agent');
  }
  {
    const s = await withAgent(u1h, { isTeammate: true, name: 'tm1' });
    const c = bash('npm test');
    assert.equal((await runTool(s.hooks, s.f.$, c, bashDone)).sent[0], c, 'teammate');
  }
  {
    const overlay = JSON.stringify({ version: 1, rules: [{ id: 'no-bash', when: {}, set: { 'foreground.agentBash': false } }] });
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: DATA, files: { '/data/policy.json': overlay } });
    await runStart(hooks, f.$, interactive);
    await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'toolu_sp', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5' }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
    await runStep(hooks, f.$, Object.freeze({ turnId: 'ta', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, agentId: 'ag1' }), { usage: u1h });
    const c = bash('npm test');
    assert.equal((await runTool(hooks, f.$, c, bashDone)).sent[0], c, 'knob off');
    assert.equal(modLines(st, f.written).filter((x) => x.component === 'foreground').length, 0);
  }
});

test('subagent Bash: a rewritten call whose Bash record says it still went to the background fails the foreground-bash check: that component trips (class B), the fan-out component stays on, and later calls go as written', async () => {
  const s = await withAgent(u1h);
  const bg = () => ({ ref: 1, text: 'Command running in background with ID: b7', result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b7' } });
  const a = await runTool(s.hooks, s.f.$, bash('npm test'), bg);
  assert.equal(a.sent[0].run_in_background, false);
  await new Promise((r) => setTimeout(r, 20));
  const can = modLines(s.st, s.f.written).filter((x) => x.component === 'canary');
  assert.deepEqual(can.map((x) => [x.componentId, x.action, x.check]), [['foreground-bash', 'tripped', 'bash-foreground']]);
  assert.equal(mod.compOn(s.st, 'foreground', s.st.cfg), true, 'fan-out stays on');
  const c = bash('npm test', { tool_use_id: 'toolu_b3' });
  assert.equal((await runTool(s.hooks, s.f.$, c, bashDone)).sent[0], c, 'off after the failed check');
  // A passing check (a foreground record) verifies it on a fresh session.
  const s2 = await withAgent(u1h);
  await runTool(s2.hooks, s2.f.$, bash('npm test'), bashDone);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(modLines(s2.st, s2.f.written).filter((x) => x.component === 'canary' && x.componentId === 'foreground-bash').map((x) => x.action), ['verified']);
  // Free stdout that prints the engine's notice, or a command moved at its 600 s timeout: never a failure.
  const s3 = await withAgent(u1h);
  await runTool(s3.hooks, s3.f.$, bash('npm test'), () => ({ ref: 1, text: 'Command running in background with ID: x', result: { stdout: 'Command running in background with ID: x', stderr: '', interrupted: false } }));
  await runTool(s3.hooks, s3.f.$, bash('npm test', { tool_use_id: 'toolu_b4' }), () => ({ ref: 1, text: 'moved', result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b9', timedOutAfterMs: 600000 } }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(modLines(s3.st, s3.f.written).filter((x) => x.component === 'canary').map((x) => x.action), ['verified']);
  assert.equal(mod.compOn(s3.st, 'foreground-bash', s3.st.cfg), true);
});
