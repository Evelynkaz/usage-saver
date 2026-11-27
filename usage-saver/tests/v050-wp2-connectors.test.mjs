// 0.5.0 WP2 (SPEC-0.5.0 R2.1-R2.4, I8): no connector-specific code; prefix.agentConnectors is `keep` in every
// shipped profile; `drop-unmentioned` stays a valid opt-in (claude.ai connectors only, no alias words).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as diet from '../lib/diet.mjs';
import * as policy from '../lib/policy.mjs';
import * as core from '../lib/core.mjs';
import * as profile from '../scripts/profile.mjs';
import * as mod from '../hooks/mod.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, modLines, withOrigin } from './mod-fake.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const SHIPPED = shippedPolicies();
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

// ---------------------------------------------------------------- mod helpers (as tests/v041.test.mjs)
const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const DOCS_MCP = Object.freeze({ plugin: 'mcp:docs', tier: 'user' });
const conn = (server) => Object.freeze({ plugin: `mcp:claude.ai ${server}`, tier: 'user' });
const CONN = { mcp__claude_ai_Gmail__authenticate: 'Gmail', mcp__claude_ai_Google_Drive__authenticate: 'Google Drive', mcp__claude_ai_Claude_Docs__batch: 'Claude Docs', mcp__claude_ai_Claude_Docs__read: 'Claude Docs' };
const CONN_TOOLS = Object.keys(CONN);
const provOf = (t) => (CONN[t] ? conn(CONN[t]) : t.startsWith('mcp__') ? DOCS_MCP : ENGINE);
const HEAD = '# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n';
const SEC_DOCS = '## claude.ai Claude Docs\nClaude Docs: living docs. Load the docs skill first.\nSecond line.\n';
const SEC_OTHER = '## docs\nThe docs server of another plugin: keep this text.\n';
const SEC_GMAIL = '## claude.ai Gmail\nGmail: read and send mail.';
const BLOCK = `${HEAD}\n${SEC_DOCS}\n${SEC_OTHER}\n${SEC_GMAIL}`;

async function offerRaw(hooks, $, tool, agentId) {
  const e = deepFreeze({ tool, provider: provOf(tool), ...(agentId ? { agentId } : {}) });
  const result = { isOffered: true };
  const returned = await hooks['tool.offer']($, e, async () => result);
  return { returned, result };
}
async function offer(hooks, $, tool, agentId) {
  const { returned, result } = await offerRaw(hooks, $, tool, agentId);
  if (returned !== result) assert.deepEqual(returned, { isOffered: false });
  return returned === result;
}
async function attach(hooks, $, type, text, agentId) {
  const e = deepFreeze({ type, text, origin: { kind: 'engine' }, ...(agentId ? { agentId } : {}) });
  const result = { text };
  const returned = await hooks['prompt.attachment']($, e, async () => result);
  return { result, returned };
}
function setup({ profileName = 'standard', config = null, files = {}, env = {}, agents = [] } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = { ...files };
  if (config) f['/data/config.json'] = JSON.stringify(config);
  else if (profileName !== null) f['/data/config.json'] = profile.applyChange(null, profileName);
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', ...env }, files: f, agents });
  return { st, hooks, ...fk };
}
async function mainRender(s) {
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  for (const t of ['Read', 'Bash', 'Agent', 'mcp__docs__batch', ...CONN_TOOLS]) assert.equal(await offer(s.hooks, s.$, t), true, `main keeps ${t}`);
}
let spawnN = 0;
async function spawnAgent(s, id, { type = 'general-purpose', prompt = 'Count the lines of README.md and reply with the number.', ...over } = {}) {
  const e = deepFreeze({ tool_use_id: `toolu_w2${++spawnN}`, subagentType: type, prompt, description: 'task', background: false, fork: false, ...over });
  await runSpawn(s.hooks, s.$, e, { agentId: id, model: 'claude-haiku-5-5' });
}
async function offersOf(s, id, tools = CONN_TOOLS) {
  const out = {};
  for (const t of tools) out[t] = await offer(s.hooks, s.$, t, id);
  return out;
}
const kept = (o) => Object.entries(o).filter(([, v]) => v).map(([k]) => k).sort();
const CONN_ON = { version: 2, profile: 'standard', prefix: { agentConnectors: 'drop-unmentioned' } };

