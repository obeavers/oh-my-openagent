import { pathToFileURL } from "node:url"
import { atomicEnvironment } from "@oh-my-opencode/atomic-core"
export async function runAtomicBrokerCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  if (argv[0] !== "daemon") throw new Error("Expected daemon subcommand")
  const repository = argv.find((arg) => arg.startsWith("--repository="))?.slice(13),
    binaryPath = argv.find((arg) => arg.startsWith("--binary-path="))?.slice(14)
  if (!repository) throw new Error("Missing broker repository")
  const environment = atomicEnvironment(env)
  if (env.OMO_ATOMIC_BROKER_DIR) environment.OMO_ATOMIC_BROKER_DIR = env.OMO_ATOMIC_BROKER_DIR
  const { runBrokerDaemon } = await import("./server/run-daemon")
  const daemon = await runBrokerDaemon({ repository, binaryPath, environment })
  await daemon.stopped
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAtomicBrokerCli(process.argv.slice(2), process.env).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  })
}
