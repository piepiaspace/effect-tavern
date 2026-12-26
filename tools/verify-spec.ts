// Runs every TLA+ spec under `packages/*/spec/*.tla` through `everystate` (and asserts its `*Broken.cfg` mutation fails).
// Usage: `vp run verify:spec` (pass `--optional` to skip cleanly when `everystate` is not installed).
import { existsSync, readdirSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"

const root = join(import.meta.dirname, "..")
const optional = process.argv.includes("--optional")
const bin = process.env.EVERYSTATE ?? Bun.which("everystate")
const workers = 2
const timeoutMs = 60_000
const deadline = Date.now() + timeoutMs

if (!bin) {
  const msg = "everystate binary not found on PATH (install via Homebrew or set EVERYSTATE)"
  if (optional) {
    console.log(`verify:spec skipped: ${msg}`)
    process.exit(0)
  }
  console.error(`verify:spec failed: ${msg}`)
  process.exit(1)
}

const packagesDir = join(root, "packages")
const specs: string[] = []
for (const pkg of readdirSync(packagesDir).sort()) {
  const specDir = join(packagesDir, pkg, "spec")
  if (!existsSync(specDir)) continue
  for (const file of readdirSync(specDir).sort()) {
    if (file.endsWith(".tla")) specs.push(join(specDir, file))
  }
}

if (!specs.length) {
  console.log("verify:spec: no specs found under packages/*/spec/*.tla")
  process.exit(0)
}

interface EverystateJson {
  status?: string
  name?: string
  states?: { distinct?: number; generated?: number }
  distinctStates?: number
}

const runSpec = (tla: string, cfg?: string) => {
  const args = ["-workers", String(workers), "-json", ...(cfg ? ["-config", cfg] : []), tla]
  const remainingMs = Math.max(0, deadline - Date.now())
  if (remainingMs === 0) return { code: null, timedOut: true, parsed: undefined, stdout: "", stderr: "" }
  const proc = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe", timeout: remainingMs })
  const stdout = proc.stdout.toString().trim()
  const stderr = proc.stderr.toString().trim()
  const lastLine = stdout.split(/\r?\n/).at(-1) ?? ""
  let parsed: EverystateJson | undefined
  try {
    parsed = JSON.parse(lastLine) as EverystateJson
  } catch {}
  return { code: proc.exitCode, timedOut: proc.exitCode === null, parsed, stdout, stderr }
}

let failed = false
for (const tla of specs) {
  const rel = relative(root, tla)
  const res = runSpec(tla)
  if (res.code !== 0) {
    failed = true
    const reason = res.timedOut ? `overall ${timeoutMs / 1000}s budget exhausted` : `exit ${res.code}`
    console.error(`FAIL ${rel} (${reason})${res.parsed?.name ? `: ${res.parsed.name}` : ""}`)
    if (res.stderr) console.error(res.stderr)
    continue
  }
  const distinct = res.parsed?.states?.distinct ?? res.parsed?.distinctStates
  console.log(`PASS ${rel}${distinct !== undefined ? ` (${distinct} distinct states)` : ""}`)

  const brokenCfg = join(dirname(tla), `${basename(tla, ".tla")}Broken.cfg`)
  if (existsSync(brokenCfg)) {
    const mut = runSpec(tla, brokenCfg)
    const brokenRel = relative(root, brokenCfg)
    // Expect a genuine model-checking violation (11 deadlock, 12 safety/invariant, 13 liveness), never 0 or parse error.
    if (mut.code !== 11 && mut.code !== 12 && mut.code !== 13) {
      failed = true
      const reason = mut.timedOut ? `overall ${timeoutMs / 1000}s budget exhausted` : `exit ${mut.code}`
      console.error(`FAIL mutation ${brokenRel}: expected counterexample (exit 11/12/13), got ${reason}`)
      if (mut.stderr) console.error(mut.stderr)
      continue
    }
    console.log(
      `PASS mutation ${brokenRel} (caught ${mut.parsed?.status ?? `exit ${mut.code}`}${mut.parsed?.name ? `: ${mut.parsed.name}` : ""})`,
    )
  }
}

if (failed) process.exit(1)
