/**
 * What each free model can be trusted with, and the route profiles that use it.
 *
 * The rotating pool is fine for chat, but some callers need a reply that is
 * strong enough to rely on — the finance-mf Investment Committee was once
 * answered by a 1.7B model, and once by an empty `{}`. A route profile names
 * the bar a model must clear; `meetsProfile` is the one place that check lives.
 *
 * Free models only. Nothing here may ever name a paid model.
 */

export type SizeClass = "tiny" | "small" | "medium" | "large" | "frontier";
export type JsonReliability = "poor" | "ok" | "reliable";

export interface ModelCapability {
  size: SizeClass;
  json: JsonReliability;
  /** Context window in tokens. */
  context: number;
}

const SIZE_ORDER: SizeClass[] = ["tiny", "small", "medium", "large", "frontier"];
const JSON_ORDER: JsonReliability[] = ["poor", "ok", "reliable"];

/** Keyed by normalised id — see `normaliseModelId`. */
export const MODEL_CAPABILITIES: Record<string, ModelCapability> = {
  "gpt-oss-120b": { size: "large", json: "reliable", context: 131072 },
  "gemini-4-hydrogen": { size: "frontier", json: "reliable", context: 1048576 },
  "gemini-3.8-flash": { size: "large", json: "reliable", context: 1048576 },
  "mistral-small-latest": { size: "medium", json: "reliable", context: 131072 },
  "qwen-3.8-27b": { size: "medium", json: "reliable", context: 131072 },
  "gemma-4-31b-it": { size: "medium", json: "reliable", context: 262144 },
  "gemma-4-26b-a4b-it": { size: "medium", json: "ok", context: 262144 },
  "nemotron-3.5-lightning-30b-a3b": { size: "medium", json: "ok", context: 131072 },
  "nemotron-3.5-lightning": { size: "medium", json: "ok", context: 1000000 },
  "nemotron-3-ultra-550b-a55b": { size: "frontier", json: "ok", context: 1000000 },
  "lfm-3-1.7b": { size: "tiny", json: "poor", context: 262144 },
};

/** The model to ask for on each provider when a profile rejects its default. */
export const PROFILE_FALLBACK_MODEL: Record<string, string> = {
  openrouter: "google/gemma-4-31b-it:free",
  groq: "openai/gpt-oss-120b",
  cerebras: "gpt-oss-120b",
  cloudflare: "@cf/openai/gpt-oss-120b",
  gemini: "gemini-3.8-flash",
  mistral: "mistral-small-latest",
};

export interface RouteProfile {
  minSize: SizeClass;
  minJson: JsonReliability;
  minContext: number;
}

export const ROUTE_PROFILES: Record<string, RouteProfile> = {
  committee: { minSize: "medium", minJson: "reliable", minContext: 32768 },
};

/** `@cf/openai/gpt-oss-120b`, `openai/gpt-oss-120b:free` and `gpt-oss-120b` are the same model. */
export function normaliseModelId(id: string): string {
  return id.trim().toLowerCase().replace(/^models\//, "").replace(/:free$/, "").split("/").pop()!;
}

/**
 * Known capability, else a guess from a parameter count in the name
 * ("…-1.7b" is tiny) so an unlisted tiny model is still caught. Null when
 * nothing is known — an unknown model never clears a profile's bar.
 */
export function capabilityOf(id: string): ModelCapability | null {
  const known = MODEL_CAPABILITIES[normaliseModelId(id)];
  if (known) return known;
  const m = /(?:^|[-_])(\d+(?:\.\d+)?)b(?:$|[-_])/.exec(normaliseModelId(id));
  if (m) {
    const b = Number(m[1]);
    if (b < 4) return { size: "tiny", json: "poor", context: 0 };
    if (b < 15) return { size: "small", json: "ok", context: 0 };
  }
  return null;
}

export function meetsProfile(id: string, profile: RouteProfile): boolean {
  // openrouter/free routes each call to a random model — never good enough for a bar.
  if (normaliseModelId(id) === "free") return false;
  const cap = capabilityOf(id);
  if (!cap) return false;
  return (
    SIZE_ORDER.indexOf(cap.size) >= SIZE_ORDER.indexOf(profile.minSize) &&
    JSON_ORDER.indexOf(cap.json) >= JSON_ORDER.indexOf(profile.minJson) &&
    cap.context >= profile.minContext
  );
}
