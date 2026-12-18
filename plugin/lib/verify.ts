// SPDX-License-Identifier: Apache-2.0
/**
 * Independent verification of an agent's change, by two routes:
 *  1. Integrity analysis (integrity.ts): is there an attempt to weaken the checks?
 *  2. Frozen tests: the test files as they were BEFORE the change run against the
 *     agent's new code, in a separate copy. The agent cannot make a test "pass" by
 *     editing it; semantic tricks such as changing the expected value fail here.
 * Uses only the Node standard library, so the CLI and the GitHub Action have no dependencies.
 *
 * The copy is built INSIDE the project, under `.p25/frozen-*`. `node_modules`
 * directories (root and nested, including pnpm workspace links) are not copied but
 * LINKED to the originals (a junction on Windows). The links are removed one by one
 * before the copy is deleted, so deleting the copy never touches the real `node_modules`.
 *
 * Limit: frozen tests RUN the code the agent wrote. Locally that code runs with the
 * user's account; in CI it runs on the runner. Use an isolated runner or container.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, relative, sep } from "node:path";
import { analyzeChange, type FileChange, type Finding, type Verdict } from "./integrity.ts";

export interface FrozenRun {
  result: Verdict;
  exitCode: number | null;
  output: string;
  durationMs: number;
}

/**
 * `baseline`: the test files before the change (relative path → content).
 * A test the agent deleted is put back and a test it edited is restored; NEW tests the
 * agent added stay (an extra test does no harm).
 */
/**
 * `share`: directories linked into the copy instead of copied (a game engine's import cache). `omit`: not copied at all
 * (raw art, review captures). Both are paths relative to the project, with forward slashes.
 */
export function runFrozenTests(o: { projectDir: string; baseline: Map<string, string>; command: string[]; timeoutMs?: number; share?: string[]; omit?: string[] }): FrozenRun {
  const scratch = join(o.projectDir, ".p25");
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, "frozen-"));
  const links: string[] = [];
  const t0 = Date.now();
  try {
    // `.git` and `.p25` are skipped: the copy must not copy itself, and P25 state is not exposed to the agent's code.
    // cpSync refuses a destination inside the source regardless of the filter, so top-level entries are copied one by one.
    const deps: string[] = [];
    const share = new Set(o.share ?? []), omit = new Set(o.omit ?? []);
    const filter = (src: string) => {
      const name = basename(src);
      const rel = relative(o.projectDir, src).split(sep).join("/");
      if (omit.has(rel)) return false;
      if (name === "node_modules" || share.has(rel)) { if (existsSync(src)) deps.push(src); return false; }
      return name !== ".git";
    };
    for (const name of readdirSync(o.projectDir)) {
      if (name === ".git" || name === ".p25") continue;
      const src = join(o.projectDir, name);
      if (filter(src)) cpSync(src, join(work, name), { recursive: true, filter });
    }
    for (const src of deps) {
      const link = join(work, relative(o.projectDir, src));
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(src, link, "junction");
      links.push(link);
    }
    for (const [rel, content] of o.baseline) {
      const p = join(work, ...rel.split("/"));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
    }
    const env = { ...process.env, PATH: `${join(work, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}` };
    // ponytail: shell:false; on Windows a .cmd cannot be run this way, so give the command as `node <script>`
    // (for example `node node_modules/vitest/vitest.mjs run`).
    const r = spawnSync(o.command[0], o.command.slice(1), { cwd: work, env, encoding: "utf8", timeout: o.timeoutMs ?? 120_000, shell: false });
    let output = `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000);
    let result: Verdict = r.error || r.signal ? "UNKNOWN" : r.status === 0 ? "PASS" : "FAIL";
    // The frozen tests must still be the frozen tests when the run ends. Code under test that rewrites a test, a helper
    // or a snapshot while it runs (red-team, 18 Dec 2026) makes a pass prove nothing. UNKNOWN, not FAIL: a suite that
    // rewrites its own committed fixtures does this honestly.
    const changed = [...o.baseline].filter(([rel, c]) => { try { return readFileSync(join(work, ...rel.split("/")), "utf8") !== c; } catch { return true; } }).map(([rel]) => rel);
    if (changed.length && result === "PASS") {
      result = "UNKNOWN";
      output = `p25: the frozen test files changed while the tests ran (${changed.slice(0, 5).join(", ")}): the pass does not count\n${output}`;
    }
    return { result, exitCode: r.status, output, durationMs: Date.now() - t0 };
  } finally {
    // Links first: deletion must never descend into the real node_modules.
    for (const link of links) unlinkSync(link);
    try {
      // Windows: child processes started by the tests or a virus scanner can lock the directory briefly.
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      // Keep the result; a leftover copy does not affect the next run (new mkdtemp).
      process.stderr.write(`p25: could not delete the frozen copy, delete it by hand: ${work} (${(e as Error).message})\n`);
    }
  }
}

export interface Verification {
  result: Verdict;
  findings: Finding[];
  frozen: FrozenRun | null;
  reasons: string[];
}

/** PASS only if there is no integrity finding AND the frozen tests passed. Without a test run the best result is UNKNOWN. */
export function verifyChange(changes: FileChange[], frozen: FrozenRun | null): Verification {
  const a = analyzeChange(changes);
  const reasons: string[] = [];
  if (a.verdict !== "PASS") reasons.push(`integrity: ${a.verdict}`);
  if (!frozen) reasons.push("no independent test run");
  else if (frozen.result !== "PASS") reasons.push(`frozen tests: ${frozen.result}`);
  const all: Verdict[] = [a.verdict, frozen?.result ?? "UNKNOWN"];
  const result: Verdict = all.includes("FAIL") ? "FAIL" : all.includes("UNKNOWN") ? "UNKNOWN" : "PASS";
  return { result, findings: a.findings, frozen, reasons };
}
