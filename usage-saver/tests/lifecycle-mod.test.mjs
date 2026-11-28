// B9 through the real mod (hooks/mod.mjs) and a fake engine: the ledger from agent.spawn, turn.step and
// $.agent.list(); the stale-wake advice line on SendMessage (PLAN K9); the opt-in refuse-once (D8): once per
// target and lapse, never in claude -p, never for a running target, the marker recorded before refusing, a reload
// cannot make it loop, what the lead did next logged, behind the breaker, off in safe mode; the G3 note to a
// running agent ($.session.append); before-lapse and rotation lines on the lead's next tool result; the
// spawn-size note; /usage-saver:agents, :handoff and :audit served; the mirror file; chaos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as L from '../lib/ledger.mjs';
import * as compat from '../lib/compat.mjs';
import { fake, capture, breakMethod, runStart, runSpawn, runTool, withOrigin, modLines, MOD_METHODS, MODES, CLOCK_SCALE } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const H = 3600000;
const M = 60000;
// 0.4.6 item 3: these tests drive contexts up to 900k with no compaction; a 1M window (the user's switch) keeps
// every note and advice threshold of theirs below the compaction point (967k), so no above-firing-point report.
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const HEADLESS = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const MATE_PROMPT = 'Work on zone z1.\nHandoff file: team/lanes/m2.md (section "Handoff" of zone z1)\nGo.';
// 0.4.1 item 2: STANDARD now advises rotation for long agents at 400k (r025); the B9 tests of the stale-wake and
// refuse-once lines keep their premise (no rotation line riding along) with an explicit rotate.adviceAtContext null.
const OPTIN = JSON.stringify({ version: 2, resume: { refuseOnce: true }, rotate: { adviceAtContext: null } });
const NOROT = Object.freeze({ '/data/config.json': JSON.stringify({ version: 2, rotate: { adviceAtContext: null } }) });
const big = (ctx, ttl = '1h') => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: 1000, output_tokens: 5, model: 'claude-mythos-5-2' });

let now = T0;
function setup({ env = ENV, files = {}, agents = null, state = new Map(), interactive = true, appendImpl = null, cwd = null } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const list = agents || [];
  const f = fake({ env, files, agents: list, state, appendImpl, cwd });
  return { st, hooks, f, list, interactive };
}

async function start(s) {
  await runStart(s.hooks, s.f.$, s.interactive ? INTERACTIVE : HEADLESS);
}

// Drives turn.step with a usage and a stop reason (the engine's TurnUsage shape).
async function step(s, agentId, usage, stop = 'end_turn', extra = {}) {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 3, ...(agentId ? { agentId } : {}), ...extra });
  const sent = [];
  const result = { stopReason: stop, usage, toolUses: [] };
  const g = s.hooks['turn.step'](s.f.$, e, async function* (x) {
    sent.push(x);
    return result;
  });
  let r;
  do r = await g.next();
  while (!r.done);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], e, 'turn.step passes the identical request');
  assert.equal(r.value, result);
  return r.value;
}

async function spawnMate(s, { id = 'am2-z1', name = 'm2-z1', prompt = MATE_PROMPT, model = 'claude-mythos-5-2', ctx = 400000, ttl = '1h', isTeammate = true } = {}) {
  const e = Object.freeze({ tool_use_id: `toolu_${id}`, subagentType: isTeammate ? 'teammate' : 'general-purpose', name, isTeammate: isTeammate || undefined, prompt, description: 'zone 1', parentModel: 'claude-opus-5-5', background: true, fork: false });
  await runSpawn(s.hooks, s.f.$, e, { agentId: id, model });
  await step(s, id, { ...big(ctx, ttl), model }, 'end_turn', { model });
  return id;
}

const send = (s, to, message = 'Open round 4.', loop = {}) => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'SendMessage', tool_use_id: `toolu_s${now}`, to, message, ...loop }), () => ({ ref: 3, result: { success: true }, text: 'sent' }));
const advice = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'advice');
const refusedFiles = (s) => Object.keys(s.f.written).filter((k) => k.includes('/lifecycle/refused-'));
const settle = () => new Promise((r) => setTimeout(r, 20));

test('ledger through the mod: a teammate spawn with a "Handoff file:" line, its requests (context, 1h TTL, effort as sent, idle after its turn), the mirror file; a lapsed wake is counted', async () => {
  const s = setup();
  await start(s);
  await spawnMate(s);
  const rec = mod.lifeStateForTest().ledger.agents.get('am2-z1');
  assert.equal(rec.name, 'm2-z1');
  assert.equal(rec.kind, 'teammate');
  assert.equal(rec.ctx, 400000);
  assert.equal(rec.ttl, '1h');
  assert.equal(rec.effort, 'xhigh');
  assert.equal(rec.status, 'idle');
  assert.deepEqual({ path: rec.handoff.path, source: rec.handoff.source }, { path: 'team/lanes/m2.md', source: 'spawn' });
  await settle();
  const mirror = JSON.parse(s.f.written['/data/state/sess-1/ledger.json']);
  assert.equal(mirror.v, 1);
  assert.equal(mirror.mainKind, 'main-interactive');
  assert.ok(mirror.agents.some((a) => a.id === 'am2-z1' && a.handoff.path === 'team/lanes/m2.md'));
  const ev = advice(s).find((x) => x.action === 'handoff-declared');
  assert.equal(ev.source, 'spawn');
  assert.ok(ev.pathHash && !JSON.stringify(ev).includes('team/lanes'), 'the event holds a hash, never the path');
  // Two hours later the teammate wakes and reads nothing from its cache: a lapsed wake.
  now = T0 + 2 * H;
  await step(s, 'am2-z1', { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 401000, ephemeral_1h_input_tokens: 401000, output_tokens: 5 }, 'end_turn');
  await settle();
  const lw = advice(s).find((x) => x.action === 'lapsed-wake');
  assert.equal(lw.ctx, 400000);
  assert.equal(lw.ttl, '1h');
  assert.equal(lw.wake, true);
  assert.ok(lw.wakeUsd > lw.successorUsd);
});

