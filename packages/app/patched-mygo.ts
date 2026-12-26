// bun patched-mygo.ts <mygo arguments>: `go tool mygo` with patches/mygo@<version>.patch applied. The tool carries the
// Android host's Kotlin sources within itself, and Go takes no overlay over its module cache, so the tool alone is built
// from a patched copy, kept under node_modules/.cache; the app itself still compiles against go.mod as it stands. A MyGo
// of another version has no patch here and stops the build: carry the patch over, or drop this once upstream has it.
import { existsSync } from "node:fs"
import { $, file, SHA256, spawn } from "bun"

const MODULE = "github.com/egoist/mygo"
const root = import.meta.dirname
const { Version, Dir } = (await $`go mod download -json ${MODULE}`.cwd(root).json()) as { Version: string; Dir: string }
const patch = `${root}/patches/mygo@${Version}.patch`
if (!existsSync(patch)) throw new Error(`no patch for MyGo ${Version}: ${patch}`)

const key = SHA256.hash(await file(patch).bytes(), "hex").slice(0, 12)
const cache = `${root}/node_modules/.cache/mygo`
const copy = `${cache}/${Version}-${key}`
if (!existsSync(copy)) {
  const making = `${copy}.${process.pid}`
  await $`mkdir -p ${cache} && cp -R ${Dir} ${making} && chmod -R u+w ${making}`
  await $`patch -p1 -i ${patch}`.cwd(making)
  await $`mv ${making} ${copy}`
}

// Beside the copy, not in it: go.mod and go.sum as they are now, with the module replaced
const modfile = `${copy}.mod`
await $`cp go.mod ${modfile} && cp go.sum ${copy}.sum && go mod edit -replace=${MODULE}=${copy} ${modfile}`.cwd(root)
const run = spawn(["go", "tool", `-modfile=${modfile}`, "mygo", ...process.argv.slice(2)], {
  cwd: root,
  stdio: ["inherit", "inherit", "inherit"],
})
process.exit(await run.exited)
