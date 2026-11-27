# usage-saver

usage-saver is a plugin for [Claude Code](https://code.claude.com) that lowers the number of tokens your sessions
use, and so your cost or your usage against your plan's limits. It works on every model, on a subscription or an API
key, in interactive sessions and in `claude -p` runs. It runs inside Claude Code through hooks: it trims what goes
into the conversation (long command output, large documents, tools that are rarely used), switches off a few
background requests, keeps an idle conversation's cache from expiring, and shows where a session's tokens went. It
never changes the model, the effort level or the thinking settings, and every value you set yourself wins over the
plugin's.

Version 0.5.0 (development build) · MIT licence · no dependencies (Node.js 20 or later) · tested on Linux; measured
with Claude Code 2.1.332; the plugin's compatibility table lists Claude Code 2.1.330 to 2.1.332, and on any other
version each part checks itself the first time it acts.

**Status: in active development toward 0.5.0.** This repository holds a working development build.
- **Measured:** the savings in the table below and in [section 6](#6-the-numbers-in-full), the session switches,
  the tool deferral of interactive sessions and (on Haiku) of `claude -p` runs, the keep-alive on one idle break,
  the refusal of the ping's tool calls, the code lines (for harm, not for gain), the short rules text for headless
  Fable, the learned model card, and how Claude Code reports a compaction window you set. Each figure says how it
  was measured and on which build.
- **In this build but not measured on its own here:** compaction instructions and re-attach, stub compaction, the
  cold cut, the agent advice, parallel subagents in the foreground, the keep-alive's later first ping where idle
  compaction may act (covered by the plugin's own tests, not by a live session), the smaller command list, the
  price-step notice.
- **Still being built and reviewed, not in this build:** everything in
  [section 4](#4-planned-for-050-not-in-this-build-yet). Names, defaults and numbers there can still change.

**Changes in this build** (against the previous development build):
- **A notice when a session gets dearer per token.** Some models charge more for every request whose prompt is above
  a size (Haiku 5.5: five times as much above 100,000 prompt tokens). When a session's requests have gone above that
  step and it has cost a noticeable extra, one line on Claude Code's status line says so and how much; nothing is
  sent to the model. Interactive sessions only ([3.13](#313-a-notice-on-the-status-line-the-price-step)).
- **A fuller "without the plugin" estimate.** `/usage-saver:stats --vs-off` now prices every request at the rate for
  its own prompt size, replays each conversation at its own model's window, and estimates the cost of a compaction's
  summary in a new way, with its range ([3.12](#312-statistics-the-doctor-and-the-audit)). Its figures for the same
  records can differ from the previous build's.
- **More of your own settings are respected:** `DISABLE_COMPACT`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`,
  `autoCompactEnabled: false`, the `--autocompact` flag, an agent definition's own `autoCompactWindow`, and the main
  conversation's cache lifetime (`CLAUDE_CODE_PROMPT_CACHE_TTL`, `promptCacheTtl`). The doctor lists every setting
  the plugin stood back for ([3.14](#314-your-own-settings-win)).
- **`DISABLE_AUTO_COMPACT=0`** (also `false`, `no`, `off`) now counts as not set, the way Claude Code reads it
  (compaction stays on). Under `strong` or a window rule of yours, the plugin's window now applies there.
- **Code lines by agent name:** agents whose type says they build (for example `implement`, `fixer`, `builder`,
  `engineer`, `developer`, `coder`) keep the code lines even when the name also holds a word like `plan` or
  `review`; `audit`, `architect` and `analyst` agents now get none ([3.1](#31-rules-text)).
- **Smaller fixes:** under `strong`, a `rules.strongLines` list you set yourself keeps its line on scope next to the
  code lines; `/usage-saver:profile cell --model <id>` prints four lines on what the plugin knows about that model;
  one of the plugin's tests now fails on any shipped code or rule that newly branches on a model family's name
  (the few allowed places are listed in [2](#2-what-it-never-does)).

## What you get

Measured on 27 November 2026 with Claude Code 2.1.332: the same six small coding tasks, run with the plugin and
without it, many times each; the cost is Claude Code's own cost figure. "Saving" is how much less the runs with the
plugin cost; the range in brackets is a 95% bootstrap interval (where the true value most likely lies, given how much
the runs varied).

| Model | Interactive sessions (6 turns) | `claude -p` runs |
|---|---|---|
| Haiku 5.5 | 36.8% (24.2–49.5%) | 7.3% (4.0–10.5%) |
| Sonnet 5.5 | 42.5% (26.9–54.7%) | 20.1% (17.6–22.4%) |
| Opus 5.5 | 27.0% (7.8–42.6%) | 5.6% (2.1–9.4%) |
| Fable 5.2 | 32.8% (10.8–47.3%) | 17.0% (0.7–31.6%), one run per task |

How it was measured, in short: 3 interactive sessions with and 3 without the plugin per model; 18 headless runs with
and 18 without per model (Fable: 6 and 5); every task's check passed in every run. The interactive column was
measured on version 0.4.6, the unpublished build this one grew from (the parts that acted there work the same way in
this build); the headless column on an earlier 0.5.0 development build with the same default profile. Read
[The numbers in full](#6-the-numbers-in-full) before you rely on them: a large share of the result (on some models
most of it) comes from one task that reads a large document, the sessions are short, and long sessions were not
measured. The table predates the later changes of the default profile (tool deferral in `claude -p` runs, the code
lines, the short rules text in `claude -p`, the keep-alive's way with idle compaction) and does not include them;
those that were measured have their own figures in [6.5](#65-levers-measured-on-their-own). The changes of this
build are mostly in what the plugin reports and which of your settings it respects; the new notice adds no request
and no token.

## Contents

1. [Install](#1-install)
2. [What it never does](#2-what-it-never-does)
3. [How it works](#3-how-it-works)
4. [Planned for 0.5.0, not in this build yet](#4-planned-for-050-not-in-this-build-yet)
5. [Profiles and the optional hunter pack](#5-profiles-and-the-optional-hunter-pack)
6. [The numbers in full](#6-the-numbers-in-full)
7. [Configuration](#7-configuration)
8. [Questions](#8-questions)
9. [Troubleshooting](#9-troubleshooting)
10. [Credits and licence](#10-credits-and-licence)

## 1. Install

### Requirements

- Claude Code with plugin support (measured on 2.1.332).
- Node.js 20 or later on your `PATH` (the plugin's hooks and commands are Node scripts; there are no packages to
  install).

### Install from GitHub

Inside Claude Code, type:

```
/plugin marketplace add Evelynkaz/usage-saver
/plugin install usage-saver@usage-saver
```

Or, in a terminal:

```
claude plugin marketplace add Evelynkaz/usage-saver
claude plugin install usage-saver@usage-saver
```

The terminal also has a one-step form: `claude plugin install usage-saver --marketplace Evelynkaz/usage-saver`.

The first command registers this repository as a plugin marketplace (a catalogue of plugins) named `usage-saver`;
the second installs the plugin `usage-saver` from it, for your user. If your machine has no SSH key for GitHub, set
`CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` before adding the marketplace.

**Then start a new Claude Code session.** Some of what the plugin does is decided once, when a session starts (the
switches in [3.4](#34-session-switches)), so a session that was already running when you installed keeps running
without them.

### See it work

```
/usage-saver:doctor      a health check: one line per check, an overall GREEN / YELLOW / RED, a fix line for each problem
/usage-saver:profile     which profile is on, what each part is doing and where each value came from
/usage-saver:stats       what this session cost and what each part of the plugin did
/usage-saver:audit       where this session's tokens went, with advice based on its own numbers
/usage-saver:agents      the agents of this session: size, idle time, cache state
/usage-saver:handoff <agent>   a prompt for a fresh successor of a long-running agent
```

These commands run a local script and make no model call. The doctor's first line reads like
`doctor: GREEN (Claude Code 2.1.332)`; then one row per check, each marked `OK`, `NOTE`, `WARN` or `FAIL`; then each
component with its state (`components (class, state: why):`); then a `to fix:` block when something needs you. The
stats summary starts with the session's totals (`requests … · input … · cache read … · cache write … (5m …, 1h …) ·
output … · thinking …`) and then what each part of the plugin did. `/usage-saver:stats --vs-off` adds an estimate
of what the same work would have cost without the plugin, with a range.

### Switch it off

| What you want | How |
|---|---|
| Nothing acts, but keep counting (to compare) | `/usage-saver:profile off` (undo: `/usage-saver:profile standard`) |
| Fully inert, no records either | `/usage-saver:profile disable` (undo: `/usage-saver:profile enable`) |
| Off for one session only | start it with `USAGE_SAVER_DISABLE=1 claude` (or `USAGE_SAVER_PROFILE=off claude`) |
| Plugin disabled in Claude Code | `/plugin disable usage-saver@usage-saver` or `claude plugin disable usage-saver@usage-saver` |

Most of the plugin stops at once. The session switches are environment variables of the running Claude Code process:
they stay until that process exits, so restart Claude Code to drop them.

### Update

```
claude plugin marketplace update usage-saver
claude plugin update usage-saver@usage-saver
```

Inside Claude Code: `/plugin marketplace update usage-saver`, then update from the `/plugin` menu. Restart Claude
Code to load the new version.

### Uninstall

```
claude plugin uninstall usage-saver@usage-saver
claude plugin marketplace remove usage-saver
```

Inside Claude Code: `/plugin uninstall usage-saver@usage-saver` (it asks before it deletes the plugin's data
folder). The terminal command deletes the data folder (your settings, statistics and records, see
[7.1](#71-where-things-live)) unless you add `--keep-data`. Restart Claude Code afterwards.

## 2. What it never does

These are promises. A change that breaks one is not accepted into the plugin, whatever it would save.

- **It never changes the model, the effort level or the thinking settings, and its text never tells the model to
  think less about your work.** None of them is a setting of this plugin. A policy file (your per-situation rules,
  see [7.3](#73-your-own-rules-policyjson)) that names `effort`, `model`, `thinking`, `budget` or `reasoning` in any
  setting it changes is rejected whole. Two shipped wordings are named exceptions, both narrow: the keep-alive ping
  (a throwaway request that only asks for the word OK, see [3.10](#310-keep-alive)) asks for that word "without
  thinking it over"; and one sentence of the opt-in hunter pack's text asks for code to be written once, straight
  into the file, instead of being drafted in the model's thinking first. What the rules text did to thinking in our
  tests is reported in [8](#does-it-change-the-quality-of-the-answers).
- **The default profile never moves the compaction point.** Compaction is Claude Code's automatic summary of a
  conversation that has grown large. `standard` and `safe` leave its timing to Claude Code. Only the opt-in profile
  `strong`, or a rule you write yourself, sets an earlier point.
- **Nothing specific to one connector or to one kind of work acts unless you switch it on.** The plugin holds no
  code for particular claude.ai connectors. The support for one multi-agent workflow (the `hunter` pack) is off by
  default.
- **Every hook fails open.** On any error, timeout or unexpected answer, the original call, result or request goes
  through unchanged and an error is recorded. A part that keeps failing switches itself off (the doctor shows it).
- **Your own values win.** A value you set (an environment variable, a Claude Code setting, a command-line flag, a
  slash command such as `/autocompact`, an agent definition, your config or your policy file) is not overridden;
  the plugin records that it respected it, and the doctor lists it. This covers the compaction window
  (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `autoCompactWindow`, `modelSettings.<model>.autoCompactWindow`,
  `autoCompactEnabled: false`, `/autocompact`, `--autocompact`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`,
  `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`, an agent definition's own
  `autoCompactWindow`), the cache lifetime (`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, `subagentPromptCacheTtl`,
  `CLAUDE_CODE_PROMPT_CACHE_TTL`, `promptCacheTtl`, `ENABLE_PROMPT_CACHING_1H`, `ENABLE_PROMPT_CACHING_1H_BEDROCK`,
  `FORCE_PROMPT_CACHING_5M`) and the background request settings. The known gaps (one `--autocompact` form on macOS
  and Windows, a `/autocompact` run during a session, agents the plugin cannot see, an agent definition's cache
  lifetime) are in [3.14](#314-your-own-settings-win).
- **It never writes your settings, agent or skill files.** Its switches live only in the environment of the running
  Claude Code process.
- **It never starts, stops or wakes an agent**, and it makes no model request of its own except the keep-alive ping.
- **No network of its own.** The plugin opens no network connection (its manifest declares no network hosts); its
  only model requests are the keep-alive pings, which Claude Code sends.
- **Your data stays on your disk.** Its records hold ids, counts, sizes and salted hashes only: never prompt,
  message, result or file text, never a command line, never an environment value. Two kinds of file hold text by
  design, both on your disk: saved command output, and a short list of rule sentences from your own prompts kept for
  re-attach after a compaction. Details in [8](#what-does-it-record-and-where).
- **It never trims source code.** A command that shows code, git diffs, recursive searches and whole-file reads of
  source files pass whole.
- **No part that is on by default acts on a model's name.** Decisions rest on what the session shows (Claude Code's
  window and compaction point, each request's token counts, Claude Code's own cost figure); a model the plugin does
  not know gets every general part. Model names appear in its starting tables of prices and windows (which what it
  learns replaces), in the list of models that stub compaction was tested on, in the texts and examples of its
  reports, and in one option of the optional `hunter` pack: that pack is off by default, and when you turn it on it
  sends its text to agents whose model matches a pattern (`rules.packs.hunter.modelRegex`, which you can change).
  One of the plugin's tests fails on any other code or shipped rule that branches on a model family's name. (Your
  own policy rules may name a model.)

## 3. How it works

### Words used in this README

| Word | Meaning |
|---|---|
| Cache | Claude Code sends the start of the conversation again with every request. The API keeps it for 5 minutes or 1 hour; reading it from there costs a small fraction of fresh input (2.5% to 10% for current models), writing it costs more (1.25 times input for 5 minutes, 2 times for 1 hour). When the cache expires, the next request writes the whole conversation again. |
| Compaction | Claude Code's automatic summary of a conversation that is near its limit. |
| Headless | a `claude -p` run (no interactive session). |
| Lever | one part of the plugin that saves tokens. |
| Profile | a named set of lever settings: `standard` (the default), `strong`, `safe`, `off`. |
| Knob | one setting, for example `shape.bash.minChars`. |
| Cell | the facts about one conversation that decide each knob's value: the model, the kind of conversation (main interactive, main headless, one-shot, resumed or background subagent, teammate), its context size, its number of requests, the agent's type and name, whether agent teams are on. |
| Price class | how cheap a cache read is for a model, compared with fresh input: `r025` (2.5%: Fable 5.2, Mythos 5.2), `r05` (5%: Opus 5.5, Sonnet 5.5), `r10` (10%: Haiku 5.5 and older models), `unknown` (not learned yet). |
| Model card | what the plugin has learned about one model: its window, its compaction point, its prices and its price class. |
| Pack | an optional bundle of rules for one kind of work. One ships: `hunter`, off by default. |
| Policy | the ordered list of rules that sets each knob per cell. Yours goes in `policy.json`. |

Each subsection below says what the part does, why it saves, the effect we measured or estimated (with its label),
what you would notice, and how to turn it off. "Measured" means a test with the plugin on against off; "estimate"
means arithmetic or a replay, with its range.

### 3.1 Rules text

**What it does.** At the start of each conversation (the main session and each subagent) the plugin adds one short
block of working notes, once. The default block (`lite`) covers three things: act once the
evidence supports the next step, with code and long plans written straight into the file or tool call rather than
drafted first; read only the part of a file that is needed; and long command output has been saved to a file, so
search it instead of running the command again. It also says that the task's own instructions come first, and it
calls the person it works for "the user". Fable and Mythos get a longer block (`full`) in interactive sessions and
in subagents; it adds notes on document outlines, large writes, repeated failures and
checking that an option exists before using it. The main session of a `claude -p` run gets the short block on every
model. Teammates and resumed subagents get a few more lines (for example: correct a data file in place, save a
script that runs more than once).

**The code lines.** In the `standard` and `strong` profiles the block ends with three short lines about writing code
(485 characters together). In plain words: write what the task asks for and no more, and name in one line of
the reply what was left out (unrequested features, options, abstractions, code kept for later); use what already
exists before writing something new (the project's own helpers, then the standard library or a built-in feature of
the platform, then a dependency that is already installed; no new dependency for a few lines); and none of this
trims the handling of bad, missing or empty input, error handling, security checks, accessibility, tests, or
anything else the task asks for. Agents that only read, plan or check get no code lines: agents whose type contains
explore, plan, review, verif, critic, research, guide, search, audit, architect or analyst (for a teammate, its
name), such as Claude Code's own Explore and Plan agents. An agent whose type also says it builds keeps them: one
that contains implement, execut, fixer, builder, engineer, developer or coder (for example `plan-executor` or
`review-fixer`). An agent that gets the hunter pack's text gets none. The lines are adapted from the public MIT
plugin ponytail ([10](#10-credits-and-licence)).

**How large the block is** (characters, from the code; the first development build against this one):

| Conversation | First development build | This build |
|---|---|---|
| Default profile, interactive main session: Fable / Mythos | 1,296 | 1,778 |
| Default profile, interactive main session: other models | 546 | 1,028 |
| Default profile, `claude -p` main session: Fable / Mythos | 1,296 | 1,028 (the short block and the code lines) |
| Default profile, `claude -p` main session: other models | 546 | 1,028 (the same text on every model) |
| Subagent that may write code: Fable / Mythos | 1,296 | 1,778 |
| Subagent that may write code: other models (for example Opus) | 546 | 1,028 |
| Agent that only reads, plans or checks (Explore, Plan, review types) | 546 / 1,296 | 542 / 1,292 (no code lines; the new wording is 4 characters shorter) |
| `strong`, Fable / Mythos at a high effort level | 1,732 | 2,095 |
| `safe` (no code lines): Fable / Mythos interactive | as `standard` | 1,292 |
| `safe` (no code lines): `claude -p` main session | as `standard` | 542 |
| An agent that gets the hunter pack's text | | unchanged, byte for byte |

Teammates and resumed subagents get their extra lines on top. The block sits in the cached start of the
conversation: its tokens are paid once per session at the cache-write price, then at the cache-read price on every
later request.

**The plugin's own command list.** Claude Code tells the model which commands it may run. Of the plugin's six
commands only `handoff` is listed for the model, with a short description ("Successor spawn prompt for an agent of
this session"); the others, `agents` included, are for you to type, and they still work.

**Why it saves.** Models that read a large file in parts, or write code straight into the file, send and receive
fewer tokens. The code lines aim at sessions where the model chooses how much code to write: less code means less
output and smaller later requests.

**Effect.**
- The rules text, measured on version 0.4.6 (the same text apart from its first line and one word of the second,
  and without the code lines), headless, the rules text alone with the other levers off: on Sonnet 5.5 the cost
  was 0.832 of the cost without the plugin (interval 0.813–0.851, 18 runs per arm); on Haiku 5.5 1.007
  (0.984–1.031), inside the noise.
- The short block for `claude -p`, measured on Fable 5.2 against the long block it had before (six tasks, 4 runs
  per task and arm): cost 0.936 (0.908–0.964), with the same task results. In interactive sessions the same
  comparison was not decided (0.964, 0.894–1.036, 3 sessions per arm), so interactive sessions keep the long block.
- The code lines: **no harm measured** on six small coding tasks: against the plugin without them the cost stayed
  within the noise on four models in `claude -p` runs and on two models in interactive sessions, and every task
  check passed but one run, which passed on repeat ([6.5](#65-levers-measured-on-their-own)). They add 141
  tokens to the block (measured on the first request in the live test). Like the rest of the block, those tokens
  are written to the cache once per session and then read from it on every later request, at the cache-read price.
  **Their gain is not measured:** none
  of these tasks leaves the model a choice of how much code to write. An
  [independent test by JetBrains](https://blog.jetbrains.com/ai/2026/07/ponytail-skill-claude-tested/) of
  ponytail's fuller rule set (another plugin's text, not this one) found 10.3% lower cost on 80 paired tasks with
  Sonnet 5. This plugin's three lines are a subset of that text, so expect less: about 2% (0–10%) on sessions that
  build new code, nothing on bug fixes, and a small cost on work that writes no code (the text itself, about 0.2 to
  0.7% of a session) (estimates).
- The first request: on an earlier development build, the plugin's own text on the first request (this block and its
  command list) cost 295 to 569 tokens, depending on the model (measured). In this build the code lines add 141
  tokens, the short block in `claude -p` saves 212 tokens on Fable (both measured), and the shorter command list
  saves a little more (not measured).

**What you notice.** Nothing in the interface. The model may read files in ranges more often; after writing code it
may name in one line what it left out.

**Turn it off.** `/usage-saver:profile set rules.enabled false` removes the whole block;
`/usage-saver:profile set rules.code off` removes only the code lines (`rules.code` takes `off` or `min`). `rules.text`
or `rules.textFile` replace the block, code lines included, with your own; `rules.code` then has no effect, and
`/usage-saver:profile` says so. Your own `rules.level`, `rules.code`, `rules.text` or `rules.textFile` wins over the
profile; under `safe` the code lines stay off whatever you set, and the doctor's `code lines` row says so. Under
`strong`, the code lines take the place of the `strong` block's line on scope; a `rules.strongLines` list you set
yourself is sent as you wrote it, scope line included. To give Fable and Mythos the long block in `claude -p` runs
again: `/usage-saver:profile set-cell --class r025 --kind main-headless rules.level=full`.

### 3.2 Long command output: saved to a file, noise folded

**What it does.** When a Bash command prints more than 8,000 characters, the plugin first saves the whole output to a
file, checks it, and only then replaces what the model sees with a view: the file's path, the first and last lines,
lines that look like errors, failures, test counts and exit codes (with line numbers), and a note: search the saved
file or read a range of it instead of running the command again. Progress bars, colour codes and runs of identical
lines are folded. Nothing is lost: the file holds the whole output.

**Never shaped:** viewers and searches on source files, git output that shows code, recursive searches, disassembly,
commands that failed, background tasks, anything under `shape.neverTrim.dirs` (default `src`).

**Why it saves.** Every token of a tool result is written to the cache once and read again on every later request.

**Effect.** Not measured on its own. In the headless tests it fired on the large-document task, together with the
outline and the rules text (see [3.3](#33-document-outline)).

**What you notice.** A long output arrives as a shorter view with a file path.

**Turn it off.** `/usage-saver:profile set shape.bash.enabled false` (folding alone: `shape.noise false`).

### 3.3 Document outline

**What it does.** When the model asks to read a whole Markdown file larger than 24,000 characters or 400 lines, the
plugin returns its first 80 lines plus an outline of its headings with line ranges, and says: read the ranges you
need; repeating this exact read once returns the whole file. A Write that would replace a file the model read only
in part is refused once ("read it fully first"); the same Write again runs. Source code is never outlined.

**Why it saves.** A large reference document read whole stays in the conversation for every later request.

**Effect.** Measured as part of the large-document task (a 62 KB guide, three questions), headless, on 0.5.0: with the
plugin that task cost 0.68 (Haiku), 0.52 (Sonnet), 0.60 (Fable) and 0.85 (Opus, which reads files by command anyway)
of the cost without it. That is the outline, the saved output and the rules text together; on Sonnet the rules text
alone did almost all of it ([3.1](#31-rules-text)).

**What you notice.** The model gets a head and an outline first and then reads sections.

**Turn it off.** `/usage-saver:profile set shape.read.enabled false`. Add `**/*.json` to `shape.read.include` to
outline JSON too.

### 3.4 Session switches

**What it does.** When a session starts, the plugin sets a few Claude Code environment variables for that process,
unless you set them yourself (by any of the routes in [3.14](#314-your-own-settings-win)):

| Variable | Value | What changes |
|---|---|---|
| `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION` | `false` | **Visible:** no grey suggestion of your next prompt after each turn. |
| `CLAUDE_CODE_ENABLE_AWAY_SUMMARY` | `0` | no "while you were away" recap request |
| `CLAUDE_CODE_TOTAL_TOKENS_REMINDER` | `off` | no "tokens left" countdown rows (only Haiku 5.5 had them in our tests) |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` | `1` | **Visible:** no one-line progress text under a running background agent |
| `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` | `1h` | only for an interactive session with agent teams on |

**Why it saves.** Each prompt suggestion is a separate request after every turn that reads the whole conversation
from the cache.

**Effect.** Measured (interactive, no plugin): the hidden requests, almost all of them prompt suggestions, were
15.6% of a session's cost on Haiku 5.5, 12.4% on Sonnet 5.5, 10.7% on Opus 5.5 and 7.7% on Fable 5.2 (6-turn
sessions; the one title request per session is under 1% of the session's cost). The countdown removal: 62 tokens on
Haiku's first request and about 25 tokens on each later one (measured, and arithmetic for the later rows). The other
switches had nothing to remove in these tests.

**What you notice.** No grey prompt suggestion; no progress line under background agents.

**Turn it off.** `/usage-saver:profile set background.suggestions keep` gives suggestions back (likewise
`background.awayRecap`, `background.countdown`, `background.progressSummaries`). The change applies from the next
Claude Code start.

### 3.5 Tool deferral and the agents' skill list

**What it does.** Claude Code sends the description of every tool at the start of each request. The plugin asks
Claude Code to keep five rarely used heavy tools behind its tool search: `Artifact`, `Workflow`, `SendFeedback`,
`ScheduleWakeup`, `ListAgents`. They stay available; the model finds them when it needs one. A `claude -p` run has
only three of them (`Workflow`, `ScheduleWakeup`, `ListAgents`); they are deferred there too, also for the subagents
of such a run. Subagents and teammates also get the skill list with names only, without descriptions; the main
session keeps its full list.

**Why it saves.** Smaller prompt on every request.

**Effect.**
- Measured (interactive): 15.8k to 16.1k fewer prompt tokens on every main request.
- Measured (`claude -p`, Haiku 5.5, six tasks, 18 runs per arm, against the plugin without the headless deferral):
  4,384 fewer prompt tokens on every request; cost 0.947 (0.916–0.980); 18 of 18 task checks passed; the model
  never needed tool search. On Sonnet, Opus and Fable only a version that deferred one tool more was measured: its
  effect was inside the noise ([6.5](#65-levers-measured-on-their-own)). No task needed a deferred tool, so the
  cost of finding one through tool search is not measured.
- The agents' shorter skill list was not measured in the tests cited here (they ran no subagents).

**One case where it costs.** The plugin's tool list makes its own cached start. If your other sessions run without
the plugin and keep the default start warm, a plugin session that starts cold pays for that first write; in our
interactive tests this was earned back after about 10 requests on Haiku, 22 on Sonnet and Opus, and 47 on Fable
(arithmetic on measured first requests). With the plugin on in every session there is no such penalty. `claude -p`
runs have their own cached start in the same way; the first run after this change writes it (not measured on its
own).

**What you notice.** Nothing, unless the model needs one of these tools: it then looks it up first.

**Turn it off.** `/usage-saver:profile set prefix.toolDiet off`; for the main session of `claude -p` runs only:
`/usage-saver:profile set-cell --kind main-headless prefix.toolDiet=off`. `prefix.keepTools` names tools that must
stay in front. `prefix.skillListing keep` gives agents their full skill list.

### 3.6 Parallel subagents in the foreground

**What it does.** When one response of the model starts two or more unnamed subagents at once and does not say
whether they run in the background, the plugin runs them in the foreground: their results come back in the same turn
instead of one notification, and one more request of the main conversation, per subagent. A choice the model made, a
named agent, a teammate, a resumed agent, a single call, or a custom agent type defined to run in the background is
never changed. Inside a subagent with a 1-hour cache, a Bash command it asks to run in the background runs in the
foreground instead (not a server, watcher or other long-running command; Claude Code itself moves a command to the
background after 600 seconds).

**Why it saves.** Each extra wake of the main conversation reads its whole context again.

**Effect.** Not measured in the tests cited here (they ran no subagents).

**What you notice.** A turn that starts several subagents waits for them and then continues.

**Turn it off.** `/usage-saver:profile set foreground.fanOut false`; `foreground.agentBash false` for the Bash part.

### 3.7 Compaction instructions and re-attach

**What it does.** When Claude Code writes its own summary (automatically or after `/compact`), the plugin adds a
seven-part layout to the summary instructions: the scope as given, a table of work items with their evidence, what
was ruled out, a map of the files read, the commands and paths that work, the open items with the next step, and a
do-not-redo list (safety stops kept word for word). If your working folder holds `.usage-saver/compact-keep.md` (your
own "keep" list), its text is added too (at most 1,500 characters; a regular file of at most 64 KB, not a link, not
tracked by git). After a compaction by Claude Code, the plugin attaches the keep list again, together with the
sentences from your own prompts that set a rule (for example "do not change the tests"; at most 20, each at most 300
characters).

**Why it saves.** A summary that keeps paths, ids and decisions avoids re-reading and re-doing work afterwards.

**Effect.** Not measured in the tests cited here (none of them reached a compaction).

**Turn it off.** `/usage-saver:profile set compaction.instructions false`; `compaction.reattach false` for the
re-attach.

### 3.8 Stub compaction (opt-in) and the cold cut (`strong`)

**Stub compaction** (off unless you turn it on: `compaction.onAuto stub`): at an automatic compaction, instead of a
summary, old bulky tool results become one line each that names a file holding the result whole. Only on models it
was tested on (or that you add with `compaction.stubModelsExtra`), only when it frees at least 35% of the context,
never for an error, an image or a result with a `SAFETY-STOP` line. Any doubt: Claude Code's own summary.

**Cold cut** (profile `strong` only): when you come back to an interactive session whose cache already expired, the
plugin stubs old tool results just before the request that would write everything again anyway. Needs the plugin's
own compaction window, so it acts only under `strong` or your own window rule.

Two more compaction parts are in `standard` but are built on the plugin's own window: a one-round wait before Claude
Code's summary when the conversation ends in a batch of tool results, and the stub cut after the model's reply. On
1M-context models they do not act unless a window is set.

**Effect.** Not measured in the tests cited here; stub compaction and the cold cut are opt-in for that reason.

### 3.9 Agent ledger, advice and refuse-once

**What it does.** The plugin keeps a ledger of each agent in the session: size, idle time, whether its cache has
expired. When the main session sends a message to an agent whose cache has expired and whose context is large (from
300,000 tokens; 200,000 for teammates and resumed subagents, 150,000 for those on `r025` models), one line tells it
what this wake costs against a fresh successor started from the agent's handoff file. An agent declares one with a
line `Handoff file: <path>` in its spawn prompt or a message. `/usage-saver:handoff <agent>` prints the prompt for
such a successor.

By default (`resume.refuseOnce with-handoff`), in an interactive session, the first such message to an expired agent
of 200,000 tokens or more that declared a handoff file which exists is refused once, with the same facts; sending it
again goes through. A message that begins with one of the exempt prefixes (`resume.refuseExemptPrefixes`, for
example `SAFETY-STOP` or `SHUTDOWN`) always goes through. For Opus 5.5 and Sonnet 5.5 teammates and resumed
subagents, a line at 300,000 tokens suggests a successor, and one neutral note goes into the agent's own
conversation.

**Effect.** Advice; not measured here.

**What you notice.** Only if you use long-running agents.

**Turn it off.** `/usage-saver:profile set resume.refuseOnce false`; `resume.adviceMinContext null` for the advice
line.

### 3.10 Keep-alive

**What it does.** When an interactive session sits idle on a 1-hour cache, the plugin sends one small request shortly
before the cache expires (at about 54 minutes, or about 57 where Claude Code's own idle compaction may act, see
below): a copy of the idle conversation that asks for the single word OK. It
reads the whole conversation from the cache and so renews it; your conversation is not touched. It runs from 50,000
tokens of context (resumed subagents: 200,000), at most 2 pings per idle period (4 on Opus 5.5 and Sonnet 5.5), 12 per
session and 24 a day. It never pings while a turn runs, in `claude -p`, for teammates, on a 5-minute cache, within
124,000 tokens of the model's window, when your plan's usage figures are missing or at 90% or more (70% when the
figures are older than 15 minutes), or when a ping would cost more than 10% of the re-write it prevents. It pauses
itself when, over the last 30 days, at least 8 idle periods with pings cost more in pings than they saved.

**Can the ping run a tool?** A keep-alive ping is a fork of the idle conversation that asks for the single word OK.
It is sent with the conversation's own tool list, because that is what lets it read the cache, but it cannot use a
tool: Claude Code refuses every tool call such a fork makes before anything runs, in every permission mode tested
(default, with or without an allow rule, accept-edits, bypass-permissions). In tests where the fork was told to run
a command, 52 attempts were refused, none ran, and no dialog was shown. The plugin refuses those calls too, as a
second line, and that check never refused a call of your own conversation or of a subagent. Asked only for OK, the
model never tried a tool (0 in 124 pings). A subagent's keep-alive is a fork of that subagent, which Claude Code
would let run tools, so the plugin refuses each tool call it makes. If the plugin cannot read the session's list of
agents at that moment, it lets the call through rather than risk refusing a real agent; Claude Code's own refusal of
the main session's ping still stands.

**Claude Code's own idle compaction.** Claude Code 2.1.332 compacts an idle interactive conversation on a 1-hour
cache by itself at about 54 minutes, from 200,000 tokens of context (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` changes
that point, never below 100,000), unless `idleCompaction` is `false` in your settings. It fired at 54 minutes in all
7 test sessions where it was on (Haiku and Sonnet). The plugin makes way for it:
- Where that compaction may act on the idle conversation (automatic compaction is on and `idleCompaction` is not
  `false`, or the plugin cannot read that setting; the context is at least 90% of the compaction's threshold; no
  ping has renewed the cache yet in this break), the first ping waits until about 57 minutes, after the moment the
  compaction would have come. If it did not come, that ping still renews the cache before it expires.
- If Claude Code compacts during the break, the plugin sends no more pings for that break and does not count it as
  a cache miss.
- Everywhere else (idle compaction switched off, or a smaller context) the ping comes at about 54 minutes, as
  before.

In the first development build both acted at 54 minutes; on a break of about 108 minutes the second ping then read
the compacted conversation, counted that as a cache miss and switched the keep-alive off (seen once in a test). In
this build the plugin's own tests cover that case: no ping, no miss, nothing switched off. It has not been re-run
in a live session. The plugin does not change your `idleCompaction` setting.

**Effect.** Measured on an earlier 0.5.0 development build (Haiku 5.5, 215,000–266,000 tokens of context, a
66-minute break, 2 sessions per arm, priced as Claude Code prices them, with Haiku's 5-times step above 100,000
tokens). The break and the first request after it cost, against neither the plugin nor Claude Code's idle
compaction: 0.096 with the keep-alive alone (about 90% less), 0.20 with Claude Code's idle compaction alone, 0.24
with both ($0.2546, $0.0245, $0.0513 and $0.0610). The "both" figure was measured before the change above, when the
ping still went at 54 minutes next to the compaction. With the change no ping is sent where the compaction comes,
so such a break should cost what the compaction alone costs (expected from the design, not measured). For a single
return the keep-alive alone was cheaper than the compaction; after a compaction, though, every later request reads
a much smaller conversation, which on Haiku made up the difference from about the second or third request after the
return (arithmetic).

**What you notice.** Nothing, unless you watch your usage.

**Turn it off.** `/usage-saver:profile set keepalive.enabled false`; `keepalive.maxPingsPerDay` limits it.

### 3.11 Any model: the learned model card

**What it does.** The plugin does not need a table of model names. At session start Claude Code tells it the
model's context window and its compaction point; after each response it sees the token counts and Claude Code's own
running cost. From a few clean requests it works out the model's prices and from them its price class, and keeps
that in a model card for the next sessions. A model it has never seen gets every general lever at once (the short
rules text, output shaping, switches, deferral, keep-alive within a worst-case price bound) and its observed window.
Only two things wait for something learned or tested: the longer `full` rules text (it starts with the price class)
and stub compaction (only on models it was tested on, or that you add).

**Effect.** Measured offline on 121 recorded test sessions of four models: the prices were recovered exactly. Live,
with Haiku 5.5 hidden from the plugin's table so that it counted as never seen: in `claude -p` runs the card was
learned at the third request and confirmed at the fourth, the class applied from the fifth, and from the first
request of every later session. In interactive sessions it took longer (confirmed at about the fourteenth request in
that check), because the title request Claude Code sends at the start mixes into the first measurement. Every
confirmed card equalled the list prices. Learning added no request and no token (3 pairs of headless runs, 1 pair of
interactive sessions). For the four models the plugin knows, it confirmed its own table early in the first session
(at the second request in `claude -p` runs).

**Good to know.** Learned prices are Claude Code's estimate, not your bill. A model whose prices Claude Code itself
does not know (a gateway or another vendor) gets no price class and no keep-alive ping unless you give it one:
`models.<id>: {"class": "r05"}` and `stats.pricesPerMTok.<id>` in your config win over what the plugin learned.
Fast-mode prices are not modelled. Haiku 5.5 costs 5 times as much for a request above 100,000 prompt tokens
(measured: the step lies between 99,108 and 100,765); the plugin prices such requests at the higher rate
([3.12](#312-statistics-the-doctor-and-the-audit)) and can tell you when a session runs above it
([3.13](#313-a-notice-on-the-status-line-the-price-step)).

**See what it knows.** `/usage-saver:profile cell --model <id>` prints, after the settings of that cell, four lines on
the model: its id and where the id came from (for example an alias), its class and window; its learned card and
whether Claude Code knew the model; its price per million tokens with the price above a prompt-size step and where
the prices came from; and the gates (stub compaction, the keep-alive's price check, the window the profile asks for).

### 3.12 Statistics, the doctor and the audit

- `/usage-saver:stats`: what a session (or every session since a date: `--since 7d`) cost and what each lever did;
  `--by-agent`, `--by-cell`, `--by-model`, `--levers`, `--json`. `--vs-off` gives an estimate of the bill without
  the plugin, with a range, from a replay of your own usage numbers (below). A lever that did nothing in your
  sessions shows 0 there.
- `/usage-saver:doctor`: the health table. RED only for a broken install or a broken promise; each problem has a fix
  line. `reset <component>` clears a part that switched itself off. A `your values` row lists the settings of yours
  the plugin stood back for ([3.14](#314-your-own-settings-win)).
- `/usage-saver:audit`: one session: what its start prompt was made of, the window and cache lifetime in force, a
  5-minute against 1-hour replay of its agents, and advice with the data line behind it.

All three read only local files. Dollar figures are estimates at list prices.

**Prices by prompt size.** Every dollar figure prices each request at the rate that applies to its own prompt size:
for Haiku 5.5 every part of a request (input, output, cache write and cache read) costs five times as much above
100,000 prompt tokens. This holds for the statistics, the `--vs-off` estimate, the audit, the agent table, the
keep-alive's cost check and the price-step notice. A request whose model has no price yet is named in a note ("price
not learned yet (…): their cost is left out of the dollar figures") and left out of the dollar figures; it is never
shown as $0, and a table row with no priced request shows `n/a`. When Claude Code's own running cost figure was
recorded for every session shown, the totals line ends with "Claude Code's estimate $…" next to the plugin's own
"est $… list price".

**The `--vs-off` estimate.** It replays the token counts of your sessions twice, once with the plugin as it acted and
once without it, and prints both, the saving and its range, then the assumptions behind them. It first compares the
replay with the plugin against the actual bill: when a session is more than 3% off, it gives no estimate, because the
replay does not fit that session. In this build:
- every request is priced at the rate for its own prompt size in both replays, the summary request of a compaction
  and the requests after it included;
- each conversation (the main session, each subagent) is replayed at its own model's window: the one Claude Code
  reported for that model, else the plugin's shipped table, else 1,000,000 marked "assumed" with the reason.
  `--off-window <tokens>` sets the window of the replay without the plugin for sessions that recorded none (capped
  at each model's own window);
- a compaction's summary request costs the context read from the cache, about 7,300 more input tokens and the
  summary's output. The central size of that output comes from a fit on 127 real compaction boundaries, with an
  allowance for thinking tokens; the range runs from a smaller fit with no thinking to a large fixed summary at any
  size. How large a summary is billed on a model that thinks a lot is the least certain part of the estimate;
- a session that switched model part-way is replayed at the model of its first request, and a model with no price
  is left out and named.

It is an estimate, not a measurement: the replay with the plugin is checked against your bill; the replay without
it cannot be checked against anything.

### 3.13 A notice on the status line: the price step

**What it does.** Some models charge more for a request whose prompt is above a size: Haiku 5.5 costs five times as
much for every part of a request above 100,000 prompt tokens (measured, [3.11](#311-any-model-the-learned-model-card)).
In an interactive session whose requests have gone above such a step, the plugin can put one line on Claude Code's
status line:

```
usage-saver: this session's requests are above <model>'s price step (<N>k prompt tokens): they cost <F>x, about
$<X> more than below it so far (an estimate). /compact usually brings the context under it.
```

**When it acts.** From the first request of the main conversation above the model's step, the plugin adds up what
each such request cost over the price below the step (each kind of token at its own rate, list prices, from the
session's own token counts). The line goes up once that sum reaches the larger of $0.50 and 5% of the session's
cost so far (Claude Code's own cost figure where it has one). At most once per session; your next prompt clears
it. Subagents' requests count toward the session's cost, never toward the sum. The step comes from the price entry
the plugin uses for the model: your own `longPrompt` entry ([7.2](#72-settings-you-are-likely-to-touch)), a step it
learned, or its shipped table (there, only Haiku 5.5 has one). A model with no known step or no price gets no line.

**What it never does.** The line is never sent to the model: no message, no request, no token. It never appears in
`claude -p` runs, under `safe` or with the plugin off. A status line set by a plugin while a session sat idle added
no request in a test (2 sessions). The figure is never counted as a saving.

**If you do nothing.** A `/compact` you run while the notice is pending counts as followed. If the third request of
the main conversation after your next prompt is still above the step and you did not compact, the notice counts as
ignored (the requests of the turn that raised it do not count). After three ignores in a row it sleeps for 30 days.
If the context falls under the step without a `/compact` of yours, neither counts. The counts are kept in
`hints/state.json` in the data folder (ids, counts and times only).

**Effect.** Not measured: neither how often people compact after it nor what that saves. The dollar figure is an
estimate at list prices.

**Turn it off.** `/usage-saver:profile set hints.enabled false`. In `config.json`, `hints.off` lists notices to skip
(`["price-step"]`); `hints.minUsd` (0.5), `hints.minShare` (0.05), `hints.ignoreLimit` (3) and `hints.sleepDays` (30)
set the threshold, the ignores before it sleeps and the length of the sleep. `/usage-saver:profile` shows a `hints:`
line with the values in force.

### 3.14 Your own settings win

**What it does.** Before it sets any of its switches ([3.4](#34-session-switches)), the plugin checks whether you
decided that thing yourself, by any route Claude Code reads. If you did, it sets nothing there, whatever the profile
or a policy rule asks, and records where your value came from (names and places, never the value).
`/usage-saver:profile` shows such a switch as `yours (<where>): left alone`; the doctor lists them in its `your
values` row.

| The plugin's switch | What counts as your choice |
|---|---|
| Compaction window `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (set only under `strong` or a window rule of yours) | the variable itself; `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`; `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` or `CLAUDE_CODE_DISABLE_1M_CONTEXT` set to anything but empty, `0`, `false`, `no` or `off`; the settings `autoCompactWindow`, `modelSettings.<model>.autoCompactWindow` and `autoCompactEnabled: false`; `--autocompact` on the command line; a window set with `/autocompact`; for one subagent, its definition's own `autoCompactWindow` (below) |
| Subagents' cache lifetime `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` | the variable itself; the setting `subagentPromptCacheTtl`; the main conversation's lifetime (`CLAUDE_CODE_PROMPT_CACHE_TTL`, the setting `promptCacheTtl`); `ENABLE_PROMPT_CACHING_1H`, `FORCE_PROMPT_CACHING_5M`, and `ENABLE_PROMPT_CACHING_1H_BEDROCK` (deprecated by Claude Code, still respected) |
| Prompt suggestions, away recap, countdown, progress summaries | the variable itself, in your shell or in the `env` block of your settings; the settings `promptSuggestionEnabled`, `awaySummaryEnabled`, `totalTokensReminder` |

A variable set in the `env` block of your settings counts like one set in your shell, for every switch.

**How `--autocompact` is seen.** On Linux the plugin reads the command line of the Claude Code process. Where it
cannot (macOS and Windows offer no such file, or the read fails), it goes by Claude Code's own report of the window
in force at session start: a window from a settings key, the variable or a number given to `--autocompact` shows
there as set, and the plugin leaves it. When that report cannot be read either, the plugin sets no window.
`/autocompact` saves its window in your settings (`modelSettings.<model>.autoCompactWindow`, per Claude Code's
documentation), where the plugin finds it at the next session start. Within a session in which the plugin has already
set its window, Claude Code lets that variable win over a `/autocompact` you run (also per the documentation; not
tested).

**The one known miss.** `--autocompact auto` shows in that report the same as nothing set. So on a host where the
command line cannot be read (macOS, Windows), `strong` or a window rule of yours sets its window over your
`--autocompact auto`; `/usage-saver:profile` and the doctor say when this happened. The way out: put your choice in
the variable `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or in a settings key such as `autoCompactWindow`, which the plugin
always sees, or use `standard`, which sets no window.

**An agent's own window.** Where the plugin sets a window, the whole Claude Code process has that one compaction
point, and the plugin holds back the automatic compaction of a subagent whose cell asks for a larger window (for
example one on a model of another price class) until it reaches that window. A subagent definition with its own
`autoCompactWindow` (in `~/.claude/agents/<type>.md` or `<project>/.claude/agents/<type>.md`) replaces the cell's
value for its agents; the plugin reads it as Claude Code does (a plain number of at least 100,000) and records that
it respected it. A value Claude Code does not read has no effect, and the plugin says so once per agent type. A
teammate is never held back: Claude Code compacts it at the lower of the process window and its own. **Limit:** for
an agent that comes from another plugin, from inline `--agents` JSON or from managed settings, the plugin cannot see
the agent's own `autoCompactWindow`, so a lower value set there is not respected: the plugin holds that agent's
compaction back until its cell's window, as for any subagent (for a plugin's agent it says so once per agent type).

**One exception: an agent definition's cache lifetime.** When the plugin sets the subagents' cache lifetime
(interactive sessions with agent teams on, [3.4](#34-session-switches)), that variable takes precedence over an agent
definition's own `experimental.cacheTtl`, by Claude Code's order; the plugin does not check for it and does not log
it. To keep a definition's own lifetime, set `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` or `subagentPromptCacheTtl`
yourself.

**Changed in this build.** `DISABLE_AUTO_COMPACT=0` (also `false`, `no`, `off`) used to count as your choice; it now
counts as not set, because Claude Code reads these values as "compaction stays on" (measured, below). If you set it
that way and use `strong` or a window rule, the plugin's window now applies. Any other value counts as your choice,
even one Claude Code reads as on (such as `2`): then the plugin only leaves a saving unused.

**Measured** (Claude Code 2.1.332, Linux, Haiku 5.5, `claude -p`, 2 runs per case unless marked): Claude Code
reported a number given to `--autocompact` like a settings key (four more forms, 1 run each) and
`--autocompact auto` like nothing set. A window variable that a plugin sets at session start won over
`--autocompact`, so the check above is needed. With the command line made unreadable in a test copy of the plugin
under `strong`, a number given to `--autocompact` was left alone, and without the flag the window was set.
`DISABLE_AUTO_COMPACT` set to `0` left compaction on, and so did `false`, `no`, `off` and `2` (1 run each); `1`
turned it off, and so did `true` and `yes` (1 run each). **Not tested:** interactive sessions, macOS and Windows
themselves (a code change stood in for them), 200K-context models, an `/autocompact` run during a session, managed
settings as the source.

**Turn it off.** Nothing to switch: to let the plugin set one of its switches, remove your own value.

### 3.15 Examined and not built

- **A ping during a long tool call** (to keep a 5-minute cache warm): in tests the ping went for the pending command
  in 7 of 8 Haiku runs (refused, then paid 583–822 output tokens for it); the saving was seen in one run only. Not
  built.
- **Switching a 5-minute cache to 1 hour after a pause:** the 1-hour cache cannot read the 5-minute entries; the
  switch re-writes everything at the 1-hour price. Not built.
- **Shortening the main session's agent list:** Claude Code has no setting a plugin can use for it at session start.
  Not built.
- **Moving the listings behind a cache marker:** a first start would lose the shared cached block. Recorded for a
  later release.
- **A "start a new session" notice:** it would be the compaction window by another route. Not built.
- **An earlier compaction for Haiku in the default profile:** it would move the compaction point, which the default
  profile never does.
- **The cold cut without its 35% floor, and at a model switch:** waits for a quality check. Not built.
- **An effort governor** (which held some agents at a lower effort level): removed, so that the plugin never touches
  effort.
- **A longer set of code lines** (five lines instead of the three that shipped, closer to ponytail's fuller text):
  in the same test it did harm: Sonnet 5.5 wrote 1.140 times the output (1.050–1.228) and Opus 5.5 cost 1.031
  times as much (1.012–1.051). Not shipped.
- **Skipping Claude Code's idle compaction so that the cheaper keep-alive bridges the break instead:** it would
  override your setting. Not built.

## 4. Planned for 0.5.0, not in this build yet

None of this is in the code of this build. Each item is being built or reviewed; names, defaults and numbers can
change before the release.

- **A cache-lifetime choice for the main conversation** (`keep`, `5m`, `1h` or `auto`; default: unchanged). `auto`
  would pick a 5-minute cache for `claude -p` runs only when the recent runs came back to back. A 5-minute cache for
  headless runs, measured against the default profile: 28.8% (Haiku), 31.0% (Sonnet), 29.4% (Opus) and 32.6% (Fable)
  cheaper when runs follow each other within 5 minutes; 4.4% dearer on Sonnet (1.017–1.070) with more than 5 minutes
  between runs. So it would stay off by default.
- **Advice from your own records.** Doctor, audit and stats rows that show where your sessions lose money (for
  example idle compaction switched off, a cache lifetime that does not fit how you pause, the size of your session
  start), shown as an opportunity and never counted as a saving. For sizes, see the long-session estimates in
  [6.4](#64-long-sessions-and-idle-breaks).
- **A second status-line notice** (interactive only), beside the price-step notice of
  [3.13](#313-a-notice-on-the-status-line-the-price-step): one line when you come back to a session whose cache has
  expired while you were away and compacting first would be cheaper at once. Under about 130,000 tokens of context a
  `/compact` after the cache expired costs more than it saves (estimate, arithmetic), so it would not show there.
- **A skill-list budget for the main session** (off by default). Measured on one setup with 33 skills: 1,124 / 2,519
  / 3,776 fewer tokens on the first request at 16,000 / 12,000 / 8,000 characters, every skill name kept. Whether the
  model still picks the right skill is not measured.
- **A price-step guard in `strong`:** keep a compaction's summary request under a model's price step. Not measured.

## 5. Profiles and the optional hunter pack

| Profile | What it is |
|---|---|
| `standard` (default) | Every lever of section 3 that does not move the compaction point and is not opt-in: rules text with the code lines, output shaping and outline, the session switches, tool deferral (interactive and `claude -p`), the agents' names-only skill list, parallel subagents in the foreground, compaction instructions and re-attach, the agent ledger with its advice, refuse-once for agents that declared a handoff file, keep-alive, the price-step notice. |
| `strong` (opt-in) | `standard`, plus: an earlier compaction point (the window: 433,000 tokens; 333,000 for `r10` models), the `full` rules text for every model of a known class and a `strong` one for Fable and Mythos at `xhigh` / `max` effort (where the code lines take the place of its line on scope, unless you set `rules.strongLines` yourself), tighter output shaping for all agents, the cold cut, removal of optional tools an agent shows no need of, refuse-once for every large agent whose cache expired, handoff notes to long-running agents at 250,000 and 400,000 tokens (Opus and Sonnet 5.5: 250,000 and 300,000), a note when an agent's prompt names large files. |
| `safe` | `standard`'s simplest parts only: rules text (without the code lines), output shaping and outline, the background switches, records. Nothing that answers a compaction, changes the tool list or a tool call, gives advice, shows a notice or pings. |
| `off` | No lever acts; the plugin keeps counting (so you can compare with `--vs-off`). |

Switch with `/usage-saver:profile standard`, `strong`, `safe` or `off`. A profile change applies to agents and
sessions that start after it.

**What `strong` gains and what it costs.** Without a window, Claude Code compacts near its own point: about 967,000
tokens on 1M-context models and about 167,000 on 200K models (the doctor shows the point Claude Code reports for your
model). A long session therefore pays, on every request near the end, for reading a context of up to 967,000 tokens
from the cache. With `strong`'s 433,000-token window, compaction comes at about 400,000 and every later request reads
less. On long sessions this adds about 23 to 40 percentage points of saving (estimate, from replaying the token
records of one account's long sessions). The cost: more compactions, each a summary request, and after each one the
model works from a summary instead of the full history. We have not measured `strong` on test sessions; its quality
cost is a guess (5–15%). Try it on one real piece of work and compare.

**What leaving the window out of `standard` costs.** Earlier development builds set this window in the default
profile, where it was most of the estimated saving on long sessions. 0.5.0 moved it to `strong`, so `standard`
saves less there, and the parts built on the plugin's own window rest: the one-round wait and the cut after the reply
([3.8](#38-stub-compaction-opt-in-and-the-cold-cut-strong)), the cold cut, and a stub rule (it then acts at Claude
Code's point). To get the window under `standard`, use `strong`, or add the two rules of
`config/examples/keep-window.overlay.json` to your `policy.json` (they act under every profile, `safe` included). A
window of your own ([3.14](#314-your-own-settings-win)) wins over both.

**The hunter pack** (off by default): support for one multi-agent security-review workflow whose agents are named
`hunter-…` (its own rules text, its marker lines kept in output views, a guard on how those agents are started).
`/usage-saver:profile pack hunter on` turns it on, `/usage-saver:profile pack` shows its state. With it off, nothing
hunter-specific acts.

## 6. The numbers in full

### 6.1 How we measured

Every number below that says **measured** comes from runs with the plugin (or one of its parts) on and off, made on
27 November 2026 with
Claude Code 2.1.332, on one Linux machine and one subscription account whose cache lifetime was 1 hour. The tasks are
six small, generated coding tasks (3–7 requests each, up to about 91,000 tokens of context), listed below. Each run
ends with an automatic check of the task. The cost is Claude Code's own cost figure (it equalled the captured token
counts priced at list prices in every run). Effort was the account's own setting (medium on Haiku and Sonnet, xhigh
on Opus and Fable), identical with and without the plugin in every request. A range is a 95% bootstrap interval.
Everything else is an **estimate**, with what it rests on.

The six tasks: answer three questions about a 62 KB Markdown guide; make three edits in a Python file; find the real
callers of a function in a package; rename a function across a package; count the errors in a log file; add a section
to a Markdown handbook.

### 6.2 Headless runs (`claude -p`)

Build: an earlier 0.5.0 development build, default profile, against no plugin. It did not yet have the headless tool
deferral, the code lines or the short rules text for headless Fable and Mythos: those were measured on their own
([6.5](#65-levers-measured-on-their-own)) and are not in this table. The learned model card also came later and
adds no request and no token (measured, [3.11](#311-any-model-the-learned-model-card)).
Six tasks; 3 runs per task and arm (18 per arm); Fable 1 run per task (6 with, 5 without), with an interval from
resampling the tasks; 366 runs in this test series (all its arms), every check passed.

| Model | Cost with plugin / without | Saving |
|---|---|---|
| Haiku 5.5 | 0.927 (0.895–0.960) | 7.3% (4.0–10.5%) |
| Sonnet 5.5 | 0.799 (0.776–0.824) | 20.1% (17.6–22.4%) |
| Opus 5.5 | 0.944 (0.906–0.979) | 5.6% (2.1–9.4%) |
| Fable 5.2 | 0.830 (0.684–0.993) | 17.0% (0.7–31.6%), wide: one run per task |

Version 0.4.6, measured the same way earlier that day, gave 0.930, 0.813, 0.915 and 0.875: the same within the
noise.

**Where it comes from.** Most of it is the large-document task: there the runs with the plugin cost 0.68 (Haiku),
0.52 (Sonnet), 0.85 (Opus) and 0.60 (Fable) of the runs without. Without that task (0.4.6 tests, five tasks): Haiku
1.029 (0.998–1.062), i.e. **no saving, possibly 3% dearer**; Sonnet 0.913 (0.895–0.931); Opus 0.930 (0.910–0.952);
Fable 0.961 (0.926–1.000). How often your own work reads a large document whole decides much of your saving.

**The plugin's fixed cost.** The first request is 295 tokens larger on Haiku (rules text and command list, minus the
countdown), 355 on Sonnet and Opus, 569 on Fable (the longer text) (measured in every run). On very short runs where
nothing else applies, this is about 1–2% of a run (arithmetic). In this build the code lines add 141 tokens and the
short rules text saves 212 tokens on Fable (both measured, [6.5](#65-levers-measured-on-their-own)); the
shorter command list saves a little (not measured).

**With an API key** (5-minute cache; arithmetic, every write of these runs re-priced at 5-minute prices): Haiku
0.963, Sonnet 0.807, Opus 0.934 of the cost without the plugin.

### 6.3 Interactive sessions

Build: version 0.4.6 (the unpublished build this one grew from), default profile, against no plugin. The six tasks as
six turns of one session; 3 sessions with and 3 without per model; every check passed. The parts of the default
profile that acted here work the same way in this build: the rules text is the same apart from its first line and one
word of the second, and the compaction window, which 0.5.0 removed from the default, never came into play (no session went
above 91,000 tokens). This build adds the code lines, measured on their own in interactive sessions on Haiku and
Sonnet ([6.5](#65-levers-measured-on-their-own)); the build as a whole was not re-measured interactively.

| Model | Cost with plugin / without | Saving | Hidden requests without the plugin (share of cost) |
|---|---|---|---|
| Haiku 5.5 | 0.632 (0.505–0.758) | 36.8% (24.2–49.5%) | 15.6% |
| Sonnet 5.5 | 0.575 (0.453–0.731) | 42.5% (26.9–54.7%) | 12.4% |
| Opus 5.5 | 0.730 (0.574–0.922) | 27.0% (7.8–42.6%) | 10.7% |
| Fable 5.2 | 0.672 (0.527–0.892) | 32.8% (10.8–47.3%) | 7.7% |

A plugin that does nothing (a control) cost 1.026 (Haiku) and 1.081 (Sonnet), both inside the noise.

**Where it comes from** (Sonnet, arithmetic split of the measured difference): the smaller tool list on every request
after the first, 7.4% of a session without the plugin; no prompt suggestions, 7.4%; the first request, 0.4%; the rest,
27.3%, is how the model read the large guide (in parts instead of whole). In sessions without such a read you would see
mainly the fixed parts: about 21% (Haiku), 15% (Sonnet), 19% (Opus) and 11% (Fable) of a session without the plugin
(arithmetic estimate). The prompt-suggestion part on Opus and Fable is an upper value (no separate arm there).

**Cold start.** When a plugin session starts with its own cache cold while sessions without the plugin have kept the
default start warm, its first request costs more; the smaller prompt earns it back after about 10 requests (Haiku), 22
(Sonnet, Opus) and 47 (Fable) (arithmetic on measured first requests). These sessions had 19–29 requests, so on Fable
the deferral alone did not earn back a cold start within one session; the other parts did.

### 6.4 Long sessions and idle breaks

**Long sessions were not measured with the plugin on against off.** What we can say:
- **Measured, one idle break** (Haiku 5.5, 215,000–266,000 tokens of context, 66 minutes idle, 2 sessions per arm, on
  an earlier 0.5.0 development build, before the keep-alive made way for idle compaction):

  | Arm | Break and first request after it | Against neither |
  |---|---|---|
  | Neither the plugin nor Claude Code's idle compaction | $0.2546 ($0.2427–0.2666) | 1 |
  | Keep-alive alone | $0.0245 ($0.0244–0.0246) | 0.096 (about 90% less) |
  | Claude Code's idle compaction alone | $0.0513 ($0.0501–0.0525) | 0.20 |
  | Both, as built in the first development build (ping at 54 minutes) | $0.0610 ($0.0605–0.0614) | 0.24 |

  The ranges are the two sessions' lowest and highest. The last row was measured before this build's change; with
  it, no ping goes out where the compaction comes, so that case should cost what the compaction alone costs
  (expected, not measured). A Sonnet 5.5 pair (one session each) showed the same pattern: $0.048 with the keep-alive
  alone, $0.229 with the idle compaction alone.
- **Estimates**, each from replaying the token records of one account's long sessions (not a measurement, and not
  your sessions):
  - the default profile on long sessions: about 5 to 19% saving (this includes switching prompt suggestions off);
    with prompt suggestions given back, about 2 to 10%;
  - the `strong` profile's compaction window: about 23 to 40 percentage points more;
  - Claude Code's own idle compaction, for someone who has switched it off (`"idleCompaction": false`): switching it
    back on would save about 21% (18.5–22.6%) of a long session's cost. This is advice: the plugin does not change
    that setting;
  - with an API key (5-minute cache by default), a 1-hour cache for the main conversation would cost about 47%
    (45.0–47.5%) less than the 5-minute bill on long interactive sessions; short sessions often lose with 1 hour.
    You choose this in Claude Code's own settings; the plugin does not set it.
- The parts that grow with length: the smaller tool list (about 16,000 tokens less on every main request, measured)
  and the prompt suggestions (each one reads the whole context after every turn, measured) save more the longer the
  session runs.

### 6.5 Levers measured on their own

Each was measured on the same six tasks against the plugin without that one change (not against no plugin), with
the cost as Claude Code reports it; the build as a whole was not re-measured.

**Tool deferral in `claude -p` runs** (18 runs per arm; Fable one run per task, interval from resampling the tasks):

| Model | Tools deferred | Prompt tokens on every request | Cost with / without |
|---|---|---|---|
| Haiku 5.5 | the three that ship | −4,384 | 0.947 (0.916–0.980) |
| Sonnet 5.5 | four (one more than ships) | −5,282 | 0.995 (0.964–1.028) |
| Opus 5.5 | four | −5,282 | 0.969 (0.938–1.003) |
| Fable 5.2 | four | −5,282 | 0.982 (0.916–1.065), 6 runs per arm |

Every task check passed in every arm; tool search was called in none of these runs (0 of 18 with the three tools,
0 of 60 with four), because no task needed a deferred tool. For the three tools that ship, arithmetic from the
measured sizes gives about 1.9% (Sonnet), 2.0% (Opus) and 0.9% (Fable) of a run of these tasks (estimate).

**The code lines** (cost with them / without them):

| Model | Mode | Per arm | Cost with / without |
|---|---|---|---|
| Haiku 5.5 | `claude -p` | 18 runs | 0.986 (0.956–1.018) |
| Sonnet 5.5 | `claude -p` | 18 runs | 1.020 (0.963–1.086); 0.988 (0.955–1.018) with one run's cold cache start re-priced as warm (arithmetic) |
| Opus 5.5 | `claude -p` | 18 runs | 1.007 (0.987–1.027); after the first 12 runs it stood at 1.021 (1.002–1.040) |
| Fable 5.2 | `claude -p` | 12 runs | 0.981 (0.942–1.022) |
| Haiku 5.5 | interactive | 3 sessions | 1.010 (0.943–1.084) |
| Sonnet 5.5 | interactive | 3 sessions | 0.971 (0.927–1.015) |

Every task check passed except one Haiku run (an edit in the wrong place), which passed in 3 of 3 repeats. Fixed
cost: 141 tokens on the first request, 0.6–0.7% of these short runs. The gain cannot show here: none of the six tasks
lets the model choose how much code to write, and none feeds bad input, so whether the lines trim input handling is
not tested either. The five-line variant that did not ship: Sonnet output 1.140 (1.050–1.228), Opus cost 1.031
(1.012–1.051). The new wording ("the user"): Haiku 1.007 (0.978–1.039), Sonnet 0.996 (0.960–1.028), one token more.

**The short rules text for `claude -p`** (Fable 5.2, short block against the long one it had before):

| Mode | Per arm | Cost short / long | Task checks |
|---|---|---|---|
| `claude -p` | 24 runs (4 per task) | 0.936 (0.908–0.964) | 24 of 24 in each arm |
| interactive | 3 sessions | 0.964 (0.894–1.036): not decided | 18 of 18 in each arm |

In `claude -p` 212 tokens of it are the shorter text itself; the rest came from fewer requests (0.916) and less
output (0.832). The same files changed in both arms. Mythos, which gets the same text by the same rule, was not
tested. Interactive sessions keep the long block.

**The keep-alive ping and tools** (interactive, 25 sessions, Haiku 5.5 and Sonnet 5.5; forks told to run a
command): without the plugin's own check, 52 tool calls in four setups (default mode with an ask rule: 19; default
mode with an allow rule: 6; bypass-permissions: 21; accept-edits with Write: 6): none ran; Claude Code refused each in
2 to 18 ms and showed no dialog. With the plugin's check: 86 of 86 such calls refused before they reached Claude
Code; 0 of 18 calls of the main conversation (6) or of a real background subagent (12) made while a ping was out
were refused. Not tested: other Claude Code versions; the auto, dontAsk and plan modes; tools other than Bash and
Write.

**The keep-alive and idle compaction after the change:** covered by the plugin's own tests (a compaction during the
break: no further ping, no cache miss counted, nothing switched off), not by a live session.

### 6.6 Results that are not in the plugin's favour

- Headless Haiku without the large-document task: 1.029 (0.998–1.062): no saving, possibly 3% dearer.
- Headless Haiku with an API key (arithmetic): 0.963, a saving of 3.7%.
- Keep-alive together with Claude Code's idle compaction, as built in the first development build: $0.0610 against
  $0.0513 for the compaction alone, 19% more for that break; on a break of about 108 minutes the second ping counted
  as a cache miss and switched the keep-alive off. Later builds change both; the change was not measured live
  ([3.10](#310-keep-alive)).
- A 5-minute cache for spaced headless Sonnet runs (planned knob, [section 4](#4-planned-for-050-not-in-this-build-yet)):
  4.4% dearer (1.017–1.070). An earlier estimate had said about 4% cheaper: it had the wrong sign.
- Headless deferral on Sonnet, Opus and Fable: inside the noise (measured with one tool more than ships).
- The code lines: no gain shown (none was possible on these tasks); on Sonnet `claude -p` 1.020 (0.963–1.086) as
  run; on Opus 1.021 (1.002–1.040) after 12 runs, wholly above 1, and 1.007 (0.987–1.027) after 18; one failed Haiku
  check that passed on repeat.
- The five-line code text: harm (Sonnet output +14%, Opus cost +3.1%), so it did not ship.
- The short rules text in interactive Fable sessions: not decided (0.964, 0.894–1.036).
- A cold plugin start on Fable did not earn back its first request through the smaller prompt within a 6-turn session.
- The rules text alone on Haiku: 1.007 (0.984–1.031), inside the noise.
- A plugin that does nothing cost +1.7% on Haiku headless (1.001–1.034): perhaps the hooks themselves cost a little
  there.

### 6.7 What these measurements cannot show

Six small tasks, one machine, one account, one Claude Code version, one day. Sessions of 3–29 requests and at most
91,000 tokens: no compaction, no long session, no subagents or teams, no real 54-minute wait for most tests. One task
type (a large document read whole by default) carries a large share of the result; how often your own work does that
is not known. Quality was checked only by the tasks' pass checks. Every run had a 1-hour cache (a 5-minute or API-key
setup was only re-priced by arithmetic: for interactive sessions with every write at 5-minute prices, Sonnet 0.565,
Opus 0.712, Fable 0.671 of the cost without the plugin). Effort was the account's setting; other effort levels were not
tested. Other sessions ran on the same account during the tests (checked per run through the cache reads, not
controlled). The later changes were each measured against the plugin without that one change, or only in the
plugin's own tests (the keep-alive's way with idle compaction, the price-step notice), or not at all (the new
`--vs-off` replay is an estimate by design); the build as a whole was not re-measured against no plugin. The ping
tests used forks sent seconds after a turn in small fresh conversations, not the plugin's own ping after a real
54-minute wait. How Claude Code reports a window you set was measured in `claude -p` runs of one model only. Your
saving can be larger or smaller; `/usage-saver:stats --vs-off` estimates your own.

## 7. Configuration

### 7.1 Where things live

- **Data folder:** `~/.claude/plugins/data/usage-saver-usage-saver/` (under `CLAUDE_CONFIG_DIR` if you set it;
  `USAGE_SAVER_DATA_DIR` moves it). It holds `config.json`, `policy.json`, the records, the model cards, saved
  outputs and the notices' counts (`hints/state.json`).
- **Shipped defaults:** `config/defaults.json`, `config/policy.standard.json`, `config/policy.strong.json` in the
  plugin.
- **Order for one knob in one cell (later wins):** the shipped default → the profile's rules → your key in
  `config.json` (written by `/usage-saver:profile set`) or in `USAGE_SAVER_CONFIG` (inline JSON or a file path) →
  your rules in `policy.json` → limits no rule lifts (for example `safe`'s off values).
- **For one session:** `USAGE_SAVER_PROFILE=off|standard|strong|safe` picks the profile, `USAGE_SAVER_SAFE=1` runs
  `standard` or `strong` as `safe`, `USAGE_SAVER_DISABLE=1` makes the plugin inert.
- A wrong value is reported (by `/usage-saver:profile`, the doctor and the session-start record) and the default is
  used. A file that cannot be read keeps the rules text, shaping and switches off until it is fixed.

### 7.2 Settings you are likely to touch

Set one with `/usage-saver:profile set <key> <value>`; remove your value with `/usage-saver:profile unset <key>`.

| Key | `standard` | `strong` | `safe` | What it does |
|---|---|---|---|---|
| `background.suggestions` | `off` | `off` | `off` | `keep` gives prompt suggestions back |
| `background.progressSummaries` | `off` | `off` | `off` | `keep` gives agent progress lines back |
| `rules.enabled` | `true` | `true` | `true` | the rules text |
| `rules.level` | `lite`; `full` for `r025` (not in the main session of `claude -p` runs) | `full`; `strong` for `r025` at xhigh / max; `lite` for `unknown` | as `standard` | which rules text |
| `rules.code` | `min`; `off` for agents that only read, plan or check (`min` again where the agent's type says it builds) | as `standard` | `off` | the three code lines (`off` or `min`) |
| `shape.bash.minChars` | 8000 | 8000 | 8000 | output size (characters) that is saved to a file |
| `shape.bash.tight` | `true` for agents under 100k context | `true` for all agents | as `standard` | a 4,000-character threshold for agents |
| `shape.noise` | `true` | `true` | `true` | fold progress bars and repeats |
| `shape.read.minChars` | 24000 | 24000 | 24000 | document size that gets an outline |
| `shape.neverTrim.dirs` | `["src"]` | `["src"]` | `["src"]` | folders never shaped |
| `prefix.toolDiet` | `defer` (interactive and `claude -p`) | as `standard`; `keep-list` for agents | `off` | tool deferral |
| `prefix.keepTools` | `[]` | `[]` | `[]` | tools always kept in front |
| `prefix.skillListing` | `names-only` for agents, `keep` for the main session | same | `keep` | the agents' skill list |
| `foreground.fanOut` | `true` | `true` | `false` | parallel subagents in the foreground |
| `foreground.agentBash` | `true` | `true` | `false` | a subagent's background Bash in the foreground |
| `compaction.instructions` | `true` | `true` | `false` | the summary layout |
| `compaction.reattach` | `true` | `true` | `false` | re-attach after a compaction |
| `compaction.onAuto` | `native` | `native` | `native` | `stub` turns stub compaction on |
| `compaction.onCold` | `off` | `results` (interactive, from 100k) | `off` | the cold cut |
| `window.tokens` | not set | 433000; 333000 for `r10` | not set | compaction window |
| `keepalive.enabled` | `true` (interactive main, resumed subagents) | same | `false` | the keep-alive |
| `keepalive.maxPingsPerDay` | 24 | 24 | — | pings a day, all sessions |
| `keepalive.stopAtUsagePercent` | 90 | 90 | — | no ping above this usage |
| `resume.adviceMinContext` | 300000; 200000 for teammates and resumed subagents (150000 for `r025` ones) | same | — | context from which a costly wake gets advice |
| `resume.refuseOnce` | `with-handoff` | `true` | `false` | refuse a costly wake once |
| `hints.enabled` | `true` | `true` | — (no notice under `safe`) | the price-step notice on the status line |
| `telemetry.enabled` | `true` | `true` | `true` | local records |

The notice has four more keys: `hints.minUsd` (0.5) and `hints.minShare` (0.05) set its threshold, the larger of the
two; `hints.ignoreLimit` (3) and `hints.sleepDays` (30) set how many ignores in a row put it to sleep and for how
long; `hints.off` lists notices to skip (`["price-step"]`).

For a model the plugin cannot price, add to `config.json` in the data folder an entry `"models": {"<model id>":
{"class": "r05"}}`, or its prices under `"stats": {"pricesPerMTok": {"<model id>": {"input": …, "output": …,
"cacheWrite5m": …, "cacheWrite1h": …, "cacheRead": …}}}` (dollars per million tokens). For a model whose price rises
above a prompt size, add `"longPrompt": {"abovePromptTokens": …, "input": …, "output": …, "cacheWrite5m": …,
"cacheWrite1h": …, "cacheRead": …}` inside that entry. Your entry wins over what the plugin learned.

### 7.3 Your own rules: `policy.json`

Rules for particular cells go in `<data folder>/policy.json` (`{"version": 1, "rules": [...]}`); later rules win.

```json
{ "version": 1, "rules": [
  { "id": "my-window", "when": { "class": ["r10"] }, "set": { "window.tokens": 333000 } },
  { "id": "quiet-agents", "when": { "kind": ["subagent-oneshot"] }, "set": { "shape.bash.minChars": 4000 } }
] }
```

Conditions: `class`, `family`, `model`, `kind`, `effort` (read only), `ctx` (bands `0-50k` … `700k+`), `requests`,
`agentType`, `name`, `teams`. `/usage-saver:profile set-cell --class r10 window.tokens=333000 --id my-window` appends a
rule after checking it; `/usage-saver:profile cell --model claude-opus-5-5 --kind main-interactive` shows every knob of
one cell and the rule that set it, then four lines on that model ([3.11](#311-any-model-the-learned-model-card));
`/usage-saver:profile table` shows every cell that differs from the base;
`/usage-saver:profile reset <rule id>` removes one of your rules. Patterns in `agentType` and `name` use a small safe
syntax (literals, `[a-z]` classes, `.`, `.*`, `^`, `$`, `a|b`). Examples ship in `config/examples/`.

## 8. Questions

### Does it change the quality of the answers?

Every task check passed with and without the plugin (366 headless runs on a 0.5.0 build, 216 on 0.4.6, 6 turns × 3
sessions per arm and model interactive). That is the only quality measure we have. The rules text changed how much
the models thought, with no setting touched: in 0.4.6 headless runs, Opus 5.5 used 0.66 times the thinking tokens
(0.54–0.81) and Fable 5.2 1.45 times (1.12–1.88); in interactive sessions thinking was lower with the plugin on all
four models, not separated from the task. The default text does not mention thinking; it is about acting once the
evidence is there and reading files in parts.

No line of any rules block tells the model to think, plan or check less, or to stop early (from the code).

The code lines change the code you get by design: less unrequested code, and a line saying what was left out. Their
last line says that nothing in them trims input checks, error handling, security checks, accessibility or tests.
In their test every task check passed but one run that passed on repeat (252 headless runs and 12 interactive
sessions over all arms); none of the tasks fed bad input, so that last line is not tested. Thinking moved with them
in one cell (interactive Sonnet: 0.535 times the thinking tokens, 0.335–0.803); in the others the interval included
1 once all runs were counted.

If you see a quality change on your work, `/usage-saver:profile set rules.code off` removes the code lines and
`/usage-saver:profile set rules.enabled false` removes the whole text; everything else stays.

### Why not compress more?

Because the plugin keeps three rules before saving: never break a session, never lose information (whatever is
trimmed stays in a file the model can read), never touch effort, thinking or the model. Levers that lost money in a
test, or whose effect could not be shown, were left out or made opt-in ([3.15](#315-examined-and-not-built)).

### Why is my saving smaller than the table?

The table comes from six short tasks, one of which reads a large document whole without the plugin; that one task
carries a large share of the result. If your sessions are mostly code edits and short outputs, expect mainly the
fixed parts (in our tests about 11–21% of an interactive session, an estimate; headless, from no saving to 8.7%,
measured). Opus reads files by command anyway, so there is less to gain. The first request of a plugin session costs
a little more (295–569 tokens on an earlier development build, plus 141 for the code lines in this one). The code
lines save nothing on bug fixes and cost their 141 tokens on work that writes no code. On an API key with a 5-minute
cache, keep-alive never pings.
`/usage-saver:stats --vs-off` estimates your own figure.

### Subscription or API key?

- **Dollars:** stats show list prices. On a subscription that is not your bill; it is a measure of usage against
  your plan's limits.
- **Cache lifetime** (Claude Code's documentation): within a subscription's included usage, the main conversation
  gets a 1-hour cache; with an API key, a cloud provider or usage credits, 5 minutes unless you choose otherwise in
  Claude Code's settings.
- **Keep-alive** acts only on a 1-hour cache and only when usage figures are readable, so with an API key it does
  not ping.
- All our measurements used a subscription with a 1-hour cache; 5-minute figures are arithmetic.

### Team and Enterprise logins, managed machines

Claude Code's admin documentation says that on a Team or Enterprise login, and on a machine with managed settings, a
user's plugin module may not change prompt attachments or compactions, nor read settings. There the agents'
names-only skill list, stub compaction and the cold cut do not act. The rules text, output shaping, the outline, the
session switches and tool deferral still do. The keep-alive cannot read your `idleCompaction` setting there, so it
assumes idle compaction may act and waits with its first ping ([3.10](#310-keep-alive)). Your administrator's
settings win over the plugin like your own. This comes from the documentation only; it was not tested on such a
login.

### What does it record, and where?

Everything stays in the data folder on your disk ([7.1](#71-where-things-live)): one record per model request (token
counts by kind, context size, the model and effort as sent, the cell, tool names, salted hashes of paths), plus events
of its own parts. Never prompt, message, result or file text, never a command line, never an environment value. The
salt is in `state/telemetry-salt` and is never logged. The agent ledger keeps, per agent, its name, kind, model, sizes,
times, a short spawn description (at most 60 characters) and the path of a handoff file it declared. Two kinds of
file hold text: the saved outputs of long commands (in the session's scratch folder or the data folder), and, for the
re-attach after a compaction, up to 20 rule sentences from your own prompts (each at most 300 characters) in the
session's state folder. The status-line notice keeps its counts in `hints/state.json` (ids, counts and times only).
Saved outputs, event logs and records are pruned after 14 days (records also capped at 256 MB), session state after
3 days. `telemetry.enabled false` stops the records; `/usage-saver:profile disable` stops everything.

### Claude Code lists it as "Not used recently"

Claude Code's `/plugin` panel moves an installed plugin under "Not used recently" after 14 days and 10 sessions without
a tracked use, and its `/doctor` may suggest disabling plugins that were not used. usage-saver works mostly through
hooks; whether hook activity counts as use is not documented. If you see it there, it may still be working:
`/usage-saver:stats` shows what it did.

### Does it work with subagents and agent teams?

Yes: each agent gets the rules text, output shaping and the ledger; agents that write code also get the code lines
(agents that only read, plan or check do not); the subagents of a `claude -p` run get the same tool deferral as its
main session; resumed subagents get keep-alive; teammates never do (Claude Code refuses it). An agent definition's own
`autoCompactWindow` is respected where the plugin can read the definition ([3.14](#314-your-own-settings-win)). Most
measured numbers here are from solo sessions.

## 9. Troubleshooting

Run `/usage-saver:doctor` first; every problem it finds has a fix line.

| Symptom | What to do |
|---|---|
| A part shows as tripped or switched off | It failed a check and switched itself off. `/usage-saver:doctor reset <component>` lets it try again. |
| The keep-alive switched itself off after a cache miss | A ping found (almost) nothing in the cache: the cache was dropped, or the start of the conversation changed (for example a tool server that reconnected with other tools). A compaction during the break no longer counts as a miss ([3.10](#310-keep-alive)). One miss switches it off for that session; a second miss in another session within 14 days switches it off for 14 days on that Claude Code version. `/usage-saver:doctor reset keepalive`. |
| The model left out something you wanted | The code lines ask it to build only what the task asks and to name what it left out; ask for the part, or `/usage-saver:profile set rules.code off`. |
| Settings seem ignored | `/usage-saver:profile` shows each value and where it came from; a value you set elsewhere wins. Switches change at the next Claude Code start. |
| `strong` set its window over your `--autocompact auto` (macOS, Windows) | The plugin could not read the command line there ([3.14](#314-your-own-settings-win)); the doctor's `your values` row says so. Put your choice in `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or a settings key such as `autoCompactWindow`. |
| A line about a price step on the status line | The session's requests are above the model's price step ([3.13](#313-a-notice-on-the-status-line-the-price-step)); `/compact` usually brings the context under it. To stop the notice: `/usage-saver:profile set hints.enabled false`. |
| Your config or policy has an error | The doctor names the key or rule; until it is fixed, rules text, shaping and switches stay off. |
| You want prompt suggestions back | `/usage-saver:profile set background.suggestions keep`, then restart. |
| The plugin's module did not load | The doctor shows no heartbeat from the module: the rules text and output shaping still work from the command hooks; the rest is off until the module loads. |
| You want to compare | `/usage-saver:profile off` for a while, then `/usage-saver:stats --vs-off --since 7d`. |

`/usage-saver:doctor --json` gives the table as JSON; `--deep` runs the shipped tests (from a terminal:
`node <plugin folder>/scripts/doctor.mjs --deep`). `claude plugin list` shows where the plugin is installed.

## 10. Credits and licence

usage-saver is released under the MIT licence (see `LICENSE`). Copyright (c) 2026 Evelynkaz.

All code was written for this plugin. The rules text adapts ideas and short wordings from:
- [ponytail](https://github.com/DietrichGebert/ponytail) (MIT): the "never cut" floor, rules injected once at the
  start of a subagent, scoped by agent type; the code lines (build only what the task asks; use what exists first;
  name what was left out), rewritten in our own words, with a wider floor (no ponytail file or code is reproduced; a
  few short phrases of its rule set are shared);
- [caveman](https://github.com/JuliusBrussee/caveman) (Apache 2.0), ideas only, reworded: bounded status, exact payloads
  cited instead of repeated, and that any lossy view of tool output must keep the original recoverable;
- the ponytail forks `Kannuki-san/ponytail_fork`, `yungSNAT/Puritanical`, `IgorCandido/ponytail` and
  `UnifiedOblivion/ponytail`, and `HermitOS/crewcut` (MIT; naming what was left out only when code was left out),
  ideas only.

`NOTICE` lists each source, what was used and its licence.
