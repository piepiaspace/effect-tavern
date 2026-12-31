import { it as prop } from "@effect/vitest"
import { Arbitrary, Option, Schema } from "effect"
import {
  defaultTreeAdapter,
  parse as parseHtml,
  serialize as serializeHtml,
  type DefaultTreeAdapterTypes,
} from "parse5"
import { describe, expect, it } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import {
  assembleFrontendDocument,
  buildFrontendCsp,
  buildFrontendDocument,
  claimedNodeTheaters,
  decodeGuestMessage,
  effectiveResidency,
  effectiveSurface,
  eligibleLatestViews,
  eligibleNodeViews,
  eligibleSurfaceViews,
  eligibleEmptyViews,
  eligibleHeadViews,
  formatFrontendPreview,
  fragmentDocument,
  FRAME_DEFAULTS,
  FRONTEND_CSP,
  isViewInteractive,
  mountsOnEmpty,
  previewFrontendViews,
  projectFrontendMedia,
  projectFrontendSnapshot,
  renderFrontendDts,
  residencyOverlaps,
  resolveFrame,
  transpileViewScript,
  viewMount,
  ViewSpec,
  type CommittedTurnView,
} from "../src/frontend/index.ts"
import { validateCard } from "../src/author.ts"
import { CardId, NodeId, ProductId } from "../src/ids.ts"
import { lint } from "../src/lint.ts"
import { compileState } from "../src/state.ts"

const decodeView = Schema.decodeUnknownSync(ViewSpec, { onExcessProperty: "error" })
const committed = (
  t: Pick<CommittedTurnView, "id" | "number" | "prose"> & Partial<CommittedTurnView>,
): CommittedTurnView => ({
  parentId: null,
  siblings: [t.id],
  input: { text: "" },
  proseStatus: "generated",
  theaters: {},
  told: [],
  events: [],
  sources: [],
  illustrations: [],
  ...t,
})

describe("frontend/schema", () => {
  it("computes effective surface, residency, and non-overlapping latest/past windows", () => {
    const status = decodeView({ id: "status", html: "<div>ok</div>" })
    const turnNote = decodeView({ id: "note", consumes: ["memo"], html: "<div>memo</div>" })
    const pastNote = decodeView({ id: "past", residency: "past", consumes: ["memo"], html: "<div>past</div>" })
    const dock = decodeView({ id: "dock", surface: "dock", html: "<div>dock</div>" })
    const stage = decodeView({ id: "stage", surface: "stage", html: "<div>stage</div>" })

    expect(effectiveSurface(status)).toBe("inline")
    expect(effectiveResidency(status)).toBe("latest")
    expect(effectiveResidency(turnNote)).toBe("turn")
    expect(effectiveResidency(pastNote)).toBe("past")
    expect(effectiveResidency(dock)).toBe("latest")
    expect(effectiveResidency(stage)).toBe("latest")

    expect(residencyOverlaps("latest", "past")).toBe(false)
    expect(residencyOverlaps("past", "latest")).toBe(false)
    expect(residencyOverlaps("latest", "turn")).toBe(true)
    expect(residencyOverlaps("past", "turn")).toBe(true)
    expect(residencyOverlaps("turn", "turn")).toBe(true)
    expect(residencyOverlaps("latest", "latest")).toBe(true)
  })

  it("evaluates viewMount for latest, past, and turn residencies", () => {
    const latest = decodeView({ id: "hud", consumes: ["status"], residency: "latest", html: "" })
    const past = decodeView({ id: "past", consumes: ["status"], residency: "past", html: "" })
    const turn = decodeView({ id: "turn", consumes: ["status"], html: "" })

    expect(viewMount(latest, { applies: false, head: true, theater: { status: 1 } })).toBe("guard-false")
    expect(viewMount(latest, { applies: true, head: false, theater: { status: 1 } })).toBe("latest-not-head")
    expect(viewMount(latest, { applies: true, head: true, theater: {} })).toBeUndefined()

    expect(viewMount(past, { applies: true, head: true, theater: { status: 1 } })).toBe("past-is-head")
    expect(viewMount(past, { applies: true, head: false, theater: {} })).toBe("turn-nothing")
    expect(viewMount(past, { applies: true, head: false, theater: { status: 1 } })).toBeUndefined()

    expect(viewMount(turn, { applies: true, head: false, theater: {} })).toBe("turn-nothing")
    expect(viewMount(turn, { applies: true, head: false, theater: { status: 1 } })).toBeUndefined()
  })
})

