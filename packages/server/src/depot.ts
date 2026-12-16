import { CardId, DepotId } from "@effect-tavern/runtime/src/ids.ts"
// A card library (卡库; in code a depot, since "library" is the install's own store): somewhere cards are kept that the
// install does not own. It is optional twice over: the program knows none until the player names one, and nothing else
// reads this module — without it cards still arrive as files and from the workshop. A depot is a directory or an https
// URL holding `index.json` and the card files it names:
//
//   { "name": "…", "entries": [{ "id", "title", "file", "summary"?, "creator"?, "version"?, "type"? }] }
//
// `file` is relative to the index and stays under it. `type` is "card" when absent; an entry of a type this build does
// not know is skipped, so an index may carry other things later. `depot(location)` only reads: the index, and one
// entry as a bundle source (a .zip, or a card file with the files it names beside it, under the library). Nothing of a depot is on the shelf until `pull` takes a card, and what it takes is a copy, the player's
// from then on (shelf.ts `install`, origin `depot`): the depot is never read again for a story. An update is the same
// pull over the card, asked for by the player; nothing here checks or fetches on its own.
// The registry (`depots`) is the install's list of locations (data.ts `depot`). A directory is named from the CLI
// only: the wire takes https alone, so a browser never points the server at a path.
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import { sha1 } from "@noble/hashes/legacy.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { BundleError, type ReadSource } from "@effect-tavern/runtime/src/bundle.ts"
import {
  BUNDLE_UPLOAD_BYTES,
  CARD_BYTES,
  type CardRow,
  type DepotEntry,
  type DepotRow,
  type DepotView,
} from "@effect-tavern/runtime/src/library.ts"
import { parseCard } from "@effect-tavern/runtime/support/yaml.ts"
import { Schema } from "effect"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { Data } from "./data.ts"
import { bytesSource } from "./read-source-https.ts"
import { readHttps, readHttpsBytes, remote } from "./remote.ts"
import { Refused, type Shelf } from "./shelf.ts"

const Entry = Schema.Struct({
  id: CardId,
  type: Schema.optionalKey(Schema.String),
  title: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  creator: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  file: Schema.String,
})
const decodeIndex = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, entries: Schema.Array(Entry) }))
const unreadable = (what: string, e?: Error) =>
  new Refused({ code: "depot-unreadable", message: e === undefined ? what : `${what}: ${e.message}`, status: 502 })
const asError = (e: unknown) => (e instanceof Error ? e : new Error(JSON.stringify(e)))

export interface Depot {
  /** The library's name and its cards; `depot-unreadable` when the index is missing, too large or not an index. */
  index(): Promise<{ name: string; entries: readonly DepotEntry[] }>
  /** One entry as an install reads it: the card and the files it names, which never leave the library. */
  source(entry: DepotEntry): Promise<ReadSource>
}

