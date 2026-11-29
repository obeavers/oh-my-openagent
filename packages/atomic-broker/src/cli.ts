import { pathToFileURL } from "node:url"
import { runAtomicBrokerCli } from "./run-cli"
export { runAtomicBrokerCli }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAtomicBrokerCli(process.argv.slice(2), process.env).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  })
}
