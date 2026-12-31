// Where a new version comes from: the project's releases on GitHub, a mirror of their download directory
// (TAVERN_MIRROR), or a directory on this machine (a mirror given as a path; tests). One small interface (`Release`)
// with an https adapter and a directory adapter.
//
// The contract with the installer (install.sh), held by both halves: every asset sits under
// `releases/latest/download/` and `releases/download/<tag>/`; `release.txt` is the tag on its first line (`v0.9.2`), then
// the notes, one `- ` line each; a build's binary is `<asset>.gz`, the
// asset names in release/targets.ts. A mirror replaces the `latest/download` base for
// every file; without one, after reading release.txt the binary is fetched from that tag's own directory.
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto"
import { closeSync, openSync, writeSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { errno, Failed } from "./failed.ts"

const REPO = "piepiaspace/effect-tavern"
const LATEST = `https://github.com/${REPO}/releases/latest/download`
const TAGGED = (tag: string) => `https://github.com/${REPO}/releases/download/${tag}`
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_SIGNATURE_BYTES = 4096
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
const DEFAULT_RELEASE_PUBLIC_KEY = "Bksyszg4I/PeK8SDznGN8IOUT/e5uTEt/H4Ro2JI5AY="

declare const TAVERN_RELEASE_PUBLIC_KEY: string | undefined
const embeddedReleasePublicKey =
  typeof TAVERN_RELEASE_PUBLIC_KEY === "string" && TAVERN_RELEASE_PUBLIC_KEY
    ? TAVERN_RELEASE_PUBLIC_KEY
    : DEFAULT_RELEASE_PUBLIC_KEY

export interface Latest {
  /** The release's tag, as `v0.9.2`. */
  tag: string
  /** The notes, one line each, as release.txt has them (`- ...`). */
  notes: string[]
}
export type OnBytes = (got: number, total: number | undefined) => void
export type ReleaseFetch = (input: string, init?: RequestInit) => Promise<Response>
export interface ReleaseOptions {
  readonly fetch?: ReleaseFetch
}
export interface Checksums {
  readonly manifest: Uint8Array
  readonly signature: Uint8Array
}

export interface Release {
  /** Where it reads from, for a person (`github.com`, a mirror's host, a directory). */
  readonly where: string
  latest(): Promise<Latest>
  /** `<asset>.gz` into the file `to`, reporting bytes as they arrive. */
  download(asset: string, to: string, onBytes: OnBytes): Promise<void>
  /** `SHA256SUMS` and its Ed25519 signature `SHA256SUMS.sig` for this release. */
  checksums(): Promise<Checksums>
}

/** The version a tag names: `v0.9.2` is `0.9.2`, as the binary is stamped. */
export const versionOf = (tag: string) => tag.replace(/^v/, "")

export const newerVersion = (target: string, current: string) =>
  current === "dev" || Bun.semver.order(target, current) > 0

/** release.txt: the tag, then the notes. Anything else (a captive portal's page, an empty file) is no release. */
export const parseRelease = (text: string, where: string): Latest => {
  const [first = "", ...rest] = text.replace(/^﻿/, "").split(/\r?\n/)
  const tag = first.trim()
  if (!/^v?\d+\.\d+/.test(tag))
    throw new Failed({
      code: "release-unreachable",
      message: `release.txt at ${where} does not begin with a version`,
      host: where,
    })
  return { tag, notes: rest.map((l) => l.trimEnd()).filter((l) => l.trim() !== "") }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

type FetchErrorCode = "release-unreachable" | "download-failed" | "update-verification-failed"

const assertHttpsUrl = (raw: string, code: FetchErrorCode): URL => {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Failed({
      code,
      message: `${raw}: invalid release URL`,
      host: hostOf(raw),
    })
  }
  if (url.protocol !== "https:")
    throw new Failed({
      code,
      message: `${raw}: release URL must use https://`,
      host: hostOf(raw),
    })
  return url
}

/** Follows at most MAX_REDIRECTS manually, rejecting any redirect off `https:`. */
const fetchHttps = async (
  rawUrl: string,
  options: { signal?: AbortSignal; fetch?: ReleaseFetch; code: FetchErrorCode },
): Promise<Response> => {
  const io: ReleaseFetch = options.fetch ?? ((input, init) => fetch(input, init))
  let current = assertHttpsUrl(rawUrl, options.code)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await io(current.href, { signal: options.signal, redirect: "manual" })
    if (!REDIRECT_STATUSES.has(response.status)) return response
    await response.body?.cancel()
    if (hop === MAX_REDIRECTS)
      throw new Failed({
        code: options.code,
        message: `${rawUrl}: too many redirects (limit ${MAX_REDIRECTS})`,
        host: current.host,
        status: response.status,
      })
    const location = response.headers.get("location")
    if (!location)
      throw new Failed({
        code: options.code,
        message: `${current.href}: HTTP ${response.status} without Location header`,
        host: current.host,
        status: response.status,
      })
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new Failed({
        code: options.code,
        message: `${current.href}: invalid redirect target ${location}`,
        host: current.host,
        status: response.status,
      })
    }
    if (next.protocol !== "https:")
      throw new Failed({
        code: options.code,
        message: `${current.href}: redirected to non-HTTPS URL ${next.href}`,
        host: next.host || current.host,
        status: response.status,
      })
    current = next
  }
  throw new Failed({
    code: options.code,
    message: `${rawUrl}: too many redirects (limit ${MAX_REDIRECTS})`,
    host: current.host,
  })
}

