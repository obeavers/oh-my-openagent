# atomic-core

Harness-neutral integration with the optional [Atomic](https://github.com/atomicdotdev/atomic) CLI.
Adapters reach Atomic only through this package and only after the user enables `atomic` in the
user-scoped `omo.json` (see `omo-config-core` `resolveOmoAtomicPolicy`).

## Boundaries

- Depends on `omo-config-core`, `zod`, and the shared owner-marker and process identity modules
  in `isolation-core`. Never imports a harness adapter, never reads
  `process.env`, and never uses `Bun.*` process or file APIs (Node APIs only, so Node bundles work).
- Never runs `atomic init`, `identity new`, `agent enable`, `record`, `add`, index upgrades,
  canonical view switching or remote pushes. The only view switch is a verified owned sandbox's
  release during teardown. `op undo`, `op restore` and path-scoped `restore` run only behind the
  `atomic_op` guard and the batch markers; `view split` always carries `--dry-run`. No `run(args)` escape hatch is exported.

## Modules

| Module | Owns |
|---|---|
| `process.ts` | The injectable spawn port and its Node implementation: `shell: false`, `windowsHide`, concurrent stdout/stderr draining with a 2 MiB per-stream cap, Unix detached process-group termination (`SIGTERM` then `SIGKILL` after 1 s on timeout, abort or overflow), resolution only after `close` |
| `errors.ts` | `AtomicError` and the closed code list; retryability is false whenever side effects may have happened |
| `contracts/` | zod contracts for every wrapped JSON output, the stderr diagnostic forms, text parsers, version gate, hook verb tables |
| `client-runner.ts` | Capability admission and version gate before a command reaches the transport, outcome-to-error mapping, repository-relative path guard |
| `capabilities.ts` | Read-only help and isolated dry probes, shared per executable path and version |
| `transport.ts` | Single command execution port; the default CLI transport maps bounded process outcomes to typed errors |
| `recording-port.ts`, `recording-local.ts`, `recording-guard.ts` | Durable admission and flush contracts, direct host and repository mutation guard |
| `repository-locator.ts`, `environment.ts` | Marker walk and explicit child environment |
| `client*.ts` | Typed command groups (vcs, op, query, vault, intent, agent) assembled by `createAtomicClient` |
| `executable.ts` | Executable resolution: `binary_path`, else PATH without empty, relative or repository-internal segments |
| `probe.ts` | `probeAtomic`: `disabled`, `unauthorized`, `ready` or `unavailable` with a typed error |
| `context.ts` | Validated reference retrieval, session diagnostics and repository-wide cache invalidation |
| `recording*.ts` | Owner selection, native-hook admission, serialized dispatch through the adapter's checkout lock, and shutdown handoff |
| `workspace*.ts` | Private descriptors, operation journal, ownership verification, managed lifecycle, transient lease-renew retries, and conservative sweep (including stale `omo-run-*` / `omo-remediate-*` views) |
| `mutation-lock.ts`, `promotion.ts`, `run-promotion.ts` | Canonical repository exclusion, triage-gated insertion, and SHACL-gated run-view promotion with structured violations |
| `operation-input.ts`, `operations.ts`, `intent-workflow.ts` | Strict semantic tool inputs and vault workflows |
| `op-guard.ts`, `op-ledger.ts`, `op-operations.ts` | `atomic_op`: session ownership of journal operations, the foreign-operation refusal, and the undo and restore sequences |
| `op-transaction.ts` | Pre-op markers around batch rewrites: automatic restore of a failed batch and one-step undo of an unrecorded one |
| `view-stack.ts` | Computed pull request stack from cascading dry-run splits |
| `assets/omo-atomic/SKILL.md` | Original opt-in guide, exported via `OMO_ATOMIC_SKILL_PATH`; not in the shared skill inventory |

## Contracts

- Version gate: 0.22.1 and later 0.22.x use the pinned family contracts. Older releases are refused.
  Newer releases use the latest captured contracts until their family has a registry, and admit each
  mutation only after its capability probe passes. An absent capability raises `version_unsupported`
  before the live command. Contract checks still validate actual CLI output.
- User-supplied values go after `--` or as `--option=value`, so a leading dash is never a flag.
- JSON outputs must be one whole document matching the pinned contract; an `error` object fails even
  with exit 0. A usage block (`error: <code>` with `cmd:`/`got:`/`usage:` lines) fails regardless of
  the exit code. Exit 3 is Atomic's general refusal code: it is `not_repository` only when the
  diagnostic says so, and `command_failed` otherwise.
- Text mutations are verified by a typed read: `intent new` and `intent update` confirm through
  `intent list`, and a mismatch is `operation_indeterminate`. `intent validate --json --evidence-context`
  and `memory validate --json` parse structured JSON reports (accepting exit codes 0 and 2) with
  fallback to legacy text parsers when older fixtures return plain text.
- Built-in PurRDF SHACL publication shapes (`queryValidate` / `queryValidatePublication`) always
  run during promotion and doctor checks on Atomic 0.22.1+ regardless of whether `.atomic/shapes/`
  contains custom shapes; `hasCustomAtomicShapes` reports whether custom shapes are also present.
- Ontology and provenance helpers include `queryAsk` (`query ask --json`), `intentGraph`
  (`intent graph --json`), multi-edge `atomicIntentRelations`, multi-intent `why` cards, and signed
  `provenanceShow` / `provenanceTrace` envelopes (`sign: true`).
- Hook dispatch sends the payload on stdin; every OpenCode verb and the Codex `stop` verb add
  `--foreground`, as Atomic's own integrations do.
- Adapters latch recording ownership against the session's cwd, and identify native hook
  events using durable turn and tool IDs. They persist the bounded drain handoff and never
  replay an in-flight hook without reconciling the graph.
- See [Atomic workspaces](WORKSPACES.md) for the repository lock order, recovery rules and teardown preconditions.

## Fixtures

`src/__fixtures__/0.22.1/` holds exact CLI stream bytes and hook payloads captured from Atomic 0.22.1 in
disposable repositories with a fresh HOME. Machine paths, project ids and DIDs are replaced with
placeholders; content hashes are from the synthetic runs and carry no meaning. Files ending in
`.stderr.txt` are stderr; other `.txt` files are stdout; `<agent>-<verb>.json` are hook stdin payloads.
Add new captures to their family directory, register the fixture directory in `replay-spawn.ts`, and
add a corresponding validator entry in `contracts/families.ts` once the observed contracts are known.

## Verification

`bun test packages/atomic-core/src` needs no Atomic binary: client and probe tests replay fixtures
through the spawn port, and process tests drive real child processes of the test runtime.
Typecheck: `bun check --no-script --all -p packages/atomic-core/tsconfig.json`.
