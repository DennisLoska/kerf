# Provider Contracts and Failure Isolation Implementation Plan

> **For agentic workers:** REQUIRED SKILL: invoke the dispatch skill via the skill tool to implement this plan task-by-task. Execution is subagent-driven only: never execute inline. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Kerf satisfy its supported Provider contracts and normalize route-local failures without compromising Fallback, Cooldown or caller safety.

**Auto-approved:** `auto-approve: true`

**Architecture:** Prepare provider-specific metadata in RuntimeProvider and normalize errors at the Transport seam, reusing both existing Protocols. Router owns session lifetime and Route/Attempt policy; custom Transport's interface remains unchanged.

**Tech Stack:** TypeScript, Node, OpenAI SDK, Fetch, Vitest, GitHub Releases.

## Task 1: Provider contracts and failure isolation

Files: `src/providers/index.ts`, `src/providers/opencode-go.ts`, `src/transports/http-errors.ts`, `src/transports/openai-chat.ts`, `src/transports/anthropic-messages.ts`, `src/router/router.ts`, `src/types.ts`, `src/cooldowns/file.ts`, `README.md`; create `tests/providers/contracts.test.ts`; modify existing `tests/providers/opencode-go.test.ts`, `tests/transports/http-errors.test.ts`, `tests/router/complete.test.ts`, `tests/router/stream.test.ts`, `tests/cooldowns/file.test.ts` as needed. Preserve glossary terms Router, Route, Attempt, Retry, Fallback, Cooldown, Quota Scope, Transport, Protocol, Pinned Route, Deadline.

- [ ] Tester: write public Router red tests using deterministic recording fetch and fake Transport fixtures. Go both Protocols: implicit opaque nonempty Router-lifetime session across complete, stream, concurrent calls and retries, separate Router isolation, request/provider overrides, explicit session then original default, user-agent precedence, no quota-driven rotation, no cross-provider metadata; completeObject, refreshed Catalog, status probe where applicable. Replace obsolete test expecting missing default session. Exact top-level and nested structured MissingSessionID HTTP 400 maps to configuration; GoUsageLimitError 429 (Retry-After, bounded cooldown, successful Fallback and subsequent cooldown skip) maps to rate_limited. Include stream pre-output error events, after-visible partial stream, cancellation, genuine unknown 400 and message-only/near-match codes, non-Go exact Go code, custom Provider id vs actual kind. No raw error body, secrets or generated session in hooks/errors.
- [ ] Tester: audit/test matrix for openai Chat, anthropic Messages, OpenAI compatible, LM Studio, Go Chat and Go Messages, custom Transport. Verify endpoint/auth/version/defaults, caller header priority/reserved headers, complete/stream response normalization, completeObject/Catalog/probe contracts where supported, passive calls network-free, local credential convention; HTTP 400/404/422, 401/403, 408, 429, 500/503/529 existing mapped semantics. No live credentials/network calls. Preserve custom interface and typed error handling.
- [ ] Tester: verify Fallback and Cooldown independent using default vs explicit auth/config and rate limits, pinned Route and opt-in fallback, maxAttempts, no newly retryable auth/config, quota scopes, bounded Retry-After, strict Go Protocol mapping, config/caller validation pre-attempt terminal, generic HTTP 400 terminal under defaults; preserve existing explicitly configured policies (do not silently remove an existing opt-in). Partial streams and cancel/global deadline terminal. File CooldownStore roundtrip opt-in auth/config if currently accepted by policy but not persisted. Use existing structured output, provider deadline, redaction and transport tests.
- [ ] Run npm ci, then targeted npx vitest run tests/providers tests/transports tests/router tests/cooldowns. Expected red: implicit session/user agent absent, Go 400 misclassified, opt-in auth/config cooldown ignored if applicable. Fix fixture issues, not production. Leave unstaged red tests.
- [ ] Implement: allocate stable opaque default once per Router; pass into RuntimeProvider; Go kind only, nonempty request session > provider session > default; stable across all runtime transport construction including discovery/probe; default Kerf user agent, preserve explicit values. Do not mutate config or forward generated headers outside Go. No credentials in default generation.
- [ ] Implement: pass internal provider-kind context to both Protocol Transports; exact structured known errors in HTTP and SSE, preserve existing generic status mapping and Retry-After. Only Go-specific classification on actual Go kind (not id/URL/message substring); configuration on MissingSessionID 400, rate_limited on Go 429; preserve safe redaction. Associate attempt-time strict Go Protocol configuration failures with Route. Keep global validation, custom interface and existing generic behavior.
- [ ] Implement: preserve policy defaults and explicit opt-ins. If cooldownOn includes auth/config but is silently ignored, support independently of Retry and extend persisted reasons. Keep actual caller validation terminal and default malformed-provider 400 terminal; no blanket 400 fallback. Preserve maxAttempts, cooldown scope/cap, deadlines, Pinned Route, partial stream and cancellation.
- [ ] README: describe session lifetime and override semantics, provider-specific behavior and complete provider/protocol/custom audit, independent fallback/cooldown options (no new retry eligibility), docs links and consumer compatibility.
- [ ] Verify targeted tests green, npm run typecheck, npm run lint, npm run test:coverage, npm run build, npm pack --dry-run, npm run verify:package. Commit tests/implementation/docs together: fix: enforce provider contracts and isolate route failures. Separate spec and quality reviews.

## Task 2: release metadata

Files: `package.json`, `package-lock.json`.
- [ ] npm version 0.1.1 --no-git-tag-version --ignore-scripts; only root versions change.
- [ ] npm run verify:package and npm pack --dry-run; expected kerf-0.1.1.tgz.
- [ ] Commit chore: bump version to 0.1.1. Separate spec and quality reviews; final task review.

## Controller verification and release

- [ ] Tester verifies typecheck, lint, full coverage suite, build, package verification including Bun where available. PR CI Node 22/24, Bun; council review exact final HEAD, fix accepted findings; merge once actual CI green.
- [ ] Build from exact merged commit in clean checkout: npm ci, npm run build, npm run verify:package, npm pack, sha256sum kerf-0.1.1.tgz. Create annotated v0.1.1 tag at merged SHA; GitHub Release with tarball, matching v0.1.0 precedent (no npm registry publish).
- [ ] Confirm release tag remote resolves to merged SHA; download published asset and verify matching checksum; install URL in temporary isolated consumer with npm install --no-audit --no-fund; test ESM import plus custom/mock complete and stream and npm ls kerf --depth=0. No production probes.
- [ ] Send origin thread PR, merged SHA, release tag/asset URL, checksum, verified tests, CI and council, package-install verification, any blockers. No consumer changes.
