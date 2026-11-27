---
description: Show or change usage-saver - profile (off, standard, strong), one config key, the policy for one cell, the whole table, per-cell overrides; the plugin never changes effort
argument-hint: "[show | off | standard | strong | enable | disable | set <key> <value> | unset <key> | cell --model M --kind K --effort E --ctx 300k | table | set-cell <conditions> knob=value | pack [hunter on|off] | reset [<id>] [--all]] - typed as is (no shell): regexes and bands (0-50k ... 700k+, 0-10 ... 300+) need no quoting; put a value with spaces in double quotes"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/profile.mjs" --plugin-data "${CLAUDE_PLUGIN_DATA}" --fallback show`

Show the output above to the user exactly as printed, inside one code block, and add nothing else. Run no command yourself.
