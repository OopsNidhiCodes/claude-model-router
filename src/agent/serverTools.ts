import type Anthropic from "@anthropic-ai/sdk";
import { ToolCallSummary, truncate } from "../core/agentPermissions";

type ToolUnion = Anthropic.Beta.Messages.BetaToolUnion;
type ContentBlock = Anthropic.Beta.Messages.BetaContentBlock;

/**
 * Server-side tools: Anthropic runs them, not this extension, so they need
 * no local implementation — and they can't be put behind the approval prompt
 * either, since the call has already happened by the time the reply arrives.
 * That's why each is off by default behind its own setting.
 */
export interface ServerToolSettings {
  webSearch: boolean;
  webFetch: boolean;
  codeExecution: boolean;
}

/** Searches one request may make, so a runaway loop can't rack up per-search charges. */
export const WEB_SEARCH_MAX_USES = 5;
/** Fetches one request may make. */
export const WEB_FETCH_MAX_USES = 5;

/**
 * Models that accept the dynamic-filtering web tool variants (the 2026 ones,
 * which run code server-side to filter results): Fable/Mythos, Opus 4.6+ and
 * Sonnet 4.6+. Everything else — Haiku in particular, which the router picks
 * often — gets the basic variants, which every current model accepts.
 */
export function supportsDynamicWebTools(modelId: string): boolean {
  return /^claude-(fable|mythos)-/.test(modelId) || /^claude-(opus|sonnet)-(5|4-[6-9])\b/.test(modelId);
}

/**
 * The server tools to send for `modelId`. Rebuilt per model, so an escalation
 * mid-turn gets the variants the new model accepts.
 */
export function serverToolDefinitions(settings: ServerToolSettings, modelId: string): ToolUnion[] {
  // The dynamic web variants bring their own code execution under the hood; declaring code_execution as well would
  // give the model two execution environments, so with code execution on the web tools use the basic variants.
  const dynamic = supportsDynamicWebTools(modelId) && !settings.codeExecution;
  const tools: ToolUnion[] = [];
  if (settings.webSearch) {
    tools.push(
      dynamic
        ? { type: "web_search_20260318", name: "web_search", max_uses: WEB_SEARCH_MAX_USES }
        : { type: "web_search_20250305", name: "web_search", max_uses: WEB_SEARCH_MAX_USES },
    );
  }
  if (settings.webFetch) {
    tools.push(
      dynamic
        ? { type: "web_fetch_20260318", name: "web_fetch", max_uses: WEB_FETCH_MAX_USES }
        : { type: "web_fetch_20250910", name: "web_fetch", max_uses: WEB_FETCH_MAX_USES },
    );
  }
  if (settings.codeExecution) tools.push({ type: "code_execution_20260521", name: "code_execution" });
  return tools;
}

/** Extra system-prompt guidance for whichever server tools are on, so the model doesn't confuse them with the local ones. */
export function serverToolGuidance(settings: ServerToolSettings): string {
  const parts: string[] = [];
  if (settings.webSearch || settings.webFetch) {
    parts.push("Web tools are available; use them for facts that may be newer than your training data or that aren't in the workspace.");
  }
  if (settings.codeExecution) {
    parts.push(
      "code_execution runs in a remote Anthropic sandbox, NOT in the user's workspace: it cannot see or change the user's files. " +
        "Use the local bash/read/write/edit tools for anything in the workspace, and code_execution only for self-contained computation.",
    );
  }
  return parts.join(" ");
}

/** The server tool call blocks of a reply, as the panel's tool-call cards. Undefined for any other block. */
export function serverToolCall(block: ContentBlock): { id: string; name: string; summary: ToolCallSummary } | undefined {
  if (block.type !== "server_tool_use") return undefined;
  const input = (block.input ?? {}) as Record<string, unknown>;
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  let summary: ToolCallSummary;
  switch (block.name) {
    case "web_search":
      summary = { title: `Search "${str("query")}"` };
      break;
    case "web_fetch":
      summary = { title: `Fetch ${str("url")}` };
      break;
    case "code_execution": {
      const code = str("code");
      summary = { title: "Run code (remote sandbox)", detail: code ? truncate(code, 4000) : undefined };
      break;
    }
    case "bash_code_execution":
      summary = { title: `$ ${truncate(str("command").split("\n")[0], 160)} (remote sandbox)`, detail: str("command").includes("\n") ? truncate(str("command"), 4000) : undefined };
      break;
    case "text_editor_code_execution":
      summary = { title: `${str("command") || "edit"} ${str("path")} (remote sandbox)`.replace(/\s+/g, " ").trim() };
      break;
    default:
      summary = { title: `${block.name} ${truncate(JSON.stringify(block.input), 160)}` };
  }
  return { id: block.id, name: block.name, summary };
}

/** A server tool result block, as the outcome of the card with the same id. Undefined for any other block. */
export function serverToolResult(block: ContentBlock): { id: string; ok: boolean; output: string } | undefined {
  switch (block.type) {
    case "web_search_tool_result": {
      const c = block.content;
      if (!Array.isArray(c)) return { id: block.tool_use_id, ok: false, output: `Search failed: ${c.error_code}` };
      const lines = c.map((r) => `${r.title} — ${r.url}`);
      return { id: block.tool_use_id, ok: true, output: lines.length ? lines.join("\n") : "No results." };
    }
    case "web_fetch_tool_result": {
      const c = block.content;
      if (c.type === "web_fetch_tool_result_error") return { id: block.tool_use_id, ok: false, output: `Fetch failed: ${c.error_code}` };
      const title = c.content.title ? ` (${c.content.title})` : "";
      return { id: block.tool_use_id, ok: true, output: `Fetched ${c.url}${title}` };
    }
    case "code_execution_tool_result":
    case "bash_code_execution_tool_result": {
      const c = block.content as { type: string; error_code?: string; stdout?: string; stderr?: string; return_code?: number };
      if (c.error_code !== undefined) return { id: block.tool_use_id, ok: false, output: `Execution failed: ${c.error_code}` };
      const stdout = c.stdout ?? (c.type === "encrypted_code_execution_result" ? "(output is encrypted)" : "");
      const output = [stdout, c.stderr ? `stderr:\n${c.stderr}` : "", c.return_code ? `exit ${c.return_code}` : ""].filter(Boolean).join("\n");
      return { id: block.tool_use_id, ok: (c.return_code ?? 0) === 0, output: truncate(output || "(no output)", 8000) };
    }
    case "text_editor_code_execution_tool_result": {
      const c = block.content as { type: string; error_code?: string; content?: string };
      if (c.error_code !== undefined) return { id: block.tool_use_id, ok: false, output: `Failed: ${c.error_code}` };
      return { id: block.tool_use_id, ok: true, output: truncate(c.content ?? c.type.replace(/_/g, " "), 8000) };
    }
    default:
      return undefined;
  }
}