const readLimitedBytes = async (
  response: Response,
  maxBytes: number,
  url: string,
  code: FetchErrorCode,
): Promise<Uint8Array> => {
  const declared = Number(response.headers.get("content-length") ?? 0)
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel()
    throw new Failed({ code, message: `${url}: exceeds ${maxBytes} bytes`, host: hostOf(url) })
  }
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Failed({ code, message: `${url}: exceeds ${maxBytes} bytes`, host: hostOf(url) })
    }
    chunks.push(value)
  }
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(size)
  for (let i = 0, at = 0; i < chunks.length; at += chunks[i].byteLength, i++) out.set(chunks[i], at)
  return out
}

const parsePublicKey = (raw: string, host?: string) => {
  const trimmed = raw.trim()
  try {
    if (trimmed.startsWith("-----BEGIN")) return createPublicKey(trimmed)
    const decoded = Buffer.from(trimmed, "base64")
    if (decoded.length !== 32) throw new Error(`expected 32-byte Ed25519 public key, got ${decoded.length} bytes`)
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, decoded]), format: "der", type: "spki" })
  } catch (e) {
    throw new Failed({
      code: "update-verification-failed",
      message: `invalid release public key: ${(e as Error).message}`,
      ...(host && { host }),
    })
  }
}

const decodeSignature = (sig: Uint8Array, host?: string): Buffer => {
  if (sig.byteLength === 64) return Buffer.from(sig)
  const text = new TextDecoder().decode(sig).trim()
  if (/^[A-Za-z0-9+/=]+$/.test(text)) {
    const decoded = Buffer.from(text, "base64")
    if (decoded.length === 64) return decoded
  }
  throw new Failed({
    code: "update-verification-failed",
    message: `SHA256SUMS.sig has invalid length (${sig.byteLength} bytes)`,
    ...(host && { host }),
  })
}

const parseChecksums = (text: string, host?: string): Map<string, string> => {
  const entries = new Map<string, string>()
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = /^([0-9a-f]{64})[ \t]+\*?(\S+)$/i.exec(line)
    if (!match)
      throw new Failed({
        code: "update-verification-failed",
        message: `malformed SHA256SUMS line: ${line.slice(0, 80)}`,
        ...(host && { host }),
      })
    const digest = match[1].toLowerCase()
    const name = match[2]
    if (entries.has(name))
      throw new Failed({
        code: "update-verification-failed",
        message: `duplicate SHA256SUMS entry for ${name}`,
        ...(host && { host }),
      })
    entries.set(name, digest)
  }
  return entries
}

