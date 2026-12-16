// Card bundles on the local disk: a card folder, a .zip, or a card file whose assets sit beside it. A folder read never
// leaves its root: bundle paths are checked, then resolved through realpath (a symlink out is refused), and a name stored
// NFD on disk (macOS) meets the NFC one the card names. Bun/Node only.
import { open, readdir, readFile, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path"
import { BundleError, isZip, pickCardFile, zipSource, type ReadSource } from "@effect-tavern/runtime/src/bundle.ts"
import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { bundlePathError, normalizeBundlePath } from "@effect-tavern/runtime/src/media.ts"
import { Refused } from "./errors.ts"
import type { LocalDepotProvider } from "./depot.ts"

const missing = (path: string, message = `The card folder has no file ${path}`) =>
  new BundleError({ reason: "missing-asset", message, path })
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** `segments` under `dir`, each matched exactly or else by its NFC form against the directory's entries. */
const locate = async (dir: string, segments: readonly string[]): Promise<string | undefined> => {
  const direct = join(dir, ...segments)
  if (await exists(direct)) return direct
  let at = dir
  for (const seg of segments) {
    const names = await readdir(at).catch(() => undefined)
    const name = names?.find((n) => n === seg) ?? names?.find((n) => n.normalize("NFC") === seg)
    if (name === undefined) return undefined
    at = join(at, name)
  }
  return at
}

/** A card folder. The card is `cardFile` (relative to the root) or the one `pickCardFile` finds there. */
export const dirSource = (rootDir: string, cardFile?: string): ReadSource => {
  let real: Promise<string> | undefined
  const realRoot = () => (real ??= realpath(rootDir))

  const resolve = async (path: string): Promise<string> => {
    if (bundlePathError(path)) throw missing(path, `${path} is not a file path inside the card folder`)
    const root = await realRoot()
    const found = await locate(root, normalizeBundlePath(path).split("/"))
    if (found === undefined) throw missing(path)
    const target = await realpath(found).catch(() => undefined)
    if (target === undefined) throw missing(path)
    if (!target.startsWith(root + sep)) throw missing(path, `${path} leaves the card folder`)
    if (!(await stat(target)).isFile()) throw missing(path, `${path} is not a file`)
    return target
  }
  const bytes = async (target: string) => {
    const buf = await readFile(target)
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  return {
    kind: "dir",
    readCardText: async () => {
      const name =
        cardFile ??
        pickCardFile(
          (await readdir(await realRoot(), { withFileTypes: true }))
            .filter((d) => d.isFile() || d.isSymbolicLink())
            .map((d) => d.name),
        )
      const target = await resolve(name).catch((e) => {
        throw e instanceof BundleError ? new BundleError({ reason: "no-card", message: e.message, path: name }) : e
      })
      return { text: new TextDecoder().decode(await bytes(target)), entryPath: normalizeBundlePath(name) }
    },
    readAsset: async (path) => bytes(await resolve(path)),
  }
}

const zipMagic = async (path: string): Promise<boolean> => {
  const fh = await open(path, "r")
  try {
    const head = new Uint8Array(4)
    const { bytesRead } = await fh.read(head, 0, 4, 0)
    return isZip(head.subarray(0, bytesRead))
  } finally {
    await fh.close()
  }
}

/** What the CLI was pointed at: a folder, a .zip (no size ceiling: the disk is the player's), or a card file read with
 *  the folder it sits in. */
export const sourceForPath = async (path: string): Promise<ReadSource> => {
  const info = await stat(path).catch(() => undefined)
  if (!info) throw new BundleError({ reason: "no-card", message: `Nothing at ${path}`, path })
  if (info.isDirectory()) return dirSource(path)
  if (/\.zip$/i.test(path) || (await zipMagic(path))) {
    const buf = await readFile(path)
    return zipSource(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  }
  return dirSource(dirname(path), basename(path))
}

/** Local directory card library backend (Bun/Node only; injected by CLI/server hosts, never bundled into the app). */
export const fsLocalDepot: LocalDepotProvider = {
  resolve: (location) => resolvePath(location),
  open: (location) => {
    const root = resolvePath(location)
    const under = (file: string) => {
      const path = join(root, file)
      const inside = relative(root, path)
      if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
        throw new Refused({ code: "depot-unreadable", message: `${file}: outside the library`, status: 502 })
      return path
    }
    return {
      index: async () => {
        const file = under("index.json")
        const info = await stat(file)
        if (info.size > CARD_BYTES)
          throw new Refused({ code: "depot-unreadable", message: `${location}: index too large`, status: 502 })
        return readFile(file, "utf8")
      },
      source: async (file) => sourceForPath(under(file)),
    }
  },
}
