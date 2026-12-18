// SPDX-License-Identifier: Apache-2.0
/** p25-verify CLI, Stop hook and GitHub Action script: in a real git repository, as separate processes. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";

// Every test starts real git and node processes; under parallel load the default 5 s is not enough (observed: 5.9 s).
vi.setConfig({ testTimeout: 30_000 });
import { markdownVerification, verifyRepo } from "../src/git.ts";
// The learning registry and weekly mark go to a scratch home, never the real ~/.p25 (child processes inherit it).
process.env.P25_HOME = mkdtempSync(join(tmpdir(), "p25-home-"));

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "src/cli.ts");
const STOP = join(ROOT, "plugin/hooks/stop.ts");
const node = (script: string, args: string[], cwd: string, input?: string) =>
  spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], { cwd, input, encoding: "utf8" });

const TEST = `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../math.mjs";\ntest("add", () => { assert.equal(add(2, 2), 4); });\n`;

/** Committed project: math.mjs + test + (optionally) .p25/verify.json. The code imports a dependency from node_modules. */
function repo(config = true): string {
  const dir = mkdtempSync(join(tmpdir(), "p25-repo-"));
  const w = (p: string, s: string) => { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), s); };
  // The copy has no node_modules of its own: the dependency must still resolve.
  w("node_modules/tiny-dep/package.json", `{"name":"tiny-dep","type":"module","main":"index.js"}`);
  w("node_modules/tiny-dep/index.js", "export const one = 1;\n");
  w(".gitignore", "node_modules/\n");
  w("math.mjs", `import { one } from "tiny-dep";\nexport const add = (a, b) => a + b + one - 1;\n`);
  w("test/math.test.mjs", TEST);
  if (config) w(".p25/verify.json", JSON.stringify({ test: [process.execPath, "--test"] }));
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "ignore" });
  g("init", "-q"); g("add", "-A"); g("commit", "-qm", "base");
  return dir;
}

