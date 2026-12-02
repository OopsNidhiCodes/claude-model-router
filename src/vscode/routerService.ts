import * as vscode from "vscode";
import { ModelRegistry } from "../core/registry";
import { route, RoutingError } from "../core/router";
import { learnedAdjustment, tallyOutcomes } from "../core/thresholdLearning";
import { Family, ProviderName, RouteDecision, Tier } from "../core/types";
import { createKeyPool, KeyPoolState, markRateLimited, pickKey, syncKeyPoolKeys } from "../providers/keyPool";
import type Anthropic from "@anthropic-ai/sdk";
import {
  buildAnthropicClient,
  buildAvailableCandidates,
  createProvider,
  FallbackCandidate,
  fallbackServedBy,
  Message,
  MessageParam,
  ProviderOptions,
  streamWithFallback,
  withKeyRotation,
} from "../providers/provider";
import { ClassifierModel } from "../core/features";
import { autoTuneThresholds, loadClassifierModel, loadRegistry, maxTokens, readApiKeyPool, readProviderOptions, readSettings } from "./config";
import { DecisionLog } from "./decisionLog";
import { RouterStatusBar } from "./statusBar";
import { WorkspaceScanner } from "./workspaceScanner";

export interface RoutedPrompt {
  prompt: string;
  contextBytes: number;
  inlineEdit?: boolean;
  /** Escalation floor; see RouteRequest.minFamily. */
  minFamily?: Family;
}

export interface SendOptions {
  system: string;
  messages: MessageParam[];
  signal?: AbortSignal;
  onText: (delta: string) => void;
}

/**
 * Tried in this order after the settings-chosen provider, for a 429/5xx that
 * survives the SDK's own retries. Only providers the registry has an id for
 * the model on are actually attempted.
 */
const PROVIDER_FALLBACK_ORDER: ProviderName[] = ["anthropic", "bedrock", "vertex"];

/** How often the learned threshold adjustment is recomputed from the decision log while idle. */
const LEARNED_ADJUSTMENT_REFRESH_MS = 5 * 60 * 1000;

