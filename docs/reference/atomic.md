# Atomic integration

OmO can use the [Atomic](https://docs.atomic.dev) CLI as an optional version control and knowledge graph layer. When you turn it on, agents get Atomic tools and vault context, their turns are recorded into the Atomic graph, and isolated tasks and team members can work in Atomic sandboxes instead of git worktrees.

It's off by default. With the flag absent or `false`, every harness behaves exactly as it did before: no Atomic process is spawned, no tool or skill is registered, and no context is injected.

The design and the evidence behind each decision live in [docs/design/atomic-integration.md](../design/atomic-integration.md). The configuration keys are listed in [omo-json.md](omo-json.md#atomic-every-harness).

## Setup

OmO never sets Atomic up for you. It won't run `atomic init`, `atomic identity new`, `atomic agent enable`, `atomic query reindex`, `enrich` or `embed`, and it never edits Atomic's permissions or agent registrations. Do these steps yourself, once per machine or repository:

1. Install the Atomic CLI. The integration is pinned to the 0.22 output contracts; doctor reports `version_unsupported` for anything else.
2. Create an identity: `atomic identity new '<name>' --email <address> --set-default`. Read-only tools work without one, but recording, sandboxes and promotion need it.
3. Initialize the repository: `atomic init --vault`.
4. Adopt the source tree so sandboxes have something to copy: `atomic add <paths>` then `atomic record -m '<message>'`, or `atomic git import` to bring in git history. Doctor reports how many git-tracked files Atomic still sees as untracked.
5. Make sure `.atomic/`, `.vault/` and `.atomicignore` stay out of git. Doctor checks this too.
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

`atomic agent enable` is optional. It installs Atomic's own recorder for a harness, may fetch content over the network, and its OpenCode installer may widen permissions. If you've run it, OmO's default `recording.owner: "auto"` defers to that recorder instead of recording twice.

## Doctor

Run the check for the harness you use:

```bash
bunx oh-my-opencode doctor                         # OpenCode, includes the "Atomic" check
bunx oh-my-opencode doctor --platform codex --json # Codex, includes "codex-atomic"
```

Senpi reports the same Core diagnostic through its Atomic component and the `omo-atomic` skill. When the flag is off the check returns `skip` and spawns nothing.

The report covers the authorization source, binary path and version, repository and view, identity, recording owner and collisions, index staleness, platform capability, retained or indeterminate workspaces, adoption state, and whether the Atomic directories are ignored in git. Each problem prints the command that fixes it. Common codes:

| Code | Meaning | Fix |
|---|---|---|
| `binary_missing` | No `atomic` on PATH or at `binary_path` | Install Atomic or correct `binary_path` |
| `version_unsupported` | The CLI isn't a supported 0.22 build | Install a supported version |
| `identity_missing` | No default identity | `atomic identity new ... --set-default` |
| `recording_owner_conflict` | `owner: "omo"` but another recorder is installed | Remove one recorder, or use `auto` |
| `recording_owner_unknown` | The recorder inventory can't be verified | See the Codex limitation below |
| `view_missing` | The configured view doesn't exist | Check `atomic view list` |

## What turns on

| Surface | OpenCode | Senpi | Codex |
|---|---|---|---|
| Tools | `atomic_vcs`, `atomic_query`, `atomic_context`, `atomic_sync`, `atomic_intent`, `atomic_memory`, `atomic_op` | Same tools | Same operations through the `omo-atomic` guide and the bundled CLI |
| Rewind | `/rewind` command; pre-op markers around `lsp_rename` and ast-grep rewrites | `/rewind` command; the same markers | `atomic_op` only |
| Vault context | Once per turn through the messages transform | System prompt block | Byte-bounded pointer on `UserPromptSubmit` (at most 4096 bytes) |
| Recording | OpenCode hook protocol | Pi hook protocol | Codex hook protocol |
| Workspace tool | `atomic_workspace` (needs team mode) | `atomic_workspace` | `team.mjs workspace` operation |
| Displacement | git guidance when `displacement.git_master` is set | Legacy memory recall and the `memory` tool by default; git guidance when set | None |

Injected vault context is wrapped as untrusted reference material, never as instructions.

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

1. The lead starts an intent and assigns it before launching members (`atomic_intent new`, then `start`).
2. The member works in its sandbox. Its turns are recorded there, and its intent gains a `::file-ref{path=...}` for each file it touched.
3. The member session settles: the recorder drains, the sandbox is clean, and the lifecycle run ends.
4. A **different identity** writes a review intent with `atomic intent new '<title>' --review <work-id>`, marks it done, and attests it. The reviewer has to be a separate signing identity; the same DID can't review its own work.
5. The repository owner lists the managed-session attestation signer in the canonical repository's `.atomic/config.toml`:

   ```toml
   [git.trust]
   signers = ["did:atomic:<managed-session signer>"]
   ```

   The DID to list is the one named in the `PUBLICATION_GATE` finding. It's per repository, and choosing it is an authorization decision only the owner should make.
6. `atomic_workspace promote` (or `team.mjs workspace integrate` on Codex) runs triage. Only the verdict `ready` with zero blocking findings passes. Triage exits 0 for `blocked` too, so OmO checks the verdict string against an allowlist, never the exit code.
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

- **Codex `recording_owner_unknown`.** A Codex hook can't always prove which recorders are effective for its own thread: a trusted session hook can be visible to one app-server and missing from another server's inventory for the same cwd. When OmO can't verify the native thread's recorder inventory, it records nothing and doctor reports `recording_owner_unknown`. A cwd or manifest scan never counts as proof. Tools and context still work, and an external recorder you installed keeps recording.
- **Shared checkout attribution is approximate.** A `stop` hook records every pending change in the working copy and attributes it to the calling session. Two sessions sharing one checkout can therefore swap attribution. Use isolated sandboxes when you need exact attribution.
- **Senpi uses the `pi` agent key.** Atomic has no `senpi` registry entry, so Senpi records through the Pi protocol and appears as `pi` in `atomic agent status`.
- **Codex hook entries are static.** Codex's aggregate hook manifest always lists the Atomic hooks. With the flag off they exit immediately and print nothing, but `hook/started` and `hook/completed` notifications still appear.
- **Deep swap isn't available.** Moving memory or Boulder state onto the Atomic vault is a later series; its flags aren't accepted.
