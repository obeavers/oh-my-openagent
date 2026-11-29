export {}

for (const [entry, name] of [
  ["packages/omo-opencode/src/index.ts", "index.js"],
  ["packages/atomic-broker/src/cli.ts", "atomic-broker.js"],
] as const) {
  const result = await Bun.build({
    entrypoints: [entry],
    naming: name,
    outdir: "dist",
    target: "bun",
    format: "esm",
    external: ["zod"],
    loader: { ".md": "text" },
  })
  for (const entry of result.outputs) console.log(entry.path)
}
