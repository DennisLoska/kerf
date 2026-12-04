# ADR-0001: Kerf Owns Normalized Types and Protocol Adapters

## Status

Accepted

## Context

Kerf routes requests across OpenCode Go, OpenAI, Anthropic, LM Studio, and OpenAI-compatible servers. OpenCode Go itself exposes two wire protocols (`openai-chat` and `anthropic-messages`) under one provider identity. Consuming applications (`basho`, `lothendil`, `telos`) need uniform messages, tool calls, streaming deltas, usage counters, and error codes without leaking vendor SDK types.

## Decision

Kerf owns its public request, response, stream-event, and error types. Internally, `OpenAIChatTransport` delegates wire execution to the `openai` npm SDK (with SDK retries disabled), while `AnthropicMessagesTransport` speaks native HTTP to the Anthropic Messages API.

## Consequences

- `openai` is the sole runtime dependency.
- OpenCode Go routes cleanly across both protocols with zero provider duplication.
- Kerf owns SSE parsing and message/tool/usage normalization for Anthropic Messages.
- Custom transports and unit tests implement one small `Transport` seam without mocking vendor SDK internals.
