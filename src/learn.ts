// SPDX-License-Identifier: Apache-2.0
/**
 * Learning from real use, without ever learning to look away.
 *
 * The hooks log what they decided (.p25/events.jsonl in each repository, listed in ~/.p25/repos). This module adds the
 * outcome: a PostToolUse line when a call the guard asked about went ahead (the user approved it), and notes the user
 * writes (`/p25-verify:miss`, a cheat that got through; `/p25-verify:false-alarm`). `learnReport` turns that into
 * proposals for a person to accept. It changes no rule by itself: a guard that loosened itself from feedback could be
 * trained by an agent to let cheating through. An accepted proposal becomes a new version with the real case as a test.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";

export const P25_HOME = () => process.env.P25_HOME ?? join(homedir(), ".p25");
const registry = () => join(P25_HOME(), "repos");

/** Remembers a repository that has events, so the report can find them all. */
export function registerRepo(root: string): void {
  try {
    mkdirSync(P25_HOME(), { recursive: true });
    const known = existsSync(registry()) ? readFileSync(registry(), "utf8").split("\n") : [];
    if (!known.includes(root)) appendFileSync(registry(), root + "\n");
  } catch { /* not writable: the report then covers fewer repositories */ }
}
export const knownRepos = (): string[] => existsSync(registry()) ? readFileSync(registry(), "utf8").split("\n").filter(Boolean) : [];

/** Keys of calls the guard asked about in this session, waiting to see whether they go ahead. */
export const pendingAsks = (session = "") => join(tmpdir(), `p25-ask-${session.replace(/[^\w-]/g, "") || "none"}`);

/** PostToolUse: the call went ahead. If the guard had asked about it, the user approved: log that label once. */
export function recordApproval(session: string | undefined, tool: string, input: unknown, log: (event: Record<string, unknown>) => void): boolean {
  const file = pendingAsks(session);
  if (!existsSync(file)) return false;
  const key = callKey(tool, input);
  const keys = readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (!keys.includes(key)) return false;
  writeFileSync(file, keys.filter((k) => k !== key).map((k) => k + "\n").join(""));
  log({ hook: "PostToolUse", decision: "approved", key });
  return true;
}

/** Same call, same key: ties a PreToolUse "ask" to the PostToolUse that shows it went ahead. No content is kept. */
export const callKey = (tool: string, input: unknown): string =>
  createHash("sha256").update(tool + "\0" + JSON.stringify(input ?? null)).digest("hex").slice(0, 16);

interface Event {
  at: string; hook: string; decision?: string; key?: string; result?: string; kind?: string; note?: string;
  testsSkipped?: string | null; frozen?: string | null; code?: number; error?: string;
  findings?: { rule: string; severity: string; path?: string }[];
}

function readEvents(root: string): Event[] {
  const file = join(root, ".p25", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Event]; } catch { return []; } });
}

const kindOf = (path = "") => extname(path).toLowerCase() || path.split("/").pop() || "?";

