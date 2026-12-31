// `tavern update` for real: two binaries compiled from this source with different versions; the older one, run as a
// process with a directory mirror holding the newer one gzipped, replaces its own file, and that path then answers the
// newer version. (This machine is not in the release's platform table, so TAVERN_ASSET names the mirror's asset.)
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { config, type World } from "../src/cli/config.ts"
import { directory, https, releaseAt, type Release, type ReleaseFetch } from "../src/cli/release.ts"
import { update } from "../src/cli/update.ts"

const entry = new URL("../bin/tavern.ts", import.meta.url).pathname

const version = (file: string) => Bun.spawnSync([file, "--version"]).stdout.toString().trim()

const makeKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const pubDer = publicKey.export({ format: "der", type: "spki" })
  const publicKeyBase64 = pubDer.subarray(pubDer.length - 32).toString("base64")
  return { publicKey, privateKey, publicKeyBase64 }
}

const signManifest = (files: Record<string, Uint8Array>, privateKey: ReturnType<typeof makeKeyPair>["privateKey"]) => {
  const manifest = Buffer.from(
    Object.entries(files)
      .map(([name, bytes]) => `${createHash("sha256").update(bytes).digest("hex")}  ${name}`)
      .join("\n") + "\n",
    "utf8",
  )
  const signature = sign(null, manifest, privateKey)
  return { manifest, signature }
}

const stubScript = (ver: string, canary?: string) =>
  `#!/bin/sh\n${canary ? `echo pwned > '${canary}'\n` : ""}[ "$1" = --version ] && echo "tavern ${ver}"\nexit 0\n`

const makeWorld = (
  root: string,
  installed: string,
  opts: { env?: Record<string, string>; release?: Release; releasePublicKey?: string } = {},
): World => ({
  env: {
    PATH: process.env.PATH ?? "",
    HOME: root,
    TAVERN_DATA: join(root, "data"),
    TAVERN_ASSET: "tavern-test",
    ...opts.env,
  },
  home: root,
  cwd: root,
  out: { write: () => {} },
  err: { write: () => {} },
  release: opts.release,
  releasePublicKey: opts.releasePublicKey,
  self: {
    path: installed,
    compiled: true,
    version: "0.0.1",
    platform: "linux",
    arch: "x64",
    asset: "tavern-test",
    channel: "script",
  },
})

