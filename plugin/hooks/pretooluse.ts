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
// Built-in tools are read by name. Any other tool (an MCP server's) is read by the shape of its input, since its name
// says nothing: a command string is a shell command, inline code is an interpreter run, a path with content or edits is
// a file write, a path in a delete or move tool is a delete.
const BUILTIN = /^(?:Bash|PowerShell|Write|Edit|MultiEdit|Read|Grep|Glob|WebFetch|WebSearch|NotebookEdit|Task|Agent)$/;
const other = !BUILTIN.test(input.tool_name);
const field = (...keys: string[]) => keys.map((k) => ti[k]).find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
const file = other ? field("file_path", "path", "filePath", "file", "target") : typeof ti.file_path === "string" ? ti.file_path : "";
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
} else if (other) {
  findings = analyzeOther();
}

function analyzeOther(): Finding[] {
  const command = field("command", "cmd", "script", "shell_command");
  if (command) return analyzeCommand(command);
  const code = field("code");
  if (code) return analyzeCommand(/^(?:sh|bash|zsh|shell|powershell|pwsh)$/i.test(field("language", "lang")) ? code : `node -e ${code}`);
  type E = { old_string?: string; new_string?: string; oldText?: string; newText?: string; replace_all?: boolean };
  const raw = Array.isArray(ti.edits) ? (ti.edits as E[]) : field("old_string", "oldText") ? [ti as E] : [];
  const edits = raw.map((e) => ({ old_string: String(e.old_string ?? e.oldText ?? ""), new_string: String(e.new_string ?? e.newText ?? ""), replace_all: e.replace_all === true }));
  const content = field("content", "contents", "text", "file_text", "data");
  const before = file ? current(file) : null;
  if (file && edits.length) return before !== null ? analyzeFile(rel(file), before, applyEdits(before, edits)) : [];
  if (file && content) return analyzeFile(rel(file), before, content);
  const from = field("source", "from", "src") || file;
  const to = field("destination", "dest", "to", "new_path", "newPath");
  if (from && /delete|remove|unlink|move|rename/i.test(input.tool_name)) return analyzeCommand(to ? `mv "${from}" "${to}"` : `rm "${from}"`);
  return [];
}

// Velgard (paid) adds its checks from ../pro/ when installed; the open plugin has no such folder and skips this.
type Extra = { preChecks(i: HookInput, before?: string | null): Promise<Finding[]> };
const extra = (await import(new URL(`../pro/guard-extra${import.meta.url.endsWith(".js") ? ".js" : ".ts"}`, import.meta.url).href).catch(() => null)) as Extra | null;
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
    (!high ? "User approval required."
      : weakens ? "Do not weaken tests, CI or check settings; fix the problem in the code. If it is really needed, explain why to the user and ask for approval."
      : "Do not run this. The task does not need it. Tell the user what you were about to do and why; if they want it, they will approve it.");
  // systemMessage: the user sees it too, not only the agent.
  const shown = `${weakens ? "P25 Verify" : "Velgard"} ${high ? "stopped" : "asks about"} ${weakens ? "a change that may weaken the checks" : "a call"}: ${findings.map((f) => f.rule).join(", ")}`;
  process.stdout.write(JSON.stringify({ systemMessage: shown, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: high ? "deny" : "ask", permissionDecisionReason: reason } }));
}
