import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendUserText, closeInterruptedHistory, HistoryMessage, INTERRUPTED_RESULT } from "../src/core/agentHistory";
import { needsApproval, summarizeToolCall } from "../src/core/agentPermissions";
import { serverToolCall, serverToolDefinitions, serverToolGuidance, serverToolResult } from "../src/agent/serverTools";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { buildAgentTools } from "../src/agent/agentTools";
import { discoverSkills, readSkill } from "../src/agent/skills";
import { extractSkillInvocation, invokedSkillMessage, mergeSkills, parseSkillFile, Skill, skillsPromptSection } from "../src/core/skills";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { buildMemoryTool, memoryRootPath } from "../src/agent/agentMemory";
import { ToolHooks } from "../src/agent/approval";

describe("skills", () => {
  it("parses quoted, plain and block-scalar frontmatter", () => {
    assert.deepEqual(parseSkillFile('---\nname: graphify\ndescription: "Use for \\"graphs\\"."\n---\n# x', "folder"), {
      name: "graphify",
      description: 'Use for "graphs".',
    });
    assert.deepEqual(parseSkillFile("---\nname: lint\ndescription: >\n  Runs the linter\n  and fixes issues.\nother: 1\n---\n", "folder"), {
      name: "lint",
      description: "Runs the linter and fixes issues.",
    });
    assert.deepEqual(parseSkillFile("---\ndescription: 'It''s fine'\n---\n", "deploy"), { name: "deploy", description: "It's fine" });
  });

  it("falls back to the folder name and first prose line", () => {
    assert.deepEqual(parseSkillFile("# Title\n\nDoes the thing.\n", "thing"), { name: "thing", description: "Does the thing." });
    // A name that couldn't be typed as /name is replaced by the folder name.
    assert.equal(parseSkillFile("---\nname: has spaces\n---\n", "ok-name").name, "ok-name");
  });

  const s = (name: string, scope: "workspace" | "user"): Skill => ({ name, description: name, path: `${scope}/${name}`, scope });

  it("lets a workspace skill override a user skill of the same name", () => {
    const merged = mergeSkills([s("b", "workspace"), s("Shared", "workspace")], [s("shared", "user"), s("a", "user")]);
    assert.deepEqual(
      merged.map((x) => `${x.name}:${x.scope}`),
      ["b:workspace", "Shared:workspace", "a:user"],
    );
  });

  it("recognizes /skill-name only for known skills", () => {
    const skills = [s("graphify", "workspace")];
    assert.deepEqual(extractSkillInvocation("/Graphify map the repo", skills), { skill: skills[0], rest: "map the repo" });
    assert.equal(extractSkillInvocation("/explain this", skills), undefined);
    assert.equal(extractSkillInvocation("/usr/bin/env", skills), undefined);
    assert.equal(extractSkillInvocation("graphify it", skills), undefined);
  });

  it("inlines an invoked skill ahead of the request", () => {
    const msg = invokedSkillMessage(s("graphify", "workspace"), "STEPS", "");
    assert.match(msg, /^<skill name="graphify" path="workspace\/graphify">\nSTEPS\n<\/skill>/);
    assert.match(msg, /run the skill as its SKILL\.md describes/);
    assert.equal(skillsPromptSection([]), "");
    assert.match(skillsPromptSection([s("graphify", "workspace")]), /- graphify: graphify \[workspace\/graphify\]/);
  });

  it("discovers workspace and user skills, follows symlinked skill folders, and opens them read-only", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "router-skills-")));
    const write = (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    try {
      const work = path.join(root, "work");
      const user = path.join(root, "user");
      const elsewhere = path.join(root, "elsewhere", "linked");
      write(path.join(work, ".claude/skills/build/SKILL.md"), "---\nname: build\ndescription: Build it\n---\n");
      write(path.join(work, ".claude/skills/not-a-skill/README.md"), "no SKILL.md here");
      write(path.join(user, "build/SKILL.md"), "---\nname: build\ndescription: user copy\n---\n");
      write(path.join(elsewhere, "SKILL.md"), "---\nname: linked\ndescription: Via symlink\n---\nFULL TEXT");
      symlinkSync(elsewhere, path.join(user, "linked"));

      const skills = await discoverSkills({ workdir: work, userDir: user });
      assert.deepEqual(
        skills.map((x) => `${x.name}:${x.scope}:${x.description}`),
        ["build:workspace:Build it", "linked:user:Via symlink"],
      );
      assert.equal(skills[0].path, ".claude/skills/build/SKILL.md");
      assert.equal(skills[1].realDir, elsewhere);
      assert.equal(await readSkill(skills[1], work), "---\nname: linked\ndescription: Via symlink\n---\nFULL TEXT");
      assert.deepEqual(await discoverSkills({ workdir: work, userDir: "" }), [skills[0]]);

      // The real toolset: a user skill is readable once its folder is a read-only root, and never writable.
      const hooks: ToolHooks = { allowlist: new Set(["write"]), onCall: () => {}, requestApproval: async () => "approve", onApprovalResolved: () => {}, onResult: () => {} };
      const tools = buildAgentTools({ workdir: work, hooks });
      const tool = (name: string) => tools.tools.find((t) => t.name === name)!;
      const run = async (name: string, input: object) => tool(name).run(tool(name).parse(input), undefined);
      const skillFile = path.join(user, "linked", "SKILL.md");
      await assert.rejects(run("read", { file_path: skillFile }));
      tools.setReadOnlyRoots([skills[1].realDir!]);
      assert.match(String(await run("read", { file_path: skillFile })), /FULL TEXT/);
      await assert.rejects(run("write", { file_path: skillFile, content: "pwned" }));
      assert.equal(readFileSync(path.join(elsewhere, "SKILL.md"), "utf8").endsWith("FULL TEXT"), true);
      await tools.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("titles a SKILL.md read as a skill", () => {
    assert.equal(summarizeToolCall("read", { file_path: ".claude/skills/graphify/SKILL.md" }).title, "Skill: graphify (reading .claude/skills/graphify/SKILL.md)");
  });
});

