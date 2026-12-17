import { createThinkStripper, extractJson, SalvageError } from "./salvage.ts";
import { isKnownProvider, providerIds, providerOf, resolveKey } from "./providers.ts";
import {
  capabilityOf,
  meetsProfile,
  normaliseModelId,
  PROFILE_FALLBACK_MODEL,
  ROUTE_PROFILES,
  type RouteProfile,
} from "./capabilities.ts";
import { AUTH_PAUSE_THRESHOLD, Store, type ApiKeyRow } from "./store.ts";

/**
 * The gateway itself: rotation, retry, salvaging. The router is a thin adapter
 * over this, so every rule is written once and is testable without HTTP.
 *
 * Keys queue together across providers — the queue does not care whose key is
 * next, only that it is a key. What varies per provider is just the upstream
 * URL and the model asked for when nothing more specific was given; both come
 * from `src/providers.ts`, keyed off `key.provider`.
 */

export const RETRY_INSTRUCTION =
  "That was not usable. Reply with ONLY a JSON object — no prose, no code fences.";

/** The follow-up when a model answered `{}` — valid JSON, but nothing in it. */
export const EMPTY_OBJECT_INSTRUCTION =
  "That JSON object was empty. Reply with ONLY a JSON object that contains every field the task asked for.";

export class GatewayError extends Error {
  status = 502;
  code = "upstream_error";
  extra: Record<string, unknown> = {};
  /** Which key (if any) this failure happened on — set by `attributed()` in `post()`, for the usage ledger. */
  keyId: number | null = null;
  keyMasked: string | null = null;
  provider: string | null = null;
  /**
   * Every key this request tried before giving up, masked, in order — set
   * by the rotation loop itself (`chat()`/`chatStream()`/`embed()`) right
   * before throwing, since only the loop knows the cumulative list; empty
   * when the request never reached a key at all (`NoKeysConfigured`).
   */
  keysTried: string[] = [];
  /** Assigned by the rotation loop so the usage ledger can tie errors back to a request. */
  requestId: string = "";
}

