export {}

const result = await Bun.build({
  entrypoints: ["packages/omo-opencode/src/index.ts"],
  outdir: "dist",
  target: "bun",
  format: "esm",
  external: ["zod"],
  loader: { ".md": "text" },
})
for (const entry of result.outputs) console.log(entry.path)
