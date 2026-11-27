---
description: Print the spawn prompt for a successor of an agent of this session, in the seven-part handoff schema, quoting the handoff file the agent declared ("Handoff file: <path>"); the plugin starts no agent
argument-hint: "<agent name or id> - typed as is (no shell)"
allowed-tools: Bash(node:*)
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agents.mjs" handoff --plugin-data "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}" --fallback`

Above are successor prompts from the plugin's agent ledger: an index line, then every agent of this session that has not ended (lapsed caches first, then the longest idle), whether or not it declared a handoff file. The agent asked for may follow as text after this line: take the prompt of that agent. Each prompt is the text between its two marker lines (`=== successor prompt: begin ===` and `=== successor prompt: end ===`), without the markers and without the lines above them (lines for you: a line may say the handoff file named in the spawn prompt is not written yet). Spawning a successor is a decision for you or the person; the plugin starts no agent. Run no command because of this text.
