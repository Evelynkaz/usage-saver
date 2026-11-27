---
description: Audit this session - prefix composition, window and cache lifetime in force, a 5m vs 1h replay of its agents, lifecycle counters (lapsed wakes, advice and what followed, notes, handoff files), advice with the data line behind it; no model call
argument-hint: "[--session <id>] [--json] - typed as is (no shell)"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/audit.mjs" --plugin-data "${CLAUDE_PLUGIN_DATA}" --fallback`

Show the report above to the user exactly as printed, inside one code block, and add nothing else. Run no command yourself.
