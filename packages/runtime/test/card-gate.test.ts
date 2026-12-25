// The card gate as a writer meets it (author.ts `validateCard`, catalog cards.ts and drafts.ts): every schema issue in
// one answer, a start that does not fit beside the rest of the lint, a line for the views it never ran, and a draft
// that only the writer that made it, in the conversation it was made in, revises or withdraws before the player opens it.
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { validateCard } from "../src/author.ts"
import { cardsValidateOp } from "../src/catalog/cards.ts"
import { cardsDiscardOp, cardsDraftOp, cardsListOp } from "../src/catalog/drafts.ts"
import type { OpContext } from "../src/catalog/op.ts"
import { StoryId } from "../src/ids.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { settingsHost } from "../support/settings-host.ts"

/** The card a session sent first: four required keys missing, a start past its own maximum, a storybook with no end. */
const smoke = {
  id: "smoke-test",
  title: "冒烟测试",
  state: {
    schema: { type: "object", properties: { n: { type: "integer", minimum: 0, maximum: 3 } }, required: ["n"] },
    initial: { n: 5 },
  },
  logic: "export function act(state) { return { state: { n: state.n + 1 } } }",
  storybook: {
    knots: [
      {
        id: "a",
        kind: "start",
        title: "A",
        brief: "开始。",
        diverts: [{ to: "nowhere", when: { path: "n", op: "gte", value: 2 } }],
      },
    ],
  },
}
const keys = { fiction: [{ id: "room", text: "一间空房。" }], greetings: [{ text: "门开着。" }], lore: [], guard: [] }
const pure = { preparePure: bunPreparePure }

describe("the card gate answers everything it can at once", () => {
  it("names every missing key in one answer", () => {
    const { diagnostics } = validateCard(smoke, pure)
    expect(diagnostics.map((d) => [d.path, d.message])).toEqual([
      ["fiction", "Missing key"],
      ["greetings", "Missing key"],
      ["lore", "Missing key"],
      ["guard", "Missing key"],
    ])
  })

  it("reads the rest of the card when its start does not fit, and holds the code's checks until it does", () => {
    const { diagnostics } = validateCard({ ...smoke, ...keys }, pure)
    expect(diagnostics.map((d) => [d.rule, d.path])).toEqual([
      ["state-initial", "state.initial.n"],
      ["storybook-graph", "storybook.knots"],
      ["storybook-graph", "storybook.knots"],
      ["storybook-graph", "storybook.knots.a.diverts[0].to"],
    ])
    expect(diagnostics[0].message).toBe("initial /n: Expected a value less than or equal to 3")
  })

  it.effect("says the views were never run, as an info line that leaves ok alone", () =>
    Effect.gen(function* () {
      const card = { id: "strip", ...keys }
      const plain = yield* cardsValidateOp.run({ card }, { surface: "chat", ports: {} })
      expect(plain).toEqual({ ok: true, errors: 0, warnings: 0, diagnostics: [], contracts: [] })
      const view = { id: "hud", html: "<p id=x></p>", script: "document.getElementById('x')!.textContent = '1'" }
      const viewed = yield* cardsValidateOp.run({ card: { ...card, views: [view] } }, { surface: "chat", ports: {} })
      expect([viewed.ok, viewed.errors, viewed.warnings]).toEqual([true, 0, 0])
      expect(viewed.diagnostics).toEqual([
        expect.objectContaining({ rule: "views-not-run", level: "info", path: "views" }),
      ])
    }),
  )

  it.effect("uses policy defaults for on-demand lore and reports active module contracts", () =>
    Effect.gen(function* () {
      const result = yield* cardsValidateOp.run(
        {
          card: {
            id: "lookup",
            ...keys,
            lore: [{ id: "weather", title: "Weather", summary: "Regional climate history", text: "Rain." }],
            state: {
              schema: { type: "object", properties: { mood: { type: "string", "x-prompt": "Update mood" } } },
              initial: { mood: "calm" },
            },
            greetings: [{ text: "Hello", patches: [] }],
            theaters: [{ id: "shape", text: "return structured details", schema: { type: "object" } }],
          },
        },
        { surface: "chat", ports: {} },
      )
      expect(result.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule: "lookup-not-run" }),
          expect.objectContaining({ rule: "record-not-run" }),
        ]),
      )
      expect(result.contracts).toEqual(
        expect.arrayContaining([
          expect.stringContaining("DecisionModel"),
          expect.stringContaining("x-prompt"),
          expect.stringContaining("theaters"),
        ]),
      )
    }),
  )
})

describe("a draft is its writer's until the player opens it", () => {
  const host = settingsHost()
  const shelf = {
    read: () => Effect.succeed(undefined),
    list: () => Effect.succeed([]),
    preview: () => Effect.succeed(undefined),
  }
  const at = (surface: OpContext["surface"], conversation?: number): OpContext => ({
    surface,
    ...(conversation !== undefined && { conversation: StoryId.make(conversation) }),
    ports: { writes: host.ports, cards: shelf },
  })
  const card = { id: "lamp", title: "灯铺", ...keys }

  it.effect("lists a conversation's own drafts and lets only their writer revise or withdraw them", () =>
    Effect.gen(function* () {
      const mine = at("chat", 1)
      const theirs = at("chat", 2)
      const made = yield* cardsDraftOp.run({ card, summary: "一间灯铺" }, mine)
      const id = made.draft!.id
      const listed = yield* cardsListOp.run({}, mine)
      const unseen = yield* cardsListOp.run({}, theirs)
      expect(listed.drafts.map((d) => d.id)).toEqual([id])
      expect(unseen.drafts).toEqual([])
      // the same conversation's script is the same writer
      const scripted = at("codemode", 1)
      const revised = yield* cardsDraftOp.run(
        { edit: { draft: id, set: [{ path: "/title", value: "灯铺二" }] }, summary: "改名" },
        scripted,
      )
      expect(revised.replaced).toBe(id)
      const next = revised.draft!.id
      const elsewhere = yield* cardsDraftOp.run(
        { edit: { draft: next, set: [{ path: "/title", value: "别处" }] }, summary: "别处改" },
        theirs,
      )
      expect(elsewhere.diagnostics).toEqual([
        expect.objectContaining({ path: "edit.draft", message: expect.stringMatching(/was made elsewhere/) }),
      ])
      const refused = yield* Effect.flip(cardsDiscardOp.run({ draft: next }, theirs))
      expect(refused).toMatchObject({ code: "rejected", message: expect.stringMatching(/was made elsewhere/) })
      const withdrawn = yield* cardsDiscardOp.run({ draft: next }, mine)
      const left = yield* cardsListOp.run({}, mine)
      expect(withdrawn).toEqual({ withdrawn: next })
      expect(left.drafts).toEqual([])
    }),
  )

  it.effect("outside a conversation, a draft is the surface's that made it", () =>
    Effect.gen(function* () {
      const made = yield* cardsDraftOp.run({ card: { ...card, id: "loose" }, summary: "散稿" }, at("mcp"))
      const id = made.draft!.id
      const other = yield* Effect.flip(cardsDiscardOp.run({ draft: id }, at("sdk")))
      const own = yield* cardsDiscardOp.run({ draft: id }, at("mcp"))
      expect(other).toMatchObject({ code: "rejected" })
      expect(own).toEqual({ withdrawn: id })
    }),
  )
})