/** Ties the routing chain, the UI feedback layer and the network provider together. */
export class RouterService implements vscode.Disposable {
  private registry: ModelRegistry;
  private readonly model: ClassifierModel | undefined;
  readonly scanner: WorkspaceScanner;
  readonly statusBar = new RouterStatusBar();
  readonly log: DecisionLog;
  /**
   * Updated in the background from the decision log (see `refreshLearnedAdjustment`),
   * never computed inline in `decide`, so routing stays synchronous. Undefined
   * when auto-tuning is off, so `route` falls back to the budget mode's plain
   * thresholds with no adjustment.
   */
  private learnedThresholdAdjustment: Record<Tier, number> | undefined;
  private readonly learnedAdjustmentTimer: NodeJS.Timeout;
  /** Rotation position and cooldowns for the Anthropic key pool; see providers/keyPool.ts. */
  private anthropicKeyPool: KeyPoolState = createKeyPool();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.log = new DecisionLog(context);
    this.registry = loadRegistry(context.extensionPath);
    this.model = loadClassifierModel(context.extensionPath);
    this.scanner = new WorkspaceScanner(() => this.registry.data.strictModern);
    void this.scanner.scan();
    this.statusBar.showSettings(readSettings());
    void this.refreshLearnedAdjustment();
    this.learnedAdjustmentTimer = setInterval(() => void this.refreshLearnedAdjustment(), LEARNED_ADJUSTMENT_REFRESH_MS);
  }

  reloadRegistry() {
    this.registry = loadRegistry(this.context.extensionPath);
    void this.scanner.scan();
  }

  /** Re-reads the key pool from SecretStorage, keeping rotation position and cooldowns for keys still present. */
  async refreshApiKeyPool(): Promise<void> {
    const keys = await readApiKeyPool(this.context.secrets);
    this.anthropicKeyPool = syncKeyPoolKeys(this.anthropicKeyPool, keys);
  }

  /**
   * Recomputes the learned adjustment from the decision log. Cheap to call
   * often (`readEntries` is capped), but still only runs on a timer plus
   * startup and settings changes rather than per routed turn, so `decide`
   * never waits on a file read.
   */
  async refreshLearnedAdjustment(): Promise<void> {
    if (!autoTuneThresholds()) {
      this.learnedThresholdAdjustment = undefined;
      return;
    }
    try {
      const entries = await this.log.readEntries();
      this.learnedThresholdAdjustment = learnedAdjustment(tallyOutcomes(entries));
    } catch {
      // A read/parse failure here should never block routing; keep whatever was last computed.
    }
  }

  get models() {
    return this.registry.models();
  }

  /**
   * Runs the routing chain and flashes the result. Returns undefined (after
   * telling the user) when routing aborts, e.g. on an unknown /prefix.
   */
  decide(input: RoutedPrompt): RouteDecision | undefined {
    const settings = readSettings();
    try {
      const decision = route(this.registry, {
        ...input,
        settings,
        strictModern: this.scanner.current.strictModern,
        model: this.model,
        learnedAdjustment: this.learnedThresholdAdjustment,
      });
      for (const warning of decision.warnings) void vscode.window.showWarningMessage(warning);
      this.statusBar.flash(decision);
      return decision;
    } catch (err) {
      if (!(err instanceof RoutingError)) throw err;
      void vscode.window.showErrorMessage(err.message);
      return undefined;
    }
  }

  /**
   * Streams one request. On a 429/5xx that outlasts the provider SDK's own
   * retries, falls back to the same model on another provider before giving
   * up; see `providerFallbackCandidates` and `streamWithFallback`. Reports
   * either kind of fallback (cross-provider, or the Claude API's own
   * server-side model fallback) in the status bar.
   */
  async send(decision: RouteDecision, opts: SendOptions): Promise<Message> {
    const settings = readSettings();
    const providerOptions = await readProviderOptions();
    await this.refreshApiKeyPool();
    const candidates = this.providerFallbackCandidates(decision, settings.provider, providerOptions);

    const { message, servedByProvider } = await streamWithFallback(
      candidates,
      {
        system: opts.system,
        messages: opts.messages,
        maxTokens: maxTokens(),
        serverFallback: decision.model?.serverFallback ?? false,
        signal: opts.signal,
      },
      opts.onText,
    );

    if (servedByProvider) {
      this.statusBar.flashProviderFallback(decision.label, settings.provider, servedByProvider);
    }
    const servedBy = fallbackServedBy(message, decision.providerModelId);
    if (servedBy) this.statusBar.flashFallback(decision.label, this.registry.find(servedBy)?.displayName ?? servedBy);
    return message;
  }

  /**
   * The primary provider first, then whichever others the registry has an id
   * for this model on, in `PROVIDER_FALLBACK_ORDER`. A custom/passthrough
   * model (no registry entry) has no known equivalent elsewhere, so it is the
   * only candidate.
   *
   * Building a candidate can throw before any request is even attempted (an
   * SDK client constructor, Bedrock's especially, validates required config
   * immediately) — `buildAvailableCandidates` is what keeps an unconfigured
   * fallback from blocking a configured primary. Only if NOTHING could be
   * built, primary included, is that an actual error.
   */
  private providerFallbackCandidates(decision: RouteDecision, primary: ProviderName, providerOptions: ProviderOptions): FallbackCandidate[] {
    const builders: (() => FallbackCandidate)[] = [() => this.buildCandidate(primary, decision.providerModelId, providerOptions)];
    if (decision.model) {
      for (const provider of PROVIDER_FALLBACK_ORDER) {
        if (provider === primary) continue;
        const model = this.registry.providerId(decision.model, provider);
        if (model) builders.push(() => this.buildCandidate(provider, model, providerOptions));
      }
    }

    const candidates = buildAvailableCandidates(builders);
    if (candidates.length === 0) {
      throw new RoutingError(`Could not set up ${primary} (and no fallback provider is configured either). Check provider credentials/settings.`);
    }
    return candidates;
  }

  /**
   * Anthropic alone needs a key: picked fresh from the pool each call (round
   * robin, skipping one still cooling down from a recent 429), and wrapped so
   * a 429 on it feeds straight back into the pool for next time. Bedrock and
   * Vertex use their own ambient credentials, no key involved. May throw —
   * see `buildAvailableCandidates` at the call site.
   */
  private buildCandidate(provider: ProviderName, model: string, providerOptions: ProviderOptions): FallbackCandidate {
    if (provider !== "anthropic" || this.anthropicKeyPool.keys.length === 0) {
      return { provider, model, client: createProvider(provider, providerOptions) };
    }
    const { key, state } = pickKey(this.anthropicKeyPool);
    this.anthropicKeyPool = state;
    const client = createProvider("anthropic", { ...providerOptions, anthropicApiKey: key });
    return { provider, model, client: withKeyRotation(client, key, (k, cooldownMs) => this.markKeyRateLimited(k, cooldownMs)) };
  }

  /**
   * A first-party client for agent mode, with a key picked from the pool the
   * same way `buildCandidate` does. Agent mode has no cross-provider fallback
   * (the tool runner exists only on the first-party client), so the caller
   * reports a 429 back through `markKeyRateLimited` itself.
   */
  async agentClient(): Promise<{ client: Anthropic; key: string | undefined }> {
    const providerOptions = await readProviderOptions();
    await this.refreshApiKeyPool();
    let key: string | undefined;
    if (this.anthropicKeyPool.keys.length > 0) {
      const picked = pickKey(this.anthropicKeyPool);
      this.anthropicKeyPool = picked.state;
      key = picked.key;
    }
    return { client: buildAnthropicClient({ ...providerOptions, anthropicApiKey: key }), key };
  }

  markKeyRateLimited(key: string, cooldownMs: number): void {
    this.anthropicKeyPool = markRateLimited(this.anthropicKeyPool, key, cooldownMs);
  }

  dispose() {
    clearInterval(this.learnedAdjustmentTimer);
    this.scanner.dispose();
    this.statusBar.dispose();
  }
}
