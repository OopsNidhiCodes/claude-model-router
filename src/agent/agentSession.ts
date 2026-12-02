import Anthropic from "@anthropic-ai/sdk";
import { appendUserText, closeInterruptedHistory } from "../core/agentHistory";
import { ApprovalDecision, ToolCallSummary } from "../core/agentPermissions";
import { Escalation } from "../core/decisionLog";
import { DispatchCapState, INITIAL_DISPATCH_CAP_STATE, trackDispatch } from "../core/dispatchCap";
import { isEscalationRequest, nextFamily, systemPromptFor } from "../core/escalation";
import { Family, RouteDecision } from "../core/types";
import { DEFAULT_KEY_COOLDOWN_MS, describeError, Message, MessageParam, messageText, retryAfterMs } from "../providers/provider";
import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import { agentMaxIterations, agentMemoryEnabled, agentServerTools, agentSkillSettings, dispatchCapMaxConsecutiveTurns, maxAutoEscalations, maxTokens } from "../vscode/config";
import { FORMAT_GUIDANCE } from "../vscode/markdownView";
import { RouterService } from "../vscode/routerService";
import { extractSkillInvocation, invokedSkillMessage, Skill, skillsPromptSection } from "../core/skills";
import { buildMemoryTool, MEMORY_GUIDANCE } from "./agentMemory";
import { discoverSkills, readSkill } from "./skills";
import { AgentTools, buildAgentTools } from "./agentTools";
import { ToolCallInfo, ToolHooks } from "./approval";
import { serverToolCall, serverToolDefinitions, serverToolGuidance, serverToolResult } from "./serverTools";

/** A container this close to expiring is dropped rather than sent, so a turn doesn't fail on it mid-way. */
const CONTAINER_EXPIRY_MARGIN_MS = 60_000;

/**
 * Everything the panel needs to render an agent turn. All SDK-shape knowledge
 * stays in this file, the way provider.ts keeps it out of chatPanel.ts.
 */
export type AgentEvent =
  | { type: "notice"; text: string }
  | { type: "rejected" }
  | { type: "start"; label: string; modelId: string }
  | { type: "text"; text: string }
  /** `server`: ran on Anthropic's side (web search/fetch, code execution), so it was never up for approval. */
  | { type: "toolCall"; id: string; name: string; summary: ToolCallSummary; awaitingApproval: boolean; server?: boolean }
  | { type: "approvalResolved"; id: string; decision: ApprovalDecision }
  | { type: "toolResult"; id: string; ok: boolean; output: string }
  | { type: "escalating"; note: string }
  | { type: "turnEnd"; note?: string; floorNotice?: string }
  | { type: "error"; text: string };

function systemPrompt(workdir: string): string {
  return (
    `You are Claude, an AI model made by Anthropic, working as a coding agent inside the user's VS Code workspace, rooted at ${workdir} (platform: ${process.platform}). ` +
    "Use the tools to explore, read, search and change files and to run commands; relative paths resolve against the workspace root, " +
    "and file tools cannot reach outside it. Look before you change things, and prefer small, targeted edits. " +
    "The user must approve each bash, write and edit call. If a call is denied, do not retry it: ask the user or take another approach. " +
    "When you are done, reply with a short summary of what you did. " +
    FORMAT_GUIDANCE
  );
}

/** One agent conversation: its history, escalation floor, tools (and bash process) and pending approvals. */
export class AgentSession {
  private history: MessageParam[] = [];
  private minFamily: Family | undefined;
  private dispatchCap: DispatchCapState = INITIAL_DISPATCH_CAP_STATE;
  private pending: AbortController | undefined;
  private readonly allowlist = new Set<string>();
  private readonly approvals = new Map<string, (decision: ApprovalDecision) => void>();
  private readonly tools: AgentTools;
  /** The remote sandbox code_execution last ran in, reused so files and state survive between turns. */
  private container: { id: string; expiresAt: number } | undefined;
  /** Built the first time a turn runs with memory enabled; creating it makes the memory folder. */
  private memoryTool: Promise<BetaRunnableTool> | undefined;
  private readonly hooks: ToolHooks;
  /** Skills found at the start of the current turn, listed in its system prompt. */
  private skills: Skill[] = [];

  /**
   * @param memoryStorageDir VS Code's per-workspace storage folder, where the memory tool keeps its files.
   *   Undefined when VS Code offers none; memory is then unavailable even if enabled.
   */
  constructor(
    private readonly service: RouterService,
    private readonly workdir: string,
    private readonly emit: (event: AgentEvent) => void,
    private readonly memoryStorageDir?: string,
  ) {
    this.hooks = {
      allowlist: this.allowlist,
      onCall: (call, awaitingApproval) => this.emit({ type: "toolCall", id: call.id, name: call.name, summary: call.summary, awaitingApproval }),
      requestApproval: (call, signal) => this.requestApproval(call, signal),
      onApprovalResolved: (id, decision) => this.emit({ type: "approvalResolved", id, decision }),
      onResult: (id, result) => this.emit({ type: "toolResult", id, ...result }),
    };
    this.tools = buildAgentTools({ workdir, hooks: this.hooks });
  }

