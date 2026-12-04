# Provider contracts and failure isolation

auto-approve: true — "full autonomy/no approval gates"

## Problem
The deployed caller omitted an OpenCode Go session, producing HTTP 400 MissingSessionID instead of exposing the actual quota error (HTTP 429 GoUsageLimitError). Kerf owns the provider protocol rather than requiring callers to know headers.

## Alternatives and decision (auto-approved)
1. Patch Router special cases: small, but mixes provider wire details with routing.
2. **Provider-specific preparation and precise normalization at the Transport boundary**: reuse common Protocol implementations while keeping the Router responsible for Routes, Attempts, Fallback and Cooldown.
3. Separate Transport per provider: duplicates wire and stream handling.

Choose 2; use existing seams and error codes where practical. No unrelated abstraction or protocol expansion.

## Contract
- OpenCode Go sends a stable opaque default session for the lifetime of a Router instance if no explicit session exists; request session overrides configured provider session, then default. Default is never regenerated per attempt, retry, quota failure, complete/stream or concurrent call. Explicit sessions identify distinct conversations; document that callers with independent conversations should supply their own session IDs or use separate Router instances. Provide a Kerf-specific user agent if not otherwise supplied, in line with [Go's documented contract](https://opencode.ai/docs/console/go/) and [session requirements](https://opencode.ai/docs/console/harnesses/). Never use credentials as session material or send Go metadata to unrelated Providers.
- Audit all supported Providers, Protocols, custom adapters, complete/stream and other request paths for auth, headers, metadata, defaults, response and error contracts. Retain correct behavior and precisely fix demonstrated gaps.
- Recognize exact structured OpenCode Go MissingSessionID as route-local configuration and GoUsageLimitError as rate_limited, without relying on arbitrary message text or interpreting all 400s as retryable. Recognize documented forms for other providers where genuinely necessary. Prefer route-local auth/configuration codes for attempt-time failures; global config and caller validation remain terminal. Preserve generic HTTP semantics when no known provider-specific code exists.
- Keep fallbackOn and cooldownOn separate. Preserve current defaults (rate_limited/unavailable/timeout for Fallback; rate_limited/unavailable for Cooldown) and explicit policy including auth/configuration when opted in, Pinned Route, max attempt limits, Retry-After and quota scopes. Genuine invalid requests, caller cancellation and deadline exhaustion remain terminal; never replay partial caller-visible streams. Do not add unsafe retries or rotate identity to bypass quota.
- Never leak credentials or sensitive headers/response content in events/errors. Preserve custom Transport contract and avoid forwarding provider-specific behavior accidentally.

## Acceptance
- Public complete/stream regressions for default session stability, override precedence, known 400 and 429 errors, permitted Fallback, Cooldown, no credential leakage and no cross-provider metadata.
- Provider-wide request/error matrix including built-ins, both Protocols and custom adapters as applicable; malformed caller requests, opt-in auth/config failures and policy overrides; partial stream/cancel and deadline semantics.
- Deterministic mocks only; no live provider credentials or probes.
- Document behavior and provider audit; all test/lint/build/package checks green, council and PR CI green; release v0.1.1 using existing GitHub release tarball process, verify installability and report exact immutable commit and consumable reference.

## Assumptions
- User authorized autonomous spec/plan, merge after checks/review and release; no consumer edits.
- Router lifetime is the only implicit session scope available without explicit caller conversation identity; it is not a quota reset mechanism.
- Release distribution is GitHub tarball (v0.1.0 precedent), not npm registry. No Gemini/DeepSeek delegation.
