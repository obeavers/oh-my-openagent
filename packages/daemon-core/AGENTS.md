# daemon-core

Host-neutral private IPC. No daemon starts at import. The server owns the startup lease until its authenticated self-probe completes. The caller supplies endpoint paths, protocol version, environment and daemon entry.

| Modules | Responsibility |
|---|---|
| endpoint-paths, private-files, file-lock, ownership | Endpoint identity, permissions and owner lease |
| auth-envelope, json-line, ping | Authenticated framed messages and liveness |
| ensure-running, spawn-detached | Bounded startup and background process execution |

Verify: `bun test packages/daemon-core`.
