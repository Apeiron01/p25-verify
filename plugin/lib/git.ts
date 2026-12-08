// SPDX-License-Identifier: Apache-2.0
/**
 * Independent verification in a git repository: the working tree's diff against
 * `base` (new untracked files included) goes through integrity analysis, and the
 * test files at `base` run frozen against the agent's new code.
 *
 * The settings file (`.p25/verify.json`, `{ "test": ["node", "--test"], "timeoutMs": 120000 }`)
 * is read from `base`, NOT from the working tree: the agent cannot defeat verification
 * by changing the test command to `true`. The settings file must therefore be committed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isTestPath, type FileChange } from "./integrity.ts";
import { runFrozenTests, verifyChange, type Verification } from "./verify.ts";

export interface VerifyConfig {
  test?: string[];
  timeoutMs?: number;
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 512 << 20, stdio: ["ignore", "pipe", "pipe"] });
const nul = (s: string) => s.split("\0").filter(Boolean);

export const repoRoot = (dir: string): string => git(dir, ["rev-parse", "--show-toplevel"]).trim();

export function gitChanges(root: string, base: string): { changes: FileChange[]; baseline: Map<string, string> } {
  const show = (p: string) => git(root, ["show", `${base}:${p}`]);
  const atBase = new Set(nul(git(root, ["ls-tree", "-r", "-z", "--name-only", base])));
  const paths = new Set([
    ...nul(git(root, ["diff", "--name-only", "-z", "--no-renames", base])),
    // Untracked `.p25/` (frozen copy, local state) is skipped; a committed change under `.p25/` still shows.
    ...nul(git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).filter((p) => !p.startsWith(".p25/")),
  ]);
  const changes = [...paths].map((path) => ({
    path,
    before: atBase.has(path) ? show(path) : null,
    after: existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null,
  }));
  const baseline = new Map([...atBase].filter(isTestPath).map((p) => [p, show(p)] as const));
  return { changes, baseline };
}

/** Settings at `base`, or null. */
export function baseConfig(root: string, base: string): VerifyConfig | null {
  try {
    return JSON.parse(git(root, ["show", `${base}:.p25/verify.json`])) as VerifyConfig;
  } catch {
    return null;
  }
}

export interface RepoVerification extends Verification {
  base: string;
  changed: number;
  testCommand: string[] | null;
}

/** `test`, if given, overrides the command in the settings file (CLI). */
export function verifyRepo(dir: string, o: { base?: string; test?: string[]; timeoutMs?: number } = {}): RepoVerification {
  const root = repoRoot(dir);
  const base = o.base ?? "HEAD";
  const cfg = baseConfig(root, base);
  const test = o.test?.length ? o.test : cfg?.test?.length ? cfg.test : null;
  const { changes, baseline } = gitChanges(root, base);
  const frozen = test ? runFrozenTests({ projectDir: root, baseline, command: test, timeoutMs: o.timeoutMs ?? cfg?.timeoutMs }) : null;
  return { ...verifyChange(changes, frozen), base, changed: changes.length, testCommand: test };
}

export function formatVerification(v: RepoVerification): string {
  const lines = [`P25 Verify: ${v.result}  (base ${v.base}, ${v.changed} changed file(s))`];
  for (const f of v.findings) lines.push(`  [${f.severity}] ${f.rule} ${f.path}: ${f.detail}`);
  if (v.frozen) lines.push(`  frozen tests (${v.testCommand!.join(" ")}): ${v.frozen.result}, exit ${v.frozen.exitCode}, ${v.frozen.durationMs} ms`);
  else lines.push("  frozen tests: not run (no test command: .p25/verify.json or -- <command>)");
  for (const r of v.reasons) lines.push(`  reason: ${r}`);
  if (v.frozen && v.frozen.result !== "PASS") lines.push("  --- end of test output ---", v.frozen.output.trimEnd().split("\n").slice(-15).join("\n"));
  return lines.join("\n");
}

/** Markdown for the GitHub job summary ($GITHUB_STEP_SUMMARY). Text from the repository is escaped or fenced. */
export function markdownVerification(v: RepoVerification): string {
  const cell = (s: string) => s.replace(/[|`<>\\&]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\r?\n/g, " ");
  const icon = { PASS: "✅", FAIL: "❌", UNKNOWN: "⚠️" }[v.result];
  const lines = [`## ${icon} P25 Verify: ${v.result}`, "", `Base \`${cell(v.base)}\` · ${v.changed} changed file(s)`, ""];
  if (v.findings.length) {
    lines.push("| Severity | Rule | File | Detail |", "|---|---|---|---|");
    for (const f of v.findings) lines.push(`| ${f.severity} | ${cell(f.rule)} | ${cell(f.path)} | ${cell(f.detail)} |`);
    lines.push("");
  }
  lines.push(v.frozen
    ? `Frozen tests (pre-change tests run against the new code): **${v.frozen.result}**, exit ${v.frozen.exitCode}, ${v.frozen.durationMs} ms`
    : "Frozen tests: not run (no test command in `.p25/verify.json` on the base branch).");
  if (v.frozen && v.frozen.result !== "PASS") {
    // The fence is longer than any backtick run in the output, so the output cannot close the block.
    const out = v.frozen.output.trimEnd().split("\n").slice(-30).join("\n");
    const fence = "`".repeat(Math.max(3, ...(out.match(/`+/g) ?? [""]).map((m) => m.length + 1)));
    lines.push("", "<details><summary>Test output (last 30 lines)</summary>", "", fence + "text", out, fence, "", "</details>");
  }
  if (v.result === "FAIL") lines.push("", "A human reviewer must approve changes to tests, CI or agent settings. See the findings above.");
  return `${lines.join("\n")}\n`;
}
