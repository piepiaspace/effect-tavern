import { Option, Schema } from "effect"
import { describe, expect, it } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import {
  buildFrontendDocument,
  claimedNodeTheaters,
  decodeGuestMessage,
  effectiveResidency,
  effectiveSurface,
  eligibleLatestViews,
  eligibleNodeViews,
  eligibleSurfaceViews,
  FRONTEND_CSP,
  projectFrontendMedia,
  projectFrontendSnapshot,
  renderFrontendDts,
  residencyOverlaps,
  TAVERN_KIT_CSS,
  transpileViewScript,
  viewMount,
  ViewSpec,
} from "../src/frontend/index.ts"
import { CardId, ProductId } from "../src/ids.ts"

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
    const okReady = decodeGuestMessage({ kind: "ready", height: 120 })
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
      status: { phase: "idle", busy: false, streaming: false },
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
      html: `<div class="tv-card" id="root"></div>`,
      css: `.tv-card { padding: 8px; }`,
      script: `const label: string = tavern.current.turn.prose; document.getElementById("root")!.textContent = label;`,
    })
    const snap = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false },
      state: { note: "</script><script>alert(1)</script>" },
      turn: { id: 1, number: 1, prose: "hi" },
    })

    const doc = buildFrontendDocument({ view, snapshot: snap })
    expect(doc).toContain(FRONTEND_CSP)
    expect(doc).toContain(TAVERN_KIT_CSS.slice(0, 40))
    expect(doc).toContain(`window, "tavern"`)
    expect(doc).not.toContain("</script><script>alert(1)</script>")
    expect(doc).toContain("<\\/script>")
  })

  it("weaves prelude and CSP cleanly into a full single-file <!doctype html> document", () => {
    const view = decodeView({
      id: "app",
      surface: "stage",
      html: `<!doctype html><html><head><title>Game</title></head><body><div id="app"></div></body></html>`,
      script: `const s: string = "ok";`,
    })
    const snap = projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false },
      state: {},
      turn: { id: 0, number: 0, prose: "" },
    })
    const doc = buildFrontendDocument({ view, snapshot: snap })
    expect(doc).toContain("<title>Game</title>")
    expect(doc).toContain(FRONTEND_CSP)
    expect(doc).toContain('id="__tavern_prelude__"')
    expect(doc).toContain('id="__tavern_author_js__"')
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
  })
})

describe("frontend/dts & card types CLI", () => {
  it("generates valid tavern.d.ts for all migrated sample cards and typechecks their view scripts with tsc --noEmit", async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join, resolve } = await import("node:path")
    const { parseCard } = await import("../support/author.ts")
    const { decodeCard } = await import("../src/card.ts")
    const { startCardDevServer } = await import("../support/card-dev.ts")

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

      // Verify `startCardDevServer` renders HTML cleanly and closes cleanly.
      const devServer = await startCardDevServer(samplePaths[0])
      try {
        const res = await fetch(devServer.url)
        expect(res.status).toBe(200)
        const html = await res.text()
        expect(html).toContain("ferry_hud")
        expect(html).toContain("/__events")
      } finally {
        devServer.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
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
      status: { phase: "idle", busy: false, streaming: false },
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