// ---------------------------------------------------------------- R2.1: the scan
test('R2.1 scan: no connector name family and no CONNECTOR_ALIASES in lib/, hooks/ or config/ (examples excepted)', () => {
  const RE = /\b(gmail|gdrive|google[ _-]?drive|calendar|claude[ _-]docs?)\b/i;
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (p === path.join(ROOT, 'config', 'examples')) continue;
        walk(p);
      } else {
        fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
          if (RE.test(line) || line.includes('CONNECTOR_ALIASES')) hits.push(`${path.relative(ROOT, p)}:${i + 1}`);
        });
      }
    }
  };
  for (const d of ['lib', 'hooks', 'config']) walk(path.join(ROOT, d));
  assert.deepEqual(hits, []);
});

test('R2.1 pure: no alias table, no aliases field, no alias reason; the name rule still keeps by real name', () => {
  assert.equal(diet.CONNECTOR_ALIASES, undefined);
  const known = ['claude docs', 'gmail', 'google drive', 'google calendar'];
  const m = diet.connectorMentions('check my inbox, my calendar, a gdrive file, google docs', known);
  assert.equal('aliases' in m, false);
  assert.deepEqual([m.hits, m.tokens], [[], []]);
  const base = { mode: 'drop-unmentioned', kind: 'subagent-oneshot', factsKnown: true, definitionKnown: true };
  const d = diet.decideConnectors({ ...base, mention: m });
  assert.deepEqual([d.drop, d.keep], [true, []]);
  // A hand-made record that still carries aliases (a 0.4.6 shape) keeps nothing by it.
  const old = diet.decideConnectors({ ...base, mention: { ...m, aliases: ['gmail', 'drive', 'calendar'] } });
  assert.deepEqual([old.drop, old.keep], [true, []]);
});

test('R2.1 mod: with drop-unmentioned, inbox / Google Doc / artifact-link words keep no connector', async () => {
  for (const prompt of ['Summarise the thread in my inbox and report.', 'Put it in a Google Doc.', 'See claude.ai/x/artifact/123 and report.']) {
    const s = setup({ config: CONN_ON });
    await mainRender(s);
    await spawnAgent(s, 'a1', { prompt });
    assert.deepEqual(kept(await offersOf(s, 'a1')), [], prompt);
  }
});

// ---------------------------------------------------------------- R2.2: every shipped profile keeps
test('R2.2 tables: no shipped rule sets prefix.agentConnectors; every grid cell of STANDARD, STRONG and safe resolves keep from default', () => {
  for (const p of Object.values(SHIPPED)) for (const r of p.rules) assert.equal(Object.keys(r.set || {}).includes('prefix.agentConnectors'), false, r.id);
  for (const prof of ['standard', 'strong', 'safe']) {
    const r = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: prof } });
    for (const cell of policy.gridCells(r.config)) {
      const res = policy.resolveCell({ cell, cfg: r.config, defaults: DEFAULTS, explicit: r.explicit, shipped: SHIPPED });
      const k = res.knobs['prefix.agentConnectors'];
      assert.equal(k.value, 'keep', `${prof} ${cell.kind}`);
      assert.ok(k.source === 'default' || (prof === 'safe' && k.source === 'constraint:safe'), `${prof} ${cell.kind}: ${k.source}`);
    }
  }
});

// ---------------------------------------------------------------- byte-identical with defaults
test('R2.2 mod: under STANDARD and STRONG with no config key an agent gets the engine\'s own answers and a keep diet event', async () => {
  for (const [profileName, spawnOver] of [['standard', {}], ['strong', {}], ['standard', { background: true }], ['strong', { background: true }], ['standard', { type: 'teammate', name: 'mate', isTeammate: true, background: true }], ['strong', { type: 'teammate', name: 'mate', isTeammate: true, background: true }]]) {
    const s = setup({ profileName });
    await mainRender(s);
    await spawnAgent(s, 'agp1', spawnOver);
    for (const t of CONN_TOOLS) {
      const { returned, result } = await offerRaw(s.hooks, s.$, t, 'agp1');
      assert.equal(returned, result, `${profileName} ${t}: the same object`);
    }
    const b = await attach(s.hooks, s.$, 'mcp_instructions', BLOCK, 'agp1');
    assert.equal(b.returned, b.result, `${profileName}: block untouched`);
    const l = await attach(s.hooks, s.$, 'deferred_tools_delta', `The following deferred tools are now available via ToolSearch:\n${CONN_TOOLS.join('\n')}`, 'agp1');
    assert.equal(l.returned, l.result, `${profileName}: listing untouched`);
    await runStep(s.hooks, s.$, deepFreeze({ turnId: 't1', index: 0, agentId: 'agp1', model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 10, cache_read_input_tokens: 9000, cache_creation_input_tokens: 4000, output_tokens: 5 } });
    await new Promise((r) => setTimeout(r, 20));
    const lines = modLines(s.st, s.written);
    assert.equal(lines.some((x) => x.action === 'connectors-block'), false, profileName);
    const ev = lines.find((x) => x.component === 'prefix' && x.action === 'diet' && x.agent === 'agp1');
    assert.equal(ev.connectors.mode, 'keep');
    assert.equal(ev.connectors.drop, false);
  }
});

