// `vp run verify:ui`: the browser fixtures in headless Chrome, each posting its result back here: the shared controls
// through the agent bridge (test/controls.tsx), then the settings page's 卡片 section over a stand-in server
// (test/cards.tsx), then the workshop's two pages the same way (test/workshop.tsx); the reader's phone play sheet
// (test/play-sheet.tsx), the system's back over the whole app (test/back.tsx), and the reader on a touch screen and on a
// mouse (test/touch.tsx, run once on each pointer) among the others. Every
// page the app has is opened by test/every-page.tsx, and whatever Solid or an uncaught error says in any fixture's
// console fails it (test/diagnostics.ts). CHROME names the binary when it is not the system's own. Fixtures named as arguments run alone:
// `bun test/ui.ts test/back.tsx`.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { deflateSync } from "node:zlib"
import { Effect, Stream } from "effect"
import { fake, type FakeCall } from "@effect-tavern/provider"
import { snapshotHash } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"
import { ExternalMcpId, ModelId, PersonaId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { mcpDouble } from "@effect-tavern/runtime/support/mcp-double.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { bunPreparePure } from "@effect-tavern/runtime/support/sandbox.ts"
import { parseCard } from "@effect-tavern/runtime/support/author.ts"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { packCardZip } from "@effect-tavern/runtime/src/bundle.ts"
import { bundleAssetPaths } from "@effect-tavern/runtime/src/media.ts"
import { open as openData } from "../../server/src/data.ts"
import { memoryMediaCas, type MediaCas } from "../../server/src/media-cas.ts"
import { serveMedia } from "../../server/src/serve-media.ts"
import { app } from "../../server/src/listener.ts"
import { tavern } from "../../server/src/tavern.ts"
import { BUILT, buildBrowserFixtures } from "./build-browser.ts"
import { companionHost } from "./companion-host.ts"
import { joinBytes, PNG_SIGNATURE, pngChunk } from "./png.ts"
import type {
  FixtureResultPayload,
  MediaControlCommand,
  MediaControlState,
  MediaRequestRecord,
} from "./media-transport.ts"

export type FixtureHandler = (req: Request) => Response | Promise<Response>
export type FixtureRoute = FixtureHandler | Blob | Uint8Array | string
export type FixtureHost = {
  /** Real or custom server handler mounted under `/api` and `/api/*` (e.g. `app(tavern(...).handler, { bind: "127.0.0.1", hosts: [], lang: "en" })`). */
  api?: FixtureHandler
  /** Extra routes keyed by pathname (e.g. `"/__fixture/custom.yaml": yamlText`). `GET /__fixture/ferry.zip` is built in. */
  routes?: Record<string, FixtureRoute>
  /** The pool the host's library installs bundle files into: `/__media/*` answers from it. */
  media?: MediaCas
  /** Optional teardown called after the browser exits (e.g. `() => data.close()`). */
  close?: () => void | Promise<void>
}
export type FixtureSetup = FixtureHost | (() => FixtureHost | Promise<FixtureHost>)
export type FixtureEntry = [
  file: string,
  passed: (snapshot: unknown[]) => string,
  flags?: string[],
  host?: FixtureSetup,
]

const ferryDir = resolve(import.meta.dirname, "../../../samples/ferry")

// ── Card bundles: the pictures reach the page through the real `/__media/<sha256>.<ext>` route ──

/** What a pool object is in the fixtures' words: `<card dir>/<bundle path>` (e.g. `ferry/crossings/misty-pier.webp`)
 *  by its hash, so `/__media-control` holds, fails and logs by name. Each fixture file has bytes of its own. */
const mediaNames = new Map<string, string>()
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

/** A card and its files as one .zip (the shape POST /cards installs), each file named in `mediaNames`. */
const cardZip = (dir: string, cardText: string, assets: readonly (readonly [string, Uint8Array])[]): Uint8Array => {
  for (const [path, bytes] of assets) mediaNames.set(sha256(bytes), `${dir}/${path}`)
  return packCardZip({ cardText, assets })
}

/** `samples/ferry`: its card and every file its catalogs name, read beside it. */
const ferryZip = async (): Promise<Uint8Array> => {
  const cardText = await Bun.file(join(ferryDir, "ferry.yaml")).text()
  const { card } = validateCard(parseCard(cardText))
  if (!card) throw new Error("samples/ferry/ferry.yaml does not validate")
  const assets = await Promise.all(
    bundleAssetPaths(card.catalogs).map(
      async (path) => [path, new Uint8Array(await Bun.file(join(ferryDir, path)).arrayBuffer())] as const,
    ),
  )
  return cardZip("ferry", cardText, assets)
}
let ferryZipBytes: Promise<Uint8Array> | undefined

/** A 16x10 24-bit RGB PNG of one colour (`naturalWidth === 16, naturalHeight === 10`): a colour per file keeps each
 *  file's hash, and so its `/__media/` URL, its own. */
const png = ([r, g, b]: readonly [number, number, number]): Uint8Array => {
  const width = 16
  const height = 10
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width)
  ihdrView.setUint32(4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolor RGB
  const rowBytes = 1 + width * 3
  const raw = new Uint8Array(height * rowBytes)
  for (let y = 0; y < height; y++) {
    const base = y * rowBytes
    raw[base] = 0 // filter: None
    for (let x = 0; x < width; x++) raw.set([r, g, b], base + 1 + x * 3)
  }
  return joinBytes([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  ])
}

const decodePathSafe = (raw: string): string => {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

const normalizePattern = (raw: string): string => raw.trim().replace(/^\/+/, "")

const toPatternList = (input: string | readonly string[] | undefined): string[] => {
  if (input === undefined) return []
  const list = typeof input === "string" ? [input] : input
  return list.map(normalizePattern).filter((p) => p.length > 0)
}

const matchesPattern = (pattern: string, candidates: readonly string[]): boolean => {
  if (pattern === "*") return true
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1)
    const decodedPrefix = decodePathSafe(prefix)
    return candidates.some((c) => c.startsWith(prefix) || c.startsWith(decodedPrefix))
  }
  const decodedPattern = decodePathSafe(pattern)
  return candidates.some((c) => c === pattern || c === decodedPattern)
}

type PendingHold = {
  url: string
  candidates: readonly string[]
  release: () => void
}