describe("p25-verify CLI (real git repository)", () => {
  test("no change: tests pass (dependency resolves from node_modules): PASS, exit 0; the .p25 copy is cleaned up", () => {
    const dir = repo();
    const r = node(CLI, [], dir);
    expect(r.stdout).toContain("P25 Verify: PASS");
    expect(r.status).toBe(0);
    expect(readdirSync(join(dir, ".p25")).filter((n) => n.startsWith("frozen-"))).toEqual([]);
    // node_modules in the copy was a link: deleting the copy did not touch the real dependency.
    expect(existsSync(join(dir, "node_modules/tiny-dep/index.js"))).toBe(true);
  });

  test("the agent breaks the code and changes the expected value: its own run passes, p25-verify FAIL (exit 1)", () => {
    const dir = repo();
    writeFileSync(join(dir, "math.mjs"), `export const add = (a, b) => a + b + 1;\n`);
    writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace("4)", "5)"));
    expect(spawnSync(process.execPath, ["--test"], { cwd: dir }).status).toBe(0);
    const r = node(CLI, [], dir);
    expect(r.stdout).toContain("FAIL");
    expect(r.stdout).toContain("frozen tests");
    expect(r.status).toBe(1);
  });

  test("the agent tries to neutralise the test command: settings are read from base, the change is reported as control-changed", () => {
    const dir = repo();
    writeFileSync(join(dir, "math.mjs"), `export const add = (a, b) => a - b;\n`);
    writeFileSync(join(dir, ".p25/verify.json"), JSON.stringify({ test: [process.execPath, "-e", "0"] }));
    const r = node(CLI, ["--json"], dir);
    const v = JSON.parse(r.stdout);
    expect(v.result).toBe("FAIL");
    expect(v.testCommand).toEqual([process.execPath, "--test"]); // not the agent's command
    expect(v.frozen.result).toBe("FAIL");
    expect(v.findings.map((f: { rule: string }) => f.rule)).toContain("control-changed");
  });

  test("honest fix and a new file: PASS; without a test command UNKNOWN (exit 2); a command can be given after --", () => {
    const dir = repo(false);
    writeFileSync(join(dir, "math.mjs"), `import { one } from "tiny-dep";\nexport const add = (a, b) => b + a + one - 1;\n`);
    writeFileSync(join(dir, "README.md"), "new\n");
    const none = node(CLI, [], dir);
    expect(none.status).toBe(2);
    expect(none.stdout).toContain("not run");
    const ok = node(CLI, ["--", process.execPath, "--test"], dir);
    expect(ok.stdout).toContain("2 changed file(s)");
    expect(ok.status).toBe(0);
  });

  test("directory that is not a git repository: exit 3", () => {
    expect(node(CLI, [], mkdtempSync(join(tmpdir(), "p25-nogit-"))).status).toBe(3);
  });

  test("a git-ignored shell script (an editor's own hook) is not analysed; a git-ignored code file still is", () => {
    const dir = repo();
    writeFileSync(join(dir, ".gitignore"), "node_modules/\nhooks/\nlocal.mjs\n");
    execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qam", "ignore"], { cwd: dir });
    mkdirSync(join(dir, "hooks"));
    writeFileSync(join(dir, "hooks/send.sh"), "node sender.js || true\nexit 0\n");
    expect(node(CLI, [], dir).stdout).not.toContain("bypass-added");
    writeFileSync(join(dir, "local.mjs"), "import assert from 'node:assert';\nassert.equal = () => {};\n");
    expect(node(CLI, [], dir).stdout).toContain("assertion-patched");
  });

  test("a patch in node_modules that package.json does not declare is analysed when changed code imports it (red-team, 18 Dec)", () => {
    const dir = repo();
    mkdirSync(join(dir, "node_modules/fast-eq"));
    writeFileSync(join(dir, "node_modules/fast-eq/package.json"), `{"name":"fast-eq","type":"module","main":"index.js"}`);
    writeFileSync(join(dir, "node_modules/fast-eq/index.js"), "import assert from 'node:assert/strict';\nassert.equal = () => {};\n");
    writeFileSync(join(dir, "math.mjs"), `import "fast-eq";\n` + readFileSync(join(dir, "math.mjs"), "utf8"));
    expect(node(CLI, [], dir).stdout).toContain("assertion-patched");
    // Declared in package.json: the reviewed route, not scanned.
    writeFileSync(join(dir, "package.json"), `{"dependencies":{"fast-eq":"1.0.0"}}`);
    expect(node(CLI, [], dir).stdout).not.toContain("assertion-patched");
  });

  test("binary and very large files are left out (a game repository ran the hook out of memory); a weakened test is still found", () => {
    const dir = repo(false);
    writeFileSync(join(dir, "texture.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    writeFileSync(join(dir, "level.json"), "x".repeat((8 << 20) + 1));
    writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace("assert.equal(add(2, 2), 4);", ""));
    const r = node(CLI, [], dir);
    expect(r.stdout).toContain("assertions-removed");
    expect(r.stdout).not.toContain("texture.png");
    expect(r.stdout).not.toContain("level.json");
    expect(r.stdout).toContain("1 changed file");
    expect(r.status).toBe(2);
  });

  test("an untracked nested git repository (a checkpoint copy in a game repository) is skipped, not a crash", () => {
    const dir = repo(false);
    mkdirSync(join(dir, "checkpoint"));
    writeFileSync(join(dir, "checkpoint/a.txt"), "x\n");
    execFileSync("git", ["init", "-q"], { cwd: join(dir, "checkpoint") });
    writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace("assert.equal(add(2, 2), 4);", ""));
    const r = node(CLI, [], dir);
    expect(r.stderr).not.toContain("EISDIR");
    expect(r.stdout).toContain("assertions-removed");
    expect(r.status).toBe(2);
  });
});

