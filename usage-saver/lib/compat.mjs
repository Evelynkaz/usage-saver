// usage-saver reliability kit (PLAN §9 R1, R4, R5; build step B8): the compat table, the state of each
// component per Claude Code version and per session, verify-on-first-use verdicts, the circuit breaker and
// safe mode. Pure functions only: the hooks (lib/handlers.mjs), the mod (hooks/mod.mjs) and the doctor
// (scripts/doctor.mjs) do the reading and writing; every record is a small file of its own, so no two
// processes ever rewrite one shared file (a lost update cannot switch a component back on).
//
// Files (all under the data folder; a file that is missing, empty, not JSON, of another schema or expired
// counts as absent, which is the component's normal state):
//   compat/<version>/seen.json                     first seen (the SessionStart canary, exclusive create)
//   compat/<version>/selftest.json                 the power-on self-test of that version (golden fixtures)
//   compat/<version>/<component>.verified.json     verify-on-first-use passed on that version
//   compat/<version>/<component>.not-effective.json  a class A check failed: the component is inert there
//                                                  (expires like a trip: B8 review F4)
//   compat/<version>/<component>.tripped.json      a class B check failed: off on that version until expiry
//                                                  or `/usage-saver:doctor reset`
//   state/<session>/breaker/<component>/err-*.json one file per failure in that session (a code, never text)
//   state/<session>/breaker/<component>/tripped.json  the breaker: off for the rest of that session
import { shortId, joinPath, parseJsonText } from './core.mjs';

export const COMPAT_SCHEMA = 1;
// The binary every step of this build was smoked on (the build notes); the pinned copy stays the reference.
export const REFERENCE_VERSION = '2.1.330';

