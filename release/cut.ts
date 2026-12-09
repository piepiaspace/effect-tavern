// Cut and push a release tag (vX.Y.Z) that triggers .github/workflows/release.yml.
// Usage:
//   bun run release                                    # inspect status, commits, and release notes
//   bun run release <patch|minor|major|X.Y.Z> [flags]  # validate, tag, and push
import { join } from "node:path"
import { createInterface } from "node:readline/promises"

export interface Semver {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

export type BumpKind = "patch" | "minor" | "major"

export interface ParsedArgs {
  readonly target?: string
  readonly dryRun: boolean
  readonly yes: boolean
  readonly verify: boolean
  readonly watch: boolean
  readonly fetch: boolean
  readonly help: boolean
}

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const FEAT_RE = /^feat(\([^)]*\))?!?:/
const DEFAULT_REPO = "piepiaspace/effect-tavern"

export const parseVersion = (raw: string): Semver | undefined => {
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return undefined
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

export const formatTag = (v: Semver): string => `v${v.major}.${v.minor}.${v.patch}`

export const compareSemver = (a: Semver, b: Semver): number => {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

export const bumpSemver = (v: Semver, kind: BumpKind): Semver => {
  if (kind === "major") return { major: v.major + 1, minor: 0, patch: 0 }
  if (kind === "minor") return { major: v.major, minor: v.minor + 1, patch: 0 }
  return { major: v.major, minor: v.minor, patch: v.patch + 1 }
}

export const suggestBump = (subjects: readonly string[]): "minor" | "patch" =>
  subjects.some((s) => FEAT_RE.test(s)) ? "minor" : "patch"

export const resolveTargetVersion = (
  spec: string,
  latest: Semver | undefined,
):
  | { readonly ok: true; readonly version: Semver; readonly tag: string }
  | { readonly ok: false; readonly error: string } => {
  let version: Semver | undefined
  if (spec === "patch" || spec === "minor" || spec === "major") {
    if (!latest) return { ok: false, error: "no previous v* tag found; pass an explicit version like 0.1.0" }
    version = bumpSemver(latest, spec)
  } else {
    version = parseVersion(spec)
    if (!version) return { ok: false, error: `invalid version "${spec}"; expected patch, minor, major, or X.Y.Z` }
  }

  // Matches the Android versionCode constraint in .github/workflows/release.yml: major*10000 + minor*100 + patch.
  if (version.minor >= 100 || version.patch >= 100) {
    return {
      ok: false,
      error: `Android versionCode (major*10000 + minor*100 + patch) requires minor < 100 and patch < 100, got ${formatTag(version)}`,
    }
  }

  const tag = formatTag(version)
  if (latest && compareSemver(version, latest) <= 0) {
    return { ok: false, error: `target ${tag} must be newer than latest tag ${formatTag(latest)}` }
  }

  return { ok: true, version, tag }
}

export const parseArgs = (argv: readonly string[]): ParsedArgs | { readonly error: string } => {
  let target: string | undefined
  let dryRun = false
  let yes = false
  let verify = false
  let watch = false
  let fetch = true
  let help = false

  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") help = true
    else if (arg === "-n" || arg === "--dry-run") dryRun = true
    else if (arg === "-y" || arg === "--yes") yes = true
    else if (arg === "--verify") verify = true
    else if (arg === "--watch") watch = true
    else if (arg === "--no-fetch") fetch = false
    else if (arg.startsWith("-")) return { error: `unknown option: ${arg}` }
    else if (target !== undefined) return { error: `unexpected argument: ${arg}` }
    else target = arg
  }

  return { target, dryRun, yes, verify, watch, fetch, help }
}

export const parseGitHubRepo = (remoteUrl: string): string => {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(remoteUrl.trim())
  return m?.[1] ?? DEFAULT_REPO
}

const USAGE = `Usage:
  bun run release                                    Show release status, commits, and notes
  bun run release <patch|minor|major|X.Y.Z> [flags]  Cut and push an annotated release tag

Flags:
  -n, --dry-run   Run all checks and preview commands without tagging or pushing
  -y, --yes       Skip interactive confirmation (required in non-TTY environments)
  --verify        Run \`bun run verify\` before creating the tag
  --watch         Watch the GitHub Actions Release workflow via \`gh\` after pushing
  --no-fetch      Skip \`git fetch origin main --tags\`
  -h, --help      Show this help`

const root = join(import.meta.dirname, "..")

const run = (cmd: readonly string[], inherit = false) => {
  const proc = Bun.spawnSync([...cmd], {
    cwd: root,
    stdout: inherit ? "inherit" : "pipe",
    stderr: inherit ? "inherit" : "pipe",
  })
  return {
    ok: proc.exitCode === 0,
    code: proc.exitCode,
    stdout: inherit ? "" : (proc.stdout?.toString().trim() ?? ""),
    stderr: inherit ? "" : (proc.stderr?.toString().trim() ?? ""),
  }
}

const git = (...args: string[]) => run(["git", ...args])

const findLatestTag = (): { readonly tag: string; readonly version: Semver } | undefined => {
  const res = git("tag", "--list", "v*", "--sort=-v:refname")
  if (!res.ok || !res.stdout) return undefined
  let best: { readonly tag: string; readonly version: Semver } | undefined
  for (const line of res.stdout.split(/\r?\n/)) {
    const version = parseVersion(line)
    if (!version) continue
    if (!best || compareSemver(version, best.version) > 0) best = { tag: line, version }
  }
  return best
}

const getSyncStatus = (): { readonly synced: boolean; readonly summary: string } => {
  const counts = git("rev-list", "--left-right", "--count", "origin/main...HEAD")
  if (!counts.ok) return { synced: false, summary: "origin/main not found" }
  const [behind = 0, ahead = 0] = counts.stdout.split(/\s+/).map(Number)
  if (behind === 0 && ahead === 0) return { synced: true, summary: "synced with origin/main" }
  const parts: string[] = []
  if (ahead > 0) parts.push(`${ahead} ahead`)
  if (behind > 0) parts.push(`${behind} behind`)
  return { synced: false, summary: `${parts.join(", ")} of origin/main` }
}

const readNotes = (): string => {
  const res = run(["sh", "release/notes.sh", "HEAD"])
  return res.ok && res.stdout ? res.stdout : "- (no user-facing changes)"
}

const confirm = async (question: string): Promise<boolean> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = (await rl.question(question)).trim().toLowerCase()
    return answer === "y" || answer === "yes"
  } finally {
    rl.close()
  }
}

