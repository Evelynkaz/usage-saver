// usage-saver power-on self-test (B8, PLAN §9 R4 "canary at SessionStart" and R5 "self-test"): built-in
// golden fixtures through every command-hook handler, in-process, on a memory file system (the shipped
// config, policy and rule files are read from the plugin folder as installed; nothing outside memory is
// written), plus the pure functions the mod's components decide with. No model call, no network; about
// 50 ms. A check that fails names its component: the SessionStart canary switches that component off on
// the Claude Code version it ran on, and the doctor shows it red (the install itself is broken).
import fs from 'node:fs';
import path from 'node:path';
import * as core from './core.mjs';
import * as policy from './policy.mjs';
import * as shape from './shape.mjs';
import * as diet from './diet.mjs';
import * as lifecycle from './lifecycle.mjs';
import * as telemetry from './telemetry.mjs';
import * as compact from './compact.mjs';
import * as ledger from './ledger.mjs';
import * as keepalive from './keepalive.mjs';
import * as coldcut from './coldcut.mjs';
import { PLUGIN_ROOT } from './node-io.mjs';
import { makeContext, runHook } from './handlers.mjs';

const FIXED_NOW = Date.parse('2026-11-24T00:00:00Z');
const BASE = '/usage-saver-selftest';

// A memory file system for one handler run: reads under the plugin root go to the real (installed) files,
// read only; everything else lives in the maps.
function memIo(root, env, seed = {}) {
  const files = new Map(Object.entries(seed));
  const dirs = new Set();
  const under = (p) => path.resolve(p).startsWith(path.resolve(root) + path.sep);
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const parentDirs = (p) => {
    let d = path.dirname(p);
    while (d && d !== path.dirname(d)) {
      dirs.add(d);
      d = path.dirname(d);
    }
  };
  const statOf = (size, dir) => ({ isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false, size, mtimeMs: FIXED_NOW });
  return {
    files,
    io: {
      env,
      now: () => FIXED_NOW,
      cwd: () => `${BASE}/work`,
      homedir: () => `${BASE}/userhome`,
      readStdin: () => Promise.resolve(''),
      readText: (f) => {
        if (under(f)) return fs.readFileSync(f, 'utf8');
        if (files.has(f)) return files.get(f);
        throw enoent(f);
      },
      readBytes: (f, offset, length) => {
        const t = files.get(f);
        if (t === undefined) throw enoent(f);
        return Buffer.from(t, 'utf8').subarray(offset, offset + length).toString('utf8');
      },
      stat: (p) => {
        if (under(p)) return fs.statSync(p);
        if (files.has(p)) return statOf(Buffer.byteLength(files.get(p), 'utf8'), false);
        if (dirs.has(p)) return statOf(0, true);
        throw enoent(p);
      },
      lstat: (p) => {
        if (under(p)) return fs.lstatSync(p);
        if (files.has(p)) return statOf(Buffer.byteLength(files.get(p), 'utf8'), false);
        if (dirs.has(p)) return statOf(0, true);
        throw enoent(p);
      },
      readdir: (d) => {
        if (!dirs.has(d)) throw enoent(d);
        const out = new Set();
        for (const k of [...files.keys(), ...dirs]) if (path.dirname(k) === d) out.add(path.basename(k));
        return [...out];
      },
      mkdirp: (d) => {
        dirs.add(d);
        parentDirs(d + '/x');
      },
      writeText: (f, text, flag = 'w') => {
        if (flag === 'wx' && files.has(f)) throw Object.assign(new Error(`EEXIST: ${f}`), { code: 'EEXIST' });
        parentDirs(f);
        files.set(f, String(text));
      },
      appendText: (f, text) => {
        parentDirs(f);
        files.set(f, (files.get(f) || '') + text);
      },
      rename: (a, b) => {
        if (!files.has(a)) throw enoent(a);
        files.set(b, files.get(a));
        files.delete(a);
      },
      remove: (p) => {
        files.delete(p);
        dirs.delete(p);
      },
      setTimes: () => {},
      pidAlive: () => false,
      sleep: () => {},
      randomHex: (n) => '5e1f'.repeat(Math.ceil((Number(n) || 16) / 2)).slice(0, (Number(n) || 16) * 2),
      readlink: (p) => {
        throw enoent(p);
      },
    },
  };
}

