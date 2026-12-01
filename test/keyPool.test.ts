import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createKeyPool, markRateLimited, pickKey, syncKeyPoolKeys } from "../src/providers/keyPool";

describe("key pool", () => {
  it("round-robins across keys in order", () => {
    let state = createKeyPool(["a", "b", "c"]);
    const picked: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = pickKey(state);
      picked.push(r.key);
      state = r.state;
    }
    assert.deepEqual(picked, ["a", "b", "c", "a", "b", "c"]);
  });

  it("skips a key still under cooldown", () => {
    let state = createKeyPool(["a", "b", "c"]);
    state = markRateLimited(state, "b", 60_000, 1000);
    const r = pickKey(state, 1000);
    assert.equal(r.key, "a");
    const r2 = pickKey(r.state, 1000);
    assert.equal(r2.key, "c", "b is skipped while still cooling down");
  });

  it("picks the cooling-down key anyway once every key is limited", () => {
    let state = createKeyPool(["a", "b"]);
    state = markRateLimited(state, "a", 60_000, 1000);
    state = markRateLimited(state, "b", 60_000, 1000);
    const r = pickKey(state, 1000);
    assert.ok(["a", "b"].includes(r.key), "some key must still be returned");
  });

  it("a key becomes eligible again once its cooldown passes", () => {
    let state = createKeyPool(["a", "b"]);
    state = markRateLimited(state, "a", 1000, 0);
    assert.equal(pickKey(state, 500).key, "b", "still cooling down at t=500");
    assert.equal(pickKey(state, 1500).key, "a", "cooldown over by t=1500");
  });

  it("a single key behaves exactly like having no pool", () => {
    let state = createKeyPool(["only"]);
    for (let i = 0; i < 3; i++) {
      const r = pickKey(state);
      assert.equal(r.key, "only");
      state = r.state;
    }
  });

  it("throws on an empty pool rather than silently picking nothing", () => {
    assert.throws(() => pickKey(createKeyPool([])));
  });

  describe("syncKeyPoolKeys", () => {
    it("keeps rotation position and cooldowns for keys still present", () => {
      let state = createKeyPool(["a", "b", "c"]);
      state = markRateLimited(state, "b", 60_000, 1000);
      state = pickKey(state).state; // advance nextIndex to 1

      const synced = syncKeyPoolKeys(state, ["a", "b", "c", "d"]);
      assert.equal(synced.nextIndex, 1);
      assert.equal(synced.rateLimitedUntil.b, 61_000);
      assert.deepEqual(synced.keys, ["a", "b", "c", "d"]);
    });

    it("drops cooldown state for a removed key", () => {
      let state = createKeyPool(["a", "b"]);
      state = markRateLimited(state, "b", 60_000, 1000);
      const synced = syncKeyPoolKeys(state, ["a"]);
      assert.equal("b" in synced.rateLimitedUntil, false);
    });

    it("clamps a stale rotation index to the new, shorter key list", () => {
      let state = createKeyPool(["a", "b", "c"]);
      state = { ...state, nextIndex: 2 };
      const synced = syncKeyPoolKeys(state, ["x"]);
      assert.equal(synced.nextIndex, 0);
    });
  });
});
