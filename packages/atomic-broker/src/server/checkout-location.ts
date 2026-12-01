import { realpath } from "node:fs/promises"
import {
  AtomicError,
  ownsRunCheckout,
  locateAtomicRepository,
  locateRegisteredAtomicWorkspace,
} from "@oh-my-opencode/atomic-core"
import type { BrokerPaths } from "../protocol/broker-paths"
import { ownsRemediationCheckout } from "../protocol/remediation-checkout"

export async function checkoutLocation(paths: BrokerPaths, path: string) {
  const mismatch = () =>
    new AtomicError("ownership_mismatch", { operation: "broker checkout", sideEffectsPossible: false })
  const cwd = await realpath(path)
  const loc = await locateAtomicRepository(cwd)
  if (!loc || loc.repository !== paths.repository) throw mismatch()
  if (
    loc.checkout !== paths.repository &&
    !(await ownsRunCheckout({ ...paths, checkout: loc.checkout })) &&
    !(await ownsRemediationCheckout({ ...paths, checkout: loc.checkout }))
  ) {
    const registered = await locateRegisteredAtomicWorkspace({
      home: paths.home,
      cwd,
      sandboxRoot: paths.sandboxRoot,
    })
    if (
      registered.kind !== "registered" ||
      registered.descriptor.repository_root !== paths.repository ||
      registered.descriptor.sandbox_dir !== loc.checkout
    )
      throw mismatch()
  }
  return { cwd, checkout: loc.checkout }
}
