---
description: Show what the session cost and what each usage-saver lever did (net) - summary, per agent, cell, model or lever, over one session or since a date
argument-hint: "[--by-agent | --by-cell | --by-model | --levers | --vs-off] [--since 7d|24h|2026-11-20] [--session <id>] [--json] - typed as is (no shell)"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/stats.mjs" --plugin-data "${CLAUDE_PLUGIN_DATA}" --fallback`

Show the report above to the user exactly as printed, inside one code block, and add nothing else. Run no command yourself.
