import { BUDGET_MODES, BudgetMode, FAMILIES, Family } from "./types";

/** A named preset for the two settings that steer routing without touching per-family versions. */
export interface Profile {
  name: string;
  pinnedFamily: Family | "auto";
  budgetMode: BudgetMode;
}

/** Shipped as the default value of `claudeRouter.profiles`, matching the roadmap's own examples. */
export const DEFAULT_PROFILES: Profile[] = [
  { name: "Chat", pinnedFamily: "auto", budgetMode: "normal" },
  { name: "Code review", pinnedFamily: "opus", budgetMode: "normal" },
  { name: "Creative writing", pinnedFamily: "fable", budgetMode: "normal" },
  { name: "Budget", pinnedFamily: "auto", budgetMode: "budget" },
];

const VALID_FAMILY = new Set<string>(["auto", ...FAMILIES]);
const VALID_BUDGET_MODE = new Set<string>(BUDGET_MODES);

export type ProfileResult = { profile: Profile } | { error: string };

/** Validates one hand-edited settings.json entry; never throws on a malformed one. */
export function validateProfile(raw: unknown): ProfileResult {
  if (!raw || typeof raw !== "object") return { error: "not an object" };
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== "string" || !r.name.trim()) return { error: 'missing or empty "name"' };
  if (typeof r.pinnedFamily !== "string" || !VALID_FAMILY.has(r.pinnedFamily)) {
    return { error: `"pinnedFamily" must be one of auto, ${FAMILIES.join(", ")}` };
  }
  if (typeof r.budgetMode !== "string" || !VALID_BUDGET_MODE.has(r.budgetMode)) {
    return { error: `"budgetMode" must be one of ${BUDGET_MODES.join(", ")}` };
  }
  return { profile: { name: r.name, pinnedFamily: r.pinnedFamily as Family | "auto", budgetMode: r.budgetMode as BudgetMode } };
}

/** Validates a whole raw settings array, dropping (and reporting) any malformed entries rather than failing the whole list. */
export function parseProfiles(raw: unknown): { profiles: Profile[]; errors: string[] } {
  if (!Array.isArray(raw)) return { profiles: [], errors: ["claudeRouter.profiles is not an array"] };
  const profiles: Profile[] = [];
  const errors: string[] = [];
  raw.forEach((entry, i) => {
    const result = validateProfile(entry);
    if ("profile" in result) profiles.push(result.profile);
    else errors.push(`profile ${i}: ${result.error}`);
  });
  return { profiles, errors };
}