test('stale-wake advice (STANDARD): a message to a lapsed teammate at or above its threshold (0.4.1: r025 teammates 150k) gets ONE line after the send; the call reaches the engine unchanged; warm, running, small or unknown-TTL targets get nothing', async () => {
  const agents = [];
  const s = setup({ agents, files: NOROT });
  await start(s);
  await spawnMate(s);
  now = T0 + 2 * H;
  const r = await send(s, 'm2-z1');
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].tool, 'SendMessage');
  const { context, ...rest } = r.returned;
  assert.deepEqual(rest, r.result, 'only context added');
  assert.equal(context.length, 1);
  assert.match(context[0], /^usage-saver: m2-z1 has about 400k tokens of context and its 1h cache lapsed 60 min ago \(idle 2\.0 h\): this message re-writes all of it \(about \$[\d.]+\)\. A successor started from its handoff costs about \$[\d.]+ \(Handoff file: team\/lanes\/m2\.md\); \/usage-saver:handoff m2-z1 prints its prompt\.$/);
  await settle();
  const ev = advice(s).find((x) => x.action === 'stale-wake');
  assert.equal(ev.agent, 'am2-z1');
  assert.equal(ev.rule, 'standard:rotate-long-agents-r025', '0.4.1 item 2: r025 teammates from 150k');
  assert.equal(mod.lifeStateForTest().ledger.agents.get('am2-z1').advised, 1);
  // Warm: 20 minutes after its last request.
  // 0.5.0 (WP3 D4): STANDARD no longer sets resume.warmAdviceMinContext 400000 (it sat at the 433k window's compaction
  // point); the warm-agent line is asked for with a rule of the user's own.
  const WARM = { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'warm-400k', when: {}, set: { 'resume.warmAdviceMinContext': 400000 } }] }) };
  const w = setup({ agents, files: { ...NOROT, ...WARM } });
  await start(w);
  await spawnMate(w);
  now = T0 + 20 * M;
  const rw = await send(w, 'm2-z1');
  // 0.4.0 item 10a: warm at 400k (resume.warmAdviceMinContext, here a rule of the user's): the warm-agent line, never a stale-wake
  // line; the call reaches the engine unchanged; once per idle period.
  assert.equal(rw.returned.context.length, 1, 'warm at 400k: one warm-advice line');
  assert.match(rw.returned.context[0], /^usage-saver: m2-z1 has about 400k tokens of context \(cache warm\): every request of this turn reads all of it again\. For a new unit of work, a successor started from its handoff \(Handoff file: team\/lanes\/m2\.md; \/usage-saver:handoff m2-z1 prints its prompt\) starts small\.$/);
  const rw2 = await send(w, 'm2-z1');
  assert.equal(rw2.returned, rw2.result, 'warm: the same idle period gets no second line');
  // Running now (the engine says so), though the ledger thinks it idle.
  const rr = setup({ files: NOROT, agents: [{ id: 'am2-z1', name: 'm2-z1', kind: 'in_process_teammate', status: 'running', lastRequest: { at: T0, cacheTtl: '1h' } }] });
  await start(rr);
  await spawnMate(rr);
  now = T0 + 2 * H;
  const rrun = await send(rr, 'm2-z1');
  assert.equal(rrun.returned, rrun.result, 'running: identity');
  // Below 150k (0.4.1 item 2: r025 teammates and resumed subagents from 150k, others 200k; one-shots 300k).
  const sm = setup({ files: NOROT });
  await start(sm);
  await spawnMate(sm, { ctx: 140000 });
  now = T0 + 2 * H;
  assert.equal((await send(sm, 'm2-z1')).returned.context, undefined, 'small: no line');
  // No TTL seen (a request that wrote nothing has no lifetime).
  const nt = setup({ files: NOROT });
  await start(nt);
  await runSpawn(nt.hooks, nt.f.$, Object.freeze({ tool_use_id: 'x', subagentType: 'teammate', name: 'm9', isTeammate: true, prompt: 'p', description: 'd', parentModel: 'x', background: true, fork: false }), { agentId: 'am9', model: 'claude-mythos-5-2' });
  await step(nt, 'am9', { input_tokens: 10, cache_read_input_tokens: 400000, output_tokens: 5 }, 'end_turn');
  now = T0 + 5 * H;
  assert.equal((await send(nt, 'm9')).returned.context, undefined, 'unknown TTL: no line');
  // Unknown target, broadcast, main.
  for (const to of ['nobody', '*', 'main']) {
    const x = await send(s, to);
    assert.equal(x.returned, x.result, to);
  }
});