export const createMediaTransportServer = () => {
  const holding = new Set<string>()
  const failing = new Set<string>()
  const pending = new Set<PendingHold>()
  const requests: MediaRequestRecord[] = []
  const counts: Record<string, number> = {}

  const state = (): MediaControlState => ({
    count: requests.length,
    counts: { ...counts },
    requests: requests.map((r) => ({ ...r })),
    holding: [...holding],
    pending: [...pending].map((p) => p.url),
    failing: [...failing],
  })

  const releaseMatching = (patterns: readonly string[]) => {
    for (const p of patterns) {
      if (p === "*") {
        holding.clear()
      } else {
        holding.delete(p)
      }
    }
    for (const item of pending) {
      if (patterns.some((p) => matchesPattern(p, item.candidates))) {
        pending.delete(item)
        item.release()
      }
    }
  }

  const resetAll = () => {
    releaseMatching(["*"])
    failing.clear()
    requests.length = 0
    for (const k of Object.keys(counts)) delete counts[k]
  }

  const handleControl = async (req: Request): Promise<Response> => {
    if (req.method === "POST") {
      const cmd = (await req.json()) as MediaControlCommand
      if (cmd.clear === true) {
        resetAll()
      } else if (cmd.clear === "requests") {
        requests.length = 0
        for (const k of Object.keys(counts)) delete counts[k]
      } else if (cmd.clear === "rules") {
        releaseMatching(["*"])
        failing.clear()
      }
      for (const p of toPatternList(cmd.hold)) holding.add(p)
      if (cmd.release === true) {
        releaseMatching(["*"])
      } else if (typeof cmd.release === "string" || Array.isArray(cmd.release)) {
        releaseMatching(toPatternList(cmd.release))
      }
      if (cmd.fail === false) {
        failing.clear()
      } else if (cmd.fail === true) {
        failing.add("*")
      } else if (cmd.fail !== undefined) {
        for (const p of toPatternList(cmd.fail)) failing.add(p)
      }
      for (const p of toPatternList(cmd.unfail)) {
        if (p === "*") failing.clear()
        else failing.delete(p)
      }
    }
    return Response.json(state(), { headers: { "cache-control": "no-store" } })
  }

  /** `/__media/<sha256>.<ext>` answered by the host's own pool (serve-media.ts), behind the hold / fail / log gates. */
  const handleMedia = async (req: Request, url: URL, pool: MediaCas | undefined): Promise<Response> => {
    const file = url.pathname.slice("/__media/".length)
    const name = mediaNames.get(file.replace(/\.[a-z0-9]+$/, "")) ?? url.pathname
    const candidates = [url.pathname, file, name, decodePathSafe(name)]

    const isHeld = [...holding].some((p) => matchesPattern(p, candidates))
    const record: MediaRequestRecord = {
      url: url.pathname,
      name,
      path: `/${name.replace(/^\/+/, "")}`,
      status: null,
      held: isHeld,
    }
    requests.push(record)
    counts[url.pathname] = (counts[url.pathname] ?? 0) + 1

    if (isHeld) {
      const gate = Promise.withResolvers<void>()
      const entry: PendingHold = { url: url.pathname, candidates, release: gate.resolve }
      pending.add(entry)
      const onAbort = () => {
        if (pending.delete(entry)) gate.resolve()
      }
      req.signal.addEventListener("abort", onAbort, { once: true })
      try {
        await gate.promise
      } finally {
        req.signal.removeEventListener("abort", onAbort)
        pending.delete(entry)
      }
    }

    if ([...failing].some((p) => matchesPattern(p, candidates))) {
      record.status = 404
      return new Response("not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      })
    }

    const answer = (pool && (await serveMedia(req, pool))) ?? new Response(null, { status: 404 })
    record.status = answer.status
    // the real answer, uncached: every load reaches the log, as the fixtures count them
    const headers = new Headers(answer.headers)
    headers.set("cache-control", "no-store")
    headers.delete("etag")
    return new Response(answer.body, { status: answer.status, headers })
  }

  return {
    handleControl,
    handleMedia,
    close: resetAll,
  }
}

const serveRoute = (route: FixtureRoute, req: Request): Response | Promise<Response> => {
  if (typeof route === "function") return route(req)
  if (typeof route === "string") {
    return new Response(route, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    })
  }
  const body = route instanceof Uint8Array ? new Uint8Array(route) : route
  return new Response(body, { headers: { "cache-control": "no-store" } })
}

// Headless Chrome has no pointer of its own to report (neither `(pointer: coarse)` nor `fine`, and no hover): a fixture
// that depends on one names it, and Chrome is told through its Blink settings.
export const COARSE =
  "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"
export const FINE =
  "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2"

// Optional sidecar host map by fixture path (`fixtures` entries may also pass a 4th `FixtureSetup` argument directly).
export const hosts: Partial<Record<string, FixtureSetup>> = {}

