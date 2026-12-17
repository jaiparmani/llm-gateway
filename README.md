# llm-gateway

One place for the LLM API keys, so no other repo has to hold them.

Every app that wanted an LLM used to carry its own copy of the same three things:
a set of provider keys, a rotation scheme to make each free tier last, and a pile
of defensive code to survive whatever the model actually returned. Three copies
means three places to rotate a key and three chances to get the hard part wrong.

```
  brain ──────────────┐
  (Worker)            │     ┌──────────────────────────┐     ┌─ OpenRouter
                      ├────▶│       llm-gateway        │─────┼─ Gemini
  ToolBox ────────────┤     │    (Cloudflare Worker)   │     ├─ Groq
  (Django)            │     │                          │     ├─ Cerebras
                      │     │  keys · rotation         │     └─ Mistral
  anything else ──────┘     │  JSON salvage · retry    │
                            │  per-client auth · usage │
                            └──────────────────────────┘
```

The keys live here and nowhere else. One queue rotates across every provider —
see [`src/providers.ts`](src/providers.ts) for the registry, which is also where
a new free-tier provider gets added.

Live at <https://llm-gateway.brain-store.workers.dev>. Its first caller is
[brain](https://github.com/jaiparmani/brain-store), which holds a client token and no
provider key at all.

## Why a Worker

It runs on Cloudflare's free plan with no card and **no cold start**, which matters
more than it sounds: an LLM call already takes several seconds, and a free host that
sleeps after fifteen idle minutes would put a minute in front of the first one and
time the caller out.

Storage is **D1**, not KV, because this writes on every call — rotation and
accounting. D1's free plan allows a hundred thousand writes a day where KV allows a
thousand, and a queue wants real SQL rather than read-modify-write on a JSON blob
that two concurrent calls would clobber.

**REST only.** An earlier draft was a Python service with a gRPC surface alongside —
it is in the git history at `783d4ab` if it is ever wanted back. gRPC is genuinely
faster for service-to-service calls, but Cloudflare's edge does not proxy it and a
Worker cannot act as a gRPC client either, so `brain` — the first thing that needed
this — could never have reached it. A transport half the callers cannot use is not
worth a second implementation to keep in sync.

## What it actually does for you

**Seven free providers, one queue.** [`src/providers.ts`](src/providers.ts) holds the
registry — OpenRouter, [Google Gemini](https://ai.google.dev/), [Groq](https://groq.com/),
[Cerebras](https://cerebras.ai/), [Mistral](https://mistral.ai/),
[NVIDIA NIM](https://build.nvidia.com/) and
[Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/) — each just an
upstream URL, a default model, and what a key for it looks like. (A Cloudflare key is
entered as `ACCOUNT_ID:API_TOKEN`, since its URL carries the account ID.) All of them speak the same
shape (Bearer auth, `{model, messages}` in, OpenAI-style `{choices, usage, model}` out),
which is what lets one rotation loop and one `post()` serve every one of them. Adding
another is a registry entry, not a new code path. Mistral (and now Cloudflare) double as providers
whose key also reaches an embeddings endpoint (`POST /v1/embeddings`) — an optional
`embeddings: {url, model}` on a `ProviderDef`, with its own smaller rotation loop
(`Gateway.embed`) over just the keys that have it.

**Round-robin keys, across providers.** Take the key at the front of the queue, use it,
push it to the back — it does not matter whose key is next, only that it is one. N keys
give N times the free tier's daily cap instead of one key being spent down while the
others idle, and mixing providers means a provider's own outage or tightened rate limit
no longer stalls every call. A 429 pushes that key to the back and the next one serves
the same request — a 429 does not consume quota, so there is nothing to bench and
nothing to remember about which keys are "spent". The queue sorts itself out.

**Rotating past a real failure, and benching what stays broken.** A 429 or an empty
completion were never the whole story — a revoked key (401), a model id a provider
retired (404), an outage (5xx or a network failure) used to abort the entire request,
even with healthy keys sitting right behind it in the queue. Now those rotate to the
next key too. Unlike a 429 (merely spent) or an empty completion (the model's fault, not
the key's), this kind of failure *is* evidence the key or its provider is actually
broken, so it also counts: five in a row and the key is benched, skipped by normal
rotation until a call succeeds or an admin clears it from the console. A provider-wide
problem — a retired model id 404ing identically for every key on that provider — needs
no separate detection, since it benches every one of that provider's keys the same way.
The one upstream failure that does *not* rotate is a 400: that means this gateway's own
request was unacceptable, every key would get the identical rejection, and rotating
would just spend healthy keys relearning what one attempt already showed. Benching can
never wedge the queue shut, either — if every key ends up benched at once, the gateway
still tries all of them rather than answering as if none were configured; a success
clears the bench the same way the console's manual "un-bench" does.

**Pausing a key or a whole provider, by hand.** Benching is automatic and evidence-driven
— it only ever happens after real failures, and it heals itself. Sometimes you want the
opposite: to stop using something for a reason the gateway has no way to detect, like a
provider you are done trusting for now or a key you want held in reserve. `POST
/v1/keys/{id}/pause` (and `/v1/providers/{id}/pause`) does that — unlike a bench, it does
not clear on a success and is not overridden by the all-benched fallback in `chat()`; an
admin's explicit "stop" is respected even if it means every key is currently unusable.
Pausing a provider stops every key on it at once, present and future, without touching
any individual key's own state — resuming the provider brings them all back exactly as
they were.

**Usage broken down per provider and per key, not just per client.** Every ledger row
already knew which client called; it now also carries which provider and which key
actually served (or failed) it, redacted the same way everything else here is. `GET
/v1/usage` reports calls, success rate and token counts grouped each way, so "is this
provider worth keeping" or "is this key pulling its weight" is a number you can read
rather than a guess.

**Surviving the free pool.** The default `openrouter/free` model routes every call to
a different model. Some wrap the object in prose, some emit a `<think>` block
containing its own braces, some ignore JSON mode entirely and fence the whole reply.
[`salvage.ts`](src/salvage.ts) strips all of that and scans for balanced `{...}`
spans by brace counting — string-aware, so a brace inside a value does not miscount —
preferring the object that carries the key you asked for. A reply that still is not
usable earns one retry with a correction, which often lands on a model that behaves.

**Testing a key on its own.** `POST /v1/keys/{id}/test` sends the smallest call the
provider will take, using that one key and never falling through to the next. A typo
is worth catching the moment it is pasted rather than a week later, when every caller
has quietly been served by the other keys. A 429 counts as a pass — the provider only
rate limits a key it recognises, so the key is good and merely spent.

**Per-client tokens.** Each app gets its own, so usage is attributable and one app can
be cut off without touching the others. Tokens are stored as hashes and looked up by
hash; a token is shown once, at issue.

**A chat page.** `/chat` is the same single HTML file as the console, on the same
gateway, so there is somewhere to actually use the LLM rather than only administer it.
It authenticates with a **client token, not the admin one** — it is a caller like any
other, it shows up in the ledger under its own name, and nobody needs the admin token
to have a conversation. Each reply says which model answered and which key served it,
which the default pool makes worth knowing: it routes every call somewhere else.

**Route profiles, for calls that need a strong model.** The free pool is fine for
chat, but `openrouter/free` once answered an Investment Committee review with a 1.7B
model, and another time with an empty `{}`. [`src/capabilities.ts`](src/capabilities.ts)
holds a registry of free models — size class, JSON reliability, context length — and
named profiles with a minimum bar. A call that names a profile only reaches keys that
can serve a model clearing it: each key's default is used if it qualifies, else that
provider's registered fallback (on OpenRouter only `:free` ids), else the key sits the
call out. `openrouter/free`, unknown models, and anything whose name gives fewer than
4B parameters never qualify. If a provider serves something other than what was asked
and the model that answered is known to fall below the bar, that reply is thrown away
and the next key serves the call. With no route, nothing changes.

**A usage ledger.** Every call records which client, which model actually served it,
which key, and the token counts — visible at `/` and `/v1/usage`.

## Endpoints

| | |
|---|---|
| `POST /v1/chat/completions` | **OpenAI-shaped.** An existing OpenRouter client moves here by changing one URL and one key. |
| `POST /v1/chat/stream` | **Streaming chat.** `{messages, model?, max_tokens?, temperature?, providers?: string[]}`. `providers` is an ordered preference list of provider ids tried first; other healthy keys follow in normal rotation (unknown ids ignored). Responds `text/event-stream` with `data: {"delta":"…"}` lines, then `data: {"done":true,"model","provider","usage":{input_tokens,output_tokens}}`; a mid-stream upstream failure sends `data: {"error":{code,message}}` and closes. Keys fail over (429/5xx/401/8s to first byte) only before the first byte is forwarded; if every key fails first, the usual JSON error (e.g. `429` with `reset_at`) is returned. `<think>` segments and reasoning fields are never forwarded. |
| `POST /v1/json` | Salvages and validates server-side; returns a parsed, **non-empty** object. A reply that will not parse, or parses to `{}`, is retried on a different model. A spent quota comes back as `429` with `reset_at` in the body and a `Retry-After` header. Takes `route` (below). |
| `GET /v1/routes` | The route profiles, each one's bar, and which registered free models clear it. Public. |
| `POST /v1/embeddings` | **OpenAI-shaped.** `{input: string \| string[], model?}` → `{data: [{embedding, index}]}`. Only reaches a key whose provider exposes an embeddings endpoint — see `ProviderDef.embeddings` in `src/providers.ts` (Mistral and Cloudflare). `503 no_keys_configured` with none added. |
| `GET /v1/keys` · `POST` · `DELETE /v1/keys/{id}` | The rotation queue. `POST` takes a `provider` field (see `GET /v1/providers`), defaulting to `openrouter`. Each key reports whether it is currently benched or paused, and why. Admin token. Masked values only. |
| `POST /v1/keys/{id}/test` | Asks the provider about that one key, outside the rotation. Admin token. |
| `POST /v1/keys/{id}/unbench` | Manually clears a key's benched state — the same effect a successful call has, for after you've fixed whatever was wrong upstream. Admin token. |
| `POST /v1/keys/{id}/pause` · `/resume` | Manually stops (or restarts) rotation from using one key. Unlike unbench, not evidence-driven and does not self-heal. Admin token. |
| `GET /v1/providers` | The provider registry — id, label, what a key looks like, and whether it's paused. Public, no secrets in it. |
| `POST /v1/providers/{id}/pause` · `/resume` | Stops (or restarts) rotation from using every key on one provider at once, present and future. Admin token. |
| `GET /v1/models` · `POST` | Each provider's effective model and any override. `POST {provider, model}` sets one; an empty `model` clears it. Admin token. |
| `GET /v1/clients` · `POST` · `DELETE /v1/clients/{name}` | Issue and revoke client tokens. Admin token. |
| `GET /v1/usage` | Accounting per client, per provider, and per key. Admin token. |
| `GET /v1/availability` (alias `/v1/quota`) | Can a call succeed right now? `{available, keys: {total, usable, available, rateLimited, benched, paused}, nextResetAt, providers: [...]}` — counts and reset times only, never key values. `nextResetAt` is the soonest a rate-limited key frees up, set only when nothing is available. Client token or admin token. |
| `GET /health` | Public. |
| `GET /` | The console: add keys, test them, issue tokens, read the ledger. |
| `GET /chat` | A chat page, on a client token, for actually using the thing. |

## Running it

```bash
npm install
npx wrangler d1 create llm-gateway        # put the id in wrangler.toml
npm run db:init                           # apply schema.sql
npx wrangler secret put ADMIN_TOKEN       # openssl rand -hex 32
npm run deploy
```

Open the Worker URL, unlock with your `ADMIN_TOKEN`, pick a provider, paste your keys,
press Test on each one, and issue a token per app. `/chat` takes one of those tokens if
you want to talk to it. `npm run dev` runs it locally against a local D1.

Without `ADMIN_TOKEN` set, the gateway still serves inference but refuses to let
anyone add or remove a key — it disables management rather than failing open.

Each provider in [`src/providers.ts`](src/providers.ts) already has a sensible free-tier
default model. Providers rename and retire models often enough that this needed to be
fixable without a deploy — the console's "Default models" card sets a per-provider
override straight in D1 (`GET`/`POST /v1/models`). `wrangler.toml`'s
`DEFAULT_MODEL_GEMINI` / `DEFAULT_MODEL_GROQ` / `DEFAULT_MODEL_CEREBRAS` /
`DEFAULT_MODEL_MISTRAL` / `DEFAULT_MODEL_NVIDIA` / `DEFAULT_MODEL_CLOUDFLARE` (OpenRouter keeps plain `DEFAULT_MODEL`, as before) still work as
a lower-priority fallback, mainly for a fresh deployment before anyone has opened the
console.

**Upgrading an existing deployment:** each file under [`migrations/`](migrations) is
applied once, in order — `db:migrate` runs the newest one, so after pulling several
releases at once, run the older ones by hand first (each file's header has the exact
`wrangler d1 execute` command):

```bash
wrangler d1 execute llm-gateway --remote --file=migrations/0001_add_provider.sql          # if not already applied
wrangler d1 execute llm-gateway --remote --file=migrations/0002_add_provider_models.sql   # if not already applied
wrangler d1 execute llm-gateway --remote --file=migrations/0003_add_key_health.sql        # if not already applied
npm run db:migrate                        # applies migrations/0004_analytics_and_pausing.sql
npm run deploy
```

Every key already stored was an OpenRouter key — the only provider that existed before
this — so migration 0001's default backfills them correctly with nothing further to do.
Migration 0003 backfills every existing key as unbenched with zero failures, which is
correct for the same reason: nothing about a key's history before the upgrade should
count toward benching it now. Migration 0004 backfills every key as unpaused with zero
lifetime failures, and every usage row simply gets no provider/key attribution — the
truthful history for calls made before per-provider and per-key breakdowns existed.

## Migrating keys in

If keys already live somewhere else, move them without ever putting one on screen:

```bash
GATEWAY_URL=https://llm-gateway.example.workers.dev ADMIN_TOKEN=... \
  KV_NAMESPACE_ID=... node scripts/import-from-brain-kv.mjs
```

It pipes them from Cloudflare KV straight into the gateway — not through a file, not
through shell history — reports the masked forms it stored, and prints the command to
delete the old copy once you have checked the count.

## Pointing something at it

Anything already calling OpenRouter changes two values:

```diff
- OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
- Authorization: Bearer sk-or-v1-...
+ OPENROUTER_URL = "https://<gateway>/v1/chat/completions"
+ Authorization: Bearer lgw_...          # this app's client token
```

The response shape is unchanged, so parsing, validation and retry logic on the client
keep working untouched. Callers that want the hardening for free can move to
`POST /v1/json` and delete their own copy of it.

### Asking for the committee profile

Send `route: "committee"` in the body (or an `X-Route: committee` header) on
`/v1/json` or `/v1/chat/completions`:

```bash
curl https://<gateway>/v1/json \
  -H "Authorization: Bearer lgw_..." -H "Content-Type: application/json" \
  -d '{"route": "committee", "expect_key": "verdict",
       "messages": [{"role": "user", "content": "Reply as JSON with a verdict field: ..."}]}'
```

The committee bar is: size class medium or larger, reliable JSON, at least 32k tokens
of context (`GET /v1/routes` shows it and the models that clear it). On `/v1/json` a
routed call gets three attempts by default instead of two, each retry going to a model
that has not already failed this request. What to expect back:

- `200` — `{data, model, attempts, x_gateway: {route: "committee", ...}}`; `model` is the one that actually answered.
- `429` — every capable key is rate limited; wait for `Retry-After` / `error.reset_at`.
- `502 bad_model_output` — every attempt was unusable or empty.
- `503 no_capable_model` — keys exist, but none can reach a model that clears the bar.
- `400 unknown_route` — the route name is not one of `GET /v1/routes`.

Streaming (`stream: true`) honours the route when picking the model, but cannot
discard a reply after it has started, so the served-model check applies only to
non-streamed calls.

[`docs/migrating-toolbox.md`](docs/migrating-toolbox.md) has that diff written out for
the Django side, unapplied.

## Security

The one rule: **a key goes in and never comes back out.** Every API response and every
pixel of the UI shows a masked form like `sk-or-v1-abc...wxyz`, never a value — there is
a test for it on each surface that returns anything. That includes the surfaces that
quote the provider:
a provider is free to echo back the credential it just refused, so anything passing an
upstream message through masks the key inside it first.

Keys sit in D1 in plaintext, exactly as they did in the Django table this replaces:
anyone with access to that database can read them. D1 is private to your Cloudflare
account, and nothing in this repo ever holds one.

`ADMIN_TOKEN` gates every management endpoint, and is compared in constant time.

## Tests

```bash
npm test
```

267 checks: the salvaging, the route profiles (a tiny model swapped in by a meta-router is discarded, an empty `{}` is retried on another model, a quota reset passes through as `Retry-After`), the rotation across one provider and across several, key
health — rotating past a hard failure, benching one that keeps failing, a success
resetting the count, a 429 never counting toward it, and the queue never wedging shut
even with every key benched — manually pausing a key and a whole provider (and that a
paused key is never used even as an all-benched last resort), per-provider and per-key
usage breakdowns, model overrides taking effect on the very next call, the retry, the
auth, the accounting, and on every surface that returns anything, an assertion that a
key is not in it. They run against real SQL — a `node:sqlite` stand-in for D1 — rather
than a fake that agrees with whatever the code happens to do.