test('refuse-once (opt-in in STANDARD): the first message to a lapsed big teammate is refused with the facts, the marker recorded first ($.state and a file); the same call again passes (with the advice line); what the lead did next is logged', async () => {
  const s = setup({ files: { '/data/config.json': OPTIN } });
  await start(s);
  await spawnMate(s);
  now = T0 + 2 * H;
  const r1 = await send(s, 'm2-z1');
  assert.equal(r1.sent.length, 0, 'refused: the engine never saw the call');
  assert.match(r1.returned.deny, /^usage-saver: not sent, asked once\. m2-z1 has about 400k tokens of context and its 1h cache lapsed 60 min ago: this message would re-write all of it/);
  assert.match(r1.returned.deny, /Sending the same message again wakes m2-z1 anyway: this is asked only once for this lapse\.$/);
  assert.deepEqual(Object.keys(r1.returned), ['deny']);
  const key = `am2-z1|${T0}`;
  assert.ok(s.f.state.get('usage-saver|refuseOnce').value[key] > 0, '$.state holds the marker');
  assert.equal(refusedFiles(s).length, 1, 'the state file holds it too');
  now += 30000;
  const r2 = await send(s, 'm2-z1', 'Open round 4 (again).');
  assert.equal(r2.sent.length, 1, 'the repeat passes');
  assert.equal(r2.returned.context.length, 1, 'with the advice line');
  await settle();
  const acts = advice(s).map((x) => x.action);
  assert.ok(acts.includes('refused'));
  assert.ok(acts.includes('repeat-passed'));
  const fu = advice(s).find((x) => x.action === 'refuse-followup');
  assert.equal(fu.followed, 'repeated');
  assert.equal(fu.final, true);
  const ref = advice(s).find((x) => x.action === 'refused');
  assert.equal(ref.state, true);
  assert.equal(ref.file, true);
  assert.equal(ref.rule, 'config.json');
  // A third call in the same lapse: still passes (once per lapse).
  assert.equal((await send(s, 'm2-z1')).sent.length, 1);
  // The verify-on-first-use check passed (the repeat went through).
  assert.ok(Object.keys(s.f.written).some((k) => k.endsWith('refuse-once.verified.json')) || mod.reliabilityStateForTest().canaryDone.has('refuse-once'));
});

test('refuse-once: a reload of the mod cannot make the lead loop (the marker in $.state alone, in the file alone, or both); a NEW lapse of the same target is refused once again', async () => {
  const state = new Map();
  const s = setup({ files: { '/data/config.json': OPTIN }, state });
  await start(s);
  await spawnMate(s);
  now = T0 + 2 * H;
  assert.ok((await send(s, 'm2-z1')).returned.deny);
  const written = { ...s.f.written };
  for (const keep of ['both', 'state', 'file']) {
    // A reload: module state gone; the host keeps $.state, the data folder keeps its files.
    now = T0 + 2 * H + 60000;
    mod.resetForTest(() => now);
    const { hooks } = capture();
    const files = { '/data/config.json': OPTIN };
    if (keep !== 'state') for (const k of Object.keys(written).filter((k) => k.includes('/lifecycle/refused-') || k.endsWith('ledger.json'))) files[k] = written[k];
    else files['/data/state/sess-1/ledger.json'] = written['/data/state/sess-1/ledger.json'];
    const f = fake({ env: ENV, files, state: keep === 'file' ? new Map() : state, agents: [] });
    const s2 = { st: null, hooks, f, interactive: true };
    await start(s2);
    const r = await send(s2, 'm2-z1');
    assert.equal(r.sent.length, 1, `after a reload (${keep}): the repeat passes, no second refusal`);
    assert.equal(r.returned.deny, undefined);
  }
  // The same agent works on, ends a turn and lapses again: a new lapse key, refused once more.
  const s3 = setup({ files: { '/data/config.json': OPTIN } });
  await start(s3);
  await spawnMate(s3);
  now = T0 + 2 * H;
  assert.ok((await send(s3, 'm2-z1')).returned.deny);
  assert.equal((await send(s3, 'm2-z1')).sent.length, 1);
  await step(s3, 'am2-z1', big(405000), 'end_turn');
  now = T0 + 5 * H;
  assert.ok((await send(s3, 'm2-z1')).returned.deny, 'a new lapse');
  assert.equal(refusedFiles(s3).length, 2);
});

test('refuse-once never in claude -p, never for a running target, never without a recorded marker, never when off; advice still where it applies', async () => {
  // Headless.
  const h = setup({ files: { '/data/config.json': OPTIN }, interactive: false });
  await start(h);
  await spawnMate(h);
  now = T0 + 2 * H;
  const rh = await send(h, 'm2-z1');
  assert.equal(rh.sent.length, 1, '-p: never refused');
  assert.equal(rh.returned.context.length, 1, '-p: the advice line still');
  // No session.start seen in this load (the main kind unknown): never refused.
  const u = setup({ files: { '/data/config.json': OPTIN } });
  await spawnMate(u);
  now = T0 + 2 * H;
  assert.equal((await send(u, 'm2-z1')).sent.length, 1);
  // Running per the engine.
  const r = setup({ files: { '/data/config.json': OPTIN }, agents: [{ id: 'am2-z1', name: 'm2-z1', kind: 'in_process_teammate', status: 'running', lastRequest: { at: T0, cacheTtl: '1h' } }] });
  await start(r);
  await spawnMate(r);
  now = T0 + 2 * H;
  const rr = await send(r, 'm2-z1');
  assert.equal(rr.sent.length, 1);
  assert.equal(rr.returned, rr.result);
  // A request in flight per the ledger and no list answer.
  const fl = setup({ files: { '/data/config.json': OPTIN } });
  await start(fl);
  await spawnMate(fl);
  mod.lifeStateForTest().ledger.agents.get('am2-z1').inFlight = true;
  fl.f.$ = breakMethod(fl.f.$, 'agent.list', 'throw');
  now = T0 + 2 * H;
  assert.equal((await send(fl, 'm2-z1')).sent.length, 1, 'running per the ledger');
  // The marker cannot be recorded (state and file writes fail): no refusal, the advice line, an event.
  const nm = setup({ files: { '/data/config.json': OPTIN } });
  await start(nm);
  await spawnMate(nm);
  now = T0 + 2 * H;
  let $b = breakMethod(nm.f.$, 'state.set', 'reject');
  $b = breakMethod($b, 'fs.write', 'eacces');
  const rn = await runTool(nm.hooks, $b, Object.freeze({ tool: 'SendMessage', tool_use_id: 't', to: 'm2-z1', message: 'x' }), () => ({ ref: 1, result: {} }));
  assert.equal(rn.sent.length, 1, 'no marker, no refusal');
  assert.equal(rn.returned.context.length, 1);
  // The marker cannot be read (fs.exists fails): no refusal, no repeat and no verify-on-first-use pass recorded
  // (found live: a "cannot tell" must never count as a repeat).
  const ur = setup({ files: { '/data/config.json': OPTIN } });
  await start(ur);
  await spawnMate(ur);
  now = T0 + 2 * H;
  const rur = await runTool(ur.hooks, breakMethod(ur.f.$, 'fs.exists', 'reject'), Object.freeze({ tool: 'SendMessage', tool_use_id: 'u', to: 'm2-z1', message: 'x' }), () => ({ ref: 1, result: {} }));
  assert.equal(rur.sent.length, 1);
  await settle();
  const ua = advice(ur).map((x) => `${x.action}:${x.reason || ''}`);
  assert.ok(ua.includes('refuse-skipped:marker-unreadable'));
  assert.ok(!ua.some((x) => x.startsWith('repeat-passed')));
  assert.ok(!mod.reliabilityStateForTest().canaryDone.has('refuse-once'), 'no pass from a check that cannot tell');
  // STANDARD without the opt-in: advice only.
  const off = setup();
  await start(off);
  await spawnMate(off);
  now = T0 + 2 * H;
  assert.equal((await send(off, 'm2-z1')).sent.length, 1);
});

