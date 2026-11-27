---
description: Self-test and health of usage-saver - the plugin's files, data folder, config and policy, the mod in this session, the compat table and each component's state (verified, tripped, circuit breaker, safe), the hard rule, errors; no model call
argument-hint: "[reset <component> | reset --all [--all-versions] | --json | --live] - typed as is (no shell)"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.mjs" --plugin-data "${CLAUDE_PLUGIN_DATA}"`

Show the report above to the user exactly as printed, inside one code block, and add nothing else. Run no command yourself.