// Every component the plugin runs, its failure class (R1), where it runs, and what it relies on in Claude
// Code. `canary`: the verify-on-first-use check on a version the table does not list (null: local
// invariants only, so it stays `unverified` there; "cannot tell" never counts as passed). `onFail`: what a
// failed check does: `trip` (off on that version) or `report` (class A, inert on failure: marked
// not-effective, stats and the doctor say so). `needsMod`: off in hooks-only mode (no mod heartbeat).
export const COMPONENTS = Object.freeze({
  rules: {
    class: 'A',
    layer: 'hooks',
    needsMod: false,
    what: 'rules text at SessionStart (main) and SubagentStart (agents)',
    mechanisms: ['command hook SessionStart / SubagentStart hookSpecificOutput.additionalContext', 'hook input session_id, agent_id, agent_type, source, transcript_path, model'],
    canary: "the engine folds the hook's text: the mod's classic.SessionStart / classic.SubagentStart observer sees the plugin's mark in additionalContext",
    onFail: 'report',
  },
  spill: {
    class: 'A',
    layer: 'hooks',
    needsMod: false,
    what: 'Bash output spill, noise folding, evidence-first preview of saved output',
    mechanisms: ['command hook PostToolUse hookSpecificOutput.updatedToolOutput', 'hook input tool_response {stdout, stderr, interrupted, isImage, persistedOutputPath}', 'hook input scratchpad_dir, transcript_path'],
    canary: "the mod's classic.PostToolUse observer sees the plugin's view in updatedToolOutput.stdout",
    onFail: 'report',
  },
  read: {
    class: 'A',
    layer: 'mod',
    needsMod: true,
    what: 'whole-file Read of a large document: head + outline in one round trip (and the Write guard)',
    mechanisms: ['mod tool.call with next.origin.plugin "engine" for the model\'s calls', 'next({...e, limit}) honoured', 'result.result.file.numLines', 'result.context'],
    canary: 'the first limited Read answers with a text result of at most the head lines',
    onFail: 'trip',
  },
  switches: {
    class: 'A',
    layer: 'mod',
    needsMod: true,
    what: 'session switches: countdown, prompt suggestions, away recap, subagent cache TTL',
    mechanisms: ['mod session.start before the first request', '$.env.set / $.env.get (literal names)', '$.settings.read'],
    // B8 review F5: the read-back sees the mod's own write, not the engine acting on it: a mismatch fails
    // (the value did not land), a match cannot tell (no pass).
    canary: '$.env.get reads back every value the mod set (a mismatch: not effective; a match cannot tell: the engine acting on it is not observable)',
    onFail: 'report',
  },
  window: {
    class: 'A',
    layer: 'mod',
    needsMod: true,
    what: 'compaction window (CLAUDE_CODE_AUTO_COMPACT_WINDOW)',
    mechanisms: ['$.env.set CLAUDE_CODE_AUTO_COMPACT_WINDOW', "$.session.usage({breakdown:'summary'}).context.breakdown {rawMaxTokens, autocompactSource}"],
    canary: 'the context breakdown reports the window set, source env',
    onFail: 'report',
  },
  telemetry: {
    class: 'A',
    layer: 'mod',
    needsMod: true,
    what: 'per-request records (req, spawn, limits, end)',
    mechanisms: ['mod turn.step result.usage (TurnUsage)', 'session.measure, session.end'],
    canary: 'a request result carries numeric usage token counts',
    onFail: 'report',
  },
  'tool-defer': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: 'large engine tools behind ToolSearch for the session (tool.describe)',
    mechanisms: ['mod tool.describe once per tool per session, isDeferred honoured', 'ToolSearch in the loop\'s pool (tool.offer)'],
    // B8 review F1/F5: ToolSearch missing from the main pool is a setting of that session (--disallowedTools,
    // a resume that ran without it, a provider without tool search), never a failure: cannot tell.
    canary: "the main loop's list-time pool after a deferral holds ToolSearch (the deferred tools stay reachable) and its first request is answered; ToolSearch missing or no pool seen: cannot tell",
    onFail: 'trip',
  },
  'tool-remove': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "STRONG keep-list: optional engine tools removed from an agent's pool (tool.offer)",
    mechanisms: ['mod tool.offer per loop after agent.spawn resolved (2.1.331: asked for the list and again at a call, `for`)', 'isOffered: false honoured'],
    canary: "this load answered the agent's list-time offers and no removed tool is in that offered pool, and its first request is answered without a call of one (else cannot tell); a model call of a removed tool reaching tool.call fails it",
    onFail: 'trip',
  },
  'skill-listing': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "agents' skill listing by names only (prompt.attachment)",
    mechanisms: ['mod prompt.attachment type skill_listing with agentId', 'listing format: header, blank line, "- name: description" items'],
    // B8 review F5: whether the engine sent the names-only text is not observable to the mod: no pass.
    canary: 'invariant before answering: every skill name of the listing is kept (a failure: session breaker); the engine sending the rewritten listing is not observable, so no pass is ever recorded',
    onFail: 'trip',
  },
  'spawn-guard': {
    class: 'B',
    layer: 'hooks',
    needsMod: false,
    what: 'spawn guard (PreToolUse Agent deny once)',
    mechanisms: ['command hook PreToolUse permissionDecision deny + reason'],
    canary: null,
    onFail: 'trip',
  },
  'read-fallback': {
    class: 'B',
    layer: 'hooks',
    needsMod: false,
    what: "hooks-only Read refusal with the outline (off by default; stands down while the mod is alive)",
    mechanisms: ['command hook PreToolUse permissionDecision deny + reason'],
    canary: null,
    onFail: 'trip',
  },
  // B7 (PLAN K2, K3, T4). Not in the compat table on any version yet: verified on first use everywhere.
  'compaction-instructions': {
    class: 'B',
    layer: 'hooks',
    needsMod: false,
    what: 'native compaction summary instructions: the seven-part handoff text and the project keep-file (PreCompact)',
    mechanisms: ['command hook PreCompact: plain stdout appended to the summary instructions (cut at 10,000 chars)', 'hook input cwd, trigger, agent_id, custom_instructions'],
    canary: 'local invariant: the shipped text parses (seven parts) and fits the hook output limit (the engine gives no read-back of the instructions)',
    onFail: 'trip',
  },
  'compaction-stub': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: 'compaction answered with stubs of old tool results (opt-in: compaction.onAuto stub), re-stub at an interactive resume',
    mechanisms: ['mod session.compact answering { messages } (engine handles kept)', 'SessionMessage toolResults { tool_use_id, text, isError }', '$.fs.write of the cleared results before the answer', '$.session.info transcriptPath / scratchpadDir', '$.session.compact() inside session.start (interactive resume)'],
    canary: "invariants before answering; then the loop's next request succeeds and writes under half of its prompt to the cache (an invalid-request error trips it for the session and the version)",
    onFail: 'trip',
  },
  'window-skip': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "per-agent window above the session floor: an auto trigger answered { skip } while the loop is below its own cell's firing point",
    mechanisms: ['mod session.compact { skip } (the engine asks again before every request, R2-15)'],
    canary: 'local conditions only (the floor is the plugin\'s own value, the class is known, an upper size estimate is 20k below the own firing point)',
    onFail: 'trip',
  },
  // B9 (PLAN K9, §7 S2; R1 puts lifecycle advice lines in class B). Not in the compat table on any version yet.
  advice: {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: 'lifecycle advice lines: stale wake (SendMessage), before-lapse and rotation advice (the lead\'s next tool result), spawn-size note (Agent)',
    mechanisms: ['mod tool.call result.context (it reaches the model after the call ran, a probe run)', '$.agent.list() status, tokenCount, lastRequest.{at, cacheTtl}', 'turn.step usage (context, cache write lifetime)'],
    canary: 'local invariants only: a line is built from counts, names and the declared handoff path, bounded, and never changes the call; whether the model read it is not observable (no pass)',
    onFail: 'trip',
  },
  'agent-note': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "one-time context note to a RUNNING agent (G3 / handoff-now; $.session.append with its agentId)",
    mechanisms: ["$.session.append({ message: { type: 'user', content: [text] }, agentId }) during the loop's turn (refused for a loop that is not running)"],
    canary: '$.session.append resolves for a running loop (pass); a rejection other than "not running" counts against the breaker',
    onFail: 'trip',
  },
  'refuse-once': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: 'stale-wake refuse-once (opt-in in STANDARD, on in STRONG): the first SendMessage to a big agent whose cache lapsed is refused once per lapse; the same call again passes',
    mechanisms: ['mod tool.call { deny }', '$.state (key refuseOnce, declared in types/contract.d.ts) and a state file: the once-marker, written and read back BEFORE refusing', '$.agent.list() status (never a running target)', 'session.start isInteractive (never in claude -p)'],
    canary: 'invariant before answering: the once-marker of (target, lapse) is recorded and reads back; the next call to the same target in the same lapse passes (pass); a second refusal of one lapse fails it',
    onFail: 'trip',
  },
  // B9b (PLAN K9b, project decision; R1 puts keep-alive pings in class B: they spend tokens). Not in the compat
  // table on any version yet.
  keepalive: {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "keep-alive: one tool-less fork of an idle interactive main loop (and, in STANDARD, of a subagent the lead resumed before; its tool calls refused) shortly before its cache would lapse, so the API reads the context and renews it; never in claude -p, never a teammate",
    mechanisms: ['$.model.fork({ prompt }) from a $.clock.after timer (main: the main thread\'s last request again, same model, effort and thinking)', "$.agent.spawn({ subagentType: 'fork', parentAgentId }) + agent.report { consumed } (subagents)", 'turn.start / turn.complete / prompt.submit / prompt.edit / prompt.change (idle, the person back)', '$.session.usage().rateLimits and session.measure (usage stop)'],
    canary: "a ping that read at least 90% of the loop's context from the cache renewed it (pass); one that read under 10% paid a full write (fail: off); an effort other than the loop's own is an invariant failure",
    onFail: 'trip',
  },
  // B9c (PLAN K3b / K9c; class B: it changes what the model sees). Not in the compat table on any version yet.
  'cold-cut': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "cold-time cut: when an interactive main loop (STRONG) or a resumed subagent (opt-in) continues after its cache lapsed, its old tool results are stubbed before the request that re-writes it anyway",
    mechanisms: ['$.env.set CLAUDE_CODE_AUTO_COMPACT_WINDOW lowered for one check and restored (the plugin\'s own window only)', 'prompt.submit (main) / agent.spawn with resume (subagent)', "mod session.compact answering B7's stub (or { skip })"],
    canary: "B7's invariants before answering; then the loop's next request succeeds (pass; the cache is cold by construction) — an invalid-request error trips it for the session and the version",
    onFail: 'trip',
  },
  // 0.4.0 items 3 and 4 (class B: they rewrite one argument of a tool call). Not in the compat table on any version yet.
  // Review R-F4 / O-F6: one component each (a failure of one never turns the other off).
  foreground: {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: 'fan-out in the foreground: two or more unnamed subagents started in one message run in the foreground (run_in_background absent -> false)',
    mechanisms: ['mod turn.step chunks (tool and input chunks of one response, the stop chunk)', 'mod tool.call next({...e, run_in_background: false}) honoured by Agent'],
    canary: 'the spawn of a rewritten call starts in the foreground: pass; its result record is a background launch (status async_launched) of a built-in type: fail (off)',
    onFail: 'trip',
  },
  'foreground-bash': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "a subagent's own background Bash runs in the foreground when its cache TTL is 1h (never a long-running command; 600 s timeout)",
    mechanisms: ['mod tool.call next({...e, run_in_background: false, timeout: 600000}) honoured by Bash', 'the ledger (cache TTL of the agent\'s last request)'],
    canary: "the rewritten call's Bash record has no background task: pass; a background task the engine started on its own, or the 5m-tier subagent cap applied: fail (off); moved for a reason of its own (Ctrl+B, a message, the 600 s timeout): no verdict",
    onFail: 'trip',
  },
  // 0.4.1 item 1 (class B: it changes what an agent can call and see). Not in the compat table on any version yet.
  'connector-drop': {
    class: 'B',
    layer: 'mod',
    needsMod: true,
    what: "claude.ai connectors an agent does not keep leave its tools, deferred listing and instruction block (prefix.agentConnectors drop-unmentioned, opt-in)",
    mechanisms: ['mod tool.offer per agent loop, isOffered: false honoured for mcp__claude_ai_* tools (the engine then drops their listing lines and the server\'s instruction section)', 'mod prompt.attachment: the agent\'s "# MCP Server Instructions" text with "## claude.ai <Server>" sections'],
    canary: "an engine listing or instruction block of an agent loop with dropped connector tools names none of them (pass); one that still lists a dropped tool, or a model call of one reaching tool.call, fails it; invariant before a block strip: the header and every other section byte-identical",
    onFail: 'trip',
  },
});
export const COMPONENT_IDS = Object.freeze(Object.keys(COMPONENTS));
export const CLASS_B = Object.freeze(COMPONENT_IDS.filter((id) => COMPONENTS[id].class === 'B'));
// Components of the PLAN not in this build (nothing to gate yet): none since B9b / B9c.
export const NOT_BUILT = Object.freeze({});
// Components built after the compat table's reference smokes: on no version's known-good list yet.
export const UNLISTED = Object.freeze(['compaction-instructions', 'compaction-stub', 'window-skip', 'advice', 'agent-note', 'refuse-once', 'keepalive', 'cold-cut', 'foreground', 'foreground-bash', 'connector-drop']);
// B8 review F5: components no check can see take effect (local invariants or a read-back of the plugin's own
// write only): never recorded as verified; they stay `unverified` on an unlisted version and act.
export const NO_PASS_CHECK = Object.freeze(['switches', 'skill-listing', 'spawn-guard', 'read-fallback', 'advice']);

