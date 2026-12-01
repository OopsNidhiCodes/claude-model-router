# Claude Router

A VS Code extension that routes each prompt to the right Claude model family
(Haiku, Sonnet, Opus or Fable) using a local, deterministic classifier, then
resolves that family to an exact model version before sending the request.

The decision never leaves your machine. Only the final chat request goes to a
provider: the Claude API, Amazon Bedrock or Google Vertex AI.

## How a request is routed

The chain is evaluated top down in `src/core/router.ts`. The first rule that
applies wins.

1. **Prompt prefix.** `/haiku`, `/sonnet`, `/opus`, `/fable`, or an exact
   version such as `/sonnet-5.5`. An unknown version like `/sonnet-9` aborts the
   request. Other slashes (`/usr/bin/foo`) are left alone.
2. **Settings pin.** `claudeRouter.pinnedFamily` forces one family. The status
   bar warns when the classifier would have picked a higher tier.
3. **Workspace rules.** If the workspace declares modern toolchains
   (`package.json`, `tsconfig.json`, `pyproject.toml`, `go.mod`), pinned
   legacy-generation versions are upgraded within the same family.
4. **Local classifier.** A small trained model judges a difficulty tier
   (trivial/standard/complex/expert), which maps to a family. It walks tiers
   cheapest first and takes the first whose own probability clears that tier's
   confidence bar — a lower bar for the cheap tiers, a higher one for the
   expensive ones, since routing too low gets caught by escalation but routing
   too high pays silently. If none clear, keyword rules plus context size
   decide. `src/core/classifier.ts` has the thresholds and rules,
   `src/core/signals.ts` the signals, `ml/README.md` the training.

Each family is then resolved to a concrete model through the per-family
channel setting: latest, pinned snapshot, or a custom model ID. The registry
in `resources/models-registry.json` is the source of truth and can be
replaced via `claudeRouter.registryPath` without a new extension release.

## Project layout

| Path | Purpose |
|---|---|
| `src/core/` | Pure TypeScript, no VS Code imports. Routing, classifier, registry, versions. |
| `src/providers/provider.ts` | One streaming interface over the Anthropic, Bedrock and Vertex SDKs. |
| `src/vscode/` | Chat webview, inline edit command, status bar, settings, workspace scanner. |
| `test/` | Node test runner suites for the core and provider layers. |
| `resources/models-registry.json` | Model families, versions, provider IDs, retired IDs. |
| `web/` | Chrome extension that suggests a model family on claude.ai, using the same classifier. See `web/README.md`. |
| `ml/` | Dataset and trainer for the prompt classifier. See `ml/README.md`. |
| `resources/classifier-model.json` | Trained classifier used by both extensions; regenerate with `npm run train`. |

## Commands

Open the Command Palette and type "Claude Router":

- **Open Chat** opens the chat panel. The active selection or file is attached by default.
- **Edit Selection** rewrites the selected code in place. Also in the editor context menu.
- **Pin Model Family** pins every request to one family. Also by clicking the status bar item.
- **Set Budget Mode** picks a cost/quality preset. Also by clicking the status bar item.
- **Apply Profile** picks a named preset for pinnedFamily + budgetMode together, from `claudeRouter.profiles`.
- **Set / Add / Clear Anthropic API Key** manages the key pool in VS Code SecretStorage. **Set** replaces the whole pool with one key; **Add** appends another for rotation.
- **Rescan Workspace Constraints** re-reads the workspace declaration files.
- **Open Decision Log Viewer** shows recent routing decisions in a table — timestamp, prompt, tier, decided vs. served family, escalations. **Open Decision Log** opens the raw JSON Lines file instead, for scripting or export. **Clear Decision Log** empties it (also reachable from the viewer).

## Development

```bash
npm install
npm test        # compile, then run the unit tests (no VS Code or API key needed)
```

To run the extension, open this folder in VS Code and press F5. A second
window opens with the extension loaded. Set breakpoints in the `.ts` files;
source maps are configured.

## Testing without an Anthropic API key