/** Verifies the Ed25519 signature over `SHA256SUMS` and checks that `file` matches the entry for `${asset}.gz`. */
export const verifyAsset = async (params: {
  manifest: Uint8Array
  signature: Uint8Array
  asset: string
  file: string
  publicKey?: string
  host?: string
}): Promise<void> => {
  const key = parsePublicKey(params.publicKey ?? embeddedReleasePublicKey, params.host)
  const sig = decodeSignature(params.signature, params.host)
  let valid = false
  try {
    valid = verify(null, Buffer.from(params.manifest), key, sig)
  } catch {
    valid = false
  }
  if (!valid)
    throw new Failed({
      code: "update-verification-failed",
      message: "SHA256SUMS signature verification failed",
      ...(params.host && { host: params.host }),
    })
  const entries = parseChecksums(new TextDecoder().decode(params.manifest), params.host)
  const name = `${params.asset}.gz`
  const expected = entries.get(name)
  if (!expected)
    throw new Failed({
      code: "update-verification-failed",
      message: `SHA256SUMS does not contain an entry for ${name}`,
      ...(params.host && { host: params.host }),
    })
  const hash = createHash("sha256")
  for await (const chunk of Bun.file(params.file).stream()) hash.update(chunk)
  const actual = hash.digest("hex")
  const expectedBuf = Buffer.from(expected, "hex")
  const actualBuf = Buffer.from(actual, "hex")
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf))
    throw new Failed({
      code: "update-verification-failed",
      message: `SHA-256 checksum mismatch for ${name}`,
      ...(params.host && { host: params.host }),
    })
}

/** A file's bytes as they arrive, into `to` (mode 0o600, non-executable). */
const save = async (body: ReadableStream<Uint8Array>, to: string, total: number | undefined, onBytes: OnBytes) => {
  const fd = openSync(to, "w", 0o600)
  let got = 0
  try {
    for await (const chunk of body) {
      for (let at = 0; at < chunk.length;) at += writeSync(fd, chunk, at)
      got += chunk.byteLength
      onBytes(got, total)
    }
  } finally {
    closeSync(fd)
  }
  if (total !== undefined && got !== total) throw new Error(`got ${got} of ${total} bytes`)
}

/** The releases on GitHub, or a mirror of their download directory at `mirror` (HTTPS only). */
export const https = (mirror?: string, options?: ReleaseOptions): Release => {
  const base = (mirror ?? LATEST).replace(/\/+$/, "")
  assertHttpsUrl(base, "release-unreachable")
  let tagged: string | undefined
  const fetchAssetBytes = async (url: string, maxBytes: number): Promise<Uint8Array> => {
    let response: Response
    try {
      response = await fetchHttps(url, {
        signal: AbortSignal.timeout(20_000),
        fetch: options?.fetch,
        code: "update-verification-failed",
      })
    } catch (e) {
      if (e instanceof Failed) throw e
      throw new Failed({
        code: "update-verification-failed",
        message: `${url}: ${(e as Error).message}`,
        host: hostOf(url),
        ...(errno(e) && { errno: errno(e) }),
      })
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Failed({
        code: "update-verification-failed",
        message: `${url}: HTTP ${response.status}`,
        host: hostOf(url),
        status: response.status,
      })
    }
    return readLimitedBytes(response, maxBytes, url, "update-verification-failed")
  }
  return {
    where: hostOf(base),
    latest: async () => {
      const url = `${base}/release.txt`
      let response: Response
      try {
        response = await fetchHttps(url, {
          signal: AbortSignal.timeout(20_000),
          fetch: options?.fetch,
          code: "release-unreachable",
        })
      } catch (e) {
        if (e instanceof Failed) throw e
        throw new Failed({
          code: "release-unreachable",
          message: `${url}: ${(e as Error).message}`,
          host: hostOf(url),
          ...(errno(e) && { errno: errno(e) }),
        })
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new Failed({
          code: "release-unreachable",
          message: `${url}: HTTP ${response.status}`,
          host: hostOf(url),
          status: response.status,
        })
      }
      const latest = parseRelease(await response.text(), hostOf(url))
      if (!mirror) tagged = TAGGED(latest.tag)
      return latest
    },
    download: async (asset, to, onBytes) => {
      const url = `${tagged ?? base}/${asset}.gz`
      // a stall, not a slow phone line, ends a download: no total deadline, a minute without a byte
      const ctl = new AbortController()
      let timer = setTimeout(() => ctl.abort(), 60_000)
      const beat: OnBytes = (got, total) => {
        clearTimeout(timer)
        timer = setTimeout(() => ctl.abort(), 60_000)
        onBytes(got, total)
      }
      try {
        const response = await fetchHttps(url, {
          signal: ctl.signal,
          fetch: options?.fetch,
          code: "download-failed",
        })
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          throw new Failed({
            code: "download-failed",
            message: `${url}: HTTP ${response.status}`,
            host: hostOf(url),
            status: response.status,
          })
        }
        const length = Number(response.headers.get("content-length"))
        await save(response.body, to, Number.isFinite(length) && length > 0 ? length : undefined, beat)
      } catch (e) {
        if (e instanceof Failed) throw e
        throw new Failed({
          code: "download-failed",
          message: `${url}: ${(e as Error).message}`,
          host: hostOf(url),
          ...(errno(e) && { errno: errno(e) }),
        })
      } finally {
        clearTimeout(timer)
      }
    },
    checksums: async () => {
      const root = tagged ?? base
      const [manifest, signature] = await Promise.all([
        fetchAssetBytes(`${root}/SHA256SUMS`, MAX_MANIFEST_BYTES),
        fetchAssetBytes(`${root}/SHA256SUMS.sig`, MAX_SIGNATURE_BYTES),
      ])
      return { manifest, signature }
    },
  }
}