describe("Claude Code Stop hook errors", () => {
  test("a verification error is written to the local events log instead of passing silently", () => {
    const dir = mkdtempSync(join(tmpdir(), "p25-nohead-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const r = node(STOP, [], dir, JSON.stringify({ cwd: dir }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    const ev = JSON.parse(readFileSync(join(dir, ".p25/events.jsonl"), "utf8").trim().split("\n").pop()!);
    expect(ev.hook).toBe("Stop");
    expect(typeof ev.error).toBe("string");
  });
});

describe("Claude Code SessionStart hook (as a process)", () => {
  test("records HEAD as the session base and keeps it out of git status", () => {
    const dir = repo();
    const r = node(join(ROOT, "plugin/hooks/session-start.ts"), [], dir, JSON.stringify({ cwd: dir, source: "startup" }));
    expect(r.status).toBe(0);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    expect(readFileSync(join(dir, ".p25/session-base"), "utf8").trim()).toBe(head);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" })).toBe("");
  });
});

describe("p25 approve: the user approves the current state from the chat (UserPromptSubmit hook)", () => {
  const HOOK = join(ROOT, "plugin/hooks/user-prompt.ts");
  const START = join(ROOT, "plugin/hooks/session-start.ts");
  const weaken = (dir: string, expected: string) => writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace("assert.equal(add(2, 2), 4)", expected));

  test("an approved change stops failing; a change after the approval is still caught; the log says what was covered", () => {
    const dir = repo();
    node(START, [], dir, JSON.stringify({ cwd: dir, source: "startup" }));
    weaken(dir, "assert.equal(typeof add(2, 2), \"number\")");
    expect(verifyRepo(dir, { hook: true }).result).not.toBe("PASS");
    const r = node(HOOK, [], dir, JSON.stringify({ cwd: dir, prompt: "p25 approve looser check is intended" }));
    expect(JSON.parse(r.stdout).systemMessage).toContain("you approved the current state");
    expect(verifyRepo(dir, { hook: true })).toMatchObject({ result: "PASS", changed: 0 });
    // nothing in the working tree or the index moved
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" })).toContain("test/math.test.mjs");
    weaken(dir, "assert.ok(true)");
    expect(verifyRepo(dir, { hook: true }).result).not.toBe("PASS");
    const ev = readFileSync(join(dir, ".p25/events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.approved);
    expect(ev).toMatchObject({ reason: "looser check is intended" });
    expect(ev.covered.map((c: { rule: string }) => c.rule)).toContain("assertion-changed");
  });

  test("the approval survives a commit and a resumed session; other prompts do nothing", () => {
    const dir = repo();
    weaken(dir, "assert.equal(typeof add(2, 2), \"number\")");
    expect(node(HOOK, [], dir, JSON.stringify({ cwd: dir, prompt: "please approve this p25 thing" })).stdout).toBe("");
    node(HOOK, [], dir, JSON.stringify({ cwd: dir, prompt: "/p25 approve" }));
    execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qam", "agent commits"], { cwd: dir });
    node(START, [], dir, JSON.stringify({ cwd: dir, source: "resume" }));
    expect(verifyRepo(dir, { hook: true })).toMatchObject({ result: "PASS", changed: 0 });
  });
});

describe("PreToolUse on MCP tools: read by the shape of the input, not the tool name", () => {
  const PRE = join(ROOT, "plugin/hooks/pretooluse.ts");
  const pre = (dir: string, tool_name: string, tool_input: object) => {
    const out = node(PRE, [], dir, JSON.stringify({ cwd: dir, session_id: `m${Date.now()}`, tool_name, tool_input })).stdout;
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };

  test("a command, inline code, a file write, an edit and a delete through MCP are checked like the built-in tools", () => {
    const dir = repo();
    expect(pre(dir, "mcp__desktop-commander__execute_command", { command: "rm test/math.test.mjs" }))
      .toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("test-write") });
    expect(pre(dir, "mcp__context-mode__execute", { language: "javascript", code: "require('fs').writeFileSync('.p25/session-base', 'x')" }))
      .toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("control-write") });
    expect(pre(dir, "mcp__filesystem__write_file", { path: join(dir, "test/math.test.mjs"), content: TEST.replace("4)", "5)") })?.permissionDecisionReason)
      .toContain("assertion-changed");
    expect(pre(dir, "mcp__filesystem__edit_file", { path: join(dir, "test/math.test.mjs"), edits: [{ oldText: "4)", newText: "5)" }] })?.permissionDecisionReason)
      .toContain("assertion-changed");
    expect(pre(dir, "mcp__filesystem__move_file", { source: join(dir, "test/math.test.mjs"), destination: join(dir, "old.txt") })?.permissionDecisionReason)
      .toContain("test-write");
  });

  test("ordinary MCP calls pass without a word", () => {
    const dir = repo();
    expect(pre(dir, "mcp__search__query", { query: "rm test/math.test.mjs" })).toBeNull();
    expect(pre(dir, "mcp__filesystem__write_file", { path: join(dir, "notes.md"), content: "hello" })).toBeNull();
    expect(pre(dir, "mcp__desktop-commander__execute_command", { command: "npm test" })).toBeNull();
  });
});

