# EdgeGate Roadmap (Weeks 6–7)

## Week 6: Edge Proxy, Rate Limiting & Caching
- [x] **Day 35:** Initialize Cloudflare Worker (`wrangler.jsonc`, TypeScript) + Vitest (`@cloudflare/vitest-pool-workers`).
- [x] **Day 36:** Implement OpenAI-compatible `/v1/chat/completions` proxy forwarding to OpenRouter with full SSE streaming support.
- [x] **Day 37:** Add automatic fallback routing (e.g., primary model 429/5xx -> secondary OpenRouter model) with retry telemetry.
- [ ] **Day 38:** Build Durable Object token-bucket rate limiter (per-tenant RPM and TPM limits) returning standard `X-RateLimit-*` headers.
- [ ] **Day 39:** Implement KV/D1 request-response cache with normalized prompt hashing and configurable TTL.
- [ ] **Day 40:** Add D1 request logging pipeline (tenant, model, cache hit/miss, latency, tokens, cost saved).

## Week 7: Guardrails, Billing & Analytics Dashboard
- [ ] **Day 41:** Implement PII detection & redaction middleware (emails, phones, API keys, SSNs) before upstream forwarding.
- [ ] **Day 42:** Implement prompt-injection / jailbreak heuristic & classifier guardrail with configurable block/warn modes.
- [ ] **Day 43:** Integrate Clerk Auth + Orgs + API key issuance & plan-tier quota enforcement.
- [ ] **Day 44:** Scaffold Next.js analytics dashboard showing request logs, cache hit-rate, USD saved, and p50/p95 latency.
- [ ] **Day 45:** Add guardrail rule & rate-limit policy editor UI in Next.js synced to Worker config.
- [ ] **Day 46:** Write Worker integration tests (streaming, caching, rate limits, PII redaction) and deploy Worker + dashboard.
- [ ] **Day 47:** Polish `README.md` with architecture diagram, cURL/SDK quickstart, and latency/cache benchmark notes.
