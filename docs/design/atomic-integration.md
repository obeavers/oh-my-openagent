# Atomic integration: design and decisions

This is the permanent record of how OmO integrates the [Atomic](https://docs.atomic.dev) CLI and why. User setup and behavior are in [docs/reference/atomic.md](../reference/atomic.md). The integration was built as eleven stacked pull requests plus three evidence gates, all verified against Atomic 0.22.1 on macOS arm64.

## Goal

Give OmO agents an optional, user-authorized Atomic layer across OpenCode, Senpi and Codex: read-only graph and vault tools, bounded vault context, one recorder per session, and isolated sandboxes whose work reaches the lead only through a reviewed promotion. With the flag absent or `false`, every harness must stay exactly as it was.

## Architecture

- **`@oh-my-opencode/atomic-core`** (Core package) owns everything harness-neutral: a bounded process port with an injectable spawn, a typed client with a stable error taxonomy, capability probes, recorded 0.22.1 output fixtures, the context service, the recording coordinator, the `omo-atomic` skill source, and the workspace services (descriptors, repository lock, sandbox lifecycle, adoption, promotion, conservative sweep). No unit test needs an installed `atomic` binary.
- **Shared configuration** lives in `omo-config-core` as one top-level `atomic` block with `context`, `recording`, `isolation` and `displacement` sub-blocks. Each key landed with the first PR whose code honored it.
- **Adapters** stay thin. OpenCode wraps its existing `chat.message`, `event`, `tool.execute.*` and messages-transform handlers, registers `atomic_vcs`, `atomic_op`, `atomic_query`, `atomic_why`, `atomic_session`, `atomic_context`, `atomic_sync`, `atomic_intent`, `atomic_memory` and `atomic_workspace` (plus opt-in `atomic_git_bridge`), with `atomic_workspace` offering full workspace operations whenever Atomic workspaces are active (including task isolation with team mode off) and `discard_recording` recovery otherwise. Senpi adds one Atomic component with the same tools (including `finish_run`/`remediate` and run-view `integrate`), bounded `after-tool` input/output recording, per-session multi-session isolation, and a prompt block. Codex adds a standalone `atomic` component with hook manifests (including trusted `SessionEnd`), explicit `recording.owner: "omo"` interactive opt-in when native hooks are absent, a shipped bundled CLI (including `atomic_git_bridge`), and an `isolation.teams`-gated `workspace` operation in the teammode scripts.
- **Isolation** is a provider inside `atomic-core`, not an `IsolationBackend`. The git isolation backend detaches and rewrites `.git` and relocates the tree, which is invalid for an Atomic sandbox. Senpi gained a provider-discriminated workspace spec; team runtime state gained an optional `atomic_workspace` descriptor next to `worktreePath`.

## Decisions

| Question | Decision | Rejected alternative and why |
|---|---|---|
| Config shape | One top-level shared `atomic` block | Adding `atomic` to `task.isolation.backend`: that enum selects a clone strategy inside a git baseline, delta and merge pipeline |
| Who may enable it | Only the user layer may set `enabled` and `binary_path`; project layers can only narrow context limits | Any layer: a cloned repository could turn Atomic on |
| Recording ownership | Exactly one recorder per session. `auto` defers to a recognized Atomic-installed recorder, otherwise OmO records through `atomic agent hooks <agent> <verb>` | Always deferring: Atomic's recorder is absent in Senpi and needs a network fetch. Always recording: double records |
| Setup automation | OmO never runs `init`, `identity new`, `agent enable`, `query reindex` or `embed`; doctor prints the command (`query enrich --change <HASH>` runs only when explicitly enabled via user-only `atomic.enrich.enabled`) | Auto-initializing mutates a user's repository and identity store because a flag was set |
| Skill text | An original `omo-atomic` skill in this repository, registered only while active | Vendoring Atomic's skills: name collisions and extra license obligations |
| Isolation provider | In `atomic-core`, reusing only owner-marker and liveness helpers | Implementing `IsolationBackend` |
| Promotion | `atomic insert view` into the lead's view after a passing triage | Committing from inside a sandbox: its `.git` is a copy, not a worktree |
| Delivery to GitHub | Plain git on a user-named branch created at HEAD in the canonical checkout | `atomic git push --no-push` as the default: it needs an imported history (Gate A) |
| Windows | Read-only tools and context; mutation refused with a typed error | Falling back to git worktrees: silently changes provenance under the same flag |
| `displacement.git_master` default | `false` | `true`: Gate A showed Atomic can't create the git commit in a non-imported repository, so git guidance stays useful |
| Team isolation trigger | Opt-in, as before: only members that request isolation get a sandbox; `isolation.teams` is a boolean | Sandboxing every member whenever Atomic is active: a larger behavior change nobody asked for |
| Triage policy | Hard gate. Only `ready` with zero blocking findings passes; there's no `report` mode | `atomic.isolation.review: "report"`: weakens the provenance guarantee. Gate B2 showed the hard gate is reachable |
| Senpi agent key | The `pi` protocol and registry key | A new `senpi` key: Atomic has none, and the Pi hook payloads match |
| Codex static hook entries | Accepted. With the flag off the Atomic hooks exit silently; only `hook/started` and `hook/completed` notifications remain | An install-time `--with-atomic` switch: more installer surface for no behavior difference |
| Shared checkout attribution | Approximate, documented; use sandboxes for exact attribution | Refusing or auto-isolating non-isolated sessions: a behavior change |
| Delivery venue | Developed in the internal fork as a stacked series | Upstream proposal first: deferred until the series is complete |
| Deep swap | Not shipped; flags rejected | Accepting the flags early and refusing at runtime |

## Gate results

### Gate A: hook fixtures, git push, stop attribution

- Captured producer schemas and 18 exact stdin fixtures for the pinned integration packages (Codex 1.1.0, Pi 1.0.0, OpenCode 1.1.3). Atomic 0.22.1 accepted every call. OpenCode tool and idle events map to `before-tool`, `after-tool` and `stop`, called with `--foreground`; `session-idle` isn't a verb.
- In a colocated git repository with no import, `atomic git push --no-push` exited 4 with `CB-4B publication equivalence failed` and created no commit or trailers, even after `git add`. Plain git is the verified delivery path, and `displacement.git_master` defaults to `false`.
- One session's `stop` recorded both sessions' pending files and attributed the whole change to the caller, for all three agents. Shared checkout attribution is approximate.
- A fresh triage on recorded agent work returns `blocked` with `ORPHAN_CHANGE` and `PUBLICATION_GATE`.

### Gate B v1: lifecycle attachment

- In both `omo` and `external` owner modes, hook-recorded sessions inside a `--workdir` attached to the `agent lifecycle` run instead of opening a competing one.
- `lifecycle end` didn't record pending changes, so settlement must drain the recorder before ending the run.
- No passing verdict was reached, so isolation paused for a decision on the triage policy.

### Gate B2: hard-gated promotion

A complete promotion passed with no policy disabled and no override. What it took:

- A lead intent started on the target view, then a member file reference added and synced (`atomic vault sync`, then a targeted `atomic vault materialize --path` before marking the intent done).
- A distinct reviewer identity creating `--review <work-id>`, marking it done, attesting and verifying. An unsigned review still blocked with `UNREVIEWED_CHANGE`.
- The managed-session attestation signer listed under `[git.trust] signers` in the canonical repository's `.atomic/config.toml`. The policy is per repository.
- Clean working copies. Insertion refused a canonical copy with unrecorded vault files (`PRECONDITION_FAILED`); a reversible stash of an exact, known file set cleared it in the fixture. OmO doesn't auto-stash arbitrary user changes.
- Triage verdict `ready`, zero blocking findings. Triage exits 0 for `blocked` as well, so the verdict string is checked against an allowlist.
- `atomic insert view <view> --to-view dev` inserted exactly one change with the expected hash, and canonical content matched.

These results set the promotion workflow in the reference doc and settled the triage policy as a hard gate.

## Delivery

| Plan PR | Scope | Live proof |
|---|---|---|
| 1 | Shared schema and user-only authorization | Flag absent and `false` resolve identically |
| 2 | `atomic-core` process port, client, probes, fixtures | Unit suite with no binary installed |
| 3 | Context service, recording coordinator, `omo-atomic` skill | One genuine turn yields one recording |
| 4 | OpenCode adapter and doctor | Six tools only when active; zero spawns when off |
| 5 | Senpi adapter and displacement | Six tools plus `atomic_memory`; legacy `memory` tool absent |
| 6 | Codex component and doctor | Hook pairs on the app-server; pointer at most 4096 bytes |
| 7 | Workspace Core | Kill-during-phase recovery at every phase |
| 8 | Senpi isolated tasks and teams | Task, team, restart and conflict lanes |
| 9 | OpenCode team workspaces | Two promotions; partial rollback and conflict retained |
| 10 | Codex team provider | Managed member hooks; exact-hash insertion; V2 and external refused |
| 11 | Documentation and full regression | Disposable repository from sandbox to a feature-branch commit |

## Architecture series, Phases 0B to 6 (#46)

After the eleven plan PRs, a second series moved the integration onto an Atomic-native architecture, following Phases 0B to 6 of the 2026-11-28 Atomic port deep review. It landed on `dev` as one integration PR, #46, which carries twenty-nine series PRs merged in dependency order:

| Area | PRs | What landed |
|---|---|---|
| Gates and audits | #15, #17, #19, #20, #25, #26, #32 | Fork CI gates, guard audit registration, deterministic SIGKILL test, restored Senpi and Codex QA lanes |
| Recording and context | #16, #21, #24, #30, #38 | Ordered recording with pending health, cache-stable context tiers, stale-index marking, per-session file scoping, compaction context across harnesses |
| Read tools and intents | #22, #23, #31 | Read-only history and session tools, work trackers bound to one intent, typed intents with independent human review |
| Capability probes | #27 | Compatibility probed by capability and contract family instead of version only |
| Workspaces and promotion | #18, #29, #34, #35, #36, #37, #41 | Commutative promotion, SHACL publication gate, parent settlement into run views, intent completion gated on unsettled workspaces, writing task children isolated by default, remote and OCI handoffs, DAG nodes over run views |
| Broker | #28, #33, #40, #45 (PR 6-1) | Durable per-repository broker and transport seam, every harness on the broker, queued run integration with a remediation loop, reactor and libatomic transports behind a verified CLI fallback |
| Memory, rewind, git | #39, #42 (PR 6-4), #43 (PR 5-2), #44 (PR 5-3) | QA evidence pinned to view state, opt-in git causal bridge, scoped memory coexistence with distillation and enrich, transactional `atomic_op` with `/rewind` and computed PR stacks |

## Stabilization

A review of the landed series produced P0, P1 and medium findings. They're fixed in stacked PRs:

| PR | Scope | State |
|---|---|---|
| #47 | atomic-core and atomic-broker P0 correctness: SHACL gate on run promotion, context cache lookup, inbox quarantine, retryable `lock_timeout` | Merged |
| #48 | Codex: recorder check knows the bundled PostCompact hook, broker connect follows the active profile, `close()` aborts an in-flight connect, Node `>=22.13.0` | Merged |
| #49 | OpenCode and Senpi P0: no completion deadlock without team mode (`atomic_workspace` registered whenever workspaces are active), read-only agents and failed implicit spawns run unisolated | Merged |
| #50 | OpenCode P1: sandbox leaks, why card, batch rollback, sidebar status | Merged |
| #51 | Codex medium findings and ulw-loop Atomic hook wiring | Merged |
| #52 | OpenCode medium findings: sandbox binding, settle by realpath, context transform retries, doctor budgets | Merged |
| #53 | daemon-core, merge queue and broker reliability: lock TOCTOU, orphaned sockets, abortable connect | Merged |
| #54 | atomic-core edges, atomic boulder writes, Senpi ulw-loop host checkpoint | Merged |
| #55 | Atomic documentation alignment and drift cleanup | Merged |
| #57 | Post-merge CI fixes on `dev` | Merged |
| #58 | OpenCode run promotion (`isolation.promotion`, `finish_run`, `remediate`), usage ledger wiring, doctor `codex-atomic` diagnostics, and OpenCode Windows portability | Merged |
| #59 | Codex bundled `atomic` CLI shipping, `SessionEnd` hook trust, `isolation.teams` gating, full Codex Atomic CI test/typecheck coverage, and Windows NTFS lock recovery | Merged |
| #60 | `atomic-core` recording lock-timeout wake and separate timeout budgets, lease-renew backoff, SHACL violations in run promotion, `omo-run-*`/`omo-remediate-*` sweep, Unix process-group kill, and Windows portability | Merged |
| #61 | `daemon-core` and `atomic-broker` hardening: lock reclaim serialization, PID start-identity ownership, UID-isolated socket paths, atomic secret writes, journal pre-write validation, generation-scoped recovery, server caps, client reconnect, `libatomic` preflight, protobuf bounds, reactor circuit-breaker fallback, and Windows spool/compaction fixes | Merged |
| #62 | `boulder-state` `intent_id` mirror sync, `omo-senpi` multi-session Atomic isolation and bounded shutdown drain, `senpi-task` orphaned run-view cleanup and settle-only revival refusal, and Windows Senpi test portability | Merged |
| #63 | Post-hardening documentation sync across `atomic.md`, `omo-json.md`, `atomic-integration.md`, and `packages/atomic-core/AGENTS.md` | Merged |
| #64 | Windows CI portability fixes for `atomic-core` and `atomic-broker` test suites | In progress |
| #65 | `atomic-core` fresh-eyes wave: built-in PurRDF SHACL publication gate, generalized `queryValidate` and `queryAsk`, structured JSON `intent`/`memory` validation, `intentGraph`, multi-edge `atomicIntentRelations`, multi-intent `why`, signed provenance, `query_enrich` deduplication, and `>= 0.23` forward compatibility | Merged |
| #66 | `atomic-broker` and sandbox transport cleanup: removed hardcoded `ATOMIC_SERVICE=reactor` override in sandboxes, eliminated English error-string matching in reactor transport, skipped unnecessary `libatomic` preflight when unconfigured, and audited Windows gating | Merged |
| #67 | Harness parity wave: Senpi `finish_run`/`remediate`/run-view `integrate` and bounded after-tool I/O, Codex `atomic_git_bridge` and explicit `recording.owner: "omo"` interactive opt-in, OpenCode/Senpi new tool schemas (`provenance`, `validate`, `ask`, `sign`, `graph`), built-in SHACL doctor checks on OpenCode and Codex, and actionable onboarding hints | In progress |

## Deferred

- **PR 3-3, delegated reviewer** (`delegated_agent`). Deferred by decision D4.
- **PR 4-3, best-of-N.** Deferred by gate G9.
- **Reactor and napi transports.** They ship, but off by default (gate G2). An unverifiable choice falls back to `cli`, and Atomic 0.22.1 ships no `atomicd`, so `reactor` always falls back on that release.
- **Git publish through the bridge.** Blocked upstream: Atomic 0.22.1 can't project sandbox drafts, so `atomic_git_bridge publish` doesn't produce a git commit. Plain git stays the delivery path.
- **Codex `/rewind`.** Codex hooks run as separate processes and can't hold pre-op markers, so Codex has `atomic_op` only.

## Residual risks

- **Codex `recording_owner_unknown`.** Under `recording.owner: "auto"`, when a Codex hook can't verify its native thread's recorder inventory, OmO records nothing (tools, context and external recorders are unaffected). Setting `recording.owner: "omo"` explicitly opts into OMO-managed interactive recording when no native Codex hooks are installed.
- **Atomic is pre-1.0.** Output contracts are verified against 0.22.1; newer releases run through live capability probes and contract validation, while older releases or missing capabilities are refused.
- **Projection drift after insertion.** Atomic 0.22.1 sometimes projected a sibling sandbox as dirty after an insertion. OmO refuses the discrepancy and never reconciles it automatically.
- **Windows** has no live QA yet, so mutation stays refused there.
