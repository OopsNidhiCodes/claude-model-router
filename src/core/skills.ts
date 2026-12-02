/**
 * Local skills, in the same shape Claude Code uses: a folder holding a
 * SKILL.md whose YAML frontmatter has a `name` and a `description`. Only the
 * name, description and path go into the system prompt; the model reads the
 * full SKILL.md (with the read tool) when a task matches, so a long list of
 * skills costs a few lines of prompt each, not their whole text.
 *
 * Pure: discovery on disk lives in agent/skills.ts.
 */

export interface Skill {
  name: string;
  description: string;
  /** Where the model should read it from: workspace-relative for workspace skills, absolute for user skills. */
  path: string;
  scope: "workspace" | "user";
  /** For user skills: the folder's real path, which the file tools are opened up to (read-only). */
  realDir?: string;
}

/** Longest description kept in the system prompt; the full text is one read away. */
export const MAX_DESCRIPTION_CHARS = 400;
/** Most skills listed in the system prompt, so a huge skills folder can't swamp it. */
export const MAX_LISTED_SKILLS = 60;
/** Most of a SKILL.md inlined when the user invokes it with /name. */
export const MAX_INVOKED_SKILL_CHARS = 32_000;

const NAME_RE = /^[A-Za-z0-9][\w.-]*$/;

/**
 * Reads `name` and `description` from SKILL.md frontmatter. Handles the forms
 * these files actually use: plain, single- or double-quoted values, and `>`/`|`
 * block scalars with indented continuation lines. Falls back to the folder
 * name, and to the first prose line of the body for the description.
 */
export function parseSkillFile(text: string, folderName: string): { name: string; description: string } {
  const fields: Record<string, string> = {};
  let body = text;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    const lines = fm[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
      if (!m) continue;
      let value = m[2].trim();
      if (/^[>|][+-]?$/.test(value) || value === "") {
        // Block scalar (or a value continued on indented lines): gather the indented lines that follow.
        const block: string[] = [];
        while (i + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[i + 1])) block.push(lines[++i].trim());
        value = block.filter(Boolean).join(value.startsWith("|") ? "\n" : " ");
      } else if (/^".*"$/.test(value)) {
        value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      } else if (/^'.*'$/.test(value)) {
        value = value.slice(1, -1).replace(/''/g, "'");
      }
      fields[m[1]] = value;
    }
  }
  const name = fields.name && NAME_RE.test(fields.name) ? fields.name : folderName;
  const description = fields.description || firstProseLine(body);
  return { name, description: oneLine(description) };
}

function firstProseLine(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (t && !t.startsWith("#") && !t.startsWith("```") && !t.startsWith("<")) return t;
  }
  return "";
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_DESCRIPTION_CHARS ? flat : `${flat.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
}

/**
 * Workspace skills first, then user skills; a user skill with the same name as
 * a workspace one is dropped (the project's own version wins). Sorted by name
 * within each scope so the prompt is stable from turn to turn (cache-friendly).
 */
export function mergeSkills(workspace: readonly Skill[], user: readonly Skill[]): Skill[] {
  const byName = (a: Skill, b: Skill) => a.name.localeCompare(b.name);
  const seen = new Set<string>();
  const out: Skill[] = [];
  for (const s of [...[...workspace].sort(byName), ...[...user].sort(byName)]) {
    const key = s.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** The system-prompt section listing the skills, or "" when there are none. */
export function skillsPromptSection(skills: readonly Skill[]): string {
  if (skills.length === 0) return "";
  const listed = skills.slice(0, MAX_LISTED_SKILLS);
  const more = skills.length > listed.length ? `\n(${skills.length - listed.length} more not listed.)` : "";
  return (
    "Skills are folders of instructions for specific kinds of task. When a request matches a skill's description, " +
    "read its SKILL.md with the read tool before starting and follow it; it may point to other files in its folder. " +
    "Skills don't bypass approvals: their commands and edits still ask the user like any other. Available skills:\n" +
    listed.map((s) => `- ${s.name}: ${s.description || "(no description)"} [${s.path}]`).join("\n") +
    more
  );
}

/**
 * A leading `/name` naming one of `skills`, as the user's explicit request to
 * use it. Matches case-insensitively; returns undefined for any other prompt
 * (including `/usr/bin/...` and model prefixes, which routing already removed).
 */
export function extractSkillInvocation(prompt: string, skills: readonly Skill[]): { skill: Skill; rest: string } | undefined {
  const m = /^\s*\/([A-Za-z0-9][\w.-]*)(?=\s|$)\s*/.exec(prompt);
  if (!m) return undefined;
  const skill = skills.find((s) => s.name.toLowerCase() === m[1].toLowerCase());
  return skill ? { skill, rest: prompt.slice(m[0].length) } : undefined;
}

/** The user message for an invoked skill: its SKILL.md inline, then the request, so no read round trip is needed. */
export function invokedSkillMessage(skill: Skill, content: string, rest: string): string {
  const text = content.length <= MAX_INVOKED_SKILL_CHARS ? content : `${content.slice(0, MAX_INVOKED_SKILL_CHARS)}\n… (truncated; read ${skill.path} for the rest)`;
  const request = rest.trim() || "(No further instructions: run the skill as its SKILL.md describes.)";
  return `<skill name="${skill.name}" path="${skill.path}">\n${text}\n</skill>\n\nThe user invoked the "${skill.name}" skill for this request. Follow it.\n\n${request}`;
}
