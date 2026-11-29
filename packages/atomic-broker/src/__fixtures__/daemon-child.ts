import { runBrokerDaemon } from "../server/run-daemon"
const [repository, binaryPath] = process.argv.slice(2)
const environment = Object.fromEntries(
  Object.entries(process.env).filter((p): p is [string, string] => typeof p[1] === "string"),
)
const daemon = await runBrokerDaemon({ repository, binaryPath, environment })
process.send?.("ready")
await daemon.stopped
process.disconnect?.()
