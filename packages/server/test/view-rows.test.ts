import { test } from "vite-plus/test"
import { CardId, ModelId, PackId, PersonaId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// `data.viewRows` (sqlite-view.ts) and the card view library.ts builds on it: one batch brings the story, the card's
// local row and origin, the two install defaults, every pack and persona any of them names, and the budget row;
// library.ts decides
// with its own rules. Over every pick and default, the candidates are exactly the rows named, and `library.view` /
// `storyView` answer what the view answered when it read each row on its own (the reads spelled out below as they
// were), on the fixture cards.
import { personaLabel, personaName } from "@effect-tavern/runtime/src/card.ts"
import { defaultStoryChoices, namesOf, type StoryChoices } from "@effect-tavern/runtime/src/layer.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { standingPlan } from "@effect-tavern/runtime/src/plan.ts"
import { windowBudget } from "@effect-tavern/runtime/src/budget.ts"
import assert from "node:assert/strict"
import { chat, loadCard } from "../../runtime/test/cards/index.ts"
import { open, type Data } from "../src/data.ts"
import { InvalidRequest, NoStory, Refused } from "../src/errors.ts"
import { library } from "../src/library.ts"

type Lib = ReturnType<typeof library>

/** The view as library.ts read it before `viewRows`: one table read per row it stands on. */
const readEach = (lib: Lib, data: Data, card: CardId, story?: StoryId): CardView => {
  const prepared = lib.cards.prepared(card)
  const c = prepared.card
  const local = data.locals.get(card) ?? { id: "local", name: card, card }
  const current = story === undefined ? undefined : data.stories.get(story)
  const choices: StoryChoices = current
    ? current.choices
    : defaultStoryChoices(
        c,
        (() => {
          const defPack = data.packs.default()
          return defPack === null ? undefined : data.packs.get(defPack)
        })(),
        data.personas.fallback(),
      )
  const pack = choices.pack === null ? undefined : data.packs.get(choices.pack)
  const picked =
    choices.persona.kind === "persona"
      ? data.personas.list().find((p) => p.id === (choices.persona as { kind: "persona"; id: PersonaId }).id)
      : undefined
  const rows = {
    pack,
    personaChoice: choices.persona,
    persona: picked,
    names: choices.names,
    palette: choices.palette,
    products: choices.products,
    persistedProducts: current !== undefined,
  }
  const { meta, ...rest } = cardView(prepared, rows)
  return {
    ...meta,
    ...rest,
    origin: data.cards.row(card)!.origin,
    local,
    choices,
    pack: rows.pack?.id ?? null,
    persona: picked?.id ?? null,
    own: {
      names: { ...namesOf(c.names), ...(personaName(c.persona) && { user: personaName(c.persona)! }) },
      theaters: (c.theaters ?? []).map((x) =>
        Object.fromEntries(
          Object.entries(x).filter(([key]) => ["id", "label", "surface", "on", "trigger"].includes(key)),
        ),
      ) as unknown as CardView["own"]["theaters"],
    },
    cardPersonaLabel: personaLabel(c.persona) || undefined,
    // a story with no turn yet: no knot active, the card's pipeline
    ...(current && {
      plan: standingPlan({ ...(c.pipeline && { card: c.pipeline }) }),
      window: storyWindow(lib, current.id),
    }),
  }
}

/** A story's window as the prompt tree's preview resolves it, off the budget row read on its own. */
const storyWindow = (lib: Lib, id: StoryId) => {
  const shown = lib.preview({ facet: "story", storyId: id })
  assert.ok(shown.facet === "story")
  return shown.story.window
}

const kit = PackId.make("kit")
const tide = PackId.make("tide")
const monk = PersonaId.make("monk")
const nun = PersonaId.make("nun")
const sorted = (rows: readonly { id: string }[]) => rows.map((r) => r.id).sort()

test("viewRows names exactly the candidates, and the view over them is the view read row by row", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  for (const name of ["wuxia", "yandao", "banxing"]) lib.cards.install(await loadCard(name), { via: "file" })
  lib.cards.install({ ...chat, id: CardId.make("chat") }, { via: "file" })
  lib.packs.put({ id: kit, name: "Kit", entries: [{ id: "k", text: "KIT" }] })
  lib.packs.put({ id: tide, name: "Tide", entries: [{ id: "t", text: "TIDE" }] })
  lib.personas.put({ id: monk, name: "行脚僧", text: "你是路过的行脚僧。" })
  lib.personas.put({ id: nun, name: "比丘尼", text: "你是山中的比丘尼。" })
  const cardIds = lib.cards.list().map((c) => c.id)

  let checked = 0
  for (const card of cardIds)
    for (const tags of [undefined, ["favorite"]] as const)
      for (const defaultPack of [null, tide] as const)
        for (const defaultPersona of [null, nun] as const) {
          data.locals.del(card)
          if (tags !== undefined) data.locals.put({ id: "local", name: card, card, tags: [...tags] })
          data.packs.mark(defaultPack)
          data.personas.mark(defaultPersona)
          const stories: (StoryId | undefined)[] = [
            undefined,
            data.stories.create(card, { persona: { kind: "persona", id: monk }, pack: kit }),
            data.stories.create(card, { persona: { kind: "card" }, pack: null }),
            data.stories.create(card, { persona: { kind: "none" }, pack: tide }),
          ]
          for (const story of stories) {
            const at = `${card} tags(${tags?.join(",") ?? "none"}) default(${defaultPack},${defaultPersona}) story ${story}`
            const rows = data.viewRows({ cardId: card, ...(story !== undefined && { storyId: story }), held: [] })
            const s = story === undefined ? undefined : data.stories.get(story)!
            const own = data.locals.get(card)
            const named = (ids: (string | null | undefined)[], have: readonly string[]) =>
              [...new Set(ids.filter((id): id is string => typeof id === "string" && have.includes(id)))].sort()
            assert.deepEqual(sorted(rows.packs), named([s?.pack, defaultPack], ["starter", kit, tide]), `${at}: packs`)
            assert.deepEqual(sorted(rows.personas), named([s?.persona, defaultPersona], [monk, nun]), `${at}: personas`)
            assert.deepEqual(rows.defaults, { pack: defaultPack, persona: defaultPersona }, at)
            assert.deepEqual(rows.local, own, at)
            assert.equal(rows.card?.id, card, at)
            assert.equal(typeof rows.card?.json, "string", at) // nothing held: the card comes along
            assert.deepEqual(rows.story, s, at)
            assert.deepEqual(lib.view(card, story), readEach(lib, data, card, story), `${at}: view`)
            if (story !== undefined)
              assert.deepEqual(
                lib.storyView(story),
                { ...readEach(lib, data, card, story), revision: lib.session(story).revision() },
                at,
              )
            checked++
          }
          for (const story of stories) if (story !== undefined) data.stories.del(story)
        }
  assert.equal(checked, cardIds.length * 2 * 2 * 2 * 4)
  data.close()
})

