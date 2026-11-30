import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

import { collectCommandHooks, readAggregateHookManifests, readJson, root } from "./aggregate-plugin-fixture.mjs"

const component = join(root, "components", "atomic")

test("#given only project authorization and a pending legacy migration #when Codex invokes each Atomic hook #then the installed bundle is silent and side-effect free", async () => {
  // given
  const sandbox = mkdtempSync(join(tmpdir(), "omo-codex-atomic-off-"))
  const home = join(sandbox, "home")
  const cwd = join(sandbox, "work")
  const codex = join(home, ".codex")
  const install = join(sandbox, "installed")
  try {
    for (const dir of [join(home, ".omo"), join(cwd, ".omo"), codex, install]) mkdirSync(dir, { recursive: true })
    const legacy = join(home, ".omo", "config.jsonc")
    const legacyBytes = '{"[codex]":{"atomic":{"enabled":true}}}'
    writeFileSync(legacy, legacyBytes)
    writeFileSync(join(cwd, ".omo", "omo.jsonc"), JSON.stringify({ "[codex]": { atomic: { enabled: true } } }))
    writeFileSync(join(install, "package.json"), '{"type":"module"}')
    cpSync(join(component, "dist"), join(install, "dist"), { recursive: true })
    cpSync(join(component, "guide"), join(install, "guide"), { recursive: true })
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex }

    // when
    const manifests = await readAggregateHookManifests()
    const hooks = manifests
      .flatMap(({ source, hooks }) => collectCommandHooks(hooks, source))
      .filter(({ handler }) => handler.command.includes("/components/atomic/dist/cli.js"))
    const outputs = hooks.map(({ eventName, handler }) => {
      const verb = handler.command.split(" ").at(-1)
      const input = JSON.stringify({
        cwd,
        session_id: "fixture",
        hook_event_name: eventName,
        turn_id: "turn",
        prompt: "test",
      })
      return spawnSync(process.execPath, [join(install, "dist", "cli.js"), "hook", verb], {
        input,
        cwd,
        env,
        encoding: "utf8",
        timeout: 5000,
      })
    })

    // then
    const lock = await readJson("package-lock.json")
    assert.ok(!Object.values(lock.packages).some((entry) => entry.link && entry.resolved === "components/atomic"))
    assert.deepEqual(hooks.map(({ eventName }) => eventName).sort(), [
      "PostCompact",
      "PostToolUse",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "UserPromptSubmit",
    ])
    assert.deepEqual(
      outputs.map(({ status, stdout, stderr }) => [status, stdout, stderr]),
      Array(7).fill([0, "", ""]),
    )
    assert.equal(existsSync(join(home, ".omo", "atomic-broker")), false)
    assert.equal(existsSync(join(codex, "omo-atomic")), false)
    assert.equal(existsSync(join(home, ".omo", "omo.jsonc")), false)
    assert.equal(readFileSync(legacy, "utf8"), legacyBytes)
    assert.deepEqual(
      readFileSync(join(install, "guide", "omo-atomic.md")),
      readFileSync(join(root, "../../atomic-core/assets/omo-atomic/SKILL.md")),
    )
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test("#given the bundled CLI ran in this process #when node:sqlite opens and another warning fires #then only the SQLite ExperimentalWarning is dropped", () => {
  // given
  const cli = pathToFileURL(join(component, "dist", "cli.js")).href
  const script = [
    `const { main } = await import(${JSON.stringify(cli)})`,
    'await main(["tool"])',
    'const { DatabaseSync } = await import("node:sqlite")',
    'new DatabaseSync(":memory:").close()',
    'process.emitWarning("fixture warning", "DeprecationWarning")',
  ].join("\n")

  // when
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "" },
    timeout: 5000,
  })

  // then
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(result.stdout).error.code, "invalid_input")
  assert.doesNotMatch(result.stderr, /ExperimentalWarning/)
  assert.match(result.stderr, /DeprecationWarning: fixture warning/)
})

test("#given the packaged launcher #when the tool operation is not recognized #then it reports invalid input without probing", () => {
  // given
  const launcher = join(component, "guide", "scripts", "atomic.mjs")

  // when
  const result = spawnSync(process.execPath, [launcher, "tool", "atomic_init", "--session-id", "fixture"], {
    encoding: "utf8",
    input: "{}",
    timeout: 5000,
  })

  // then
  assert.equal(result.status, 1)
  assert.equal(result.stderr, "")
  assert.equal(JSON.parse(result.stdout).error.code, "invalid_input")
})
