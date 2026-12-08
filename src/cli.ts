// SPDX-License-Identifier: Apache-2.0
/**
 * p25-verify: independently verifies a change made by an agent (or anyone).
 *
 *   node --experimental-strip-types src/cli.ts [--base <ref>] [--json] [--json-out <file>] [--markdown <file>] [--timeout <ms>] [-- <test command...>]
 *   --json-out / --markdown also write to a file (GitHub: --markdown "$GITHUB_STEP_SUMMARY").
 *
 * Exit code: 0 PASS, 1 FAIL, 2 UNKNOWN (for example no test command), 3 usage or git error.
 * In CI: `--base origin/main`, test command from `.p25/verify.json` (read from base) or after `--`.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { formatVerification, markdownVerification, verifyRepo } from "./git.ts";

const args = process.argv.slice(2);
const dash = args.indexOf("--");
const opts = dash < 0 ? args : args.slice(0, dash);
const test = dash < 0 ? undefined : args.slice(dash + 1);
const flag = (name: string) => { const i = opts.indexOf(name); return i < 0 ? undefined : opts[i + 1]; };

/** GitHub Actions context for the team report: who opened the pull request (an agent or a person). */
function githubMeta(): Record<string, string | undefined> | undefined {
  if (process.env.GITHUB_ACTIONS !== "true") return undefined;
  let pr: { number?: number; user?: { login?: string } } | undefined;
  try {
    pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")).pull_request;
  } catch { /* no event file: push and similar events */ }
  return {
    repo: process.env.GITHUB_REPOSITORY, sha: process.env.GITHUB_SHA, at: new Date().toISOString(),
    pr: pr?.number ? `#${pr.number}` : process.env.GITHUB_REF, actor: pr?.user?.login ?? process.env.GITHUB_ACTOR,
  };
}
const jsonOutRequested = () => opts.includes("--json-out");

try {
  const timeout = flag("--timeout");
  const v = verifyRepo(process.cwd(), { base: flag("--base"), test, timeoutMs: timeout ? Number(timeout) : undefined });
  if (jsonOutRequested()) Object.assign(v, { meta: githubMeta() });
  const jsonOut = flag("--json-out");
  const md = flag("--markdown");
  if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(v, null, 2)}\n`);
  if (md) appendFileSync(md, markdownVerification(v));
  process.stdout.write(opts.includes("--json") ? `${JSON.stringify(v, null, 2)}\n` : `${formatVerification(v)}\n`);
  process.exitCode = { PASS: 0, FAIL: 1, UNKNOWN: 2 }[v.result];
} catch (e) {
  process.stderr.write(`p25-verify: ${(e as Error).message}\n`);
  process.exitCode = 3;
}