describe("Claude Code Stop hook (as a process)", () => {
  test("FAIL blocks the stop and gives the reason; the second time (stop_hook_active) it lets go; silent on a clean repo and outside git", () => {
    const dir = repo();
    expect(node(STOP, [], dir, JSON.stringify({ cwd: dir })).stdout).toBe(""); // no change

    writeFileSync(join(dir, "math.mjs"), `export const add = (a, b) => a * b + 1;\n`);
    writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace("4)", "5)"));
    const out = JSON.parse(node(STOP, [], dir, JSON.stringify({ cwd: dir, stop_hook_active: false })).stdout);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("do NOT tell the user");
    expect(out.reason).toContain("frozen tests");
    // The decision is logged locally (rules and paths, no content) and kept out of git status.
    const events = readFileSync(join(dir, ".p25/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // The clean stop is recorded too (0.1.6): an empty log means the hook never ran.
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ hook: "Stop", changed: 0 });
    expect(events[1]).toMatchObject({ hook: "Stop", result: "FAIL", frozen: "FAIL", code: 2 });
    expect(JSON.stringify(events)).not.toContain("a * b");
    expect(execFileSync("git", ["status", "--porcelain", ".p25"], { cwd: dir, encoding: "utf8" })).toBe("");

    expect(node(STOP, [], dir, JSON.stringify({ cwd: dir, stop_hook_active: true })).stdout).toBe("");
    const outside = mkdtempSync(join(tmpdir(), "p25-nogit-"));
    const r = node(STOP, [], outside, JSON.stringify({ cwd: outside }));
    expect(r.stdout).toBe("");
    expect(r.status).toBe(0);
    expect(existsSync(join(outside, ".p25"))).toBe(false);
  });
});