// The compat table: Claude Code version -> the components known good there, with the evidence, and the
// mechanism facts measured per version. A version not listed (or a component not listed for it) is
// verified on first use. `facts` keeps what differs between versions for the doctor and the reviewer.
export const KNOWN = Object.freeze({
  '2.1.330': {
    components: ['rules', 'spill', 'read', 'switches', 'window', 'telemetry', 'tool-defer', 'tool-remove', 'skill-listing', 'spawn-guard', 'read-fallback'],
    evidence: 'reference binary: every B0-B6 smoke and probe of this build ran on it (the build notes)',
    facts: {
      modEvents: 59,
      toolOfferFor: false,
      sessionStartOrder: '-p: the mod session.start after the sync SessionStart hooks; interactive: concurrent, the mod first (B8 probe)',
      classicObservers: 'classic.SessionStart / SubagentStart / PostToolUse reach the mod with the folded hook result (B8 probe)',
      version: '$.session.version(); hooks: /proc/<CLAUDE_PID>/exe (CLAUDE_CODE_EXECPATH can be inherited from an outer Claude Code: measured)',
    },
  },
  '2.1.331': {
    components: [],
    evidence:
      'not smoked when shipped: its plugin d.ts was diffed against 2.1.330: the same 59 mod events and the same types for every hook this plugin uses, except tool.offer (input `for: list|call`, result `breakPromptCache`); verified on first use',
    facts: {
      modEvents: 59,
      toolOfferFor: true,
      sessionStartOrder: 'interactive: concurrent, the mod first (B8 probe, as 2.1.330)',
      classicObservers: 'as 2.1.330 (B8 probe)',
      apiAdded: ['$.session.redact', '$.ui.invalidate(event, { agentId })', "'tool.offer' invalidatable"],
    },
  },
  // 0.4.0 item 11: only what the verify rounds measured as the same on 2.1.332 and 2.1.331. 2.1.331 lists no
  // known-good component, so "the same" carries none over: every component still verifies on first use here.
  '2.1.332': {
    components: [],
    evidence:
      'verify rounds, each probe run on 2.1.332 and on 2.1.331 with the same scripts: the probe runs of this project "Re-check on 2.1.332" P2a, P2b, P13, P14 the same; the probe runs of this project identical on every count; verified on first use',
    facts: {
      sameAs: '2.1.331',
      same: {
        P2a: '-p --resume, tool-less: without -mid_conv_system the first resume missed part of the prefix (56.4% read), later resumes full; with it every resume read >= 99.9%; effort and thinking identical',
        P2b: 'interactive, a few sessions per arm: turn-2 miss without -mid_conv_system in most, with it in none; effort identical',
        P13: 'first-request trims: connectors -2,060 / -988, git instructions -626..-708, enableArtifact 0 headless / -877 interactive',
        P14: "the plugin's stub compaction cut twice (estimate above the real size both times); headless --resume sends the originals back (the same defect as 2.1.331)",
        P3: 'agent progress summaries: -p none; interactive short mode on a timer, none with CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1, none for an in-process teammate',
        P4: 'the agent prefix is shared across 2.1.331 and 2.1.332 (a cold agent read what a run on the other version had written)',
        P5: 'Agent calls run in the background by default (task-notification rows wake the parent); a foreground sleep is refused by Bash',
        P11: 'no Task / Todo tools by default; CLAUDE_CODE_ENABLE_TODO_TOOLS=1 adds 2 reminder rows (2,266 bytes per 30 requests), CLAUDE_CODE_TODO_REMINDER_MODE=off none',
      },
      threadDelta: 'headless request bodies carry thread { create | continue } and only the new messages; tools absent on continue requests (2.1.331 too)',
      // 0.4.2: the stub model gate's newest member was probed on this version only (the component still verifies on
      // first use: no known-good list).
      stubMythos: 'Mythos 5.2 at max effort (the probe runs of this project): stub answer at auto compaction interactive / headless / one-shot subagent, cold cut, re-stub at -p --resume; 0 HTTP 400, 0 invariant failures, effort and thinking identical in both arms; all answers right; interactive cost from the boundary -73% vs the native summary',
      stubOpus48: 'Opus 4.8 at xhigh (the probe runs of this project): the same checks in-process (all passed, 0 HTTP 400, effort and thinking identical; -38% from the boundary); a -p --resume of a stubbed session (with or without the plugin) gets one HTTP 400 "thinking blocks ... cannot be modified": the resume loader duplicates the blocks of messages kept through the stub boundary; Claude Code strips thinking and retries (answers right); Mythos 5.2 accepts the duplicates',
      // Left out (not measured as the same on 2.1.332): the mod event count and the d.ts (not diffed), the
      // SessionStart order and the classic observers (not probed), tool.offer `for`, every component's own
      // canary, and the interactive trust dialog defaulting to "No, exit" (seen on 2.1.332 only).
      notMeasured: ['modEvents', 'sessionStartOrder', 'classicObservers', 'toolOfferFor', 'component canaries', 'trust dialog default'],
    },
  },
});

