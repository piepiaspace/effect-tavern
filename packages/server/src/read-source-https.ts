// Card bundles read over https: a card's bytes as fetched (a .zip, or a card file's text), and a card published as a
// text file on a static host with its files beside it. Browser-safe, as library.ts `importLink` and depot.ts run in the
// app's WebView. Nothing here fetches: a caller hands in the bytes and the reader (remote.ts `readHttpsBytes`).
import { BundleError, isZip, textSource, zipSource, type ReadSource } from "@effect-tavern/runtime/src/bundle.ts"
import { BUNDLE_UPLOAD_BYTES, CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { bundlePathError, normalizeBundlePath } from "@effect-tavern/runtime/src/media.ts"
import { Refused } from "./errors.ts"

const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

/** A source whose every read is `e`: so the shelf, which reads it, is what says why. */
const refusing = (kind: ReadSource["kind"], e: BundleError): ReadSource => ({
  kind,
  readCardText: async () => {
    throw e
  },
  readAsset: async () => {
    throw e
  },
})

/** A card file's bytes as its text: within the card ceiling and UTF-8, else the reason it is no card. */
const cardText = (bytes: Uint8Array, entryPath: string): string | BundleError => {
  if (bytes.byteLength > CARD_BYTES)
    return new BundleError({
      reason: "too-large",
      message: `card text over ${CARD_BYTES >> 20} MB`,
      path: entryPath,
      limit: CARD_BYTES,
    })
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return new BundleError({
      reason: "no-card",
      message: `${entryPath} is neither a card's text nor a .zip`,
      path: entryPath,
    })
  }
}

/** Where a text card's files are fetched from: `read` takes an absolute URL and the bytes it may still take; it throws
 *  `BundleError` missing-asset for a file the host does not have (said again here with the path) and `Refused`
 *  `too-large` past its ceiling. */
export interface HttpsDir {
  /** The card file's own address, its ?query included: every file it names is fetched with the same query. */
  readonly cardUrl: string | URL
  /** The base no file may leave (a card library's directory). */
  readonly root: string
  readonly read: (url: URL, maxBytes: number) => Promise<Uint8Array>
}

/** A card file published as text on a static host: its bundle paths are files beside it, under its directory and
 *  `root`, together no more than `BUNDLE_UPLOAD_BYTES` with the card. */
export const httpsDirSource = ({ cardUrl, text, root, read }: HttpsDir & { text: string }): ReadSource => {
  const card = new URL(cardUrl)
  const dir = new URL(".", card)
  dir.search = ""
  dir.hash = ""
  const entryPath = decodeURIComponent(card.pathname.slice(card.pathname.lastIndexOf("/") + 1))
  let spent = new TextEncoder().encode(text).byteLength
  const missing = (path: string, message: string) => new BundleError({ reason: "missing-asset", message, path })
  const tooLarge = (path: string) =>
    new BundleError({
      reason: "too-large",
      message: `The card's files add up to more than ${BUNDLE_UPLOAD_BYTES} bytes`,
      path,
      limit: BUNDLE_UPLOAD_BYTES,
    })
  return {
    kind: "https",
    readCardText: async () => ({ text, entryPath }),
    readAsset: async (path) => {
      if (bundlePathError(path)) throw missing(path, `${path} is not a file path beside the card`)
      const url = new URL(
        normalizeBundlePath(path)
          .split("/")
          .map((s) => encodeURIComponent(s))
          .join("/"),
        dir,
      )
      if (!url.href.startsWith(dir.href) || !url.href.startsWith(root))
        throw missing(path, `${path} leaves the card's directory`)
      url.search = card.search
      const left = BUNDLE_UPLOAD_BYTES - spent
      if (left <= 0) throw tooLarge(path)
      let bytes: Uint8Array
      try {
        bytes = await read(url, left)
      } catch (e) {
        if (e instanceof BundleError && e.reason === "missing-asset")
          throw missing(path, `The card's host has no file ${path}`)
        if (e instanceof Refused && e.code === "too-large") throw tooLarge(path)
        throw e
      }
      spent += bytes.byteLength
      return bytes
    },
  }
}

/** A card as fetched: a .zip is the bundle; text is the card, carrying no files unless `beside` says where they are. */
export const bytesSource = (bytes: Uint8Array, entryPath: string, beside?: HttpsDir): ReadSource => {
  if (isZip(bytes)) return zipSource(bytes, { maxUncompressedBytes: BUNDLE_UPLOAD_BYTES })
  const text = cardText(bytes, entryPath)
  if (text instanceof BundleError) return refusing(beside ? "https" : "text", text)
  return beside ? httpsDirSource({ ...beside, text }) : textSource(text, entryPath)
}
