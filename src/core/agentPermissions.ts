/**
 * Which agent tool calls need the user's say-so, and how each call is
 * described to them. Pure: no VS Code or SDK dependency, so it is unit tested
 * directly.
 */

/** Tools that change the workspace or run arbitrary commands. read/glob/grep run without asking. */
export const DEFAULT_APPROVAL_REQUIRED: readonly string[] = ["bash", "write", "edit"];

/** The user's answer to one approval prompt. "always" approves this call and every later call of the same tool this session. */
export type ApprovalDecision = "approve" | "deny" | "always";

export function needsApproval(toolName: string, sessionAllowlist: ReadonlySet<string>): boolean {
  return DEFAULT_APPROVAL_REQUIRED.includes(toolName) && !sessionAllowlist.has(toolName);
}

export interface ToolCallSummary {
  /** One line: what the call does and to what. */
  title: string;
  /** Optional body: the full command, file content, or a +/- diff. */
  detail?: string;
  /** True when every line of `detail` starts with "+ " or "- ", so it can be shown as a diff. */
  diff?: boolean;
}

const MAX_TITLE = 160;
const MAX_DETAIL = 4000;

/** A short human-readable description of a tool call, shown on its card and in the approval prompt. */
export function summarizeToolCall(name: string, rawInput: unknown): ToolCallSummary {
  const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const where = str("path") ? ` in ${str("path")}` : "";

  switch (name) {
    case "bash": {
      const command = str("command");
      if (!command) return { title: input.restart ? "Restart shell" : "bash (no command)" };
      const firstLine = command.split("\n")[0];
      const multiline = command.includes("\n") || firstLine.length > MAX_TITLE;
      return { title: `$ ${truncate(firstLine, MAX_TITLE)}`, detail: multiline ? truncate(command, MAX_DETAIL) : undefined };
    }
    case "write": {
      const content = str("content");
      const lines = content === "" ? 0 : content.split("\n").length;
      return {
        title: `Write ${str("file_path")} (${lines} line${lines === 1 ? "" : "s"})`,
        detail: truncate(prefixLines(content, "+ "), MAX_DETAIL),
        diff: true,
      };
    }
    case "edit": {
      const all = input.replace_all === true ? " (all occurrences)" : "";
      return {
        title: `Edit ${str("file_path")}${all}`,
        detail: truncate(`${prefixLines(str("old_string"), "- ")}\n${prefixLines(str("new_string"), "+ ")}`, MAX_DETAIL),
        diff: true,
      };
    }
    case "read": {
      const range = Array.isArray(input.view_range) ? ` lines ${input.view_range.join("–")}` : "";
      const skill = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/.exec(str("file_path"));
      if (skill) return { title: `Skill: ${skill[1]} (reading ${str("file_path")}${range})` };
      return { title: `Read ${str("file_path")}${range}` };
    }
    case "memory":
      return summarizeMemoryCall(input, str);
    case "glob":
      return { title: `Glob ${str("pattern")}${where}` };
    case "grep":
      return { title: `Grep ${str("pattern")}${where}` };
    default:
      return { title: `${name} ${truncate(JSON.stringify(rawInput) ?? "", MAX_TITLE)}` };
  }
}

/** A `memory_20250818` command: view, create, str_replace, insert, delete or rename, on a /memories path. */
function summarizeMemoryCall(input: Record<string, unknown>, str: (key: string) => string): ToolCallSummary {
  const where = str("path");
  switch (str("command")) {
    case "view":
      return { title: `Memory: view ${where}` };
    case "create":
      return { title: `Memory: create ${where}`, detail: truncate(prefixLines(str("file_text"), "+ "), MAX_DETAIL), diff: true };
    case "str_replace":
      return {
        title: `Memory: edit ${where}`,
        detail: truncate(`${prefixLines(str("old_str"), "- ")}\n${prefixLines(str("new_str"), "+ ")}`, MAX_DETAIL),
        diff: true,
      };
    case "insert":
      return { title: `Memory: insert into ${where} at line ${String(input.insert_line ?? "?")}`, detail: truncate(prefixLines(str("insert_text"), "+ "), MAX_DETAIL), diff: true };
    case "delete":
      return { title: `Memory: delete ${where}` };
    case "rename":
      return { title: `Memory: rename ${str("old_path")} → ${str("new_path")}` };
    default:
      return { title: `Memory: ${str("command") || "?"} ${where}`.trim() };
  }
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more chars)`;
}
