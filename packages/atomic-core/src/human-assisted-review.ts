import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { AtomicError } from "./errors"
import { requireIndependentReviewer, reviewCompletionCommand } from "./intent-workflow"

export async function prepareHumanAssistedReview(
  client: AtomicClient,
  call: AtomicCallOptions & {
    readonly review: string
    readonly reviewer: string
    readonly view?: string
    readonly into?: string
  },
) {
  const triage = await client.triageReview({ ...call, walkthrough: true })
  const blockers = triage.findings.filter(({ severity }) => severity === "block")
  const blockerCodes = [...new Set(blockers.map(({ code }) => code))]
  const missingTrustedSigners = [
    ...new Set(
      blockers.flatMap(({ code, message }) => {
        if (code !== "PUBLICATION_GATE") return []
        const did =
          /signer '(did:atomic:[A-Z2-7]{52})' is unknown \(not configured\) under the configured trust policy/.exec(
            message,
          )?.[1]
        return did === undefined ? [] : [did]
      }),
    ),
  ]
  const directory = await mkdtemp(join(tmpdir(), "omo-atomic-review-"))
  const html = join(directory, "review.html")
  try {
    const { feature: view, target: into } = triage.inputs
    const supportsNativeReview =
      client.version !== undefined && (client.version.major > 0 || client.version.minor >= 23)
    if (supportsNativeReview) {
      try {
        await client.reviewHtml({ ...call, from: view, to: into, output: html })
      } catch (error) {
        if (!(error instanceof AtomicError) || error.code !== "version_unsupported") throw error
        await client.triageReviewHtml({ ...call, view, into, output: html })
      }
    } else {
      await client.triageReviewHtml({ ...call, view, into, output: html })
    }
    const report = {
      kind: "human_assisted" as const,
      triage,
      html,
      blockerCodes,
      missingTrustedSigners,
      ...(missingTrustedSigners.length === 0
        ? {}
        : {
            configPath: join(call.cwd, ".atomic", "config.toml"),
            configSection: "[git.trust]",
            configLine: `signers = [${missingTrustedSigners.map((did) => JSON.stringify(did)).join(", ")}]`,
            configNote: "Add these DIDs to the existing signers array; keep the existing signers.",
          }),
    }
    const uid = call.review.slice("urn:atomic:intent:".length)
    if (
      !blockers.some(
        ({ code, focus }) =>
          code === "UNREVIEWED_CHANGE" && (focus === call.review || focus.endsWith(`:intent:${uid}`)),
      )
    ) {
      return report
    }
    const target = await client.intentShow({ ...call, id: uid })
    if (target["@id"] !== call.review) {
      throw new AtomicError("invalid_response", { operation: "intent show", sideEffectsPossible: false })
    }
    if (target.attributedTo === undefined) {
      return { ...report, next: "The work author must sign the reviewed intent before an independent review." }
    }
    const reviewer = await requireIndependentReviewer(client, call, target.attributedTo)
    const draft = await client.intentNew({ ...call, title: `Review: ${target.title ?? uid}`, review: call.review })
    return {
      ...report,
      draft,
      command: reviewCompletionCommand(client, { ...call, id: draft.id, reviewer }),
      next: "Fill in the review draft with your verified findings before running the command.",
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