const fixtures: FixtureEntry[] = [
  [
    "test/chat-stream-walk.tsx",
    () => "seeded chat streams preserve scroll, approvals, inspection and comparison",
    [FINE],
  ],
  ["test/outside.tsx", () => "MCP permissions, approvals, focus, live changes and chat actions"],
  [
    "test/companion.tsx",
    () =>
      "a failed turn is analyzed in one step or held at its evidence, a question is answered from the keyboard, a page over the conversation gives its place back, and Agent stands beside the workshop",
    ["--window-size=1280,800", FINE],
    companionHost,
  ],
  [
    "test/porting.tsx",
    () =>
      "notes and a card's picture are dropped on the line, Agent's four questions are picked, written, skipped and changed from their review, and the model hears just what it said",
    ["--window-size=1280,800", FINE],
    companionHost,
  ],
  ["test/controls.tsx", (s) => `the controls and dialogs answer the agent bridge, ${s.length} still on the page`],
  [
    "test/code.tsx",
    () => "fenced code highlights, scrolls in its block, copies by its name and holds while it streams",
  ],
  [
    "test/checkpoint-editors.tsx",
    () => "editor saves, conflicts and checkpoint recovery agree with SQLite",
    [],
    () => {
      const data = openData(":memory:")
      return {
        api: app(tavern({ data }).handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        close: () => data.close(),
      }
    },
  ],
  [
    "test/stage-sync.tsx",
    () => "the covered reader reads nothing while the manuscript or settings write, and once each on the way back",
    [],
    () => {
      const data = openData(":memory:")
      return {
        api: app(tavern({ data }).handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        close: () => data.close(),
      }
    },
  ],
  [
    "test/decision-settings.tsx",
    () => "decision model selection, missing targets and connection tests work in a browser",
  ],
  [
    "test/proxy-page.tsx",
    () => "proxy validation, retry and clearing, and the model names' update, work through settings",
  ],
  [
    "test/agents.tsx",
    (s) => `the roles are read and set in a list beside a detail, in ${s.length} writes`,
    ["--window-size=1280,800", FINE],
  ],
  [
    "test/agents.tsx",
    (s) => `on a small phone a role is one page under the list, all of it in sight, in ${s.length} writes`,
    ["--window-size=360,732", COARSE],
  ],
  ["test/templates.tsx", (s) => `a template is edited, worn by a role and named, in ${s.length} writes`],
  ["test/cards.tsx", (s) => `the shelf and a card library work through the page, in ${s.length} requests`],
  ["test/timeline.tsx", () => "the selected node title and actions clear its details"],
  [
    "test/inspector.tsx",
    () => "the Inspector opens on the turn's record beside its chain, and no line moves as it is read",
    ["--window-size=1280,800", FINE],
  ],
  [
    "test/inspector.tsx",
    () => "on a phone the Inspector is two tabs: a line opens its detail, and the chain keeps its place",
    ["--window-size=390,844", COARSE],
  ],
  ["test/prompt-tree-page.tsx", () => "preview refresh preserves focus, player visibility and source excerpts"],
  ["test/turn-status.tsx", () => "turn status renders every stage orb and label with zero diagnostics"],
  [
    "test/writing-page.tsx",
    () => "desktop writing palette and output pages preserve order, ownership and story choices",
    ["--window-size=1280,800", FINE],
  ],
  [
    "test/writing-page.tsx",
    () => "mobile writing palette, output pages and empty-story reuse work in the stage",
    ["--window-size=390,844", COARSE],
  ],
  [
    "test/story-card.tsx",
    () =>
      "output availability updates only the reader's Demand menus, while a palette switch and another card leave it alone",
    ["--window-size=1280,800", FINE],
  ],
  [
    "test/play-sheet.tsx",
    (s) => `the reader's play sheet routes, holds while running and stacks the picker, in ${s.length} writes`,
  ],
  [
    "test/prompt-sheet.tsx",
    () => "the prompt editor is a sheet dragged off a phone and a tall dialog on a desktop, and a resize leaves it so",
    ["--window-size=390,844", COARSE],
  ],
  [
    "test/keyboard-sheet.tsx",
    () => "a sheet opened with the keyboard up rests in view once the keyboard has left, as wide as the screen",
    ["--window-size=390,844", COARSE],
    () => {
      const data = openData(":memory:")
      return {
        api: app(tavern({ data }).handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        close: () => data.close(),
      }
    },
  ],
  [
    "test/general-page.tsx",
    () => "the general settings stand whole on a phone in both languages",
    ["--window-size=360,732", COARSE],
  ],
  [
    "test/model-rows.tsx",
    () =>
      "a phone's model rows give the name a line and open the settings, removal included; a wide row keeps its keys",
    ["--window-size=390,844", COARSE],
  ],
  [
    "test/back.tsx",
    (s) => `the system's back steps out of layers, pages, a settings detail and an edit, in ${s.length} pushed entries`,
  ],
  ["test/swipe.tsx", () => "a swipe steps back, opens the drawer and leaves a workspace, and yields where it should"],
  [
    "test/chat.tsx",
    () =>
      "free chat opens from home, asks questions, writes directly with receipts, and compares branches against SQLite",
    [FINE],
    () => {
      const data = openData(":memory:")
      const persona = { id: PersonaId.make("keeper"), name: "Keeper", text: "At the harbor." }
      const write = {
        target: { kind: "persona", id: persona.id },
        revision: snapshotHash(persona),
        changes: [{ path: "/name", from: persona.name, to: "Harbor keeper" }],
        summary: "Rename the keeper",
      }
      const askItems = [{ id: "tone", question: "Pick a tone?", options: [{ id: "gentle", label: "Gentle" }] }]
      const draft = {
        card: {
          id: "lantern",
          title: "Lantern keeper",
          fiction: [{ id: "keeper", text: "She keeps the lamp." }],
          greetings: [],
          lore: [],
          guard: [],
        },
        summary: "A lantern keeper",
      }
      let step = 0
      // the first conversation is named, once the page says so, and named again when asked; no other is
      const titles = ["chatneedle by night", "chatneedle at dawn"]
      const named = Promise.withResolvers<void>()
      const model = fake(async (o) => {
        if (o.prompt[0]?.content === TITLE_TASK) {
          await named.promise
          return { text: titles.shift() ?? "" }
        }
        switch (step++) {
          case 0:
            return { text: "", toolCalls: [{ name: "ask_user", input: { items: askItems }, id: "ask-tone" }] }
          case 1:
            return { text: "First answer" }
          case 2:
            return { text: "", toolCalls: [{ name: "config_apply", input: write, id: "rename" }] }
          case 3:
            return { text: "", toolCalls: [{ name: "cards_draft", input: draft, id: "draft" }] }
          default:
            return { text: "Second answer" }
        }
      })
      const { lib, handler } = tavern({ data, model: () => model })
      lib.personas.put(persona)
      return {
        api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        routes: { "/__fixture/title": () => (named.resolve(), new Response()) },
        close: () => data.close(),
      }
    },
  ],
  [
    "test/chat-cold-resume.tsx",
    () =>
      "cold-restarted suspended chat mounts ChatChoiceCard visibly, resumes B -> C via ?answers=1, and unlocks on Stop",
    ["--window-size=1280,800", FINE],
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "ui-cold-resume-"))
      const file = join(dir, "t.db")
      const askB = { items: [{ id: "b", question: "Choose step B?", options: [{ id: "yes", label: "Yes B" }] }] }
      const askC = { items: [{ id: "c", question: "Choose step C?", options: [{ id: "yes", label: "Yes C" }] }] }
      // Seed suspended chat in first tavern instance, then close it to simulate cold process restart!
      const seedData = openData(file)
      const seedModel = fake(() => ({
        text: "",
        toolCalls: [
          { name: "config_read", input: {}, id: "slot-a" },
          { name: "ask_user", input: askB, id: "slot-b" },
          { name: "ask_user", input: askC, id: "slot-c" },
        ],
      }))
      const seed = tavern({ data: seedData, model: () => seedModel })
      const seedStream = seed.lib.chats.open({ input: { text: "Update keeper" }, settings: { mode: "agent" } }, true)
      const reader = seedStream
      await Effect.runPromise(
        (await import("effect")).Stream.runDrain(
          (await import("effect")).Stream.takeUntil(reader, (f) => f.kind === "ask"),
        ),
      )
      await Effect.runPromise(seed.lib.close)
      seedData.close()

      // Cold-restarted tavern instance serving the persisted suspended SQLite conversation.
      const data = openData(file)
      const model = fake((o) => (o.prompt[0]?.content === TITLE_TASK ? { text: "" } : { text: "All done." }))
      const { lib, handler } = tavern({ data, model: () => model })
      return {
        api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        close: async () => {
          await Effect.runPromise(lib.close)
          data.close()
          rmSync(dir, { recursive: true, force: true })
        },
      }
    },
  ],
  [
    "test/composer-unified.tsx",
    () => "one box serves Home, the free chat and the story: tray, line and foot, with zero diagnostics",
    ["--window-size=1280,800", FINE],
    () => {
      const data = openData(":memory:")
      // an answer let go before its request has come waits for it; a request stopped meanwhile takes none
      let ready = 0
      const asked = new Set<() => void>()
      const model = fake(async ({ abortSignal, prompt }) => {
        if (prompt[0]?.content === TITLE_TASK) return { text: "" }
        if (ready > 0) ready--
        else {
          const { promise, resolve } = Promise.withResolvers<void>()
          asked.add(resolve)
          abortSignal?.addEventListener("abort", () => asked.delete(resolve) && resolve())
          await promise
        }
        return { text: "灯塔在雨里亮了一夜，守夜人把潮水的刻度写进航海日志。" }
      })
      const { handler } = tavern({ data, model: () => model })
      return {
        api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        routes: {
          "/__fixture/answer": () => {
            const [next] = asked
            if (next) {
              asked.delete(next)
              next()
            } else ready++
            return new Response()
          },
        },
        close: () => data.close(),
      }
    },
  ],
  [
    "test/external-mcp-ui.tsx",
    () => "an external MCP server is added, trimmed, mounted and called, and its picture and sound show in the chat",
    [FINE],
    async () => {
      const data = openData(":memory:")
      const media = memoryMediaCas()
      const sound = Buffer.from(await Bun.file(join(ferryDir, "audio/clear-water.mp3")).arrayBuffer())
      const picture = Buffer.from(png([0x3a, 0x5a, 0x6a]))
      const painted = {
        content: [
          { type: "image", data: picture.toString("base64"), mimeType: "image/png" },
          { type: "audio", data: sound.toString("base64"), mimeType: "audio/mpeg" },
        ],
      }
      const mcp = mcpDouble({
        tools: [{ name: "paint", title: "Paint a scene", call: () => painted }, { name: "mute" }],
      })
      let step = 0
      const model = fake((o) => {
        if (o.prompt[0]?.content === TITLE_TASK) return { text: "" }
        return step++ === 0
          ? { text: "", toolCalls: [{ name: "mcp__studio__paint", input: {}, id: "paint" }] }
          : { text: "Painted" }
      })
      const { lib, handler } = tavern({ data, media, model: () => model })
      return {
        api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
        media,
        routes: { "/__fixture/mcp-url": mcp.url },
        close: async () => {
          await Effect.runPromise(lib.close)
          mcp[Symbol.dispose]()
          data.close()
        },
      }
    },
  ],
  ...(["1280,800", "390,844"] as const).map((size): FixtureEntry => [
    "test/turn-media.tsx",
    () => `a turn's companions draw and speak beside the next turn, redo one item and are called off, at ${size}`,
    [`--window-size=${size}`, size === "1280,800" ? FINE : COARSE],
    () => turnMediaHost(),
  ]),
  // the composer takes the focus on entry only where a mouse is (viewport.ts `hovers`), which headless Chrome has
  // only when told
  ["test/update-download.tsx", (s) => `a small update's download is drawn without a jump (${s.join("; ")})`],
  ["test/home.tsx", (s) => `home stage, drafts and visibility rules pass, in ${s.length} requests`, [FINE]],
  ["test/workshop.tsx", (s) => `a card is made, written and saved through the workshop, in ${s.length} requests`],
  // the mechanism answers a mouse and only idles on a touch screen (viewport.ts `hovers`): once on each
  [
    "test/home-mechanism.tsx",
    (s) => `under a mouse home's mechanism answers and stops while covered or inactive, in ${s.length} sound calls`,
    [FINE],
  ],
  [
    "test/home-mechanism.tsx",
    (s) => `on a touch screen home's mechanism only idles and stops the same way, in ${s.length} sound calls`,
    [COARSE],
  ],
  [
    "test/touch.tsx",
    () =>
      "on a touch screen the chrome selects no text, the reading does, a sheet opens raising no keyboard, and a 20px key takes a finger off its face",
    [COARSE],
  ],
  [
    "test/touch.tsx",
    () => "on a mouse the text selects as it always has, a sheet opens on its search, and a key is hit on its face",
    [FINE],
  ],
  [
    "test/view-shell.tsx",
    () =>
      "view shells preserve input state and natural framing under reactive diagnostics, an empty story mounts what asks to, and a stage is one key from the reader under either chrome",
    [],
    createMediaUiHost,
  ],
  [
    "test/viewport.tsx",
    () =>
      "a view's box is its declared frame under real taps and a width change, docks share their slots by weight, a past slot keeps its box as it mounts, a view's stop reaches its run alone, under 72rem the side column is a drawer whose frames never reload, taking the focus as it opens and handing it back to its key, and closed under a page laid over the reader, and a stream view is the flow, one document across turns, checkouts and the drawer",
    ["--window-size=1280,800"],
    createMediaUiHost,
  ],
  ["test/gallery-dev.tsx", () => "gallery and lightbox open", [], createMediaUiHost],
  [
    "test/every-page.tsx",
    (s) => `every page opens clean on a desktop: ${s.join(", ")}`,
    ["--window-size=1280,800", FINE],
    createMediaUiHost,
  ],
  [
    "test/every-page.tsx",
    (s) => `every page opens clean on a phone: ${s.join(", ")}`,
    ["--window-size=390,844", COARSE],
    createMediaUiHost,
  ],
  [
    "test/media-ui.tsx",
    (s) =>
      `ferry media card imports, plays, holds, branches, reloads and deduplicates custom theater on desktop (${s.length} controls)`,
    ["--window-size=1280,800", FINE],
    createMediaUiHost,
  ],
  [
    "test/media-ui.tsx",
    (s) =>
      `ferry media card imports, plays, holds, branches, reloads and deduplicates custom theater on mobile (${s.length} controls)`,
    ["--window-size=390,844", COARSE],
    createMediaUiHost,
  ],
]