export const depot = (location: string, io: { fetch?: Fetch } = {}): Depot => {
  const read: { index(): Promise<string>; source(file: string): Promise<ReadSource> } = remote(location)
    ? (() => {
        // the index is the address itself when it names a .json, else index.json under it; a ?query the address
        // carries (a ref, a token) goes with every file, a #fragment with none. Built on first read, so an address
        // that is no URL is refused like any other unreadable one.
        const at = () => {
          const index = new URL(location)
          index.hash = ""
          if (!/\.json$/i.test(index.pathname)) index.pathname = index.pathname.replace(/\/*$/, "/index.json")
          const base = new URL(".", index)
          base.search = ""
          return { index, base: base.href }
        }
        const absent = () => new BundleError({ reason: "missing-asset", message: "absent" })
        return {
          index: () => readHttps(at().index, { fetch: io.fetch }),
          source: async (file: string) => {
            const { index, base } = at()
            const url = new URL(file, base)
            if (!url.href.startsWith(base)) throw unreadable(`${file}: outside the library`)
            url.search = index.search
            const bytes = await readHttpsBytes(url, { fetch: io.fetch, maxBytes: BUNDLE_UPLOAD_BYTES })
            return bytesSource(bytes, file, {
              cardUrl: url,
              root: base,
              read: (u, maxBytes) => readHttpsBytes(u, { fetch: io.fetch, maxBytes, missing: absent }),
            })
          },
        }
      })()
    : (() => {
        const root = resolve(location)
        const under = (file: string) => {
          const path = join(root, file)
          const inside = relative(root, path)
          if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
            throw unreadable(`${file}: outside the library`)
          return path
        }
        return {
          index: async () => {
            const source = Bun.file(under("index.json"))
            if (source.size > CARD_BYTES) throw unreadable(`${location}: index too large`)
            return source.text()
          },
          // a folder, a .zip or a card file with its files beside it (read-source-dir.ts), loaded only here: the app's
          // page bundles this module and names no directory
          source: async (file: string) => {
            const path = under(file)
            const { sourceForPath } = await import("./read-source-dir.ts")
            return sourceForPath(path)
          },
        }
      })()
  const attempt = async <A>(f: () => Promise<A>): Promise<A> => {
    try {
      return await f()
    } catch (e) {
      throw e instanceof Refused ? e : unreadable(location, asError(e))
    }
  }
  return {
    index: async () => {
      const text = await attempt(() => read.index())
      try {
        const { name, entries } = decodeIndex(JSON.parse(text))
        return {
          name,
          entries: entries.filter((e) => (e.type ?? "card") === "card").map(({ type: _type, ...e }) => e),
        }
      } catch (e) {
        throw unreadable(`${location}: not a card library index`, asError(e))
      }
    },
    source: (entry) => attempt(() => read.source(entry.file)),
  }
}

/** A document that is a card as far as a glance tells: an id and one of a card's own sections. The gate decides the rest. */
const looksLikeCard = (text: string): boolean => {
  try {
    const v = parseCard(text) as Record<string, unknown> | null
    return (
      !!v &&
      typeof v === "object" &&
      typeof v["id"] === "string" &&
      ("fiction" in v || "frame" in v || "greetings" in v)
    )
  } catch {
    return false
  }
}

export const depots = ({ data, shelf, fetch }: { data: Data; shelf: Shelf; fetch?: Fetch }) => {
  const row = (id: DepotId): DepotRow => {
    const r = data.depots.get(id)
    if (!r) throw new Refused({ code: "no-depot", message: `no card library ${id}`, status: 404 })
    return r
  }
  const open = (r: DepotRow) => depot(r.location, { fetch })
  return {
    list: (): DepotRow[] => data.depots.list(),
    /** A library the install will know from now on, named as its index names it: the index is read once here, so a
     *  location that is not a library is refused rather than kept. `dirs` lets a directory in (the CLI's). */
    add: async (location: string, { dirs = false } = {}): Promise<DepotRow> => {
      const at = remote(location) ? location.trim() : resolve(location)
      if (!remote(location) && !dirs)
        throw new Refused({ code: "depot-unreadable", message: "a card library is an https URL" })
      const { name } = await depot(at, { fetch })
        .index()
        .catch(async (e: unknown) => {
          // the address may be one card's own link, pasted where a library goes: said as that, so the page can offer
          // to import it. Read once more, at the address itself, only on this failure.
          const text = remote(at) ? await readHttps(at, { fetch }).catch(() => undefined) : undefined
          if (text !== undefined && looksLikeCard(text))
            throw new Refused({ code: "depot-is-card", message: `${at} is a card, not a card library` })
          throw e
        })
      const r = { id: DepotId.make(bytesToHex(sha1(utf8ToBytes(at))).slice(0, 10)), name, location: at }
      data.depots.put(r)
      return r
    },
    /** Forgotten. The cards taken from it stay: they are the player's copies. */
    remove: (id: DepotId) => data.depots.del(row(id).id),
    /** The library's cards as they stand now, each against the shelf. */
    view: async (id: DepotId): Promise<DepotView> => {
      const r = row(id)
      const { name, entries } = await open(r).index()
      const here = new Map(shelf.list().map((c) => [c.id, c.origin]))
      return {
        ...r,
        name,
        entries: entries.map((e) => {
          const o = here.get(e.id)
          const ours = o?.via === "depot" && o.depot === r.location
          return {
            ...e,
            state: !o ? "absent" : !ours ? "taken" : o.version === e.version ? "installed" : "update",
            ...(o?.edited && { edited: true }),
          }
        }),
      }
    },
    /** One card of the library onto the shelf, as a copy. Over a card already here (an update, or an id something else
     *  holds) it is `card-exists` until asked with `replace`. */
    pull: async (id: DepotId, entry: CardId, { replace = false } = {}): Promise<CardRow> => {
      const r = row(id)
      const d = open(r)
      const e = (await d.index()).entries.find((x) => x.id === entry)
      if (!e) throw new Refused({ code: "no-card", message: `${r.name}: no card ${entry}`, status: 404 })
      const source = await d.source(e)
      let held: unknown
      try {
        held = (parseCard((await source.readCardText()).text) as { id?: unknown } | null)?.id
      } catch {
        held = e.id // not readable as a card at all: the shelf's gate says so, in its own words
      }
      if (held !== e.id) throw unreadable(`${r.name}: ${e.file} holds card ${String(held)}, not ${e.id}`)
      return shelf.installFrom(
        source,
        { via: "depot", depot: r.location, ...(e.version !== undefined && { version: e.version }) },
        { replace },
      )
    },
  }
}