describe("agent memory", () => {
  it("summarizes memory commands", () => {
    assert.equal(summarizeToolCall("memory", { command: "view", path: "/memories" }).title, "Memory: view /memories");
    const created = summarizeToolCall("memory", { command: "create", path: "/memories/a.md", file_text: "x" });
    assert.equal(created.title, "Memory: create /memories/a.md");
    assert.equal(created.detail, "+ x");
    assert.equal(summarizeToolCall("memory", { command: "rename", old_path: "/memories/a", new_path: "/memories/b" }).title, "Memory: rename /memories/a → /memories/b");
  });

  it("never needs approval", () => {
    assert.equal(needsApproval("memory", new Set()), false);
  });

  it("stores notes under the workspace storage folder and refuses paths outside /memories", async () => {
    const storage = mkdtempSync(path.join(tmpdir(), "router-memory-"));
    const seen: string[] = [];
    const hooks: ToolHooks = {
      allowlist: new Set(),
      onCall: (call, awaiting) => seen.push(`call ${call.summary.title} awaiting=${awaiting}`),
      requestApproval: async () => "deny",
      onApprovalResolved: () => {},
      onResult: (_id, r) => seen.push(`result ok=${r.ok}`),
    };
    try {
      const tool = await buildMemoryTool(storage, hooks);
      assert.equal(tool.name, "memory");
      assert.equal((tool as { type?: string }).type, "memory_20250818");

      const run = async (input: object) => tool.run(tool.parse(input), undefined);
      await run({ command: "create", path: "/memories/notes.md", file_text: "uses pnpm" });
      assert.equal(readFileSync(path.join(memoryRootPath(storage), "notes.md"), "utf8"), "uses pnpm");
      assert.match(String(await run({ command: "view", path: "/memories/notes.md" })), /uses pnpm/);
      await run({ command: "str_replace", path: "/memories/notes.md", old_str: "pnpm", new_str: "npm" });
      assert.equal(readFileSync(path.join(memoryRootPath(storage), "notes.md"), "utf8"), "uses npm");

      await assert.rejects(run({ command: "view", path: "/memories/../../escape" }), /escape/);
      await assert.rejects(run({ command: "view", path: "/etc/passwd" }), /must start with \/memories/);

      assert.deepEqual(seen.slice(0, 2), ["call Memory: create /memories/notes.md awaiting=false", "result ok=true"]);
      assert.equal(seen.at(-1), "result ok=false");
    } finally {
      rmSync(storage, { recursive: true, force: true });
    }
  });
});