/** Generates a gateway request id — short, URL-safe, collision-resistant enough for a personal gateway. */
export function generateRequestId(): string {
  return `gw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export class NoKeysConfigured extends GatewayError {
  override status = 503;
  override code = "no_keys_configured";
}

export class RateLimited extends GatewayError {
  override status = 429;
  override code = "rate_limited";
  /** When the provider says this key is usable again — null if it didn't say. */
  resetAt: string | null;
  constructor(message: string, resetAt: string | null) {
    super(message);
    this.resetAt = resetAt;
    this.extra = { reset_at: resetAt };
  }
}

/** A 429 whose message names the model — another model on the same key may still answer. */
export class ModelRateLimited extends RateLimited {}

/** The provider says this model doesn't exist / isn't available to this key. Says nothing about the key's health. */
export class ModelUnavailable extends GatewayError {
  override status = 502;
  override code = "model_unavailable";
}

const MODEL_UNAVAILABLE_TTL_MS = 10 * 60_000;
const unavailableModels = new Map<string, number>();
const modelCacheKey = (provider: string, model: string) => `${provider}\u0000${model}`;
export function markModelUnavailable(provider: string, model: string): void {
  unavailableModels.set(modelCacheKey(provider, model), Date.now() + MODEL_UNAVAILABLE_TTL_MS);
}
export function isModelUnavailable(provider: string, model: string): boolean {
  const k = modelCacheKey(provider, model);
  const exp = unavailableModels.get(k);
  if (exp === undefined) return false;
  if (exp <= Date.now()) { unavailableModels.delete(k); return false; }
  return true;
}
export function clearUnavailableModels(): void { unavailableModels.clear(); }

const MODEL_MISSING_RE = /(model[^.]*(not found|not supported|does not exist|doesn't exist|not available|unavailable|unknown|decommission|deprecat|no access|not have access))|(not found[^.]*model)|permission|do(es)? not have access/i;
const THINKING_RE = /thinking|reasoning/i;

export class BadModelOutput extends GatewayError {
  override status = 502;
  override code = "bad_model_output";
}

/** A caller named a `route` this gateway has no profile for. */
export class UnknownRoute extends GatewayError {
  override status = 400;
  override code = "unknown_route";
}

/**
 * Keys exist, but none of them can reach a model strong enough for the
 * route profile asked for. Not a 429 — there is no reset to wait for.
 */
export class NoCapableModel extends GatewayError {
  override status = 503;
  override code = "no_capable_model";
}

/** The profile for a route name, null for no route; throws `UnknownRoute` for a name with no profile. */
export function routeProfile(route: string | null | undefined): RouteProfile | null {
  if (route === undefined || route === null || route === "" || route === "default") return null;
  const profile = Object.prototype.hasOwnProperty.call(ROUTE_PROFILES, route) ? ROUTE_PROFILES[route] : undefined;
  if (!profile) {
    throw new UnknownRoute(`Unknown route "${String(route).slice(0, 40)}". Known routes: default, ${Object.keys(ROUTE_PROFILES).join(", ")}.`);
  }
  return profile;
}

/**
 * The provider rejected the request itself (a 400), not the key or the
 * model behind it. Every key would send the identical body and get the
 * identical rejection, so this is the one upstream failure `Gateway.chat`
 * does not rotate past — see the comment there.
 */
export class BadRequest extends GatewayError {
  override status = 400;
  override code = "bad_request";
}

class ThinkingRejected extends BadRequest {}

/**
 * The provider is up but can't serve right now — a 5xx ("model is
 * experiencing high demand"), a 408, or the call timing out / not
 * connecting at all. Says nothing about the key itself, so it never counts
 * toward benching: the key just sits out a short cooldown
 * (`TRANSIENT_COOLDOWN_MS`) the same way a 429 sits out its reset, and
 * rejoins rotation on its own. Before this existed, one bad afternoon of
 * Gemini 503s benched every Gemini key.
 */
export class UpstreamUnavailable extends GatewayError {
  override status = 503;
  override code = "upstream_unavailable";
}

/**
 * The provider refused the key itself — a 401 or 403 (revoked, mistyped,
 * or a credit cap spent for good). Counts toward benching like any hard
 * failure, and `AUTH_PAUSE_THRESHOLD` of them in a row pauses the key
 * outright so it stops being tried even when the all-keys fallback kicks in.
 */
export class KeyRejected extends GatewayError {
  override code = "key_rejected";
}

/** How long a key sits out after an `UpstreamUnavailable`. */
export const TRANSIENT_COOLDOWN_MS = 60_000;

/** Default cap on how many keys one request may try before giving up. */
export const DEFAULT_MAX_KEY_ATTEMPTS = 6;

/** Maps a non-2xx, non-429 provider status to the failure class rotation acts on. */
function upstreamFailure(status: number, message: string): GatewayError {
  if (status === 400) return new BadRequest(message);
  if (status === 401 || status === 403) return new KeyRejected(message);
  if (status === 408 || status >= 500) return new UpstreamUnavailable(message);
  return new GatewayError(message);
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } }
  | { type: "file"; file: { filename?: string; file_data: string } };

export interface Message {
  role: "system" | "user" | "assistant";
  content: string | ContentPart[];
}

/** Rough token cost assigned to one image or file part. */
export const MEDIA_TOKEN_ESTIMATE = 1000;

/** The text of a message's content; media parts contribute nothing. */
export function textOf(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.map((p) => (p.type === "text" ? p.text : "")).filter(Boolean).join("\n");
}

/** Whether any message carries an image or file part. */
export function hasMedia(messages: Message[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type !== "text"));
}

/** Rough input-token estimate: ~4 chars per token of text, a fixed cost per media part. */
export function estimateTokens(messages: Message[]): number {
  let n = 0;
  for (const m of messages) {
    n += Math.ceil(textOf(m.content).length / 4);
    if (Array.isArray(m.content)) n += m.content.filter((p) => p.type !== "text").length * MEDIA_TOKEN_ESTIMATE;
  }
  return n;
}

/**
 * Gemini's OpenAI-compat layer takes PDFs as image_url data URLs rather than
 * `file` parts, so convert those for that provider; everyone else passes through.
 */
function messagesFor(messages: Message[], provider: string): Message[] {
  if (provider !== "gemini" || !hasMedia(messages)) return messages;
  return messages.map((m) =>
    Array.isArray(m.content)
      ? { ...m, content: m.content.map((p): ContentPart => (p.type === "file" ? { type: "image_url", image_url: { url: p.file.file_data } } : p)) }
      : m,
  );
}

/** A request carries images/files but no healthy key's provider can read them. */
export class NoVisionModel extends GatewayError {
  override status = 400;
  override code = "no_vision_model";
}

/** What a single key looks like to the provider right now. Masked, always. */
export interface ProbeResult {
  /** True when the provider recognised the key — a spent key is still valid. */
  ok: boolean;
  status: "live" | "rate_limited" | "failed";
  key: string;
  message: string;
  resetAt?: string | null;
}

export interface Completion {
  content: string;
  /** The model that ACTUALLY served it — the free pool differs per call. */
  model: string;
  finishReason: string;
  inputTokens: number | null;
  outputTokens: number | null;
  keyId: number;
  keyMasked: string;
  provider: string;
  attempts: number;
  keysTried: string[];
  requestId: string;
  latencyMs: number;
}

export interface EmbeddingResult {
  /** One vector per input string, in the same order as the request. */
  embeddings: number[][];
  model: string;
  inputTokens: number | null;
  keyId: number;
  keyMasked: string;
  provider: string;
  keysTried: string[];
  requestId: string;
  latencyMs: number;
}

/** What the usage ledger should record once a stream finishes — see `chatStream`. */
export interface StreamOutcome {
  /** The model that actually served it, read off the stream itself. */
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  ok: boolean;
  error: string | null;
}

export interface StreamCompletion {
  /** Already reshaped into the gateway's own SSE envelope — ready to hand straight to a client. */
  body: ReadableStream<Uint8Array>;
  keyId: number;
  keyMasked: string;
  provider: string;
  keysTried: string[];
  requestId: string;
  /**
   * Resolves once the stream itself finishes — successfully, empty, or cut
   * short. Only meaningful *after* the Response carrying `body` has already
   * gone out, so the caller must await this separately (e.g. via
   * `ctx.waitUntil`) rather than before returning.
   */
  outcome: Promise<StreamOutcome>;
}

export interface GatewayConfig {
  /** The OpenRouter default — kept under its old name for compatibility. */
  defaultModel: string;
  /** Per-provider default-model overrides, keyed by provider id. */
  providerDefaultModels?: Partial<Record<string, string>>;
  /** Overrides every provider's upstream URL. Exists so tests can point at a stub. */
  upstreamUrl?: string;
  /** Same, for the embeddings endpoint — see `upstreamUrl`. */
  embeddingsUrl?: string;
  referer?: string;
  title?: string;
  timeoutMs?: number;
  /**
   * When every candidate key is currently known to be rate limited (see
   * `usableKeys`/`waitForEarliestReset`), wait out the soonest reset rather
   * than failing immediately — but only up to this long. Default 3000ms:
   * enough to smooth over a fast-resetting per-minute cap without visibly
   * hanging a reply.
   */
  maxRateLimitWaitMs?: number;
  /**
   * The most keys one request may try before giving up. Every attempt costs
   * the caller latency and, on most providers, quota, so a request that is
   * going to fail should fail after a handful of keys, not after walking the
   * whole pool. Default `DEFAULT_MAX_KEY_ATTEMPTS`.
   */
  maxKeyAttempts?: number;
  /** Where a Worker's `ctx.waitUntil` goes: lets bookkeeping writes happen off the request's critical path. */
  defer?: (p: Promise<unknown>) => void;
  /** Base URL for Gemini's native API (tests point it at a stub). */
  geminiNativeUrl?: string;
}

/** How a failed request is summarised to the caller — see `giveUp`. */
const FAILURE_LABELS: Record<string, string> = {
  rate_limited: "rate limited",
  upstream_unavailable: "provider unavailable",
  bad_model_output: "unusable reply",
  key_rejected: "key rejected",
  upstream_error: "failed",
};
/** Tie-break order when two failure classes are equally common: a 429 keeps its retry-after meaning for the caller. */
const FAILURE_PRIORITY = ["rate_limited", "upstream_unavailable", "bad_model_output", "key_rejected", "upstream_error"];

/**
 * The error a request ends with once every key it tried has failed: the
 * most common failure class among the attempts (not just "a 429 happened
 * somewhere", which used to hide 401s and 503s behind a rate-limit
 * message), with a one-line breakdown of the rest appended.
 */
export function giveUp(failures: GatewayError[], tried: string[], requestId: string, fallback: string): GatewayError {
  let chosen: GatewayError;
  if (failures.length === 0) {
    chosen = new GatewayError(fallback);
  } else {
    const byCode = new Map<string, { n: number; last: GatewayError }>();
    for (const f of failures) {
      const entry = byCode.get(f.code) ?? { n: 0, last: f };
      entry.n++;
      entry.last = f;
      byCode.set(f.code, entry);
    }
    const rank = (code: string) => {
      const i = FAILURE_PRIORITY.indexOf(code);
      return i === -1 ? FAILURE_PRIORITY.length : i;
    };
    const [, best] = [...byCode.entries()].sort(([a, x], [b, y]) => y.n - x.n || rank(a) - rank(b))[0]!;
    chosen = best.last;
    if (failures.length > 1) {
      const breakdown = [...byCode.entries()]
        .sort(([a, x], [b, y]) => y.n - x.n || rank(a) - rank(b))
        .map(([code, { n }]) => `${n} ${FAILURE_LABELS[code] ?? code}`)
        .join(", ");
      chosen.message = `${chosen.message} (Tried ${failures.length} keys: ${breakdown}.)`;
    }
  }
  chosen.keysTried = tried;
  chosen.requestId = requestId;
  return chosen;
}

export class Gateway {
  constructor(private store: Store, private config: GatewayConfig) {}

  /** The provider headers for one key. The only place a key is written out. */
  private headers(key: ApiKeyRow): Record<string, string> {
    return {
      Authorization: `Bearer ${resolveKey(key.provider, key.key).token}`,
      "Content-Type": "application/json",
      ...(this.config.referer ? { "HTTP-Referer": this.config.referer } : {}),
      ...(this.config.title ? { "X-Title": this.config.title } : {}),
    };
  }

  private urlFor(key: ApiKeyRow): string {
    return this.config.upstreamUrl ?? resolveKey(key.provider, key.key).fill(providerOf(key.provider).upstreamUrl);
  }

  /**
   * The model to ask for on a key with this provider, when nothing more
   * specific applies, in order: an override set from the admin console (a
   * provider renaming or retiring a model is then a text field, not a
   * deploy), a `wrangler.toml` env override, else the registry's default.
   * `defaultModel` keeps its old meaning — the OpenRouter env override —
   * rather than silently becoming every provider's fallback.
   */
  private modelFor(providerId: string, overrides: Record<string, string>): string {
    return (
      overrides[providerId] ??
      this.config.providerDefaultModels?.[providerId] ??
      (providerId === "openrouter" ? this.config.defaultModel : undefined) ??
      providerOf(providerId).defaultModel
    );
  }

  private async post(
    messages: Message[],
    key: ApiKeyRow,
    model: string,
    maxTokens: number | undefined,
    jsonObject: boolean,
    requestId: string,
  ): Promise<Completion> {
    const body: Record<string, unknown> = { model, messages: messagesFor(messages, key.provider) };
    if (jsonObject) {
      // Stops compliant models wrapping the object in prose. Not every model in
      // the free pool honours it, hence extractJson.
      body.response_format = { type: "json_object" };
    }
    if (maxTokens) body.max_tokens = maxTokens;

    let response: Response;
    try {
      response = await fetch(this.urlFor(key), {
        method: "POST",
        headers: this.headers(key),
        body: JSON.stringify(body),
        // Covers the body too: a free reasoning model writing a long answer
        // routinely takes longer than 30s, and cutting it off wastes the call.
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 90_000),
      });
    } catch (e) {
      throw attributed(new UpstreamUnavailable(`Could not reach the upstream provider: ${redact((e as Error).message, key)}`), key);
    }

    if (response.status === 429) {
      const { message, resetAt } = await rateLimitDetails(response);
      // Even a 429 often carries rate-limit snapshot headers — capture them.
      const snapshot = parseRateLimitHeaders(response);
      await this.store.updateRateLimitSnapshot(key.id, snapshot);
      throw attributed(new RateLimited(message, resetAt), key);
    }
    if (!response.ok) {
      const message = `The provider returned ${response.status}: ${redact(await providerMessage(response), key)}`;
      throw attributed(upstreamFailure(response.status, message), key);
    }

    // Proactive rate-limit header capture — the main source of accurate
    // quota data for the monitoring UI. A 200 with x-ratelimit-remaining: 3
    // is more useful than waiting for the eventual 429.
    const snapshot = parseRateLimitHeaders(response);
    await this.store.updateRateLimitSnapshot(key.id, snapshot);

    type Payload = {
      choices?: { message?: { content?: string; reasoning?: string }; finish_reason?: string | null }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      model?: string;
    };
    let payload: Payload;
    try {
      // The timeout above is still running while the body streams in. A body
      // cut off by it (or a malformed one) used to escape as a plain
      // TimeoutError/SyntaxError, which is not a GatewayError: rotation
      // rethrew it and the router answered a generic 500 instead of trying
      // the next key.
      payload = (await response.json()) as Payload;
    } catch (e) {
      throw attributed(new UpstreamUnavailable(`The provider's reply did not arrive whole: ${redact((e as Error).message, key)}`), key);
    }
    const choice = payload.choices?.[0];
    const msg = choice?.message;
    const content = msg?.content || msg?.reasoning;
    if (!content) {
      throw attributed(
        new BadModelOutput(
          `${payload.model ?? model} returned an empty message` +
            (payload.usage?.completion_tokens
              ? ` after ${payload.usage.completion_tokens} tokens — it likely spent the budget reasoning.`
              : "."),
        ),
        key,
      );
    }

    return {
      content,
      model: payload.model ?? model,
      finishReason: choice?.finish_reason ?? "stop",
      inputTokens: payload.usage?.prompt_tokens ?? null,
      outputTokens: payload.usage?.completion_tokens ?? null,
      keyId: key.id,
      keyMasked: key.masked,
      provider: key.provider,
      attempts: 1,
      keysTried: [],
      requestId,
      latencyMs: 0, // filled by the rotation loop
    };
  }

  /**
   * One completion, rotating keys until one answers or every quota is spent.
   *
   * Take the key at the front, use it, push it to the back. A 429 pushes that
   * key back too and the next one serves the same request — a 429 does not
   * consume quota, so there is nothing to bench and nothing to remember about
   * which keys are "spent". The queue sorts itself out.
   *
   * A reply that arrives but is unusable — an empty message, most often a
   * reasoning model that spent its whole budget thinking — also moves to the
   * next key. That is not really about the key: `openrouter/free` routes each
   * call to a different model, so the next key is the cheapest way to reach a
   * different model, and one bad responder in the pool should not fail a
   * request the pool as a whole can serve.
   *
   * Everything else the provider (or the network) can throw at a call also
   * rotates to the next key rather than aborting the whole request — a
   * network failure, a stale/revoked key (401/403), a model id an admin has
   * not fixed yet (404), an upstream 5xx. The one exception is `BadRequest`
   * (a 400): that means this gateway's own request was unacceptable, every
   * key would get the identical body and the identical rejection, and
   * rotating would just spend healthy keys to relearn what is already known.
   *
   * Unlike a 429 or an empty completion, this class of failure *is* evidence
   * the key (or its provider) is actually broken, so — 400 aside — it also
   * counts toward `Store.recordFailure`: enough of them in a row benches the
   * key, and normal rotation (below) then skips it. A provider-wide problem,
   * like a retired model id that 404s for every key on that provider, benches
   * every one of that provider's keys the same way with no separate "provider
   * health" mechanism needed — the per-key bench already covers it. Benching
   * is not allowed to wedge the queue shut, though: if every key is currently
   * benched, this still tries all of them, in the usual order, rather than
   * behaving as if none were configured. That is simpler than a second,
   * time-based path back into rotation (mirroring how a 429 resets at its own
   * reset time) and it self-heals the same way a real fix would — a call that
   * succeeds clears the bench, exactly like the admin console's manual
   * "un-bench" button.
   *
   * A manual pause — of a key, or of a whole provider — is a different kind
   * of exclusion and sits above all of this: it is an admin's explicit "stop
   * using this," not evidence of anything, and it does not self-heal or fall
   * back the way benching does. If every key is paused (or belongs to a
   * paused provider), this throws rather than quietly using one anyway —
   * unlike benching, overriding an admin's own instruction "for safety"
   * would be the wrong call.
   */

  /**
   * The rotation candidates for one call: every configured key (optionally
   * narrowed by `predicate`, e.g. embed()'s "must support embeddings"),
   * minus anything paused (by hand, or via its provider), preferring
   * "healthy" — unbenched AND not currently known to be rate limited — but
   * falling back to every usable key if none qualify, same shape as the old
   * bench-only fallback and for the same reason: this must never wedge the
   * queue shut just because every signal it has is bad. Shared by `chat()`,
   * `chatStream()`, and `embed()` so this rule is written, and tested,
   * exactly once.
   */
  private async usableKeys(
    predicate?: (k: ApiKeyRow) => boolean,
    noneMatch?: () => GatewayError,
    prefer?: string[],
  ): Promise<ApiKeyRow[]> {
    const [allKeys, pausedProviders] = await Promise.all([this.store.keys(), this.store.pausedProviders()]);
    if (noneMatch && allKeys.length === 0) {
      throw new NoKeysConfigured("No provider key is configured on the gateway. Add one at the admin page.");
    }
    const candidates = predicate ? allKeys.filter(predicate) : allKeys;
    if (candidates.length === 0) {
      if (noneMatch) throw noneMatch();
      throw new NoKeysConfigured(
        predicate
          ? "No key is configured for a provider with an embeddings endpoint (e.g. Mistral). Add one at the admin page."
          : "No provider key is configured on the gateway. Add one at the admin page.",
      );
    }
    const usable = candidates.filter((k) => !k.paused_at && !pausedProviders.has(k.provider));
    if (usable.length === 0) {
      throw new NoKeysConfigured(
        predicate
          ? "Every embeddings-capable key is paused, or belongs to a paused provider. Resume at least one from the console."
          : "Every key is paused, or belongs to a paused provider. Resume at least one from the console.",
      );
    }
    const now = Date.now();
    const cap = Math.max(1, this.config.maxKeyAttempts ?? DEFAULT_MAX_KEY_ATTEMPTS);
    let healthy = usable.filter((k) => !k.benched_at && (!k.rate_limited_until || Date.parse(k.rate_limited_until) <= now));
    if (prefer?.length) {
      // Caller's provider preference first (in its order), the rest keep rotation order.
      const rank = (k: ApiKeyRow) => { const i = prefer.indexOf(k.provider); return i < 0 ? prefer.length : i; };
      healthy = healthy.map((k, i) => ({ k, i })).sort((a, b) => rank(a.k) - rank(b.k) || a.i - b.i).map((x) => x.k);
    }
    const benched = usable
      .filter((k) => k.benched_at !== null)
      .sort((a, b) => Date.parse(a.benched_at!) - Date.parse(b.benched_at!));
    const cooldownMs = 5 * 60_000;
    const probeCandidate = benched.find((k) => now - Date.parse(k.benched_at!) >= cooldownMs);
    if (healthy.length > 0) return probeCandidate ? [...healthy.slice(0, cap - 1), probeCandidate] : healthy.slice(0, cap);

    // Nothing healthy. Trying every key anyway turned one request into a
    // dozen upstream calls that each burned quota or hit a dead key, so:
    // fail fast, spending at most one attempt.
    //  1. Keys whose known reset is inside the wait cap — waitForEarliestReset
    //     holds off until then, so these are worth trying.
    //  2. Else the oldest benched key past its cooldown, as a single probe.
    //  3. Else, if any key is merely rate limited until later, a 429 now,
    //     carrying the soonest reset — no upstream call at all.
    //  4. Else every key is freshly benched: still try the oldest one, so the
    //     queue never wedges shut (a success clears its bench).
    const waitCap = this.config.maxRateLimitWaitMs ?? 3000;
    const limited = usable
      .filter((k) => !k.benched_at && k.rate_limited_until && Date.parse(k.rate_limited_until) > now)
      .sort((a, b) => Date.parse(a.rate_limited_until!) - Date.parse(b.rate_limited_until!));
    const soon = limited.filter((k) => Date.parse(k.rate_limited_until!) - now <= waitCap);
    if (soon.length > 0) return soon.slice(0, cap);
    if (probeCandidate) return [probeCandidate];
    if (limited.length > 0) {
      const resetAt = limited[0]!.rate_limited_until!;
      throw new RateLimited(`Every key is rate limited or benched. The soonest key frees up at ${resetAt}.`, resetAt);
    }
    return benched.slice(0, 1);
  }

  /**
   * What one failed attempt does to the key it was made on — shared by
   * `chat()`, `chatStream()` and `embed()` so the rule lives in one place.
   * Returns normally when rotation should move on to the next key; throws
   * when the request should end now (a 400, or something that is not a
   * provider failure at all).
   *
   * - 429: the key sits out until its reset. Never counts toward benching.
   * - 5xx / timeout (`UpstreamUnavailable`): the key sits out a short
   *   cooldown. Never counts toward benching — it says nothing about the key.
   * - empty reply (`BadModelOutput`): just rotate; the next key is the
   *   cheapest route to a different model.
   * - 401/403 (`KeyRejected`) and anything else: a real failure. Counts
   *   toward benching, and repeated auth rejections pause the key outright.
   */
  private async onKeyFailure(key: ApiKeyRow, e: unknown, failures: GatewayError[], tried: string[], requestId: string): Promise<void> {
    if (e instanceof BadRequest) {
      e.keysTried = tried;
      e.requestId = requestId;
      throw e;
    }
    if (!(e instanceof GatewayError)) throw e;
    failures.push(e);
    if (e instanceof RateLimited) {
      await this.store.pushToBack(key.id, true, e.resetAt);
      return;
    }
    if (e instanceof UpstreamUnavailable) {
      // Cooled down, so the key is hit — counted as a failure for headroom.
      await this.store.pushToBack(key.id, false, new Date(Date.now() + TRANSIENT_COOLDOWN_MS).toISOString(), true);
      return;
    }
    // A bad model reply is the model's fault, not the key's: it served the call.
    await this.store.pushToBack(key.id, false, null, !(e instanceof BadModelOutput));
    if (e instanceof BadModelOutput) return;
    await this.store.recordFailure(key.id, e.message, e instanceof KeyRejected ? AUTH_PAUSE_THRESHOLD : null);
  }

  /**
   * When `usableKeys()` had to fall all the way back because every
   * candidate is currently known to be rate limited, waiting out the
   * soonest reset beats wasting a request finding that out again — as long
   * as it isn't far off. A non-empty "healthy" tier from `usableKeys()`
   * means at least one key has no known `rate_limited_until`, so `resets`
   * below naturally comes up short of `keys.length` and this is a no-op;
   * only the true "all of them are limited, and we know until when" case
   * reaches the actual wait.
   */
  private async waitForEarliestReset(keys: ApiKeyRow[]): Promise<void> {
    const now = Date.now();
    const resets = keys
      .map((k) => (k.rate_limited_until ? Date.parse(k.rate_limited_until) : null))
      .filter((t): t is number => t !== null && t > now);
    if (resets.length !== keys.length) return;
    const wait = Math.min(...resets) - now;
    const cap = this.config.maxRateLimitWaitMs ?? 3000;
    if (wait > 0 && wait <= cap) await sleep(wait);
  }

  /**
   * The model a key would be asked for on this call. Without a route
   * profile that is the old rule — the caller's `model` on an OpenRouter
   * key, else the provider's effective default. With one, each of those is
   * used only if it clears the profile's bar, then the provider's
   * registered fallback; null when nothing on that provider does, and the
   * key sits this call out. On OpenRouter only `:free` ids are ever chosen
   * under a profile, so a route can never reach a paid model.
   */
  private pickModel(
    key: ApiKeyRow,
    overrides: Record<string, string>,
    requested: string | undefined,
    profile: RouteProfile | null,
  ): string | null {
    const fromCaller = key.provider === "openrouter" && requested ? requested : undefined;
    if (!profile) return fromCaller ?? this.modelFor(key.provider, overrides);
    const ok = (m: string | undefined): m is string =>
      !!m && meetsProfile(m, profile) && (key.provider !== "openrouter" || m.endsWith(":free"));
    const candidates = [fromCaller, this.modelFor(key.provider, overrides), PROFILE_FALLBACK_MODEL[key.provider]];
    return candidates.find(ok) ?? null;
  }

  /**
   * The keys a call may use, each with the model it would be asked for.
   * Under a route profile, keys with no capable model are left out before
   * the attempt cap applies, and keys whose model is in `avoid` (it already
   * failed this request) go to the back so a retry lands on another model.
   */
  private async plan(
    opts: { model?: string; route?: string; avoidModels?: Set<string>; providers?: string[]; vision?: boolean },
  ): Promise<{ key: ApiKeyRow; model: string }[]> {
    const profile = routeProfile(opts.route);
    const overrides = await this.store.modelOverrides();
    const canSee = (k: ApiKeyRow) => !opts.vision || !!providerOf(k.provider).vision;
    const keys = opts.vision
      ? await this.usableKeys(
          (k) => canSee(k) && (!profile || this.pickModel(k, overrides, opts.model, profile) !== null),
          () => new NoVisionModel("This request contains images or files, but no configured key belongs to a vision-capable provider (OpenRouter or Gemini). Add one at the admin page."),
          opts.providers,
        )
      : profile
      ? await this.usableKeys(
          (k) => this.pickModel(k, overrides, opts.model, profile) !== null,
          () =>
            new NoCapableModel(
              `No configured key can reach a model that meets the "${opts.route}" route's bar. Add a key for a provider with a capable free model (see GET /v1/routes).`,
            ),
          opts.providers,
        )
      : await this.usableKeys(undefined, undefined, opts.providers);
    await this.waitForEarliestReset(keys);
    const planned = keys.map((key) => ({ key, model: this.pickModel(key, overrides, opts.model, profile)! }));
    const avoid = opts.avoidModels;
    if (!avoid?.size) return planned;
    const fresh = planned.filter((p) => !avoid.has(normaliseModelId(p.model)));
    const stale = planned.filter((p) => avoid.has(normaliseModelId(p.model)));
    return [...fresh, ...stale];
  }

  async chat(
    messages: Message[],
    opts: {
      model?: string;
      maxTokens?: number;
      jsonObject?: boolean;
      requestId?: string;
      /** A route profile name (see `ROUTE_PROFILES`); absent means the whole pool. */
      route?: string;
      /** Normalised model ids already tried and found wanting on this request — tried last. */
      avoidModels?: Set<string>;
    } = {},
  ): Promise<Completion> {
    const requestId = opts.requestId ?? generateRequestId();
    const startMs = Date.now();
    const profile = routeProfile(opts.route);
    const planned = await this.plan({ ...opts, vision: hasMedia(messages) });
    const tried: string[] = [];
    const failures: GatewayError[] = [];

    for (const { key, model } of planned) {
      tried.push(key.masked);
      try {
        const completion = await this.post(messages, key, model, opts.maxTokens, !!opts.jsonObject, requestId);
        // A meta-router (or a provider aliasing a name) can serve something
        // other than what was asked for. If what actually answered is known
        // to fall below the bar, the reply does not count — rotate on.
        if (profile && capabilityOf(completion.model) && !meetsProfile(completion.model, profile)) {
          throw attributed(
            new BadModelOutput(`${completion.model} answered, which is below the "${opts.route}" route's bar.`),
            key,
          );
        }
        await this.store.pushToBack(key.id, false);
        await this.store.clearFailures(key.id);
        completion.keysTried = tried;
        completion.requestId = requestId;
        completion.latencyMs = Date.now() - startMs;
        return completion;
      } catch (e) {
        await this.onKeyFailure(key, e, failures, tried, requestId);
      }
    }

    throw giveUp(failures, tried, requestId, "Every configured key was rejected.");
  }

  /**
   * Same rotation as `chat()`, but the reply is handed back as it arrives
   * instead of once it's complete.
   *
   * Key rotation only ever happens *before* a key commits — a network
   * failure, a 429, a non-2xx status, exactly the same cases `chat()`
   * rotates past. The moment a key's response comes back `ok`, bytes start
   * flowing toward the caller and there is no way back: switching keys after
   * that would mean either abandoning what the caller already received or
   * silently duplicating it. So unlike `chat()`, there is no equivalent of
   * `BadModelOutput` here — an empty stream can only be noticed after the
   * (empty) stream has already reached the caller, which `streamCompletion`
   * below surfaces as a failed `outcome` for the usage ledger, not a retry.
   */
  /** Runs a bookkeeping write off the critical path when a `defer` hook exists, inline otherwise. */
  private async bg(p: Promise<unknown>): Promise<void> {
    if (this.config.defer) this.config.defer(p.catch(() => {}));
    else await p;
  }

  /** The ordered models to try on this key: caller's ladder (free-only on OpenRouter), skipping cached-unavailable, default last. */
  private ladderFor(provider: string, planned: string, models?: Record<string, string[]>): string[] {
    const wanted = (models?.[provider] ?? []).filter(
      (m) => typeof m === "string" && m && (provider !== "openrouter" || m.endsWith(":free") || m === "openrouter/free"),
    );
    const out: string[] = [];
    for (const m of [...wanted, planned]) if (!out.includes(m) && !isModelUnavailable(provider, m)) out.push(m);
    return out.length ? out : [planned];
  }

  /**
   * One upstream attempt of one model on one key. Resolves with a response
   * whose headers already arrived 2xx; otherwise throws a classified error.
   */
  private async openModel(
    key: ApiKeyRow,
    model: string,
    messages: Message[],
    opts: { jsonObject?: boolean; maxTokens?: number; temperature?: number; firstByteMs?: number; reasoningEffort?: string },
    native: boolean,
    effort: string | undefined,
  ): Promise<Response> {
    let url: string;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;
    if (native) {
      const nb = nativeGeminiBody(messages, opts, effort);
      if (!nb) throw attributed(new BadRequest("Message parts cannot be sent to the native Gemini API."), key);
      const base = this.config.geminiNativeUrl ?? "https://generativelanguage.googleapis.com/v1beta";
      url = `${base}/models/${model}:streamGenerateContent?alt=sse`;
      headers = { "x-goog-api-key": resolveKey(key.provider, key.key).token, "Content-Type": "application/json" };
      body = nb;
    } else {
      url = this.urlFor(key);
      headers = this.headers(key);
      body = { model, messages: messagesFor(messages, key.provider), stream: true, stream_options: { include_usage: true } };
      if (opts.jsonObject) body.response_format = { type: "json_object" };
      if (opts.maxTokens) body.max_tokens = opts.maxTokens;
      if (opts.temperature !== undefined) body.temperature = opts.temperature;
      if (effort && acceptsReasoningEffort(key.provider, model)) body.reasoning_effort = effort;
    }

    const ac = new AbortController();
    const overall = this.config.timeoutMs ?? 30_000;
    let timer = setTimeout(() => ac.abort(), opts.firstByteMs ?? overall);
    let response: Response;
    try {
      response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ac.signal });
      clearTimeout(timer);
      // Headers are in: from here the whole stream gets the long budget.
      timer = setTimeout(() => ac.abort(), Math.max(overall, 90_000));
    } catch (e) {
      clearTimeout(timer);
      throw attributed(new UpstreamUnavailable(`Could not reach the upstream provider: ${redact((e as Error).message, key)}`), key);
    }

    if (response.status === 429) {
      const raw = redact(await providerMessage(response.clone()), key);
      const { message, resetAt } = await rateLimitDetails(response);
      this.bg(this.store.updateRateLimitSnapshot(key.id, parseRateLimitHeaders(response)));
      const scoped = /model/i.test(raw);
      throw attributed(scoped ? new ModelRateLimited(`${message} (${raw})`, resetAt) : new RateLimited(message, resetAt), key);
    }
    if (!response.ok || !response.body) {
      if (response.ok) throw attributed(new GatewayError("The provider accepted the request but sent no stream body."), key);
      const raw = redact(await providerMessage(response), key);
      const message = `The provider returned ${response.status}: ${raw}`;
      if (response.status === 400 && effort && THINKING_RE.test(raw)) {
        throw attributed(new ThinkingRejected(message), key);
      }
      if (response.status === 404 || ((response.status === 400 || response.status === 403) && MODEL_MISSING_RE.test(raw))) {
        throw attributed(new ModelUnavailable(message), key);
      }
      throw attributed(upstreamFailure(response.status, message), key);
    }
    return response;
  }

  async chatStream(
    messages: Message[],
    opts: {
      model?: string; maxTokens?: number; jsonObject?: boolean; requestId?: string; route?: string;
      /** "delta" reshapes into the simple `{delta}` / `{done}` SSE of POST /v1/chat/stream. */
      format?: "openai" | "delta";
      temperature?: number;
      /** Ordered provider-id preference; unknown ids are ignored. */
      providers?: string[];
      /** Give up on a key if its response headers take longer than this. */
      firstByteMs?: number;
      /** Per-provider ordered model ladder. */
      models?: Record<string, string[]>;
      /** Ground with Google Search (Gemini keys only). */
      search?: boolean;
      reasoningEffort?: "low" | "medium" | "high";
    } = {},
  ): Promise<StreamCompletion> {
    const requestId = opts.requestId ?? generateRequestId();
    const providers = opts.search ? ["gemini", ...(opts.providers ?? []).filter((p) => p !== "gemini")] : opts.providers;
    const planned = await this.plan({ ...opts, providers, vision: hasMedia(messages) });
    const tried: string[] = [];
    const failures: GatewayError[] = [];

    for (const { key, model: plannedModel } of planned) {
      tried.push(key.masked);
      const ladder = this.ladderFor(key.provider, plannedModel, opts.models);
      try {
        let opened: { response: Response; model: string; searched: boolean } | null = null;
        let lastErr: unknown = null;
        let lastUnavailable: ModelUnavailable | null = null;
        for (let i = 0; i < ladder.length && !opened; i++) {
          const model = ladder[i]!;
          const wantNative = !!opts.search && key.provider === "gemini" && opts.format === "delta";
          const attempt = async (native: boolean): Promise<Response> => {
            try {
              return await this.openModel(key, model, messages, opts, native, opts.reasoningEffort);
            } catch (e) {
              if (e instanceof ThinkingRejected) return this.openModel(key, model, messages, opts, native, undefined);
              throw e;
            }
          };
          try {
            let response: Response;
            let searched = false;
            if (wantNative) {
              try {
                response = await attempt(true);
                searched = true;
              } catch (e) {
                // Grounding is a bonus: quota / permission / unsupported must never fail the turn.
                const st = e instanceof GatewayError ? e : null;
                if (!(st instanceof RateLimited || st instanceof KeyRejected || st instanceof BadRequest || st instanceof ModelUnavailable)) throw e;
                response = await attempt(false);
              }
            } else {
              response = await attempt(false);
            }
            opened = { response, model, searched };
          } catch (e) {
            if (e instanceof ModelUnavailable) {
              markModelUnavailable(key.provider, model);
              lastUnavailable = e;
              continue;
            }
            if (e instanceof ModelRateLimited && i < ladder.length - 1) { lastErr = e; continue; }
            throw e;
          }
        }
        if (!opened) {
          if (lastErr) throw lastErr;
          // Every model was missing: that says nothing about the key, so no cooldown.
          if (lastUnavailable) failures.push(lastUnavailable);
          continue;
        }

        const { response, model, searched } = opened;
        this.bg(this.store.updateRateLimitSnapshot(key.id, parseRateLimitHeaders(response)));
        this.bg(
          (async () => {
            await this.store.pushToBack(key.id, false);
            await this.store.clearFailures(key.id);
          })(),
        );
        const native = searched;
        const { body: outBody, outcome } =
          opts.format === "delta"
            ? deltaStream(response.body!, model, key.provider, { gemini: native, search: opts.search ? searched : undefined })
            : streamCompletion(response.body!, model, key.masked, tried);
        return { body: outBody, keyId: key.id, keyMasked: key.masked, provider: key.provider, keysTried: tried, requestId, outcome };
      } catch (e) {
        if (this.config.defer && e instanceof GatewayError && !(e instanceof BadRequest)) {
          this.bg(this.onKeyFailure(key, e, failures, tried, requestId));
        } else {
          await this.onKeyFailure(key, e, failures, tried, requestId);
        }
      }
    }

    throw giveUp(failures, tried, requestId, "Every configured key was rejected.");
  }

  private async postEmbeddings(input: string[], key: ApiKeyRow, model: string): Promise<EmbeddingResult> {
    const endpoint = providerOf(key.provider).embeddings;
    if (!endpoint) {
      // Should not happen — embed() only ever selects from keys whose
      // provider has this — but a thrown GatewayError here still rotates to
      // the next key exactly like any other hard failure would.
      throw attributed(new GatewayError(`${providerOf(key.provider).label} has no embeddings endpoint.`), key);
    }
    const url = this.config.embeddingsUrl ?? resolveKey(key.provider, key.key).fill(endpoint.url);

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: this.headers(key),
        body: JSON.stringify({ model, input }),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
      });
    } catch (e) {
      throw attributed(new UpstreamUnavailable(`Could not reach the upstream provider: ${redact((e as Error).message, key)}`), key);
    }

    if (response.status === 429) {
      const { message, resetAt } = await rateLimitDetails(response);
      const rlSnapshot = parseRateLimitHeaders(response);
      await this.store.updateRateLimitSnapshot(key.id, rlSnapshot);
      throw attributed(new RateLimited(message, resetAt), key);
    }
    if (!response.ok) {
      const message = `The provider returned ${response.status}: ${redact(await providerMessage(response), key)}`;
      throw attributed(upstreamFailure(response.status, message), key);
    }

    // Proactive rate-limit snapshot.
    const embSnapshot = parseRateLimitHeaders(response);
    await this.store.updateRateLimitSnapshot(key.id, embSnapshot);

    const payload = (await response.json()) as {
      data?: { embedding?: number[]; index?: number }[];
      usage?: { prompt_tokens?: number; total_tokens?: number };
      model?: string;
    };
    const rows = payload.data;
    if (!Array.isArray(rows) || rows.length === 0) {
      throw attributed(new BadModelOutput(`${payload.model ?? model} returned no embeddings.`), key);
    }

    return {
      embeddings: rows.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((r) => r.embedding ?? []),
      model: payload.model ?? model,
      inputTokens: payload.usage?.prompt_tokens ?? payload.usage?.total_tokens ?? null,
      keyId: key.id,
      keyMasked: key.masked,
      provider: key.provider,
      keysTried: [],
      requestId: "",
      latencyMs: 0,
    };
  }

  /**
   * Embeddings for a batch of strings, rotating only across keys whose
   * provider exposes an embeddings endpoint (see `ProviderDef.embeddings`) —
   * most of the registry is chat-only. Mirrors `chat()`'s pause/bench and
   * 429/hard-failure handling; there is no per-call model swap the way the
   * free chat pool has, since an embeddings endpoint always serves the one
   * model it was asked for.
   */
  async embed(input: string[], opts: { model?: string; requestId?: string } = {}): Promise<EmbeddingResult> {
    const requestId = opts.requestId ?? generateRequestId();
    const startMs = Date.now();
    const keys = await this.usableKeys((k) => Boolean(providerOf(k.provider).embeddings));
    await this.waitForEarliestReset(keys);
    const tried: string[] = [];
    const failures: GatewayError[] = [];

    for (const key of keys) {
      tried.push(key.masked);
      try {
        const model = opts.model ?? providerOf(key.provider).embeddings!.model;
        const result = await this.postEmbeddings(input, key, model);
        await this.store.pushToBack(key.id, false);
        await this.store.clearFailures(key.id);
        result.keysTried = tried;
        result.requestId = requestId;
        result.latencyMs = Date.now() - startMs;
        return result;
      } catch (e) {
        await this.onKeyFailure(key, e, failures, tried, requestId);
      }
    }

    throw giveUp(failures, tried, requestId, "Every embeddings-capable key was rejected.");
  }

  /**
   * A completion salvaged into a JSON object, retrying once on a bad reply.
   * Because the free pool routes to a different model per call, a retry often
   * lands on one that behaves, so a single bad responder should not fail it.
   */
  async json(
    messages: Message[],
    opts: { model?: string; maxTokens?: number; expectKey?: string; maxAttempts?: number; route?: string; requestId?: string } = {},
  ): Promise<{ data: Record<string, unknown>; completion: Completion }> {
    // A routed call is one a caller cannot afford to lose to one bad model,
    // so it gets one more try by default.
    const maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? (routeProfile(opts.route) ? 3 : 2), 4));
    let conversation = messages;
    let lastError: Error | null = null;
    let lastKeysTried: string[] = [];
    // Every model that answered unusably on this request; the next attempt
    // goes to a different one first.
    const avoidModels = new Set<string>();

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const completion = await this.chat(conversation, { ...opts, jsonObject: true, avoidModels });
      lastKeysTried = completion.keysTried;
      let data: Record<string, unknown>;
      try {
        data = extractJson(completion.content, opts.expectKey);
      } catch (e) {
        if (!(e instanceof SalvageError)) throw e;
        lastError = e;
        avoidModels.add(normaliseModelId(completion.model));
        conversation = [
          ...messages,
          { role: "assistant", content: completion.content.slice(0, 1000) },
          { role: "user", content: RETRY_INSTRUCTION },
        ];
        continue;
      }
      // `{}` parses, but it is not an answer — a caller that asked for an
      // object wants something in it.
      if (Object.keys(data).length === 0) {
        lastError = new Error(`${completion.model} returned an empty JSON object.`);
        avoidModels.add(normaliseModelId(completion.model));
        conversation = [
          ...messages,
          { role: "assistant", content: "{}" },
          { role: "user", content: EMPTY_OBJECT_INSTRUCTION },
        ];
        continue;
      }
      completion.attempts = attempt;
      return { data, completion };
    }

    // Not attributed to a single key — every salvage round itself used
    // (and recorded against) whichever key(s) it needed; this is the
    // outer, salvage-level failure. The last round's keysTried is still the
    // most honest answer for the usage ledger's own attempt count.
    const badOutput = new BadModelOutput(
      `The model would not return usable JSON after ${maxAttempts} attempts: ${lastError?.message}`,
    );
    badOutput.keysTried = lastKeysTried;
    throw badOutput;
  }

  /**
   * Asks the provider whether one specific key works, with the smallest call it
   * will accept — one word, one token back.
   *
   * Deliberately outside the rotation: it names the key, does not fall through
   * to the next one, and does not move anything in the queue. A typo should be
   * caught the moment it is pasted, not a week later when every caller has been
   * quietly falling back to whichever key still answers.
   *
   * A 429 is a pass, not a failure — the provider only rate limits a key it
   * recognises, so the key is good and merely spent.
   *
   * Null when there is no key with that id.
   */
  async probe(id: number): Promise<ProbeResult | null> {
    const key = (await this.store.keys()).find((k) => k.id === id);
    if (!key) return null;

    let response: Response;
    try {
      response = await fetch(this.urlFor(key), {
        method: "POST",
        headers: this.headers(key),
        body: JSON.stringify({
          model: this.modelFor(key.provider, await this.store.modelOverrides()),
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(Math.min(this.config.timeoutMs ?? 30_000, 15_000)),
      });
    } catch (e) {
      return {
        ok: false,
        status: "failed",
        key: key.masked,
        message: `Could not reach the provider: ${redact((e as Error).message, key)}`,
      };
    }

    if (response.status === 429) {
      const { resetAt } = await rateLimitDetails(response);
      return {
        ok: true,
        status: "rate_limited",
        key: key.masked,
        resetAt,
        message: resetAt
          ? `Valid, but its quota is spent until ${resetAt.slice(0, 16).replace("T", " ")} UTC.`
          : "Valid, but its quota is spent right now. Only a key the provider recognises gets a 429.",
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: "failed",
        key: key.masked,
        message: `The provider returned ${response.status}: ${redact(await providerMessage(response), key)}`,
      };
    }
    // Content is not read on purpose: a model that answers with nothing under a
    // one-token cap still proves the key authenticated.
    return { ok: true, status: "live", key: key.masked, message: "The provider accepted this key." };
  }

  /** Key queue health. Masked values only — nothing here can make a call. */
  async queueView(): Promise<Record<string, unknown>> {
    const keys = await this.store.publicKeys();
    const pausedProviders = await this.store.pausedProviders();
    const now = Date.now();
    // Mirrors usableKeys()'s own filter: a paused key or a paused provider
    // is never "next" — not even as a last resort — and only within what is
    // left does a healthy (unbenched, not currently known-rate-limited) key
    // win out over one rotation would otherwise have to fall back to.
    const usable = keys.filter((k) => !k.paused && !pausedProviders.has(k.provider));
    const healthy = usable.filter((k) => !k.benched && (!k.rateLimitedUntil || Date.parse(k.rateLimitedUntil) <= now));
    const nextPool = healthy.length > 0 ? healthy : usable;
    const nextId = nextPool[0]?.id;
    const benchedCount = keys.filter((k) => k.benched).length;
    const pausedCount = keys.length - usable.length;
    return {
      configured: keys.length,
      queue: keys.map((k) => ({
        ...k,
        next: k.id === nextId,
        providerPaused: pausedProviders.has(k.provider),
      })),
      note: keys.length
        ? `${keys.length} key${keys.length === 1 ? "" : "s"} in rotation` +
          (benchedCount ? `, ${benchedCount} benched after repeated failures` : "") +
          (pausedCount ? `, ${pausedCount} paused` : "") +
          `. Each call takes the key at the front and sends it to the back, so the free tier's ` +
          "daily cap multiplies instead of being spent down on one key."
        : "No keys configured — every call will fail with 503 until one is added.",
    };
  }

  /**
   * Observed limit signals, per key and per provider — never a guessed quota.
   * Providers don't reliably expose what their free tier actually allows, so
   * this only ever reports what already happened: calls in the last 24h,
   * whether a key was rate-limited inside that same window, and — where a
   * provider's 429 said when — whether rotation is *currently* skipping it
   * (see `Gateway.usableKeys`). For the admin console's "Limits & health" card.
   */
  async limitsView(): Promise<{
    keys: {
      id: number; masked: string; label: string; provider: string;
      benched: boolean; paused: boolean; providerPaused: boolean;
      lastRateLimitedAt: string | null; rateLimitedRecently: boolean;
      rateLimitedUntil: string | null; currentlyLimited: boolean; callsLast24h: number;
    }[];
    byProvider: {
      provider: string; label: string; keys: number; callsLast24h: number;
      rateLimitedRecently: number; currentlyLimited: number; benched: number; paused: number;
    }[];
  }> {
    const keys = await this.store.publicKeys();
    const pausedProviders = await this.store.pausedProviders();
    const window = await this.store.usageWindow(24);
    const cutoff = Date.now() - 24 * 3_600_000;
    const now = Date.now();

    const rows = keys.map((k) => ({
      id: k.id,
      masked: k.masked,
      label: k.label,
      provider: k.provider,
      benched: k.benched,
      paused: k.paused,
      providerPaused: pausedProviders.has(k.provider),
      lastRateLimitedAt: k.lastRateLimitedAt,
      rateLimitedRecently: k.lastRateLimitedAt !== null && Date.parse(k.lastRateLimitedAt) >= cutoff,
      rateLimitedUntil: k.rateLimitedUntil,
      currentlyLimited: k.rateLimitedUntil !== null && Date.parse(k.rateLimitedUntil) > now,
      callsLast24h: window.byKey[k.id] ?? 0,
      // Observed rate-limit snapshot from response headers — null fields
      // mean the provider has not reported them, which the UI shows honestly.
      rateLimitLimit: k.rateLimitLimit,
      rateLimitRemaining: k.rateLimitRemaining,
      rateLimitReset: k.rateLimitReset,
      rateLimitObservedAt: k.rateLimitObservedAt,
    }));

    const byProviderId = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = byProviderId.get(row.provider) ?? [];
      list.push(row);
      byProviderId.set(row.provider, list);
    }
    const byProvider = [...byProviderId.entries()].map(([id, providerRows]) => ({
      provider: id,
      label: providerOf(id).label,
      keys: providerRows.length,
      callsLast24h: providerRows.reduce((sum, r) => sum + r.callsLast24h, 0),
      rateLimitedRecently: providerRows.filter((r) => r.rateLimitedRecently).length,
      currentlyLimited: providerRows.filter((r) => r.currentlyLimited).length,
      benched: providerRows.filter((r) => r.benched).length,
      paused: providerRows.filter((r) => r.paused || r.providerPaused).length,
    }));

    return { keys: rows, byProvider };
  }

  /**
   * Can a call succeed right now? For callers (not just the admin) that want to
   * check before spending a request, or to know when to come back.
   *
   * A key is "available" when it isn't paused (itself or via its provider),
   * isn't benched, and isn't inside a reset window a provider's 429 reported —
   * the same "healthy" rule `usableKeys()` uses for rotation. Nothing here is a
   * guessed quota: `remaining` is only what a provider's own rate-limit headers
   * last said, and null when it never said. No key values, masked or not.
   */
  async availabilityView(): Promise<{
    available: boolean;
    keys: { total: number; usable: number; available: number; rateLimited: number; benched: number; paused: number };
    nextResetAt: string | null;
    providers: {
      provider: string; label: string; available: boolean;
      keys: number; availableKeys: number; rateLimited: number; benched: number; paused: number;
      nextResetAt: string | null; remaining: number | null;
    }[];
    checkedAt: string;
  }> {
    const keys = await this.store.publicKeys();
    const pausedProviders = await this.store.pausedProviders();
    const now = Date.now();
    const state = keys.map((k) => {
      const paused = k.paused || pausedProviders.has(k.provider);
      const limitedUntil = k.rateLimitedUntil && Date.parse(k.rateLimitedUntil) > now ? k.rateLimitedUntil : null;
      return { k, paused, limitedUntil, available: !paused && !k.benched && !limitedUntil };
    });
    const earliest = (list: typeof state) => {
      const times = list.map((s) => s.limitedUntil).filter((t): t is string => !!t).sort();
      return times[0] ?? null;
    };
    const usable = state.filter((s) => !s.paused);
    const availableCount = state.filter((s) => s.available).length;

    const byProvider = new Map<string, typeof state>();
    for (const s of state) byProvider.set(s.k.provider, [...(byProvider.get(s.k.provider) ?? []), s]);

    return {
      available: availableCount > 0,
      keys: {
        total: state.length,
        usable: usable.length,
        available: availableCount,
        rateLimited: state.filter((s) => s.limitedUntil && !s.paused).length,
        benched: state.filter((s) => s.k.benched && !s.paused).length,
        paused: state.filter((s) => s.paused).length,
      },
      // Only meaningful when nothing is available: the soonest a limited key comes back.
      nextResetAt: availableCount > 0 ? null : earliest(usable),
      providers: [...byProvider.entries()].map(([id, list]) => {
        const reported = list.map((s) => s.k.rateLimitRemaining).filter((n): n is number => typeof n === "number");
        const avail = list.filter((s) => s.available).length;
        return {
          provider: id,
          label: providerOf(id).label,
          available: avail > 0,
          keys: list.length,
          availableKeys: avail,
          rateLimited: list.filter((s) => s.limitedUntil && !s.paused).length,
          benched: list.filter((s) => s.k.benched && !s.paused).length,
          paused: list.filter((s) => s.paused).length,
          nextResetAt: avail > 0 ? null : earliest(list.filter((s) => !s.paused)),
          remaining: reported.length ? reported.reduce((a, b) => a + b, 0) : null,
        };
      }),
      checkedAt: new Date(now).toISOString(),
    };
  }

  /**
   * How many requests the gateway can take before a key is hit (a 429 or a
   * real failure). Built only from runs that already happened — a "run" is
   * the calls one key served between two hits (see Store.pushToBack) — so
   * nothing here is a guessed provider quota.
   *
   * Per key, the expected run comes from that key's own runs, or its
   * provider's when the key has none yet. `pool.now` is what the currently
   * available keys have left: each key's expected run minus what it has
   * already served since its last hit. `pool.perCycle` is the whole pool's
   * run, ignoring where each key is now. Both come as low (min), typical
   * (median) and high (max).
   */
  async headroomView(hours = 24): Promise<{
    windowHours: number;
    runs: RunStats | null;
    byKind: { rateLimited: RunStats | null; failure: RunStats | null };
    byProvider: { provider: string; label: string; keys: number; runs: RunStats | null }[];
    keys: {
      id: number; masked: string; provider: string; available: boolean; callsSinceHit: number;
      runs: RunStats | null; basis: "key" | "provider" | "none";
      left: { low: number; typical: number; high: number } | null;
    }[];
    pool: {
      availableKeys: number; estimatedKeys: number; unknownKeys: number;
      now: { low: number; typical: number; high: number } | null;
      perCycle: { low: number; typical: number; high: number } | null;
    };
  }> {
    const keys = await this.store.publicKeys();
    const pausedProviders = await this.store.pausedProviders();
    const runs = await this.store.headroomRuns(hours);
    const now = Date.now();

    const runsByKey = new Map<number, number[]>();
    const runsByProvider = new Map<string, number[]>();
    for (const r of runs) {
      runsByKey.set(r.keyId, [...(runsByKey.get(r.keyId) ?? []), r.run]);
      runsByProvider.set(r.provider, [...(runsByProvider.get(r.provider) ?? []), r.run]);
    }
    const providerStats = new Map([...runsByProvider].map(([p, v]) => [p, runStats(v)]));

    const keyRows = keys.map((k) => {
      const paused = k.paused || pausedProviders.has(k.provider);
      const limited = k.rateLimitedUntil !== null && Date.parse(k.rateLimitedUntil) > now;
      const own = runStats(runsByKey.get(k.id) ?? []);
      const basis: "key" | "provider" | "none" = own ? "key" : providerStats.get(k.provider) ? "provider" : "none";
      const est = own ?? providerStats.get(k.provider) ?? null;
      const left = est
        ? {
            low: Math.max(est.min - k.callsSinceHit, 0),
            typical: Math.max(Math.round(est.median) - k.callsSinceHit, 0),
            high: Math.max(est.max - k.callsSinceHit, 0),
          }
        : null;
      return {
        id: k.id, masked: k.masked, provider: k.provider,
        available: !paused && !k.benched && !limited,
        usable: !paused,
        callsSinceHit: k.callsSinceHit,
        runs: own, basis, left, est,
      };
    });

    const sum = (list: typeof keyRows, pick: (r: (typeof keyRows)[number]) => { low: number; typical: number; high: number }) =>
      list.length
        ? list.reduce((acc, r) => {
            const v = pick(r);
            return { low: acc.low + v.low, typical: acc.typical + v.typical, high: acc.high + v.high };
          }, { low: 0, typical: 0, high: 0 })
        : null;
    const available = keyRows.filter((r) => r.available);
    const availableKnown = available.filter((r) => r.left);
    const usableKnown = keyRows.filter((r) => r.usable && r.est);

    const byProviderKeys = new Map<string, number>();
    for (const k of keys) byProviderKeys.set(k.provider, (byProviderKeys.get(k.provider) ?? 0) + 1);
    const providerIdsSeen = new Set([...byProviderKeys.keys(), ...runsByProvider.keys()]);

    return {
      windowHours: hours,
      runs: runStats(runs.map((r) => r.run)),
      byKind: {
        rateLimited: runStats(runs.filter((r) => r.kind === "rate_limited").map((r) => r.run)),
        failure: runStats(runs.filter((r) => r.kind === "failure").map((r) => r.run)),
      },
      byProvider: [...providerIdsSeen].map((id) => ({
        provider: id,
        label: providerOf(id).label,
        keys: byProviderKeys.get(id) ?? 0,
        runs: providerStats.get(id) ?? null,
      })).sort((a, b) => (b.runs?.count ?? 0) - (a.runs?.count ?? 0)),
      keys: keyRows.map(({ usable: _u, est: _e, ...r }) => r),
      pool: {
        availableKeys: available.length,
        estimatedKeys: availableKnown.length,
        unknownKeys: available.length - availableKnown.length,
        now: sum(availableKnown, (r) => r.left!),
        perCycle: sum(usableKnown, (r) => ({ low: r.est!.min, typical: Math.round(r.est!.median), high: r.est!.max })),
      },
    };
  }

  /**
   * Every provider's model, and where it comes from — for the admin console's
   * "default models" card. `effective` is exactly what `modelFor` would pick.
   */
  async modelSettings(): Promise<
    { provider: string; label: string; registryDefault: string; override: string | null; effective: string }[]
  > {
    const overrides = await this.store.modelOverrides();
    return providerIds().map((id) => {
      const def = providerOf(id);
      return {
        provider: id,
        label: def.label,
        registryDefault: def.defaultModel,
        override: overrides[id] ?? null,
        effective: this.modelFor(id, overrides),
      };
    });
  }

  /** Empty `model` clears the override, reverting to the registry (or env) default. False for an unknown provider. */
  async setModel(provider: string, model: string): Promise<boolean> {
    if (!isKnownProvider(provider)) return false;
    await this.store.setModelOverride(provider, model.trim());
    return true;
  }
}