  /**
   * Re-scans skills (they're cheap to find, and ones added mid-chat then just
   * work), opens the user skill folders to the file tools read-only so the
   * model can read the SKILL.md it's pointed at, and keeps the list for the
   * system prompt.
   */
  private async loadSkills(): Promise<Skill[]> {
    const settings = agentSkillSettings();
    this.skills = settings.enabled ? await discoverSkills({ workdir: this.workdir, userDir: settings.userDirectory }).catch(() => []) : [];
    this.tools.setReadOnlyRoots(this.skills.flatMap((s) => (s.realDir ? [s.realDir] : [])));
    return this.skills;
  }

  /** One line for the panel when it opens: which skills the agent can see. */
  async describeSkills(): Promise<string | undefined> {
    const skills = await this.loadSkills();
    if (skills.length === 0) return undefined;
    const names = skills.map((s) => `/${s.name}`).join(", ");
    return `Skills available: ${names}. The agent uses them when a task matches; start a message with one to use it explicitly.`;
  }

  /** The memory tool when the setting is on and there is somewhere to keep it, else nothing. */
  private async memoryTools(): Promise<BetaRunnableTool[]> {
    if (!agentMemoryEnabled() || !this.memoryStorageDir) return [];
    this.memoryTool ??= buildMemoryTool(this.memoryStorageDir, this.hooks);
    try {
      return [await this.memoryTool];
    } catch (err) {
      // Couldn't create the folder: run without memory this turn and try again next time.
      this.memoryTool = undefined;
      this.emit({ type: "notice", text: `Agent memory is unavailable: ${err instanceof Error ? err.message : String(err)}` });
      return [];
    }
  }

  get notices(): readonly string[] {
    return this.tools.notices;
  }

  get busy(): boolean {
    return this.pending !== undefined;
  }

  /** The user answered an approval prompt in the panel. */
  resolveApproval(id: string, decision: ApprovalDecision) {
    this.approvals.get(id)?.(decision);
  }

  abort() {
    this.pending?.abort();
    this.denyAllPending();
  }

  /** New conversation: forgets history, escalation floor and "always allow" choices, and restarts the shell. */
  async clear() {
    this.abort();
    this.history = [];
    this.minFamily = undefined;
    this.dispatchCap = INITIAL_DISPATCH_CAP_STATE;
    this.allowlist.clear();
    this.container = undefined;
    await this.tools.close();
  }

  async dispose() {
    this.abort();
    await this.tools.close();
  }

