import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import {
  bumpSemver,
  parseArgs,
  parseGitHubRepo,
  parseVersion,
  resolveTargetVersion,
  suggestBump,
} from "../../release/cut.ts"

test("parseVersion accepts X.Y.Z with or without leading v and rejects malformed inputs", () => {
  assert.deepEqual(parseVersion("0.24.0"), { major: 0, minor: 24, patch: 0 })
  assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3 })
  assert.equal(parseVersion("v0.24"), undefined)
  assert.equal(parseVersion("v0.24.0-rc.1"), undefined)
  assert.equal(parseVersion("v01.2.3"), undefined)
  assert.equal(parseVersion("latest"), undefined)
})

test("bumpSemver increments patch, minor, and major cleanly", () => {
  const base = { major: 0, minor: 24, patch: 2 }
  assert.deepEqual(bumpSemver(base, "patch"), { major: 0, minor: 24, patch: 3 })
  assert.deepEqual(bumpSemver(base, "minor"), { major: 0, minor: 25, patch: 0 })
  assert.deepEqual(bumpSemver(base, "major"), { major: 1, minor: 0, patch: 0 })
})

test("resolveTargetVersion enforces ordering and Android versionCode bounds", () => {
  const latest = { major: 0, minor: 24, patch: 0 }

  assert.deepEqual(resolveTargetVersion("minor", latest), {
    ok: true,
    version: { major: 0, minor: 25, patch: 0 },
    tag: "v0.25.0",
  })
  assert.deepEqual(resolveTargetVersion("0.24.1", latest), {
    ok: true,
    version: { major: 0, minor: 24, patch: 1 },
    tag: "v0.24.1",
  })

  const stale = resolveTargetVersion("v0.24.0", latest)
  assert.equal(stale.ok, false)
  if (!stale.ok) assert.match(stale.error, /newer than latest/)

  const androidOverflow = resolveTargetVersion("v0.100.0", latest)
  assert.equal(androidOverflow.ok, false)
  if (!androidOverflow.ok) assert.match(androidOverflow.error, /Android versionCode/)

  const noPrev = resolveTargetVersion("patch", undefined)
  assert.equal(noPrev.ok, false)
  if (!noPrev.ok) assert.match(noPrev.error, /no previous/)

  assert.deepEqual(resolveTargetVersion("0.1.0", undefined), {
    ok: true,
    version: { major: 0, minor: 1, patch: 0 },
    tag: "v0.1.0",
  })
})

test("suggestBump recommends minor for feat commits and patch otherwise", () => {
  assert.equal(suggestBump(["fix(client): align toast", "chore: bump deps"]), "patch")
  assert.equal(suggestBump(["fix: bug", "feat(server): add endpoint"]), "minor")
  assert.equal(suggestBump(["feat!: breaking change"]), "minor")
  assert.equal(suggestBump(["refactor: feature flag cleanup"]), "patch")
})

test("parseArgs handles status mode, flags, and invalid arguments", () => {
  assert.deepEqual(parseArgs([]), {
    target: undefined,
    dryRun: false,
    yes: false,
    verify: false,
    watch: false,
    fetch: true,
    help: false,
  })
  assert.deepEqual(parseArgs(["minor", "-n", "-y", "--verify", "--watch", "--no-fetch"]), {
    target: "minor",
    dryRun: true,
    yes: true,
    verify: true,
    watch: true,
    fetch: false,
    help: false,
  })
  assert.ok("error" in parseArgs(["--unknown"]))
  assert.ok("error" in parseArgs(["minor", "extra"]))
})

test("parseGitHubRepo extracts owner/repo from SSH and HTTPS remotes", () => {
  assert.equal(parseGitHubRepo("git@github.com:piepiaspace/effect-tavern.git"), "piepiaspace/effect-tavern")
  assert.equal(parseGitHubRepo("https://github.com/piepiaspace/effect-tavern.git"), "piepiaspace/effect-tavern")
  assert.equal(parseGitHubRepo("https://github.com/foo/bar"), "foo/bar")
})
