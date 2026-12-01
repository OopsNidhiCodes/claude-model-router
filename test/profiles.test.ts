import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_PROFILES, parseProfiles, validateProfile } from "../src/core/profiles";

describe("validateProfile", () => {
  it("accepts a well-formed profile", () => {
    const result = validateProfile({ name: "Code review", pinnedFamily: "opus", budgetMode: "normal" });
    assert.deepEqual(result, { profile: { name: "Code review", pinnedFamily: "opus", budgetMode: "normal" } });
  });

  it("accepts pinnedFamily: auto", () => {
    const result = validateProfile({ name: "Chat", pinnedFamily: "auto", budgetMode: "normal" });
    assert.ok("profile" in result);
  });

  it("rejects a non-object", () => {
    assert.ok("error" in validateProfile("not an object"));
    assert.ok("error" in validateProfile(null));
    assert.ok("error" in validateProfile(42));
  });

  it("rejects a missing or empty name", () => {
    assert.ok("error" in validateProfile({ pinnedFamily: "auto", budgetMode: "normal" }));
    assert.ok("error" in validateProfile({ name: "  ", pinnedFamily: "auto", budgetMode: "normal" }));
  });

  it("rejects an invalid pinnedFamily", () => {
    const result = validateProfile({ name: "X", pinnedFamily: "gpt4", budgetMode: "normal" });
    assert.ok("error" in result);
  });

  it("rejects an invalid budgetMode", () => {
    const result = validateProfile({ name: "X", pinnedFamily: "auto", budgetMode: "turbo" });
    assert.ok("error" in result);
  });
});

describe("parseProfiles", () => {
  it("parses every shipped default profile without error", () => {
    const { profiles, errors } = parseProfiles(DEFAULT_PROFILES);
    assert.deepEqual(errors, []);
    assert.deepEqual(profiles, DEFAULT_PROFILES);
  });

  it("drops a malformed entry but keeps the rest, reporting which one", () => {
    const raw = [
      { name: "Good", pinnedFamily: "haiku", budgetMode: "normal" },
      { name: "Bad", pinnedFamily: "not-a-family", budgetMode: "normal" },
      { name: "Also good", pinnedFamily: "opus", budgetMode: "quality" },
    ];
    const { profiles, errors } = parseProfiles(raw);
    assert.equal(profiles.length, 2);
    assert.deepEqual(profiles.map((p) => p.name), ["Good", "Also good"]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /profile 1/);
  });

  it("reports a non-array as a single error rather than throwing", () => {
    const { profiles, errors } = parseProfiles("not an array");
    assert.deepEqual(profiles, []);
    assert.equal(errors.length, 1);
  });

  it("returns no profiles and no errors for an empty array", () => {
    assert.deepEqual(parseProfiles([]), { profiles: [], errors: [] });
  });
});