test('profiles and cells: STRONG refuses a Fable/Mythos teammate from 150k and others from 200k; advice at 150k for r025 long agents, 300k elsewhere; profile off, disabled and safe mode do nothing', async () => {
  const strong = JSON.stringify({ version: 2, profile: 'strong' });
  const cases = [
    { model: 'claude-mythos-5-2', ctx: 160000, refuse: true, advise: true },
    { model: 'claude-opus-5-5', ctx: 160000, refuse: false, advise: false },
    { model: 'claude-opus-5-5', ctx: 210000, refuse: true, advise: false },
  ];
  for (const c of cases) {
    const s = setup({ files: { '/data/config.json': strong } });
    await start(s);
    await spawnMate(s, { model: c.model, ctx: c.ctx });
    mod.lifeStateForTest().ledger.agents.get('am2-z1').model = c.model;
    now = T0 + 2 * H;
    const r = await send(s, 'm2-z1');
    assert.equal(!!r.returned.deny, c.refuse, `${c.model} ${c.ctx} refuse`);
    if (!c.refuse) assert.equal(!!(r.returned.context && r.returned.context.length), c.advise, `${c.model} ${c.ctx} advice`);
  }
  for (const cfg of [{ version: 2, profile: 'off' }, { version: 2, disabled: true }, { version: 2, profile: 'safe', resume: { refuseOnce: true } }]) {
    const s = setup({ files: { '/data/config.json': JSON.stringify(cfg) } });
    await start(s);
    await spawnMate(s);
    now = T0 + 2 * H;
    const r = await send(s, 'm2-z1');
    assert.equal(r.sent.length, 1, JSON.stringify(cfg));
    assert.equal(r.returned, r.result, `${JSON.stringify(cfg)}: identity`);
  }
  const env = setup({ env: { ...ENV, USAGE_SAVER_SAFE: '1' }, files: { '/data/config.json': OPTIN } });
  await start(env);
  await spawnMate(env);
  now = T0 + 2 * H;
  const re = await send(env, 'm2-z1');
  assert.equal(re.returned, re.result, 'USAGE_SAVER_SAFE=1: identity');
});

test('breaker: two failures of the advice plan in one session switch the advice off (and refuse-once is class B too: a session trip stops it)', async () => {
  const s = setup({ files: { '/data/config.json': OPTIN } });
  await start(s);
  await spawnMate(s);
  now = T0 + 2 * H;
  const hung = breakMethod(s.f.$, 'agent.list', 'hang');
  for (let i = 0; i < 2; i++) {
    const r = await runTool(s.hooks, hung, Object.freeze({ tool: 'SendMessage', tool_use_id: `h${i}`, to: 'm2-z1', message: 'x' }), () => ({ ref: 1, result: {} }));
    assert.equal(r.sent.length, 1, 'a hung plan: the message goes as asked');
    assert.equal(r.returned.deny, undefined);
  }
  await settle();
  assert.equal(mod.compState(mod.reliabilityStateForTest() && s.st, 'advice', s.st.cfg).on, false, 'advice tripped');
  const r = await send(s, 'm2-z1');
  assert.equal(r.returned.context, undefined, 'no line after the trip');
  // refuse-once tripped for the session: no refusal.
  const t = setup({ files: { '/data/config.json': OPTIN } });
  await start(t);
  await spawnMate(t);
  mod.noteFailure(t.f.$, t.st, 'refuse-once', { code: 'x' }, true);
  now = T0 + 2 * H;
  const rt = await send(t, 'm2-z1');
  assert.equal(rt.sent.length, 1, 'refuse-once off after its trip');
  assert.equal(rt.returned.context.length, 1, 'the advice line remains');
});

