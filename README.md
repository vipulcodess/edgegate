# EdgeGate — Edge AI Gateway, Semantic Cache & Guardrails

An OpenAI-compatible AI gateway running on **Cloudflare Workers** in front of **OpenRouter**, providing edge response caching, PII detection & redaction, prompt-injection guardrails, per-tenant Durable Object token-bucket rate limiting, automatic model fallback, D1 usage/cost telemetry, and a Next.js analytics & policy management dashboard.

## Architecture

```mermaid
flowchart LR
    Client["Client (OpenAI SDK / cURL)"] -->|"POST /v1/chat/completions"| Worker["EdgeGate Worker (src/index.ts)"]
    Dashboard["Next.js Dashboard (dashboard/)"] -->|"/v1/analytics/overview, /v1/policies"| Worker

    subgraph Pipeline["Edge Request Pipeline"]
        Auth["1. Auth & Quotas\n(Clerk RS256 JWT / D1 API Keys)"]
        Policy["2. Tenant Policy Sync\n(D1 tenant_policies)"]
        RateLimit["3. Rate Limiter\n(RateLimiterDO RPM/TPM)"]
        Guardrails["4. Guardrails\n(PII Redaction + Injection Check)"]
        Cache["5. Edge Cache\n(CACHE_KV SHA-256)"]
        Proxy["6. OpenRouter Proxy\n(SSE Stream + Fallback Chain)"]
    end

    Worker --> Auth --> Policy --> RateLimit --> Guardrails --> Cache
    Cache -->|"HIT (X-EdgeGate-Cache: HIT)"| Client
    Cache -->|"MISS"| Proxy
    Proxy -->|"Primary / Fallback (429/5xx)"| OpenRouter["OpenRouter API"]
    OpenRouter -->|"SSE / JSON"| Proxy --> Client

    Worker -.->|"ctx.waitUntil (non-blocking)"| D1[("Cloudflare D1\n(request_logs, tenants, api_keys, tenant_policies)")]
```

### Core Components

| Layer | Implementation | Purpose |
| :--- | :--- | :--- |
| **Edge Proxy** | `src/proxy/openrouter.ts`, `src/proxy/fallback.ts` | OpenAI-compatible `/v1/chat/completions` proxy with full SSE streaming and automatic fallback across model chains on `429`, `5xx`, or network errors. |
| **Rate Limiting** | `src/ratelimit/rate-limiter-do.ts`, `src/ratelimit/limiter.ts` | SQLite-backed `RateLimiterDO` Durable Object enforcing per-tenant RPM and TPM token buckets with standard `X-RateLimit-*` and `Retry-After` headers. |
| **Edge Caching** | `src/cache/kv-cache.ts` | Cloudflare KV (`CACHE_KV`) cache keyed by normalized prompt SHA-256 hash, with configurable TTL (`X-EdgeGate-Cache-TTL` / `CACHE_TTL_SECONDS`) and bypass directives. |
| **Guardrails** | `src/guardrails/pii.ts`, `src/guardrails/prompt-injection.ts` | Redacts emails, phones, API keys, and SSNs before caching/forwarding; detects prompt-injection & jailbreak attempts via heuristics + optional LLM classifier (`block`/`warn`/`off`). |
| **Auth & Billing** | `src/auth/clerk.ts`, `src/auth/api-keys.ts`, `src/auth/plans.ts` | Clerk RS256 JWT (`JWKS` / PEM) & org verification, D1-backed API key issuance/revocation (`X-EdgeGate-Api-Key` / `Bearer`), and plan-tier monthly quotas. |
| **Logging & Analytics** | `src/logging/d1-logger.ts`, `src/analytics/routes.ts` | Non-blocking `ctx.waitUntil` D1 logging (`request_logs`) and `/v1/analytics/overview` aggregations (cache hit-rate, USD saved, p50/p95 latency, model breakdown). |
| **Dashboard** | `dashboard/` (Next.js 15 App Router + Tailwind CSS) | Real-time analytics overview, request log explorer, and live `PolicyEditor` synced to `/v1/policies`. |

## API Endpoints

| Method & Path | Description |
| :--- | :--- |
| `GET /` | Service metadata and active endpoint list |
| `GET /health` | Health check (`status`, `service`, `environment`, `timestamp`) |
| `POST /v1/chat/completions` | OpenAI-compatible chat completions proxy (JSON & SSE) |
| `GET /v1/auth/me` | Current authenticated user/org, tenant, and quota summary |
| `GET / POST /v1/api-keys` | List or issue tenant-scoped EdgeGate API keys |
| `DELETE /v1/api-keys/:id` | Revoke an API key |
| `GET / PATCH /v1/billing/plan` | Inspect or update tenant plan tier (`free`, `pro`, `enterprise`) |
| `GET /v1/analytics/overview` | Aggregated metrics (requests, cache hit-rate, USD saved, p50/p95 latency) |
| `GET / PUT /v1/policies` | Read or update synced tenant guardrail & rate-limit policies |

### Plan Tiers (`src/auth/plans.ts`)

| Tier | RPM | TPM | Monthly Requests | Monthly Tokens | Max API Keys |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `free` | 20 | 20,000 | 1,000 | 250,000 | 2 |
| `pro` | 120 | 250,000 | 50,000 | 10,000,000 | 10 |
| `enterprise` | 600 | 2,000,000 | 1,000,000 | 200,000,000 | 100 |

## cURL & SDK Quickstart

### 1. Basic Chat Completion (cURL)

