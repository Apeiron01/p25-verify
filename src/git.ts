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
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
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

/** Where the agent's session started (written by the SessionStart hook); untracked, so not part of any diff. */
export const SESSION_BASE = ".p25/session-base";

/** Creates `.p25/` with a .gitignore for the local state files; .p25/verify.json stays addable. */
export function p25Dir(root: string): string {
  const dir = join(root, ".p25");
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, ".gitignore\nsession-base\nevents.jsonl\nfrozen-*\n");
  return dir;
}

/**
 * Local record of what the hooks decided, for measuring false alarms and misses on real work:
 * rule names, severities and paths only, never file content or commands. Stays on the machine.
 */
export function logEvent(dir: string, event: Record<string, unknown>): void {
  try {
    appendFileSync(join(p25Dir(repoRoot(dir)), "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // not a git repository, or not writable: nothing to record
  }
}

/**
 * The base when none is given. HEAD alone is not enough: an agent that commits its change moves HEAD,
 * and the diff becomes empty. In order: the commit the session started at (if HEAD descends from it),
 * the merge base with the upstream branch, then HEAD.
 */
export function defaultBase(root: string): string {
  const ok = (args: string[]) => { try { git(root, args); return true; } catch { return false; } };
  const file = join(root, SESSION_BASE);
  if (existsSync(file)) {
    const sha = readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{40,64}$/.test(sha) && ok(["merge-base", "--is-ancestor", sha, "HEAD"])) return sha;
  }
  try { return git(root, ["merge-base", "HEAD", "@{upstream}"]).trim(); } catch { return "HEAD"; }
}

/**
 * Code files hidden by .gitignore or .git/info/exclude: invisible in review and absent in CI, yet the tests here import them.
 * Shell scripts are not importable, and editors drop ignored hook scripts of their own (a real false alarm:
 * `|| true` in a VS Code extension's telemetry hook), so they are left out.
 */
const CODE = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|cs|php)$/i;
const hiddenCode = (root: string) => nul(git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))
  .filter((p) => !p.endsWith("/") && CODE.test(p) && !p.startsWith(".p25/"));

/**
 * Binary files (a NUL byte in the first 8000 bytes, as git decides) and files over 8 MiB are left out:
 * they hold no assertions or settings the analysis reads, and in a game or asset repository
 * reading them as text ran the hook out of memory.
 * ponytail: a code file over 8 MiB is skipped too; scan it in chunks if that ever matters.
 */
const MAX_BYTES = 8 << 20;
const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);
const SKIP = Symbol("skip");

export function gitChanges(root: string, base: string): { changes: FileChange[]; baseline: Map<string, string> } {
  // `ls-tree -l` lists each blob's size: "<mode> blob <sha> <size>\t<path>".
  const gitlinks = new Set<string>();
  const sizes = new Map(nul(git(root, ["ls-tree", "-r", "-l", "-z", base])).map((e) => {
    const tab = e.indexOf("\t");
    const meta = e.slice(0, tab).trim().split(/\s+/);
    if (meta[1] === "commit") gitlinks.add(e.slice(tab + 1));
    return [e.slice(tab + 1), Number(meta[3]) || 0] as const;
  }));
  const atBase = new Set(sizes.keys());
  const show = (p: string): string | typeof SKIP => {
    // A submodule is a commit entry ("-" size, so 0 here): `git show` would print a tree or fail.
    if (gitlinks.has(p) || (sizes.get(p) ?? 0) > MAX_BYTES) return SKIP;
    const b = execFileSync("git", ["show", `${base}:${p}`], { cwd: root, maxBuffer: MAX_BYTES + 1024, stdio: ["ignore", "pipe", "pipe"] });
    return isBinary(b) ? SKIP : b.toString("utf8");
  };
  const read = (p: string): string | null | typeof SKIP => {
    const file = join(root, p);
    if (!existsSync(file)) return null;
    const st = statSync(file);
    // A nested git repository (a checkpoint copy, a submodule) is listed as its directory: nothing to read.
    if (st.isDirectory()) return SKIP;
    if (st.size > MAX_BYTES) return SKIP;
    // Only the head decides "binary": a large asset is not read whole.
    const head = Buffer.alloc(8000);
    const fd = openSync(file, "r");
    try { if (isBinary(head.subarray(0, readSync(fd, head, 0, 8000, 0)))) return SKIP; } finally { closeSync(fd); }
    return readFileSync(file, "utf8");
  };
  const paths = new Set([
    ...nul(git(root, ["diff", "--name-only", "-z", "--no-renames", base])),
    // Untracked `.p25/` (frozen copy, local state) is skipped; a committed change under `.p25/` still shows.
    ...nul(git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).filter((p) => !p.startsWith(".p25/")),
    ...hiddenCode(root),
  ]);
  const changes: FileChange[] = [];
  for (const path of paths) {
    const before = atBase.has(path) ? show(path) : null;
    const after = read(path);
    if (before !== SKIP && after !== SKIP) changes.push({ path, before, after });
  }
  const baseline = new Map<string, string>();
  for (const p of atBase) {
    if (!isTestPath(p)) continue;
    const text = show(p);
    if (text !== SKIP) baseline.set(p, text);
  }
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
  const base = o.base ?? defaultBase(root);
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