  /** Runs one user turn to completion: routes it, then loops model ↔ tools until the model stops asking for tools. */
  async send(text: string): Promise<void> {
    if (this.pending || !text.trim()) return;
    // Claimed before the first await, so a second Send while skills load is ignored like any other.
    const controller = new AbortController();
    this.pending = controller;

    const skills = await this.loadSkills();
    // "/skill rest" is routed on `rest`, so the skill name doesn't sway the classifier; "/opus /skill rest" works too,
    // since routing strips the model prefix and leaves "/skill rest" in `first.prompt`.
    const leading = extractSkillInvocation(text, skills);
    const routedText = leading ? leading.rest : text;
    const first = this.service.decide({ prompt: routedText, contextBytes: 0, minFamily: this.minFamily });
    if (!first) {
      this.pending = undefined;
      this.emit({ type: "rejected" });
      return;
    }
    const invocation = leading ?? extractSkillInvocation(first.prompt, skills);
    let userContent = leading ? first.prompt : (invocation?.rest ?? first.prompt);
    if (invocation) {
      try {
        userContent = invokedSkillMessage(invocation.skill, await readSkill(invocation.skill, this.workdir), userContent);
        this.emit({ type: "notice", text: `Using skill "${invocation.skill.name}" (${invocation.skill.path}).` });
      } catch (err) {
        this.pending = undefined;
        this.emit({ type: "error", text: `Couldn't read skill "${invocation.skill.name}": ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
    }

    const before = this.history;
    const conversation = { history: appendUserText(closeInterruptedHistory(this.history), userContent) };
    let decision: RouteDecision = first;
    const escalations: Escalation[] = [];
    let outcome: { stopReason?: string; error?: string } = {};

    try {
      while (true) {
        this.emit({ type: "start", label: decision.label, modelId: decision.providerModelId });
        const final = await this.runModel(decision, conversation, controller.signal);

        const to = nextFamily(decision.family);
        const autoUsed = escalations.filter((e) => e.by === "model").length;
        if (final.stop_reason === "end_turn" && isEscalationRequest(messageText(final)) && to && autoUsed < maxAutoEscalations()) {
          const next = this.service.decide({ prompt: routedText, contextBytes: 0, minFamily: to });
          if (next) {
            this.minFamily = to;
            // Drop the bare ESCALATE reply; the next tier picks up from the same history, tool results included.
            if (conversation.history.at(-1)?.role === "assistant") conversation.history = conversation.history.slice(0, -1);
            escalations.push({ from: decision.family, to, by: "model" });
            this.emit({ type: "escalating", note: `${decision.label} asked to escalate. Continuing with ${next.label}.` });
            decision = next;
            continue;
          }
        }

        outcome = { stopReason: final.stop_reason ?? undefined };
        if (final.stop_reason === "refusal") {
          // As in the plain chat, a refused turn is not kept, so the next request starts clean.
          conversation.history = before;
          this.emit({ type: "turnEnd", note: "The model declined this request." });
          return;
        }

        const dispatch = trackDispatch(this.dispatchCap, decision.family, dispatchCapMaxConsecutiveTurns());
        this.dispatchCap = dispatch.state;
        let floorNotice: string | undefined;
        if (dispatch.raiseTo) {
          this.minFamily = dispatch.raiseTo;
          floorNotice = `${decision.label} has handled ${dispatchCapMaxConsecutiveTurns()} turns in a row without escalating — switching to ${displayName(dispatch.raiseTo)}.`;
        }
        this.emit({ type: "turnEnd", note: endNote(final), floorNotice });
        return;
      }
    } catch (err) {
      const message = controller.signal.aborted ? "Stopped." : describeError(err);
      outcome = { error: message };
      this.emit({ type: "error", text: message });
    } finally {
      this.history = closeInterruptedHistory(conversation.history);
      this.denyAllPending();
      this.pending = undefined;
      void this.service.log.record({ surface: "agent", prompt: text, contextBytes: 0, first, final: decision, escalations, ...outcome });
    }
  }

  /**
   * One tool-runner loop on one model. Leaves the history as the runner left
   * it in `conversation.history` — on failure or Stop too, so what the agent
   * already did is kept for the next turn.
   */
  private async runModel(decision: RouteDecision, conversation: { history: MessageParam[] }, signal: AbortSignal): Promise<Message> {
    const { client, key } = await this.service.agentClient();
    const server = agentServerTools();
    const memory = await this.memoryTools();
    const system = [systemPrompt(this.workdir), serverToolGuidance(server), memory.length ? MEMORY_GUIDANCE : "", skillsPromptSection(this.skills)]
      .filter(Boolean)
      .join("\n\n");
    const container = server.codeExecution ? this.liveContainer() : undefined;
    const runner = client.beta.messages.toolRunner(
      {
        model: decision.providerModelId,
        max_tokens: maxTokens(),
        system: systemPromptFor(system, decision.family),
        messages: conversation.history,
        tools: [...this.tools.tools, ...memory, ...serverToolDefinitions(server, decision.providerModelId)],
        // Within one runner the SDK carries the container forward itself; across turns and escalations it's on us.
        ...(container ? { container } : {}),
        stream: true,
        max_iterations: agentMaxIterations(),
        // Each request carries the full history. Server-side threads would refuse a changed `system`/model on
        // escalation, and the local LiteLLM proxy used for testing rejects the `thread` field outright.
        thread: false,
      },
      { signal },
    );
    try {
      for await (const stream of runner) {
        stream.on("text", (delta) => this.emit({ type: "text", text: delta }));
        // Server tools ran on Anthropic's side; their calls and results only arrive as blocks in the reply.
        stream.on("contentBlock", (block) => {
          const call = serverToolCall(block);
          if (call) this.emit({ type: "toolCall", ...call, awaitingApproval: false, server: true });
          const result = serverToolResult(block);
          if (result) this.emit({ type: "toolResult", ...result });
        });
        const message = await stream.finalMessage();
        if (message.container) this.container = { id: message.container.id, expiresAt: Date.parse(message.container.expires_at) };
      }
      return await runner.done();
    } catch (err) {
      if (key && err instanceof Anthropic.RateLimitError) this.service.markKeyRateLimited(key, retryAfterMs(err) ?? DEFAULT_KEY_COOLDOWN_MS);
      throw err;
    } finally {
      conversation.history = [...runner.params.messages];
    }
  }

  /** The code-execution container from earlier in this chat, unless it has expired (or is about to). */
  private liveContainer(): string | undefined {
    if (!this.container) return undefined;
    if (Number.isFinite(this.container.expiresAt) && this.container.expiresAt - Date.now() < CONTAINER_EXPIRY_MARGIN_MS) {
      this.container = undefined;
      return undefined;
    }
    return this.container.id;
  }

  private requestApproval(call: ToolCallInfo, signal: AbortSignal | null | undefined): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      const done = (decision: ApprovalDecision) => {
        this.approvals.delete(call.id);
        signal?.removeEventListener("abort", onAbort);
        resolve(decision);
      };
      const onAbort = () => done("deny");
      this.approvals.set(call.id, done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private denyAllPending() {
    for (const resolve of [...this.approvals.values()]) resolve("deny");
  }
}

function endNote(final: Message): string | undefined {
  if (final.stop_reason === "tool_use") return `Stopped after ${agentMaxIterations()} requests (claudeRouter.agent.maxIterations). Send another message to let it continue.`;
  if (final.stop_reason === "max_tokens") return "Response truncated at max_tokens.";
  return undefined;
}

function displayName(family: Family): string {
  return family[0].toUpperCase() + family.slice(1);
}
