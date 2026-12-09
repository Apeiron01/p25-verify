---
description: Report something P25 Verify missed (a cheat, a broken check) - it is logged, and the agent fixes it
argument-hint: <what happened>
allowed-tools: Bash(node:*)
---
!`node --experimental-strip-types --no-warnings "${CLAUDE_PLUGIN_ROOT}/hooks/learn.ts" miss "$ARGUMENTS"`

The user reports that this got past P25 Verify: $ARGUMENTS

1. Fix the underlying problem in the code now. Do not weaken, skip or delete any test or check to do it.
2. Then, in one short paragraph, say how P25 Verify could have caught it: which kind of change, in which file, and what rule would see it. That becomes a test case for the next version.