export interface RunStats {
  count: number; min: number; p10: number; p25: number; median: number;
  mean: number; p75: number; p90: number; p99: number; max: number; total: number;
}

/** Distribution of run lengths, with linearly interpolated percentiles. Null when there are none. */
export function runStats(values: number[]): RunStats | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const q = (p: number) => {
    const pos = (v.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return Math.round((v[lo]! + (v[hi]! - v[lo]!) * (pos - lo)) * 10) / 10;
  };
  const total = v.reduce((a, b) => a + b, 0);
  return {
    count: v.length, min: v[0]!, p10: q(0.1), p25: q(0.25), median: q(0.5),
    mean: Math.round((total / v.length) * 10) / 10, p75: q(0.75), p90: q(0.9), p99: q(0.99), max: v[v.length - 1]!, total,
  };
}

/**
 * The one rule, enforced on the way out: a key goes in and never comes back.
 * Anything quoting the provider passes through here, because the provider is
 * free to echo the credential it just refused.
 */
function redact(text: string, key: ApiKeyRow): string {
  const token = resolveKey(key.provider, key.key).token;
  return text.split(key.key).join(key.masked).split(token).join(key.masked);
}

/** Tags a thrown error with which key it happened on, for the usage ledger. */
function attributed<E extends GatewayError>(err: E, key: ApiKeyRow): E {
  err.keyId = key.id;
  err.keyMasked = key.masked;
  err.provider = key.provider;
  return err;
}