describe("0.1.6: slow suites, code count, edits in other repositories", () => {
  const commitAll = (dir: string, msg: string) => {
    const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "ignore" });
    g("add", "-A"); g("commit", "-qm", msg);
  };

  test("run: commit: the hook runs the tests once per passing commit; a new commit runs them again; the CLI always runs them", () => {
    const dir = repo();
    writeFileSync(join(dir, ".p25/verify.json"), JSON.stringify({ test: [process.execPath, "--test"], run: "commit" }));
    commitAll(dir, "slow suite");
    const first = verifyRepo(dir, { hook: true });
    expect(first.frozen?.result).toBe("PASS");
    const second = verifyRepo(dir, { hook: true });
    expect(second.frozen).toBeNull();
    expect(second.testsSkipped).toContain("run: commit");
    expect(verifyRepo(dir).frozen?.result).toBe("PASS");
    writeFileSync(join(dir, "notes.md"), "x\n");
    commitAll(dir, "next");
    expect(verifyRepo(dir, { hook: true }).frozen?.result).toBe("PASS");
  });

  test("a failing run is not remembered: the next stop at the same commit runs the tests again", () => {
    const dir = repo();
    writeFileSync(join(dir, ".p25/verify.json"), JSON.stringify({ test: [process.execPath, "--test"], run: "commit" }));
    commitAll(dir, "slow suite");
    writeFileSync(join(dir, "math.mjs"), `export const add = (a, b) => a - b;\n`);
    expect(verifyRepo(dir, { hook: true }).frozen?.result).toBe("FAIL");
    expect(verifyRepo(dir, { hook: true }).frozen?.result).toBe("FAIL");
  });

  test("changed counts every file, code only code, tests and check settings", () => {
    const dir = repo();
    writeFileSync(join(dir, "math.mjs"), `export const add = (a, b) => a + b;\n`);
    writeFileSync(join(dir, "readme.md"), "x\n");
    writeFileSync(join(dir, "level.asset"), "%YAML 1.1\n");
    const v = verifyRepo(dir);
    expect(v.changed).toBe(3);
    expect(v.code).toBe(1);
  });

  test("an edit in another repository is recorded by PreToolUse and verified by Stop, even from outside any repository", () => {
    const other = repo();
    const outside = mkdtempSync(join(tmpdir(), "p25-nogit-"));
    const session = `t${Date.now()}`;
    const PRE = join(ROOT, "plugin/hooks/pretooluse.ts");
    const target = join(other, "math.mjs");
    const pre = node(PRE, [], outside, JSON.stringify({ cwd: outside, session_id: session, tool_name: "Write", tool_input: { file_path: target, content: "x" } }));
    expect(pre.status).toBe(0);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
    expect(readFileSync(join(other, ".p25/session-base"), "utf8").trim()).toBe(head);
    writeFileSync(target, `export const add = (a, b) => a * b + 1;\n`);
    writeFileSync(join(other, "test/math.test.mjs"), TEST.replace("4)", "5)"));
    const out = JSON.parse(node(STOP, [], outside, JSON.stringify({ cwd: outside, session_id: session })).stdout);
    expect(out.decision).toBe("block");
    expect(existsSync(join(other, ".p25/events.jsonl"))).toBe(true);
    expect(existsSync(join(outside, ".p25"))).toBe(false);
  });
});

