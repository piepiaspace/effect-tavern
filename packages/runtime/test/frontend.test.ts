import { Option, Schema } from "effect"
import { describe, expect, it } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import {
  buildFrontendCsp,
  buildFrontendDocument,
  claimedNodeTheaters,
  decodeGuestMessage,
  effectiveResidency,
  effectiveSurface,
  effectiveWeight,
  eligibleLatestViews,
  eligibleNodeViews,
  eligibleSurfaceViews,
  FRAGMENT_BASE_CSS,
  FRONTEND_CSP,
  isViewInteractive,
  previewFrontendViews,
  projectFrontendMedia,
  projectFrontendSnapshot,
  renderFrontendDts,
  residencyOverlaps,
  transpileViewScript,
  viewMount,
  ViewSpec,
} from "../src/frontend/index.ts"
import { CardId, NodeId, ProductId } from "../src/ids.ts"
import { lint } from "../src/lint.ts"
import { compileState } from "../src/state.ts"

const decodeView = Schema.decodeUnknownSync(ViewSpec)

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
    const okReady = decodeGuestMessage({ kind: "ready", height: 120, width: 360 })
    const okAct = decodeGuestMessage({
      kind: "rpc",
      reqId: 1,
      call: { method: "act", type: "buy", payload: { item: "potion" } },
    })
    const okDiag = decodeGuestMessage({
      kind: "diagnostic",
      diagnostic: { kind: "runtime-error", viewId: "hud", message: "boom", line: 4, column: 2 },
    })
    const bad = decodeGuestMessage({ kind: "rpc", reqId: "not-int", call: { method: "act" } })

    expect(Option.isSome(okReady)).toBe(true)
    expect(Option.isSome(okAct)).toBe(true)
    expect(Option.isSome(okDiag)).toBe(true)
    expect(Option.isNone(bad)).toBe(true)
    expect(Option.isNone(decodeGuestMessage({ kind: "ready", height: 120 }))).toBe(true)
  })

  it("decodes a resize with the press that caused it, and a stop that names its run", () => {
    expect(
      decodeGuestMessage({ kind: "resize", height: 200, width: 360, userInitiated: true, anchorOffsetTop: 12 }),
    ).toEqual(Option.some({ kind: "resize", height: 200, width: 360, userInitiated: true, anchorOffsetTop: 12 }))
    expect(decodeGuestMessage({ kind: "resize", height: 200, width: 360, userInitiated: false })).toEqual(
      Option.some({ kind: "resize", height: 200, width: 360, userInitiated: false }),
    )
    expect(Option.isNone(decodeGuestMessage({ kind: "resize", height: 200, width: 360 }))).toBe(true)
    expect(
      Option.isNone(
        decodeGuestMessage({ kind: "resize", height: 200, width: 360, userInitiated: true, anchorOffsetTop: "12" }),
      ),
    ).toBe(true)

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

describe("frontend/schema weight", () => {
  it("shares a dock slot by a positive finite weight, 1 when unsaid, and warns where no dock reads it", () => {
    expect(effectiveWeight(decodeView({ id: "a", surface: "dock", html: "" }))).toBe(1)
    expect(effectiveWeight(decodeView({ id: "b", surface: "dock", weight: 2.5, html: "" }))).toBe(2.5)
    for (const weight of [0, -1, Number.POSITIVE_INFINITY, Number.NaN, "2"]) {
      expect(() => decodeView({ id: "c", surface: "dock", weight, html: "" })).toThrow()
    }
    const card = {
      id: CardId.make("weights"),
      title: "Weights",
      fiction: [{ id: "base", text: "x" }],
      lore: [],
      guard: [],
      greetings: [{ text: "hi" }],
      views: [
        decodeView({ id: "map", surface: "dock", weight: 2, html: "<div></div>" }),
        decodeView({ id: "hud", weight: 2, html: "<div></div>" }),
      ],
    } as unknown as Card
    const warned = lint(card).filter((d) => d.path.endsWith(".weight"))
    expect(warned.map((d) => [d.path, d.level])).toEqual([["views.hud.weight", "warn"]])
  })
})

describe("frontend/project", () => {
  it("separates latest tail slot from per-node views and claims theaters accurately", () => {
    const views = [
      decodeView({ id: "hud", residency: "latest", consumes: ["notes"], html: "" }),
      decodeView({ id: "past-notes", residency: "past", consumes: ["notes"], html: "" }),
      decodeView({ id: "map", surface: "dock", consumes: ["radar"], html: "" }),
    ]

    expect(eligibleLatestViews(views, { theater: {} }).map((v) => v.id)).toEqual(["hud"])
    expect(eligibleNodeViews(views, { head: true, theater: { notes: "a" } })).toEqual([])
    expect(eligibleNodeViews(views, { head: false, theater: { notes: "a" } }).map((v) => v.id)).toEqual(["past-notes"])
    expect(eligibleSurfaceViews(views, "dock", { theater: {} }).map((v) => v.id)).toEqual(["map"])

    expect([...claimedNodeTheaters(views, { head: true, theater: {} })].sort()).toEqual(["notes", "radar"])
    expect([...claimedNodeTheaters(views, { head: false, theater: { notes: "a" } })]).toEqual(["notes"])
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
      state: { hp: 10 },
      theaters: { memo: "hello" },
      turn: { id: 1, number: 1, prose: "Once upon a time" },
      media,
    })
    expect(snap.value).toBe("hello")
    expect(snap.turn.prose).toBe("Once upon a time")
  })
})

