import { atomicEnvironment } from "@oh-my-opencode/atomic-core"
import { OmoAtomicBrokerTransportSchema } from "@oh-my-opencode/omo-config-core"
export async function runAtomicBrokerCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  if (argv[0] !== "daemon") throw new Error("Expected daemon subcommand")
  const repository = argv.find((arg) => arg.startsWith("--repository="))?.slice(13),
    binaryPath = argv.find((arg) => arg.startsWith("--binary-path="))?.slice(14),
    sandboxRoot = argv.find((arg) => arg.startsWith("--sandbox-root="))?.slice(15),
    profile = argv.find((arg) => arg.startsWith("--profile="))?.slice(10),
    transport = OmoAtomicBrokerTransportSchema.safeParse(
      argv.find((arg) => arg.startsWith("--transport="))?.slice(12) ?? "cli",
    )
  if (!repository) throw new Error("Missing broker repository")
  if (!transport.success) throw new Error("Unknown broker transport")
  const environment = atomicEnvironment(env)
  if (env.OMO_ATOMIC_BROKER_DIR) environment.OMO_ATOMIC_BROKER_DIR = env.OMO_ATOMIC_BROKER_DIR
  const { runBrokerDaemon } = await import("./server/run-daemon")
  const daemon = await runBrokerDaemon({
    repository,
    binaryPath,
    sandboxRoot,
    profile,
    transport: transport.data,
    environment,
  })
  await daemon.stopped
}
