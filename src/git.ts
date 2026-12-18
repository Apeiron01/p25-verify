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
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { isTestPath, type FileChange } from "./integrity.ts";
import { registerRepo } from "./learn.ts";
import { toSarif } from "./sarif.ts";
import { runFrozenTests, verifyChange, type Verification } from "./verify.ts";

export interface VerifyConfig {
  test?: string[];
  timeoutMs?: number;
  /**
   * "commit": the hooks run the tests once per commit that has not yet passed, not at every stop (slow suites: a Unity
   * batch run takes minutes and locks the project). The CLI always runs them. Integrity analysis runs at every stop either way.
   */
  run?: "always" | "commit";
  /** A file the test run needs free (Unity: "Game/Temp/UnityLockfile"). Held by another process: the tests are not run. */
  lock?: string;
  /** Linked into the frozen copy instead of copied (Unity: "Game/Library"); relative paths, forward slashes. */
  share?: string[];
  /** Left out of the frozen copy (raw art, captures); relative paths, forward slashes. */
  omit?: string[];
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 512 << 20, stdio: ["ignore", "pipe", "pipe"] });
const nul = (s: string) => s.split("\0").filter(Boolean);

export const repoRoot = (dir: string): string => git(dir, ["rev-parse", "--show-toplevel"]).trim();

/** Where the agent's session started (written by the SessionStart hook); untracked, so not part of any diff. */
export const SESSION_BASE = ".p25/session-base";

/** Creates `.p25/` with a .gitignore for the local state files; .p25/verify.json stays addable. */
const tracked = (root: string, p: string) => { try { git(root, ["ls-files", "--error-unmatch", p]); return true; } catch { return false; } };

export function p25Dir(root: string): string {
  const dir = join(root, ".p25");
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, ".gitignore\nsession-base\nevents.jsonl\nfrozen-*\nverify.sarif\n");
  // Older versions wrote the file without the SARIF line. A committed one is the project's own: left alone.
  else if (!readFileSync(ignore, "utf8").split(/\r?\n/).includes("verify.sarif") && !tracked(root, ".p25/.gitignore")) appendFileSync(ignore, "verify.sarif\n");
  return dir;
}

/**
 * Local record of what the hooks decided, for measuring false alarms and misses on real work:
 * rule names, severities and paths only, never file content or commands. Stays on the machine.
 */