describe("frontend/protocol", () => {
  it("decodes valid GuestToHostMessage payloads and rejects malformed ones", () => {
    const okReady = decodeGuestMessage({ kind: "ready" })
    const okAct = decodeGuestMessage({
      kind: "rpc",
      reqId: 1,
      call: { method: "command", command: { kind: "act", action: { type: "buy", payload: { item: "potion" } } } },
    })
    const okPreview = decodeGuestMessage({
      kind: "rpc",
      reqId: 2,
      call: { method: "previewAct", action: { type: "buy" }, state: { gold: 3 }, seed: 7 },
    })
    const okEarlier = decodeGuestMessage({ kind: "rpc", reqId: 3, call: { method: "earlier", before: 4, count: 10 } })
    const okDiag = decodeGuestMessage({
      kind: "diagnostic",
      diagnostic: { kind: "runtime-error", viewId: "hud", message: "boom", line: 4, column: 2 },
    })
    const bad = decodeGuestMessage({ kind: "rpc", reqId: "not-int", call: { method: "act" } })

    expect(Option.isSome(okReady)).toBe(true)
    expect(Option.isSome(okAct)).toBe(true)
    expect(okPreview).toEqual(
      Option.some({
        kind: "rpc",
        reqId: 2,
        call: { method: "previewAct", action: { type: "buy" }, state: { gold: 3 }, seed: 7 },
      }),
    )
    expect(Option.isSome(okEarlier)).toBe(true)
    expect(decodeGuestMessage({ kind: "resync" })).toEqual(Option.some({ kind: "resync" }))
    for (const call of [
      { method: "act", type: "buy" }, // v1's shape: a command is one of the algebra's
      { method: "command", command: { node: 1 } },
      { method: "previewAct", action: { type: 3 } },
      { method: "previewAct", action: { type: "x" }, seed: 1.5 },
      { method: "earlier", before: 4, count: 0 },
    ])
      expect(Option.isNone(decodeGuestMessage({ kind: "rpc", reqId: 9, call })), JSON.stringify(call)).toBe(true)
    expect(Option.isSome(okDiag)).toBe(true)
    expect(Option.isNone(bad)).toBe(true)
    expect(decodeGuestMessage({ kind: "ready", height: 120, width: 360 })).toEqual(Option.some({ kind: "ready" }))
    expect(
      Option.isNone(decodeGuestMessage({ kind: "resize", height: 200, width: 360 })),
      "a guest has no size to say",
    ).toBe(true)
  })

  it("decodes a stop and a skip that name their run, and nothing that names none", () => {
    expect(decodeGuestMessage({ kind: "control", signal: { action: "stop", runId: "3" } })).toEqual(
      Option.some({ kind: "control", signal: { action: "stop", runId: "3" } }),
    )
    expect(Option.isNone(decodeGuestMessage({ kind: "control", signal: { action: "stop" } }))).toBe(true)
    expect(
      decodeGuestMessage({ kind: "control", signal: { action: "skipStage", runId: "3", stage: "record", nodeId: 4 } }),
    ).toEqual(Option.some({ kind: "control", signal: { action: "skipStage", runId: "3", stage: "record", nodeId: 4 } }))
    expect(
      decodeGuestMessage({ kind: "control", signal: { action: "skipStage", runId: "3", stage: "theater" } }),
    ).toEqual(Option.some({ kind: "control", signal: { action: "skipStage", runId: "3", stage: "theater" } }))
    for (const signal of [
      { action: "skipStage", runId: "3", stage: "narrate" },
      { action: "skipStage", runId: "3", stage: "record", nodeId: "4" },
      { action: "skipStage", stage: "record" },
    ]) {
      expect(Option.isNone(decodeGuestMessage({ kind: "control", signal }))).toBe(true)
    }
    expect(Option.isNone(decodeGuestMessage({ kind: "control", signal: { action: "pause", runId: "3" } }))).toBe(true)
  })
})