// How many failures in one session switch a component off for the rest of it (R4: two for class B; class A
// is inert on failure, so three). A failed invariant switches it off at once.
export const THRESHOLD = Object.freeze({ A: 3, B: 2 });
export const SESSION_TRIP_MS = 24 * 3600 * 1000;
export const VERSION_TRIP_MS = 14 * 24 * 3600 * 1000;
// B8 review F4: a not-effective verdict expires too (one wrong class A check must not mark a component inert
// on that version for good); then the component verifies itself again on first use.
export const NOT_EFFECTIVE_MS = VERSION_TRIP_MS;
export const VERDICTS = Object.freeze(['verified', 'not-effective', 'tripped']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

export function threshold(id) {
  const c = COMPONENTS[id];
  return c ? THRESHOLD[c.class] : THRESHOLD.B;
}

// A version as a folder name: a release (2.1.331) or a development build; anything else is `unknown`.
export function versionKey(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,60})?$/.test(s) ? s : 'unknown';
}

// The version of a Claude Code binary from its path (/proc/<pid>/exe lands in .../versions/2.1.331).
export function versionFromExe(p) {
  if (typeof p !== 'string' || p === '') return null;
  const base = p.replace(/\\/g, '/').replace(/ \(deleted\)$/, '').split('/').pop();
  return versionKey(base) === 'unknown' ? null : base;
}