```bash
curl -sS https://edgegate.your-subdomain.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $EDGEGATE_API_KEY" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "messages": [
      { "role": "user", "content": "Explain Cloudflare Durable Objects in two sentences." }
    ]
  }'
```

### 2. SSE Streaming with Fallback, Cache & Guardrail Headers

```bash
curl -N https://edgegate.your-subdomain.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $EDGEGATE_API_KEY" \
  -H "X-EdgeGate-Fallback-Models: anthropic/claude-3.5-haiku,google/gemini-2.0-flash-001" \
  -H "X-EdgeGate-Cache-TTL: 1800" \
  -H "X-EdgeGate-PII-Redaction: true" \
  -H "X-EdgeGate-Injection-Mode: block" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "stream": true,
    "messages": [
      { "role": "user", "content": "Write a haiku about edge caching." }
    ]
  }'
```

EdgeGate returns telemetry headers on responses, including:
- `X-EdgeGate-Request-Id`, `X-EdgeGate-Model`, `X-EdgeGate-Upstream` (`openrouter` or `cache`)
- `X-EdgeGate-Cache` (`HIT`, `MISS`, `BYPASS`), `X-EdgeGate-Cache-Key`, `X-EdgeGate-Cache-TTL`
- `X-EdgeGate-Attempts`, `X-EdgeGate-Fallback-Used`, `X-EdgeGate-Retry-Telemetry`
- `X-EdgeGate-PII-Redacted`, `X-EdgeGate-PII-Count`, `X-EdgeGate-PII-Types`
- `X-EdgeGate-Injection-Mode`, `X-EdgeGate-Injection-Action`, `X-EdgeGate-Injection-Score`
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`

### 3. OpenAI TypeScript / JavaScript SDK

```ts
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.EDGEGATE_API_KEY,
  baseURL: "https://edgegate.your-subdomain.workers.dev/v1",
});

const response = await client.chat.completions.create({
  model: "openai/gpt-4o-mini",
  messages: [{ role: "user", content: "Hello from the OpenAI SDK via EdgeGate!" }],
});

console.log(response.choices[0]?.message.content);
```

### 4. OpenAI Python SDK

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["EDGEGATE_API_KEY"],
    base_url="https://edgegate.your-subdomain.workers.dev/v1",
)

stream = client.chat.completions.create(
    model="openai/gpt-4o-mini",
    messages=[{"role": "user", "content": "Stream a quick summary of edge AI gateways."}],
    stream=True,
)

for chunk in stream:
    delta = chunk.choices[0].delta.content
    if delta:
        print(delta, end="", flush=True)
```

## Latency & Cache Benchmark Notes

- **Cache Hit Path (`X-EdgeGate-Cache: HIT`):** Repeated normalized prompts (identical model, parameters, and PII-redacted messages) are hashed with SHA-256 and served directly from Cloudflare `CACHE_KV` at the edge without invoking OpenRouter. Each hit eliminates upstream LLM TTFB and token generation latency while logging `cost_saved_usd` to D1.
- **Cache Miss & Streaming Path (`X-EdgeGate-Cache: MISS`):** Requests pass through in-worker auth/policy checks, Durable Object token-bucket accounting (`RateLimiterDO`), regex/heuristic guardrails, and are streamed directly from OpenRouter (`SSE`). D1 request logging (`request_logs`) runs asynchronously via `ctx.waitUntil` so database writes stay off the critical response path.
- **Fallback Routing:** Automatic model failover only triggers on retryable upstream failures (`429`, `5xx`, or network errors). Per-attempt status and latency are surfaced in `X-EdgeGate-Retry-Telemetry` and persisted in D1 for p50/p95 analysis in the dashboard.
- **Cache Key Determinism:** Whitespace normalization and pre-cache PII redaction ensure semantically identical prompts with different formatting or redacted secrets still share cache entries safely.

## Local Development & Deployment

### Worker (`edgegate/`)

```bash
pnpm install

# Apply D1 migrations locally
npx wrangler d1 migrations apply edgegate-logs --local

# Set upstream OpenRouter key for local/remote dev
npx wrangler secret put OPENROUTER_API_KEY

# Run local Worker dev server
pnpm dev

# Run ESLint, TypeScript typecheck, and Vitest Workers suite (70 tests)
pnpm check

# Deploy Worker
pnpm deploy
```

### Analytics & Policy Dashboard (`edgegate/dashboard/`)

```bash
cd dashboard
pnpm install

# Point the dashboard at your local or deployed Worker
export EDGEGATE_API_URL="http://127.0.0.1:8787"
export EDGEGATE_API_KEY="eg_live_..."

pnpm dev     # http://localhost:3000
pnpm check   # ESLint + tsc + Vitest (7 tests)
pnpm build   # Production Next.js build
```

### Key Worker Environment Variables (`wrangler.jsonc` / `src/types.ts`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `OPENROUTER_API_KEY` | *(secret)* | Upstream OpenRouter API key |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Upstream OpenRouter base URL |
| `FALLBACK_MODELS` | *(unset)* | Comma-separated fallback model chain |
| `RATE_LIMIT_RPM` | `60` | Default requests-per-minute limit |
| `RATE_LIMIT_TPM` | `100000` | Default tokens-per-minute limit |
| `CACHE_TTL_SECONDS` | `3600` | Default KV cache TTL in seconds |
| `PII_REDACTION_ENABLED` | `true` | Enable/disable PII redaction middleware |
| `PROMPT_INJECTION_MODE` | `block` | Guardrail mode: `block`, `warn`, or `off` |
| `EDGEGATE_REQUIRE_AUTH` | `false` | Require Clerk JWT or D1 API key on `/v1/*` |
