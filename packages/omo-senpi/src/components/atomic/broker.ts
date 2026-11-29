import { runAtomicBrokerCli } from "@oh-my-opencode/atomic-broker"

await runAtomicBrokerCli(process.argv.slice(2), process.env)