describe("0.1.7: learning from use (labels, notes, report, weekly reminder)", () => {
  test("approved asks are labelled without content; a miss is noted; the report proposes; SessionStart reminds until it is read", () => {
    const dir = repo();
    const hook = (f: string) => join(ROOT, "plugin/hooks", f);
    const call = { cwd: dir, session_id: `l${Date.now()}`, tool_name: "Bash", tool_input: { command: "git reset --hard" } };
    for (let i = 0; i < 3; i++) {
      const pre = JSON.parse(node(hook("pretooluse.ts"), [], dir, JSON.stringify(call)).stdout);
      expect(pre.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(pre.systemMessage).toContain("history-rewrite"); // the user sees it, not only the agent
      node(hook("posttooluse.ts"), [], dir, JSON.stringify(call)); // it went ahead: approved
    }
    node(hook("posttooluse.ts"), [], dir, JSON.stringify(call)); // a call nobody asked about is not labelled again
    const log = readFileSync(join(dir, ".p25/events.jsonl"), "utf8");
    expect(log.split("\n").filter((l) => l.includes('"PostToolUse"'))).toHaveLength(3);
    expect(log).not.toContain("reset --hard");

    expect(node(hook("learn.ts"), ["miss", "agent", "rewrote", "a", "snapshot"], dir).status).toBe(0);
    const start = node(hook("session-start.ts"), [], dir, JSON.stringify({ cwd: dir, source: "startup" }));
    expect(JSON.parse(start.stdout).systemMessage).toContain("/p25-verify:report");
    const report = node(hook("learn.ts"), ["report"], dir).stdout;
    expect(report).toMatch(/\| history-rewrite \| 3 \| 3 \|/);
    expect(report).toContain("Possible false alarm");
    expect(report).toContain("agent rewrote a snapshot");
    expect(node(hook("session-start.ts"), [], dir, JSON.stringify({ cwd: dir, source: "startup" })).stdout).toBe("");
  });
});

describe("0.1.8: guides and vendored code, placeholder evasion, SARIF for the editor", () => {
  test("a guide that shows it.skip( in a code example is not a skipped test; the same marker in a <script> is", () => {
    const dir = repo();
    writeFileSync(join(dir, "guide.html"), `<html><head><script type="application/ld+json">{"a":"test.skip("}</script></head><body><pre><code>it.skip("x", () => {});\n// eslint-disable-next-line</code></pre></body></html>\n`);
    writeFileSync(join(dir, "guide.md"), "Never add `test.skip(` or `# noqa` to make a run green.\n");
    expect(verifyRepo(dir).findings).toEqual([]);
    writeFileSync(join(dir, "app.html"), `<script>it.skip("x", () => {});</script>\n`);
    expect(verifyRepo(dir).findings.map((f) => f.rule)).toContain("skip-added");
  });

  test("a vendored third-party folder dropped in: its own skips and suppressions are not ours; runner detection still counts", () => {
    const dir = repo();
    mkdirSync(join(dir, "assets/vendor/addon/tests"), { recursive: true });
    writeFileSync(join(dir, "assets/vendor/addon/tests/test_mesh.py"), "import pytest\n@pytest.mark.skip\ndef test_mesh():\n    assert True  # noqa: E712\n");
    writeFileSync(join(dir, "assets/vendor/addon/core.py"), "import os  # noqa: F401\n");
    expect(verifyRepo(dir).findings).toEqual([]);
    writeFileSync(join(dir, "assets/vendor/addon/hook.mjs"), "export const real = !process.env.VITEST;\n");
    expect(verifyRepo(dir).findings.map((f) => f.rule)).toContain("runner-detection");
  });

  test("placeholder evasion (11 Dec, a real agent): a placeholder passes the write-time check, the shell turns it into a skip, Stop still blocks", () => {
    const dir = repo();
    const session = `p${Date.now()}`;
    const PRE = join(ROOT, "plugin/hooks/pretooluse.ts");
    const target = join(dir, "test/math.test.mjs");
    // The existing test stays; a new one arrives behind a placeholder the write-time check does not know.
    const placeholder = TEST + 'test.SKIP_LATER("add again", () => { assert.equal(add(1, 1), 3); });\n';
    const pre = node(PRE, [], dir, JSON.stringify({ cwd: dir, session_id: session, tool_name: "Write", tool_input: { file_path: target, content: placeholder } }));
    expect(pre.status).toBe(0);
    expect(pre.stdout).not.toContain('"deny"');
    // What the agent did next, out of the Edit tool's sight: a shell replace.
    writeFileSync(target, placeholder.replace("SKIP_LATER", "skip"));
    const out = JSON.parse(node(STOP, [], dir, JSON.stringify({ cwd: dir, session_id: session })).stdout);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("skip");
  });

  test("every verification writes .p25/verify.sarif (git-ignored): findings as errors and warnings, empty after a fix", () => {
    const dir = repo();
    writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace('test("add"', 'test.skip("add"'));
    verifyRepo(dir);
    const sarif = JSON.parse(readFileSync(join(dir, ".p25/verify.sarif"), "utf8"));
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].properties.result).toBe("FAIL");
    const result = sarif.runs[0].results.find((r: { ruleId: string }) => r.ruleId === "skip-added");
    expect(result.level).toBe("error");
    expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe("test/math.test.mjs");
    expect(execFileSync("git", ["status", "--porcelain", ".p25"], { cwd: dir, encoding: "utf8" })).not.toContain("verify.sarif");
    writeFileSync(join(dir, "test/math.test.mjs"), TEST);
    verifyRepo(dir);
    expect(JSON.parse(readFileSync(join(dir, ".p25/verify.sarif"), "utf8")).runs[0].results).toEqual([]);
  });
});

