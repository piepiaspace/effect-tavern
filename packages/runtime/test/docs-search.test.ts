// The manual's search (catalog/docs.ts): what a text is cut into, the order an English query gets its sections in and
// what a Chinese example inside one may not do to it, and where the snippet of a hit is cut.
import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import { docsReadOp, docsSearchOp, indexOf, rank, snippet, tokens, type DocPage } from "../src/catalog/docs.ts"
import { PAGES } from "../src/catalog/docs-corpus.ts"

const page = (id: string, ...texts: readonly string[]): DocPage => ({
  id,
  title: id,
  sections: texts.map((text, i) => ({ anchor: `s${i}`, heading: `Part ${i}`, text })),
})
const ranked = (pages: readonly DocPage[], query: string) =>
  rank(indexOf(pages), query).map((h) => ({ id: h.entry.id, score: h.score }))
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+/gu

describe("terms", () => {
  it("cuts a run of CJK into its characters and its neighbouring pairs, and leaves words as they were", () => {
    expect(tokens("世界书")).toEqual(["世", "界", "书", "世界", "界书"])
    expect(tokens("书")).toEqual(["书"])
    expect(tokens("カード")).toEqual(["カ", "ー", "ド", "カー", "ード"])
    expect(tokens("한국어 카드")).toEqual(["한", "국", "어", "한국", "국어", "카", "드", "카드"])
    expect(tokens("用prompt.preview看StageView，好")).toEqual([
      "用",
      "prompt.preview",
      "prompt",
      "preview",
      "看",
      "stageview",
      "stage",
      "view",
      "好",
    ])
  })

  it("keeps a character past the first plane whole", () => {
    expect(tokens("𠮷野家")).toEqual(["𠮷", "野", "家", "𠮷野", "野家"])
  })
})

describe("ranking", () => {
  it.prop(
    "an English query ranks and scores its sections as if their CJK text were not there",
    {
      texts: Arbitrary.array(
        Arbitrary.array(
          Arbitrary.schema(
            Schema.Literals(["hat", "prefill", "x-authority", "stage view", "，", "渡口的雾", "カード"]),
          ),
          { maxLength: 12 },
        ),
        { minLength: 1, maxLength: 6 },
      ),
      query: Arbitrary.schema(Schema.Literals(["hat", "hats prefill", "authority view", "stage"])),
    },
    ({ texts, query }) => {
      const joined = texts.map((words) => words.join(" "))
      const bare = joined.map((text) => text.replace(CJK_RUN, " "))
      expect(ranked([page("a", ...joined)], query)).toEqual(ranked([page("a", ...bare)], query))
    },
  )

  it("and so on the manual itself", () => {
    const bare = PAGES.map((p) => ({
      ...p,
      sections: p.sections.map((s) => ({ ...s, text: s.text.replace(CJK_RUN, " ") })),
    }))
    for (const query of ["hat prefill", "x-authority", "storybook", "compile a card", "approval flow", "stream view"])
      expect(ranked(PAGES, query)).toEqual(ranked(bare, query))
  })

  it.effect("reads skill/card-author in a single docs.read page and resolves every internal skill link", () =>
    Effect.gen(function* () {
      const page = yield* docsReadOp.run({ id: "skill/card-author" }, { surface: "http", ports: {} })
      expect(page.nextOffset).toBeUndefined()
      expect(page.text).toContain("skill/card-author/prose-craft")
      const targets = PAGES.filter((x) => x.id.startsWith("skill/")).flatMap((p) =>
        p.sections.flatMap((s) => Array.from(s.text.matchAll(/\]\(((?:skill|handbook)\/[^)\s]+)\)/g), (m) => m[1])),
      )
      yield* Effect.forEach(targets, (id) => docsReadOp.run({ id }, { surface: "http", ports: {} }))
    }),
  )

  it.effect.each([
    ["deliberate premise", "skill/card-author/prose-craft", "deliberate premise"],
    ["x-authority", "skill/card-author/schema", "x-authority"],
    ["mountOnEmpty", "skill/card-author/views", "mountOnEmpty"],
    ["scenario.yaml", "skill/card-author/workshop-and-testing", "scenario"],
  ] as const)("finds the card-author guide section by what it says: %s", ([query, pageId, words]) =>
    Effect.gen(function* () {
      const { hits } = yield* docsSearchOp.run({ query }, { surface: "http", ports: {} })
      expect(hits[0]).toMatchObject({ page: pageId })
      expect(`${hits[0].heading} ${hits[0].snippet}`.toLowerCase()).toContain(words.toLowerCase())
    }),
  )

  it("ranks CJK queries accurately across synthetic pages", () => {
    const pages = [
      page("a", "渡口候潮时的雾与船灯", "石阶与潮水"),
      page("b", "旧电台的旋钮与频道", "杂音里的广播"),
      page("c", "灯塔 stream 视图与信件列表", "分页加载旧回合"),
    ]
    expect(ranked(pages, "渡口候潮")[0].id).toBe("a#s0")
    expect(ranked(pages, "旧电台")[0].id).toBe("b#s0")
    expect(ranked(pages, "灯塔 stream")[0].id).toBe("c#s0")
  })

  it("puts the section that holds the word above one that only shares its characters", () => {
    const pages = [page("a", "颜色 与 主角 的 名字", "一张 角色 卡", "no such text")]
    expect(ranked(pages, "角色").map((h) => h.id)).toEqual(["a#s1", "a#s0"])
  })
})

describe("the snippet", () => {
  const far = "word ".repeat(80)

  it("opens at an English query's first word", () => {
    const cut = snippet(`${far}the Prefill of a hat ${far}`, "hats prefill")
    expect(cut).toContain("the Prefill of a hat")
    expect(cut.startsWith("…") && cut.endsWith("…")).toBe(true)
  })

  it("opens at the pair a CJK query names, not at a character it shares with another word", () => {
    const cut = snippet(`颜色 ${far}一张角色卡 ${far}`, "角色")
    expect(cut).toContain("一张角色卡")
    expect(cut).not.toContain("颜色")
    expect(snippet(`${far}카드를 연다 ${far}`, "카드")).toContain("카드를 연다")
    expect(snippet(`${far}カードを開く ${far}`, "カード")).toContain("カードを開く")
  })

  it("opens at the CJK pair of a mixed query, then at its word, then at a lone character", () => {
    const text = `card ${far}茶寮 ${far}card 夜`
    expect(snippet(text, "card 茶寮")).toContain("茶寮")
    expect(snippet(text, "card 渡口").startsWith("card word")).toBe(true)
    expect(snippet(text, "夜航")).toContain("夜")
    expect(snippet(text, "渡口").startsWith("card word")).toBe(true)
  })
})