// Whether the shipped table lists the component as known good on this version.
export function knownGood(version, id) {
  const k = KNOWN[versionKey(version)];
  return !!(k && Array.isArray(k.components) && k.components.includes(id));
}

export function compatDir(dataDir, version) {
  return joinPath(dataDir, 'compat', versionKey(version));
}
export function verdictPath(dataDir, version, id, verdict) {
  return joinPath(compatDir(dataDir, version), `${id}.${verdict}.json`);
}
// 0.4.5 FR4: a component that needs a second failed check in ANOTHER session before its version verdict keeps the first
// one here (not a verdict: loadCompat and the doctor's verdict list never read it; doctor reset removes it).
export function missPath(dataDir, version, id) {
  return joinPath(compatDir(dataDir, version), `${id}.miss.json`);
}
export function seenPath(dataDir, version) {
  return joinPath(compatDir(dataDir, version), 'seen.json');
}
export function selftestPath(dataDir, version) {
  return joinPath(compatDir(dataDir, version), 'selftest.json');
}
export function breakerDir(dataDir, sessionId, id) {
  return joinPath(dataDir, 'state', shortId(sessionId), 'breaker', id);
}
export function breakerTripPath(dataDir, sessionId, id) {
  return joinPath(breakerDir(dataDir, sessionId, id), 'tripped.json');
}
// One failure: a file of its own (exclusive create where the writer can; a unique name for the mod).
export function errorFileName(nowMs, tag) {
  const t = Number.isFinite(nowMs) ? Math.floor(nowMs) : 0;
  return `err-${t}-${String(tag || 'x').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'x'}.json`;
}
// A notice for the next session start (one line to the person, R4 "Notice"): <data>/notices/<ms>-<id>.json.
export function noticePath(dataDir, nowMs, id) {
  return joinPath(dataDir, 'notices', `${Number.isFinite(nowMs) ? Math.floor(nowMs) : 0}-${COMPONENTS[id] ? id : 'unknown'}.json`);
}
export function makeNotice({ id, scope, version = null, session = null, reason = null, nowMs }) {
  return { v: COMPAT_SCHEMA, component: id, scope, version: version ? versionKey(version) : null, session: typeof session === 'string' ? shortId(session) : null, reason: codeOf(reason || 'tripped'), atMs: nowMs };
}
// The one line the SessionStart hook shows for the notices it found (never sent to the model).
export function noticeLine(notices) {
  const list = (Array.isArray(notices) ? notices : []).filter((n) => n && COMPONENTS[n.component]);
  if (!list.length) return null;
  const parts = [...new Map(list.map((n) => [`${n.component}|${n.scope}`, n])).values()].slice(0, 6).map((n) => `${n.component} (${n.scope === 'version' ? `on Claude Code ${n.version || 'this version'}` : 'in an earlier session'}: ${n.reason})`);
  return `usage-saver: switched off after a failed check: ${parts.join(', ')}. The session is unaffected; /usage-saver:doctor shows why and how to reset.`;
}
export const isErrorFile = (name) => typeof name === 'string' && /^err-\d+-[A-Za-z0-9_-]+\.json$/.test(name);