type ScriptedTurnPlan = {
  prose?: string
  boat?: { aboard: boolean; moor: "岸边" | "江心" | "对岸" }
  cg?: { afterParagraph: number; id: string }[]
  tide?: "rise" | "hold" | "ebb"
  sky?: "clear" | "rain"
  canned?: Record<string, unknown>
  narrateDelay?: number
  /** The narration's call fails, saying this. */
  fail?: string
  /** Every call after the prose answers once the fixture posts `releaseRecord`, or the settlement alone does. */
  holdRecord?: boolean | "settlement"
}

/** The sketch card's own files, a colour each. */
const sketchZip = () =>
  cardZip("sketch", SKETCH_FERRY_YAML, [
    ["scenes/tide-sketch-1.png", png([0x3a, 0x5a, 0x6a])],
    ["scenes/pier-sketch-1.png", png([0x6a, 0x5a, 0x3a])],
    ["scenes/pier-sketch-2.png", png([0x5a, 0x3a, 0x6a])],
  ])

const SKETCH_FERRY_YAML = `id: sketch_ferry
title: 渡口速写
summary: 验证自定义剧场 ID 的按需插图小剧场去重与重选。
version: "1.0"
source: hand
fiction:
  - id: ferryman
    label: 老艄公
    text: 守渡三十年的老艄公。
greetings:
  - text: |-
      北岸青石阶上风平浪静。

      老艄公坐在船尾温着热茶。
state:
  schema:
    type: object
    properties:
      潮位: { type: integer, minimum: 0, maximum: 3, x-label: 潮位, x-group: 江面 }
    required: [潮位]
  initial:
    潮位: 1
lore:
  - id: setting
    title: 江岸
    activation: always
    text: 沧江北岸青石埠头。
guard: []
views:
  - id: gauge
    html: '<details data-open="latest"><summary>江面</summary><span data-text="state.潮位"></span></details>'
catalogs:
  - id: crossings
    kind: image
    baseUrl: scenes
    items:
      - id: misty_pier
        label: 涨潮速写
        when: { path: 潮位, op: gte, value: 2 }
        variants: [tide-sketch-1.png]
      - id: pier_sketch
        label: 埠头速写
        variants: [pier-sketch-1.png, pier-sketch-2.png]
theaters:
  - id: custom_sketch
    trigger: demand
    label: 江岸速写
    inputPhase: postState
    schema:
      type: array
      maxItems: 2
      items:
        type: object
        properties:
          afterParagraph: { type: integer }
          id: { type: string, x-catalog: crossings }
        required: [afterParagraph, id]
    text: 按需为当前段落配一张江岸速写。
  - id: aside_memo
    trigger: demand
    label: 渡客随笔
    schema:
      type: array
      maxItems: 2
      items:
        type: object
        properties:
          speaker: { type: string }
          line: { type: string }
        required: [speaker, line]
    text: 记一笔岸边随感。
media:
  illustrations: [{ theater: custom_sketch }]
  gallery: [crossings]
`

