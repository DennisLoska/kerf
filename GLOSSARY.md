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

### Ladder

An ordered sequence of provider IDs defining fallback priority when selecting a route.

_Considered_: Chain, priority list, cascade.

### Attempt

One execution of a generation request against a selected route.

_Considered_: Invocation, try.

### Fallback

Selection of a subsequent route on the ladder after an earlier route is ineligible or an attempt fails with a fallback-eligible error.

_Considered_: Failover, handoff, demotion.

### Cooldown

A bounded time interval during which a provider or quota scope is temporarily skipped for automatic selection.

_Considered_: Quarantine, circuit breaker, backoff.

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
