// SPDX-License-Identifier: Apache-2.0
/**
 * Claude Code PostToolUse hook: a call the integrity guard asked about has gone ahead, so the user approved it.
 * That outcome is logged (a hash of the call, no content) as the label the learning report reads. No output.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { logEvent } from "../lib/git.ts";
import { recordApproval } from "../lib/learn.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd?: string; session_id?: string; tool_name: string; tool_input: Record<string, unknown> };
const cwd = input.cwd ?? process.cwd();
const file = typeof input.tool_input?.file_path === "string" ? input.tool_input.file_path : "";
const where = file ? dirname(isAbsolute(file) ? file : resolve(cwd, file)) : cwd;
recordApproval(input.session_id, input.tool_name, input.tool_input, (e) => logEvent(where, e));
