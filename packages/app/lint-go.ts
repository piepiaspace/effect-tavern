// bun lint-go.ts: strict Go formatting (gofmt -l .) and cross-OS static analysis (host, darwin, windows go vet ./...).
const cwd = import.meta.dirname

const fmt = Bun.spawnSync(["gofmt", "-l", "."], { cwd, stdout: "pipe", stderr: "inherit" })
if (fmt.exitCode !== 0) {
  process.exit(fmt.exitCode || 1)
}

const unformatted = fmt.stdout
  .toString()
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)

if (unformatted.length > 0) {
  console.error("Unformatted Go files (run `gofmt -w .` in packages/app):")
  for (const file of unformatted) console.error(file)
  process.exit(1)
}

const targets: readonly (string | undefined)[] = [undefined, "darwin", "windows"]
for (const goos of targets) {
  const env = goos ? { ...process.env, GOOS: goos } : process.env
  const vet = Bun.spawnSync(["go", "vet", "./..."], { cwd, env, stdout: "inherit", stderr: "inherit" })
  if (vet.exitCode !== 0) {
    process.exit(vet.exitCode || 1)
  }
}