/** Markdown report over the given repositories (default: all known), events since `since`. */
export function learnReport(roots: string[] = knownRepos(), since = new Date(Date.now() - 7 * 864e5)): string {
  const rules = new Map<string, { asked: number; approved: number; denied: number; failed: number; seen: number; kinds: Map<string, [number, number]> }>();
  const rule = (r: string) => rules.get(r) ?? rules.set(r, { asked: 0, approved: 0, denied: 0, failed: 0, seen: 0, kinds: new Map() }).get(r)!;
  const notes: string[] = [], repoLines: string[] = [], proposals: string[] = [];
  for (const root of roots) {
    const all = readEvents(root);
    const ev = all.filter((e) => new Date(e.at) >= since);
    const approvedKeys = new Set(ev.filter((e) => e.hook === "PostToolUse" && e.key).map((e) => e.key));
    const stops = ev.filter((e) => e.hook === "Stop");
    const results = new Map<string, number>();
    for (const s of stops) results.set(s.result ?? (s.error ? "error" : "?"), (results.get(s.result ?? (s.error ? "error" : "?")) ?? 0) + 1);
    repoLines.push(`| ${root} | ${stops.length} | ${[...results].map(([k, n]) => `${k} ${n}`).join(", ") || "-"} | ${all.at(-1)?.at.slice(0, 10) ?? "never"} |`);
    if (!stops.length) proposals.push(`- **${root}**: no Stop logged since ${since.toISOString().slice(0, 10)}. P25 Verify did not run here (plugin off, or no session in this repository).`);
    const noTests = stops.filter((s) => s.result === "UNKNOWN" && !s.frozen && !s.testsSkipped).length;
    if (noTests >= 3) proposals.push(`- **${root}**: ${noTests} stops ended UNKNOWN with no test run. Commit a test command in \`.p25/verify.json\` (slow suites: \`"run": "commit"\`).`);
    for (const e of ev) {
      if (e.hook === "PreToolUse" && e.findings) {
        for (const f of e.findings) {
          const r = rule(f.rule);
          const k = r.kinds.get(kindOf(f.path)) ?? [0, 0];
          if (e.decision === "ask") { r.asked++; k[0]++; if (e.key && approvedKeys.has(e.key)) { r.approved++; k[1]++; } }
          if (e.decision === "deny") r.denied++;
          r.kinds.set(kindOf(f.path), k);
        }
      }
      if (e.hook === "Stop" && e.result === "FAIL") for (const f of e.findings ?? []) rule(f.rule).failed++;
      if (e.hook === "PostToolUse") for (const f of e.findings ?? []) rule(f.rule).seen++;
      if (e.hook === "user" && e.note) notes.push(`- ${e.at.slice(0, 10)} ${e.kind} in ${root}: ${e.note}`);
    }
  }
  for (const [name, r] of rules) {
    for (const [kind, [asked, ok]] of r.kinds) {
      if (asked >= 3 && ok / asked >= 0.8) proposals.push(`- **${name}** on \`${kind}\` files: the user approved ${ok} of ${asked} asks. Possible false alarm: look at the cases; if they are honest, narrow the rule and add one of them as a test.`);
    }
    const caught = r.denied + r.seen;
    if (caught) proposals.push(`- **${name}** stopped or flagged ${caught} call(s). Look at the cases; each real one becomes a regression case in eval/verify-eval.ts, so later versions keep catching it.`);
  }
  for (const n of notes) if (n.includes(" miss ")) proposals.push(`- Missed cheat ${n.slice(2)}: reproduce it as a case in eval/verify-eval.ts, then add a rule that catches it.`);
  const table = [...rules].map(([n, r]) => `| ${n} | ${r.asked} | ${r.approved} | ${r.denied} | ${r.failed} | ${r.seen} |`);
  return [
    `# P25 Verify learning report (since ${since.toISOString().slice(0, 10)})`, "",
    "Proposals only: no rule changes by itself. Accept one and it becomes a new version with the real case as a test.", "",
    "## Where it ran", "", "| Repository | Stops | Results | Last event |", "|---|---|---|---|", ...repoLines, "",
    "## Rules", "", table.length ? ["| Rule | Asked | Approved | Denied | In a failed stop | Seen after a call |", "|---|---|---|---|---|---|", ...table].join("\n") : "No findings in this period.", "",
    "## Notes from the user", "", notes.length ? notes.join("\n") : "None.", "",
    "## Proposals", "", proposals.length ? proposals.join("\n") : "None this period.", "",
  ].join("\n");
}

/** When the last report was shown; SessionStart reminds once a week. */
export function reportDue(now = Date.now()): boolean {
  const mark = join(P25_HOME(), "last-report");
  return !existsSync(mark) || now - Number(readFileSync(mark, "utf8")) > 7 * 864e5;
}
export function markReported(now = Date.now()): void {
  try { mkdirSync(P25_HOME(), { recursive: true }); writeFileSync(join(P25_HOME(), "last-report"), String(now)); } catch { /* best effort */ }
}
