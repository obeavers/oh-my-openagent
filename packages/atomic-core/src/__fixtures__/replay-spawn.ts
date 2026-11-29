import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { AtomicSpawn, AtomicSpawnOutcome, AtomicSpawnRequest } from "../process"

const fixtureFamilies = { "0.22": "0.22.1", "0.23": "0.23" } as const

export function readFixture(name: string, family: keyof typeof fixtureFamilies = "0.22"): string {
  return readFileSync(join(import.meta.dirname, fixtureFamilies[family], name), "utf8")
}

export function exited(stdout: string, exitCode = 0, stderr = ""): AtomicSpawnOutcome {
  return { kind: "exited", exitCode, stdout, stderr }
}

export function createReplaySpawn(respond: (request: AtomicSpawnRequest) => AtomicSpawnOutcome): {
  readonly spawn: AtomicSpawn
  readonly requests: AtomicSpawnRequest[]
} {
  const requests: AtomicSpawnRequest[] = []
  return {
    requests,
    spawn: async (request) => {
      requests.push(request)
      return respond(request)
    },
  }
}