describe("server tools", () => {
  const none = { webSearch: false, webFetch: false, codeExecution: false };

  it("offers nothing unless a setting turns it on", () => {
    assert.deepEqual(serverToolDefinitions(none, "claude-opus-5-5"), []);
    assert.equal(serverToolGuidance(none), "");
  });

  const web = { webSearch: true, webFetch: true, codeExecution: false };
  const types = (settings: typeof none, model: string) => serverToolDefinitions(settings, model).map((t) => t.type);

  it("uses the dynamic-filtering web tools on models that accept them", () => {
    assert.deepEqual(types(web, "claude-opus-5-5"), ["web_search_20260318", "web_fetch_20260318"]);
    assert.deepEqual(types(web, "claude-sonnet-4-6"), ["web_search_20260318", "web_fetch_20260318"]);
    assert.deepEqual(types(web, "claude-fable-5-1"), ["web_search_20260318", "web_fetch_20260318"]);
    const [search] = serverToolDefinitions(web, "claude-opus-5-5");
    assert.equal((search as { max_uses?: number }).max_uses, 5);
  });

  it("falls back to the basic web tools on Haiku and pre-4.6 models", () => {
    for (const model of ["claude-haiku-5-5", "claude-haiku-4-5", "claude-opus-4-5", "claude-sonnet-4-5", "my-custom-model"]) {
      assert.deepEqual(types(web, model), ["web_search_20250305", "web_fetch_20250910"], model);
    }
  });

  it("never pairs the dynamic web tools with a second code execution sandbox", () => {
    assert.deepEqual(types({ ...web, codeExecution: true }, "claude-opus-5-5"), ["web_search_20250305", "web_fetch_20250910", "code_execution_20260521"]);
    assert.match(serverToolGuidance({ ...none, codeExecution: true }), /cannot see or change the user's files/);
  });

  // Blocks are built as plain objects and cast: these tests check our reading of them, not the SDK's types.
  const block = (b: object) => b as never;

  it("summarizes server tool calls", () => {
    assert.deepEqual(serverToolCall(block({ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "node 22 glob" } })), {
      id: "s1",
      name: "web_search",
      summary: { title: 'Search "node 22 glob"' },
    });
    assert.equal(serverToolCall(block({ type: "server_tool_use", id: "s2", name: "web_fetch", input: { url: "https://x.dev" } }))?.summary.title, "Fetch https://x.dev");
    assert.equal(serverToolCall(block({ type: "text", text: "hi" })), undefined);
  });

  it("reads search results and errors", () => {
    const ok = serverToolResult(
      block({ type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", title: "Docs", url: "https://a", encrypted_content: "", page_age: null }] }),
    );
    assert.deepEqual(ok, { id: "s1", ok: true, output: "Docs — https://a" });
    const err = serverToolResult(block({ type: "web_search_tool_result", tool_use_id: "s1", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } }));
    assert.deepEqual(err, { id: "s1", ok: false, output: "Search failed: max_uses_exceeded" });
  });

  it("reads fetch and code execution results", () => {
    const fetched = serverToolResult(
      block({ type: "web_fetch_tool_result", tool_use_id: "f1", content: { type: "web_fetch_result", url: "https://a", retrieved_at: null, content: { type: "document", title: "A" } } }),
    );
    assert.deepEqual(fetched, { id: "f1", ok: true, output: "Fetched https://a (A)" });

    const ran = serverToolResult(
      block({ type: "bash_code_execution_tool_result", tool_use_id: "c1", content: { type: "bash_code_execution_result", stdout: "42", stderr: "", return_code: 0, content: [] } }),
    );
    assert.deepEqual(ran, { id: "c1", ok: true, output: "42" });

    const failed = serverToolResult(
      block({ type: "code_execution_tool_result", tool_use_id: "c2", content: { type: "code_execution_result", stdout: "", stderr: "boom", return_code: 1, content: [] } }),
    );
    assert.deepEqual(failed, { id: "c2", ok: false, output: "stderr:\nboom\nexit 1" });
  });
});

describe("agent permissions", () => {
  it("gates bash, write and edit, not read-only tools", () => {
    const none = new Set<string>();
    for (const t of ["bash", "write", "edit"]) assert.equal(needsApproval(t, none), true, t);
    for (const t of ["read", "glob", "grep"]) assert.equal(needsApproval(t, none), false, t);
  });

  it("skips approval for a tool the user allowed for the session", () => {
    assert.equal(needsApproval("bash", new Set(["bash"])), false);
    assert.equal(needsApproval("write", new Set(["bash"])), true);
  });

  it("summarizes bash as the command, with full text only when multi-line", () => {
    assert.deepEqual(summarizeToolCall("bash", { command: "ls -la" }), { title: "$ ls -la", detail: undefined });
    const multi = summarizeToolCall("bash", { command: "cd src\nls" });
    assert.equal(multi.title, "$ cd src");
    assert.equal(multi.detail, "cd src\nls");
  });

  it("summarizes write and edit as diffs", () => {
    const w = summarizeToolCall("write", { file_path: "a.txt", content: "x\ny" });
    assert.equal(w.title, "Write a.txt (2 lines)");
    assert.equal(w.detail, "+ x\n+ y");
    assert.equal(w.diff, true);

    const e = summarizeToolCall("edit", { file_path: "a.txt", old_string: "x", new_string: "z", replace_all: true });
    assert.equal(e.title, "Edit a.txt (all occurrences)");
    assert.equal(e.detail, "- x\n+ z");
  });

  it("tolerates missing or malformed input", () => {
    assert.equal(summarizeToolCall("write", undefined).title, "Write  (0 lines)");
    assert.match(summarizeToolCall("mystery", { a: 1 }).title, /^mystery /);
  });
});

describe("agent history", () => {
  const toolUse: HistoryMessage = {
    role: "assistant",
    content: [
      { type: "text", text: "running" },
      { type: "tool_use", id: "t1", name: "bash", input: {} },
      { type: "tool_use", id: "t2", name: "read", input: {} },
    ],
  };

  it("answers dangling tool calls with an error result", () => {
    const out = closeInterruptedHistory([{ role: "user", content: "go" }, toolUse]);
    assert.equal(out.length, 3);
    const last = out[2];
    assert.equal(last.role, "user");
    assert.deepEqual(
      (last.content as unknown as { tool_use_id?: string }[]).map((b) => b.tool_use_id),
      ["t1", "t2"],
    );
    assert.equal((last.content as unknown as { content?: string }[])[0].content, INTERRUPTED_RESULT);
  });

  it("leaves a finished history alone", () => {
    const done: HistoryMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ];
    assert.deepEqual(closeInterruptedHistory(done), done);
    assert.deepEqual(closeInterruptedHistory([]), []);
  });

  it("merges a new prompt into a trailing user message", () => {
    const closed = closeInterruptedHistory([{ role: "user", content: "go" }, toolUse]);
    const next = appendUserText(closed, "try again");
    assert.equal(next.length, 3);
    const blocks = next[2].content as { type: string; text?: string }[];
    assert.equal(blocks.at(-1)?.text, "try again");
    assert.equal(blocks[0].type, "tool_result");
  });

  it("appends a fresh user message after an assistant reply", () => {
    const next = appendUserText([{ role: "assistant", content: "done" }], "thanks");
    assert.deepEqual(next.at(-1), { role: "user", content: "thanks" });
  });
});