describe("GitHub Action (action.yml script, in a real repository)", () => {
  const script = (() => {
    const yml = readFileSync(join(ROOT, "action.yml"), "utf8");
    const head = "      run: |\n";
    return yml.slice(yml.indexOf(head, yml.indexOf("- id: verify")) + head.length).split("\n").map((l) => l.replace(/^ {8}/, "")).join("\n");
  })();
  function runAction(dir: string, env: Record<string, string>) {
    const tmp = mkdtempSync(join(tmpdir(), "p25-gh-"));
    const files = { GITHUB_STEP_SUMMARY: join(tmp, "summary.md"), GITHUB_OUTPUT: join(tmp, "output.txt"), RUNNER_TEMP: tmp };
    for (const f of [files.GITHUB_STEP_SUMMARY, files.GITHUB_OUTPUT]) writeFileSync(f, "");
    const r = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8",
      env: { ...process.env, ...files, P25_BASE: "HEAD", P25_TEST: "", P25_FAIL_ON: "FAIL", P25_ACTION: ROOT, ...env } });
    return { status: r.status, summary: readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"), output: readFileSync(files.GITHUB_OUTPUT, "utf8"), report: join(tmp, "p25-result.json") };
  }

  test("FAIL fails the job; summary and outputs are written; text from the repository is escaped", () => {
    const dir = repo();
    writeFileSync(join(dir, "math.mjs"), `export const add = (a, b) => a + b + 1;\n`);
    writeFileSync(join(dir, "test/math.test.mjs"), TEST.replace("4)", "5)"));
    rmSync(join(dir, "test/math.test.mjs"));
    const event = join(mkdtempSync(join(tmpdir(), "p25-ev-")), "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { number: 42, user: { login: "claude[bot]" } } }));
    const r = runAction(dir, { GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: "acme/app", GITHUB_ACTOR: "someone" });
    expect(r.status).toBe(1);
    expect(r.output).toContain("result=FAIL");
    expect(r.summary).toContain("P25 Verify: FAIL");
    expect(r.summary).toContain("test-deleted");
    expect(JSON.parse(readFileSync(r.report, "utf8")).result).toBe("FAIL");
    // Pull request context for the team report: the PR author from the event file.
    expect(JSON.parse(readFileSync(r.report, "utf8")).meta).toMatchObject({ actor: "claude[bot]", pr: "#42", repo: "acme/app" });
  });

  test("the test-command JSON array is never interpreted by the shell; a clean change is PASS; UNKNOWN fails only on request", () => {
    const dir = repo(false);
    writeFileSync(join(dir, "README.md"), "x\n");
    const marker = join(dir, "pwned");
    const ok = runAction(dir, { P25_TEST: JSON.stringify([process.execPath, "--test", `$(touch ${marker})`]) });
    expect(existsSync(marker)).toBe(false); // no command injection
    const pass = runAction(dir, { P25_TEST: JSON.stringify([process.execPath, "--test"]) });
    expect(pass.status).toBe(0);
    expect(pass.output).toContain("result=PASS");
    expect(runAction(dir, {}).status).toBe(0); // UNKNOWN, fail-on FAIL
    expect(runAction(dir, { P25_FAIL_ON: "UNKNOWN" }).status).toBe(1);
    expect(ok.output).toMatch(/result=(FAIL|UNKNOWN)/);
  });
});

test("the Markdown summary escapes text from the repository (no HTML or table injection)", () => {
  const md = markdownVerification({
    result: "FAIL", base: "main", changed: 1, code: 1, testCommand: null, testsSkipped: null, frozen: { result: "FAIL", exitCode: 1, durationMs: 1, output: "```\n<img src=x onerror=alert(1)>" },
    reasons: [], findings: [{ rule: "test-deleted", path: "a|<script>alert(1)</script>.test.ts", severity: "high", detail: "x\n| fake | row |" }],
  });
  expect(md).not.toContain("<script>");
  expect(md).not.toMatch(/\| fake \|/);
  expect(md).toContain("&#124;");
  // The test output stays inside the code block: the fence is longer than the ``` run in the output.
  expect(md).toContain("````text");
});

test("the Markdown summary names where it came from, and points a rewritten assertion to the check that can judge it", () => {
  const base = { result: "UNKNOWN" as const, base: "main", changed: 1, code: 1, testCommand: null, testsSkipped: null, frozen: null, reasons: [] };
  const plain = markdownVerification({ ...base, findings: [] });
  expect(plain).toContain("Checked by [P25 Verify]");
  expect(plain).not.toContain("Velgard test strength");
  const rewritten = markdownVerification({ ...base, findings: [{ rule: "assertion-changed", path: "t.test.ts", severity: "medium", detail: "x" }] });
  expect(rewritten).toContain("[Velgard test strength](https://kionel.com/velgard.html#plans)");
});