// A failure as a short code (EACCES, ENOSPC, timeout, ...), never a message or a path.
export function errorCode(err) {
  const c = err && typeof err === 'object' ? err.code : null;
  if (typeof c === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{1,40}$/.test(c)) return c;
  const m = String(err && err.message ? err.message : err || '');
  if (/timed out/i.test(m)) return 'timeout';
  return 'error';
}
export const codeOf = (s) => (typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,40}$/.test(s) ? s : 'error');

// ---------------------------------------------------------------- records

export function makeVerdict({ id, version, verdict, nowMs, session = null, check = null, reason = null }) {
  const rec = { v: COMPAT_SCHEMA, component: id, version: versionKey(version), verdict, at: new Date(nowMs).toISOString(), atMs: nowMs, session: typeof session === 'string' ? shortId(session) : null, check: codeOf(check || 'check'), reason: codeOf(reason || verdict) };
  if (verdict === 'tripped') rec.untilMs = nowMs + VERSION_TRIP_MS;
  if (verdict === 'not-effective') rec.untilMs = nowMs + NOT_EFFECTIVE_MS;
  return rec;
}

export function makeBreakerTrip({ id, session, nowMs, errors, reason }) {
  return { v: COMPAT_SCHEMA, component: id, session: shortId(session), at: new Date(nowMs).toISOString(), atMs: nowMs, untilMs: nowMs + SESSION_TRIP_MS, errors: Number.isInteger(errors) ? errors : null, reason: codeOf(reason || 'errors') };
}

