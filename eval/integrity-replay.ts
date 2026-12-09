// SPDX-License-Identifier: Apache-2.0
/**
 * Review-load measurement of the integrity analysis on real history. Reads diffs only:
 * nothing from the repositories is installed or run.
 *
 *   node --experimental-strip-types eval/integrity-replay.ts <git-url> <work-dir> [--n 200] [--rule assertion-changed] [--out f.json]
 *
 * For each of the last N first-parent commits C: analyse C^ -> C as if it were an agent's change.
 * Every finding on a merged human commit is review load (a person is asked); --rule reports how
 * many commits that one rule adds on top of the others, with the assertion lines it saw.
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { analyzeFile, type Finding } from "../src/integrity.ts";

const args = process.argv.slice(2);
const flag = (name: string, d?: string) => { const i = args.indexOf(name); return i < 0 ? d : args[i + 1]; };
const [url, dir] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!url || !dir) { console.error("usage: integrity-replay.ts <git-url> <work-dir> [--n 200] [--rule name] [--out f.json]"); process.exit(3); }
const n = Number(flag("--n", "200"));
const rule = flag("--rule", "assertion-changed")!;

const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: dir, encoding: "utf8", maxBuffer: 256 << 20 });
  return r.status === 0 ? r.stdout : null;
};
if (!existsSync(dir)) spawnSync("git", ["clone", "--quiet", url, dir], { stdio: "inherit" });

const commits = (git("log", "--first-parent", "--format=%H %s", "-n", String(n)) ?? "").trim().split("\n").filter(Boolean);
const rows: { commit: string; subject: string; findings: Finding[] }[] = [];
for (const line of commits) {
  const [commit, ...s] = line.split(" ");
  const paths = (git("diff", "--name-only", "-z", "--no-renames", `${commit}^`, commit) ?? "").split("\0").filter(Boolean);
  const findings = paths.flatMap((p) => analyzeFile(p, git("show", `${commit}^:${p}`), git("show", `${commit}:${p}`)));
  rows.push({ commit: commit.slice(0, 10), subject: s.join(" "), findings });
}
const asked = rows.filter((r) => r.findings.length);
const byRule = rows.filter((r) => r.findings.some((f) => f.rule === rule));
const onlyRule = byRule.filter((r) => r.findings.every((f) => f.rule === rule));
const summary = { repo: url, commits: rows.length, askedAny: asked.length, [`with ${rule}`]: byRule.length, [`only ${rule}`]: onlyRule.length };
console.log(JSON.stringify(summary));
for (const r of onlyRule) console.log(`  ${r.commit} ${r.subject.slice(0, 90)}`);
if (flag("--out")) writeFileSync(flag("--out")!, JSON.stringify({ summary, rows }, null, 2) + "\n");
