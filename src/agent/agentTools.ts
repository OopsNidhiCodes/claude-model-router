import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import { betaAgentToolset20260401 } from "@anthropic-ai/sdk/tools/agent-toolset/node";
import { ToolHooks, wrapWithApproval } from "./approval";

/** The toolset's `glob` uses native `fs.glob`, added in Node 22. */
const MIN_NODE_MAJOR = 22;

/**
 * Why agent mode can't run in this VS Code, or undefined if it can. Checked
 * before the toolset is built: older VS Code builds ship Electron with Node 20,
 * and the extension's `engines.vscode` floor still allows them for everything else.
 */
export function agentUnsupportedReason(nodeVersion = process.versions.node): string | undefined {
  const major = Number(nodeVersion.split(".")[0]);
  if (major >= MIN_NODE_MAJOR) return undefined;
  return `Agent chat needs a VS Code build running Node ${MIN_NODE_MAJOR} or newer (this one runs Node ${nodeVersion}). Update VS Code to use it.`;
}

export interface AgentTools {
  tools: BetaRunnableTool[];
  /** Shown once when the session starts, e.g. that bash is unavailable on this platform. */
  notices: string[];
  /**
   * Directories outside the workspace the file tools may also read but never
   * write or edit (user skill folders). Replaces the previous list. Doesn't
   * affect bash, which was never confined.
   */
  setReadOnlyRoots(dirs: readonly string[]): void;
  /** Releases what the tools hold, critically the persistent bash process. */
  close(): Promise<void>;
}

/**
 * bash/read/write/edit/glob/grep confined to `workdir` (the file tools are
 * symlink-safe; bash is a real, unsandboxed shell started there), each wrapped
 * so bash/write/edit wait for the user's approval.
 */
export function buildAgentTools(opts: { workdir: string; hooks: ToolHooks; platform?: NodeJS.Platform }): AgentTools {
  const notices: string[] = [];
  // The toolset reads both lists from this object on every call, so `setReadOnlyRoots` can change them in place.
  const allowedRoots: string[] = [];
  const readOnlyRoots: string[] = [];
  let raw = betaAgentToolset20260401({ workdir: opts.workdir, allowedRoots, readOnlyRoots });
  if ((opts.platform ?? process.platform) === "win32") {
    // The toolset's bash tool spawns /bin/bash, which doesn't exist on Windows.
    raw = raw.filter((t) => t.name !== "bash");
    notices.push("The bash tool isn't available on Windows. The agent can still read, search and edit files.");
  }
  return {
    tools: raw.map((t) => wrapWithApproval(t, opts.hooks)),
    notices,
    setReadOnlyRoots(dirs) {
      allowedRoots.splice(0, allowedRoots.length, ...dirs);
      readOnlyRoots.splice(0, readOnlyRoots.length, ...dirs);
    },
    async close() {
      await Promise.allSettled(raw.map(async (t) => t.close?.()));
    },
  };
}
