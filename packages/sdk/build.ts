// The package as it is published: `vp pack` (vite.config.ts) builds dist/, and this writes dist/package.json around it:
// one export per public subpath, its module and its types; `effect` as the caller's own; the version the release's tag
// gives (`VERSION`, as the server binary takes it), `0.0.0-dev` for a build by hand.
import pkg from "./package.json" with { type: "json" }

const version = Bun.env["VERSION"] ?? "0.0.0-dev"
const exported = Object.fromEntries(
  Object.keys(pkg.exports).map((path) => {
    const name = path === "." ? "index" : path.slice(2)
    return [path, { types: `./${name}.d.ts`, import: `./${name}.js` }]
  }),
)

// every subpath has its module and its types, or there is no package
for (const [path, files] of Object.entries(exported))
  for (const f of Object.values(files))
    if (!(await Bun.file(new URL(`dist/${f}`, import.meta.url)).exists())) throw new Error(`${path}: no ${f} in dist`)

await Bun.write(
  new URL("dist/package.json", import.meta.url),
  `${JSON.stringify(
    {
      name: pkg.name,
      version,
      description: "Effect Tavern's capabilities as a library: polish, prompt, world, context and a whole story.",
      type: "module",
      sideEffects: false,
      exports: exported,
      // `effect` is the caller's, whose Effect values the Effect faces share; the types name JSON Schema's
      peerDependencies: { effect: pkg.dependencies.effect },
      dependencies: { "@types/json-schema": "^7.0.15" },
    },
    null,
    2,
  )}\n`,
)
await Bun.write(new URL("dist/README.md", import.meta.url), Bun.file(new URL("README.md", import.meta.url)))
