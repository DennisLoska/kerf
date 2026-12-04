# Glossary

### Router

Selects a provider and model for a generation request according to configured preferences, allowlists, and cooldown eligibility.

_Considered_: Gateway, dispatcher, orchestrator.

### Provider

A named source of access to language models.

_Considered_: Vendor, backend, endpoint.

### Model

A provider-addressable language model identified by its model ID.

_Considered_: Engine, deployment.

### Route

A specific combination of provider and model selected to satisfy a generation request.

_Considered_: Target, candidate.

### Pinned Route

A route explicitly fixed for a request so automatic fallback to other providers on the ladder is suppressed unless opted back in.

_Considered_: Locked target, sticky route, fixed provider.

### Allowlist

A per-provider set of rules restricting which models a router may select or invoke.

_Considered_: Whitelist, model filter, permitted list.

### Ladder

An ordered sequence of provider IDs defining fallback priority when selecting a route.

_Considered_: Chain, priority list, cascade.

### Attempt

One execution of a generation request against a selected route.

_Considered_: Invocation, try.

### Retry

A repeated attempt against the same route after a retry-eligible failure, as distinct from a fallback to a subsequent route on the ladder.

_Considered_: Redrive, replay, re-execution.

### Fallback

Selection of a subsequent route on the ladder after an earlier route is ineligible or an attempt fails with a fallback-eligible error.

_Considered_: Failover, handoff, demotion.

### Deadline

The bounded time budget governing the full lifetime of a generation request or attempt, including streaming through completion.

_Considered_: Timeout window, time limit, TTL.

### Cooldown

A bounded time interval during which a provider or quota scope is temporarily skipped for automatic selection.

_Considered_: Quarantine, circuit breaker, backoff.

### Quota Scope

The key under which cooldown state is grouped and enforced, such as a provider, model, or shared credential.

_Considered_: Rate-limit bucket, cooldown key, quota partition.

### Session

The stable OpenCode Go client identifier. An explicit request Session overrides the Provider's configured Session, which overrides the opaque default shared by Go Providers for the lifetime of a Router. A Session is distinct from a Quota Scope and is not a mechanism for resetting quota.

### CooldownStore

A persistence boundary for reading, recording, and listing active cooldowns across requests or processes.

_Considered_: Cooldown cache, state backend, cooldown repository.

### Transport

The module boundary through which a single-route generation request is executed and normalized results or stream events are returned.

_Considered_: Driver, connector, executor.

### Protocol

The wire communication contract used to express generation requests and responses (`openai-chat` or `anthropic-messages`).

_Considered_: Adapter, dialect.

### Capability

A feature supported by a route, such as native JSON schema enforcement, tool calling, image input, or temperature control.

_Considered_: Feature flag, model trait.

### Catalog

A collection of known models with their provider identity, allowlist eligibility, and optional capabilities.

_Considered_: Registry, inventory.

### Structured Output

A generated value constrained and validated against a caller-defined schema.

_Considered_: Object generation, typed completion.

### Structured Mode

One of the strategies used to elicit schema-conforming structured output from a route, ordered from strictest native enforcement to prompt-guided extraction.

_Considered_: Output strategy, schema mode, capability ladder.