describe("frontend/document & kit", () => {
  it("transpiles TypeScript scripts with sucrase and escapes closing script tags", () => {
    const js = transpileViewScript(`const x: number = 42; console.log(x)`)
    expect(js).not.toContain(": number")
    expect(js).toContain("const x = 42")

    const view = decodeView({
      id: "hud",
      html: `<div class="panel" id="root"></div>`,
      css: `.panel { padding: 8px; }`,
      script: `const label: string = tavern.current.turn.prose; document.getElementById("root")!.textContent = label;`,
    })
    const snap = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: { note: "</script><script>alert(1)</script>" },
      turn: { id: 1, number: 1, prose: "hi" },
    })

    const doc = buildFrontendDocument({ view, snapshot: snap })
    expect(doc).toContain(FRONTEND_CSP)
    expect(doc).toContain(FRAGMENT_BASE_CSS.slice(0, 30))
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
      turn: { id: 0, number: 0, prose: "" },
    })
    const doc = buildFrontendDocument({ view, snapshot: snap, mediaOrigin: "https://tavern.local:8443/path" })
    expect(doc).toContain("<title>Game</title>")
    expect(doc).toContain(buildFrontendCsp("https://tavern.local:8443"))
    expect(doc).not.toContain("img-src data: blob: http: https:")
    expect(doc).not.toContain("__tavern_base__")
    expect(doc).toContain("manageRootTheme = false")
    expect(doc).toContain('id="__tavern_prelude__"')
    expect(doc).toContain('id="__tavern_author_js__"')

    // Declared HTTPS catalog media origins are allowlisted in CSP alongside host origin.
    const snapWithCatalog = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: {},
      turn: { id: 0, number: 0, prose: "" },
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
      views: [decodeView({ id: "stage_main", surface: "stage", html: "<div>stage</div>" })],
    }
    const input = await viewNode(card, {
      scenario: {
        greeting: 0,
        steps: [{ text: "Second turn." }],
      },
    })
    const reports = previewFrontendViews(input)
    expect(reports[0]?.mounted).toBe(true)
    expect(reports[0]?.snapshot?.turn.number).toBe(2)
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
        end: "end",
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
      resolve(import.meta.dirname, "../../../skills/card-author/examples/starter.yaml"),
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

