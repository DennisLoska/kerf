# ADR-0002: Classified Fallback Policy and Stream Cutoff

## Status

Accepted

## Context

Automatic failover from a subscription provider (OpenCode Go) to pay-per-token providers (OpenAI, Anthropic) carries direct financial and correctness risk if triggered blindly on malformed requests, disallowed models, caller aborts, or half-emitted streams.

## Decision

Only explicitly classified transient/quota failure codes (`rate_limited`, `provider_unavailable`, `timeout` when deadline budget remains) trigger automatic fallback by default. Explicit route overrides pin that route unless `fallback: true` is passed. Disallowed models fail fast before network calls. During streaming, fallback is permitted only before the first caller-visible event is emitted; any post-output error terminates the stream.

## Consequences

- Callers never silently pay fallback API rates for invalid prompts, auth bugs, policy rejections, or allowlist violations.
- Streams never concatenate partial responses from two different models.
- Transport adapters must classify provider errors conservatively rather than substring-matching arbitrary error prose.
