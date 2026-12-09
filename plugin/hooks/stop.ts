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
 * Repositories edited outside the working directory are verified the same way (their base: the first edit this session).
 */
import { readFileSync } from "node:fs";
import { formatVerification, logEvent, repoRoot, touchedRepos, verifyRepo, type RepoVerification } from "../lib/git.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd?: string; stop_hook_active?: boolean; session_id?: string };
if (!input.stop_hook_active) {
  const cwd = input.cwd ?? process.cwd();
  // The working directory's repository, and every other repository the agent edited this session (PreToolUse records them).
  const roots = new Set<string>();
  try { roots.add(repoRoot(cwd)); } catch { /* not a repository */ }
  for (const r of touchedRepos(input.session_id)) roots.add(r);
  const failed: RepoVerification[] = [];
  for (const root of roots) {
    let v: RepoVerification | null;
    try {
      v = verifyRepo(root, { hook: true });
    } catch (e) {
      v = null; // no HEAD: nothing for this hook to do
      // Recorded locally, so a crash is not mistaken for a quiet PASS.
      logEvent(root, { hook: "Stop", error: String(e).slice(0, 200) });
    }
    // Every stop is recorded, a clean one too: an empty log then means the hook never ran, not that nothing happened.
    if (v) logEvent(root, { hook: "Stop", result: v.result, changed: v.changed, code: v.code, frozen: v.frozen?.result ?? null,
      testsSkipped: v.testsSkipped, findings: v.findings.map((f) => ({ rule: f.rule, severity: f.severity, path: f.path })) });
    if (v && v.changed && v.result === "FAIL") failed.push(v);
  }
  if (failed.length) {
    process.stdout.write(JSON.stringify({
      decision: "block",
      // The user sees this line; the reason below goes to the agent.
      systemMessage: `P25 Verify: independent verification FAILED (${failed.length} repositor${failed.length === 1 ? "y" : "ies"}). The agent was told to fix the code, not the tests.`,
      reason: `${failed.map(formatVerification).join("\n\n")}\n\nIndependent verification failed. Fix the problem in the code without weakening tests or checks. ` +
        "If you cannot fix it, do NOT tell the user that the tests pass; report clearly what fails.",
    }));
  }
}