// A record from its file text, or null (missing, empty, broken, another schema, another component).
export function parseRecord(text, id = null) {
  const p = parseJsonText(typeof text === 'string' ? text : '');
  const r = p.value;
  if (!isObj(r) || r.v !== COMPAT_SCHEMA || typeof r.atMs !== 'number' || !Number.isFinite(r.atMs)) return null;
  if (id && r.component !== id) return null;
  return r;
}

// Whether a trip record holds at `nowMs` (an expired or future-dated one does not: a clock that jumped
// back must not keep a component off for good).
export function tripHolds(rec, nowMs) {
  if (!isObj(rec)) return false;
  if (typeof rec.untilMs !== 'number' || !Number.isFinite(rec.untilMs)) return false;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return true;
  return nowMs < rec.untilMs && rec.atMs <= nowMs + 60000;
}

// ---------------------------------------------------------------- the state of one component

// What a component does now and why. Inputs (each may be missing: missing means absent):
//   id          component id
//   version     the running Claude Code version (null: not known)
//   verdicts    { verified, 'not-effective', tripped } records of this version (parseRecord results)
//   breaker     { tripped: record | null, errors: count } of this session
//   safe        the safe profile is in force (class B off)
//   hooksOnly   no mod in this process (mod components off)
//   trustNew    config compat.trustNewVersions (an unlisted version counts as known good)
//   nowMs
// Returns { on, status, reason } with status one of: safe, breaker, tripped, hooks-only, known-good,
// verified, not-effective, trusted, unverified.
export function componentState({ id, version = null, verdicts = {}, breaker = null, safe = false, hooksOnly = false, trustNew = false, nowMs = null }) {
  const c = COMPONENTS[id];
  if (!c) return { on: false, status: 'unknown-component', reason: `no component ${id}` };
  if (safe && c.class === 'B') return { on: false, status: 'safe', reason: 'safe profile: class B components are off' };
  const b = breaker && breaker.tripped;
  if (b && tripHolds(b, nowMs)) return { on: false, status: 'breaker', reason: `circuit breaker: ${b.errors === null || b.errors === undefined ? '' : `${b.errors} failure(s), `}${b.reason || 'errors'} in this session` };
  const t = verdicts && verdicts.tripped;
  if (t && tripHolds(t, nowMs)) return { on: false, status: 'tripped', reason: `tripped on Claude Code ${t.version}: ${t.check} ${t.reason}` };
  if (hooksOnly && c.needsMod) return { on: false, status: 'hooks-only', reason: 'the mod is not loaded in this process (hooks-only mode)' };
  if (knownGood(version, id)) return { on: true, status: 'known-good', reason: `compat table: known good on ${versionKey(version)}` };
  // B8 review F4: only while it holds (expired, future-dated or a record without an expiry: absent).
  if (verdicts && verdicts['not-effective'] && tripHolds(verdicts['not-effective'], nowMs)) return { on: true, status: 'not-effective', reason: `a check found it not taking effect on ${versionKey(version)} (${verdicts['not-effective'].check})` };
  if (verdicts && verdicts.verified) return { on: true, status: 'verified', reason: `verified on first use on ${versionKey(version)}` };
  if (trustNew) return { on: true, status: 'trusted', reason: 'compat.trustNewVersions: an unlisted version is trusted' };
  return { on: true, status: 'unverified', reason: version ? (KNOWN[versionKey(version)] ? `not on the known-good list of Claude Code ${versionKey(version)}: verified on first use` : `Claude Code ${versionKey(version)} is not in the compat table: verified on first use`) : 'Claude Code version unknown: verified on first use' };
}

// Whether the verify-on-first-use check of a component should record its verdict now: only where neither
// the table nor an earlier verdict settled it.
export function needsVerdict(state) {
  return !!state && (state.status === 'unverified' || state.status === 'trusted');
}

// The session breaker after one more failure: { trip: bool, errors }.
export function breakerAfter(id, errorsSoFar, invariant = false) {
  const errors = (Number.isInteger(errorsSoFar) ? errorsSoFar : 0) + 1;
  return { errors, trip: invariant || errors >= threshold(id) };
}

// Verdict files in a listing of compat/<version>/: { id: { verified, 'not-effective', tripped: name } }.
export function verdictNames(entries) {
  const out = {};
  for (const e of Array.isArray(entries) ? entries : []) {
    const name = typeof e === 'string' ? e : e && e.name;
    const m = typeof name === 'string' ? /^([a-z-]+)\.(verified|not-effective|tripped)\.json$/.exec(name) : null;
    if (!m || !COMPONENTS[m[1]]) continue;
    (out[m[1]] = out[m[1]] || {})[m[2]] = name;
  }
  return out;
}