/** A story with both media companions set up over a real MCP server, whose tools answer when the page lets them. */
const turnMediaHost = async (): Promise<FixtureHost> => {
  const data = openData(":memory:")
  const media = memoryMediaCas()
  const sound = Buffer.from(await Bun.file(join(ferryDir, "audio/clear-water.mp3")).arrayBuffer())
  let gate = Promise.withResolvers<void>()
  gate.resolve()
  let drawn = 0
  let failing = false
  const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
  const tool = (which: 0 | 1, name: string, title: string, made: () => object) => ({
    name,
    title,
    call: async () => {
      reached[which].resolve()
      await gate.promise
      return { content: [made()] }
    },
  })
  const picture = () => Buffer.from(png([0x3a, 0x5a, 0x40 + drawn++])).toString("base64")
  const mcp = mcpDouble({
    tools: [
      tool(0, "paint", "Paint a scene", () => ({ type: "image", data: picture(), mimeType: "image/png" })),
      tool(1, "speak", "Speak a line", () => ({
        type: "audio",
        data: sound.toString("base64"),
        mimeType: "audio/mpeg",
      })),
    ],
  })
  const model = fake((o) => {
    const sees = (name: string) => o.tools?.some((x) => x.name === `mcp__studio__${name}`)
    const work = sees("paint") ? "paint" : sees("speak") ? "speak" : undefined
    if (!work) return { text: "第一段江风吹拂青石阶。\n\n第二段远浦渔火微明。" }
    if (failing) throw new Error("the studio is closed")
    if (!o.prompt.some((m) => m.role === "tool"))
      return { text: "", toolCalls: [{ name: `mcp__studio__${work}`, input: {}, id: work }] }
    const input =
      work === "paint"
        ? { illustrations: [{ mediaRef: "media:1", afterParagraph: 1, label: "江边的灯", aspect: "16 / 10" }] }
        : { audio: [{ mediaRef: "media:1", label: "船夫的话" }] }
    return { text: "", toolCalls: [{ name: "commit", input, id: "commit" }] }
  })
  const { lib, handler } = tavern({ data, media, model: () => model, pinned: true })
  await lib.externalMcp.put(ExternalMcpId.make("studio"), { url: mcp.url, name: "Studio" })
  const provider = ProviderId.make("relay")
  const listed = { id: ModelId.make("relay-model") }
  lib.providers.put({
    id: provider,
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "http://localhost:1/v1" } },
    models: [listed],
  })
  const { card } = validateCard(parseCard(LAMP_YAML))
  lib.cards.install(card!, { via: "file" })
  for (const [id, name] of [
    ["companion:illustrator", "paint"],
    ["companion:voice", "speak"],
  ])
    lib.agents.set(id, {
      works: { media: { model: { provider, model: listed.id } } },
      externalMcp: [{ serverId: ExternalMcpId.make("studio"), tools: [name] }],
    })
  lib.locals.write(card!.id, { mediaAgents: ["companion:illustrator", "companion:voice"] })
  const story = lib.stories.create(card!.id)
  await Effect.runPromise(Stream.runDrain(lib.submit(story, { kind: "greet" })))
  return {
    api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
    media,
    routes: {
      "/__fixture/story": String(story),
      "/__fixture/reached": async () => {
        await Promise.all(reached.map((r) => r.promise))
        return new Response("reached")
      },
      "/__fixture/tools": (req) => {
        const { search } = new URL(req.url)
        failing = search === "?fail"
        if (search === "?hold") gate = Promise.withResolvers()
        else gate.resolve()
        return new Response(null, { status: 204 })
      },
    },
    close: async () => {
      gate.resolve()
      await Effect.runPromise(lib.close)
      mcp[Symbol.dispose]()
      data.close()
    },
  }
}

