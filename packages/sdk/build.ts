// The package as it is published: `vp pack` (vite.config.ts) builds dist/, and this writes dist/package.json around it:
// one export per public subpath, its module and its types; `effect` as the caller's own; the version the release's tag
// gives (`VERSION`, as the server binary takes it), `0.0.0-dev` for a build by hand. Its types then check as a
// caller's project reads them, with neither Node's types nor Bun's, or there is no package.
import { mkdirSync, rmSync, symlinkSync } from "node:fs"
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
      dependencies: { "@types/json-schema": `^${pkg.devDependencies["@types/json-schema"]}` },
    },
    null,
    2,
  )}\n`,
)
await Bun.write(new URL("dist/README.md", import.meta.url), Bun.file(new URL("README.md", import.meta.url)))

// The ai SDK's types name Node's `Buffer` among the bytes a message may carry; a caller in a browser has no such global.
// Each chunk that names it reads it as the bytes it is (a Buffer is a Uint8Array).
for (const name of new Bun.Glob("**/*.d.ts").scanSync(new URL("dist", import.meta.url).pathname)) {
  const types = Bun.file(new URL(`dist/${name}`, import.meta.url))
  const text = await types.text()
  if (/[|(<,:]\s*Buffer\b/.test(text) && !/\btype Buffer\b/.test(text))
    await Bun.write(
      types,
      `${text}\n/** Node's bytes, as a caller with no Node types reads them. */\ntype Buffer = Uint8Array;\n`,
    )
}

// a caller's project: the package as installed (its exports), `effect` and the JSON Schema types beside it, no global types
const consumer = new URL("node_modules/.cache/types-check/", import.meta.url).pathname
rmSync(consumer, { recursive: true, force: true })
mkdirSync(`${consumer}node_modules/@effect-tavern`, { recursive: true })
symlinkSync(new URL("dist", import.meta.url).pathname, `${consumer}node_modules/@effect-tavern/sdk`)
const subpaths = Object.keys(pkg.exports).map((path) => `@effect-tavern/sdk${path.slice(1)}`)
await Bun.write(
  `${consumer}consumer.ts`,
  subpaths.map((path, i) => `import * as m${i} from "${path}"\n`).join("") +
    `export const all = [${subpaths.map((_, i) => `m${i}`).join(", ")}]\n`,
)
await Bun.write(
  `${consumer}tsconfig.json`,
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: "es2023",
      lib: ["es2023", "dom"],
      module: "nodenext",
      moduleResolution: "nodenext",
      types: [],
    },
    files: ["consumer.ts"],
  }),
)
await Bun.write(`${consumer}package.json`, JSON.stringify({ type: "module", private: true }))
const tsc = Bun.spawnSync([new URL("node_modules/.bin/tsc", import.meta.url).pathname, "-p", consumer], {
  stdout: "pipe",
  stderr: "pipe",
})
if (tsc.exitCode !== 0)
  throw new Error(
    `the published types do not check for a caller with no Node or Bun types:\n${tsc.stdout.toString()}${tsc.stderr.toString()}`,
  )