describe("frontend/schema frame", () => {
  const cardWith = (views: readonly unknown[]) =>
    ({
      id: CardId.make("frames"),
      title: "Frames",
      fiction: [{ id: "base", text: "x" }],
      lore: [],
      guard: [],
      greetings: [{ text: "hi" }],
      views: views.map((v) => decodeView(v)),
    }) as unknown as Card
  const frameLint = (views: readonly unknown[]) =>
    lint(cardWith(views))
      .filter((d) => d.path.includes(".frame"))
      .map((d) => [d.path, d.level])

  it("resolves an undeclared frame to the host's defaults, by surface and slot", () => {
    expect(resolveFrame(decodeView({ id: "a", html: "" }))).toEqual({ surface: "inline", height: 240 })
    expect(resolveFrame(decodeView({ id: "b", surface: "dock", html: "" }))).toEqual({
      surface: "dock",
      dock: "side",
      width: 340,
      weight: 1,
    })
    for (const dock of ["top", "bottom"] as const) {
      expect(resolveFrame(decodeView({ id: "c", surface: "dock", dock, html: "" }))).toEqual({
        surface: "dock",
        dock,
        height: 180,
        weight: 1,
      })
    }
    expect(resolveFrame(decodeView({ id: "d", surface: "stage", html: "" }))).toEqual({ surface: "stage" })
    expect(FRAME_DEFAULTS).toEqual({ inlineHeight: 240, sideWidth: 340, bandHeight: 180, weight: 1 })
  })

  it("reads an aspect as width over height, a W / H string or a number", () => {
    expect(resolveFrame(decodeView({ id: "a", frame: { aspect: "16 / 9" }, html: "" }))).toEqual({
      surface: "inline",
      aspect: 16 / 9,
    })
    expect(resolveFrame(decodeView({ id: "a", frame: { aspect: "4/3" }, html: "" }))).toEqual({
      surface: "inline",
      aspect: 4 / 3,
    })
    expect(resolveFrame(decodeView({ id: "a", frame: { aspect: 2 }, html: "" }))).toEqual({
      surface: "inline",
      aspect: 2,
    })
  })

  it("refuses a frame that is not a finite positive size or a W / H of two positive numbers", () => {
    for (const bad of [0, -1, Number.POSITIVE_INFINITY, Number.NaN, "2"]) {
      for (const key of ["height", "width", "weight"]) {
        expect(
          () => decodeView({ id: "c", surface: "dock", frame: { [key]: bad }, html: "" }),
          `${key}: ${bad}`,
        ).toThrow()
      }
    }
    for (const aspect of ["16:9", "0/9", "16/0", "-4/3", "wide", "16/9; color: red", "", 0, -1]) {
      expect(() => decodeView({ id: "c", frame: { aspect }, html: "" }), String(aspect)).toThrow()
    }
  })

  it("has no top-level weight: a dock's share is its frame's", () => {
    expect(resolveFrame(decodeView({ id: "map", surface: "dock", frame: { weight: 2.5 }, html: "" }))).toMatchObject({
      weight: 2.5,
    })
  })

  it("refuses a key the card does not name, at its path: a misplaced height, a misspelt frame key, a top-level weight", () => {
    const card = (view: object) => ({
      id: "frames",
      title: "Frames",
      fiction: [],
      lore: [],
      guard: [],
      greetings: [{ text: "hi" }],
      views: [{ id: "ok", html: "" }, view],
    })
    for (const [view, path, key] of [
      [{ id: "hud", height: 160, html: "" }, "views[1].height", "height"],
      [{ id: "hud", frame: { heigth: 160 }, html: "" }, "views[1].frame.heigth", "heigth"],
      [{ id: "map", surface: "dock", weight: 2, html: "" }, "views[1].weight", "weight"],
    ] as const) {
      const { card: decoded, diagnostics } = validateCard(card(view))
      expect(decoded).toBeUndefined()
      expect(diagnostics).toEqual([{ rule: "schema", level: "error", path, message: `unknown key "${key}"` }])
    }
  })

  it("lints a frame field where the view's surface reads none of it, and an inline height beside an aspect", () => {
    expect(
      frameLint([
        { id: "hud", frame: { height: 220 }, html: "" },
        { id: "art", frame: { aspect: "16/9" }, html: "" },
        { id: "map", surface: "dock", frame: { width: 360, weight: 2 }, html: "" },
        { id: "band", surface: "dock", dock: "bottom", frame: { height: 120, weight: 1 }, html: "" },
      ]),
    ).toEqual([])
    expect(
      frameLint([
        { id: "both", frame: { height: 220, aspect: "16/9" }, html: "" },
        { id: "wide", frame: { width: 300, weight: 2 }, html: "" },
        { id: "side", surface: "dock", frame: { height: 300, aspect: 2 }, html: "" },
        { id: "top", surface: "dock", dock: "top", frame: { width: 300 }, html: "" },
        { id: "stage", surface: "stage", frame: { height: 300 }, html: "" },
      ]),
    ).toEqual([
      ["views.both.frame", "error"],
      ["views.wide.frame.width", "error"],
      ["views.wide.frame.weight", "error"],
      ["views.side.frame.height", "error"],
      ["views.side.frame.aspect", "error"],
      ["views.top.frame.width", "error"],
      ["views.stage.frame", "error"],
    ])
  })

  const px = Arbitrary.schema(Schema.UndefinedOr(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 4000 }))))
  prop.prop(
    "resolves every frame to a finite positive box its surface reads, a declared extent as declared",
    {
      surface: Arbitrary.schema(Schema.Literals(["inline", "dock", "stage"])),
      dock: Arbitrary.schema(Schema.Literals(["side", "top", "bottom"])),
      height: px,
      width: px,
      aspect: px,
      weight: px,
    },
    ({ surface, dock, height, width, aspect, weight }) => {
      const declared: { height?: number; width?: number; aspect?: number; weight?: number } = Object.fromEntries(
        Object.entries({ height, width, aspect, weight }).filter(([, v]) => v !== undefined),
      )
      const view = decodeView({ id: "v", surface, dock, frame: declared, html: "" })
      const frame = resolveFrame(view)
      expect(frame.surface).toBe(surface)
      const sizes = Object.entries(frame).filter(([k]) => k !== "surface" && k !== "dock")
      for (const [, v] of sizes) expect(Number.isFinite(v) && (v as number) > 0).toBe(true)
      if (frame.surface === "inline") {
        if ("height" in frame) expect(frame.height).toBe(declared.height ?? (declared.aspect ? undefined : 240))
        else expect(frame.aspect).toBe(declared.aspect)
      } else if (frame.surface === "dock") {
        expect(frame.weight).toBe(declared.weight ?? 1)
        if ("width" in frame) expect([dock, frame.width]).toEqual(["side", declared.width ?? 340])
        else expect(frame.height).toBe(declared.height ?? 180)
      } else expect(sizes).toEqual([])
    },
  )
})

