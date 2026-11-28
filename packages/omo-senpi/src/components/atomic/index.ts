import type { OmoSenpiComponent } from "../../extension/types"
import { loadSenpiOmoConfig } from "../config-resolution"

export function createAtomicComponent(): OmoSenpiComponent {
  return {
    name: "atomic",
    async register(pi, ctx) {
      const cwd = pi.cwd
      if (cwd === undefined) return
      const settings = loadSenpiOmoConfig({ cwd }).config.atomic
      if (settings?.enabled !== true) return
      const { registerAtomicRuntime } = await import("#omo-atomic-runtime")
      await registerAtomicRuntime(pi, ctx, { cwd, settings })
    },
  }
}
