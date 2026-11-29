# Atomic workspace Core

`createAtomicWorkspaceService` requires an authorized Atomic probe with mutation capability,
a configured identity, an explicit HOME and an adapter-owned recorder-health check. Initial
mutation support is macOS and Linux, with a runtime that provides `node:sqlite`. The service does
not activate a harness, author intents, change trust settings, stash files or switch the canonical
checkout. The adapter holds any team-state lock before calling the service.

## Ownership and recovery

The service writes schema-version-1 descriptors and a phase journal to
`~/.omo/atomic/state/<repo-key>/`. A sandbox lives at
`<sandbox-root>/<repo-key>/atomic-<id>/tree/` with its OmO owner marker in the parent.
The default root is `~/.omo/atomic/wt` when it shares the repository's filesystem.
Otherwise OmO selects a sibling `.atomic-sandboxes` on the repository's volume. Set
`atomic.isolation.sandbox_root` in the user config to select a private absolute path.
At a mount boundary without a same-volume sibling, allocation refuses and asks for a root.

With Atomic, task isolation and recording enabled, write-capable task children use their
own sandbox by default. `atomic.isolation.subagents: false` in the user config disables
that default. An explicit `isolated: false` shares the checkout and warns that attribution
is approximate. Read-only children share the checkout and report their parent session ID
without recording a turn. Project layers cannot set either isolation policy.
`prepare` returns the verified execution cwd only after recording the lifecycle ID.
Use `setChild` when the adapter has a process or host-session identity to persist. The adapter
must prove its child has stopped and drain its recorder in the callback to `stop` or `shutdown`.
Lease renewal failures degrade the workspace; expiry is not authorization to remove its work.

`load` and `sweep` read registered descriptors for one canonical repository, not arbitrary
directories or legacy isolation roots. `cleanup` can retry directory and view removal, but cannot
discard changed work. A failure with no safe reconciliation path leaves the original descriptor
and journal available. In particular, do not force-retry `promoting` or `indeterminate`. Inspect
the running processes, both graph histories and both trees before a manual repair.

Atomic 0.22.1 retains a sandbox's view selection even after the directory is removed. After
proving the sandbox is pristine or fully promoted, cleanup journals its proof, releases the
selection by switching **only the sandbox**, and revalidates ownership, lifecycle, source and
target state, and cleanliness before deleting the tree. It then deletes only the `atomic-` view
named in the descriptor. A crash between those steps can resume from `cleanup_pending`. There is
no supported CLI unregister step for the old working-copy registration; the service does not
edit Atomic's registry or on-disk database.

## Promotion and concurrency

Use `acquireRecordingLock` for cooperating recording hooks from any checkout of this repository.
Promotion compares full source and target history and view state, accepts only triage `ready`
with no blocking findings or orphaned changes, previews, rechecks both snapshots, then runs
triage again under the same repository lock immediately before insertion. The 0.22.1 CLI
supports `insert change --deps=false`, so only the approved full hashes are inserted. A supported
CLI that reports no exact-hash capability can use `insert view` only when candidate and source
delta sets agree and the review adds no dependency closure. OmO journals the probe and final
review. It checks the full target history and affected file projection after insertion. Mismatches
or uncertain mutation receipts preserve both workspaces and do not auto-retry.

**Precondition:** Do not run direct, non-OmO Atomic mutations against the repository or write
to either working copy while OmO is promoting or cleaning it. The repository lock serializes
cooperating OmO writers sharing the local HOME, not external CLI calls, editors or another
account. Such a writer can race the final review, verification or deletion even if the Merkle
snapshot did not change. The post-insert check detects mismatches; it is not a rollback or a
replacement for this precondition.