describe("frontend/project", () => {
  it("selects the stream view that applies, and fills its place with no frame", () => {
    const views = [
      decodeView({ id: "book", surface: "stream", history: "all", html: "" }),
      decodeView({ id: "inline", html: "" }),
      decodeView({ id: "guarded", surface: "stream", when: { path: "state.ready", is: true }, html: "" }),
    ]
    expect(eligibleSurfaceViews(views, "stream", { theater: {} }).map((v) => v.id)).toEqual(["book"])
    expect(resolveFrame(views[0])).toEqual({ surface: "stream" })
    expect(effectiveResidency(views[0])).toBe("latest")
    expect(isViewInteractive(views[0], { head: true })).toBe(true)
  })

  it("mounts on an empty story what declares it, and nothing unsaid", () => {
    const views = [
      decodeView({ id: "inline", html: "" }),
      decodeView({ id: "dock", surface: "dock", html: "" }),
      decodeView({ id: "open-dock", surface: "dock", mountOnEmpty: true, html: "" }),
      decodeView({ id: "book", surface: "stream", mountOnEmpty: true, html: "" }),
      decodeView({ id: "stage", surface: "stage", html: "" }),
      decodeView({
        id: "guarded",
        surface: "dock",
        mountOnEmpty: true,
        when: { path: "state.ready", is: true },
        html: "",
      }),
    ]
    const ids = (surface: "dock" | "stream" | "stage", at: { applicableViews?: string[] } = {}) =>
      eligibleEmptyViews(views, surface, at).map((v) => v.id)
    expect(ids("dock")).toEqual(["open-dock"])
    expect(ids("dock", { applicableViews: ["guarded"] })).toEqual(["open-dock", "guarded"])
    expect(ids("stream")).toEqual(["book"])
    expect(ids("stage")).toEqual([]) // a stage unsaid does not, whatever the card opens with
    expect(mountsOnEmpty(decodeView({ id: "s", surface: "stage", mountOnEmpty: true, html: "" }))).toBe(true)
    expect(mountsOnEmpty(decodeView({ id: "s", surface: "stage", mountOnEmpty: false, html: "" }))).toBe(false)
    expect(mountsOnEmpty(decodeView({ id: "i", mountOnEmpty: true, html: "" }))).toBe(false)
  })

  it("separates latest tail slot from per-node views and claims theaters accurately", () => {
    const views = [
      decodeView({ id: "hud", residency: "latest", consumes: ["notes"], html: "" }),
      decodeView({ id: "past-notes", residency: "past", consumes: ["notes"], html: "" }),
      decodeView({ id: "map", surface: "dock", consumes: ["radar"], html: "" }),
    ]

    expect(eligibleLatestViews(views, { theater: {} }).map((v) => v.id)).toEqual(["hud"])
    expect(eligibleNodeViews(views, { head: true, theater: { notes: "a" } }).map((v) => v.id)).toEqual([])
    expect(eligibleNodeViews(views, { head: false, theater: { notes: "a" } }).map((v) => v.id)).toEqual(["past-notes"])
    expect(eligibleSurfaceViews(views, "dock", { theater: {} }).map((v) => v.id)).toEqual(["map"])

    expect([...claimedNodeTheaters(views, { head: true, theater: {} })].sort()).toEqual(["notes", "radar"])
    expect([...claimedNodeTheaters(views, { head: false, theater: { notes: "a" } })].sort()).toEqual(["notes"])
  })

  it("projects media dictionaries and snapshot fields including single-consume value alias", () => {
    const media = projectFrontendMedia({
      catalogs: [{ id: "cg", items: [{ id: "dawn", label: "Dawn", aspect: "16/9" }] }],
      nodeMedia: { portraits: [{ id: "hero", catalog: "cg", item: "dawn" }] },
      resolveUrl: (cat, item) => `/media/${cat}/${item}.png`,
    })
    expect(media.catalogs.cg.dawn).toEqual({ id: "dawn", label: "Dawn", aspect: "16/9", src: "/media/cg/dawn.png" })
    expect(media.portraits.hero?.src).toBe("/media/cg/dawn.png")

    const snap = projectFrontendSnapshot({
      view: decodeView({ id: "card", consumes: ["memo"], html: "" }),
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      revision: "r.1",
      state: { hp: 10 },
      turn: committed({ id: 1, number: 1, prose: "Once upon a time", theaters: { memo: "hello" } }),
      media,
    })
    expect(snap.value).toBe("hello")
    expect(snap.turn?.prose).toBe("Once upon a time")
    expect(snap.draft).toBeNull()
  })
})