You can exercise the whole extension, including the real network path, by
pointing it at a local [LiteLLM](https://github.com/BerriAI/litellm) proxy
that forwards to [Groq](https://console.groq.com/keys), whose free tier is
enough for routing tests. The proxy accepts Anthropic-format requests, so the
extension needs no code changes.

`litellm.yaml` maps the Claude registry IDs to Groq's GPT-OSS models. The
status bar still shows the Claude tier the router chose, which is the part
under test; the reply comes from the mapped Groq model.

One-time setup:

```bash
python3 -m venv .litellm-venv
.litellm-venv/bin/pip install 'litellm[proxy]'
```

Each session:

1. Start the proxy in a terminal and leave it running. The Groq key stays in
   your shell and is never written to a file.

   ```bash
   GROQ_API_KEY=gsk_... scripts/start-proxy.sh
   ```

2. In VS Code settings, set `claudeRouter.anthropic.baseUrl` to
   `http://localhost:4000`.
3. Run **Claude Router: Set Anthropic API Key** and enter `sk-local-proxy`.
   This is the proxy's local master key from `litellm.yaml`, not a real secret.
4. Press F5 and open the chat.

Groq retires model names from time to time. If a request fails with
"model not found", list the models your key can reach and update
`litellm.yaml`:

```bash
curl -s https://api.groq.com/openai/v1/models \
  -H "Authorization: Bearer $GROQ_API_KEY" | python3 -c 'import json,sys; [print(m["id"]) for m in json.load(sys.stdin)["data"]]'
```

The `groq/*` passthrough entry in `litellm.yaml` also lets you call any Groq
model by name from the extension's Custom Model ID channel.

## Provider fallback

Each provider's own SDK already retries a rate limit or server error a couple
of times on its own, honoring `Retry-After`. If that's exhausted and nothing
has streamed back yet, the request moves to the next provider that has this
model in the registry (`anthropic` → `bedrock` → `vertex`, skipping whichever
one just failed), using its own credentials. A fallback provider is given 8
seconds to answer — enough for a real reply, short enough that an unconfigured
Bedrock or Vertex (missing AWS or GCP credentials) fails fast instead of
stalling the UI.

Once any text has reached the chat, fallback stops — retrying could duplicate
or splice together two replies. If every provider fails, the error shown is
the first provider's, since that's the one actually worth explaining; an
unconfigured fallback's credential error is not useful to someone who only
uses the Claude API.

A custom model ID (`channel: custom`) has no known equivalent on another
provider, so it is never retried elsewhere. The status bar flashes
`provider → provider` when a fallback answers.

## API key rotation

**Claude Router: Add Anthropic API Key** adds a key to a pool instead of
replacing the current one (**Set Anthropic API Key** still does that, for the
single-key case most people are in). Every request to the Claude API picks
the next key round robin, skipping one that just answered with a 429 until
its `Retry-After` (or one minute, with no such header) passes. A pool of one
key behaves exactly like having no pool.

This is about spreading requests across keys so the *next* request on a
different key avoids a limit the first one just hit — it does not retry a
single request on a second key; that is what provider fallback (above)
already covers for the request currently in flight. Useful for a team
sharing one extension config across several keys; unnecessary for one person
with one key. Keys live in SecretStorage, the same as the single key always
did — never in a plain setting.

## Escalation

A task can look easy and turn out hard. Two escape hatches re-run a turn one
tier up (Haiku, Sonnet, Opus, Fable):

- **The model asks.** Every tier except the top is told it may reply with the
  single word `ESCALATE` when it genuinely cannot do the task. The extension
  discards that reply and retries on the next tier, up to
  `claudeRouter.escalation.maxAuto` times per request (default 1; 0 disables).
- **You ask.** The **Escalate** button in the chat redoes the last answer on
  the next tier.

Once a chat has escalated, that tier becomes the floor for the rest of the
conversation. "New chat" resets it. A `/prefix` still overrides the floor.

A third case: the model never says ESCALATE, but keeps answering at the same
tier without resolving things. This extension has no tool-execution loop to
cap (there's one request per message, not an agentic step counter), so the
closest signal available is consecutive replies: if one chat gets
`claudeRouter.dispatchCap.maxConsecutiveTurns` replies in a row from the same
family with nothing ever escalating, the floor raises one tier for the next
message, with a note explaining why. Default 3; 0 disables it. A real
escalation already resets the count, since it changes which family answered.

## Budget mode

A quick cost/quality preset, set via **Claude Router: Set Budget Mode** or by
clicking the status bar:

| Mode | Effect |
|---|---|
| `normal` | The classifier's measured thresholds (default). |
| `budget` | Biases toward Haiku and Sonnet — a soft shift, not a cap; Opus or Fable still answer when the signals are strong enough. |
| `quality` | The mirror of `budget`: biases toward Opus. |
| `deep` | A hard floor — never routes below Opus. The agentic signal still decides Opus vs Fable, the same way it does normally. |

`budget` and `quality` shift the trained model's per-tier confidence bars;
these shift amounts are a product default for an explicit, explainable
preference, not a measured optimum like the `normal` thresholds are. `deep`
works differently: it's a floor applied the same way an escalation floor is,
so it stacks with one (the higher of the two wins), raises a pin too, and a
`/prefix` still bypasses it.

## Profiles

A profile is a named preset for `pinnedFamily` + `budgetMode` together, so
switching both for a change of task is one pick instead of two.
`claudeRouter.profiles` ships with four (Chat, Code review, Creative writing,
Budget); add your own in settings.json — each entry needs `name`,
`pinnedFamily` (`auto`/`haiku`/`sonnet`/`opus`/`fable`) and `budgetMode`
(`normal`/`budget`/`quality`/`deep`). **Claude Router: Apply Profile** writes
both settings at once; a malformed entry is skipped (with a warning) rather
than breaking the rest of the list. There's no ongoing link to the profile
you picked — applying one is a shortcut for setting `pinnedFamily` and
`budgetMode` yourself, so changing either afterward just changes it, the same
as if you'd set it directly.

## Decision log

Off by default. Set `claudeRouter.decisionLog.enabled` to record every routed
turn as one JSON line in `decisions.jsonl` inside the extension's storage
folder. **Claude Router: Open Decision Log Viewer** shows it as a table —
most recent first, with a Refresh and a Clear button — and is the easiest way
to check it day to day. **Open Decision Log** opens the raw file instead, for
scripting or export; **Clear Decision Log** empties it. Nothing is ever sent
anywhere.

Each line holds the prompt (unless `decisionLog.includePrompt` is off), prompt
and context sizes, classifier scores and reasons, the first decision and its
source, what finally answered, any escalations and who triggered them, and the
stop reason. Attached file content is never logged, only its size.

The log is how you check the classifier against real use and, over time, the
labelled data a trained classifier would need: every escalation says the first
tier was too low, every non-escalated reply says it was probably fine.

### Auto-tuning thresholds from real use

Off by default (and only does anything with `decisionLog.enabled` on). Set
`claudeRouter.decisionLog.autoTuneThresholds` to nudge each tier's confidence
threshold from its own real escalation rate: a tier escalating a lot asks for
more model confidence before being trusted; one that almost never escalates
asks for less. A tier needs real history first — fewer than 20 logged
decisions for it and the nudge is exactly 0, so a quiet tier stays at the
measured "normal" baseline rather than reacting to a handful of early
outcomes. Recomputed every few minutes in the background and whenever the
decision log settings change, never inline with routing a request.

## Settings

All settings live under `claudeRouter.*`. The most useful ones:

| Setting | Meaning |
|---|---|
| `provider` | `anthropic`, `bedrock` or `vertex`. |
| `pinnedFamily` | `auto` or a family name. |
| `budgetMode` | `normal`, `budget`, `quality` or `deep`. |
| `releaseChannel` | `stable` or `experimental`. |
| `<family>.channel` | `latest`, `snapshot` or `custom` per family. |
| `<family>.snapshot` / `<family>.customModelId` | The version or raw ID for those channels. |
| `anthropic.baseUrl` | Alternate Claude API host, such as a local proxy. |
| `registryPath` | Path to a replacement `models-registry.json`. |
| `maxTokens` | `max_tokens` for every request. |
| `escalation.maxAuto` | Model-initiated escalations allowed per request. |
| `dispatchCap.maxConsecutiveTurns` | Same-family replies in a row before the floor auto-raises. |
| `decisionLog.enabled` / `decisionLog.includePrompt` | Local routing log and whether it keeps prompt text. |
| `decisionLog.autoTuneThresholds` | Nudge per-tier thresholds from the log's own escalation history. |