describe("frontend/document inline frame (#347)", () => {
  const snapFor = (view: ViewSpec) =>
    projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: {},
      turn: { id: 0, number: 0, prose: "" },
    })
  const unitPattern = (doc: string): RegExp => {
    const source = /var VIEWPORT_UNIT = \/(.+)\/;/.exec(doc)?.[1]
    expect(source).toBeDefined()
    return new RegExp(source!)
  }

  it("wraps a fragment in a flow-root measuring box, locks the root scroll and sizes on the observer, not a timer", () => {
    const view = decodeView({ id: "hud", html: "<details><summary>心声</summary><p>…</p></details>" })
    const doc = buildFrontendDocument({ view, snapshot: snapFor(view) })
    expect(doc).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
    expect(doc).toMatch(/<div id="__tavern_inline_root__" style="display:flow-root">\s*<details>/)
    expect(doc).toContain('<style id="__tavern_inline__">html, body { margin: 0 !important; padding: 0 !important;')
    expect(doc).toContain("overflow: hidden !important")
    expect(doc).toContain('document.getElementById("__tavern_inline_root__")')
    expect(doc).not.toContain("setTimeout")
    expect(doc).not.toContain("MutationObserver")
    expect(doc).toContain('window.addEventListener("pointerdown", press, true)')
    expect(doc).toContain("stop: function()")
    expect(doc).toContain("skipStage: function(stage, nodeId)")
    expect(FRAGMENT_BASE_CSS).toContain("touch-action: manipulation")
  })

  it("leaves dock and stage fragments as full-height documents with no measuring box", () => {
    const view = decodeView({ id: "side", surface: "dock", html: "<div>dock</div>" })
    const doc = buildFrontendDocument({ view, snapshot: snapFor(view) })
    expect(doc).not.toContain('id="__tavern_inline_root__"')
    expect(doc).not.toContain('id="__tavern_inline__"')
    expect(doc).toContain('<body style="height:100%">')
  })

  it("keeps a full document's body layout, holds its root over the author's css, and keeps its own viewport meta", () => {
    const view = decodeView({
      id: "full",
      html: `<!doctype html><html><head><meta name="viewport" content="width=400"><style>body{display:grid;min-height:100vh}</style></head><body><main></main></body></html>`,
      css: "main { padding: 4px }",
    })
    const doc = buildFrontendDocument({ view, snapshot: snapFor(view) })
    expect(doc.match(/name="viewport"/g)?.length).toBe(1)
    const frame = /<style id="__tavern_inline__">([^<]*)<\/style>/.exec(doc)?.[1] ?? ""
    expect(frame).toContain("html { overflow: hidden !important; height: auto !important; min-height: 0 !important; }")
    expect(frame).toContain("body { height: auto !important; min-height: 0 !important; }")
    expect(frame).not.toContain("display")
    expect(doc.indexOf('id="__tavern_inline__"')).toBeGreaterThan(doc.indexOf('id="__tavern_author_css__"'))
    expect(doc.indexOf('id="__tavern_inline__"')).toBeLessThan(doc.indexOf("</head>"))
    expect(doc).not.toContain('id="__tavern_inline_root__"')
  })

  it("names viewport units, and only them, in the inline frame's one-time diagnostic", () => {
    const view = decodeView({ id: "hud", html: "<div></div>" })
    const units = unitPattern(buildFrontendDocument({ view, snapshot: snapFor(view) }))
    for (const hit of ["height: 100vh;", "min-height:50dvh", "font-size: 1.5vmin", "top: -.5svh", "width: 3vb"]) {
      expect(units.test(hit), hit).toBe(true)
    }
    for (const miss of [".vh-box { }", "nav { }", "--gap-vh: 2px", "width: 100vw"]) {
      expect(units.test(miss), miss).toBe(false)
    }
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
      turn: { id: 0, number: 0, prose: "" },
      scheme: "dark",
    })
    const doc = buildFrontendDocument({ view, snapshot: snap })
    expect(doc).toContain(`const pat = "$& $$ $\` $'";`)
    expect(doc).toContain(`singleConsumed = "inner"`)
    expect(doc.lastIndexOf("__tavern_author_js__")).toBeGreaterThan(doc.indexOf(`const x = "</body>";`))
    expect(doc.lastIndexOf("__tavern_author_js__")).toBeLessThan(doc.lastIndexOf("</body>"))
  })
})
