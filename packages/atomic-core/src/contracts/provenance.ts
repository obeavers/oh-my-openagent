import * as z from "zod"

export const AtomicProvenanceTraceSchema = z.object({
  "@context": z.literal("https://atomic.dev/ns/ctx.jsonld"),
  "@id": z.string(),
  "@graph": z.array(
    z.looseObject({
      "@id": z.string(),
      "@type": z.string(),
      generated: z.array(z.string()).optional(),
      actedOnBehalfOf: z.string().optional(),
      associatedWith: z.string().optional(),
    }),
  ),
})

export const AtomicSignedProvenanceSchema = AtomicProvenanceTraceSchema.extend({
  attributedTo: z.string(),
  contentHash: z.string(),
  proof: z.object({
    "@type": z.literal("DataIntegrityProof"),
    cryptosuite: z.string(),
    proofPurpose: z.string(),
    proofValue: z.string(),
    verificationMethod: z.string(),
  }),
})

export type AtomicProvenanceTrace = z.infer<typeof AtomicProvenanceTraceSchema>
export type AtomicSignedProvenance = z.infer<typeof AtomicSignedProvenanceSchema>
