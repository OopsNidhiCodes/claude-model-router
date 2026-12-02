import { randomUUID } from "node:crypto";
import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import { ApprovalDecision, needsApproval, summarizeToolCall, ToolCallSummary, truncate } from "../core/agentPermissions";

export interface ToolCallInfo {
  id: string;
  name: string;
  summary: ToolCallSummary;
}

/** How a wrapped tool reports to, and asks permission from, whoever is driving the session. */
export interface ToolHooks {
  /** Tools the user chose "always allow" for; mutated when they do. */
  readonly allowlist: Set<string>;
  onCall(call: ToolCallInfo, awaitingApproval: boolean): void;
  /** Resolves with the user's answer. Must resolve (as "deny") if the turn is stopped while waiting. */
  requestApproval(call: ToolCallInfo, signal: AbortSignal | null | undefined): Promise<ApprovalDecision>;
  onApprovalResolved(id: string, decision: ApprovalDecision): void;
  onResult(id: string, result: { ok: boolean; output: string }): void;
}

export const DENIED_MESSAGE = "The user denied this tool call. Do not retry it; ask the user how to proceed or take a different approach.";

/** Most of a tool's output the UI card shows. The model still gets all of it. */
const MAX_UI_OUTPUT = 8000;

/**
 * Wraps a runnable tool so every call is reported to the UI and, for the
 * approval-gated tools, waits for the user first. A denied call never reaches
 * the real tool; the model gets an error tool_result saying so.
 */
export function wrapWithApproval(tool: BetaRunnableTool, hooks: ToolHooks): BetaRunnableTool {
  return {
    ...tool,
    run: async (input, context) => {
      const call: ToolCallInfo = { id: context?.toolUse.id ?? randomUUID(), name: tool.name, summary: summarizeToolCall(tool.name, input) };
      const gated = needsApproval(tool.name, hooks.allowlist);
      hooks.onCall(call, gated);

      if (gated) {
        const decision = context?.signal?.aborted ? "deny" : await hooks.requestApproval(call, context?.signal);
        if (decision === "always") hooks.allowlist.add(tool.name);
        hooks.onApprovalResolved(call.id, decision);
        if (decision === "deny") {
          hooks.onResult(call.id, { ok: false, output: "Denied." });
          throw new Error(DENIED_MESSAGE);
        }
      }

      try {
        const result = await tool.run(input, context);
        hooks.onResult(call.id, { ok: true, output: truncate(resultText(result), MAX_UI_OUTPUT) });
        return result;
      } catch (err) {
        hooks.onResult(call.id, { ok: false, output: truncate(errorText(err), MAX_UI_OUTPUT) });
        throw err;
      }
    },
  };
}

function resultText(result: Awaited<ReturnType<BetaRunnableTool["run"]>>): string {
  if (typeof result === "string") return result;
  return result.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
}

function errorText(err: unknown): string {
  const content = (err as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  return err instanceof Error ? err.message : String(err);
}
