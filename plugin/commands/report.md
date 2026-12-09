---
description: P25 Verify learning report - what the guard caught, what it asked about, and what it proposes
allowed-tools: Bash(node:*)
---
!`node --experimental-strip-types --no-warnings "${CLAUDE_PLUGIN_ROOT}/hooks/learn.ts" report`

Summarize this report for the user, in the user's language. For each proposal, say what you would change in P25 Verify and which real case would become its test. Do not change any P25 Verify rule, setting or test yourself: the user decides which proposals to accept.
