/**
 * Round-robin over several Anthropic API keys, skipping one currently known
 * to be rate-limited. A pool of one key (the common case) behaves exactly
 * like having no pool at all. See routerService.ts for how a 429 marks a key
 * limited, and config.ts for where the key list itself comes from
 * (SecretStorage, never a plain setting — the same place the single key
 * already lived).
 */
export interface KeyPoolState {
  readonly keys: readonly string[];
  /** Index into `keys` the next pick starts scanning from. */
  readonly nextIndex: number;
  /** key -> epoch ms until which it should be skipped. */
  readonly rateLimitedUntil: Readonly<Record<string, number>>;
}

export function createKeyPool(keys: readonly string[] = []): KeyPoolState {
  return { keys, nextIndex: 0, rateLimitedUntil: {} };
}

/**
 * Updates the pool's key list (e.g. after Set/Add/Clear API Key) without
 * losing rotation position or rate-limit cooldowns for keys that are still
 * present. A key that was removed simply drops out; its cooldown, if any,
 * goes with it.
 */
export function syncKeyPoolKeys(state: KeyPoolState, keys: readonly string[]): KeyPoolState {
  const present = new Set(keys);
  const rateLimitedUntil: Record<string, number> = {};
  for (const [key, until] of Object.entries(state.rateLimitedUntil)) {
    if (present.has(key)) rateLimitedUntil[key] = until;
  }
  return { keys, nextIndex: keys.length ? state.nextIndex % keys.length : 0, rateLimitedUntil };
}

export interface KeyPick {
  key: string;
  /** Pool state advanced past this pick; persist it for the next call. */
  state: KeyPoolState;
}

/**
 * The next key: round-robin starting from `nextIndex`, skipping any key
 * still under cooldown. If every key is currently cooling down, picks the
 * one `nextIndex` would have landed on anyway — a key pool with nowhere
 * eligible to go should still let the request try, same as having one key.
 */
export function pickKey(state: KeyPoolState, now = Date.now()): KeyPick {
  const n = state.keys.length;
  if (n === 0) throw new Error("key pool is empty");

  for (let i = 0; i < n; i++) {
    const index = (state.nextIndex + i) % n;
    const key = state.keys[index];
    if ((state.rateLimitedUntil[key] ?? 0) <= now) {
      return { key, state: { ...state, nextIndex: (index + 1) % n } };
    }
  }
  const index = state.nextIndex % n;
  return { key: state.keys[index], state: { ...state, nextIndex: (index + 1) % n } };
}

export function markRateLimited(state: KeyPoolState, key: string, cooldownMs: number, now = Date.now()): KeyPoolState {
  return { ...state, rateLimitedUntil: { ...state.rateLimitedUntil, [key]: now + cooldownMs } };
}
