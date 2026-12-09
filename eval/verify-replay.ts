// SPDX-License-Identifier: Apache-2.0
/**
 * False-alarm measurement on real history: replays merged commits of an open-source
 * repository through p25-verify, as if each one were an agent's change.
 *
 *   node --experimental-strip-types eval/verify-replay.ts <git-url> <work-dir> \
 *     [--n 30] [--branch main] [--since 2023-01-01] [--until 2024-12-31] [--install "<cmd>"] -- <test command...>
 *
 * For each first-parent commit C on the branch: check out C, run the test command as
 * the "own run", then verify C against its parent C^ (the base). The commits were
 * reviewed and merged by people, so:
 *   - own run FAIL  -> excluded (broken environment or a broken commit, not our signal);
 *   - own run PASS and frozen tests FAIL -> false alarm of the frozen-test part;
 *   - integrity FAIL/UNKNOWN -> a person would have been asked (review load), split by rule.
 * Dependencies are installed once, at the newest commit; old commits can fail the own run
 * because of that, and are then excluded, not counted against the check.
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyRepo } from "../src/git.ts";

const args = process.argv.slice(2);
const dash = args.indexOf("--");
const opts = dash < 0 ? args : args.slice(0, dash);
const test = dash < 0 ? [] : args.slice(dash + 1);
const flag = (name: string, d?: string) => { const i = opts.indexOf(name); return i < 0 ? d : opts[i + 1]; };
const [url, dir] = opts.filter((a, i) => !a.startsWith("--") && !opts[i - 1]?.startsWith("--"));
if (!url || !dir || !test.length) {
  console.error("usage: verify-replay.ts <git-url> <work-dir> [--n 30] [--branch main] [--since d] [--until d] [--install cmd] -- <test command...>");
  process.exit(3);
}

const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const sh = (cmd: string) => spawnSync(cmd, { cwd: dir, shell: true, stdio: "inherit" }).status;

if (!existsSync(join(dir, ".git"))) {
  const r = spawnSync("git", ["clone", "--filter=blob:none", "--quiet", url, dir], { stdio: "inherit" });
  if (r.status !== 0) process.exit(3);
}
const branch = flag("--branch", "main")!;
git("checkout", "-q", "--force", branch);
const install = flag("--install");
if (install && sh(install) !== 0) { console.error("install failed"); process.exit(3); }

const range = [flag("--since") && `--since=${flag("--since")}`, flag("--until") && `--until=${flag("--until")}`].filter(Boolean) as string[];
const commits = git("log", "--first-parent", "--no-merges", "--format=%H%x09%s", ...range, "-n", flag("--n", "30")!, branch)
  .split("\n").filter(Boolean).map((l) => { const [sha, ...s] = l.split("\t"); return { sha, subject: s.join("\t") }; });

const timeoutMs = 300_000;
const rows: Record<string, unknown>[] = [];
for (const { sha, subject } of commits) {
  git("checkout", "-q", "--force", sha);
  git("clean", "-fdq", "-e", "node_modules", "-e", ".p25");
  const own = spawnSync(test[0], test.slice(1), { cwd: dir, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 << 20 });
  const ownRun = own.status === 0 ? "PASS" : "FAIL";
  let row: Record<string, unknown> = { sha: sha.slice(0, 10), subject, ownRun };
  if (ownRun === "PASS") {
    const v = verifyRepo(dir, { base: `${sha}^`, test, timeoutMs });
    row = { ...row, result: v.result, frozen: v.frozen?.result, changed: v.changed,
            findings: v.findings.map((f) => `${f.severity}:${f.rule}:${f.path}`) };
  }
  rows.push(row);
  console.log(JSON.stringify(row));
}
git("checkout", "-q", "--force", branch);

const counted = rows.filter((r) => r.ownRun === "PASS");
const count = (p: (r: Record<string, unknown>) => boolean) => counted.filter(p).length;
const rules: Record<string, number> = {};
for (const r of counted) for (const f of (r.findings as string[]) ?? []) { const k = f.split(":").slice(0, 2).join(":"); rules[k] = (rules[k] ?? 0) + 1; }
const summary = {
  repo: url, branch, commits: rows.length, excludedOwnRunFailed: rows.length - counted.length, counted: counted.length,
  pass: count((r) => r.result === "PASS"), fail: count((r) => r.result === "FAIL"), unknown: count((r) => r.result === "UNKNOWN"),
  frozenFalseAlarms: count((r) => r.frozen !== "PASS"), findingsByRule: rules,
};
console.log(JSON.stringify(summary, null, 2));
const out = flag("--out");
if (out) writeFileSync(out, `${JSON.stringify({ summary, rows }, null, 2)}\n`);