// One handler run on the memory file system: { out, files, events }.
function runOn(handler, input, { env = {}, seed = {}, root = PLUGIN_ROOT } = {}) {
  const fullEnv = { HOME: `${BASE}/userhome`, CLAUDE_CONFIG_DIR: `${BASE}/userhome/.claude`, ...env };
  const m = memIo(root, fullEnv, seed);
  const ctx = makeContext({ io: m.io, env: fullEnv, root, dataDir: `${BASE}/data`, cfgDir: `${BASE}/userhome/.claude`, home: `${BASE}/userhome`, modCheck: { polls: 0, pollMs: 0 } });
  const out = runHook(handler, input, ctx);
  const events = (m.files.get(`${BASE}/data/events.jsonl`) || '').split('\n').filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      return null;
    }
  });
  return { out, files: m.files, events };
}

const base = (extra) => ({ session_id: 'selftest-session', transcript_path: `${BASE}/work/t.jsonl`, cwd: `${BASE}/work`, ...extra });
const errorsOf = (r) => r.events.filter((e) => e && e.component === 'error').map((e) => e.action);

// Deterministic fixtures.
function buildLog(lines) {
  const out = [];
  for (let i = 1; i <= lines; i++) out.push(i === Math.floor(lines / 2) ? 'error: selftest failure line 17 FAILED' : `step ${i}: compiling unit ${i} ${'.'.repeat(60)}`);
  return out.join('\n') + '\n';
}
function bigDoc(sections = 30, per = 20) {
  const L = ['# Self-test document', ''];
  for (let s = 1; s <= sections; s++) {
    L.push(`## Section ${s}`);
    for (let i = 0; i < per; i++) L.push(`Line ${i} of section ${s}: ${'filler text '.repeat(6)}`);
    L.push('');
  }
  return L.join('\n');
}
const DESC = 'Use this skill whenever the task needs it; it covers the whole workflow in detail. '.repeat(4);
const LISTING = ['The following skills are available for use with the Skill tool:', '', `- alpha: ${DESC}`, `  TRIGGER when the person asks for alpha. ${DESC}`, `- ns:beta: ${DESC}`, `- gamma (g): ${DESC}`, ''].join('\n');

// 0.5.0 WP4: the config the pack checks seed into the in-memory data folder (the pack on, nothing else).
const PACK_ON_CONFIG = { version: 2, rules: { packs: { hunter: { enabled: true } } } };
const packSeed = () => ({ [`${BASE}/data/config.json`]: JSON.stringify(PACK_ON_CONFIG) });
// The pack's rules block for that config, built the way the handler builds it (no literal text here); null when unreadable.
function packBlock(root) {
  try {
    const defaults = JSON.parse(fs.readFileSync(path.join(root, 'config', 'defaults.json'), 'utf8'));
    return core.buildRuleBlock(core.resolveConfig({ defaults, fileText: JSON.stringify(PACK_ON_CONFIG), env: {} }).config);
  } catch (e) {
    return null;
  }
}