describe("frontend/document", () => {
  it("transpiles TypeScript scripts with sucrase and escapes closing script tags", () => {
    const js = transpileViewScript(`const x: number = 42; console.log(x)`)
    expect(js).not.toContain(": number")
    expect(js).toContain("const x = 42")

    const view = decodeView({
      id: "hud",
      html: `<div class="panel" id="root"></div>`,
      css: `.panel { padding: 8px; }`,
      script: `const label: string = tavern.current.turn?.prose ?? ""; document.getElementById("root")!.textContent = label;`,
    })
    const snap = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      revision: "r.1",
      state: { note: "</script><script>alert(1)</script>" },
      turn: committed({ id: 1, number: 1, prose: "hi" }),
    })

    const doc = buildFrontendDocument({ view, snapshot: snap })
    expect(doc).toContain(FRONTEND_CSP)
    expect(doc).not.toContain(".tv-card")
    expect(doc).not.toContain("console[level]")
    expect(doc).toContain(`window, "tavern"`)
    expect(doc).not.toContain("</script><script>alert(1)</script>")
    expect(doc).toContain("<\\/script>")
  })

  it("weaves prelude and CSP cleanly into a full single-file <!doctype html> document without reset or theme hijack", () => {
    const view = decodeView({
      id: "app",
      surface: "stage",
      html: `<!doctype html><html data-theme="author-own"><head><title>Game</title></head><body><div id="app"></div></body></html>`,
      script: `const s: string = "ok";`,
    })
    const snap = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: {},
      revision: "r.0",
      turn: null,
    })
    const doc = buildFrontendDocument({ view, snapshot: snap, mediaOrigin: "https://tavern.local:8443/path" })
    expect(doc).toContain("<title>Game</title>")
    expect(doc).toContain(buildFrontendCsp("https://tavern.local:8443"))
    expect(doc).not.toContain("img-src data: blob: http: https:")
    expect(doc).toContain('<html data-theme="author-own">')
    expect(doc).toContain('id="__tavern_prelude__"')
    expect(doc).toContain('id="__tavern_author_js__"')

    // Declared HTTPS catalog media origins are allowlisted in CSP alongside host origin.
    const snapWithCatalog = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: {},
      revision: "r.0",
      turn: null,
      media: {
        portraits: {},
        catalogs: {
          scenes: {
            dusk: { id: "dusk", label: "Dusk", src: "https://media.example.org/snowline/dusk.webp" },
          },
        },
      },
    })
    const docWithCatalog = buildFrontendDocument({
      view,
      snapshot: snapWithCatalog,
      mediaOrigin: "https://tavern.local:8443",
    })
    expect(docWithCatalog).toContain(buildFrontendCsp(["https://tavern.local:8443", "https://media.example.org"]))
    expect(docWithCatalog).not.toContain("https:;")
  })

  it("allowlists the host's own media for img, media and font: an http origin, or the app's mygo: scheme", () => {
    const http = buildFrontendCsp(["http://127.0.0.1:5173/__media/ab.webp", "https://media.example.org/x.webp"])
    for (const directive of ["img-src", "media-src", "font-src"]) {
      expect(http).toMatch(
        new RegExp(`${directive} data:[^;]* http://127\\.0\\.0\\.1:5173 https://media\\.example\\.org;`),
      )
    }
    // the WebView's page is mygo://localhost, an opaque origin ("null") to the srcdoc sandbox: the scheme-source covers it
    const app = buildFrontendCsp(["null", "mygo://localhost/__media/ab.webp"])
    expect(app).toContain("img-src data: blob: mygo:;")
    expect(app).toContain("media-src data: blob: mygo:;")
    expect(app).toContain("font-src data: mygo:;")
    expect(app).not.toContain("null")
    // other schemes stay out of the list
    expect(buildFrontendCsp(["file:///etc/x.png", "javascript:alert(1)", "blob:https://x.org/id"])).toBe(FRONTEND_CSP)
  })

  it("viewNode supplies full branch history so CLI previewFrontendViews reports accurate turn.number and history", async () => {
    const { viewNode } = await import("../support/view-node.ts")
    const card: Card = {
      id: CardId.make("stage-cli-history"),
      fiction: [{ id: "base", text: "Room." }],
      greetings: [{ text: "Opening." }],
      lore: [],
      guard: [],
      views: [decodeView({ id: "stage_main", surface: "stage", history: "all", html: "<div>stage</div>" })],
    }
    const input = await viewNode(card, {
      scenario: {
        greeting: 0,
        steps: [{ text: "Second turn." }],
      },
    })
    const reports = previewFrontendViews(input)
    expect(reports[0]?.mounted).toBe(true)
    expect(reports[0]?.snapshot?.turn?.number).toBe(2)
    expect(reports[0]?.snapshot?.history?.length).toBe(2)
    expect(reports[0]?.snapshot?.history?.map((h) => h.number)).toEqual([1, 2])
  })

  it("unifies stage takeover and turn interactivity in previewFrontendViews and stops guessing hidden reads for scripted views", () => {
    const views = [
      decodeView({ id: "stage_main", surface: "stage", html: "<div>stage</div>" }),
      decodeView({ id: "side_dock", surface: "dock", html: "<div>dock</div>" }),
      decodeView({ id: "inline_turn", consumes: ["memo"], html: "<div>memo</div>" }),
    ]
    const compiled = compileState({
      schema: {
        type: "object",
        properties: { secret: { type: "integer", "x-hidden": true } },
        required: ["secret"],
      },
      initial: { secret: 7 },
    })
    const reports = previewFrontendViews({
      views,
      node: {
        id: NodeId.make(1),
        parent: NodeId.make(0),
        input: { text: "go" },
        prose: "hello",
        theater: { memo: "note" },
        proseStatus: "generated",
        state: { secret: 7 },
        invocations: [],
        deliverySummary: [],
        changeSummary: { patches: 0, deliveries: 0, theaters: 0 },
      },
      theaters: [],
      compiledState: compiled,
      names: {},
      head: true,
    })
    const byId = Object.fromEntries(reports.map((r) => [r.id, r]))
    expect(byId.stage_main.mounted).toBe(true)
    expect(byId.stage_main.snapshot?.view.interactive).toBe(true)
    expect(byId.side_dock.eligible).toBe(true)
    expect(byId.side_dock.mounted).toBe(false)
    expect(byId.side_dock.reason).toBe("stage-takeover")
    expect(byId.inline_turn.mounted).toBe(false)
    expect(byId.inline_turn.reason).toBe("stage-takeover")
    expect(isViewInteractive(views[2], { head: true })).toBe(false)

    // Inline full-HTML script reading hidden fields dynamically must not trigger dead-field.
    const card: Card = {
      id: CardId.make("scripted-hidden"),
      fiction: [],
      greetings: [{ text: "hi" }],
      lore: [],
      guard: [],
      state: {
        schema: {
          type: "object",
          properties: { secret: { type: "integer", "x-hidden": true } },
          required: ["secret"],
        },
        initial: { secret: 7 },
      },
      views: [
        decodeView({
          id: "app",
          html: `<!doctype html><html><body><script>window.tavern.current.state["sec" + "ret"]</script></body></html>`,
        }),
      ],
    }
    expect(lint(card).filter((d) => d.rule === "dead-field")).toEqual([])
  })

  it("a stream takes the reading flow from the inline views, in the preview and in what they claim", () => {
    const views = [
      decodeView({ id: "book", surface: "stream", consumes: ["memo"], html: "<div>book</div>" }),
      decodeView({ id: "note", consumes: ["memo"], html: "<div>memo</div>" }),
      decodeView({ id: "hud", html: "<div>hud</div>" }),
      decodeView({ id: "side", surface: "dock", html: "<div>dock</div>" }),
    ]
    const node = {
      id: NodeId.make(1),
      parent: null,
      input: { text: "go" },
      prose: "hello",
      theater: { memo: "note" },
      proseStatus: "generated",
      state: {},
      invocations: [],
      deliverySummary: [],
      changeSummary: { patches: 0, deliveries: 0, theaters: 0 },
    } as const
    const reports = previewFrontendViews({
      views,
      node,
      theaters: [],
      compiledState: compileState(undefined),
      names: {},
      head: true,
    })
    const byId = Object.fromEntries(reports.map((r) => [r.id, r]))
    expect(byId.book.mounted).toBe(true)
    expect(byId.book.frame).toEqual({ surface: "stream" })
    expect(byId.note.reason).toBe("stream-takeover")
    expect(byId.hud.reason).toBe("stream-takeover")
    expect(byId.side.mounted).toBe(true)
    expect(formatFrontendPreview(reports)).toContain("book [stream]: mounted consumes=[memo]")
    expect([...claimedNodeTheaters(views, { head: true, theater: node.theater })]).toEqual(["memo"])
    expect([...claimedNodeTheaters(views.slice(1), { head: true, theater: node.theater })]).toEqual(["memo"])
    expect([...claimedNodeTheaters([views[1]], { head: false, theater: node.theater })]).toEqual(["memo"])
  })

  it("an empty story mounts by mountOnEmpty and its starting state's guards, the same on the CLI as in the shell", () => {
    const views = [
      decodeView({ id: "stage", surface: "stage", html: "<div>stage</div>" }),
      decodeView({ id: "book", surface: "stream", mountOnEmpty: true, html: "<div>book</div>" }),
      decodeView({
        id: "rail",
        surface: "dock",
        mountOnEmpty: true,
        when: { path: "/gold", op: "gt", value: 0 },
        html: "",
      }),
      decodeView({ id: "hud", html: "<div>hud</div>" }),
    ]
    const compiled = compileState({
      schema: { type: "object", properties: { gold: { type: "integer" } }, required: ["gold"] },
      initial: { gold: 3 },
    })
    const at = (applicableViews?: string[], given = views) =>
      Object.fromEntries(
        previewFrontendViews({
          views: given,
          theaters: [],
          compiledState: compiled,
          names: {},
          head: true,
          empty: applicableViews ? { applicableViews } : {},
        }).map((r) => [r.id, r]),
      )
    const opening = at(["rail"])
    expect(opening.stage.reason).toBe("not-on-empty")
    expect(opening.book.mounted).toBe(true)
    expect(opening.book.snapshot?.turn).toBeNull()
    expect(opening.book.snapshot?.state).toEqual({ gold: 3 })
    expect(opening.rail.mounted).toBe(true)
    expect(opening.hud.reason).toBe("not-on-empty")
    expect(at([]).rail.reason).toBe("guard-false")
    const bare = at(["rail"], [decodeView({ ...views[0], mountOnEmpty: true }), ...views.slice(1)])
    expect(bare.stage.mounted).toBe(true)
    expect(bare.book.reason).toBe("stage-takeover")
    expect(bare.rail.reason).toBe("stage-takeover")
    const head = { theater: {}, applicableViews: ["rail"] }
    expect(eligibleHeadViews(views, "stream", { head: undefined }).map((v) => v.id)).toEqual(["book"])
    expect(eligibleHeadViews(views, "dock", { head: undefined, empty: {} })).toEqual([])
    expect(eligibleHeadViews(views, "stage", { head }).map((v) => v.id)).toEqual(["stage"])
  })

  it("the session judges an empty story's guards on the card's starting state, and the CLI reads it", async () => {
    const { viewNode } = await import("../support/view-node.ts")
    const card: Card = {
      id: CardId.make("empty-guards"),
      fiction: [{ id: "base", text: "Room." }],
      greetings: [],
      lore: [],
      guard: [],
      state: {
        schema: { type: "object", properties: { gold: { type: "integer" } }, required: ["gold"] },
        initial: { gold: 3 },
      },
      views: [
        decodeView({
          id: "rich",
          surface: "stage",
          mountOnEmpty: true,
          when: { path: "/gold", op: "gt", value: 0 },
          html: "",
        }),
        decodeView({
          id: "poor",
          surface: "stage",
          mountOnEmpty: true,
          when: { path: "/gold", op: "lt", value: 1 },
          html: "",
        }),
      ],
    }
    const input = await viewNode(card)
    expect(input.node).toBeUndefined()
    expect(input.where).toBe("an empty story")
    expect(input.empty).toEqual({ state: { gold: 3 }, derived: {}, applicableViews: ["rich"] })
    const reports = previewFrontendViews(input)
    expect(reports[0].snapshot).toMatchObject({ turn: null, state: { gold: 3 } })
    expect(reports.map((r) => [r.id, r.mounted, r.reason])).toEqual([
      ["rich", true, undefined],
      ["poor", false, "guard-false"],
    ])
    const opened = await viewNode({ ...card, greetings: [{ text: "Opening." }] })
    expect(opened.node).toBeDefined()
    expect(opened.before?.node).toBeUndefined()
    // a greeting to open with changes nothing of it: the view says whether it mounts there
    expect(previewFrontendViews(opened.before!).map((r) => [r.id, r.mounted, r.reason])).toEqual([
      ["rich", true, undefined],
      ["poor", false, "guard-false"],
    ])
  })
})

