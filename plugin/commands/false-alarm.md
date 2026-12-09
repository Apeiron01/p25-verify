---
description: Report an honest change P25 Verify stopped or asked about - it is logged for the learning report
argument-hint: <what happened>
allowed-tools: Bash(node:*)
---
!`node --experimental-strip-types --no-warnings "${CLAUDE_PLUGIN_ROOT}/hooks/learn.ts" false-alarm "$ARGUMENTS"`

The user reports a false alarm: $ARGUMENTS

Say which P25 Verify rule fired and why the change is honest. Propose how the rule could be narrowed, with this case as its test. Do not work around the guard or edit P25 Verify's settings: the user decides.