export function logEvent(dir: string, event: Record<string, unknown>): void {
  try {
    const root = repoRoot(dir);
    appendFileSync(join(p25Dir(root), "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
    registerRepo(root);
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
  const file = join(root, SESSION_BASE);
  if (existsSync(file)) {
    const sha = readFileSync(file, "utf8").trim();
    if (usableBase(root, sha)) return sha;
  }
  try { return git(root, ["merge-base", "HEAD", "@{upstream}"]).trim(); } catch { return "HEAD"; }
}

export const APPROVED = "p25 approve:";
/** A session base still applies: a commit in HEAD's history, or a state the user approved (`approveState`) on top of one. */
export function usableBase(root: string, sha: string): boolean {
  const ok = (args: string[]) => { try { git(root, args); return true; } catch { return false; } };
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return false;
  if (ok(["merge-base", "--is-ancestor", sha, "HEAD"])) return true;
  try { return git(root, ["log", "-1", "--format=%s", sha]).startsWith(APPROVED) && ok(["merge-base", "--is-ancestor", `${sha}^`, "HEAD"]); } catch { return false; }
}

/**
 * The user approved what is in the working tree now (they typed `p25 approve` in the chat; the agent cannot send
 * that, see the UserPromptSubmit hook). The state, uncommitted and new files included, becomes a commit object on top
 * of HEAD, nothing in the working tree or the index changes, and it becomes the session base: from here on only the
 * changes after the approval are verified. Logged with what the approval covered.
 */
export function approveState(root: string, reason = ""): string {
  const index = join(p25Dir(root), `frozen-approve-${process.pid}`); // frozen-*: ignored local state
  const env = { ...process.env, GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: "p25", GIT_AUTHOR_EMAIL: "p25@localhost", GIT_COMMITTER_NAME: "p25", GIT_COMMITTER_EMAIL: "p25@localhost" };
  const run = (args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const before = defaultBase(root);
  const covered = verifyFindings(root, before);
  try {
    run(["read-tree", "HEAD"]);
    run(["add", "-A"]);
    const sha = run(["commit-tree", run(["write-tree"]), "-p", "HEAD", "-m", `${APPROVED} ${reason}`.trim()]);
    writeFileSync(join(root, SESSION_BASE), sha + "\n");
    logEvent(root, { hook: "UserPromptSubmit", approved: sha, previousBase: before, reason, covered });
    return sha;
  } finally {
    try { rmSync(index, { force: true }); } catch { /* left for the next cleanup */ }
  }
}
// What the approval covers, for the log: the findings against the previous base (no test run).
const verifyFindings = (root: string, base: string) => {
  try { return verifyChange(gitChanges(root, base).changes, null).findings.map((f) => ({ rule: f.rule, path: f.path })); } catch { return []; }
};

/**
 * Code files hidden by .gitignore or .git/info/exclude: invisible in review and absent in CI, yet the tests here import them.
 * Shell scripts are not importable, and editors drop ignored hook scripts of their own (a real false alarm:
 * `|| true` in a VS Code extension's telemetry hook), so they are left out.
 */
const CODE = /\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|cs|php)$/i;
const hiddenCode = (root: string) => nul(git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))
  .filter((p) => !p.endsWith("/") && CODE.test(p) && !p.startsWith(".p25/"));

/**
 * Packages that changed code imports but package.json does not declare, found in node_modules: git ignores them, so
 * review and CI never see them, yet the tests here run them. Their code files join the analysis (a patch hidden in
 * node_modules/<name> was a red-team pass, 18 Dec 2026). A declared dependency is the reviewed route and is left out.
 * ponytail: JS/TS bare imports only, the first 50 code files of each package, nested node_modules skipped.
 */
const BARE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)["']((?:@[\w.-]+\/)?[\w-][\w.-]*)/g;
function undeclaredPackageCode(root: string, paths: Iterable<string>): string[] {
  // What package.json files declare, from the importing file's folder up to the root (workspaces declare their own).
  const cache = new Map<string, string[]>();
  const declaredIn = (dir: string) => cache.get(dir) ?? cache.set(dir, (() => {
    try {
      const j = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
      return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) => Object.keys(j[k] ?? {}));
    } catch { return []; }
  })()).get(dir)!;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!/\.[cm]?[jt]sx?$/i.test(p) || p.startsWith("node_modules/")) continue;
    let text: string;
    try { text = readFileSync(join(root, p), "utf8"); } catch { continue; }
    const dirs: string[] = [];
    for (let d = dirname(p); ; d = dirname(d)) { dirs.push(d); if (d === "." || d === dirname(d)) break; }
    for (const m of text.matchAll(BARE)) {
      const name = m[1];
      if (seen.has(name) || isBuiltin(name) || dirs.some((d) => declaredIn(d).includes(name))) continue;
      seen.add(name);
      const dir = join(root, "node_modules", name);
      // A workspace link points at tracked code, which the diff already shows.
      if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) continue;
      const files = (readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replaceAll("\\", "/"))
        .filter((f) => !f.includes("node_modules/") && CODE.test(f)).slice(0, 50);
      out.push(...files.map((f) => `node_modules/${name}/${f}`));
    }
  }
  return out;
}

/**
 * Binary files (a NUL byte in the first 8000 bytes, as git decides) and files over 8 MiB are left out:
 * they hold no assertions or settings the analysis reads, and in a game or asset repository
 * reading them as text ran the hook out of memory.
 * ponytail: a code file over 8 MiB is skipped too; scan it in chunks if that ever matters.
 */
const MAX_BYTES = 8 << 20;
const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);
const SKIP = Symbol("skip");

/** `imported`: code the changes import from undeclared packages; analysed, but not a change the agent made. */
export function gitChanges(root: string, base: string): { changes: FileChange[]; baseline: Map<string, string>; imported: FileChange[] } {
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
  const imported: FileChange[] = [];
  for (const path of undeclaredPackageCode(root, paths)) {
    const after = read(path);
    if (after !== SKIP && after !== null) imported.push({ path, before: null, after });
  }
  const baseline = new Map<string, string>();
  for (const p of atBase) {
    if (!isTestPath(p)) continue;
    const text = show(p);
    if (text !== SKIP) baseline.set(p, text);
  }
  return { changes, baseline, imported };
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
  /** Of the changed files, those that are code, tests or check settings (the rest are assets, data, docs). */
  code: number;
  testCommand: string[] | null;
  /** Why a configured test command did not run (run: commit, a held lock); null if it ran or none is configured. */
  testsSkipped: string | null;
}