/** A directory holding release.txt, SHA256SUMS, SHA256SUMS.sig and the `.gz` assets, as a mirror on this machine. */
export const directory = (dir: string): Release => ({
  where: dir,
  latest: async () => {
    let text: string
    try {
      text = await Bun.file(join(dir, "release.txt")).text()
    } catch (e) {
      throw new Failed({
        code: "release-unreachable",
        message: `${dir}/release.txt: ${(e as Error).message}`,
        host: dir,
        ...(errno(e) && { errno: errno(e) }),
      })
    }
    return parseRelease(text, dir)
  },
  download: async (asset, to, onBytes) => {
    const from = join(dir, `${asset}.gz`)
    try {
      const file = Bun.file(from)
      await save(file.stream(), to, file.size, onBytes)
    } catch (e) {
      throw new Failed({
        code: "download-failed",
        message: `${from}: ${(e as Error).message}`,
        host: dir,
        ...(errno(e) && { errno: errno(e) }),
      })
    }
  },
  checksums: async () => {
    const read = async (name: string) => {
      const from = join(dir, name)
      try {
        return await Bun.file(from).bytes()
      } catch (e) {
        throw new Failed({
          code: "update-verification-failed",
          message: `${from}: ${(e as Error).message}`,
          host: dir,
          ...(errno(e) && { errno: errno(e) }),
        })
      }
    }
    const [manifest, signature] = await Promise.all([read("SHA256SUMS"), read("SHA256SUMS.sig")])
    return { manifest, signature }
  },
})

/** The release a mirror names: an https:// URL is a mirror of the download directory (http:// is rejected), anything
 *  else a directory here (against `cwd`); none, the project's GitHub releases. */
export const releaseAt = (mirror: string | undefined, cwd: string, options?: ReleaseOptions): Release => {
  if (!mirror) return https(undefined, options)
  if (/^https:\/\//i.test(mirror)) return https(mirror, options)
  if (/^file:\/\//i.test(mirror)) {
    const path = mirror.replace(/^file:\/\//i, "")
    return directory(isAbsolute(path) ? path : resolve(cwd, path))
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(mirror))
    throw new Failed({
      code: "release-unreachable",
      message: `${mirror}: release mirrors must use https://`,
      host: hostOf(mirror),
    })
  return directory(isAbsolute(mirror) ? mirror : resolve(cwd, mirror))
}
