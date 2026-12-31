// The release's one table: every binary it publishes, the Bun target that compiles it, and the runner that builds
// it. The release workflow reads it (`matrix`) and builds every row at once (`compile <asset>...`), each binary stamped
// with its own asset name so `tavern update` asks for the build it is; `brew` writes the formula. install.sh and
// install.ps1 pick among the same names by what the machine can run; test/release/targets.test.ts holds them together.
import { createPrivateKey, sign } from "node:crypto"
import { join } from "node:path"

export interface Target {
  /** The release asset, published as `<asset>.gz`; also the binary's own name for itself (TAVERN_ASSET). */
  asset: string
  /** `bun build --compile --target`. */
  bun: string
  /** process.platform of the machine it runs on. */
  os: "android" | "linux" | "darwin" | "win32"
}

export const TARGETS: readonly Target[] = [
  // the name the first phone releases asked for, kept so they update in place
  { asset: "tavern-android", bun: "bun-linux-arm64-android", os: "android" },
  { asset: "tavern-linux-arm64", bun: "bun-linux-arm64", os: "linux" },
  { asset: "tavern-linux-x64", bun: "bun-linux-x64-baseline", os: "linux" },
  { asset: "tavern-linux-arm64-musl", bun: "bun-linux-arm64-musl", os: "linux" },
  { asset: "tavern-linux-x64-musl", bun: "bun-linux-x64-musl", os: "linux" },
  { asset: "tavern-darwin-arm64", bun: "bun-darwin-arm64", os: "darwin" },
  { asset: "tavern-darwin-x64", bun: "bun-darwin-x64", os: "darwin" },
  { asset: "tavern-windows-arm64.exe", bun: "bun-windows-arm64", os: "win32" },
  { asset: "tavern-windows-x64.exe", bun: "bun-windows-x64-baseline", os: "win32" },
]

/** The build jobs: one per target, except the Mach-O pair, which share one mac. Bun's appended program breaks their
 * signature and only codesign mends it; Blacksmith's macs are all Apple Silicon (x64 is checked under Rosetta) and
 * each mac job bills a whole minute at twenty times a Linux one. */
const matrix = () => {
  const job = (name: string, runner: string, ts: Target[]) => ({
    name,
    runner,
    assets: ts.map((t) => t.asset).join(" "),
  })
  const mac = TARGETS.filter((t) => t.os === "darwin")
  return {
    include: [
      ...TARGETS.filter((t) => t.os !== "darwin").map((t) => job(t.asset, "blacksmith-2vcpu-ubuntu-2604", [t])),
      job("tavern-darwin", "blacksmith-6vcpu-macos-latest", mac),
    ],
  }
}

const root = join(import.meta.dirname, "..")
const dist = join(root, "packages/server/dist")
const sha256 = async (file: string) => Bun.CryptoHasher.hash("sha256", await Bun.file(file).bytes(), "hex")
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")

const parsePrivateKey = (raw: string) => {
  const trimmed = raw.trim()
  if (trimmed.startsWith("-----BEGIN")) return createPrivateKey(trimmed)
  const decoded = Buffer.from(trimmed, "base64")
  if (decoded.length !== 32 && decoded.length !== 64)
    throw new Error(`expected PEM or 32/64-byte base64 Ed25519 private key, got ${decoded.length} bytes`)
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded.subarray(0, 32)]),
    format: "der",
    type: "pkcs8",
  })
}

/** Writes `SHA256SUMS` for every CLI `<asset>.gz` in `dir` and signs it with Ed25519 to `SHA256SUMS.sig`. */
export const createChecksums = async (dir: string, privateKey: string) => {
  const lines: string[] = []
  for (const t of [...TARGETS].sort((a, b) => a.asset.localeCompare(b.asset))) {
    const name = `${t.asset}.gz`
    const file = join(dir, name)
    if (!(await Bun.file(file).exists())) throw new Error(`missing CLI release asset: ${name}`)
    lines.push(`${await sha256(file)}  ${name}`)
  }
  const manifest = Buffer.from(`${lines.join("\n")}\n`, "utf8")
  const signature = sign(null, manifest, parsePrivateKey(privateKey))
  await Bun.write(join(dir, "SHA256SUMS"), manifest)
  await Bun.write(join(dir, "SHA256SUMS.sig"), signature)
  return { manifest, signature }
}