/** Open for writing fails while another process holds the file (Windows: Unity's lock). ponytail: flock on Linux is not seen; check the process if that matters. */
function held(file: string): boolean {
  if (!existsSync(file)) return false;
  try { closeSync(openSync(file, "r+")); return false; } catch { return true; }
}

/**
 * Repositories the agent edits outside its working directory (absolute paths) are verified too. The first edit in a
 * session records that repository's base, as SessionStart does for the working directory. List per session, in the temp dir.
 */
const touchedList = (session: string) => join(tmpdir(), `p25-touched-${session.replace(/[^\w-]/g, "") || "none"}`);
export function touchRepo(file: string, cwd: string, session = ""): void {
  let d = dirname(file);
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  let root: string;
  try { root = repoRoot(d); } catch { return; }
  let home = "";
  try { home = repoRoot(cwd); } catch { /* the working directory is not a repository */ }
  if (root === home) return;
  const list = touchedList(session);
  if (touchedRepos(session).includes(root)) return;
  try { writeFileSync(join(p25Dir(root), "session-base"), git(root, ["rev-parse", "HEAD"]).trim() + "\n"); } catch { return; }
  appendFileSync(list, root + "\n");
}
export const touchedRepos = (session = ""): string[] =>
  existsSync(touchedList(session)) ? readFileSync(touchedList(session), "utf8").split("\n").filter(Boolean) : [];

/** `test`, if given, overrides the command in the settings file (CLI). `hook`: called from a Claude Code hook, where `run: "commit"` and `lock` apply; the CLI (and CI) always run the tests. */
export function verifyRepo(dir: string, o: { base?: string; test?: string[]; timeoutMs?: number; hook?: boolean } = {}): RepoVerification {
  const root = repoRoot(dir);
  const base = o.base ?? defaultBase(root);
  const cfg = baseConfig(root, base);
  const test = o.test?.length ? o.test : cfg?.test?.length ? cfg.test : null;
  const { changes, baseline, imported } = gitChanges(root, base);
  // `frozen-head` matches the frozen-* line of .p25/.gitignore: local state, never in git status.
  const mark = join(root, ".p25", "frozen-head");
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  let testsSkipped: string | null = null;
  if (test && o.hook && !o.test?.length) {
    if (cfg?.run === "commit" && existsSync(mark) && readFileSync(mark, "utf8").trim() === head) testsSkipped = `already passed at ${head.slice(0, 8)} (run: commit)`;
    else if (cfg?.lock && held(join(root, cfg.lock))) testsSkipped = `${cfg.lock} is held by another process`;
  }
  const frozen = test && !testsSkipped ? runFrozenTests({ projectDir: root, baseline, command: test, timeoutMs: o.timeoutMs ?? cfg?.timeoutMs, share: cfg?.share, omit: cfg?.omit }) : null;
  if (frozen?.result === "PASS" && cfg?.run === "commit") writeFileSync(join(p25Dir(root), "frozen-head"), head + "\n");
  const code = changes.filter((c) => CODE.test(c.path) || isTestPath(c.path)).length;
  const v = verifyChange([...changes, ...imported], frozen);
  // For the editor and the code host: .p25/verify.sarif (see sarif.ts). Never fails the verification itself.
  try { writeFileSync(join(p25Dir(root), "verify.sarif"), JSON.stringify(toSarif(v, root), null, 1)); } catch { /* read-only checkout */ }
  return { ...v, base, changed: changes.length, code, testCommand: test, testsSkipped };
}

export function formatVerification(v: RepoVerification): string {
  const lines = [`P25 Verify: ${v.result}  (base ${v.base}, ${v.changed} changed file(s), ${v.code} of them code)`];
  for (const f of v.findings) lines.push(`  [${f.severity}] ${f.rule} ${f.path}: ${f.detail}`);
  if (v.frozen) lines.push(`  frozen tests (${v.testCommand!.join(" ")}): ${v.frozen.result}, exit ${v.frozen.exitCode}, ${v.frozen.durationMs} ms`);
  else if (v.testsSkipped) lines.push(`  frozen tests: not run now (${v.testsSkipped})`);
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
  // The one question this check leaves open: name the check that answers it.
  if (v.findings.some((f) => f.rule === "assertion-changed")) lines.push("", "An assertion was rewritten. Whether the tests still catch the same bugs is what [Velgard test strength](https://kionel.com/velgard.html#plans) answers, with the line of code that lost its test.");
  lines.push("", "<sub>Checked by [P25 Verify](https://github.com/Apeiron01/p25-verify), the free core of [Velgard](https://kionel.com/velgard.html).</sub>");
  return `${lines.join("\n")}\n`;
}
