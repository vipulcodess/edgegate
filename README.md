# EdgeGate — Edge AI Gateway, Semantic Cache & Guardrails

An OpenAI-compatible AI proxy running on **Cloudflare Workers** in front of OpenRouter, providing edge response caching, PII redaction, prompt-injection guardrails, per-tenant token-bucket rate limiting, and usage-based billing.

## Stack
- **Edge Proxy:** Cloudflare Workers + Durable Objects + KV + D1
- **Upstream:** OpenRouter API (with automatic model fallback)
- **Auth & Billing:** Clerk (Organizations, API keys, Billing/Quotas)
- **Dashboard:** Next.js real-time analytics, cache-savings, and guardrail rule builder

## Status
- Phase 0 scaffolded. Implementation begins in Phase 3 (Week 6).
