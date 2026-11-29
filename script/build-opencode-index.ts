import { fileURLToPath } from "node:url"

const sqlite = fileURLToPath(new URL("./opencode-sqlite.ts", import.meta.url))
const result = await Bun.build({
  entrypoints: ["packages/omo-opencode/src/index.ts"],
  outdir: "dist",
  target: "bun",
  format: "esm",
  external: ["zod"],
  loader: { ".md": "text" },
  plugins: [
    {
      name: "opencode-atomic-sqlite",
      setup(build) {
        build.onLoad({ filter: /[/\\]atomic-core[/\\]src[/\\]mutation-lock\.ts$/ }, async ({ path }) => {
          const source = await Bun.file(path).text()
          const importCall = 'import("node:sqlite")'
          if (source.split(importCall).length !== 2)
            throw new Error("Atomic SQLite import changed; update the OpenCode port.")
          return { loader: "ts", contents: source.replace(importCall, `import(${JSON.stringify(sqlite)})`) }
        })
      },
    },
  ],
})
for (const entry of result.outputs) console.log(entry.path)
