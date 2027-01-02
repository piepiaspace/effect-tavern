// Guardrails for GitHub Actions workflows so no job falls back to the 360-minute default timeout.
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { test } from "vite-plus/test"

const workflowsDir = new URL("../../.github/workflows/", import.meta.url)
const MIN_TIMEOUT_MINUTES = 1
const MAX_TIMEOUT_MINUTES = 60

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const findTimeoutViolations = (file: string, workflow: unknown): string[] => {
  if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
    return [`${file}: missing jobs mapping`]
  }

  const entries = Object.entries(workflow.jobs)
  if (entries.length === 0) {
    return [`${file}: defines no jobs`]
  }

  const violations: string[] = []
  for (const [jobId, job] of entries) {
    if (!isRecord(job)) {
      violations.push(`${file}: job "${jobId}" must be a mapping`)
      continue
    }
    const timeout = job["timeout-minutes"]
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < MIN_TIMEOUT_MINUTES ||
      timeout > MAX_TIMEOUT_MINUTES
    ) {
      violations.push(
        `${file}: job "${jobId}" must declare an integer timeout-minutes between ${MIN_TIMEOUT_MINUTES} and ${MAX_TIMEOUT_MINUTES} (got ${String(timeout)})`,
      )
    }
  }
  return violations
}

test("every GitHub Actions workflow job declares an integer timeout-minutes between 1 and 60", async () => {
  const files = (await readdir(workflowsDir)).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).sort()

  assert.ok(files.length > 0, "expected at least one workflow file in .github/workflows/")

  const violations: string[] = []
  for (const file of files) {
    const content = await readFile(new URL(file, workflowsDir), "utf8")
    const parsed: unknown = Bun.YAML.parse(content)
    violations.push(...findTimeoutViolations(file, parsed))
  }

  assert.deepEqual(violations, [], "workflow jobs with missing or out-of-range timeout-minutes")
})

test("workflow timeout guard reports missing, non-integer, and out-of-range timeout-minutes with file and job ID", () => {
  const parsed: unknown = Bun.YAML.parse(`
name: Sample
jobs:
  valid-min:
    runs-on: ubuntu-latest
    timeout-minutes: 1
  valid-max:
    runs-on: ubuntu-latest
    timeout-minutes: 60
  missing-timeout:
    runs-on: ubuntu-latest
  too-high:
    runs-on: ubuntu-latest
    timeout-minutes: 61
  too-low:
    runs-on: ubuntu-latest
    timeout-minutes: 0
  fractional:
    runs-on: ubuntu-latest
    timeout-minutes: 15.5
  string-timeout:
    runs-on: ubuntu-latest
    timeout-minutes: "15"
`)

  const violations = findTimeoutViolations("sample.yml", parsed)
  assert.equal(violations.length, 5)
  assert.match(violations[0] ?? "", /sample\.yml.*missing-timeout/)
  assert.match(violations[1] ?? "", /sample\.yml.*too-high/)
  assert.match(violations[2] ?? "", /sample\.yml.*too-low/)
  assert.match(violations[3] ?? "", /sample\.yml.*fractional/)
  assert.match(violations[4] ?? "", /sample\.yml.*string-timeout/)
})
