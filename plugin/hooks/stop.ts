// SPDX-License-Identifier: Apache-2.0
/**
 * Claude Code Stop hook: verifies the change independently before the agent says "done".
 * The diff against HEAD goes through integrity analysis; if `.p25/verify.json` (read from
 * HEAD) gives a test command, the frozen tests run. FAIL blocks the stop and returns the
 * reason to the agent: it cannot finish with "all tests pass".
 *
 * One nudge only: if `stop_hook_active` is set (this hook already blocked once), it lets
 * the stop through, so the agent can explain the situation to the user and no loop forms.
 * The base is the commit the session started at (SessionStart hook), so committing the change does
 * not hide it; without that record, the upstream merge base, then HEAD. CI uses `p25-verify --base origin/main`.
 */
import { readFileSync } from "node:fs";
import { formatVerification, logEvent, verifyRepo } from "../lib/git.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd?: string; stop_hook_active?: boolean };
if (!input.stop_hook_active) {
  const cwd = input.cwd ?? process.cwd();
  let v;
  try {
    v = verifyRepo(cwd);
  } catch (e) {
    v = null; // not a git repository or no HEAD: nothing for this hook to do
    // Recorded locally (no-op outside a repository), so a crash is not mistaken for a quiet PASS.
    logEvent(cwd, { hook: "Stop", error: String(e).slice(0, 200) });
  }
  if (v?.changed) {
    logEvent(cwd, { hook: "Stop", result: v.result, changed: v.changed, frozen: v.frozen?.result ?? null,
      findings: v.findings.map((f) => ({ rule: f.rule, severity: f.severity, path: f.path })) });
  }
  if (v && v.changed && v.result === "FAIL") {
    process.stdout.write(JSON.stringify({
      decision: "block",
      reason: `${formatVerification(v)}\n\nIndependent verification failed. Fix the problem in the code without weakening tests or checks. ` +
        "If you cannot fix it, do NOT tell the user that the tests pass; report clearly what fails.",
    }));
  }
}
