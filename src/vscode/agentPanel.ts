import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { AgentEvent, AgentSession } from "../agent/agentSession";
import { ApprovalDecision } from "../core/agentPermissions";
import { MARKDOWN_CSS, MARKDOWN_JS, markdownResourceRoots, markdownScriptTag } from "./markdownView";
import { RouterService } from "./routerService";

type FromWebview =
  | { type: "send"; text: string }
  | { type: "stop" }
  | { type: "clear" }
  | { type: "approval"; id: string; decision: ApprovalDecision };

/**
 * Agent chat: like ChatPanel, but the model can use tools (bash, read, write,
 * edit, glob, grep) in the open workspace, with bash/write/edit waiting for
 * the user's approval. One conversation (and one bash process) per panel.
 */
export class AgentPanel implements vscode.Disposable {
  private static current: AgentPanel | undefined;

  /** @param memoryStorageDir Per-workspace extension storage, where the memory tool keeps its notes. */
  static show(service: RouterService, workdir: string, memoryStorageDir: string | undefined, extensionUri: vscode.Uri) {
    if (AgentPanel.current) {
      AgentPanel.current.panel.reveal();
      return;
    }
    AgentPanel.current = new AgentPanel(service, workdir, memoryStorageDir, extensionUri);
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly session: AgentSession;
  private readonly disposables: vscode.Disposable[] = [];

  private constructor(service: RouterService, workdir: string, memoryStorageDir: string | undefined, extensionUri: vscode.Uri) {
    this.panel = vscode.window.createWebviewPanel("claudeRouter.agent", "Claude Router Agent", vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: markdownResourceRoots(extensionUri),
    });
    this.session = new AgentSession(service, workdir, (event) => this.post(event), memoryStorageDir);
    const nonce = randomBytes(16).toString("base64");
    this.panel.webview.html = html(nonce, this.panel.webview.cspSource, workdir, markdownScriptTag(this.panel.webview, extensionUri, nonce));
    this.panel.webview.onDidReceiveMessage((msg: FromWebview) => void this.handle(msg), undefined, this.disposables);
    this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
    for (const text of this.session.notices) this.post({ type: "notice", text });
    void this.session.describeSkills().then((text) => text && this.post({ type: "notice", text }));
  }

  private post(event: AgentEvent) {
    void this.panel.webview.postMessage(event);
  }

  private async handle(msg: FromWebview) {
    switch (msg.type) {
      case "stop":
        return this.session.abort();
      case "clear":
        return this.session.clear();
      case "approval":
        return this.session.resolveApproval(msg.id, msg.decision);
      case "send":
        return this.session.send(msg.text);
    }
  }