// ---------------------------------------------------------------- regression: the opt-in's name rule and keeps
test('R2.3 regression: with drop-unmentioned a real name, a token, the definition and prefix.keepTools keep a server; main keeps all', async () => {
  const files = {
    '/hm/u/.claude/agents/mailer.md': '---\nname: mailer\ntools: Read, mcp__claude_ai_Gmail__authenticate\n---\nMails.',
    '/hm/u/.claude/agents/scribe.md': '---\nname: scribe\ntools: Read, Bash\n---\nWrite each summary into Claude Docs.',
  };
  const s = setup({ config: CONN_ON, files });
  await mainRender(s);
  await spawnAgent(s, 'a1', { prompt: 'check Gmail and report' });
  assert.deepEqual(kept(await offersOf(s, 'a1')), ['mcp__claude_ai_Gmail__authenticate']);
  await spawnAgent(s, 'a2', { prompt: 'save it to Google Drive' });
  assert.deepEqual(kept(await offersOf(s, 'a2')), ['mcp__claude_ai_Google_Drive__authenticate']);
  await spawnAgent(s, 'a3', { prompt: 'write into Claude-Docs' });
  assert.deepEqual(kept(await offersOf(s, 'a3')), ['mcp__claude_ai_Claude_Docs__batch', 'mcp__claude_ai_Claude_Docs__read']);
  await spawnAgent(s, 'a4', { prompt: 'Use mcp__claude_ai_Claude_Docs__read to fetch the brief.' });
  assert.deepEqual(kept(await offersOf(s, 'a4')), ['mcp__claude_ai_Claude_Docs__batch', 'mcp__claude_ai_Claude_Docs__read']);
  await spawnAgent(s, 'a5', { type: 'mailer', prompt: 'Do the task.' });
  assert.deepEqual(kept(await offersOf(s, 'a5')), ['mcp__claude_ai_Gmail__authenticate']);
  await spawnAgent(s, 'a6', { type: 'scribe', prompt: 'Do the task.' });
  assert.deepEqual(kept(await offersOf(s, 'a6')), ['mcp__claude_ai_Claude_Docs__batch', 'mcp__claude_ai_Claude_Docs__read']);
  await spawnAgent(s, 'a7');
  assert.deepEqual(kept(await offersOf(s, 'a7')), [], 'nothing named: all four drop');
  for (const t of CONN_TOOLS) assert.equal(await offer(s.hooks, s.$, t), true, `main keeps ${t}`);
  // prefix.keepTools: a server, a prefix, all.
  for (const [keepTools, want] of [
    [['mcp__claude_ai_Google_Drive__*'], ['mcp__claude_ai_Google_Drive__authenticate']],
    [['mcp__claude_ai_Goo*'], ['mcp__claude_ai_Google_Drive__authenticate']],
    [['mcp__claude_ai_*'], [...CONN_TOOLS].sort()],
  ]) {
    const k = setup({ config: { ...CONN_ON, prefix: { agentConnectors: 'drop-unmentioned', keepTools } } });
    await mainRender(k);
    await spawnAgent(k, 'ak1');
    assert.deepEqual(kept(await offersOf(k, 'ak1')), want, JSON.stringify(keepTools));
  }
  // Used by a loop before the spawn.
  const u = setup({ config: CONN_ON });
  await mainRender(u);
  await u.hooks['tool.call'](u.$, deepFreeze({ tool: 'mcp__claude_ai_Gmail__authenticate', tool_use_id: 'u1' }), withOrigin(async () => ({ ok: true })));
  await spawnAgent(u, 'au1');
  assert.deepEqual(kept(await offersOf(u, 'au1')), ['mcp__claude_ai_Gmail__authenticate']);
});