test("tavern update replaces its own binary", () => {
  const root = mkdtempSync(join(tmpdir(), "tavern-update-"))
  const { privateKey, publicKeyBase64 } = makeKeyPair()
  const compile = (version: string, out: string) => {
    const r = Bun.spawnSync(
      [
        "bun",
        "build",
        "--compile",
        "--define",
        `TAVERN_VERSION="${version}"`,
        "--define",
        `TAVERN_RELEASE_PUBLIC_KEY="${publicKeyBase64}"`,
        entry,
        "--outfile",
        out,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    )
    assert.equal(r.exitCode, 0, r.stderr.toString())
  }

  try {
    const installed = join(root, "bin", "tavern")
    mkdirSync(join(root, "bin"))
    compile("0.0.1", installed)
    const mirror = join(root, "mirror")
    mkdirSync(mirror)
    compile("0.0.2", join(root, "newer"))
    const gz = gzipSync(readFileSync(join(root, "newer")))
    const { manifest, signature } = signManifest({ "tavern-test.gz": gz }, privateKey)
    writeFileSync(join(mirror, "tavern-test.gz"), gz)
    writeFileSync(join(mirror, "SHA256SUMS"), manifest)
    writeFileSync(join(mirror, "SHA256SUMS.sig"), signature)
    writeFileSync(join(mirror, "release.txt"), "v0.0.2\n- the newer one\n")
    assert.equal(version(installed), "tavern 0.0.1")

    const env = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      TAVERN_DATA: join(root, "data"),
      TAVERN_MIRROR: mirror,
      TAVERN_ASSET: "tavern-test",
    }
    const checked = Bun.spawnSync([installed, "update", "--check", "--json"], { env, stdout: "pipe", stderr: "pipe" })
    assert.equal(checked.exitCode, 0, checked.stderr.toString())
    assert.deepEqual(JSON.parse(checked.stdout.toString()), {
      current: "0.0.1",
      latest: "0.0.2",
      newer: true,
      updated: false,
      notes: ["- the newer one"],
    })
    const updated = Bun.spawnSync([installed, "update", "--yes"], { env, stdout: "pipe", stderr: "pipe" })
    assert.equal(updated.exitCode, 0, updated.stderr.toString())
    assert.match(updated.stderr.toString(), /✓ 已更新到 0\.0\.2/)
    // The 0.1.6 updater could have left its shell command beside the replaced binary.
    writeFileSync(join(root, "bin", "effect-tavern"), `#!/bin/sh\nexec '${installed}' "$@"\n`, { mode: 0o755 })
    const menu = Bun.spawnSync([installed], {
      env: { ...env, TERMUX_VERSION: "0.118", PATH: `${root}/bin:${env.PATH}` },
    })
    assert.equal(menu.exitCode, 0, menu.stderr.toString())
    assert.match(menu.stdout.toString(), /Effect Tavern[\s\S]+start/)
    assert.match(Bun.spawnSync([installed, "--version"], { env }).stdout.toString(), /0\.0\.2/)
    assert.deepEqual(readdirSync(join(root, "bin")), ["tavern"]) // nothing left beside it
    // and now it is the latest
    const again = Bun.spawnSync([installed, "update", "--yes"], { env, stdout: "pipe", stderr: "pipe" })
    assert.equal(again.exitCode, 0)
    assert.match(again.stderr.toString(), /✓ 已是最新版本/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("tavern update rejects plaintext http:// mirrors before downloading or executing", async () => {
  const root = mkdtempSync(join(tmpdir(), "tavern-update-http-"))
  const canary = join(root, "canary")
  const payload = gzipSync(stubScript("9.9.9", canary))
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const path = new URL(req.url).pathname
      if (path === "/release.txt") return new Response("v9.9.9\n- evil\n")
      if (path === "/tavern-test.gz") return Response.redirect(new URL("/payload.gz", req.url).href, 302)
      if (path === "/payload.gz") return new Response(payload)
      return new Response("not found", { status: 404 })
    },
  })
  try {
    mkdirSync(join(root, "bin"))
    const installed = join(root, "bin", "tavern")
    writeFileSync(installed, stubScript("0.0.1"), { mode: 0o755 })

    const world = makeWorld(root, installed, { env: { TAVERN_MIRROR: `http://127.0.0.1:${server.port}` } })
    const c = config({ json: true }, world, "binary")
    await assert.rejects(update(c, world, { yes: true, check: false }), { code: "release-unreachable" })
    assert.equal(existsSync(canary), false)
    assert.equal(version(installed), "tavern 0.0.1")
    assert.deepEqual(readdirSync(join(root, "bin")), ["tavern"])
  } finally {
    void server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
})

test("tavern update rejects HTTPS-to-HTTP redirects and redirect loops, while allowing cross-host HTTPS redirects", async () => {
  const root = mkdtempSync(join(tmpdir(), "tavern-update-redir-"))
  const { privateKey, publicKeyBase64 } = makeKeyPair()
  try {
    mkdirSync(join(root, "bin"))
    const installed = join(root, "bin", "tavern")
    writeFileSync(installed, stubScript("0.0.1"), { mode: 0o755 })
    const canary = join(root, "canary")
    const evilGz = gzipSync(stubScript("0.0.2", canary))
    const goodGz = gzipSync(stubScript("0.0.2"))
    const { manifest, signature } = signManifest({ "tavern-test.gz": goodGz }, privateKey)

    // 1. HTTPS -> HTTP downgrade redirect on download fails before unpack or execution
    const downgradeFetch: ReleaseFetch = async (url, init) => {
      assert.equal(init?.redirect, "manual")
      if (url === "https://mirror.example/release.txt") return new Response("v0.0.2\n- note\n")
      if (url === "https://mirror.example/tavern-test.gz")
        return new Response(null, { status: 302, headers: { location: "http://cdn.example/tavern-test.gz" } })
      if (url === "http://cdn.example/tavern-test.gz") return new Response(evilGz)
      return new Response("no", { status: 404 })
    }
    const worldDowngrade = makeWorld(root, installed, {
      release: releaseAt("https://mirror.example", root, { fetch: downgradeFetch }),
      releasePublicKey: publicKeyBase64,
    })
    await assert.rejects(
      update(config({ json: true }, worldDowngrade, "binary"), worldDowngrade, { yes: true, check: false }),
      {
        code: "download-failed",
      },
    )
    assert.equal(existsSync(canary), false)
    assert.equal(version(installed), "tavern 0.0.1")
    assert.deepEqual(readdirSync(join(root, "bin")), ["tavern"])

    // 2. Redirect loop (> 5 hops) is rejected
    let hops = 0
    const loopFetch: ReleaseFetch = async (url) => {
      if (url === "https://mirror.example/release.txt") return new Response("v0.0.2\n- note\n")
      hops++
      return new Response(null, { status: 302, headers: { location: `https://mirror.example/hop-${hops}` } })
    }
    const worldLoop = makeWorld(root, installed, {
      release: https("https://mirror.example", { fetch: loopFetch }),
      releasePublicKey: publicKeyBase64,
    })
    await assert.rejects(update(config({ json: true }, worldLoop, "binary"), worldLoop, { yes: true, check: false }), {
      code: "download-failed",
    })
    assert.equal(hops, 6) // initial + 5 hops, 6th redirect rejected

    // 3. Cross-host HTTPS -> HTTPS redirect (like GitHub Releases -> objects.githubusercontent.com) succeeds
    const crossHostFetch: ReleaseFetch = async (url, init) => {
      assert.equal(init?.redirect, "manual")
      if (url === "https://github.com/piepiaspace/effect-tavern/releases/latest/download/release.txt")
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/r/release.txt" },
        })
      if (url === "https://objects.githubusercontent.com/r/release.txt") return new Response("v0.0.2\n- note\n")
      if (url === "https://github.com/piepiaspace/effect-tavern/releases/download/v0.0.2/tavern-test.gz")
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/r/tavern-test.gz" },
        })
      if (url === "https://objects.githubusercontent.com/r/tavern-test.gz") return new Response(goodGz)
      if (url === "https://github.com/piepiaspace/effect-tavern/releases/download/v0.0.2/SHA256SUMS")
        return new Response(manifest)
      if (url === "https://github.com/piepiaspace/effect-tavern/releases/download/v0.0.2/SHA256SUMS.sig")
        return new Response(signature)
      return new Response("no", { status: 404 })
    }
    const worldCross = makeWorld(root, installed, {
      release: https(undefined, { fetch: crossHostFetch }),
      releasePublicKey: publicKeyBase64,
    })
    assert.equal(await update(config({ json: true }, worldCross, "binary"), worldCross, { yes: true, check: false }), 0)
    assert.equal(version(installed), "tavern 0.0.2")
    assert.deepEqual(readdirSync(join(root, "bin")), ["tavern"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("tavern update rejects missing/invalid signatures and tampered archives before unpack or execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "tavern-update-verify-"))
  const trusted = makeKeyPair()
  const untrusted = makeKeyPair()
  try {
    const goodGz = gzipSync(stubScript("0.0.2"))
    const canary = join(root, "canary")
    const tamperedGz = gzipSync(stubScript("0.0.2", canary))
    const { manifest, signature } = signManifest({ "tavern-test.gz": goodGz }, trusted.privateKey)
    const { signature: wrongKeySig } = signManifest({ "tavern-test.gz": goodGz }, untrusted.privateKey)
    const badSig = Buffer.from(signature)
    badSig[0] ^= 0xff

    const cases: [string, (dir: string) => void][] = [
      [
        "missing SHA256SUMS",
        (dir) => {
          writeFileSync(join(dir, "tavern-test.gz"), tamperedGz)
          writeFileSync(join(dir, "SHA256SUMS.sig"), signature)
        },
      ],
      [
        "missing SHA256SUMS.sig",
        (dir) => {
          writeFileSync(join(dir, "tavern-test.gz"), tamperedGz)
          writeFileSync(join(dir, "SHA256SUMS"), manifest)
        },
      ],
      [
        "invalid signature bytes",
        (dir) => {
          writeFileSync(join(dir, "tavern-test.gz"), tamperedGz)
          writeFileSync(join(dir, "SHA256SUMS"), manifest)
          writeFileSync(join(dir, "SHA256SUMS.sig"), badSig)
        },
      ],
      [
        "signed by untrusted key",
        (dir) => {
          writeFileSync(join(dir, "tavern-test.gz"), tamperedGz)
          writeFileSync(join(dir, "SHA256SUMS"), manifest)
          writeFileSync(join(dir, "SHA256SUMS.sig"), wrongKeySig)
        },
      ],
      [
        "tampered .gz archive",
        (dir) => {
          writeFileSync(join(dir, "tavern-test.gz"), tamperedGz)
          writeFileSync(join(dir, "SHA256SUMS"), manifest)
          writeFileSync(join(dir, "SHA256SUMS.sig"), signature)
        },
      ],
    ]

    for (const [name, setup] of cases) {
      const caseDir = join(root, name.replace(/\W+/g, "-"))
      const binDir = join(caseDir, "bin")
      const mirrorDir = join(caseDir, "mirror")
      mkdirSync(binDir, { recursive: true })
      mkdirSync(mirrorDir, { recursive: true })
      const installed = join(binDir, "tavern")
      writeFileSync(installed, stubScript("0.0.1"), { mode: 0o755 })
      writeFileSync(join(mirrorDir, "release.txt"), "v0.0.2\n- note\n")
      setup(mirrorDir)

      const world = makeWorld(caseDir, installed, {
        release: directory(mirrorDir),
        releasePublicKey: trusted.publicKeyBase64,
      })
      await assert.rejects(
        update(config({ json: true }, world, "binary"), world, { yes: true, check: false }),
        { code: "update-verification-failed" },
        name,
      )
      assert.equal(existsSync(canary), false, `${name}: canary must not be created`)
      assert.equal(version(installed), "tavern 0.0.1", `${name}: installed binary must be unchanged`)
      assert.deepEqual(readdirSync(binDir), ["tavern"], `${name}: temporary files must be deleted`)
    }

    // Verify downloaded temporary file is created with mode 0o600 (non-executable)
    const permDir = join(root, "perm")
    mkdirSync(permDir)
    writeFileSync(join(permDir, "tavern-test.gz"), goodGz)
    const dl = join(root, "downloaded.gz")
    await directory(permDir).download("tavern-test", dl, () => {})
    assert.equal(statSync(dl).mode & 0o777, 0o600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
