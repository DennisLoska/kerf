# ADR-0004: Daemonless Local Cooldown Persistence

## Status

Accepted

## Context

Multiple local processes (e.g., `telos`, `basho`, `art-attack`, CLI runs) share the same OpenCode Go subscription quota. Running a dedicated HTTP proxy daemon solely to share cooldown state adds operational overhead on both workstations and VPS hosts.

## Decision

Expose an asynchronous `CooldownStore` seam with two built-in implementations: `memoryCooldownStore()` (default, zero I/O) and `fileCooldownStore()` (opt-in JSON store under `${XDG_CACHE_HOME:-~/.cache}/kerf/cooldowns.json`). The file store uses an exclusive sibling lock file with bounded timeout, monotonic expiry merging (`Math.max`), `0o600` temp-file writes, and atomic rename, degrading gracefully to process-local protection on disk errors.

## Consequences

- Independent local processes share 429 cooldowns without running a daemon.
- Uses only `node:fs/promises`, `node:os`, `node:path`, and `node:crypto`, keeping Node >= 22.13 and Bun portability intact.
- Distributed multi-host cooldown coordination is explicitly deferred out of v1 (callers can inject a Redis/SQLite `CooldownStore` at the seam).
