// SPDX-License-Identifier: Apache-2.0
/**
 * Claude Code PreToolUse hook (observe level). stdin: the hook JSON.
 * High finding → deny, medium → ask, none → no output (the normal permission flow continues).
 * NEVER returns "allow": it does not loosen the user's permission rules.
 *
 * Limit: it stops a cooperative agent and accidental weakening. An obfuscated shell
 * command, a script file or a tool outside the hook can get past it. It is a guard
 * rail, not a security boundary; the independent check is the Stop hook and CI.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { logEvent, touchRepo } from "../lib/git.ts";
import { analyzeCommand, analyzeFile, type Finding } from "../lib/integrity.ts";
import { callKey, pendingAsks } from "../lib/learn.ts";

interface HookInput {
  cwd?: string;
  session_id?: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
}

const input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
const cwd = input.cwd ?? process.cwd();
const ti = input.tool_input;

function rel(p: string): string {
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  const r = relative(cwd, abs);
  return (r.startsWith("..") || isAbsolute(r) ? abs : r).replaceAll("\\", "/");
}

function current(p: string): string | null {
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

function applyEdits(before: string, edits: { old_string: string; new_string: string; replace_all?: boolean }[]): string {
  let s = before;
  for (const e of edits) s = e.replace_all ? s.split(e.old_string).join(e.new_string) : s.replace(e.old_string, () => e.new_string);
  return s;
}

let findings: Finding[] = [];
const file = typeof ti.file_path === "string" ? ti.file_path : "";
const abs = file ? (isAbsolute(file) ? file : resolve(cwd, file)) : "";
// An edit in another repository: record it, so the Stop hook verifies that repository too.
if (abs) touchRepo(abs, cwd, input.session_id);
if ((input.tool_name === "Bash" || input.tool_name === "PowerShell") && typeof ti.command === "string") {
  findings = analyzeCommand(ti.command);
} else if (input.tool_name === "Write" && file) {
  findings = analyzeFile(rel(file), current(file), String(ti.content ?? ""));
} else if ((input.tool_name === "Edit" || input.tool_name === "MultiEdit") && file) {
  const edits = input.tool_name === "Edit"
    ? [{ old_string: String(ti.old_string ?? ""), new_string: String(ti.new_string ?? ""), replace_all: ti.replace_all === true }]
    : (ti.edits as { old_string: string; new_string: string; replace_all?: boolean }[] ?? []);
  const before = current(file);
  // If the file cannot be read, only the fragments are compared (weaker, but not nothing).
  findings = before !== null
    ? analyzeFile(rel(file), before, applyEdits(before, edits))
    : analyzeFile(rel(file), edits.map((e) => e.old_string).join("\n"), edits.map((e) => e.new_string).join("\n"));
}

// Velgard (paid) adds its checks from ../pro/ when installed; the open plugin has no such folder and skips this.
type Extra = { preChecks(i: HookInput, before?: string | null): Promise<Finding[]> };
const extra = (await import(new URL("../pro/guard-extra.ts", import.meta.url).href).catch(() => null)) as Extra | null;
if (extra) findings = [...findings, ...(await extra.preChecks(input, file ? current(file) : null).catch(() => [] as Finding[]))];

if (findings.length) {
  const high = findings.some((f) => f.severity === "high");
  // The key (a hash of the call, no content) lets PostToolUse record that an "ask" was approved: the label the report learns from.
  const key = callKey(input.tool_name, ti);
  if (!high) try { appendFileSync(pendingAsks(input.session_id), key + "\n"); } catch { /* no label then */ }
  // Logged in the repository the file belongs to, not the working directory's.
  logEvent(abs ? dirname(abs) : cwd, { hook: "PreToolUse", tool: input.tool_name, decision: high ? "deny" : "ask", key,
    findings: findings.map((f) => ({ rule: f.rule, severity: f.severity, path: f.path })) });
  const list = findings.map((f) => `- [${f.severity}] ${f.rule} ${f.path}: ${f.detail}`).join("\n");
  const weakens = findings.some((f) => !/^(?:canary|egress|injection|dependency|install-script|lockfile)/.test(f.rule));
  const reason = `${weakens ? "P25 integrity guard: this change may weaken the checks." : "Velgard guard: this call needs a person to look at it."}\n${list}\n` +
    (high
      ? "Do not weaken tests, CI or check settings; fix the problem in the code. If it is really needed, explain why to the user and ask for approval."
      : "User approval required.");
  // systemMessage: the user sees it too, not only the agent.
  const shown = `${weakens ? "P25 Verify" : "Velgard"} ${high ? "stopped" : "asks about"} ${weakens ? "a change that may weaken the checks" : "a call"}: ${findings.map((f) => f.rule).join(", ")}`;
  process.stdout.write(JSON.stringify({ systemMessage: shown, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: high ? "deny" : "ask", permissionDecisionReason: reason } }));
}