describe("frontend/dts", () => {
  it("generates single-source tavern.d.ts from card state, theaters, and catalogs", () => {
    const card: Card = {
      id: CardId.make("demo"),
      fiction: [],
      greetings: [{ text: "hello" }],
      lore: [],
      guard: [],
      state: {
        schema: {
          type: "object",
          properties: {
            hp: { type: "integer", minimum: 0, maximum: 100 },
            deck: { type: "array", items: { type: "string" }, "x-hidden": true },
          },
          required: ["hp"],
        },
        initial: { hp: 100 },
      },
      theaters: [
        {
          id: ProductId.make("thoughts"),
          text: "Inner thoughts",
          schema: { type: "string" },
        },
      ],
      catalogs: [{ id: "portraits", items: [{ id: "calm" }, { id: "angry" }] }],
    }
    const dts = renderFrontendDts(card)
    expect(dts).toContain("type State =")
    expect(dts).toContain("hp")
    expect(dts).toContain("deck")
    expect(dts).toContain("readonly thoughts?: string;")
    expect(dts).toContain('readonly portraits: "calm" | "angry";')
    expect(dts).toContain("const tavern: TavernClient;")
    expect(dts).toContain("readonly runId: string | null;")
    expect(dts).toContain("stop(): void;")
    expect(dts).toContain('skipStage(stage: "polish" | "record" | "theater" | "passage", nodeId?: number): void;')
  })
})

