import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import { DEFAULTS, HUNTER_ON } from './helpers.mjs';

const P = (p) => String(p).replace(/\\/g, '/');

function fake({ root = '/plugin', env = {}, files = {}, dirs = {}, agents = [], fsFails = false, envThrows = false, listThrows = false, writeThrows = null, rows = {}, rowsThrow = false } = {}) {
  const store = { [P(`${root}/config/defaults.json`)]: JSON.stringify(DEFAULTS) };
  for (const [k, v] of Object.entries(files)) store[P(k)] = v;
  dirs = Object.fromEntries(Object.entries(dirs).map(([k, v]) => [P(k), v]));
  const written = {};
  const calls = { list: 0 };
  const $ = {
    plugin: { name: 'usage-saver', root },
    env: {
      get: (n) => {
        if (envThrows) throw new Error('env refused');
        return Promise.resolve(env[n]);
      },
    },
    fs: {
      read: async (p) => {
        if (fsFails) throw new Error('fs refused');
        const k = P(p);
        if (k in written) return written[k];
        if (k in store) return store[k];
        throw new Error('ENOENT ' + k);
      },
      write: async (p, t) => {
        if (writeThrows && writeThrows.test(P(p))) throw new Error('write refused');
        written[P(p)] = t;
      },
      list: async (p) => {
        const k = P(p);
        if (!(k in dirs)) throw new Error('ENOENT ' + k);
        return dirs[k];
      },
    },
    agent: {
      list: async () => {
        calls.list += 1;
        if (listThrows) throw new Error('list refused');
        return agents;
      },
    },
    session: {
      id: async () => 'sess-1',
      // An agent's own rows: none answered yet unless the test says so.
      messages: async ({ agentId, last } = {}) => {
        if (rowsThrow) throw new Error('messages refused');
        const r = rows[agentId] || [{ role: 'user', text: 'p', toolUses: [] }];
        return last ? r.slice(-last) : r;
      },
    },
  };
  return { $, written, calls };
}

function capture() {
  const hooks = {};
  const catches = {};
  mod.register((event, hook) => {
    hooks[event] = hook;
    return { catch: (fn) => (catches[event] = fn) };
  });
  return { hooks, catches };
}

async function runStep(hooks, $, e, tools = []) {
  const sent = [];
  const next = async function* (x) {
    sent.push(x);
    yield { kind: 'engine', ref: 1 };
    return {
      turnId: x.turnId,
      index: x.index,
      answer: '',
      toolUses: tools.map((name) => ({ name, input: {} })),
      stopReason: tools.length ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 1, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, model: x.model },
    };
  };
  const gen = hooks['turn.step']($, (Object.isFrozen(e) ? e : Object.freeze({ ...e })), next);
  const chunks = [];
  let res;
  for (;;) {
    const r = await gen.next();
    if (r.done) {
      res = r.value;
      break;
    }
    chunks.push(r.value);
  }
  return { sent: sent[0], result: res, chunks };
}

async function spawn(hooks, $, subagentType, agentId, extra = {}, model = 'claude-mythos-5-2') {
  return hooks['agent.spawn']($, { tool_use_id: `toolu_${agentId}`, subagentType, prompt: 'p', description: 'd', ...extra }, async () => ({ model, agentId, ...(extra.isTeammate ? { teammateId: `${extra.name}@team` } : {}) }));
}