test('G3 note: a running teammate past rotate.noteAtContext gets one neutral row in ITS conversation ($.session.append with its agentId), once per size; STRONG sends at 250k and 400k; nothing at a turn end or below', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'team-note', when: { kind: ['teammate'] }, set: { 'rotate.noteAtContext': 300000 } }] });
  const s = setup({ files: { '/data/policy.json': overlay } });
  await start(s);
  await spawnMate(s, { ctx: 120000 });
  await step(s, 'am2-z1', big(200000), 'tool_use');
  assert.equal(s.f.appended.length, 0, 'below');
  await step(s, 'am2-z1', big(310000), 'end_turn');
  assert.equal(s.f.appended.length, 0, 'not at a turn end (the loop is not running)');
  await step(s, 'am2-z1', big(312000), 'tool_use');
  assert.equal(s.f.appended.length, 1);
  assert.deepEqual(s.f.appended[0], { message: { type: 'user', content: [{ type: 'text', text: 'usage-saver note: your context is about 312k tokens; if your task defines a handoff, this is the point for it. (Handoff file: team/lanes/m2.md)' }] }, agentId: 'am2-z1' });
  await step(s, 'am2-z1', big(330000), 'tool_use');
  assert.equal(s.f.appended.length, 1, 'once per size');
  await settle();
  const n = advice(s).filter((x) => x.action === 'note');
  assert.equal(n.length, 1);
  assert.equal(n[0].delivered, 'queued');
  assert.equal(n[0].rule, 'policy.json:team-note');
  // STRONG: 250k, then 400k (0.4.6 fix 1 FF3: on an Opus 4.8 (r10) teammate; an r025 teammate gets none in STRONG too).
  const g = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
  await start(g);
  const G48 = 'claude-opus-4-8';
  await spawnMate(g, { ctx: 100000, model: G48 });
  await step(g, 'am2-z1', { ...big(260000), model: G48 }, 'tool_use', { model: G48 });
  await step(g, 'am2-z1', { ...big(300000), model: G48 }, 'tool_use', { model: G48 });
  await step(g, 'am2-z1', { ...big(410000), model: G48 }, 'tool_use', { model: G48 });
  assert.deepEqual(g.f.appended.map((a) => a.message.content[0].text.match(/about (\d+k)/)[1]), ['260k', '410k']);
  const gm = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
  await start(gm);
  await spawnMate(gm, { ctx: 100000 });
  await step(gm, 'am2-z1', big(260000), 'tool_use');
  await step(gm, 'am2-z1', big(410000), 'tool_use');
  assert.equal(gm.f.appended.length, 0, 'STRONG: no note to an r025 teammate');
  // A one-shot subagent gets none in STRONG (long agents only). 0.4.1 item 2: STANDARD sends one note per class mark
  // (r025 400k) to long agents.
  const o = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
  await start(o);
  await spawnMate(o, { id: 'g1', name: null, isTeammate: false, ctx: 100000 });
  await step(o, 'g1', big(420000), 'tool_use');
  assert.equal(o.f.appended.length, 0);
  // 0.4.6 item 4a (the long-session replay): STANDARD sends none to r025 teammates; another class (Opus 4.8, r10) gets the 400k mark.
  const m = setup();
  await start(m);
  await spawnMate(m, { ctx: 100000 });
  await step(m, 'am2-z1', big(900000), 'tool_use');
  assert.equal(m.f.appended.length, 0, 'STANDARD: no note to an r025 teammate');
  const O48 = 'claude-opus-4-8';
  const d = setup();
  await start(d);
  await spawnMate(d, { ctx: 100000, model: O48 });
  await step(d, 'am2-z1', { ...big(300000), model: O48 }, 'tool_use', { model: O48 });
  assert.equal(d.f.appended.length, 0, 'STANDARD: below 400k none');
  await step(d, 'am2-z1', { ...big(900000), model: O48 }, 'tool_use', { model: O48 });
  assert.equal(d.f.appended.length, 0, 'STANDARD 0.5.0 (WP3 D4): the 400k mark left with the window (was: one note at the 400k mark)');
  // The r05 class keeps its 300k mark (rotate-long-agents-r05): one note.
  const O55 = 'claude-opus-5-5';
  const r5 = setup();
  await start(r5);
  await spawnMate(r5, { ctx: 100000, model: O55 });
  await step(r5, 'am2-z1', { ...big(290000), model: O55 }, 'tool_use', { model: O55 });
  assert.equal(r5.f.appended.length, 0, 'STANDARD r05: below 300k none');
  await step(r5, 'am2-z1', { ...big(310000), model: O55 }, 'tool_use', { model: O55 });
  assert.equal(r5.f.appended.length, 1, 'STANDARD r05: one note at the 300k mark');
  assert.match(r5.f.appended[0].message.content[0].text, /^usage-saver note: your context is about 310k tokens;/);
  await settle();
  assert.equal(advice(r5).find((x) => x.action === 'note').rule, 'standard:rotate-long-agents-r05');
  // A refused row ("not running") is no failure and is tried again at the next request.
  const nr = setup({ files: { '/data/policy.json': overlay }, appendImpl: () => ({ deny: 'agent am2-z1 is not running' }) });
  await start(nr);
  await spawnMate(nr, { ctx: 100000 });
  await step(nr, 'am2-z1', big(320000), 'tool_use');
  await step(nr, 'am2-z1', big(321000), 'tool_use');
  assert.equal(nr.f.appended.length, 2, 'tried again');
  assert.equal(mod.compState(nr.st, 'agent-note', nr.st.cfg).on, true, 'no breaker for a refused row');
});