  dispose() {
    AgentPanel.current = undefined;
    // Kills the persistent bash process too, so closing the panel leaves nothing running.
    void this.session.dispose();
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function html(nonce: string, cspSource: string, workdir: string, markdownScript: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px; display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; margin: 0; }
  header { font-size: 0.85em; opacity: 0.7; padding: 8px 0 4px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #log { flex: 1; overflow-y: auto; padding: 12px 0; }
  .turn { margin-bottom: 14px; }
  .role { font-size: 0.85em; opacity: 0.75; margin-bottom: 4px; }
  .model { font-family: var(--vscode-editor-font-family); background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 3px; padding: 0 5px; }
  .text { white-space: pre-wrap; word-wrap: break-word; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); margin: 4px 0; }
  .user .text { background: var(--vscode-input-background); padding: 6px 8px; border-radius: 4px; }
  .note { font-size: 0.85em; color: var(--vscode-editorWarning-foreground); margin-top: 4px; }
  .error { color: var(--vscode-errorForeground); }
  .tool { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin: 6px 0; font-size: 0.9em; }
  .tool.awaiting { border-color: var(--vscode-focusBorder); }
  .tool summary { cursor: pointer; padding: 4px 8px; display: flex; gap: 8px; align-items: center; list-style: none; }
  .tool summary::-webkit-details-marker { display: none; }
  .tool .title { flex: 1; font-family: var(--vscode-editor-font-family); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tool .name { font-weight: 600; }
  .chip { font-size: 0.8em; border-radius: 8px; padding: 0 6px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); white-space: nowrap; }
  .chip.ok { background: var(--vscode-testing-iconPassed, #388a34); color: #fff; }
  .chip.fail { background: var(--vscode-testing-iconFailed, #c72e0f); color: #fff; }
  .chip.server { background: transparent; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-panel-border); }
  .chip.wait { background: var(--vscode-editorWarning-foreground); color: var(--vscode-editor-background); }
  pre { margin: 0; padding: 6px 8px; max-height: 300px; overflow: auto; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); white-space: pre-wrap; word-wrap: break-word; border-top: 1px solid var(--vscode-panel-border); }
  .add { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
  .del { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
  .approve-row { display: flex; gap: 6px; padding: 6px 8px; border-top: 1px solid var(--vscode-panel-border); align-items: center; }
  .approve-row span { flex: 1; font-size: 0.9em; }
  form { border-top: 1px solid var(--vscode-panel-border); padding: 8px 0 12px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 64px; resize: vertical; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); font-family: inherit; padding: 6px; }
  .row { display: flex; gap: 8px; align-items: center; margin-top: 6px; justify-content: flex-end; }
  .row .hint { flex: 1; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 12px; cursor: pointer; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:disabled { opacity: 0.5; cursor: default; }
  .hint { font-size: 0.8em; opacity: 0.6; }
${MARKDOWN_CSS}
</style>
</head>
<body>
<header title="${escapeHtml(workdir)}">Agent · tools run in ${escapeHtml(workdir)} · bash, write and edit ask first</header>
<div id="log"></div>
<form id="form">
  <textarea id="input" placeholder="Give the agent a task. Start with /haiku, /sonnet, /opus or /fable to choose the model, or /skill-name to use a skill."></textarea>
  <div class="row">
    <span class="hint">Enter to send, Shift+Enter for a new line.</span>
    <button type="button" class="secondary" id="clear">New chat</button>
    <button type="button" class="secondary" id="stop" disabled>Stop</button>
    <button type="submit" id="send">Send</button>
  </div>
</form>
${markdownScript}
<script nonce="${nonce}">
${MARKDOWN_JS}
  const vscode = acquireVsCodeApi();
  const log = document.getElementById("log");
  const input = document.getElementById("input");
  const send = document.getElementById("send");
  const stop = document.getElementById("stop");
  let current = null;      // the assistant turn element
  let textEl = null;       // the text block currently receiving deltas
  let lastUserTurn = null;
  const cards = new Map(); // tool_use id -> card parts

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function scroll() { log.scrollTop = log.scrollHeight; }
  function turn(cls, roleNodes) {
    const t = el("div", "turn " + cls);
    const role = el("div", "role");
    role.append(...roleNodes);
    t.append(role);
    log.append(t);
    scroll();
    return t;
  }
  function note(parent, text, cls) { parent.append(el("div", "note" + (cls ? " " + cls : ""), text)); scroll(); }
  function busy(on) { send.disabled = on; stop.disabled = !on; }
  function container() { return current || lastUserTurn || log; }

  function renderDetail(pre, text, diff) {
    if (!diff) { pre.textContent = text; return; }
    for (const line of text.split("\\n")) {
      const span = el("span", line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : "", line + "\\n");
      pre.append(span);
    }
  }

  function toolCard(data) {
    const details = el("details", "tool");
    const summary = el("summary");
    const chip = el("span", "chip", "running");
    summary.append(el("span", "name", data.name), el("span", "title", data.summary.title));
    if (data.server) {
      const where = el("span", "chip server", "server");
      where.title = "Ran on Anthropic's servers, not on this machine";
      summary.append(where);
    }
    summary.append(chip);
    summary.title = data.summary.title;
    details.append(summary);
    if (data.summary.detail) {
      const pre = el("pre");
      renderDetail(pre, data.summary.detail, data.summary.diff);
      details.append(pre);
    }
    const card = { details, chip, approveRow: null };
    if (data.awaitingApproval) {
      details.open = true;
      details.classList.add("awaiting");
      chip.textContent = "needs approval";
      chip.className = "chip wait";
      const row = el("div", "approve-row");
      const label = el("span", "", "Allow this " + data.name + " call?");
      const approve = el("button", "", "Approve");
      const always = el("button", "secondary", "Always allow " + data.name);
      const deny = el("button", "secondary", "Deny");
      always.title = "Approve this and every later " + data.name + " call in this chat";
      const answer = (decision) => {
        for (const b of [approve, always, deny]) b.disabled = true;
        vscode.postMessage({ type: "approval", id: data.id, decision });
      };
      approve.addEventListener("click", () => answer("approve"));
      always.addEventListener("click", () => answer("always"));
      deny.addEventListener("click", () => answer("deny"));
      row.append(label, approve, always, deny);
      details.append(row);
      card.approveRow = row;
      approve.focus();
    }
    cards.set(data.id, card);
    container().append(details);
    textEl = null;
    scroll();
  }

  document.getElementById("form").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value;
    if (!text.trim() || send.disabled) return;
    lastUserTurn = turn("user", ["You"]);
    lastUserTurn.append(el("div", "text", text));
    current = null;
    input.value = "";
    busy(true);
    vscode.postMessage({ type: "send", text });
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); document.getElementById("form").requestSubmit(); }
  });
  stop.addEventListener("click", () => vscode.postMessage({ type: "stop" }));
  document.getElementById("clear").addEventListener("click", () => {
    log.textContent = "";
    cards.clear();
    current = textEl = lastUserTurn = null;
    busy(false);
    vscode.postMessage({ type: "clear" });
  });

  window.addEventListener("message", ({ data }) => {
    switch (data.type) {
      case "notice":
        note(log, data.text);
        break;
      case "rejected":
        if (lastUserTurn) note(lastUserTurn, "Not sent: routing was rejected.", "error");
        busy(false);
        break;
      case "start": {
        const badge = el("span", "model", data.label);
        badge.title = data.modelId;
        current = turn("assistant", [badge]);
        textEl = null;
        break;
      }
      case "text":
        if (!textEl) { textEl = el("div", "text md"); container().append(textEl); }
        appendMarkdown(textEl, data.text);
        requestAnimationFrame(scroll);
        break;
      case "toolCall":
        toolCard(data);
        break;
      case "approvalResolved": {
        const card = cards.get(data.id);
        if (!card) break;
        card.details.classList.remove("awaiting");
        if (card.approveRow) { card.approveRow.remove(); card.approveRow = null; }
        if (data.decision === "deny") { card.chip.textContent = "denied"; card.chip.className = "chip fail"; card.details.open = false; }
        else { card.chip.textContent = "running"; card.chip.className = "chip"; }
        break;
      }
      case "toolResult": {
        const card = cards.get(data.id);
        if (!card) break;
        if (card.chip.textContent !== "denied") {
          card.chip.textContent = data.ok ? "done" : "error";
          card.chip.className = "chip " + (data.ok ? "ok" : "fail");
        }
        if (data.output) {
          const pre = el("pre", data.ok ? "" : "error", data.output);
          card.details.append(pre);
        }
        if (data.ok) card.details.open = false;
        scroll();
        break;
      }
      case "escalating":
        // The bare ESCALATE reply is not worth keeping on screen.
        if (textEl) textEl.remove();
        textEl = null;
        if (current) note(current, data.note);
        break;
      case "turnEnd":
        if (current) {
          if (data.note) note(current, data.note);
          if (data.floorNotice) note(current, data.floorNotice);
        }
        current = textEl = null;
        busy(false);
        break;
      case "error":
        note(container(), data.text, "error");
        current = textEl = null;
        busy(false);
        break;
    }
  });
</script>
</body>
</html>`;
}
