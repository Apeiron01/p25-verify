// SPDX-License-Identifier: Apache-2.0
/**
 * Claude Code UserPromptSubmit hook: `p25 approve [reason]` typed by the user approves the current state.
 *
 * Some changes to tests or checks are right (a behaviour change the user asked for). The agent must not be able to
 * wave those through itself, so the approval comes from the one channel only the user writes in: the chat prompt.
 * Tool calls never trigger this hook. The working tree becomes the session base (see approveState); every change
 * after it is verified as usual, and the log records what the approval covered.
 * The command is the first line of the prompt or its last line, alone on that line: a sentence that only mentions it
 * ("should I type p25 approve?") is not an approval.
 */
import { readFileSync } from "node:fs";
import { approveState, repoRoot, touchedRepos } from "../lib/git.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd?: string; session_id?: string; prompt?: string };
const lines = (input.prompt ?? "").trim().split(/\r?\n/);
const COMMAND = /^\s*\/?p25[\s-]+(?:approve|onayla)\b\s*(.*)$/i;
const m = lines[0].match(COMMAND) ?? lines[lines.length - 1].match(COMMAND);
if (m) {
  const roots = new Set<string>();
  try { roots.add(repoRoot(input.cwd ?? process.cwd())); } catch { /* not a repository */ }
  for (const r of touchedRepos(input.session_id)) roots.add(r);
  const done: string[] = [];
  for (const root of roots) {
    try { done.push(`${root} → ${approveState(root, m[1].trim()).slice(0, 8)}`); } catch (e) { done.push(`${root}: not approved (${String(e).slice(0, 120)})`); }
  }
  const text = done.length ? `P25 Verify: you approved the current state. From now on only later changes are verified.\n${done.join("\n")}` : "P25 Verify: no repository to approve here.";
  process.stdout.write(JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }));
}