function modLog(written) {
  const keys = Object.keys(written).filter((k) => /events-mod-.*\.jsonl$/.test(k));
  return keys.flatMap((k) => written[k].split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}
const effortLog = (written) => modLog(written).filter((x) => x.component === 'effort');

const step = (index, over = {}) => ({ turnId: 't1', index, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 3 + index, agentId: 'a1', ...over });

beforeEach(() => mod.resetForTest(() => 1_000_000));

test('register adds agent.spawn and turn.step, with no catch handler that could re-run a spawn', () => {
  const { hooks, catches } = capture();
  assert.equal(typeof hooks['agent.spawn'], 'function');
  assert.equal(typeof hooks['turn.step'], 'function');
  assert.equal(catches['agent.spawn'], undefined);
  assert.deepEqual(Object.keys(catches), []);
});

test('profile off: requests go out unchanged; no effort events; the spawn is still recorded for the hooks', async () => {
  const { hooks } = capture();
  const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'off', USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } });
  await spawn(hooks, $, 'hunter-finder', 'a1');
  const r0 = await runStep(hooks, $, step(0), ['Read']);
  const r1 = await runStep(hooks, $, step(1), ['Read']);
  assert.equal(r0.sent.effort, 'xhigh');
  assert.equal(r1.sent.effort, 'xhigh');
  assert.deepEqual(r1.chunks, [{ kind: 'engine', ref: 1 }]);
  assert.equal(effortLog(written).length, 0);
  const rec = JSON.parse(written['/data/state/sess-1/agents/a1.json']);
  // B2: the record also carries the agent's kind and its parent's effort at the spawn (no request ran yet: null).
  assert.deepEqual({ ...rec, at: 'x' }, { session: 'sess-1', agentId: 'a1', subagentType: 'hunter-finder', name: null, model: 'claude-mythos-5-2', modelSource: 'resolved', isTeammate: false, teammateId: null, resume: false, background: false, kind: 'subagent-oneshot', effort: null, hunter: true, at: 'x' });
  assert.deepEqual(Object.keys(JSON.parse(written['/data/state/sess-1/pending/hunter-finder/toolu_a1.json'])), ['resolved', 'at'], 'the pending record is marked resolved once the spawn resolved');
  assert.deepEqual(modLog(written).map((x) => `${x.component}:${x.action}:${x.targetedBy}`), ['agent:pre-spawn:undefined', 'agent:spawn:type']);
});

test('data dir is found through plugin-root.json under <config>/plugins/data (POSIX)', async () => {
  const { hooks } = capture();
  const base = '/hm/u/.claude/plugins/data';
  const { $, written } = fake({
    env: { HOME: '/hm/u' },
    dirs: { [base]: [{ name: 'other', kind: 'dir' }, { name: 'usage-saver-old', kind: 'dir' }, { name: 'usage-saver', kind: 'dir' }, { name: 'usage-saver-x.txt', kind: 'file' }] },
    files: {
      [`${base}/usage-saver-old/plugin-root.json`]: JSON.stringify({ root: '/elsewhere' }),
      [`${base}/usage-saver/plugin-root.json`]: JSON.stringify({ root: '/plugin/' }),
    },
  });
  await spawn(hooks, $, 'hunter-finder', 'a1');
  await runStep(hooks, $, step(0));
  assert.ok(Object.keys(written).some((k) => k.startsWith(`${base}/usage-saver/events-mod-`)));
});

test('data dir discovery prefers the folder written for this session when two ids share a root', async () => {
  const { hooks } = capture();
  const base = '/hm/u/.claude/plugins/data';
  const { $, written } = fake({
    env: { HOME: '/hm/u' },
    dirs: { [base]: [{ name: 'usage-saver-inline', kind: 'dir' }, { name: 'usage-saver-usage-saver', kind: 'dir' }] },
    files: {
      [`${base}/usage-saver-inline/plugin-root.json`]: JSON.stringify({ root: '/x', roots: ['/plugin'], session: 'sess-1', updated: 1 }),
      [`${base}/usage-saver-usage-saver/plugin-root.json`]: JSON.stringify({ root: '/plugin', session: 'other', updated: 99 }),
      [`${base}/usage-saver-usage-saver/config.json`]: JSON.stringify({ effort: { profile: 'off' } }),
    },
  });
  await spawn(hooks, $, 'hunter-finder', 'a1');
  await runStep(hooks, $, step(0));
  assert.ok(Object.keys(written).some((k) => k.endsWith('/usage-saver-inline/state/sess-1/agents/a1.json')), 'the folder written for this session is the data folder');
  assert.ok(!Object.keys(written).some((k) => k.includes('/usage-saver-usage-saver/state/')));
});