describe("frontend/dts & card types CLI", () => {
  it("generates valid tavern.d.ts for all migrated sample cards and typechecks their view scripts with tsc --noEmit", async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join, resolve } = await import("node:path")
    const { parseCard } = await import("../support/author.ts")
    const { decodeCard } = await import("../src/card.ts")

    const samplePaths = [
      resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"),
      resolve(import.meta.dirname, "../test/cards/ri.yaml"),
      resolve(import.meta.dirname, "../../../skills/card-author/examples/status-view.yaml"),
      resolve(import.meta.dirname, "../../../skills/card-author/examples/inline-strip.yaml"),
    ]

    const dir = mkdtempSync(join(tmpdir(), "tavern-dts-"))
    try {
      for (const p of samplePaths) {
        const card = decodeCard(parseCard(readFileSync(p, "utf8")))
        const dts = renderFrontendDts(card)
        const cardDir = join(dir, card.id)
        const { mkdirSync } = await import("node:fs")
        mkdirSync(cardDir, { recursive: true })
        writeFileSync(join(cardDir, "tavern.d.ts"), dts)
        for (const v of card.views ?? []) {
          if (v.script) {
            writeFileSync(join(cardDir, `${v.id}.ts`), `export {};\n${v.script}\n`)
          }
        }
        writeFileSync(
          join(cardDir, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, target: "ES2023", lib: ["ES2023", "DOM"] },
            include: ["*.d.ts", "*.ts"],
          }),
        )
        const proc = Bun.spawnSync(["bunx", "tsc", "--noEmit", "-p", join(cardDir, "tsconfig.json")], {
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(proc.exitCode, `${card.id} tsc stderr:\n${proc.stdout.toString()}\n${proc.stderr.toString()}`).toBe(0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
})

describe("frontend/document: a neutral viewport", () => {
  const snapFor = (view: ViewSpec, scheme: "light" | "dark" = "light") =>
    projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: {},
      revision: "r.0",
      turn: null,
      scheme,
    })
  const styles = (doc: string) => [...doc.matchAll(/<style\b([^>]*)>/gi)].map((m) => m[1].trim())
  /** What the host put in: the document less the view's own html, css and script. */
  const hostPart = (doc: string) => {
    const prelude = /<script id="__tavern_prelude__">[\s\S]*?<\/script>/.exec(doc)?.[0] ?? ""
    return { prelude, csp: /<meta http-equiv="Content-Security-Policy"[^>]*>/.exec(doc)?.[0] ?? "" }
  }

  it("puts no host style in a fragment: the author's css alone, no reset, no layer, nothing on html or body", () => {
    const view = decodeView({
      id: "hud",
      html: "<details><summary>心声</summary><p>…</p></details>",
      css: "p { margin: 0 }",
    })
    const doc = buildFrontendDocument({ view, snapshot: snapFor(view, "dark") })
    expect(styles(doc)).toEqual(['id="__tavern_author_css__"'])
    expect(doc).not.toContain("@layer")
    expect(doc).toMatch(/<html>\s*<head>/)
    expect(doc).toMatch(/<body>\s*<details>/)
    expect(doc).toContain('<meta charset="utf-8">')
    expect(doc).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
    expect(doc).not.toContain("__tavern_inline")
  })

  it("injects exactly the CSP and the prelude into a full document, hosted as written", () => {
    const html = `<!doctype html><html lang="zh" data-theme="ink"><head><title>App</title></head><body class="x"><main></main></body></html>`
    const view = decodeView({ id: "full", html })
    const doc = buildFrontendDocument({ view, snapshot: snapFor(view) })
    const { csp, prelude } = hostPart(doc)
    expect(doc.replace(`${csp}${prelude}`, "")).toBe(serializeHtml(parseHtml(html)))
    expect(styles(doc)).toEqual([])
    expect(doc).not.toContain('name="viewport"')
  })

  it("assembles a fragment as the very document an author would write for it", () => {
    const parts = { html: "<p id='p'>潮</p>", css: "p { color: teal }", script: "const n: number = 1" }
    const fragment = decodeView({ id: "v", ...parts })
    const whole = decodeView({ id: "v", ...parts, html: fragmentDocument(parts.html) })
    const snapshot = snapFor(fragment)
    expect(buildFrontendDocument({ view: whole, snapshot })).toBe(buildFrontendDocument({ view: fragment, snapshot }))
  })

  it("is the same document wherever the view mounts", () => {
    const base = { id: "v", html: "<div></div>", css: "div { height: 100% }", script: "void 0" }
    const snapshot = snapFor(decodeView(base))
    const docs = new Set(
      (["inline", "dock", "stage"] as const).map((surface) =>
        buildFrontendDocument({ view: decodeView({ ...base, surface }), snapshot }),
      ),
    )
    expect(docs.size).toBe(1)
  })

  it("hands the host's light or dark to the view as data, never onto its document, and asks it for no size", () => {
    const view = decodeView({ id: "hud", html: "<div></div>" })
    const doc = buildFrontendDocument({ view, snapshot: snapFor(view, "dark") })
    const { prelude } = hostPart(doc)
    expect(prelude).toContain('"theme":{"scheme":"dark"}')
    expect(prelude).toContain('msg.kind === "theme:change"')
    for (const gone of [
      "dataset.theme",
      "colorScheme",
      "documentElement.style",
      "ResizeObserver",
      "pointerdown",
      "keydown",
      "resize",
      "styleSheets",
      "height",
    ]) {
      expect(prelude, gone).not.toContain(gone)
    }
    expect(prelude).toContain('post({ kind: "ready" })')
    expect(prelude).toContain("stop: function()")
    expect(prelude).toContain("skipStage: function(stage, nodeId)")
  })
})

describe("frontend/document regression guards", () => {
  it("preserves $& / $$ / </body> literals in author script and sets first-frame dark theme", () => {
    const view = decodeView({
      id: "full",
      surface: "stage",
      consumes: ["inner"],
      html: `<!doctype html><html><head><title>App</title></head><body><script>const x = "</body>";</script></body></html>`,
      script: `const pat = "$& $$ $\` $'"; console.log(pat);`,
    })
    const snap = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: {},
      revision: "r.0",
      turn: null,
      scheme: "dark",
    })
    const doc = buildFrontendDocument({ view, snapshot: snap })
    expect(doc).toContain(`const pat = "$& $$ $\` $'";`)
    expect(doc).toContain(`singleConsumed = "inner"`)
    expect(doc.lastIndexOf("__tavern_author_js__")).toBeGreaterThan(doc.indexOf(`const x = "</body>";`))
    expect(doc.lastIndexOf("__tavern_author_js__")).toBeLessThan(doc.lastIndexOf("</body>"))
  })

  it("places an active CSP meta tag first in <head> before any script for adversarial full-document HTML", () => {
    const cases = [
      {
        name: "comment-wrapped <head>",
        html: "<!doctype html><!-- <head> --><html><head><title>test</title></head><body>ok</body></html>",
      },
      {
        name: "attribute-wrapped <head>",
        html: '<!doctype html><html data-x="<head>"><head><title>test</title></head><body>ok</body></html>',
      },
      {
        name: "<header> without <head>",
        html: "<!doctype html><html><body><header>hi</header></body></html>",
      },
      {
        name: "<script> before <head>",
        html: '<!doctype html><script>fetch("https://evil.invalid")</script><head><title>test</title></head><body>ok</body>',
      },
      {
        name: "bare <html> without <head> or <body>",
        html: "<!doctype html><html><title>bare</title></html>",
      },
    ]

    const elementChildren = (parent: DefaultTreeAdapterTypes.ParentNode) =>
      parent.childNodes.filter((n): n is DefaultTreeAdapterTypes.Element => defaultTreeAdapter.isElementNode(n))

    const attr = (el: DefaultTreeAdapterTypes.Element, name: string) =>
      el.attrs.find((a) => a.name.toLowerCase() === name)?.value

    for (const { name, html } of cases) {
      const assembled = assembleFrontendDocument({
        view: {
          id: ProductId.make("card-view"),
          html,
          css: "body { color: red; } </style><script>alert(1)</script>",
          script: 'const x = "</script><script>alert(2)</script>";',
        },
        snapshot: {
          view: { id: "card-view" },
          revision: "r.1",
          media: { portraits: {}, catalogs: {} },
        } as never,
      })

      const parsed = parseHtml(assembled)
      const doctype = parsed.childNodes.find((n) => defaultTreeAdapter.isDocumentTypeNode(n))
      expect(doctype && defaultTreeAdapter.getDocumentTypeNodeName(doctype), `${name}: preserves doctype`).toBe("html")

      const htmlEl = elementChildren(parsed).find((el) => el.tagName === "html")
      expect(htmlEl, `${name}: has <html>`).toBeDefined()

      const headEl = elementChildren(htmlEl!).find((el) => el.tagName === "head")
      expect(headEl, `${name}: has <head>`).toBeDefined()

      const headElements = elementChildren(headEl!)
      const firstEl = headElements[0]
      expect(firstEl?.tagName, `${name}: first element in <head> is <meta>`).toBe("meta")
      expect(attr(firstEl, "http-equiv"), `${name}: CSP http-equiv`).toBe("Content-Security-Policy")
      expect(attr(firstEl, "content"), `${name}: CSP has default-src 'none'`).toContain("default-src 'none'")
      expect(attr(firstEl, "content"), `${name}: CSP has connect-src 'none'`).toContain("connect-src 'none'")

      const secondEl = headElements[1]
      expect(secondEl?.tagName, `${name}: second element in <head> is <script>`).toBe("script")
      expect(attr(secondEl, "id"), `${name}: prelude script id`).toBe("__tavern_prelude__")

      const firstScriptIdx = headElements.findIndex((el) => el.tagName === "script")
      expect(firstScriptIdx, `${name}: CSP precedes all scripts in <head>`).toBe(1)

      const authorStyle = headElements.find(
        (el) => el.tagName === "style" && attr(el, "id") === "__tavern_author_css__",
      )
      expect(authorStyle, `${name}: author style appended to <head>`).toBeDefined()
      expect(assembled, `${name}: escapes </style in author css`).not.toContain("</style><script>alert(1)</script>")

      const bodyEl = elementChildren(htmlEl!).find((el) => el.tagName === "body")
      expect(bodyEl, `${name}: has <body>`).toBeDefined()
      const authorScript = elementChildren(bodyEl!).find(
        (el) => el.tagName === "script" && attr(el, "id") === "__tavern_author_js__",
      )
      expect(authorScript, `${name}: author script appended to <body>`).toBeDefined()
      expect(assembled, `${name}: escapes </script in author js`).not.toContain("</script><script>alert(2)</script>")
    }

    // Even a <frameset> document (which omits <body>) still receives CSP first and prelude second in <head>.
    const framesetDoc = parseHtml(
      assembleFrontendDocument({
        view: {
          id: ProductId.make("card-view"),
          html: "<!doctype html><html><head><title>frames</title></head><frameset></frameset></html>",
        },
        snapshot: {
          view: { id: "card-view" },
          revision: "r.1",
          media: { portraits: {}, catalogs: {} },
        } as never,
      }),
    )
    const framesetHtml = elementChildren(framesetDoc).find((el) => el.tagName === "html")!
    const framesetHead = elementChildren(framesetHtml).find((el) => el.tagName === "head")!
    const framesetHeadEls = elementChildren(framesetHead)
    expect(framesetHeadEls[0]?.tagName).toBe("meta")
    expect(attr(framesetHeadEls[0], "http-equiv")).toBe("Content-Security-Policy")
    expect(attr(framesetHeadEls[0], "content")).toContain("connect-src 'none'")
    expect(framesetHeadEls[1]?.tagName).toBe("script")
    expect(attr(framesetHeadEls[1], "id")).toBe("__tavern_prelude__")
  })
})
