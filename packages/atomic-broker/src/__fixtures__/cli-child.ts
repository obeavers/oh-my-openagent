import { connect } from "node:net"
import { runAtomicBrokerCli } from "../cli"
const [port, ...args] = process.argv.slice(2)
await runAtomicBrokerCli(args, process.env)
const done = connect(Number(port), "127.0.0.1", () => done.end())