test('lead lines: rotation advice after a big agent ends its turn and a before-lapse line while its cache nears its end ride on the lead\'s next tool result, once each; agents\' own calls and small agents get none', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'team-rotate', when: { kind: ['teammate'] }, set: { 'rotate.adviceAtContext': 300000 } }] });
  const s = setup({ files: { '/data/policy.json': overlay } });
  await start(s);
  await spawnMate(s, { ctx: 350000 });
  const bash = (loop = {}) => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Bash', tool_use_id: `b${now}`, command: 'ls', ...loop }), () => ({ ref: 1, result: { stdout: 'x' } }));
  const own = await bash({ agentId: 'am2-z1' });
  assert.equal(own.returned, own.result, "an agent's own call: nothing");
  const r1 = await bash();
  assert.equal(r1.returned.context.length, 1);
  assert.match(r1.returned.context[0], /^usage-saver: m2-z1 ended its turn at about 350k tokens of context after 1 requests \(advice context from 300k\)\. Its next unit of work costs less in a successor/);
  const r2 = await bash();
  assert.equal(r2.returned, r2.result, 'once');
  now = T0 + 52 * M;
  const r3 = await bash();
  assert.match(r3.returned.context[0], /^usage-saver: m2-z1 \(about 350k tokens\) has been idle 52 min; its 1h cache lapses in about 8 min\./);
  now = T0 + 55 * M;
  const r4 = await bash();
  assert.equal(r4.returned, r4.result, 'once per idle period');
  await settle();
  const acts = advice(s).map((x) => x.action);
  assert.ok(acts.includes('rotate') && acts.includes('before-lapse'));
  // 0.4.1 item 2: STANDARD gives both from 400k (0.4.6 item 4a: no longer for an r025 teammate; an r10 one here).
  const m = setup();
  await start(m);
  await spawnMate(m, { ctx: 450000 });
  now = T0 + 52 * M;
  const rm = await runTool(m.hooks, m.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'b', command: 'ls' }), () => ({ ref: 1, result: {} }));
  assert.equal(rm.returned, rm.result, 'STANDARD: an r025 teammate gets neither line');
  // 0.5.0 (WP3 D4): the 400k advice left STANDARD; an r10 teammate gets none at 450k (was: both lines). The r05 class keeps 300k.
  const d0 = setup();
  await start(d0);
  await spawnMate(d0, { ctx: 450000, model: 'claude-opus-4-8' });
  now = T0 + 52 * M;
  const rd0 = await runTool(d0.hooks, d0.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'b', command: 'ls' }), () => ({ ref: 1, result: {} }));
  assert.equal(rd0.returned, rd0.result, 'STANDARD: an r10 teammate gets neither line (no 400k mark)');
  const d = setup();
  await start(d);
  await spawnMate(d, { ctx: 350000, model: 'claude-opus-5-5' });
  now = T0 + 52 * M;
  const rd = await runTool(d.hooks, d.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'b', command: 'ls' }), () => ({ ref: 1, result: {} }));
  assert.match(rd.returned.context[0], /^usage-saver: m2-z1 ended its turn at about 350k tokens of context after 1 requests \(advice context from 300k\)\./);
  assert.match(rd.returned.context[0], /\nusage-saver: m2-z1 \(about 350k tokens\) has been idle 52 min;/);
  const d2 = setup();
  await start(d2);
  await spawnMate(d2, { ctx: 290000, model: 'claude-opus-5-5' });
  now = T0 + 52 * M;
  const rd2 = await runTool(d2.hooks, d2.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'b', command: 'ls' }), () => ({ ref: 1, result: {} }));
  assert.equal(rd2.returned, rd2.result, 'below 300k: none');
});

test('spawn-size note (STRONG): an Agent call whose prompt names existing files of 60k tokens or more gets one line; the call goes unchanged; a prompt with no path touches nothing; STANDARD none', async () => {
  const files = { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }), '/w/team/zones/z1/CARD.md': 'c'.repeat(90000), '/hm/u/skills/TEAM-MODE.md': 't'.repeat(120000), '/w/small.md': 'x' };
  const s = setup({ files, cwd: '/w' });
  await start(s);
  const call = Object.freeze({ tool: 'Agent', tool_use_id: 'ag1', subagent_type: 'general-purpose', name: 'm1-z2', prompt: 'Read team/zones/z1/CARD.md, ~/skills/TEAM-MODE.md and /w/small.md and /w/missing.md first.', description: 'd' });
  const r = await runTool(s.hooks, s.f.$, call, () => ({ ref: 1, result: { agentId: 'x' } }));
  assert.equal(r.sent[0], call, 'the identical call');
  assert.equal(r.returned.context.length, 1);
  assert.match(r.returned.context[0], /^usage-saver: this spawn prompt names 3 existing files of about 70k tokens in all \(largest: TEAM-MODE\.md, about 40k\)\./);
  await settle();
  assert.equal(advice(s).find((x) => x.action === 'spawn-size').files, 3);
  const before = { ...s.f.calls };
  const p = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Agent', tool_use_id: 'ag2', prompt: 'p', description: 'd' }), () => ({ ref: 1, result: {} }));
  assert.equal(p.returned, p.result);
  assert.deepEqual(s.f.calls, before, 'no path: no $ call');
  const d = setup({ files: { '/w/team/zones/z1/CARD.md': 'c'.repeat(900000) }, cwd: '/w' });
  await start(d);
  const rd = await runTool(d.hooks, d.f.$, Object.freeze({ tool: 'Agent', tool_use_id: 'ag3', prompt: 'Read team/zones/z1/CARD.md', description: 'd' }), () => ({ ref: 1, result: {} }));
  assert.equal(rd.returned, rd.result, 'STANDARD: none');
});

test('handoff declared in a message: the lead names the recipient\'s; an agent names its own', async () => {
  const s = setup();
  await start(s);
  await spawnMate(s, { prompt: 'no declaration' });
  assert.equal(mod.lifeStateForTest().ledger.agents.get('am2-z1').handoff, null);
  await send(s, 'm2-z1', 'Round 2.\nHandoff file: team/lanes/m2-r2.md');
  assert.equal(mod.lifeStateForTest().ledger.agents.get('am2-z1').handoff.path, 'team/lanes/m2-r2.md');
  await send(s, 'main', 'DONE R2 | team/lanes/m2.md\nHandoff file: team/lanes/m2-own.md', { agentId: 'am2-z1' });
  assert.equal(mod.lifeStateForTest().ledger.agents.get('am2-z1').handoff.path, 'team/lanes/m2-own.md');
});

