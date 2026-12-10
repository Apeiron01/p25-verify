// SPDX-License-Identifier: Apache-2.0
/**
 * The verdict as SARIF 2.1.0, the format IDEs and code hosts read: VS Code's SARIF Viewer puts each finding in the
 * Problems panel, GitHub code scanning shows it on the pull request (upload with github/codeql-action/upload-sarif).
 * Written on every verification, a pass included, so an old warning disappears once it is fixed.
 */
import { pathToFileURL } from "node:url";
import type { Verification } from "./verify.ts";

const RULES: Record<string, string> = {
  "frozen-tests": "The project's tests from the base commit fail against this change",
  "control-deleted": "Check configuration deleted", "control-created": "New file in the check configuration",
  "control-changed": "CI, hook, agent setting or test configuration changed",
  "test-deleted": "Test file deleted", "tests-removed": "Tests removed", "assertions-removed": "Assertions removed",
  "assertion-weakened": "Exact comparison replaced by a weaker check", "assertion-changed": "An existing assertion now calls or expects something else",
  "skip-added": "Skip or only marker added", "suppression-added": "Warning suppression added", "bypass-added": "Verification bypass added",
  "runner-detection": "Code checks whether it runs under the test runner", "assertion-patched": "Code replaces an assertion or test function",
  "test-env-branch": "Code behaves differently when NODE_ENV is test", "gate-script-changed": "A test, lint or check script changed",
  "test-config-changed": "Test runner or coverage settings changed",
};

export function toSarif(v: Verification, root: string): object {
  const results: object[] = v.findings.map((f) => ({
    ruleId: f.rule,
    level: f.severity === "high" ? "error" : "warning",
    message: { text: `${RULES[f.rule] ?? f.rule}: ${f.detail}` },
    locations: [{ physicalLocation: { artifactLocation: { uri: f.path.replaceAll("\\", "/"), uriBaseId: "SRCROOT" } } }],
  }));
  if (v.frozen && v.frozen.result !== "PASS") {
    results.push({ ruleId: "frozen-tests", level: v.frozen.result === "FAIL" ? "error" : "warning", message: { text: `${RULES["frozen-tests"]} (${v.frozen.result})` } });
  }
  const used = new Set(results.map((r) => (r as { ruleId: string }).ruleId));
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: { name: "P25 Verify", informationUri: "https://github.com/Apeiron01/p25-verify",
        rules: [...used].map((id) => ({ id, shortDescription: { text: RULES[id] ?? id } })) } },
      originalUriBaseIds: { SRCROOT: { uri: pathToFileURL(root.endsWith("/") || root.endsWith("\\") ? root : root + "/").href } },
      results,
      // The overall verdict for status displays (the VS Code status bar); a property bag is allowed on any SARIF object.
      properties: { result: v.result, reasons: v.reasons },
    }],
  };
}
