/**
 * Keeps an agent conversation's message history valid for the next request
 * after a turn that ended early (Stop, an error, the iteration cap). Pure, so
 * it is unit tested directly. Loosely typed on purpose: it only needs the
 * role/content shape every Messages API message has, and works on the SDK's
 * own message type through the generic.
 */

export interface HistoryMessage {
  role: string;
  content?: string | object[];
}

interface Block {
  type?: unknown;
  id?: unknown;
}

export const INTERRUPTED_RESULT = "Interrupted: the user stopped this turn before the tool ran or finished.";

/**
 * If the history ends with an assistant message whose tool calls were never
 * answered, adds a user message answering each with an error result — the
 * API rejects a tool_use with no tool_result after it. Returns the history
 * unchanged otherwise.
 */
export function closeInterruptedHistory<M extends HistoryMessage>(messages: readonly M[]): M[] {
  const last = messages.at(-1);
  if (!last || last.role !== "assistant" || typeof last.content !== "object") return [...messages];
  const unanswered = (last.content as Block[]).filter((b) => b.type === "tool_use" && typeof b.id === "string");
  if (unanswered.length === 0) return [...messages];
  const results = unanswered.map((b) => ({ type: "tool_result", tool_use_id: b.id as string, content: INTERRUPTED_RESULT, is_error: true }));
  return [...messages, { role: "user", content: results } as unknown as M];
}

/**
 * Appends a new user message. When the history already ends with a user
 * message (tool results left by an interrupted turn), the new text is merged
 * into it rather than sending two user messages in a row.
 */
export function appendUserText<M extends HistoryMessage>(messages: readonly M[], text: string): M[] {
  const last = messages.at(-1);
  if (!last || last.role !== "user") return [...messages, { role: "user", content: text } as M];
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : (last.content ?? []);
  return [...messages.slice(0, -1), { ...last, content: [...blocks, { type: "text", text }] } as M];
}