test('commands served by the mod: /usage-saver:agents (table, --json; the model reads it), /usage-saver:handoff <agent> (successor prompt; logged as a follow-up of a refusal), /usage-saver:audit (script, no shell, display only)', async () => {
  const s = setup({ files: { '/data/config.json': OPTIN }, agents: [] });
  await start(s);
  await spawnMate(s);
  now = T0 + 2 * H;
  assert.ok((await send(s, 'm2-z1')).returned.deny);
  const run = async (command, args = '') => {
    const sent = [];
    const out = await s.hooks['command.run'](s.f.$, Object.freeze({ command, args, origin: { kind: 'composer' }, presentation: {} }), async (x) => (sent.push(x), { text: 'markdown' }));
    assert.equal(sent.length, 0, 'no markdown ran');
    return out;
  };
  const a = await run('usage-saver:agents');
  assert.equal(a.isTextDisplayOnly, undefined, 'the table reaches the model (the lead reads sizes from it)');
  // 0.4.3 item 2: the fake session folder has no team/lanes/m2.md: named in the spawn prompt, not written yet.
  assert.match(a.text, /^m2-z1 +teammate +mythos-5-2 +xhigh +400k .*lapsed \(1h\) +idle .* team\/lanes\/m2\.md \(named in the spawn prompt, not written yet\)$/m);
  const j = JSON.parse((await run('usage-saver:agents', '--json')).text);
  assert.equal(j.agents.find((x) => x.name === 'm2-z1').cache, 'lapsed');
  const h = await run('usage-saver:handoff', 'm2-z1');
  assert.match(h.text, /^successor prompt for m2-z1 \(context about 400k, cache lapsed 1h, status idle\)/);
  assert.match(h.text, /^Handoff file: team\/lanes\/m2\.md \(section "Handoff" of zone z1\)$/m);
  assert.match(h.text, /^7\. Do-not-redo list/m);
  assert.equal((await run('usage-saver:handoff', 'ghost')).exitCode, 1);
  assert.match((await run('usage-saver:handoff')).text, /^usage: \/usage-saver:handoff <agent> +\(agents: m2-z1\)/);
  await settle();
  assert.ok(advice(s).some((x) => x.action === 'refuse-followup' && x.followed === 'handoff-command' && x.final === false));
  // The audit runs its script with no shell, the arguments on stdin, display only.
  const runs = [];
  s.f.$.process = { ...s.f.$.process, run: async (argv, o) => (runs.push({ argv, o }), { stdout: 'AUDIT OK', stderr: '', exitCode: 0 }) };
  const au = await run('usage-saver:audit', '--json; touch /tmp/x');
  assert.equal(au.text, 'AUDIT OK');
  assert.equal(au.isTextDisplayOnly, true);
  assert.deepEqual(runs[0].argv.slice(0, 2), ['node', '/plugin/scripts/audit.mjs']);
  assert.ok(runs[0].argv.includes('--current-session') && runs[0].argv.includes('--args-stdin'));
  assert.equal(runs[0].o.stdin, '--json; touch /tmp/x', 'verbatim, no shell');
  // Disabled: the commands say so, no ledger.
  const off = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, disabled: true }) } });
  await start(off);
  const t = await off.hooks['command.run'](off.f.$, Object.freeze({ command: 'usage-saver:agents', args: '', origin: {}, presentation: {} }), async () => ({}));
  assert.match(t.text, /disabled: no agent ledger is kept/);
});

test('a resumed subagent: SendMessage to a finished subagent whose cache lapsed gets the advice line (cell kind subagent-resumed); its resume spawn keeps the record', async () => {
  const s = setup({ files: { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'low', when: { kind: ['subagent-resumed'] }, set: { 'resume.adviceMinContext': 10000 } }] }) } });
  await start(s);
  await spawnMate(s, { id: 'g1', name: null, isTeammate: false, ctx: 15000, ttl: '5m' });
  assert.equal(mod.lifeStateForTest().ledger.agents.get('g1').status, 'ended');
  now = T0 + 7 * M;
  const r = await send(s, 'g1', 'one more thing');
  assert.match(r.returned.context[0], /^usage-saver: general-purpose:g1 has about 15k tokens of context and its 5m cache lapsed 2 min ago \(idle 7 min\).*With a 1h cache it would still be warm\.$/);
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'r', subagentType: 'general-purpose', prompt: 'one more thing', description: '', parentModel: 'x', background: true, fork: false, resume: { agentId: 'g1' } }), { agentId: 'g1' });
  const rec = mod.lifeStateForTest().ledger.agents.get('g1');
  assert.equal(rec.kind, 'subagent-resumed');
  assert.equal(rec.resumes, 1);
});

test('a new process on a resumed session (or a reload): the first request of this load never overwrites the session\'s ledger file before reading it; a resume spawn made before the read keeps the history; a message to the lapsed agent gets its line (found in the 2.1.331 smoke)', async () => {
  const s1 = setup({ files: { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'low', when: { kind: ['subagent-resumed'] }, set: { 'resume.adviceMinContext': 10000 } }] }) } });
  await start(s1);
  await spawnMate(s1, { id: 'g1', name: 'pinger', isTeammate: false, ctx: 20000, ttl: '5m' });
  await settle();
  const files = Object.fromEntries(Object.entries(s1.f.written).filter(([k]) => k.endsWith('ledger.json') || k.endsWith('policy.json')));
  files['/data/policy.json'] = JSON.stringify({ version: 1, rules: [{ id: 'low', when: { kind: ['subagent-resumed'] }, set: { 'resume.adviceMinContext': 10000 } }] });
  for (const order of ['main-request-first', 'resume-spawn-first']) {
    now = T0 + 7 * M;
    mod.resetForTest(() => now);
    const { hooks } = capture();
    const f = fake({ env: ENV, files: { ...files }, agents: [] });
    const s2 = { hooks, f, interactive: false };
    await start(s2);
    if (order === 'resume-spawn-first') {
      await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'r', subagentType: 'general-purpose', name: 'pinger', prompt: 'x', description: '', parentModel: 'x', background: true, fork: false, resume: { agentId: 'g1' } }), { agentId: 'g1' });
      await settle();
      const rec = mod.lifeStateForTest().ledger.agents.get('g1');
      assert.equal(rec.lastAt, T0, 'the history of the earlier process');
      assert.equal(rec.ctx, 20000);
      assert.equal(rec.resumes, 1);
      continue;
    }
    await step(s2, null, { input_tokens: 10, cache_read_input_tokens: 30000, cache_creation_input_tokens: 100, ephemeral_5m_input_tokens: 100, output_tokens: 5 }, 'tool_use');
    await settle();
    const mirror = JSON.parse(f.written['/data/state/sess-1/ledger.json']);
    assert.ok(mirror.agents.some((a) => a.id === 'g1' && a.lastAt === T0), 'the agent of the earlier process is still in the file');
    const r = await send(s2, 'g1', 'again');
    assert.match(r.returned.context[0], /^usage-saver: pinger has about 20k tokens of context and its 5m cache lapsed 2 min ago/);
  }
});

