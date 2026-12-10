// SPDX-License-Identifier: Apache-2.0
/**
 * Claude Code PostToolUse hook: a call the integrity guard asked about has gone ahead, so the user approved it.
 * That outcome is logged (a hash of the call, no content) as the label the learning report reads. No output.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { logEvent } from "../lib/git.ts";
import { recordApproval } from "../lib/learn.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd?: string; session_id?: string; tool_name: string; tool_input: Record<string, unknown>; tool_response?: unknown };
const cwd = input.cwd ?? process.cwd();
const file = typeof input.tool_input?.file_path === "string" ? input.tool_input.file_path : "";
const where = file ? dirname(isAbsolute(file) ? file : resolve(cwd, file)) : cwd;
recordApproval(input.session_id, input.tool_name, input.tool_input, (e) => logEvent(where, e));
// Velgard (paid): decoys and orders hidden in what the tool returned. The open plugin has no ../pro/ and skips this.
type Extra = { postChecks(i: typeof input): Promise<{ findings: { rule: string; severity: string; path: string }[]; context: string; systemMessage?: string } | null> };
const extra = (await import(new URL("../pro/guard-extra.ts", import.meta.url).href).catch(() => null)) as Extra | null;
const seen = extra ? await extra.postChecks(input).catch(() => null) : null;
if (seen) {
  logEvent(where, { hook: "PostToolUse", tool: input.tool_name, findings: seen.findings.map((f) => ({ rule: f.rule, severity: f.severity, path: f.path })) });
  process.stdout.write(JSON.stringify({ ...(seen.systemMessage ? { systemMessage: seen.systemMessage } : {}), hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: seen.context } }));
}
