// The release's names held together: every asset in release/targets.ts is one the installers or the formula ask for.
import assert from "node:assert/strict"
import { generateKeyPairSync, verify } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { createChecksums, isNativeTarget, TARGETS } from "../../release/targets.ts"

const root = join(import.meta.dirname, "../..")
const asked = ["install.sh", "install.ps1"].map((f) => readFileSync(join(root, "site/public", f), "utf8")).join("\n")

test("every asset is named once, and only a Windows one is an .exe", () => {
  const assets = new Set<string>()
  for (const t of TARGETS) {
    assert.ok(!assets.has(t.asset), `${t.asset} twice`)
    assets.add(t.asset)
    assert.equal(t.asset.endsWith(".exe"), t.os === "win32", t.asset)
  }
})

test("the installers ask for exactly the assets a release has", () => {
  // install.sh composes its Linux and macOS names; spell each out as it builds them
  const named = [
    "tavern-android",
    ...["arm64", "x64"].flatMap((cpu) => [`tavern-linux-${cpu}`, `tavern-linux-${cpu}-musl`, `tavern-darwin-${cpu}`]),
    ...[...asked.matchAll(/"(tavern-windows-[a-z0-9]+\.exe)"/g)].map((m) => m[1]),
  ]
  assert.deepEqual(TARGETS.map((t) => t.asset).sort(), [...new Set(named)].sort())
  assert.match(asked, /tavern-linux-\$cpu-musl/)
})

test("AOT is enabled only for targets matching the host platform, arch, and libc", () => {
  const nativeFor = (platform: NodeJS.Platform, arch: string, musl = false) =>
    TARGETS.filter((t) => isNativeTarget(t, { platform, arch, musl })).map((t) => t.asset)

  assert.deepEqual(nativeFor("darwin", "arm64"), ["tavern-darwin-arm64"])
  assert.deepEqual(nativeFor("darwin", "x64"), ["tavern-darwin-x64"])
  assert.deepEqual(nativeFor("linux", "x64", false), ["tavern-linux-x64"])
  assert.deepEqual(nativeFor("linux", "arm64", true), ["tavern-linux-arm64-musl"])
  assert.deepEqual(nativeFor("win32", "x64"), ["tavern-windows-x64.exe"])
  assert.deepEqual(nativeFor("android", "arm64"), ["tavern-android"])
})

test("createChecksums writes SHA256SUMS for every CLI asset and signs it with Ed25519", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-checksums-"))
  try {
    for (const t of TARGETS) writeFileSync(join(dir, `${t.asset}.gz`), `payload-${t.asset}`)
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const privDer = privateKey.export({ format: "der", type: "pkcs8" })
    const pubDer = publicKey.export({ format: "der", type: "spki" })
    const rawGoKey = Buffer.concat([privDer.subarray(privDer.length - 32), pubDer.subarray(pubDer.length - 32)])

    await createChecksums(dir, rawGoKey.toString("base64"))
    const manifest = readFileSync(join(dir, "SHA256SUMS"))
    const signature = readFileSync(join(dir, "SHA256SUMS.sig"))
    assert.equal(verify(null, manifest, publicKey, signature), true)
    const lines = manifest.toString("utf8").trim().split("\n")
    assert.equal(lines.length, TARGETS.length)
    for (const t of TARGETS)
      assert.ok(
        lines.some((l) => l.endsWith(`  ${t.asset}.gz`)),
        t.asset,
      )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