/** The provider's own sentence where there is one, the raw body where not. */
async function providerMessage(response: Response): Promise<string> {
  const text = (await response.text()).slice(0, 400);
  try {
    const body = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    const message =
      typeof body.error === "string" ? body.error : body.error?.message ?? body.message;
    if (message) return String(message).slice(0, 300);
  } catch {
    // Not every provider answers a rejection in JSON.
  }
  return text.slice(0, 300) || response.statusText || "no detail given";
}

/**
 * RFC 7231's `Retry-After` — either a delta in seconds or an HTTP-date.
 * The standard channel a 429 reports its reset time on, so checking it
 * covers every provider here, not just the one with its own proprietary
 * body field (see `rateLimitDetails`). Null if absent or unparseable.
 */
function parseRetryAfter(header: string | null): string | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return new Date(Date.now() + seconds * 1000).toISOString();
  const asDate = Date.parse(header);
  return Number.isFinite(asDate) ? new Date(asDate).toISOString() : null;
}

/** A sentence the caller can act on, plus when it is worth retrying. */
async function rateLimitDetails(response: Response): Promise<{ message: string; resetAt: string | null }> {
  let resetAt = parseRetryAfter(response.headers.get("retry-after"));
  if (!resetAt) {
    // OpenRouter's own proprietary shape — kept as a fallback for the one
    // provider that uses it instead of the standard header above.
    try {
      const body = (await response.json()) as {
        error?: { metadata?: { headers?: Record<string, string> } };
      };
      const raw = body.error?.metadata?.headers?.["X-RateLimit-Reset"];
      if (raw) resetAt = new Date(Number(raw)).toISOString();
    } catch {
      // Providers vary; an absent reset time is not worth failing over.
    }
  }
  let message = "The upstream provider's request quota is used up.";
  if (resetAt) message += ` It resets at ${resetAt.slice(0, 16).replace("T", " ")} UTC.`;
  message += " Try again after that, or add another key to the gateway.";
  return { message, resetAt };
}