test('data dir discovery on Windows compares roots case-insensitively with either slash', async () => {
  const { hooks } = capture();
  const base = 'C:\\Users\\A\\.claude/plugins/data';
  const { $, written } = fake({
    root: 'C:\\Users\\A\\my-project\\plugin\\usage-saver',
    env: { USERPROFILE: 'C:\\Users\\A' },
    dirs: { [base]: [{ name: 'usage-saver-inline', kind: 'dir' }] },
    files: {
      [`${base}/usage-saver-inline/plugin-root.json`]: JSON.stringify({ root: 'c:/users/a/my-project/plugin/usage-saver' }),
    },
  });
  await spawn(hooks, $, 'hunter-finder', 'a1');
  await runStep(hooks, $, step(0));
  assert.ok(Object.keys(written).some((k) => k.endsWith('/usage-saver-inline/state/sess-1/agents/a1.json')), 'the folder whose root matches is the data folder');
});

// The control (no failure) shows the same request is passed on by identity; the failing run must not throw or change it.
test('fail open: fs, env and agent.list failures leave the request unchanged (with controls)', async () => {
  const noModelRoute = JSON.stringify({ targetModelRegex: '' });
  const cases = [
    { name: 'fs.read fails', fail: { fsFails: true }, viaSpawn: true },
    { name: 'env.get throws', fail: { envThrows: true }, viaSpawn: true },
    // The turn.step request path never calls $.agent.list (the control run counted 0 calls), so this case also drives
    // mod.resolveAgent, the one caller, and checks the failed list gives null, not a throw.
    { name: 'agent.list throws', fail: { listThrows: true }, viaSpawn: false, viaList: true, env: { USAGE_SAVER_CONFIG: noModelRoute } },
  ];
  for (const c of cases) {
    for (const failing of [false, true]) {
      const st = mod.resetForTest(() => 1_000_000);
      const { hooks } = capture();
      const { $, written, calls } = fake({
        env: { USAGE_SAVER_DATA_DIR: '/data', ...(c.env || {}) },
        agents: [{ id: 'a1', type: 'hunter-finder' }],
        ...(failing ? c.fail : {}),
      });
      if (c.viaSpawn) await spawn(hooks, $, 'hunter-finder', 'a1');
      const e0 = Object.freeze(step(0));
      const e1 = Object.freeze(step(1));
      const r0 = await runStep(hooks, $, e0, ['Read']);
      const r1 = await runStep(hooks, $, e1, ['Read']);
      const label = `${c.name} / ${failing ? 'failing' : 'control'}`;
      assert.equal(r0.sent, e0, `${label}: the request goes out as the same object`);
      assert.equal(r1.sent, e1, label);
      assert.equal(r1.result.toolUses[0].name, 'Read', label);
      if (c.viaList) {
        const a = await mod.resolveAgent($, st, 'a1', 1_000_000);
        assert.ok(calls.list > 0, `${label}: $.agent.list was called, so the failure is reached`);
        assert.equal(a === null, failing, `${label}: the control resolves the agent, the failing list gives null`);
      }
      if (c.viaSpawn) assert.equal('/data/state/sess-1/agents/a1.json' in written, !failing, `${label}: the control reaches the agent record, the failing run does not`);
    }
  }
});

test('fail open: a spawn record that cannot be written leaves the spawn result as it is and logs an error', async () => {
  const { hooks } = capture();
  const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' }, writeThrows: /\/state\// });
  const r = await spawn(hooks, $, 'teammate', 'tm1', { name: 'mythos-A', isTeammate: true });
  assert.deepEqual(r, { model: 'claude-mythos-5-2', agentId: 'tm1', teammateId: 'mythos-A@team' });
  assert.deepEqual(modLog(written).map((x) => `${x.component}:${x.action}`), ['error:agent.spawn.pending', 'error:agent.spawn']);
});

test('USAGE_SAVER_DISABLE=1: no spawn record, no effort change', async () => {
  const { hooks } = capture();
  const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', USAGE_SAVER_PROFILE: 'lean', USAGE_SAVER_DISABLE: '1' } });
  await spawn(hooks, $, 'hunter-finder', 'a1');
  assert.equal((await runStep(hooks, $, step(0))).sent.effort, 'xhigh');
  assert.deepEqual(Object.keys(written), []);
});

