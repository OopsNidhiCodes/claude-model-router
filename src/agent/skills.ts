import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mergeSkills, parseSkillFile, Skill } from "../core/skills";

/** Where Claude Code keeps a project's skills; the same folder is read here so one set of skills serves both. */
export const WORKSPACE_SKILLS_DIR = path.join(".claude", "skills");
/** Only the frontmatter and first lines matter for discovery. */
const HEAD_BYTES = 8 * 1024;
/** Skill folders scanned per root, so a pathological folder can't stall a turn. */
const MAX_FOLDERS_PER_ROOT = 200;

/** `~/x` → home-relative; empty stays empty (user skills off). */
export function expandHome(dir: string): string {
  const t = dir.trim();
  if (t === "~") return os.homedir();
  if (t.startsWith("~/") || t.startsWith("~\\")) return path.join(os.homedir(), t.slice(2));
  return t;
}

/**
 * Finds `<root>/<folder>/SKILL.md` in the workspace's `.claude/skills` and in
 * the user skills folder. Re-run every turn: it is a readdir and a few small
 * reads, and skills added mid-chat then just show up.
 */
export async function discoverSkills(opts: { workdir: string; userDir?: string }): Promise<Skill[]> {
  const workspaceRoot = path.join(opts.workdir, WORKSPACE_SKILLS_DIR);
  const userRoot = opts.userDir ? path.resolve(expandHome(opts.userDir)) : undefined;
  const [workspace, user] = await Promise.all([
    scanRoot(workspaceRoot, "workspace", (file) => path.relative(opts.workdir, file).split(path.sep).join("/")),
    // The same folder as the workspace's own (a workspace opened at $HOME) is not listed twice.
    userRoot && userRoot !== path.resolve(workspaceRoot) ? scanRoot(userRoot, "user", (file) => file) : Promise.resolve([]),
  ]);
  return mergeSkills(workspace, user);
}

async function scanRoot(root: string, scope: Skill["scope"], displayPath: (file: string) => string): Promise<Skill[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return []; // No skills folder: nothing to list.
  }
  const folders = entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).slice(0, MAX_FOLDERS_PER_ROOT);
  const found = await Promise.all(
    folders.map(async (e) => {
      const file = path.join(root, e.name, "SKILL.md");
      const head = await readHead(file);
      if (head === undefined) return undefined;
      const { name, description } = parseSkillFile(head, e.name);
      const skill: Skill = { name, description, path: displayPath(file), scope };
      if (scope === "user") skill.realDir = await fs.realpath(path.dirname(file)).catch(() => path.dirname(file));
      return skill;
    }),
  );
  return found.filter((s): s is Skill => s !== undefined);
}

async function readHead(file: string): Promise<string | undefined> {
  let handle: import("node:fs/promises").FileHandle | undefined;
  try {
    handle = await fs.open(file, "r");
    if (!(await handle.stat()).isFile()) return undefined;
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The whole SKILL.md of an invoked skill. Workspace paths are relative to `workdir`. */
export async function readSkill(skill: Skill, workdir: string): Promise<string> {
  const file = skill.scope === "workspace" ? path.join(workdir, ...skill.path.split("/")) : skill.path;
  return fs.readFile(file, "utf8");
}