test("viewRows leaves a held card's json in the table, and a story not here is no story", () => {
  const data = open(":memory:")
  const lib = library({ data })
  lib.cards.install(chat, { via: "file" })
  const story = lib.stories.create(chat.id)
  assert.equal(data.viewRows({ storyId: story, held: [chat.id] }).card?.json, undefined)
  assert.equal(typeof data.viewRows({ storyId: story, held: [] }).card?.json, "string")
  const none = data.viewRows({ storyId: StoryId.make(999), held: [] })
  assert.deepEqual([none.story, none.card, none.local], [undefined, undefined, undefined])
  assert.throws(
    () => lib.storyView(StoryId.make(999)),
    (e: unknown) => (e as { _tag?: string })._tag === "tavern/NoStory",
  )
  assert.equal(data.viewRows({ cardId: CardId.make("none"), held: [] }).card, undefined)
  data.close()
})

test("an explicit card is the card read: a story of another card, or a card not here, is refused, never swapped", () => {
  const data = open(":memory:")
  const lib = library({ data })
  const other = CardId.make("other")
  lib.cards.install(chat, { via: "file" })
  lib.cards.install({ ...chat, id: other }, { via: "file" })
  const onOther = lib.stories.create(other)
  assert.equal(data.viewRows({ cardId: chat.id, storyId: onOther, held: [] }).card?.id, chat.id)
  assert.throws(
    () => lib.view(chat.id, onOther),
    (e: unknown) => e instanceof InvalidRequest && e.message === `story ${onOther} is not of card ${chat.id}`,
  )
  const missing = CardId.make("missing")
  assert.equal(data.viewRows({ cardId: missing, storyId: onOther, held: [] }).card, undefined)
  assert.throws(
    () => lib.view(missing, onOther),
    (e: unknown) => e instanceof Refused && e.code === "no-card",
  )
  assert.throws(() => lib.view(chat.id, StoryId.make(999)), NoStory)
  assert.equal(lib.view(other, onOther).id, other)
  data.close()
})

test("a story's window is cut to the budget row's ceiling alone, whatever model narrate runs on", () => {
  const data = open(":memory:")
  const lib = library({ data })
  lib.cards.install({ ...chat, id: CardId.make("chat") }, { via: "file" })
  const story = data.stories.create(CardId.make("chat"), { persona: { kind: "card" }, pack: null })
  for (const id of ["narrator", "main"])
    lib.providers.put({
      id: ProviderId.make(id),
      name: id,
      enabled: true,
      defaultFormat: "anthropic",
      endpoints: { anthropic: { url: `https://${id}.example` } },
      models: [{ id: ModelId.make("m") }],
    })
  const narrateOn = (id: string) =>
    data.agents.write("builtin:narrator", {
      works: { narrate: { model: { provider: ProviderId.make(id), model: ModelId.make("m") } } },
    })
  narrateOn("narrator")
  data.budget.write({ ceiling: null })
  assert.deepEqual(data.viewRows({ storyId: story, held: [] }).budget, { ceiling: null })
  const window = lib.storyView(story).window!
  assert.deepEqual(window, storyWindow(lib, story))
  assert.deepEqual(window, { budget: windowBudget({ install: { ceiling: null } }), cut: { tokens: 0, outside: 0 } })
  narrateOn("main")
  assert.deepEqual(lib.storyView(story).window, window)
  data.budget.write({ ceiling: 6000 })
  assert.deepEqual(lib.storyView(story).window!.budget, windowBudget({ install: { ceiling: 6000 } }))
  data.close()
})