test('agent.spawn passes the engine result through once, also when it carries no agentId or a deny', async () => {
  const { hooks } = capture();
  const { $ } = fake();
  const denied = await hooks['agent.spawn']($, { subagentType: 'x' }, async () => ({ deny: 'no' }));
  assert.deepEqual(denied, { deny: 'no' });
  let calls = 0;
  const started = await hooks['agent.spawn']($, { subagentType: 'x' }, async () => (calls++, { model: 'm', agentId: 'z' }));
  assert.deepEqual(started, { model: 'm', agentId: 'z' });
  assert.equal(calls, 1, 'next runs exactly once');
  await assert.rejects(hooks['agent.spawn']($, { subagentType: 'x' }, async () => { throw new Error('engine failed'); }), /engine failed/, 'a failing next is not retried');
});

test('config is cached for a few seconds, then re-read; a switch to disabled applies to agents that spawn after it', async () => {
  let now = 1_000_000;
  mod.resetForTest(() => now);
  const { hooks } = capture();
  const env = { USAGE_SAVER_DATA_DIR: '/data' };
  const { $, written } = fake({ env });
  await spawn(hooks, $, 'hunter-finder', 'a1');
  assert.equal((await runStep(hooks, $, step(0))).sent.effort, 'xhigh');
  env.USAGE_SAVER_DISABLE = '1';
  now += 1000;
  await spawn(hooks, $, 'hunter-finder', 'a2');
  assert.ok('/data/state/sess-1/agents/a2.json' in written, 'still cached: a2 is recorded');
  now += 10000;
  await spawn(hooks, $, 'hunter-finder', 'a3');
  assert.ok(!('/data/state/sess-1/agents/a3.json' in written), 'the config was read again: disabled, a3 is not recorded');
  assert.equal((await runStep(hooks, $, step(0, { agentId: 'a3' }))).sent.effort, 'xhigh');
});

test('agent.spawn writes a pending record per spawn BEFORE next, keyed by the hook agent_type, and marks it resolved after', async () => {
  const { hooks } = capture();
  const { $, written } = fake({
    env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' },
    files: { '/hm/u/.claude/agents/hunter-finder.md': '---\nname: hunter-finder\nmodel: claude-mythos-5-2\neffort: xhigh\n---\nbody' },
  });
  const file = '/data/state/sess-1/pending/mythos-A/toolu_9.json';
  let seenAtNext = null;
  const r = await hooks['agent.spawn']($, { tool_use_id: 'toolu_9', subagentType: 'hunter-finder', name: 'mythos-A', isTeammate: true, prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5' }, async () => {
    seenAtNext = written[file] || null;
    return { model: 'claude-mythos-5-2', agentId: 'amythos-A-1', teammateId: 'mythos-A@team' };
  });
  assert.equal(r.agentId, 'amythos-A-1');
  assert.ok(seenAtNext, 'the pending record exists when next runs');
  const p = JSON.parse(seenAtNext);
  assert.deepEqual([p.subagentType, p.name, p.isTeammate, p.model, p.modelSource], ['hunter-finder', 'mythos-A', true, 'claude-mythos-5-2', 'definition']);
  assert.equal(JSON.parse(written[file]).resolved, 'amythos-A-1');
  assert.equal(JSON.parse(written['/data/state/sess-1/agents/amythos-A-1.json']).modelSource, 'resolved');
  assert.equal(modLog(written).find((x) => x.action === 'pre-spawn').spawnId, 'toolu_9');
});