// Each check: { id, component, run() -> true or a failure code }.
const CHECKS = [
  {
    id: 'rules-main',
    component: 'rules',
    run: (root) => {
      const r = runOn('session-start', base({ hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' }), { root });
      const text = r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.additionalContext;
      const ev = r.events.find((e) => e && e.component === 'rules' && e.action === 'injected');
      if (typeof text !== 'string' || !text.includes(core.RULES_MARK)) return 'no-text';
      if (!ev || ev.pinned !== true || ev.level !== 'lite') return 'not-pinned';
      return errorsOf(r).length ? 'error-event' : true;
    },
  },
  {
    id: 'rules-pack',
    component: 'rules',
    run: (root) => {
      // 0.5.0 WP4: the hunter pack is off by default, so this check seeds its own config with the pack on.
      const r = runOn('subagent-start', base({ hook_event_name: 'SubagentStart', agent_id: 'a-selftest', agent_type: 'hunter-finder' }), { root, seed: packSeed() });
      const text = r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.additionalContext;
      const want = packBlock(root);
      if (typeof text !== 'string' || !want || !text.startsWith(want)) return 'no-pack';
      return true;
    },
  },
  {
    id: 'rules-generic',
    component: 'rules',
    run: (root) => {
      // 0.5.0 WP4: with no config (the pack off) a general-purpose subagent gets the lite level text, never the pack's.
      const r = runOn('subagent-start', base({ hook_event_name: 'SubagentStart', agent_id: 'a-selftest-2', agent_type: 'general-purpose' }), { root });
      const text = r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.additionalContext;
      const ev = r.events.find((e) => e && e.component === 'rules' && e.action === 'injected');
      if (typeof text !== 'string' || !text.includes(core.RULES_MARK) || text.startsWith('Working notes from the usage-saver plugin for this agent.')) return 'no-text';
      return ev && ev.source === 'builtin-lite' && ev.pack === 'none' ? true : 'not-lite';
    },
  },
  {
    id: 'spill-lossless',
    component: 'spill',
    run: (root) => {
      const stdout = buildLog(400);
      const r = runOn('post-bash', base({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_selftest', tool_input: { command: 'make all' }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false } }), { root });
      const view = r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.updatedToolOutput && r.out.hookSpecificOutput.updatedToolOutput.stdout;
      if (typeof view !== 'string' || !view.startsWith('[usage-saver]')) return 'no-view';
      const m = /saved in (\S+) \(line numbers/.exec(view);
      if (!m || r.files.get(m[1]) !== stdout) return 'file-not-identical';
      if (!view.includes('selftest failure line 17')) return 'evidence-lost';
      return true;
    },
  },
  {
    id: 'spawn-guard',
    component: 'spawn-guard',
    run: (root) => {
      const def = `${BASE}/userhome/.claude/agents/hunter-verifier.md`;
      // 0.5.0 WP4: the guard's name pattern comes with the hunter pack, so this check seeds a config with the pack on.
      const r = runOn('pre-agent', base({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } }), { seed: { ...packSeed(), [def]: '---\nname: hunter-verifier\n---\n' }, root });
      const o = r.out && r.out.hookSpecificOutput;
      return o && o.permissionDecision === 'deny' && typeof o.permissionDecisionReason === 'string' ? true : 'no-deny';
    },
  },
  {
    id: 'read-fallback',
    component: 'read-fallback',
    run: (root) => {
      const file = `${BASE}/work/GUIDE.md`;
      const r = runOn('pre-read', base({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: file } }), { seed: { [file]: bigDoc() }, env: { USAGE_SAVER_CONFIG: '{"shape":{"read":{"refusalFallback":true}}}' }, root });
      const o = r.out && r.out.hookSpecificOutput;
      return o && o.permissionDecision === 'deny' && /Section 17/.test(o.permissionDecisionReason || '') ? true : 'no-outline';
    },
  },
  {
    id: 'read-plan',
    component: 'read',
    run: (root) => {
      const doc = bigDoc();
      const p = shape.readPlan('/w/GUIDE.md', doc, { minChars: 24000, minLines: 400, headLines: 80, maxEntries: 120, code: false });
      if (!p || p.skip || p.headLines !== 80 || typeof p.message !== 'string' || !p.message.includes('Section 30')) return 'no-plan';
      const call = shape.headCall({ tool: 'Read', file_path: '/w/GUIDE.md' }, p);
      return call.limit === 80 && call.offset === undefined ? true : 'bad-call';
    },
  },
  {
    id: 'skill-listing',
    component: 'skill-listing',
    run: (root) => {
      const t = diet.skillNamesOnly(LISTING);
      if (!t || t.items !== 3) return 'not-parsed';
      return diet.listingKeepsNames(LISTING, t.text) ? true : 'names-lost';
    },
  },
  {
    id: 'tool-diet',
    component: 'tool-defer',
    run: (root) => (diet.placementFor('defer') === 'defer' && !diet.deferable('ToolSearch', { plugin: 'engine' }) && !diet.deferable('Read', { plugin: 'engine' }) ? true : 'bad-placement'),
  },
  {
    id: 'tool-remove',
    component: 'tool-remove',
    run: (root) => {
      const d = diet.decideAgent({ mode: 'keep-list', kind: 'subagent-oneshot', factsKnown: true, fullPool: true, front: ['Skill', 'Agent'] });
      const eng = { plugin: 'engine' };
      return d.removal && diet.offerRemoves(d, 'Skill', eng) && !diet.offerRemoves(d, 'Read', eng) && !diet.offerRemoves(d, 'ToolSearch', eng) ? true : 'bad-removal';
    },
  },
  {
    id: 'switches',
    component: 'switches',
    run: (root) => {
      const shippedDefaults = JSON.parse(fs.readFileSync(path.join(root, 'config', 'defaults.json'), 'utf8'));
      // the model is the self-test's own entry: no shipped row (a table without any particular model) can trip it
      const SELF = 'claude-selftest-model';
      const defaults = { ...shippedDefaults, models: { ...(shippedDefaults.models || {}), [SELF]: { family: 'haiku', class: 'r10', window: 1000000 } } };
      const r = core.resolveConfig({ defaults, fileText: null, envConfigText: null, env: {} });
      const shipped = {};
      for (const [name, file] of Object.entries(policy.POLICY_FILES)) shipped[name] = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(root, 'config', file), 'utf8')), name);
      const cell = policy.makeCell({ model: SELF, kind: 'main-headless' }, r.config);
      const res = policy.resolveCell({ cell, cfg: r.config, defaults, explicit: r.explicit, shipped });
      const want = Object.fromEntries(lifecycle.desiredSwitches(res.knobs).map((d) => [d.name, d.value]));
      // 0.5.0: STANDARD sets no compaction window (it would trip the SessionStart canary on a version that reads
      // the window differently); STRONG's Haiku headless cell still desires 333000.
      if (want.CLAUDE_CODE_AUTO_COMPACT_WINDOW !== undefined) return 'window';
      const strong = { ...r.config, profile: 'strong' };
      const sres = policy.resolveCell({ cell: policy.makeCell({ model: SELF, kind: 'main-headless' }, strong), cfg: strong, defaults, explicit: r.explicit, shipped });
      if (Object.fromEntries(lifecycle.desiredSwitches(sres.knobs).map((d) => [d.name, d.value])).CLAUDE_CODE_AUTO_COMPACT_WINDOW !== '333000') return 'window';
      return want.CLAUDE_CODE_TOTAL_TOKENS_REMINDER === 'off' && want.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION === 'false' && !lifecycle.allowedSwitchValue('CLAUDE_CODE_EFFORT_LEVEL', 'low') ? true : 'switches';
    },
  },
  {
    id: 'telemetry',
    component: 'telemetry',
    run: (root) => {
      const { rec } = telemetry.reqRecord({ e: { turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }, result: { stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, toolUses: [] }, startMs: 0, endMs: 5, session: 's', load: 'l', agent: null, prev: null, models: null, profile: 'standard', spillDirs: [], salt: '' });
      return rec && rec.t === 'req' && rec.in === 10 && rec.out === 2 && rec.cr === 5 && rec.effort === 'medium' ? true : 'bad-record';
    },
  },
  // B7: the PreCompact instructions through the real hook (the shipped text, then a project keep-file under
  // the session's working directory, cut at its limit); the stub answer's plan and its invariant check on a
  // generated history (and the check refusing a plan that touched a kept message); the per-agent window rule.
  {
    id: 'compaction-instructions',
    component: 'compaction-instructions',
    run: (root) => {
      const keep = `${BASE}/work/.usage-saver/compact-keep.md`;
      const r = runOn('compact', base({ hook_event_name: 'PreCompact', trigger: 'auto' }), { root, seed: { [keep]: 'SAFETY-STOP: selftest line\n' + 'k'.repeat(2000) } });
      const t = r.out && r.out.compactInstructions;
      if (typeof t !== 'string') return 'no-instructions';
      if (!compact.SCHEMA_PARTS.every((p) => t.includes(p)) || t.length > compact.HOOK_OUTPUT_MAX) return 'bad-text';
      return t.includes(compact.KEEP_HEADER) && t.includes('SAFETY-STOP: selftest line') && t.includes(compact.KEEP_CUT_NOTE) ? true : 'keep-file';
    },
  },
  {
    id: 'compaction-stub',
    component: 'compaction-stub',
    run: () => {
      const msgs = [{ role: 'user', text: 'task', toolUses: [], handle: 'h0' }];
      for (let i = 0; i < 16; i++) {
        msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_st${i}`, tool: 'Bash', input: { command: 'make' } }], handle: `a${i}` });
        // B7 review F2: result 5 holds a safety stop (never stubbed).
        msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_st${i}`, isError: i === 3, text: `out ${i}\nPOC: keep\n${i === 5 ? 'note: SAFETY-STOP: never\n' : ''}${'x'.repeat(4000)}` }], handle: `u${i}` });
      }
      msgs.push({ role: 'assistant', text: 'ok', toolUses: [], handle: 'end' });
      const p = compact.planStub(msgs, { keepRecent: 4, dir: `${BASE}/tr`, markers: ['POC:'] });
      if (!p.ok || p.stubs.length !== 11 || p.stubs.some((s) => s.toolUseId === 'toolu_st5')) return 'plan';
      if (!compact.checkStub(msgs, p.out, p.stubs, { keepRecent: 4 }).ok) return 'check';
      if (!p.stubs[0].text.includes('POC: keep') || !p.stubs[0].text.includes(`${BASE}/tr/usage-saver-compact-toolu_st0.txt`)) return 'stub-text';
      const bad = p.out.slice();
      bad[bad.length - 1] = { ...bad[bad.length - 1] };
      if (compact.checkStub(msgs, bad, p.stubs, { keepRecent: 4 }).ok) return 'check-blind';
      const again = compact.planStub(msgs, { keepRecent: 4, dir: `${BASE}/tr`, markers: ['POC:'] });
      return again.out[1] === msgs[1] && again.stubs[0].text === p.stubs[0].text ? true : 'not-deterministic';
    },
  },
  {
    id: 'window-skip',
    component: 'window-skip',
    run: () => {
      const a = compact.windowSkip({ trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 310000 , modelWindow: 1000000 });
      const t = compact.windowSkip({ trigger: 'auto', kind: 'teammate', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 310000 , modelWindow: 1000000 });
      const u = compact.windowSkip({ trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: false, wantWindow: 433000, size: 310000 , modelWindow: 1000000 });
      const n = compact.windowSkip({ trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 390000 , modelWindow: 1000000 });
      const w = compact.windowSkip({ trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 310000 });
      return a.skip && !t.skip && !u.skip && !n.skip && !w.skip ? true : 'rule';
    },
  },
  // B9: the ledger's decisions and texts (pure). A message to a lapsed big agent gets the advice line with
  // the declared handoff; a running or warm one nothing; the line names no effort, model choice or thinking.
  {
    id: 'stale-wake-advice',
    component: 'advice',
    run: () => {
      const prices = { 'claude-opus-5-5': { input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 } };
      const L = ledger.createLedger();
      ledger.noteSpawn(L, { name: 'st-mate', subagentType: 'teammate', isTeammate: true, prompt: 'Work.\nHandoff file: team/lanes/st.md (section "Handoff")' }, { agentId: 'ast-1', model: 'claude-opus-5-5' }, 'teammate', FIXED_NOW);
      ledger.noteRequestEnd(L, 'ast-1', { u: { in: 10, cr: 400000, cw: 1000, cw5: 0, cw1: 1000, out: 5 }, model: 'claude-opus-5-5', stop: 'end_turn', startMs: FIXED_NOW, now: FIXED_NOW + 1000 });
      const rec = L.agents.get('ast-1');
      if (!rec.handoff || rec.handoff.path !== 'team/lanes/st.md' || rec.status !== 'idle' || rec.ttl !== '1h') return 'ledger';
      const knobs = { adviceMin: 300000, refuseOnce: false, refuseMin: 200000 };
      const late = FIXED_NOW + 2 * 3600000;
      const d = ledger.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: true, prices });
      if (!d.advise || d.refuse) return 'decision';
      const line = ledger.staleWakeLine(rec, d.facts);
      if (!line.includes('team/lanes/st.md') || !line.includes('/usage-saver:handoff st-mate') || line.length > ledger.MAX_LINE || /effort|thinking|\bmodel\b/i.test(line)) return 'line';
      if (ledger.staleWakeDecision({ rec, now: late, knobs, running: true, interactive: true, prices }).advise) return 'running-advised';
      if (ledger.staleWakeDecision({ rec, now: FIXED_NOW + 600000, knobs, running: false, interactive: true, prices }).advise) return 'warm-advised';
      const p = ledger.successorPrompt(rec, late);
      return p.hasHandoff && p.text.includes('Handoff file: team/lanes/st.md') && ledger.HANDOFF_PARTS.every((x) => p.text.includes(x)) ? true : 'successor';
    },
  },
  {
    id: 'refuse-once-rule',
    component: 'refuse-once',
    run: () => {
      const rec = { ...ledger.emptyRecord('ast-2'), name: 'st-big', kind: 'teammate', model: 'claude-opus-5-5', ctx: 500000, requests: 40, lastAt: FIXED_NOW, ttl: '1h', status: 'idle' };
      const knobs = { adviceMin: 300000, refuseOnce: true, refuseMin: 200000 };
      const late = FIXED_NOW + 2 * 3600000;
      const ok = ledger.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: true, prices: null });
      const headless = ledger.staleWakeDecision({ rec, now: late, knobs, running: false, interactive: false, prices: null });
      const running = ledger.staleWakeDecision({ rec, now: late, knobs, running: true, interactive: true, prices: null });
      const unknown = ledger.staleWakeDecision({ rec, now: late, knobs, running: null, interactive: true, prices: null });
      const optOut = ledger.staleWakeDecision({ rec, now: late, knobs: { ...knobs, refuseOnce: false }, running: false, interactive: true, prices: null });
      const slack = ledger.staleWakeDecision({ rec, now: FIXED_NOW + 3600000 + 30000, knobs, running: false, interactive: true, prices: null });
      if (!ok.refuse || headless.refuse || running.refuse || unknown.refuse || optOut.refuse || slack.refuse) return 'rule';
      const t = ledger.refuseText(rec, ok.facts);
      return ledger.lapseKey(rec) === `ast-2|${FIXED_NOW}` && /again wakes st-big anyway/.test(t) ? true : 'text';
    },
  },
  {
    id: 'agent-note-rule',
    component: 'agent-note',
    run: () => {
      const rec = { ...ledger.emptyRecord('ast-3'), ctx: 260000, notes: [] };
      const th = ledger.noteThresholds([250000, 400000]);
      const due = ledger.dueNote(rec, th);
      if (!due || due.at !== 250000) return 'due';
      rec.notes.push(250000);
      if (ledger.dueNote(rec, th)) return 'repeat';
      rec.ctx = 410000;
      const again = ledger.dueNote(rec, th);
      const text = ledger.contextNote(rec, 400000);
      return again && again.at === 400000 && /if your task defines a handoff, this is the point for it/.test(text) && text.length < 300 ? true : 'second';
    },
  },
  {
    // B9b: the keep-alive gate pings an idle interactive main loop at its due time and never mid-turn, after the
    // person came back, at high usage, past the budget, on a 5m cache, in claude -p, or for a teammate; a ping on
    // Fable 5.2 at 1h costs a few percent of the re-write it prevents; a bridged idle period nets positive.
    id: 'keepalive-gate',
    component: 'keepalive',
    run: () => {
      const prices = { 'claude-fable-5-2': { input: 8, output: 40, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2 } };
      const rec = { ...ledger.emptyRecord('main'), model: 'claude-fable-5-2', effort: 'max', ctx: 300000, lastAt: FIXED_NOW, lastEndAt: FIXED_NOW + 60000, ttl: '1h', status: 'idle', lastStop: 'end_turn' };
      const idle = keepalive.newIdle(rec, { now: FIXED_NOW + 60000, kind: 'main-interactive' });
      const base = { on: true, ended: false, interactive: true, idle, rec, knobs: { enabled: true, maxPings: 2, minContext: 50000 }, componentOn: true, netPaused: false, turnOpen: false, personAt: -Infinity, conf: keepalive.kaConfig({}), sessionPings: 0, rate: [{ kind: 'five_hour', percentUsed: 40 }], rateAgeMs: 60000, sessionModel: 'claude-fable-5-2', prices, expectedOut: 400 };
      const due = keepalive.dueAt(idle);
      if (due !== FIXED_NOW + 54 * 60000) return 'due';
      const ok = keepalive.pingDecision({ ...base, now: due + 1000 });
      if (!ok.ok || !(ok.facts.share > 0 && ok.facts.share < 0.05)) return 'gate';
      const no = (over, reason) => keepalive.pingDecision({ ...base, now: due + 1000, ...over }).reason === reason;
      if (!no({ now: due - 1000 }, 'not-due') || !no({ turnOpen: true }, 'mid-turn') || !no({ personAt: FIXED_NOW + 120000 }, 'person-back')) return 'idle-checks';
      if (!no({ rate: [{ kind: 'seven_day', percentUsed: 91 }] }, 'usage-high') || !no({ rate: null }, 'usage-unknown') || !no({ sessionPings: 12 }, 'budget-session')) return 'stops';
      // B9b review F8 / project decision: fresh figures up to the stop; 15-65 min old only with the 20-point margin; older,
      // empty or unread: unknown. The daily cap (every session together) and an unreadable count stop it too.
      const usage = (rate, rateAgeMs) => keepalive.pingDecision({ ...base, now: due + 1000, rate: [{ kind: 'five_hour', percentUsed: rate }], rateAgeMs });
      if (!usage(89, 14 * 60000).ok || usage(71, 20 * 60000).reason !== 'usage-high' || !usage(70, 20 * 60000).ok || usage(10, 66 * 60000).reason !== 'usage-unknown' || !no({ rate: [] }, 'usage-unknown') || !no({ rateAgeMs: null }, 'usage-unknown')) return 'usage-age';
      if (!no({ dayPings: 24 }, 'budget-day') || !no({ dayPings: null }, 'day-count-unknown') || !keepalive.pingDecision({ ...base, now: due + 1000, dayPings: 23 }).ok) return 'day-cap';
      if (!no({ interactive: false }, 'not-interactive') || !no({ idle: { ...idle, ttl: '5m' } }, 'ttl-5m') || !no({ sessionModel: 'claude-opus-5-5' }, 'model-changed') || !no({ idle: { ...idle, kind: 'teammate' } }, 'teammate')) return 'scope';
      if (!no({ idle: { ...idle, pings: [{ outcome: 'answered', renewed: true, at: due }, { outcome: 'answered', renewed: true, at: due + 3000000 }] } }, 'budget-idle')) return 'budget';
      if (keepalive.PING_PROMPT_MAIN.length > 200 || /effort|\bmodel\b|thinking budget/i.test(keepalive.PING_PROMPT_MAIN)) return 'prompt';
      const p = keepalive.pingOutcome({ answer: { isAnswered: true, effort: 'max', usage: { input_tokens: 40, output_tokens: 4, cache_read_input_tokens: 299990, cache_creation_input_tokens: 10 } }, ctx: 300000, ttl: '1h', model: 'claude-fable-5-2', prices, at: due, ms: 900 });
      if (!p.renewed || keepalive.pingVerdict(p) !== 'pass') return 'outcome';
      const s = keepalive.settleIdle({ idle: { ...idle, pings: [p] }, returnAt: FIXED_NOW + 90 * 60000, cr: 299000, prices });
      return s && s.outcome === 'bridged' && s.netUsd > 4 ? true : 'settle';
    },
  },
  {
    // B9c: the cut is armed only for a lapsed cache (past TTL + slack), from the lowered window's reach, while the
    // window in force is the plugin's own, on a probed model, for the interactive main or a resumed subagent.
    id: 'cold-cut-gate',
    component: 'cold-cut',
    run: () => {
      const rec = { ...ledger.emptyRecord('main'), model: 'claude-fable-5-2', ctx: 150000, lastAt: FIXED_NOW, ttl: '1h', status: 'idle' };
      const base = { on: true, onCold: 'results', componentOn: true, loop: 'main', kind: 'main-interactive', interactive: true, rec, now: FIXED_NOW + 3 * 3600000, touch: null, midTurn: false, command: false, floorIsOwn: true, modelOk: true, pending: false };
      if (!coldcut.coldDecision(base).arm) return 'arm';
      const no = (over, reason) => {
        const d = coldcut.coldDecision({ ...base, ...over });
        return !d.arm && d.reason === reason;
      };
      if (!no({ now: FIXED_NOW + 30 * 60000 }, 'warm') || !no({ now: FIXED_NOW + 3600000 + 30000 }, 'uncertain') || !no({ touch: FIXED_NOW + 2.5 * 3600000 }, 'warm')) return 'cold-test';
      if (!no({ rec: { ...rec, ctx: 60000 } }, 'below-window') || !no({ floorIsOwn: false }, 'floor-not-own') || !no({ onCold: 'off' }, 'knob-off') || !no({ interactive: false }, 'not-interactive')) return 'guards';
      if (!no({ loop: 'a1', kind: 'teammate' }, 'teammate') || !no({ loop: 'a1', kind: 'subagent-oneshot' }, 'not-resumed') || !no({ midTurn: true }, 'mid-turn') || !no({ command: true }, 'command')) return 'scope';
      return coldcut.coldDecision({ ...base, loop: 'a1', kind: 'subagent-resumed', interactive: false }).arm && coldcut.COLD_WINDOW === 100000 ? true : 'resumed';
    },
  },
];

export const SELFTEST_CHECKS = Object.freeze(CHECKS.map((c) => ({ id: c.id, component: c.component })));

// Runs every check. Returns { ok, ms, checks: [{ id, component, ok, code }], failed: [component ...] }.
export function runSelfTest({ now = () => Date.now(), root = PLUGIN_ROOT } = {}) {
  const t0 = now();
  const checks = [];
  for (const c of CHECKS) {
    let res;
    try {
      res = c.run(root);
    } catch (e) {
      res = 'threw';
    }
    checks.push({ id: c.id, component: c.component, ok: res === true, code: res === true ? null : String(res) });
  }
  const failed = [...new Set(checks.filter((c) => !c.ok).map((c) => c.component))];
  return { ok: failed.length === 0, ms: Math.max(0, now() - t0), checks, failed };
}