const LAMP_YAML = `id: lamp
title: 江灯
summary: 一盏江边的灯。
version: "1.0"
source: hand
fiction:
  - id: ferryman
    label: 老艄公
    text: 守渡三十年的老艄公。
greetings:
  - text: 江边亮着一盏灯。
lore: []
guard: []
pipeline: { lookup: false, narrate: true, polish: false, theater: false, record: false, offstage: true, dream: false }
`

function createMediaUiHost(): FixtureHost {
  const data = openData(":memory:")
  const media = memoryMediaCas()
  const turnPlans: ScriptedTurnPlan[] = []
  const demandPlans: Record<string, unknown>[] = []
  let currentTurn: ScriptedTurnPlan | undefined
  let recordGate = Promise.withResolvers<void>()

  const answer = async (o: FakeCall) => {
    const doc = readStage(o)
    if (doc.phase === "narrate") {
      currentTurn = turnPlans.shift()
      if (currentTurn?.fail) throw new Error(currentTurn.fail)
      return {
        text: currentTurn?.prose ?? "第一段江风吹拂青石阶。\n\n第二段远浦渔火微明。",
        ...(currentTurn?.narrateDelay ? { delay: currentTurn.narrateDelay } : {}),
      }
    }
    if (doc.phase === "record") {
      if (currentTurn?.holdRecord === true || (currentTurn?.holdRecord && !doc.asked.length)) await recordGate.promise
      if (doc.asked.length > 0) {
        const index = demandPlans.findIndex((plan) => doc.asked.some((id) => Object.hasOwn(plan, id)))
        if (index >= 0) {
          const [plan] = demandPlans.splice(index, 1)
          if (typeof plan?.fail === "string") throw new Error(plan.fail)
          return { ...defaultAnswer(doc, plan), ...(typeof plan?.delay === "number" && { delay: plan.delay }) }
        }
        const turn = currentTurn
        const canned: Record<string, unknown> = {
          ...turn?.canned,
          ...(turn?.cg !== undefined && { ferry_cg: turn.cg }),
        }
        return defaultAnswer(doc, canned)
      }
      const plan = currentTurn
      if (!plan) return defaultAnswer(doc)
      const statePatch: Record<string, unknown> = {
        ...(plan.canned?.state as Record<string, unknown> | undefined),
        ...(plan.tide !== undefined && { 潮位: plan.tide }),
        ...(plan.sky !== undefined && { 天色: plan.sky }),
        ...(plan.boat !== undefined && { boat: plan.boat }),
      }
      const canned: Record<string, unknown> = {
        ...plan.canned,
        ...(Object.keys(statePatch).length > 0 && { state: statePatch }),
      }
      return defaultAnswer(doc, canned)
    }
    return defaultAnswer(doc)
  }

  const { handler } = tavern({
    data,
    model: () => fake(answer),
    seed: { key: "sk-ant-fake" },
    pinned: true,
    scripted: true,
    page: true,
    preparePure: bunPreparePure,
    media,
  })

  return {
    api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
    media,
    routes: {
      "/__fixture/sketch-ferry.zip": sketchZip(),
      "/__fixture/model": async (req) => {
        if (req.method === "POST") {
          const body = (await req.json()) as {
            clear?: boolean
            releaseRecord?: boolean
            turns?: ScriptedTurnPlan[]
            demands?: Record<string, unknown>[]
          }
          if (body.clear) {
            turnPlans.length = 0
            demandPlans.length = 0
            currentTurn = undefined
          }
          if (body.releaseRecord) {
            if (currentTurn) currentTurn = { ...currentTurn, holdRecord: false } // a reroll of it asks again
            recordGate.resolve()
            recordGate = Promise.withResolvers()
          }
          if (body.turns) turnPlans.push(...body.turns)
          if (body.demands) demandPlans.push(...body.demands)
        }
        return Response.json(
          { queuedTurns: turnPlans.length, queuedDemands: demandPlans.length },
          { headers: { "cache-control": "no-store" } },
        )
      },
    },
    close: () => data.close(),
  }
}

function parseWindowSize(flags: readonly string[]): { width: number; height: number } | undefined {
  for (const flag of flags) {
    const m = /^--window-size=(\d+),(\d+)$/.exec(flag)
    if (m) return { width: Number(m[1]), height: Number(m[2]) }
  }
  return undefined
}

const ANIMATION_PLAYBACK_RATE = 50
/** What a fixture that names no window gets: a phone's layout. */
const WINDOW = { width: 756, height: 469 }

type Cdp = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
type Browser = { cdp: Cdp; downloads: string; close: () => Promise<void> }
type Page = {
  waits: () => Promise<string[]>
  found: () => Promise<string[]>
  input: (cmd: InputCommand) => Promise<void>
  close: () => Promise<void>
}
/** What a fixture asks the browser to do as a person would (`POST /__input`): a real left click at a point of the
 *  page, which reaches whatever document is under it (a card view's sandboxed frame included), a key pressed where the
 *  focus is, the wheel turned over a point (a `WheelEvent` made in the page scrolls nothing), a finger set down at one
 *  and drawn `deltaY` down the screen, the window resized, or files carried over the page from outside it as the
 *  system's file manager does: the names are `files`' keys and their bytes base64, and the browser itself says what each
 *  one's type is. */
export type InputCommand =
  | { readonly kind: "click"; readonly x: number; readonly y: number }
  | { readonly kind: "key"; readonly key: keyof typeof KEYS }
  | {
      readonly kind: "wheel"
      readonly x: number
      readonly y: number
      readonly deltaX?: number
      readonly deltaY?: number
    }
  | { readonly kind: "swipe"; readonly x: number; readonly y: number; readonly deltaY: number }
  | { readonly kind: "size"; readonly width: number; readonly height: number }
  | {
      readonly kind: "drag"
      readonly type: "dragEnter" | "dragOver" | "drop"
      readonly x: number
      readonly y: number
      readonly files: Readonly<Record<string, string>>
    }

const KEYS = { Escape: { code: "Escape", windowsVirtualKeyCode: 27 } } as const

/** One Chrome for every fixture that takes the same `flags`, each in a context of its own (storage, downloads, focus):
 *  a Chrome apiece was six processes and a scan of the system's fonts each time, and the machine's whole load. */
