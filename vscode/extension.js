// SPDX-License-Identifier: Apache-2.0
// P25 Verify for VS Code: the last verification in the status bar, its findings in the Problems panel.
// Reads .p25/verify.sarif, which every P25 Verify run writes (CLI, Claude Code hooks, CI checkout). Runs nothing itself.
const vscode = require("vscode");
const path = require("node:path");
const fs = require("node:fs");

const LEVEL = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, note: vscode.DiagnosticSeverity.Information };

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = "workbench.actions.view.problems";
  const problems = vscode.languages.createDiagnosticCollection("p25-verify");
  context.subscriptions.push(bar, problems);

  const refresh = () => {
    problems.clear();
    let worst = null, count = 0, reasons = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const file = path.join(folder.uri.fsPath, ".p25", "verify.sarif");
      let sarif;
      try { sarif = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      const run = sarif.runs?.[0];
      if (!run) continue;
      const result = run.properties?.result ?? (run.results?.some((r) => r.level === "error") ? "FAIL" : "PASS");
      worst = worst === "FAIL" || result === "FAIL" ? "FAIL" : worst === "UNKNOWN" || result === "UNKNOWN" ? "UNKNOWN" : "PASS";
      reasons.push(...(run.properties?.reasons ?? []));
      const byFile = new Map();
      for (const r of run.results ?? []) {
        count++;
        const loc = r.locations?.[0]?.physicalLocation;
        const uri = loc?.artifactLocation?.uri;
        const target = uri ? vscode.Uri.file(path.join(folder.uri.fsPath, uri)) : vscode.Uri.file(file);
        const line = Math.max(0, (loc?.region?.startLine ?? 1) - 1);
        const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 200), r.message?.text ?? r.ruleId, LEVEL[r.level] ?? vscode.DiagnosticSeverity.Warning);
        d.source = "P25 Verify";
        d.code = r.ruleId;
        const key = target.toString();
        if (!byFile.has(key)) byFile.set(key, [target, []]);
        byFile.get(key)[1].push(d);
      }
      for (const [target, list] of byFile.values()) problems.set(target, list);
    }
    if (!worst) { bar.hide(); return; }
    bar.text = worst === "PASS" ? "$(pass) P25: PASS" : worst === "FAIL" ? `$(error) P25: FAIL${count ? ` (${count})` : ""}` : "$(question) P25: UNKNOWN";
    bar.tooltip = worst === "PASS" ? "Independent verification passed: no weakened checks, the base's tests pass." : `Independent verification: ${worst}\n${reasons.join("\n")}\nClick for the findings.`;
    bar.backgroundColor = worst === "FAIL" ? new vscode.ThemeColor("statusBarItem.errorBackground") : worst === "UNKNOWN" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    bar.show();
  };

  const watcher = vscode.workspace.createFileSystemWatcher("**/.p25/verify.sarif");
  watcher.onDidChange(refresh); watcher.onDidCreate(refresh); watcher.onDidDelete(refresh);
  context.subscriptions.push(watcher, vscode.workspace.onDidChangeWorkspaceFolders(refresh), vscode.commands.registerCommand("p25verify.refresh", refresh));
  refresh();
}

module.exports = { activate, deactivate() {} };