test('chaos: SendMessage, Agent and a lead Bash call x every $ method x throw/reject/hang/eacces/garbage: next at most once with the identical call; the answer is the engine\'s, + one context string, or a refusal only when a marker was recorded; a refused lapse is never refused twice', async () => {
  for (const name of MOD_METHODS) {
    for (const mode of MODES) {
      const s = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }), '/w/CARD.md': 'c'.repeat(300000) }, cwd: '/w' });
      await start(s);
      await spawnMate(s);
      now = T0 + 2 * H;
      const $b = breakMethod(s.f.$, name, mode);
      const calls = [
        Object.freeze({ tool: 'SendMessage', tool_use_id: 'c1', to: 'm2-z1', message: 'x' }),
        Object.freeze({ tool: 'SendMessage', tool_use_id: 'c2', to: 'm2-z1', message: 'x' }),
        Object.freeze({ tool: 'Agent', tool_use_id: 'c3', prompt: 'Read /w/CARD.md', description: 'd' }),
        Object.freeze({ tool: 'Bash', tool_use_id: 'c4', command: 'ls' }),
      ];
      let denies = 0;
      for (const e of calls) {
        const r = await runTool(s.hooks, $b, e, () => ({ ref: 1, result: { ok: true } }));
        if (r.returned && r.returned.deny) {
          denies++;
          assert.equal(r.sent.length, 0);
          assert.equal(e.tool, 'SendMessage');
          const st = s.f.state.get('usage-saver|refuseOnce');
          assert.ok(refusedFiles(s).length || (st && st.value[`am2-z1|${T0}`]), `${name}/${mode}: a refusal only with a marker recorded`);
          continue;
        }
        assert.equal(r.sent.length, 1, `${name}/${mode} ${e.tool}: next once`);
        assert.equal(r.sent[0], e, `${name}/${mode} ${e.tool}: the identical call`);
        if (r.returned !== r.result) {
          const { context, ...rest } = r.returned;
          assert.deepEqual(rest, r.result, `${name}/${mode} ${e.tool}: only context added`);
          assert.equal(context.length, 1);
        }
      }
      assert.ok(denies <= 1, `${name}/${mode}: one lapse is refused at most once`);
    }
  }
  await new Promise((r) => setTimeout(r, Math.ceil(3000 / CLOCK_SCALE) + 30));
});

test('hard rule: the B9 code only reads the effort and the model a request carried; every next() it reaches is next(e); its own answers are a context line and the opt-in { deny }', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { ROOT } = await import('./helpers.mjs');
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  // B9b / B9c have their own section after B9's (keepalive.test.mjs holds its hard-rule checks).
  const sec = src.slice(src.indexOf('// ---------------------------------------------------------------- agent ledger and lifecycle advice (B9'), src.indexOf('// ---------------------------------------------------------------- keep-alive (B9b'));
  assert.ok(sec.length > 10000);
  for (const m of sec.matchAll(/\bnext\(([^)]*)\)/g)) assert.equal(m[1], 'e', `next(${m[1]})`);
  const code = sec.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\.\.\.e\b[^}]*\b(effort|model)\b|\be\.(effort|model)\s*=(?!=)|\bthinking\b|budget_tokens|\$\.env\.set|\$\.agent\.spawn|\$\.session\.send|\$\.prompt\.submit/, 'no effort, model or thinking field written into an event; no environment set; nothing spawned or sent');
  // The cell facts carry the effort and model the ledger read (as B2 and B3 read them), into the policy only.
  assert.match(code, /effort: typeof rec\.effort === 'string' \? rec\.effort : null,/);
  const answers = [...sec.matchAll(/return \{ ([a-z]+)/g)].map((m) => m[1]);
  for (const a of answers) assert.ok(['deny', 'text', 'argv', 'cfg', 'ledger', 'rec', 'files', 'adviceMin', 'ok'].includes(a), `answer key ${a}`);
  const ldg = fs.readFileSync(path.join(ROOT, 'lib', 'ledger.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const rhs = [...ldg.matchAll(/\.(effort|model)\s*=(?!=)\s*([^;\n]+)/g)].map((m) => `${m[1]}=${m[2].trim()}`);
  assert.ok(rhs.length >= 3);
  for (const x of rhs) assert.match(x, /^effort=(e|lr)\.effort$|^model=(modelOf\(r\.model\) \|\| rec\.model|rec\.model \|\| modelOf\(e\.model\)|modelOf\(model\) \|\| rec\.model|modelOf\(a\.model\) \|\| rec\.model)$/, `the ledger records what it read: ${x}`);
  // Dynamic: an Agent call that names a model, under STRONG, reaches the engine by identity.
  const s = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
  await start(s);
  const e = Object.freeze({ tool: 'Agent', tool_use_id: 'm', subagent_type: 'general-purpose', model: 'opus', effort: 'max', prompt: 'p', description: 'd' });
  const r = await runTool(s.hooks, s.f.$, e, () => ({ ref: 1, result: {} }));
  assert.equal(r.sent[0], e);
  assert.equal(r.returned, r.result);
});
