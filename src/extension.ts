import * as vscode from "vscode";
import { memoryRootPath } from "./agent/agentMemory";
import { agentUnsupportedReason } from "./agent/agentTools";
import { BUDGET_MODE_LABEL } from "./core/budget";
import { BUDGET_MODES, FAMILIES } from "./core/types";
import { AgentPanel } from "./vscode/agentPanel";
import { ChatPanel } from "./vscode/chatPanel";
import { API_KEY_SECRET, API_KEYS_SECRET, readApiKeyPool, readProfiles, readSettings, SECTION, writeApiKeyPool } from "./vscode/config";
import { DecisionLogPanel } from "./vscode/decisionLogPanel";
import { editSelection } from "./vscode/inlineEdit";
import { RouterService } from "./vscode/routerService";

export function activate(context: vscode.ExtensionContext) {
  const service = new RouterService(context);
  context.subscriptions.push(service);

  const command = (id: string, fn: () => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  command("claudeRouter.openChat", () => ChatPanel.show(service, context.extensionUri));
  command("claudeRouter.editSelection", () => editSelection(service));

  command("claudeRouter.openAgentChat", () => {
    const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "file");
    if (!folder) {
      void vscode.window.showErrorMessage("Claude Router: agent chat works on a folder on disk. Open a folder first.");
      return;
    }
    const provider = readSettings().provider;
    if (provider !== "anthropic") {
      void vscode.window.showInformationMessage(
        `Claude Router: agent chat needs the Claude API (claudeRouter.provider = "anthropic"); it isn't available through ${provider} yet. The regular chat still works.`,
      );
      return;
    }
    const unsupported = agentUnsupportedReason();
    if (unsupported) {
      void vscode.window.showErrorMessage(`Claude Router: ${unsupported}`);
      return;
    }
    if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
      void vscode.window.showInformationMessage(`Claude Router: agent tools are limited to the first workspace folder, ${folder.name}.`);
    }
    AgentPanel.show(service, folder.uri.fsPath, context.storageUri?.fsPath, context.extensionUri);
  });

  command("claudeRouter.openAgentMemory", async () => {
    const storage = context.storageUri?.fsPath;
    if (!storage) {
      void vscode.window.showInformationMessage("Claude Router: agent memory is per workspace. Open a folder first.");
      return;
    }
    const root = vscode.Uri.file(memoryRootPath(storage));
    await vscode.workspace.fs.createDirectory(root);
    await vscode.commands.executeCommand("revealFileInOS", root);
  });

  command("claudeRouter.clearAgentMemory", async () => {
    const storage = context.storageUri?.fsPath;
    if (!storage) return;
    const answer = await vscode.window.showWarningMessage(
      "Delete everything the agent has saved to memory for this workspace? This can't be undone.",
      { modal: true },
      "Delete",
    );
    if (answer !== "Delete") return;
    await vscode.workspace.fs.delete(vscode.Uri.file(memoryRootPath(storage)), { recursive: true, useTrash: false }).then(undefined, () => undefined);
    void vscode.window.showInformationMessage("Claude Router: agent memory cleared for this workspace.");
  });

  command("claudeRouter.pickFamily", async () => {
    const current = readSettings().pinnedFamily;
    const items = (["auto", ...FAMILIES] as const).map((f) => ({
      label: f === "auto" ? "Auto (local classifier)" : f[0].toUpperCase() + f.slice(1),
      description: f === current ? "current" : undefined,
      value: f,
    }));
    const pick = await vscode.window.showQuickPick(items, { title: "Claude Router: pin a model family" });
    if (pick) await vscode.workspace.getConfiguration(SECTION).update("pinnedFamily", pick.value, vscode.ConfigurationTarget.Global);
  });

  command("claudeRouter.setBudgetMode", async () => {
    const current = readSettings().budgetMode;
    const items = BUDGET_MODES.map((mode) => ({
      label: BUDGET_MODE_LABEL[mode],
      description: mode === current ? "current" : undefined,
      value: mode,
    }));
    const pick = await vscode.window.showQuickPick(items, { title: "Claude Router: budget mode" });
    if (pick) await vscode.workspace.getConfiguration(SECTION).update("budgetMode", pick.value, vscode.ConfigurationTarget.Global);
  });

  command("claudeRouter.applyProfile", async () => {
    const { profiles, errors } = readProfiles();
    if (errors.length) {
      void vscode.window.showWarningMessage(`Claude Router: ignoring ${errors.length} invalid profile(s) in settings: ${errors.join("; ")}`);
    }
    if (profiles.length === 0) {
      void vscode.window.showInformationMessage("Claude Router: no profiles configured (claudeRouter.profiles).");
      return;
    }
    const items = profiles.map((p) => ({
      label: p.name,
      description: `${p.pinnedFamily} · ${p.budgetMode}`,
      profile: p,
    }));
    const pick = await vscode.window.showQuickPick(items, { title: "Claude Router: apply a profile" });
    if (!pick) return;
    const cfg = vscode.workspace.getConfiguration(SECTION);
    await cfg.update("pinnedFamily", pick.profile.pinnedFamily, vscode.ConfigurationTarget.Global);
    await cfg.update("budgetMode", pick.profile.budgetMode, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`Claude Router: applied profile "${pick.profile.name}".`);
  });

  command("claudeRouter.setApiKey", async () => {
    const key = await vscode.window.showInputBox({ title: "Anthropic API key", password: true, ignoreFocusOut: true, placeHolder: "sk-ant-..." });
    if (!key?.trim()) return;
    await writeApiKeyPool(context.secrets, [key.trim()]);
    void vscode.window.showInformationMessage("Claude Router: API key saved to SecretStorage.");
  });

  command("claudeRouter.addApiKey", async () => {
    const key = await vscode.window.showInputBox({
      title: "Additional Anthropic API key",
      prompt: "Added to the pool; requests rotate across all keys, skipping one that was just rate limited.",
      password: true,
      ignoreFocusOut: true,
      placeHolder: "sk-ant-...",
    });
    if (!key?.trim()) return;
    const trimmed = key.trim();
    const pool = await readApiKeyPool(context.secrets);
    if (pool.includes(trimmed)) {
      void vscode.window.showInformationMessage("Claude Router: that key is already in the pool.");
      return;
    }
    await writeApiKeyPool(context.secrets, [...pool, trimmed]);
    void vscode.window.showInformationMessage(`Claude Router: added. Pool now has ${pool.length + 1} key(s).`);
  });

  command("claudeRouter.clearApiKey", async () => {
    await context.secrets.delete(API_KEY_SECRET);
    await context.secrets.delete(API_KEYS_SECRET);
    void vscode.window.showInformationMessage("Claude Router: API key(s) removed.");
  });

  command("claudeRouter.openDecisionLog", () => service.log.open());
  command("claudeRouter.openDecisionLogViewer", () => DecisionLogPanel.show(service.log));
  command("claudeRouter.clearDecisionLog", () => service.log.clear());

  command("claudeRouter.rescanWorkspace", async () => {
    const profile = await service.scanner.scan();
    void vscode.window.showInformationMessage(
      profile.strictModern
        ? `Claude Router: strict-modern workspace (${profile.markers.join(", ")}). Legacy-generation pins upgrade to the current version.`
        : "Claude Router: no strict-modern markers found.",
    );
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(SECTION)) return;
      if (e.affectsConfiguration(`${SECTION}.registryPath`)) service.reloadRegistry();
      if (e.affectsConfiguration(`${SECTION}.decisionLog`)) void service.refreshLearnedAdjustment();
      service.statusBar.showSettings(readSettings());
    }),
  );
}

export function deactivate() {}
