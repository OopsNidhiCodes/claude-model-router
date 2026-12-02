import { readFileSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { ClassifierModel } from "../core/features";
import { DEFAULT_PROFILES, parseProfiles, Profile } from "../core/profiles";
import { ModelRegistry, validateRegistry } from "../core/registry";
import { BudgetMode, FAMILIES, Family, FamilyPreference, ProviderName, ReleaseChannel, RouterSettings } from "../core/types";
import type { ServerToolSettings } from "../agent/serverTools";
import { ProviderOptions } from "../providers/provider";

export const SECTION = "claudeRouter";
/** Legacy single-key secret, from before key rotation. Still read as a fallback; never written to anymore. */
export const API_KEY_SECRET = "claudeRouter.anthropicApiKey";
/** The key pool, as a JSON array. Kept in SecretStorage, same as the single key always was — never a plain setting. */
export const API_KEYS_SECRET = "claudeRouter.anthropicApiKeys";

export function readSettings(): RouterSettings {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  const families = {} as Record<Family, FamilyPreference>;
  for (const f of FAMILIES) {
    families[f] = {
      channel: cfg.get(`${f}.channel`, "latest"),
      snapshot: cfg.get<string>(`${f}.snapshot`),
      customModelId: cfg.get<string>(`${f}.customModelId`),
    };
  }
  return {
    pinnedFamily: cfg.get<Family | "auto">("pinnedFamily", "auto"),
    releaseChannel: cfg.get<ReleaseChannel>("releaseChannel", "stable"),
    provider: cfg.get<ProviderName>("provider", "anthropic"),
    families,
    budgetMode: cfg.get<BudgetMode>("budgetMode", "normal"),
  };
}

/**
 * `anthropicApiKey` is left unset here — the anthropic candidate gets its key
 * from the pool (see routerService.ts), picked per request, not fixed per
 * options object. Bedrock and Vertex don't take an API key at all.
 */
export async function readProviderOptions(): Promise<ProviderOptions> {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return {
    anthropicBaseUrl: cfg.get<string>("anthropic.baseUrl")?.trim() || undefined,
    bedrockRegion: cfg.get<string>("bedrock.region"),
    vertexProjectId: cfg.get<string>("vertex.projectId"),
    vertexRegion: cfg.get<string>("vertex.region"),
  };
}

/**
 * The key pool, newest storage first: the JSON array under `API_KEYS_SECRET`,
 * falling back to the legacy single key if that array has never been written
 * (an existing single-key user's setup keeps working, read-only, until they
 * use Set/Add API Key again, which writes the new array).
 */
export async function readApiKeyPool(secrets: vscode.SecretStorage): Promise<string[]> {
  const raw = await secrets.get(API_KEYS_SECRET);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((k) => typeof k === "string")) return parsed;
    } catch {
      // Fall through to the legacy key below.
    }
  }
  const legacy = await secrets.get(API_KEY_SECRET);
  return legacy ? [legacy] : [];
}

export async function writeApiKeyPool(secrets: vscode.SecretStorage, keys: readonly string[]): Promise<void> {
  await secrets.store(API_KEYS_SECRET, JSON.stringify(keys));
}

export function maxTokens(): number {
  return vscode.workspace.getConfiguration(SECTION).get<number>("maxTokens", 64000);
}

/**
 * Loads the registry from `claudeRouter.registryPath` when set, otherwise the
 * bundled copy. An invalid override falls back to the bundled registry.
 */
export function loadRegistry(extensionPath: string): ModelRegistry {
  const bundled = path.join(extensionPath, "resources", "models-registry.json");
  const override = vscode.workspace.getConfiguration(SECTION).get<string>("registryPath")?.trim();
  if (override) {
    try {
      return new ModelRegistry(validateRegistry(JSON.parse(readFileSync(override, "utf8"))));
    } catch (err) {
      void vscode.window.showErrorMessage(`Claude Router: could not load registry at ${override} (${String(err)}). Using the bundled registry.`);
    }
  }
  return new ModelRegistry(validateRegistry(JSON.parse(readFileSync(bundled, "utf8"))));
}

/** Automatic (model-initiated) escalations allowed per request. */
export function maxAutoEscalations(): number {
  return vscode.workspace.getConfiguration(SECTION).get<number>("escalation.maxAuto", 1);
}

/** Consecutive same-family replies in one chat before the floor auto-raises. 0 disables it. */
export function dispatchCapMaxConsecutiveTurns(): number {
  return vscode.workspace.getConfiguration(SECTION).get<number>("dispatchCap.maxConsecutiveTurns", 3);
}

/** API requests one agent turn may make (each tool round trip is one) before it stops. */
export function agentMaxIterations(): number {
  return vscode.workspace.getConfiguration(SECTION).get<number>("agent.maxIterations", 30);
}

/** Which server-side tools agent chat offers the model. All off unless the user turns them on. */
export function agentServerTools(): ServerToolSettings {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return {
    webSearch: cfg.get<boolean>("agent.enableWebSearch", false),
    webFetch: cfg.get<boolean>("agent.enableWebFetch", false),
    codeExecution: cfg.get<boolean>("agent.enableCodeExecution", false),
  };
}

/** Whether agent chat offers the model the memory tool (notes kept across chats in this workspace). Off unless turned on. */
export function agentMemoryEnabled(): boolean {
  return vscode.workspace.getConfiguration(SECTION).get<boolean>("agent.enableMemory", false);
}

/** Local skills for agent chat: whether they're discovered at all, and the user-level folder (empty = workspace only). */
export function agentSkillSettings(): { enabled: boolean; userDirectory: string } {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return {
    enabled: cfg.get<boolean>("agent.skills.enabled", true),
    userDirectory: cfg.get<string>("agent.skills.userDirectory", "~/.claude/skills"),
  };
}

/** Whether per-tier thresholds should be nudged from the decision log's real escalation history. */
export function autoTuneThresholds(): boolean {
  return vscode.workspace.getConfiguration(SECTION).get<boolean>("decisionLog.autoTuneThresholds", false);
}

/** Named presets for pinnedFamily + budgetMode. A malformed entry is dropped, not fatal to the rest. */
export function readProfiles(): { profiles: Profile[]; errors: string[] } {
  const raw = vscode.workspace.getConfiguration(SECTION).get<unknown[]>("profiles", DEFAULT_PROFILES);
  return parseProfiles(raw);
}

/** The bundled trained classifier, or undefined if it is missing or unreadable (the keyword rules then decide). */
export function loadClassifierModel(extensionPath: string): ClassifierModel | undefined {
  try {
    const model = JSON.parse(readFileSync(path.join(extensionPath, "resources", "classifier-model.json"), "utf8")) as ClassifierModel;
    return model.version === 1 && Array.isArray(model.classes) ? model : undefined;
  } catch {
    return undefined;
  }
}