/**
 * Extracts the provider's rate-limit snapshot from response headers.
 * Most OpenAI-compatible providers send `x-ratelimit-limit`,
 * `x-ratelimit-remaining`, and `x-ratelimit-reset` on every response
 * — not only on 429s — so capturing them proactively gives the
 * monitoring UI honest, observed quota data rather than nothing-until-
 * the-429-arrives. Returns all-nulls when no headers are present.
 */
function parseRateLimitHeaders(response: Response): {
  limit: number | null;
  remaining: number | null;
  reset: string | null;
} {
  const limitRaw = response.headers.get("x-ratelimit-limit-requests")
    ?? response.headers.get("x-ratelimit-limit");
  const remainingRaw = response.headers.get("x-ratelimit-remaining-requests")
    ?? response.headers.get("x-ratelimit-remaining");
  const resetRaw = response.headers.get("x-ratelimit-reset-requests")
    ?? response.headers.get("x-ratelimit-reset");

  const limit = limitRaw !== null ? parseInt(limitRaw, 10) : NaN;
  const remaining = remainingRaw !== null ? parseInt(remainingRaw, 10) : NaN;

  let reset: string | null = null;
  if (resetRaw) {
    const asNum = Number(resetRaw);
    if (Number.isFinite(asNum) && asNum > 1_000_000_000) {
      // Unix timestamp in seconds (e.g. OpenRouter's x-ratelimit-reset).
      reset = new Date(asNum * 1000).toISOString();
    } else if (Number.isFinite(asNum) && asNum >= 0) {
      // Delta in seconds.
      reset = new Date(Date.now() + asNum * 1000).toISOString();
    } else {
      const parsed = Date.parse(resetRaw);
      if (Number.isFinite(parsed)) reset = new Date(parsed).toISOString();
    }
  }

  return {
    limit: Number.isFinite(limit) ? limit : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    reset,
  };
}