// ---------------------------------------------------------------- I8
test('I8: every shipped example and a policy that opts in validate clean; the example overlays carry agent-connectors-0.4.6 and resolve teammates to the opt-in, main to keep', () => {
  const dir = path.join(ROOT, 'config', 'examples');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.overlay.json'))) {
    const v = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), 'policy.json');
    assert.deepEqual(v.errors, [], f);
    if (f === 'keep-window.overlay.json') continue; // 0.5.0 WP3: the window overlay carries no connector rule (validated clean above)
    assert.ok(v.rules.some((r) => r.id === 'agent-connectors-0.4.6'), `${f}: carries the rule`);
    const r = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: 'standard' } });
    const res = (kind) => policy.resolveCell({ cell: policy.makeCell({ model: 'claude-mythos-5-2', kind, agentType: kind === 'teammate' ? 'teammate' : 'general-purpose' }, r.config), cfg: r.config, defaults: DEFAULTS, explicit: r.explicit, shipped: SHIPPED, overlay: v }).knobs['prefix.agentConnectors'].value;
    for (const kind of ['subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate']) assert.equal(res(kind), 'drop-unmentioned', `${f} ${kind}`);
    for (const kind of ['main-interactive', 'main-headless']) assert.equal(res(kind), 'keep', `${f} ${kind}`);
  }
  const ex = core.resolveConfig({ defaults: DEFAULTS, fileText: fs.readFileSync(path.join(dir, 'team-workflow.config.json'), 'utf8'), env: {} });
  assert.deepEqual(ex.errors, [], 'team-workflow.config.json resolves without errors');
  const own = policy.validatePolicy({ version: 1, rules: [{ id: 'agent-connectors-0.4.6', when: { kind: ['subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate'] }, set: { 'prefix.agentConnectors': 'drop-unmentioned' } }] }, 'policy.json');
  assert.deepEqual(own.errors, []);
  assert.equal(policy.checkKnobValue('prefix.agentConnectors', 'drop-unmentioned'), null);
  assert.equal(policy.checkKnobValue('prefix.agentConnectors', 'keep'), null);
});

test('I8: a 0.4.6 diet record whose conn.why holds alias parses, and serverDropped answers from scanned / keep', () => {
  const rec = { v: 1, mode: 'defer', skillListing: 'keep', removal: false, keeps: [], front: [], why: {}, reason: null, cell: null, rules: null, at: 1,
    conn: { mode: 'drop-unmentioned', drop: true, keep: ['gmail'], scanned: ['gmail', 'google drive'], why: { gmail: 'alias' }, reason: null } };
  const p = diet.parseDecision(JSON.stringify(rec));
  assert.deepEqual(p.conn.why, { gmail: 'alias' });
  assert.equal(diet.serverDropped(p.conn, 'gmail'), false);
  assert.equal(diet.serverDropped(p.conn, 'google drive'), true);
});

// ---------------------------------------------------------------- review F2: the doctor row
test('F2 doctor: the connectors word names the opt-in for some cells and the real source of a keep', () => {
  const base = tmpDir('ms-w2-doc-');
  try {
    const data = path.join(base, 'data');
    const cfg = path.join(base, 'cfg');
    fs.mkdirSync(data, { recursive: true });
    const word = () => {
      const d = doctor.diagnose({ args: { ...doctor.parseArgs(['--data', data]), procAlive: () => true }, env: { HOME: base, CLAUDE_CONFIG_DIR: cfg }, nowMs: Date.now(), selftest: false });
      const m = /claude\.ai connectors for agents: ([^;]*);/.exec(d.rows.find((x) => x.check === 'lifecycle').detail);
      assert.ok(m, 'the row names the connectors');
      return m[1];
    };
    const rule = (when) => JSON.stringify({ version: 1, rules: [{ id: 'conn', when, set: { 'prefix.agentConnectors': 'drop-unmentioned' } }] });
    assert.equal(word(), 'kept (default)');
    write(path.join(data, 'policy.json'), rule({ kind: ['subagent-oneshot'] }));
    assert.equal(word(), 'left out unless named for some cells');
    write(path.join(data, 'policy.json'), rule({ kind: ['teammate'], name: '^m1-' }));
    assert.equal(word(), 'left out unless named for some cells');
    write(path.join(data, 'policy.json'), rule({ kind: ['teammate'] }));
    assert.match(word(), /^left out unless named \(policy\.json:conn\)$/);
    fs.rmSync(path.join(data, 'policy.json'));
    write(path.join(data, 'config.json'), JSON.stringify({ version: 2, profile: 'standard', prefix: { agentConnectors: 'keep' } }));
    const w = word();
    assert.match(w, /^kept \(/);
    assert.notEqual(w, 'kept (default)');
  } finally {
    rm(base);
  }
});
