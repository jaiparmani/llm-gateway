/**
 * Every provider this gateway can rotate keys for.
 *
 * They are all here because they all speak the same shape: Bearer auth, a
 * `{model, messages}` POST, and an OpenAI-style `{choices, usage, model}`
 * reply. That is what let `Gateway.post` stay provider-agnostic — the only
 * per-provider things are the upstream URL, the default model, and what a
 * key for it looks like, which is exactly what lives here.
 */

export interface ProviderDef {
  id: string;
  label: string;
  upstreamUrl: string;
  /** Asked for when a caller (or key) does not pin a model of its own. */
  defaultModel: string;
  keyShape: RegExp;
  /** Shown in the "does not look like a ... key" refusal. */
  keyHint: string;
  /**
   * Present only for a provider whose key can also call an embeddings
   * endpoint (OpenAI-compatible: `{model, input}` in, `{data:[{embedding,
   * index}]}` out). Most of the registry is chat-only, so `Gateway.embed`
   * rotates across just the keys whose provider sets this.
   */
  embeddings?: { url: string; model: string };
  /** Accepts image_url / file (PDF) message parts. Everything else here is text-only. */
  vision?: boolean;
  /**
   * Present only for a provider whose endpoint depends on the key itself —
   * Cloudflare puts the account ID in the URL path, so its stored "key" is
   * `ACCOUNT_ID:API_TOKEN`. Returns the bearer token to send and the values
   * substituted into `{placeholders}` in `upstreamUrl` / `embeddings.url`.
   */
  splitKey?: (key: string) => { token: string; vars: Record<string, string> };
}

export const DEFAULT_PROVIDER = "openrouter";

export const PROVIDERS: Record<string, ProviderDef> = {
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    upstreamUrl: "https://openrouter.ai/api/v1/chat/completions",
    defaultModel: "openrouter/free",
    keyShape: /^sk-or-v1-[A-Za-z0-9]{32,}$/,
    keyHint: "sk-or-v1-…",
    vision: true,
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    // Gemini's OpenAI-compatible endpoint — same request/response shape as
    // everything else here, so nothing in gateway.ts had to change for it.
    upstreamUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    // gemini-2.0-flash was shut down (404s now). gemini-3.8-flash is a Stable
    // card on aistudio.google.com/docs/models and is what the 404 itself names.
    defaultModel: "gemini-3.8-flash",
    // Google has been rolling new AI Studio keys out with an "AQ." prefix
    // since mid-2026, replacing the legacy "AIza" format — both still get
    // issued depending on the account, so both are accepted here. AQ. keys
    // vary in length more than AIza's fixed 39 chars, hence the open-ended
    // minimum rather than an exact count.
    keyShape: /^(AIza[A-Za-z0-9_-]{35}|AQ\.[A-Za-z0-9_.-]{20,})$/,
    keyHint: "AIza… or AQ.…",
    vision: true,
  },
  groq: {
    id: "groq",
    label: "Groq",
    upstreamUrl: "https://api.groq.com/openai/v1/chat/completions",
    // llama-3.3-70b-versatile moved behind Enterprise pricing; Groq's own docs
    // point free/dev-tier callers at gpt-oss-120b instead.
    defaultModel: "openai/gpt-oss-120b",
    keyShape: /^gsk_[A-Za-z0-9]{32,}$/,
    keyHint: "gsk_…",
  },
  cerebras: {
    id: "cerebras",
    label: "Cerebras",
    upstreamUrl: "https://api.cerebras.ai/v1/chat/completions",
    // Llama 3.3 70B has been fully retired from Cerebras's catalog — confirmed
    // against the ground truth, not docs: curl https://api.cerebras.ai/public/v1/models
    // (unauthenticated). As of writing it lists exactly two models, deprecated:false:
    // gpt-oss-120b and qwen-3.8-27b.
    defaultModel: "gpt-oss-120b",
    keyShape: /^csk-[A-Za-z0-9]{32,}$/,
    keyHint: "csk-…",
  },
  mistral: {
    id: "mistral",
    label: "Mistral",
    upstreamUrl: "https://api.mistral.ai/v1/chat/completions",
    defaultModel: "mistral-small-latest",
    // Mistral keys carry no fixed prefix, so this only checks length/alphabet —
    // weaker than the others, but there is nothing more specific to check.
    keyShape: /^[A-Za-z0-9]{32}$/,
    keyHint: "a 32-character key",
    // The one provider here whose key also reaches an embeddings endpoint —
    // see the field's own comment on ProviderDef.
    embeddings: { url: "https://api.mistral.ai/v1/embeddings", model: "mistral-embed" },
  },
  nvidia: {
    id: "nvidia",
    label: "NVIDIA NIM",
    // build.nvidia.com's hosted catalog. Free for development, capped at
    // roughly 40 requests a minute per account (no daily cap). The catalog
    // churns, so check it before changing the default — unauthenticated:
    // curl https://integrate.api.nvidia.com/v1/models
    upstreamUrl: "https://integrate.api.nvidia.com/v1/chat/completions",
    defaultModel: "nvidia/nemotron-3.5-lightning-30b-a3b",
    keyShape: /^nvapi-[A-Za-z0-9_-]{40,}$/,
    keyHint: "nvapi-…",
  },
  cloudflare: {
    id: "cloudflare",
    label: "Cloudflare Workers AI",
    // Workers AI's OpenAI-compatible endpoint. Free allowance: 10,000 Neurons
    // a day, reset 00:00 UTC (gpt-oss-120b is ~68k Neurons per M output
    // tokens, so roughly 140k output tokens a day). On a Workers Paid
    // account usage past that is billed, not refused — use a token from a
    // free-plan account if it must stay free.
    upstreamUrl: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions",
    defaultModel: "@cf/openai/gpt-oss-120b",
    // Account ID (32 hex) + ":" + an API token with Workers AI permission.
    keyShape: /^[0-9a-f]{32}:[A-Za-z0-9_-]{30,}$/,
    keyHint: "ACCOUNT_ID:API_TOKEN",
    embeddings: {
      url: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/embeddings",
      model: "@cf/baai/bge-m3",
    },
    splitKey: (key) => {
      const i = key.indexOf(":");
      return { token: key.slice(i + 1), vars: { account_id: key.slice(0, i) } };
    },
  },
  bazaarlink: {
    id: "bazaarlink",
    label: "BazaarLink",
    upstreamUrl: "https://api.bazaarlink.ai/v1/chat/completions",
    defaultModel: "qwen/qwen3.7-flash:free",
    keyShape: /^sk-bl-[A-Za-z0-9_-]{32,}$/,
    keyHint: "sk-bl-…",
  },
};

/** The bearer token for a stored key, and an upstream URL with its placeholders filled. */
export function resolveKey(providerId: string, key: string): { token: string; fill: (url: string) => string } {
  const split = providerOf(providerId).splitKey?.(key);
  if (!split) return { token: key, fill: (url) => url };
  return {
    token: split.token,
    fill: (url) => url.replace(/\{(\w+)\}/g, (m, name: string) => split.vars[name] ?? m),
  };
}

export function providerIds(): string[] {
  return Object.keys(PROVIDERS);
}

export function isKnownProvider(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

/** Falls back to OpenRouter for a row written before this column existed. */
export function providerOf(id: string | null | undefined): ProviderDef {
  return (id && PROVIDERS[id]) || PROVIDERS[DEFAULT_PROVIDER]!;
}
