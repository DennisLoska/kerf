# ADR-0003: Portable Structured Output with Caller-Owned Validation

## Status

Accepted

## Context

Consumers such as `lothendil` and `telos` validate structured JSON outputs with Zod (across Zod v3 and v4), while `basho` and external open-source users may use Valibot, ArkType, Ajv, or plain TypeScript guards. Pinning a validation library as a runtime or peer dependency creates version conflicts and bloat.

## Decision

`completeObject()` accepts a `StructuredSchema<T>` consisting of `{ name, jsonSchema, validate(value) }`. Kerf handles the capability downgrade ladder (`json_schema` -> `json_object` -> `prompt`), JSON extraction, and error typing (`invalid_output`), while the caller supplies the JSON Schema and validator callback.

## Consequences

- Zero validation-library runtime or peer dependency in `kerf`.
- Compatible with Zod v3/v4, Valibot, Ajv, and custom validators without adapter lock-in.
- Callers write a 3-line wrapper (or thin helper) to pass their validator into `completeObject()`.