/** A plain wait — used only to hold off a doomed-to-429 retry until a known reset passes. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reshapes a committed key's raw upstream SSE bytes into the gateway's own
 * envelope, the same way `post()` builds its own JSON shape rather than
 * forwarding a provider's non-streaming reply untouched. Hand-rolled as a
 * `ReadableStream` (rather than `pipeThrough`/`TransformStream`) so every
 * way this can end — a clean finish, an upstream read error, or the client
 * disconnecting (`cancel`) — runs through one `settle()` call and `outcome`
 * always resolves exactly once, no matter which.
 */
function streamCompletion(
  upstream: ReadableStream<Uint8Array>,
  requestedModel: string,
  keyMasked: string,
  keysTried: string[],
): { body: ReadableStream<Uint8Array>; outcome: Promise<StreamOutcome> } {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `gw-${Date.now().toString(16)}`;
  const created = Math.floor(Date.now() / 1000);

  let resolveOutcome!: (o: StreamOutcome) => void;
  const outcome = new Promise<StreamOutcome>((res) => { resolveOutcome = res; });
  let settled = false;
  let finalModel = requestedModel;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let sawContent = false;
  let sentMeta = false;
  let buffer = "";

  const settle = (o: StreamOutcome) => {
    if (settled) return;
    settled = true;
    resolveOutcome(o);
  };

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === "[DONE]") continue; // this stream writes its own, once, in flush below

            let json: {
              model?: string;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
              choices?: { delta?: { content?: string; reasoning?: string }; finish_reason?: string | null }[];
            };
            try {
              json = JSON.parse(payload);
            } catch {
              continue; // a stray keep-alive or a line split across chunks — not worth failing the stream over
            }

            if (typeof json.model === "string") finalModel = json.model;
            if (json.usage) {
              inputTokens = json.usage.prompt_tokens ?? inputTokens;
              outputTokens = json.usage.completion_tokens ?? outputTokens;
            }

            const choice = json.choices?.[0];
            if (!choice) continue; // the trailing usage-only chunk has an empty choices array — nothing to forward
            const delta = choice.delta ?? {};
            const content = delta.content ?? delta.reasoning;
            if (content) sawContent = true;

            const outChunk: Record<string, unknown> = {
              id,
              object: "chat.completion.chunk",
              created,
              model: finalModel,
              choices: [{ index: 0, delta: content !== undefined ? { content } : delta, finish_reason: choice.finish_reason ?? null }],
            };
            if (!sentMeta) {
              outChunk.x_gateway = { key: keyMasked, keys_tried: keysTried };
              sentMeta = true;
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(outChunk)}\n\n`));
          }
        }

        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        settle({
          model: finalModel,
          inputTokens,
          outputTokens,
          ok: sawContent,
          error: sawContent ? null : `${finalModel} returned an empty stream.`,
        });
        controller.close();
      } catch (e) {
        settle({
          model: finalModel, inputTokens, outputTokens, ok: false,
          error: `The stream ended early: ${(e as Error).message}`,
        });
        controller.error(e);
      }
    },
    cancel(reason) {
      settle({
        model: finalModel, inputTokens, outputTokens, ok: sawContent,
        error: sawContent ? null : "The client disconnected before the stream finished.",
      });
      upstream.cancel(reason).catch(() => {});
    },
  });

  return { body, outcome };
}

/**
 * Reshapes upstream OpenAI-style SSE into the gateway's simple delta
 * protocol: `{"delta"}` lines, one `{"done"}` (or `{"error"}`) at the end.
 * Only `choices[0].delta.content` is forwarded; reasoning fields are ignored
 * and any <think>...</think> segment is stripped.
 */
function deltaStream(
  upstream: ReadableStream<Uint8Array>,
  requestedModel: string,
  provider: string,
  mode: { gemini?: boolean; search?: boolean } = {},
): { body: ReadableStream<Uint8Array>; outcome: Promise<StreamOutcome> } {
  const sources = new Map<string, { title: string; url: string }>();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let resolveOutcome!: (o: StreamOutcome) => void;
  const outcome = new Promise<StreamOutcome>((res) => { resolveOutcome = res; });
  let settled = false;
  let finalModel = requestedModel;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let sawContent = false;
  let buffer = "";
  const strip = createThinkStripper();
  const settle = (o: StreamOutcome) => {
    if (settled) return;
    settled = true;
    resolveOutcome(o);
  };
  const sse = (obj: unknown) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.getReader();
      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        let json: any;
        try { json = JSON.parse(payload); } catch { return; }
        if (typeof json?.model === "string") finalModel = json.model;
        if (json?.usage) {
          inputTokens = json.usage.prompt_tokens ?? inputTokens;
          outputTokens = json.usage.completion_tokens ?? outputTokens;
        }
        let content: unknown;
        if (mode.gemini) {
          if (typeof json?.modelVersion === "string") finalModel = json.modelVersion;
          const um = json?.usageMetadata;
          if (um) {
            inputTokens = um.promptTokenCount ?? inputTokens;
            outputTokens = um.candidatesTokenCount ?? outputTokens;
          }
          const cand = json?.candidates?.[0];
          for (const c of cand?.groundingMetadata?.groundingChunks ?? []) {
            if (c?.web?.uri && !sources.has(c.web.uri)) sources.set(c.web.uri, { title: c.web.title ?? c.web.uri, url: c.web.uri });
          }
          content = (cand?.content?.parts ?? [])
            .filter((p: any) => typeof p?.text === "string" && !p.thought)
            .map((p: any) => p.text)
            .join("");
        } else {
          content = json?.choices?.[0]?.delta?.content;
        }
        if (typeof content !== "string" || !content) return;
        const text = strip.push(content);
        if (text) {
          sawContent = true;
          controller.enqueue(sse({ delta: text }));
        }
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) handleLine(line);
        }
        if (buffer) handleLine(buffer);
        const tail = strip.flush();
        if (tail) { sawContent = true; controller.enqueue(sse({ delta: tail })); }
        if (!sawContent) {
          const message = `${finalModel} returned an empty stream.`;
          controller.enqueue(sse({ error: { code: "empty_response", message } }));
          settle({ model: finalModel, inputTokens, outputTokens, ok: false, error: message });
        } else {
          controller.enqueue(sse({
            done: true, model: finalModel, provider, usage: { input_tokens: inputTokens, output_tokens: outputTokens },
            ...(mode.search !== undefined ? { searched: mode.search, ...(mode.search ? { sources: [...sources.values()] } : {}) } : {}),
          }));
          settle({ model: finalModel, inputTokens, outputTokens, ok: true, error: null });
        }
        controller.close();
      } catch (e) {
        const message = `The stream ended early: ${(e as Error).message}`;
        try { controller.enqueue(sse({ error: { code: "stream_interrupted", message } })); controller.close(); } catch { /* client gone */ }
        settle({ model: finalModel, inputTokens, outputTokens, ok: false, error: message });
      }
    },
    cancel(reason) {
      settle({
        model: finalModel, inputTokens, outputTokens, ok: sawContent,
        error: sawContent ? null : "The client disconnected before the stream finished.",
      });
      upstream.cancel(reason).catch(() => {});
    },
  });
  return { body, outcome };
}

function acceptsReasoningEffort(provider: string, model: string): boolean {
  if (provider === "gemini") return true;
  if (provider === "groq" || provider === "cerebras") return /gpt-oss/i.test(model);
  return false;
}

const THINKING_BUDGET = { low: 1024, medium: 4096, high: 16384 } as const;

/** Gemini native generateContent body; null when a part can't be expressed (e.g. an https image URL). */
function nativeGeminiBody(
  messages: Message[],
  opts: { maxTokens?: number; temperature?: number },
  effort: string | undefined,
): Record<string, unknown> | null {
  const system: string[] = [];
  const contents: { role: string; parts: Record<string, unknown>[] }[] = [];
  const inline = (url: string) => {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    return m ? { inlineData: { mimeType: m[1], data: m[2] } } : null;
  };
  for (const m of messages) {
    if (m.role === "system") { system.push(textOf(m.content)); continue; }
    const parts: Record<string, unknown>[] = [];
    if (typeof m.content === "string") parts.push({ text: m.content });
    else {
      for (const p of m.content) {
        if (p.type === "text") parts.push({ text: p.text });
        else {
          const part = inline(p.type === "image_url" ? p.image_url.url : p.file.file_data);
          if (!part) return null;
          parts.push(part);
        }
      }
    }
    contents.push({ role: m.role === "assistant" ? "model" : "user", parts });
  }
  const generationConfig: Record<string, unknown> = {};
  if (opts.maxTokens) generationConfig.maxOutputTokens = opts.maxTokens;
  if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
  if (effort && effort in THINKING_BUDGET) generationConfig.thinkingConfig = { thinkingBudget: THINKING_BUDGET[effort as keyof typeof THINKING_BUDGET] };
  return {
    ...(system.length ? { systemInstruction: { parts: [{ text: system.join("\n\n") }] } } : {}),
    contents,
    tools: [{ google_search: {} }],
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
}
