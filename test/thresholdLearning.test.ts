import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DecisionLogEntry } from "../src/core/decisionLog";
import { ClassifierModel } from "../src/core/features";
import { ModelRegistry, validateRegistry } from "../src/core/registry";
import { route } from "../src/core/router";
import { learnedAdjustment, MIN_OBSERVATIONS, tallyOutcomes } from "../src/core/thresholdLearning";
import { FAMILIES, RouterSettings, Tier } from "../src/core/types";

function entry(overrides: Partial<DecisionLogEntry> & { tier?: Tier; escalated?: boolean; source?: DecisionLogEntry["decided"]["source"] }): DecisionLogEntry {
  const { escalated, source = "classifier", ...rest } = overrides;
  return {
    ts: "2026-01-01T00:00:00.000Z",
    surface: "chat",
    promptChars: 10,
    contextBytes: 100,
    decided: { family: "haiku", source, model: "claude-haiku-5-5" },
    served: { family: "haiku", model: "claude-haiku-5-5" },
    escalations: escalated ? [{ from: "haiku", to: "sonnet", by: "model" }] : [],
    ...rest,
  };
}

describe("tallyOutcomes", () => {
  it("counts a non-escalated classifier decision as a success", () => {
    const stats = tallyOutcomes([entry({ tier: "trivial" })]);
    assert.deepEqual(stats.trivial, { successes: 1, failures: 0 });
  });

  it("counts an escalated classifier decision as a failure", () => {
    const stats = tallyOutcomes([entry({ tier: "trivial", escalated: true })]);
    assert.deepEqual(stats.trivial, { successes: 0, failures: 1 });
  });

  it("ignores entries with no classification (prefix-routed)", () => {
    const stats = tallyOutcomes([entry({ tier: undefined })]);
    assert.deepEqual(stats.trivial, { successes: 0, failures: 0 });
  });

  it("ignores a pinned decision, even though the classifier still ran", () => {
    const stats = tallyOutcomes([entry({ tier: "trivial", source: "pin" })]);
    assert.deepEqual(stats.trivial, { successes: 0, failures: 0 }, "a pin overriding the classifier says nothing about the classifier's calibration");
  });

  it("tallies each tier independently", () => {
    const stats = tallyOutcomes([
      entry({ tier: "trivial" }),
      entry({ tier: "trivial", escalated: true }),
      entry({ tier: "complex" }),
    ]);
    assert.deepEqual(stats.trivial, { successes: 1, failures: 1 });
    assert.deepEqual(stats.complex, { successes: 1, failures: 0 });
    assert.deepEqual(stats.standard, { successes: 0, failures: 0 });
  });
});

describe("learnedAdjustment", () => {
  it("never adjusts below MIN_OBSERVATIONS, no matter how skewed the few outcomes are", () => {
    const stats = tallyOutcomes(
      Array.from({ length: MIN_OBSERVATIONS - 1 }, () => entry({ tier: "trivial", escalated: true })),
    );
    assert.equal(learnedAdjustment(stats).trivial, 0, "priors (and a few bad outcomes) alone must never move a dispatch");
  });

  it("raises the threshold once a tier escalates well above the target rate, with enough observations", () => {
    const mostlyEscalated = [
      ...Array.from({ length: 5 }, () => entry({ tier: "trivial" })),
      ...Array.from({ length: MIN_OBSERVATIONS }, () => entry({ tier: "trivial", escalated: true })),
    ];
    const adj = learnedAdjustment(tallyOutcomes(mostlyEscalated));
    assert.ok(adj.trivial > 0, `expected a positive (harder-to-pick) adjustment, got ${adj.trivial}`);
  });

  it("lowers the threshold once a tier almost never escalates, with enough observations", () => {
    const rarelyEscalated = Array.from({ length: MIN_OBSERVATIONS * 3 }, () => entry({ tier: "trivial" }));
    const adj = learnedAdjustment(tallyOutcomes(rarelyEscalated));
    assert.ok(adj.trivial < 0, `expected a negative (easier-to-pick) adjustment, got ${adj.trivial}`);
  });

  it("bounds the adjustment even under total failure", () => {
    const allEscalated = Array.from({ length: MIN_OBSERVATIONS * 5 }, () => entry({ tier: "trivial", escalated: true }));
    const adj = learnedAdjustment(tallyOutcomes(allEscalated));
    assert.ok(adj.trivial <= 0.15 + 1e-9, `adjustment should be bounded, got ${adj.trivial}`);
  });

  it("leaves tiers with no observations at 0", () => {
    const adj = learnedAdjustment(tallyOutcomes([]));
    for (const tier of ["trivial", "standard", "complex", "expert"] as const) assert.equal(adj[tier], 0);
  });
});

describe("learned adjustment in the router", () => {
  const root = join(__dirname, "..", "..");
  const registry = new ModelRegistry(validateRegistry(structuredClone(JSON.parse(readFileSync(join(root, "resources", "models-registry.json"), "utf8")))));

  function settings(): RouterSettings {
    const families = Object.fromEntries(FAMILIES.map((f) => [f, { channel: "latest" }])) as RouterSettings["families"];
    return { pinnedFamily: "auto", releaseChannel: "stable", provider: "anthropic", families, budgetMode: "normal" };
  }

  it("routes the learned adjustment through to the trained model, not just the budget mode's", () => {
    // Same technique as budget.test.ts: empty vocab means every prompt gets
    // this exact probability vector, isolating the adjustment from anything
    // the prompt's own text might trigger via the keyword rules.
    const model: ClassifierModel = {
      version: 1,
      classes: ["trivial", "standard", "complex", "expert"],
      vocab: {},
      weights: [],
      bias: [Math.log(0.4), Math.log(0.56), Math.log(0.03), Math.log(0.01)],
    };
    const base = { contextBytes: 2 * 1024, strictModern: false, prompt: "fix typo", settings: settings(), model };

    // No adjustment: trivial (40%) clears its normal bar (30%) first.
    const unadjusted = route(registry, base);
    assert.equal(unadjusted.family, "haiku");

    // A learned adjustment that raises trivial's bar past 40%: now standard's
    // (56%, bar unmoved at 45%) is the first to clear.
    const adjusted = route(registry, { ...base, learnedAdjustment: { trivial: 0.2, standard: 0, complex: 0, expert: 0 } });
    assert.equal(adjusted.family, "sonnet");
  });
});