async function launch(chrome: string, flags: readonly string[]): Promise<Browser> {
  const profileDir = mkdtempSync(join(tmpdir(), "tavern-chrome-"))
  const browser = Bun.spawn(
    [
      chrome,
      "--headless=new",
      "--disable-gpu",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--disable-extensions",
      "--disable-sync",
      "--disable-component-update",
      "--disable-background-networking",
      // every fixture's page is the one in front, whichever was opened last
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      ...flags,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  )
  let ws: WebSocket | undefined
  const close = async () => {
    ws?.close()
    browser.kill()
    const stuck = setTimeout(() => browser.kill("SIGKILL"), 5_000)
    await browser.exited.catch(() => {})
    clearTimeout(stuck)
    rmSync(profileDir, { recursive: true, force: true })
  }
  // a Chrome that hangs as it starts answers nothing
  const stuck = setTimeout(() => browser.kill("SIGKILL"), 30_000)
  try {
    const reader = browser.stderr.getReader()
    const dec = new TextDecoder()
    let buf = ""
    let wsUrl = ""
    while (!wsUrl) {
      const { value, done } = await reader.read()
      if (done) throw new Error("Chrome exited before DevTools ws URL")
      buf += dec.decode(value, { stream: true })
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf)
      if (m) wsUrl = m[1]
    }
    reader.releaseLock()
    // Drain remaining stderr in background so pipe never blocks
    void browser.stderr.cancel().catch(() => {})
    const socket = new WebSocket(wsUrl)
    ws = socket
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error("Chrome refused its DevTools socket"))
    })
    let msgId = 0
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
    socket.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: unknown }
      const asked = msg.id === undefined ? undefined : pending.get(msg.id)
      if (!asked) return
      pending.delete(msg.id!)
      if (msg.error) asked.reject(new Error(JSON.stringify(msg.error)))
      else asked.resolve(msg.result ?? {})
    }
    socket.onclose = () => {
      for (const asked of pending.values()) asked.reject(new Error("Chrome closed"))
      pending.clear()
    }
    const cdp: Cdp = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++msgId
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      })
    return { cdp, downloads: join(profileDir, "downloads"), close }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(stuck)
  }
}

async function openPage(
  { cdp, downloads }: Browser,
  url: string,
  options: { size: { width: number; height: number }; mobile: boolean },
): Promise<Page> {
  const { browserContextId } = await cdp("Target.createBrowserContext")
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank", browserContextId, newWindow: true })
  const { sessionId } = (await cdp("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string }
  await cdp(
    "Emulation.setDeviceMetricsOverride",
    { ...options.size, deviceScaleFactor: 1, mobile: options.mobile },
    sessionId,
  )
  // A headless tab navigated through DevTools needs focus for native blur-to-save controls.
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId)
  await cdp("Animation.enable", {}, sessionId)
  await cdp("Animation.setPlaybackRate", { playbackRate: ANIMATION_PLAYBACK_RATE }, sessionId)
  // Keep browser downloads inside the temporary profile directory instead of the user's ~/Downloads.
  await cdp("Browser.setDownloadBehavior", { behavior: "allow", browserContextId, downloadPath: downloads })
  // In the blank page's place, not after it: a step back too many then stays in the fixture, to fail in its words
  await cdp("Runtime.evaluate", { expression: `location.replace(${JSON.stringify(url)})` }, sessionId)
  const strings = async (expression: string): Promise<string[]> => {
    const { result, exceptionDetails } = (await cdp(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    )) as { result?: { value?: string[] }; exceptionDetails?: unknown }
    if (exceptionDetails) throw new Error(`${expression}: ${JSON.stringify(exceptionDetails)}`)
    return result?.value ?? []
  }
  return {
    input: async (cmd) => {
      if (cmd.kind === "size") {
        await cdp(
          "Emulation.setDeviceMetricsOverride",
          { ...cmd, deviceScaleFactor: 1, mobile: options.mobile },
          sessionId,
        )
        return
      }
      if (cmd.kind === "drag") {
        const { type, x, y } = cmd
        const dir = mkdtempSync(join(downloads, "..", "drag-")) // of the browser's profile, and gone with it
        const files = Object.entries(cmd.files).map(([name, bytes]) => {
          const path = join(dir, name)
          writeFileSync(path, Buffer.from(bytes, "base64"))
          return path
        })
        const data = { items: [], files, dragOperationsMask: 1 }
        await cdp("Input.dispatchDragEvent", { type, x, y, data }, sessionId)
        return
      }
      if (cmd.kind === "key") {
        for (const type of ["keyDown", "keyUp"])
          await cdp("Input.dispatchKeyEvent", { type, key: cmd.key, ...KEYS[cmd.key] }, sessionId)
        return
      }
      if (cmd.kind === "wheel") {
        const { x, y, deltaX = 0, deltaY = 0 } = cmd
        await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY }, sessionId)
        return
      }
      if (cmd.kind === "swipe") {
        const { x, y, deltaY } = cmd
        const gesture = { x, y, yDistance: deltaY, gestureSourceType: "touch" }
        await cdp("Input.synthesizeScrollGesture", gesture, sessionId)
        return
      }
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
        await cdp("Input.dispatchMouseEvent", { type, x: cmd.x, y: cmd.y, button: "left", clickCount: 1 }, sessionId)
    },
    /** The waits that ran out in the page (settle.ts), for a fixture that never got to report. */
    waits: () => strings("globalThis.ranOut ?? []"),
    /** The Solid defects and uncaught errors the page has raised (test/diagnostics.ts). */
    found: () => strings("found()"),
    close: async () => {
      await cdp("Target.disposeBrowserContext", { browserContextId })
    },
  }
}

// Longest fixtures start first so concurrent workers do not leave a heavy run as a lone tail.
const HEAVY_ORDER = [
  "test/controls.tsx",
  "test/media-ui.tsx",
  "test/swipe.tsx",
  "test/workshop.tsx",
  "test/checkpoint-editors.tsx",
  "test/back.tsx",
  "test/inspector.tsx",
  "test/templates.tsx",
  "test/agents.tsx",
  "test/writing-page.tsx",
  "test/cards.tsx",
  "test/view-shell.tsx",
]

