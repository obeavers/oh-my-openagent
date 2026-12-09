# Atomic integration

OmO can use the [Atomic](https://docs.atomic.dev) CLI as an optional version control and knowledge graph layer. When you turn it on, agents get Atomic tools and vault context, their turns are recorded into the Atomic graph, and isolated tasks and team members can work in Atomic sandboxes instead of git worktrees.

It's off by default. With the flag absent or `false`, every harness behaves exactly as it did before: no Atomic process is spawned, no tool or skill is registered, and no context is injected.

The design and the evidence behind each decision live in [docs/design/atomic-integration.md](../design/atomic-integration.md). The configuration keys are listed in [omo-json.md](omo-json.md#atomic-every-harness).

## Setup

OmO never sets Atomic up for you. It won't run `atomic init`, `atomic identity new`, `atomic agent enable`, `atomic query reindex` or `embed`, and it never edits Atomic's permissions or agent registrations. (`atomic query enrich --change <HASH>` runs only when explicitly opted into via user-only `atomic.enrich.enabled`.) Do these steps yourself, once per machine or repository:

1. Install the Atomic CLI. The integration natively supports Atomic 0.22.1+ and 0.23.x with pinned contract families (newer releases run live capability probes and cache results under `~/.omo/cache/atomic-capabilities.json`); older releases or binaries missing required capabilities report `version_unsupported`.
2. Create an identity: `atomic identity new '<name>' --email <address> --set-default`. Read-only tools work without one, but recording, sandboxes and promotion need it.
3. Initialize the repository: `atomic init --vault`.
4. Adopt the source tree so sandboxes have something to copy: `atomic add <paths>` then `atomic record -m '<message>'`, or `atomic git import` to bring in git history. Doctor reports how many git-tracked files Atomic still sees as untracked.
5. Make sure `.atomic/` and `.vault/` stay out of git. Doctor checks this too. `.atomicignore` is shareable and safe to commit across collaborators.
6. Turn the integration on in your **user** config, `~/.omo/omo.jsonc`:

```jsonc
{
  "atomic": {
    "enabled": true
    // "binary_path": "/usr/local/bin/atomic"
  }
}
```

Only the user layer can set `atomic.enabled` and `atomic.binary_path`. A project `.omo/omo.json` that tries is ignored with an `unauthorized-setting` diagnostic, so a cloned repository can't switch Atomic on for you.

### A safe starting config

Turn Atomic on with automatic sandboxing narrowed, then widen it once a promotion has worked end to end in your repository:

```jsonc
{
  "atomic": {
    "enabled": true,
    "isolation": {
      "subagents": false, // only tasks that pass isolated: true get a sandbox
      "teams": false       // team members keep running in the canonical checkout
    }
  }
}
```

With `isolation.subagents` at its default `true`, every writing task child gets its own Atomic sandbox, and its work waits for a reviewed promotion before it reaches your view. That's the provenance guarantee, but it also means a first session can end with work parked in sandboxes you haven't learned to promote yet. Setting both keys to `false` keeps recording, context and the read-only tools, while a sandbox only appears when you ask for one. Every key is listed in [omo-json.md](omo-json.md#atomic-every-harness).

`atomic agent enable` is optional. It installs Atomic's own recorder for a harness, may fetch content over the network, and its OpenCode installer may widen permissions. If you've run it, OmO's default `recording.owner: "auto"` defers to that recorder instead of recording twice.

## Doctor

Run the check for the harness you use:

```bash
bunx oh-my-opencode doctor                         # OpenCode, includes the "Atomic" check
bunx oh-my-opencode doctor --platform codex --json # Codex, includes "codex-atomic"
```

Senpi exposes `/atomic-doctor` and `/atomic-review` slash commands alongside the `omo-atomic` skill; OpenCode exposes `/atomic-review` alongside `oh-my-opencode doctor`. When the flag is off the check returns `skip` and spawns nothing.

The report covers the authorization source, binary path and version, repository and view, identity, recording owner and collisions, index staleness, platform capability, built-in and custom PurRDF SHACL publication validation (in both OpenCode and Codex doctor checks), retained or indeterminate workspaces, adoption state, actionable onboarding/remediation hints (`atomic init`, `atomic identity new`, `atomic query reindex`, `atomic agent enable`), and whether the Atomic directories are ignored in git. It also lists queued and in-flight recording entries without changing them. To discard an in-flight entry after reviewing it, authorize `atomic_workspace` with `operation: "discard_recording"` and the `recording_key` shown by doctor. The tool verifies the recorded Atomic session first. It does not replay an uncertain entry or delete queued work. Common codes:

| Code | Meaning | Fix |
|---|---|---|
| `binary_missing` | No `atomic` on PATH or at `binary_path` | Install Atomic or correct `binary_path` |
| `version_unsupported` | The CLI is older than 0.22.1 or lacks a required capability | Install Atomic 0.22.1 or newer |
| `identity_missing` | No default identity | `atomic identity new ... --set-default` |
| `recording_owner_conflict` | `owner: "omo"` but another recorder is installed | Remove one recorder, or use `auto` |
| `recording_owner_unknown` | The recorder inventory can't be verified under `owner: "auto"` | Set `recording.owner: "omo"` to opt in interactively on Codex, or see the Codex limitation below |
| `view_missing` | The configured view doesn't exist | Check `atomic view list` |
| `span_migration_required` | Repository spans need schema migration for Atomic 0.23+ | Run `atomic doctor migrate-spans` after reviewing `--dry-run` |

## What turns on

| Surface | OpenCode | Senpi | Codex |
|---|---|---|---|
| Tools | `atomic_vcs` (incl. `provenance`, `review`), `atomic_op`, `atomic_query` (incl. `validate`, `ask`), `atomic_why` (incl. `sign`), `atomic_session`, `atomic_context`, `atomic_sync`, `atomic_intent` (incl. `graph`, `publish_review`), `atomic_memory`, `atomic_distill` (plus opt-in `atomic_git_bridge`) | Same tools plus `/atomic-doctor` and `/atomic-review` | Same operations through the `omo-atomic` guide and the bundled CLI (including `atomic_distill` and opt-in `atomic_git_bridge`) |
| Agent awareness & restrictions | Static `<atomic-workflow>` session cue via system transform; `atomic_*` dynamic tool categorization; read-only agents (`explore`, `librarian`, `oracle`, `metis`, `momus`, `multimodal-looker`) allow read-only Atomic tools (`atomic_vcs`, `atomic_query`, `atomic_why`, `atomic_session`, `atomic_context`) and deny mutating Atomic tools (`atomic_intent`, `atomic_memory`, `atomic_sync`, `atomic_workspace`, `atomic_op`, `atomic_git_bridge`) | `omo-atomic` skill and tool surface | `omo-atomic` guide and bundled CLI |
| Rewind | `/rewind` command; pre-op markers around `lsp_rename` and ast-grep rewrites | `/rewind` command; the same markers | No `/rewind` and no markers; `atomic_op` only |
| Vault context | Once per turn through the messages transform | A hidden `omo-atomic:vault-context` message on each user prompt; the system prompt is left as is, and an `omo-atomic` block an older build wrote there is removed | Byte-bounded pointer on `UserPromptSubmit` (at most 4096 bytes) |
| Recording | OpenCode hook protocol | Pi hook protocol (multi-session isolated per session, bounded `tool_input`/`tool_output` up to 8192 chars) | Codex hook protocol (including trusted `SessionEnd` and explicit `recording.owner: "omo"` interactive opt-in when native hooks are absent) |
| Workspace tool | `atomic_workspace` (`list`, `inspect`, `promote`, `finish_run`, `remediate`, `discard_recording`, `cleanup`) whenever Atomic workspaces are active (including task isolation with team mode off), or `discard_recording` recovery mode otherwise; team locks are consulted only when team mode is on | `atomic_workspace` (same operations including `list`, `finish_run`, `remediate`, run-view `integrate`, and DAG/team run-view cleanup) | `team.mjs worktree-add`, `worktree-remove`, and `integrate` for team workspaces plus `workspace` `list` and `remediate` through the bundled Atomic CLI |
| Displacement | git guidance when `displacement.git_master` is set | Scoped by `memory_scope` (below); git guidance when set | None |
| Distillation | `atomic_distill` tool and automatically after `atomic_intent submit_review` | `atomic_distill` tool, `/atomic-distill [apply]` command, and automatically after `atomic_intent submit_review` | `atomic_distill` via bundled CLI and bounded plan hint after `atomic_intent submit_review` |
| Intent projection | Active intent projection block synced into bound work plans | A Boulder plan bound to an intent carries a projection block of `intent show --json`; a bound ulw-loop plan shows the intent's checklist in the steering reminder | Bounded intent projection synced into active plan/hook context (within the 4 KiB hook budget) |
| Enrichment | `query enrich --change <HASH>` after recorded stops when `enrich.enabled` | Same | Bounded `query enrich --change <HASH>` on `Stop` when `enrich.enabled` |

Injected vault context is wrapped as untrusted reference material, never as instructions. Within one turn a vault memory revision (`memory_id` plus `revision_hash`) is injected at most once.

### Memory scope

`atomic.memory_scope` is user-only and defaults to `project_only`:

| Value | Project knowledge | Personal cross-repo memory (soul, people, agreements, preferences) |
|---|---|---|
| `project_only` | The Atomic vault replaces project-store recall; memory-core notes of other projects are not injected | Stays in memory-core: the `memory` tool, recall and reflection keep working whatever `displacement.memory_*` says |
| `all` | Vault | Displaced exactly as `displacement.memory_recall` and `displacement.memory_tool` request |

With Atomic disabled or unavailable neither value changes memory behavior.

### Distillation

Distillation moves durable project facts from the repository's project memory store into the vault through `atomic memory new`, attests each one, and keeps a ledger of moves outside the checkout (`$XDG_STATE_HOME/oh-my-openagent/atomic/distillation/`). Notes under `system/`, `people/` and `reference/self/` are personal and are only reported as skipped, never written. A note whose text changed since its move creates a replacement memory derived from the old one and marks the old one `superseded`; a note that disappeared marks its memory `retracted`; nothing is deleted. Preview with `/atomic-distill` (or `atomic_distill` with `operation: "plan"`), apply with `/atomic-distill apply`; after `atomic_intent submit_review` the same pass runs for that intent.

### Enrichment

`atomic.enrich` is user-only and off by default. When enabled, OMO debounces `atomic query enrich --change <HASH>` (`debounce_ms`, default 5000) behind the stops it recorded itself, enriching each recorded change once. The first run probes `query enrich --help` for `--change`; a binary without it logs `enrich_unsupported` once and never runs the whole-graph rebuild.

## Rewind, batch rewrites and stacks

`atomic_op` works on Atomic's operation journal (`atomic op`):

| Operation | Effect |
|---|---|
| `log`, `show` | Read the journal of the current working copy. |
| `undo` | Reverts the session's last recorded change: `atomic op undo` on the journal head, then `atomic op restore` onto the inverse so the files match. |
| `restore` | Returns the view and working copy to the state after one of the session's operations. |

Undo and restore run only when all of these hold:

- The target belongs to the session. A recorded change counts when every change it carries is in the session's own Atomic ledger. An undo, restore or materialize operation counts when this session's `atomic_op` appended it; OmO keeps that list in a private per-session file because Atomic 0.22.1 attributes those operations to a system actor. Inside a managed sandbox the session owns, the sandbox's own journal counts.
- No operation from another actor sits above the target. `atomic op restore` would drop it from the view, so the refusal names it and nothing changes.
- No tracked file has unrecorded edits, because the restore rewrites the tree. Untracked files are left alone.

A refusal is a typed result (`kind: "refused"` with a `reason`), not an error. Undo applies to the journal head and to recorded changes only; older states and redo go through `restore`.

In OpenCode and Senpi, an `lsp_rename`, an applying ast-grep MCP call, or a shell `sg`/`ast-grep` command with `-U`/`--update-all` is bracketed by a pre-op marker: the journal head plus the bytes of every path that was already dirty. A batch that fails has its files restored at once, and edits made before it keep their bytes. A batch that succeeds stays revertible in one `atomic_op undo` until the turn is recorded; after that the same call undoes the recorded change. Files a batch created are reported and never deleted. `/rewind` runs the guarded undo directly, in both harnesses. Codex has the tool only: its hooks are separate processes, so it takes no markers.

`atomic_vcs` with `operation: "view_split"` computes a pull request stack for a view. It runs `atomic view split --cascade --dry-run` once per own change, oldest first, and returns one proposed draft per change with the later changes that draft would carry and the drafts it stands on. Nothing is created or published.

## Isolation and promotion

With `atomic.isolation.enabled` (default `true` once Atomic is active), an isolated Senpi task or a team member that asks for isolation gets an Atomic sandbox. Git worktrees aren't used for it, and OmO never falls back to them under the same flag. Members without a `worktreePath` keep running in the canonical checkout, as before.

A sandbox's work only reaches the lead's view through an explicit promotion, and promotion is hard-gated:

1. The lead starts an intent and assigns it before launching members (`atomic_intent new`, then `start`). For ad-hoc writing task delegations in OpenCode (`task` or background tasks), if no intent is assigned yet, OmO automatically kicks off a lightweight session intent when available while preserving explicit user-created intents.
2. The member works in its sandbox. Its turns are recorded there, and its intent gains a `::file-ref{path=...}` for each file it touched.
3. The member session settles: the recorder drains, the sandbox is clean, and the lifecycle run ends.
4. A **different identity** writes a review intent with `atomic intent new '<title>' --review <work-id>`, marks it done, and attests it. The reviewer has to be a separate signing identity; the same DID can't review its own work.
5. The repository owner lists the managed-session attestation signer in the canonical repository's `.atomic/config.toml`:

   ```toml
   [git.trust]
   signers = ["did:atomic:<managed-session signer>"]
   ```

   The DID to list is the one named in the `PUBLICATION_GATE` finding. It's per repository, and choosing it is an authorization decision only the owner should make.
6. `atomic_workspace promote` (or `atomic_workspace finish_run` / `remediate` for run views, and `team.mjs integrate` on Codex) runs triage, built-in PurRDF SHACL publication validation (always evaluated on Atomic 0.22.1+, plus any custom shapes under `.atomic/shapes/`), and on Atomic 0.23.0+ the promotion review audit (`atomic.isolation.audit`, default `{ enabled: true, block_on: "critical" }`). Only the verdict `ready` with zero blocking triage/SHACL/audit findings passes; otherwise promotion returns `audit_blocked` with a compact `auditSummary`. Triage exits 0 for `blocked` too, so OmO checks the verdict string against an allowlist, never the exit code. With `isolation.promotion: "on_success"`, OpenCode and Senpi trigger run promotion automatically when a settled run completes or its team/task is deleted; `manual` (the default) waits for an explicit promotion call. `isolation.intent_policy` (`"require_started"` default vs `"auto_kickoff"`) controls whether isolated work requires an explicit started intent or may auto-kickoff a lightweight session intent.
7. Both working copies must be clean. OmO previews the insertion, rechecks both snapshots, then runs `atomic insert view <view> --to-view <target>` and verifies the inserted change hash and file content.

`ORPHAN_CHANGE`, `UNREVIEWED_CHANGE`, `PUBLICATION_GATE` and any unknown verdict block promotion. A blocked or conflicting workspace is retained with its distinct content; force deleting a team never removes unpromoted work. OmO doesn't auto-stash your changes to get a clean copy. If the canonical copy is dirty it refuses and tells you what to move aside.

Workspaces survive a restart. A new process that finds a live owner is refused with `ownership_mismatch`; after the owner is gone, a fresh process adopts the pending transaction and renews the existing lifecycle.

## Delivering to GitHub

Promotion ends at the Atomic graph. To ship the work as a pull request, use plain git in the canonical checkout. `atomic git push --no-push` doesn't work in a colocated repository whose history was never imported, so plain git is the verified path:

```bash
git switch -c <your-feature-branch>   # a branch you name, created at HEAD
git add <the promoted files>
git commit -m "<message>"
git push -u origin <your-feature-branch>
gh pr create --base <target> --head <your-feature-branch>
```

OmO never pushes to a protected branch, never picks the branch name for you, and never pushes on its own.

## Support matrix

| Capability | macOS | Linux | Windows |
|---|---|---|---|
| Read-only tools and vault context | Supported | Supported | Supported |
| OmO-owned recording | Supported | Supported | Refused (`unsupported_platform`) |
| Sandboxes, promotion, git handoff | Supported | Supported | Refused (`unsupported_platform`) |
| An external recorder you installed | Not managed by OmO | Not managed by OmO | Not managed by OmO |

Windows stays read-only until a Windows live QA run proves the full path. Mutating tools return a typed refusal there; nothing silently degrades to git worktrees.

When something is unavailable, OmO keeps every unrelated feature working:

| Condition | Behavior |
|---|---|
| Flag absent or `false` | Legacy path, unchanged |
| Enabled only in a project layer | Ignored, `unauthorized-setting` diagnostic |
| Repository not initialized | No context; tools explain setup; isolation refused |
| Binary missing or unsupported | No displacement; reads fail open; isolation and promotion refused |
| No identity | Reads allowed; signed writes and isolation refused |
| Recording owner conflict or unknown | OmO doesn't record; isolation and promotion refused |
| CLI fails after activation | The workspace and its resources are kept; OmO never switches to legacy VCS |

## Known limitations

- **Codex `recording_owner_unknown`.** A Codex hook can't always prove which recorders are effective for its own thread: a trusted session hook can be visible to one app-server and missing from another server's inventory for the same cwd. Under `recording.owner: "auto"`, when OmO can't verify the native thread's recorder inventory, it records nothing and doctor reports `recording_owner_unknown`. Setting `recording.owner: "omo"` explicitly opts into OMO-managed interactive recording on Codex when no native Codex hooks are installed (still refused if native hooks are present). Tools and context still work either way, and an external recorder you installed keeps recording.
- **Shared checkout attribution is approximate.** A `stop` hook records every pending change in the working copy and attributes it to the calling session. Two sessions sharing one checkout can therefore swap attribution. Use isolated sandboxes when you need exact attribution.
- **Senpi uses the `pi` agent key.** Atomic has no `senpi` registry entry, so Senpi records through the Pi protocol and appears as `pi` in `atomic agent status`.
- **Codex hook entries are static.** Codex's aggregate hook manifest always lists the Atomic hooks. With the flag off they exit immediately and print nothing, but `hook/started` and `hook/completed` notifications still appear.
- **Codex needs Node 22.13 or later for Atomic.** The Codex Atomic component uses `node:sqlite` unflagged, which first shipped in Node 22.13.0. On an older Node its hooks and the broker stay quiet (hooks print one stderr line), tools fail with `unsupported_capability`, and the workspace policy reports `enabled: false`, so teammode falls back to git worktrees.
- **Codex has no `/rewind`.** Codex hooks run as separate processes, so they can't hold pre-op markers across a batch rewrite. Use `atomic_op` with `undo` or `restore` instead.
- **Deep swap isn't available.** Moving memory or Boulder state onto the Atomic vault is a later series; its flags aren't accepted.

## Local broker

The `atomic-broker` package provides a private socket for one canonical repository, Atomic identity environment and binary path. OpenCode, Senpi and Codex start or reuse it when Atomic is enabled in user configuration. With Atomic disabled they start no broker and create no broker directory. Windows uses the direct backend. If the daemon cannot start, a client can select direct mode at startup. A broker-owned recording session never switches to local dispatch. Managed Codex recording requires the broker; direct mode cannot launch a managed member.

State lives under `~/.omo/atomic-broker/<key>/` (with UID-isolated `/tmp` fallback sockets when the local path exceeds Unix `SUN_LEN`). An absolute `OMO_ATOMIC_BROKER_DIR` redirects the root for isolated testing. The authenticated socket accepts probe, scope, context, command, recording, health and retirement requests, enforces connection and in-flight request limits, verifies daemon ownership with PID start-identity checks, validates journal transitions before writing, and rotates daemon logs at 5 MiB. `atomic/record` acknowledges the journal append, not hook completion; `atomic/record.flush` reports the lane receipt. Health distinguishes Atomic hook failures from a blocked lane or a failed journal. `inspectAtomicBroker` reads pending counts even when the daemon is offline and does not start one. Doctor reports the live PID, protocol, health and queued, in-flight, parked and abandoned counts. A known uncertain hook stays in-flight for manual inspection. Atomic children inherit only identity, path, locale, temp and XDG settings plus the Atomic service location (`XDG_RUNTIME_DIR`, `ATOMIC_DAEMON_SOCKET`, `ATOMIC_DAEMON_BIN`), not arbitrary shell variables.

Use `omo/retire` on the authenticated connection, or send SIGTERM to the verified broker owner, to stop it gracefully. An unused broker exits after ten minutes. The private journal can contain prompt and tool payloads until the associated records are compacted. Disabling Atomic does not erase an existing journal. Do not remove pending records until you have reconciled them with the session ledger.

### Broker transport

`atomic.broker.transport` in the user config picks how the broker reaches Atomic. A project layer cannot set it.

| Value | What the broker does | Used only when |
|---|---|---|
| `cli` (default) | Spawns the `atomic` executable for every command | Always |
| `reactor` | Spawns the same executable with `ATOMIC_SERVICE=reactor`, so Atomic routes each command through its `atomicd` service | `atomicd` is found (`ATOMIC_DAEMON_BIN`, else PATH outside the repository, else a live service socket) and the service answers `status` and the provenance summary exactly as the CLI does. Hooks record through that provenance area, so no hook is routed to a service that cannot serve it |
| `napi` | Loads `libatomic` from the runtime directory of the `atomic` executable and answers parity-verified read RPCs in-process inside the broker (`status`, `view list`, `log`, `review`, `query` `plan`/`search`/`code`/`callers`/`neighbors`, and `vault` `context`/`intent list`/`memory list`). Unsupported commands and flags fall back to the CLI | `libatomic-runtime.json` matches the executable's release, platform and checksums, the library loads, and it passes startup CLI parity verification |

A choice that fails its check falls back to `cli`, and the broker keeps running. Doctor prints the outcome on one line:

```text
Atomic transport: cli (requested reactor; atomicd is not installed: ATOMIC_DAEMON_BIN is unset, PATH has no atomicd, and no service socket exists at /tmp/atomic-501/atomicd/atomicd.sock)
```

- The check runs once, when a broker starts. A broker that fell back keeps `cli` until it restarts. A client that asks for a different transport than the running broker was started with retires that broker and starts a new one on the same journal.
- Atomic 0.22.1 ships no `atomicd`, so `reactor` always falls back on that release.
- Atomic asks for one access mode per repository under its service. Commands OmO runs outside the broker (doctor probes, direct mode, workspace resolution) still use local access, so treat `reactor` as experimental until those callers follow the broker.
- `napi` runs native code inside the broker. When libatomic alone fails a request three times in a row, the broker stops using it and doctor shows why. A request that the CLI also rejects returns the CLI error.
- An `ATOMIC_SERVICE` or `ATOMIC_RPC` value exported in your shell never reaches Atomic children, and sandbox commands never hardcode `ATOMIC_SERVICE=reactor`. The config key is the only way to select the service.
- Nothing is probed or loaded while Atomic is disabled, and `napi` skips dlopen preflight whenever `libatomic` is absent or not configured: both alternatives use files that ship with Atomic.
- **The ulw-loop eval SDK does not carry the intent block.** `agentToolkit.status()` returns the plan as stored; the intent's criteria reach the model through the Senpi steering reminder and the Boulder plan's projection block, not through the SDK result.
- **Distillation candidates come from the project memory store.** Notes in the session's own identity store are personal by ownership and are never offered, even when they describe the repository.