const watchRelease = async (tag: string) => {
  if (!Bun.which("gh")) {
    console.error("Cannot --watch: `gh` CLI not found on PATH.")
    return
  }
  console.log(`Waiting for Release workflow for ${tag}...`)
  let runId = ""
  for (let i = 0; i < 15; i++) {
    const res = run([
      "gh",
      "run",
      "list",
      "--workflow",
      "release.yml",
      "--branch",
      tag,
      "--limit",
      "1",
      "--json",
      "databaseId",
      "-q",
      ".[0].databaseId // empty",
    ])
    if (res.ok && res.stdout) {
      runId = res.stdout
      break
    }
    await Bun.sleep(2000)
  }
  if (!runId) {
    console.error(`Timed out waiting for Release workflow for ${tag}. Check GitHub Actions manually.`)
    return
  }
  const watched = run(["gh", "run", "watch", runId, "--exit-status"], true)
  if (!watched.ok) process.exit(watched.code || 1)
}

const main = async () => {
  const parsed = parseArgs(Bun.argv.slice(2))
  if ("error" in parsed) {
    console.error(`Error: ${parsed.error}\n\n${USAGE}`)
    process.exit(2)
  }
  if (parsed.help) {
    console.log(USAGE)
    return
  }

  if (parsed.fetch) {
    const fetched = git("fetch", "origin", "main", "--tags", "--quiet")
    if (!fetched.ok) {
      console.error(`Failed to fetch origin/main and tags:\n${fetched.stderr}`)
      process.exit(1)
    }
  }

  const branch = git("rev-parse", "--abbrev-ref", "HEAD").stdout
  const headShort = git("rev-parse", "--short", "HEAD").stdout
  const dirty = git("status", "--porcelain").stdout.length > 0
  const sync = getSyncStatus()
  const latest = findLatestTag()
  const range = latest ? `${latest.tag}..HEAD` : "HEAD"
  const logRes = git("log", "--no-merges", "--format=%s", range)
  const commits = logRes.ok && logRes.stdout ? logRes.stdout.split(/\r?\n/) : []
  const notes = commits.length > 0 ? readNotes() : ""

  if (!parsed.target) {
    const state = [sync.summary, ...(dirty ? ["working tree dirty"] : [])].join(", ")
    console.log(`Branch:  ${branch} @ ${headShort} (${state})`)
    console.log(`Latest:  ${latest ? latest.tag : "(none)"}`)
    if (commits.length === 0) {
      console.log(`Commits: 0 since ${latest?.tag ?? "start"} (nothing to release)`)
      return
    }
    console.log(`Commits: ${commits.length} since ${latest?.tag ?? "start"}`)
    for (const c of commits.slice(0, 15)) console.log(`  ${c}`)
    if (commits.length > 15) console.log(`  ... and ${commits.length - 15} more`)

    console.log(`\nRelease notes (release/notes.sh):`)
    for (const line of notes.split(/\r?\n/)) console.log(`  ${line}`)

    if (latest) {
      const hint = suggestBump(commits)
      console.log(`\nNext:`)
      for (const kind of ["patch", "minor", "major"] as const) {
        const next = formatTag(bumpSemver(latest.version, kind))
        console.log(`  ${kind.padEnd(6)} ${next}${kind === hint ? "  (suggested)" : ""}`)
      }
    }
    console.log(`\nRun: bun run release <patch|minor|major|X.Y.Z> [--dry-run] [--yes] [--verify] [--watch]`)
    return
  }

  // Preflight checks for cutting a release
  const errors: string[] = []
  if (dirty) errors.push("working tree is not clean (commit or stash changes first)")
  if (branch !== "main") errors.push(`must be on branch "main" (currently on "${branch}")`)
  if (!sync.synced) errors.push(`branch is not synced with origin/main (${sync.summary})`)
  if (commits.length === 0) errors.push(`no new commits since ${latest?.tag ?? "start"}`)

  const resolved = resolveTargetVersion(parsed.target, latest?.version)
  if (!resolved.ok) {
    errors.push(resolved.error)
  } else {
    if (git("rev-parse", "-q", "--verify", `refs/tags/${resolved.tag}`).ok) {
      errors.push(`tag ${resolved.tag} already exists locally`)
    }
    if (parsed.fetch) {
      const remoteTag = git("ls-remote", "--tags", "origin", `refs/tags/${resolved.tag}`)
      if (remoteTag.ok && remoteTag.stdout.length > 0) {
        errors.push(`tag ${resolved.tag} already exists on origin`)
      }
    }
  }

  if (errors.length > 0 || !resolved.ok) {
    console.error("Cannot cut release:")
    for (const err of errors) console.error(`  - ${err}`)
    process.exit(1)
  }

  const { tag } = resolved
  console.log(`Release: ${tag} (${latest ? `${latest.tag} -> ` : ""}${commits.length} commits, HEAD ${headShort})`)
  console.log(`\nRelease notes:`)
  for (const line of notes.split(/\r?\n/)) console.log(`  ${line}`)

  if (parsed.dryRun) {
    console.log(`\nDry run — would execute:`)
    if (parsed.verify) console.log(`  bun run verify`)
    console.log(`  git tag -a ${tag} -m "Release ${tag}"`)
    console.log(`  git push origin ${tag}`)
    if (parsed.watch) console.log(`  gh run watch (release.yml for ${tag})`)
    return
  }

  if (!parsed.yes) {
    if (!process.stdin.isTTY) {
      console.error(`\nNon-interactive terminal: pass --yes to cut and push ${tag}, or --dry-run to preview.`)
      process.exit(1)
    }
    const ok = await confirm(`\nCreate and push ${tag}? [y/N] `)
    if (!ok) {
      console.log("Aborted.")
      return
    }
  }

  if (parsed.verify) {
    console.log("\nRunning bun run verify...")
    const verified = run(["bun", "run", "verify"], true)
    if (!verified.ok) process.exit(verified.code || 1)
  }

  const tagged = git("tag", "-a", tag, "-m", `Release ${tag}`)
  if (!tagged.ok) {
    console.error(`Failed to create tag ${tag}:\n${tagged.stderr}`)
    process.exit(1)
  }

  const pushed = git("push", "origin", tag)
  if (!pushed.ok) {
    console.error(`Failed to push ${tag}:\n${pushed.stderr}`)
    console.error(
      `Local tag ${tag} was created. Retry with \`git push origin ${tag}\` or remove it with \`git tag -d ${tag}\`.`,
    )
    process.exit(1)
  }

  const repo = parseGitHubRepo(git("remote", "get-url", "origin").stdout)
  console.log(`\nPushed ${tag}.`)
  console.log(`Actions: https://github.com/${repo}/actions/workflows/release.yml`)
  console.log(`Release: https://github.com/${repo}/releases/tag/${tag}`)

  if (parsed.watch) await watchRelease(tag)
}

if (import.meta.main) {
  await main()
}