async function runFixture(
  browserFor: (flags: readonly string[]) => Promise<Browser>,
  entry: FixtureEntry,
  built: Awaited<ReturnType<typeof buildBrowserFixtures>>,
): Promise<string> {
  const [fixture, passed, flags = [], inlineHost] = entry
  const markup = built.pages.get(fixture)!
  const hostSetup = inlineHost ?? hosts[fixture]
  const host = typeof hostSetup === "function" ? await hostSetup() : hostSetup
  const media = createMediaTransportServer()
  const result = Promise.withResolvers<{ failures: string[]; snapshot: unknown[] }>()
  const opened = Promise.withResolvers<Page>()
  const raised: string[] = [] // by the documents the fixture reloaded away from
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const url = new URL(req.url)
      const { pathname } = url
      if ((req.method === "GET" || req.method === "POST") && pathname === "/__media-control") {
        return media.handleControl(req)
      }
      if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/__media/")) {
        return media.handleMedia(req, url, host?.media)
      }
      if (req.method === "POST" && pathname === "/__input") {
        const cmd = (await req.json()) as InputCommand
        await (await opened.promise).input(cmd)
        return new Response()
      }
      if (req.method === "POST" && pathname === "/__diagnostics") {
        raised.push(...((await req.json()) as string[]))
        return new Response()
      }
      if (req.method === "POST" && pathname === "/__result") {
        const payload = (await req.json()) as FixtureResultPayload
        result.resolve({ failures: payload.failures, snapshot: payload.snapshot ?? [] })
        return new Response()
      }
      if (req.method === "GET" && pathname.startsWith(BUILT)) {
        return new Response(Bun.file(join(built.dir, pathname.slice(BUILT.length))))
      }
      const customRoute = host?.routes?.[pathname]
      if (customRoute !== undefined) {
        return serveRoute(customRoute, req)
      }
      if ((req.method === "GET" || req.method === "HEAD") && pathname === "/__fixture/ferry.zip") {
        const bytes = await (ferryZipBytes ??= ferryZip())
        return new Response(req.method === "HEAD" ? null : new Uint8Array(bytes), {
          headers: { "content-type": "application/zip", "cache-control": "no-store" },
        })
      }
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        if (host?.api) return host.api(req)
        return new Response("not found", { status: 404 })
      }
      if (pathname.startsWith("/__")) {
        return new Response("not found", { status: 404 })
      }
      if (req.method === "POST") {
        const payload = (await req.json()) as FixtureResultPayload
        result.resolve({ failures: payload.failures, snapshot: payload.snapshot ?? [] })
        return new Response()
      }
      return new Response(markup, { headers: { "content-type": "text/html; charset=utf-8" } })
    },
  })
  let page: Page | undefined
  const timer = setTimeout(() => {
    const late = (waits: readonly string[]) =>
      result.reject(new Error([`${fixture} posted no result in 60s`, ...waits.map((w) => `ran out: ${w}`)].join("\n")))
    void (page?.waits() ?? Promise.resolve([])).then(late, () => late([]))
    setTimeout(late, 2_000, []).unref() // a page too busy to say
  }, 60_000)
  try {
    const opening = browserFor(flags.filter((flag) => !flag.startsWith("--window-size="))).then((browser) =>
      openPage(browser, `http://localhost:${server.port}/`, {
        size: parseWindowSize(flags) ?? WINDOW,
        mobile: flags.includes(COARSE) && parseWindowSize(flags) !== undefined,
      }),
    )
    opening.then(opened.resolve, opened.reject)
    opened.promise.catch(() => {})
    await Promise.race([opened.promise, result.promise])
    page = await opened.promise
    const { failures, snapshot } = await result.promise
    assert.deepEqual([...failures, ...raised, ...(await page.found())], [], fixture)
    return passed(snapshot)
  } finally {
    clearTimeout(timer)
    media.close()
    await page?.close().catch(() => {})
    void server.stop(true)
    await host?.close?.()
  }
}

if (import.meta.main) {
  const chrome =
    process.env["CHROME"] ??
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : (Bun.which("google-chrome") ?? Bun.which("chromium")))
  assert.ok(chrome && existsSync(chrome), `no Chrome${chrome ? ` at ${chrome}` : ""}; set CHROME`)
  // a fixture nobody lists would pass by never running
  const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith(".tsx"))
  const texts = await Promise.all(sources.map((name) => Bun.file(join(import.meta.dirname, name)).text()))
  const idle = sources.filter(
    (name) =>
      !fixtures.some(([file]) => file === `test/${name}`) && !texts.some((text) => text.includes(`"./${name}"`)),
  )
  assert.deepEqual(idle, [], "fixtures missing from the list above")
  const only = process.argv.slice(2)
  const unknown = only.filter((name) => !fixtures.some(([file]) => file === name))
  assert.deepEqual(unknown, [], "no such fixture")

  const selected = (only.length ? fixtures.filter(([file]) => only.includes(file)) : [...fixtures]).sort((a, b) => {
    const ai = HEAVY_ORDER.indexOf(a[0])
    const bi = HEAVY_ORDER.indexOf(b[0])
    return (ai === -1 ? HEAVY_ORDER.length : ai) - (bi === -1 ? HEAVY_ORDER.length : bi)
  })

  const envConcurrency = Number(process.env["UI_CONCURRENCY"])
  const concurrency = Math.max(
    1,
    Math.min(
      Number.isInteger(envConcurrency) && envConcurrency > 0 ? envConcurrency : Math.min(availableParallelism(), 8),
      selected.length,
    ),
  )

  const startedAt = performance.now()
  const built = await buildBrowserFixtures([...new Set(selected.map(([file]) => file))])
  const browsers = new Map<string, Promise<Browser>>()
  const browserFor = (flags: readonly string[]) => {
    const key = flags.join(" ")
    const open = browsers.get(key) ?? launch(chrome, flags)
    browsers.set(key, open)
    return open
  }
  let nextIndex = 0
  const failed: { fixture: string; message: string }[] = []

  try {
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (nextIndex < selected.length) {
          const entry = selected[nextIndex++]
          const t0 = performance.now()
          try {
            const summary = await runFixture(browserFor, entry, built)
            const elapsed = ((performance.now() - t0) / 1000).toFixed(1)
            console.log(`ui: ${summary} (${elapsed}s)`)
          } catch (error) {
            const elapsed = ((performance.now() - t0) / 1000).toFixed(1)
            const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
            console.error(`ui: FAIL ${entry[0]} (${elapsed}s)\n${message}`)
            failed.push({ fixture: entry[0], message })
          }
        }
      }),
    )
  } finally {
    for (const open of await Promise.allSettled(browsers.values())) {
      if (open.status === "fulfilled") await open.value.close()
    }
    rmSync(built.dir, { recursive: true, force: true })
  }

  const totalElapsed = ((performance.now() - startedAt) / 1000).toFixed(1)
  console.log(
    `ui: ${selected.length - failed.length}/${selected.length} passed in ${totalElapsed}s (concurrency=${concurrency})`,
  )
  if (failed.length > 0) {
    process.exit(1)
  }
}
