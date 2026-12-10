import { fileURLToPath } from "node:url"

// Bun expands this macro at build time, including when running directly from source.
// The nested CLI build supplies a closed Worker module to single-file executables.
export function sandboxWorkerSource() {
  const entry = fileURLToPath(import.meta.resolve("@effect-tavern/runtime/src/sandbox/worker.ts"))
  const out = Bun.spawnSync([process.execPath, "build", entry, "--target=browser", "--format=esm", "--minify"])
  if (out.exitCode !== 0) throw new Error(out.stderr.toString())
  return out.stdout.toString()
}