test('pending records: parallel spawns of one key get one file each; a resume writes none', async () => {
  const { hooks } = capture();
  const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' } });
  const gate = [];
  const slow = (agentId, model) => () => new Promise((res) => gate.push(() => res({ model, agentId })));
  const a = hooks['agent.spawn']($, { tool_use_id: 'toolu_A', subagentType: 'general-purpose', prompt: 'p', description: 'd', model: 'opus', parentModel: 'claude-mythos-5-2' }, slow('g1', 'claude-opus-5-5'));
  const b = hooks['agent.spawn']($, { tool_use_id: 'toolu_B', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-mythos-5-2' }, slow('g2', 'claude-mythos-5-2'));
  await new Promise((r) => setTimeout(r, 20));
  const pa = JSON.parse(written['/data/state/sess-1/pending/general-purpose/toolu_A.json']);
  const pb = JSON.parse(written['/data/state/sess-1/pending/general-purpose/toolu_B.json']);
  assert.deepEqual([pa.model, pa.modelSource, pb.model, pb.modelSource], ['opus', 'call', 'claude-mythos-5-2', 'parent']);
  gate.forEach((g) => g());
  await Promise.all([a, b]);
  await hooks['agent.spawn']($, { tool_use_id: 'toolu_R', subagentType: 'Plan', prompt: '', description: 'd', resume: { agentId: 'p1' } }, async () => ({ model: 'm', agentId: 'p1' }));
  assert.ok(!Object.keys(written).some((k) => k.includes('/pending/Plan/')));
  assert.equal(JSON.parse(written['/data/state/sess-1/agents/p1.json']).resume, true);
});

test('pending model guess: a built-in or plugin type with no readable definition is parent-unverified', async () => {
  const { hooks } = capture();
  const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' } });
  const sp = (tool_use_id, subagentType, provider) => hooks['agent.spawn']($, { tool_use_id, subagentType, provider, prompt: 'p', description: 'd', parentModel: 'claude-mythos-5-2' }, async () => ({ model: 'x', agentId: tool_use_id }));
  await sp('t1', 'statusline-setup', { plugin: 'engine', tier: 'core' });
  await sp('t2', 'my-plugin:reviewer', { plugin: 'my-plugin', tier: 'user' });
  await sp('t3', 'Explore', { plugin: 'engine', tier: 'core' });
  const src = modLog(written).filter((x) => x.action === 'pre-spawn').map((x) => `${x.key}:${x.modelSource}`);
  assert.deepEqual(src, ['statusline-setup:parent-unverified', 'my-plugin:reviewer:parent-unverified', 'Explore:parent']);
});

test('review F6: an agent the mod never saw spawn is resolved through $.agent.list (type, name, teammate group, model); a miss is remembered for a while', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { $ } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' }, agents: [{ id: 'a9', type: 'hunter-finder', name: 'm1', model: 'claude-mythos-5-2' }, { id: 't2', type: 'general-purpose', teammateId: 'x' }] });
  assert.equal(st.agents.has('a9'), false, 'no spawn was seen');
  const a = await mod.resolveAgent($, st, 'a9', 1_000_000);
  assert.deepEqual([a.type, a.name, a.model, a.group], ['hunter-finder', 'm1', 'claude-mythos-5-2', 'subagent']);
  assert.deepEqual(a.names, ['hunter-finder', 'm1']);
  assert.equal(st.agents.get('t2').group, 'teammate', 'the whole list is learned in one call');
  assert.equal(await mod.resolveAgent($, st, 'zz', 1_000_000), null, 'an id the engine does not list');
  assert.equal(st.agentMissAt.get('zz'), 1_000_000, 'the miss is remembered');
});

test('review F9: an agent request keeps the config fresh (re-read after the 5 s lifetime, not inside it)', async () => {
  let now = 1_000_000;
  mod.resetForTest(() => now);
  const { hooks } = capture();
  const { $ } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' }, files: { '/data/config.json': '{"version":2}' } });
  let reads = 0;
  const read = $.fs.read;
  $.fs.read = async (p) => {
    if (P(p) === '/data/config.json') reads += 1;
    return read(p);
  };
  await runStep(hooks, $, step(0));
  assert.equal(reads, 1, 'the first agent request reads it');
  now += 1000;
  await runStep(hooks, $, step(1));
  assert.equal(reads, 1, 'inside the lifetime: no second read');
  now += 5000;
  await runStep(hooks, $, step(2));
  assert.equal(reads, 2, 'after the lifetime: read again');
});
