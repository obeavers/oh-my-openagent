# atomic-broker

The broker is an authenticated, same-user local daemon for one canonical Atomic repository and identity environment. OpenCode, Senpi and Codex connect through its client. All filesystem and socket access follows the user-scoped enable check.

| Directory | Responsibility |
|---|---|
| `src/client` | Direct or broker connection, command transport, admission and spool |
| `src/protocol` | Request and reply contracts, error translation and endpoint identity |
| `src/server` | Daemon ownership, caches, dispatch exclusion, durable journal, recovery and shutdown |
| `src/transport` | Reactor and libatomic transports, their probes, and the selection that falls back to the CLI |

Hold the repository dispatch slot, repository mutation lock, then checkout gate. Never retry a written mutation after a disconnected socket. Do not replay a known uncertain failure. Reconcile orphaned in-flight entries against the session and lifecycle before another dispatch. Repair is diagnostic only. A transport other than the CLI is used only after it answered reads on the repository exactly as the CLI did; libatomic is loaded when the user config asks for `auto` (the default) or `napi`, and `auto` quietly falls back to the CLI if libatomic is unavailable or fails parity verification.

Verify: `bun test packages/atomic-broker packages/atomic-core packages/daemon-core`.