export interface HostPlatform {
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly musl: boolean
}

const currentHost = (): HostPlatform => {
  const glibc = (
    process.report?.getReport?.() as { readonly header?: { readonly glibcVersionRuntime?: string } } | undefined
  )?.header?.glibcVersionRuntime
  return {
    platform: process.platform,
    arch: process.arch,
    musl: process.platform === "linux" && !glibc,
  }
}

/** Bun 1.5 AOT (`--aot`) only compiles for the host it runs on; cross-OS, cross-arch, musl-on-glibc, and Android stay on JIT. */
export const isNativeTarget = (t: Target, host: HostPlatform = currentHost()): boolean => {
  if (t.os !== host.platform) return false
  const arch = t.bun.includes("-arm64") ? "arm64" : "x64"
  if (arch !== host.arch) return false
  if (t.os === "linux" && t.bun.endsWith("-musl") !== host.musl) return false
  return true
}

/** One target into packages/server/dist/<asset>, and <asset>.gz beside it. VERSION from the environment. */
const compile = async (t: Target) => {
  const aot = isNativeTarget(t)
  const r = Bun.spawnSync(["bun", "run", "compile"], {
    cwd: join(root, "packages/server"),
    env: { ...Bun.env, TARGET: t.bun, ASSET: t.asset, AOT: aot ? "1" : "0" },
    stdout: "inherit",
    stderr: "inherit",
  })
  if (r.exitCode !== 0) throw new Error(`compile ${t.asset}: exit ${r.exitCode}`)
  if (t.os === "darwin" && process.platform === "darwin") {
    const s = Bun.spawnSync(["codesign", "--force", "--sign", "-", join(dist, t.asset)], { stderr: "inherit" })
    if (s.exitCode !== 0) throw new Error(`codesign ${t.asset}: exit ${s.exitCode}`)
  }
  await Bun.write(join(dist, `${t.asset}.gz`), Bun.gzipSync(await Bun.file(join(dist, t.asset)).bytes(), { level: 9 }))
}

/** The Homebrew formula for a tag, its four binaries pinned by the sums of the .gz files in `dir`. */
export const brew = async (tag: string, dir: string) => {
  const url = (asset: string) => `https://github.com/piepiaspace/effect-tavern/releases/download/${tag}/${asset}.gz`
  const pin = async (asset: string) =>
    `      url "${url(asset)}"\n      sha256 "${await sha256(join(dir, `${asset}.gz`))}"`
  // Homebrew's block names, then the assets'
  const both = async (block: string, os: string) => `  on_${block} do
    on_arm do
${await pin(`tavern-${os}-arm64`)}
    end
    on_intel do
${await pin(`tavern-${os}-x64`)}
    end
  end`
  return `# Generated by release/targets.ts for ${tag}; do not edit.
class Tavern < Formula
  desc "Effect Tavern: the tavern command"
  homepage "https://github.com/piepiaspace/effect-tavern"
  version "${tag.replace(/^v/, "")}"

${await both("macos", "darwin")}
${await both("linux", "linux")}

  def install
    # Homebrew unpacks the .gz to the one file it held
    bin.install Dir["*tavern-*"].first => "tavern"
    chmod 0755, bin/"tavern"
  end

  test do
    assert_equal "tavern #{version}", shell_output("#{bin}/tavern --version").strip
  end
end
`
}

if (import.meta.main) {
  const [command, a, b] = Bun.argv.slice(2)
  const targets = Bun.argv.slice(3).map((asset) => TARGETS.find((t) => t.asset === asset))
  if (command === "matrix") process.stdout.write(JSON.stringify(matrix()))
  else if (command === "compile" && targets.length && targets.every((t) => t !== undefined))
    for (const t of targets) await compile(t)
  else if (command === "brew" && a && b) process.stdout.write(await brew(a, b))
  else if (command === "checksums" && a) {
    const key = Bun.env["MYGO_UPDATER_PRIVATE_KEY"]
    if (!key) throw new Error("MYGO_UPDATER_PRIVATE_KEY is required")
    await createChecksums(a, key)
  } else {
    console.error(
      "usage: bun release/targets.ts matrix | compile <asset>... | brew <tag> <dir of .gz> | checksums <dir of .gz>",
    )
    process.exit(2)
  }
}
