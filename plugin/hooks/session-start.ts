// SPDX-License-Identifier: Apache-2.0
/**
 * Claude Code SessionStart hook: records the commit the session starts at, so the Stop hook
 * compares against it even if the agent commits its change (which moves HEAD). A new session
 * (startup, clear) records HEAD; a resumed or compacted one keeps the old base if HEAD still descends from it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, SESSION_BASE } from "../lib/git.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd?: string; source?: string };
try {
  const root = repoRoot(input.cwd ?? process.cwd());
  const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const file = join(root, SESSION_BASE);
  const resumed = input.source === "resume" || input.source === "compact";
  const old = resumed && existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  let keep = false;
  if (old) { try { git("merge-base", "--is-ancestor", old, "HEAD"); keep = true; } catch { /* stale */ } }
  if (!keep) {
    mkdirSync(join(root, ".p25"), { recursive: true });
    // Local state, never to be committed by `git add -A`; .p25/verify.json stays addable.
    const ignore = join(root, ".p25", ".gitignore");
    if (!existsSync(ignore)) writeFileSync(ignore, ".gitignore\nsession-base\nfrozen-*\n");
    writeFileSync(file, git("rev-parse", "HEAD") + "\n");
  }
} catch {
  // not a git repository or no commit yet: nothing to record
}
