import { test } from "vite-plus/test"
import { CardId, ModelId, PackId, PersonaId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// `data.viewRows` (sqlite-view.ts) and the card view library.ts builds on it: one batch brings the story, the card's
// local row and origin, the two install defaults, every pack and persona any of them names, and the routing row with the
// providers its narrate pair and default name; library.ts decides
// with its own rules. Over every pick and default, the candidates are exactly the rows named, and `library.view` /
// `storyView` answer what the view answered when it read each row on its own (the reads spelled out below as they
// were), on the fixture cards and the built-in free chat.
import { hasCardPersona, personaLabel } from "@effect-tavern/runtime/src/card.ts"
import { storyPersona, type CardView } from "@effect-tavern/runtime/src/library.ts"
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
  const on = current
    ? { id: current.persona, yields: current.yields }
    : local.persona !== undefined
      ? { id: local.persona, yields: false }
      : { id: hasCardPersona(c) || c.hasPlayerCharacter === false ? null : data.personas.fallback(), yields: true }
  const picked = storyPersona(on.id, on.yields, (id) => data.personas.list().find((p) => p.id === id))
  const own = data.locals.get(card)
  const packId = current ? current.pack : own?.pack === undefined ? data.packs.default() : own.pack
  const rows = { pack: packId === null ? undefined : data.packs.get(packId), local: own, persona: picked }
  const { meta, ...rest } = cardView(prepared, rows)
  return {
    ...meta,
    ...rest,
    origin: data.cards.row(card)!.origin,
    local,
    pack: rows.pack?.id ?? null,
    persona: c.hasPlayerCharacter === false || (on.yields && hasCardPersona(c)) ? null : (picked?.id ?? null),
    cardPersonaLabel: personaLabel(c.persona) || undefined,
    personaChoice: on.yields ? "follow" : on.id == null ? "none" : "picked",
    follows: hasCardPersona(c) || c.hasPlayerCharacter === false ? null : data.personas.fallback(),
    // a story with no turn yet: no knot active, the card's pipeline under the story's policy
    ...(current && {
      plan: standingPlan({ ...(c.pipeline && { card: c.pipeline }), ...(current.policy && { story: current.policy }) }),
      window: standingWindow(lib, current.id),
    }),
  }
}

/** A story's window as the prompt tree's preview resolves it, off the routing and provider tables read on their own:
 *  the window's last reading, over what the request carries beside its history (runtime derived.ts `window`). */
const storyWindow = (lib: Lib, id: StoryId) => {
  const shown = lib.preview({ facet: "story", storyId: id })
  assert.ok(shown.facet === "story")
  return shown.story.window
}

/** The same window as a view shows it: the first reading, over what every request there carries whatever its lookup
 *  finds, no more than the request's own; with no model's room in play, nothing else differs. */
const standingWindow = (lib: Lib, id: StoryId) => {
  const last = storyWindow(lib, id)
  const { nonHistory } = lib.storyView(id).window!.budget
  assert.equal(last.budget.modelRoom, null)
  assert.ok(nonHistory <= last.budget.nonHistory, `standing ${nonHistory} past the request's ${last.budget.nonHistory}`)
  return { budget: { ...last.budget, nonHistory }, cut: { ...last.cut, over: "standing" as const } }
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
  const free = lib.cards.ensureFreeChat().id
  lib.packs.put({ id: kit, name: "Kit", entries: [{ id: "k", text: "KIT" }] })
  lib.packs.put({ id: tide, name: "Tide", entries: [{ id: "t", text: "TIDE" }] })
  lib.personas.put({ id: monk, name: "行脚僧", text: "你是路过的行脚僧。" })
  lib.personas.put({ id: nun, name: "比丘尼", text: "你是山中的比丘尼。" })
  const cardIds = lib.cards.list().map((c) => c.id)
  assert.ok(cardIds.includes(free))

  let checked = 0
  for (const card of cardIds)
    for (const localPersona of [undefined, null, monk] as const)
      for (const localPack of [undefined, null, kit] as const)
        for (const defaultPack of [null, tide] as const)
          for (const defaultPersona of [null, nun] as const) {
            data.locals.del(card)
            if (localPersona !== undefined || localPack !== undefined)
              data.locals.put({
                id: "local",
                name: card,
                card,
                ...(localPersona !== undefined && { persona: localPersona }),
                ...(localPack !== undefined && { pack: localPack }),
              })
            data.packs.mark(defaultPack)
            data.personas.mark(defaultPersona)
            const stories: (StoryId | undefined)[] = [
              undefined,
              data.stories.create(card, monk, false, kit), // a pick and a pack of its own
              data.stories.create(card, null, true, null), // following, no pack
              data.stories.create(card, null, false, tide), // explicitly none
            ]
            for (const story of stories) {
              const at = `${card} local(${localPersona},${localPack}) default(${defaultPack},${defaultPersona}) story ${story}`
              const rows = data.viewRows({ cardId: card, ...(story !== undefined && { storyId: story }), held: [] })
              const s = story === undefined ? undefined : data.stories.get(story)!
              const own = data.locals.get(card)
              const rawLocal = own && { ...own, ...(localPack !== undefined && { pack: localPack }) } // a built-in card's pack is left out of `own`
              const named = (ids: (string | null | undefined)[], have: readonly string[]) =>
                [...new Set(ids.filter((id): id is string => typeof id === "string" && have.includes(id)))].sort()
              assert.deepEqual(
                sorted(rows.packs),
                named([s?.pack, rawLocal?.pack, defaultPack], ["starter", kit, tide]),
                `${at}: packs`,
              )
              assert.deepEqual(
                sorted(rows.personas),
                named([s?.persona, own?.persona, defaultPersona], [monk, nun]),
                `${at}: personas`,
              )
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
  assert.equal(checked, cardIds.length * 3 * 3 * 2 * 2 * 4)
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

test("viewRows brings the providers the narrate pair and the default name, and a story's window is budgeted by them", () => {
  const data = open(":memory:")
  const lib = library({ data })
  lib.cards.install({ ...chat, id: CardId.make("chat") }, { via: "file" })
  const story = data.stories.create(CardId.make("chat"), null, true, null)
  const provider = (id: string, contextTokens: number) =>
    lib.providers.put({
      id: ProviderId.make(id),
      name: id,
      enabled: true,
      defaultFormat: "anthropic",
      endpoints: { anthropic: { url: `https://${id}.example` } },
      models: [{ id: ModelId.make("m"), contextTokens }],
    })
  provider("narrator", 200_000)
  provider("main", 64_000)
  provider("aside", 1_000_000)
  const rows = () => data.viewRows({ cardId: CardId.make("chat"), storyId: story, held: [] })
  assert.deepEqual(rows().providers, [], "nothing routed: no provider comes along")
  data.routing.write({
    default: { provider: ProviderId.make("main"), model: ModelId.make("m") },
    stages: { narrate: { provider: ProviderId.make("narrator"), model: ModelId.make("m") } },
    budget: { ceiling: null },
  })
  assert.deepEqual(sorted(rows().providers), ["main", "narrator"])
  // narrate's room binds: the view's reading over the standing cost, the preview's over the whole request, which
  // carries a little more and so leaves a little less room
  const window = lib.storyView(story).window!
  const last = storyWindow(lib, story)
  assert.deepEqual(
    window.budget,
    windowBudget({ contextTokens: 200_000 }, { install: { ceiling: null } }, window.budget.nonHistory),
    "narrate's",
  )
  assert.deepEqual(
    last.budget,
    windowBudget({ contextTokens: 200_000 }, { install: { ceiling: null } }, last.budget.nonHistory),
  )
  assert.ok(window.budget.nonHistory > 0 && last.budget.nonHistory >= window.budget.nonHistory)
  assert.deepEqual(
    [window.cut, last.cut].map((c) => [c?.tokens, c?.cutAfter, c?.over]),
    [
      [0, undefined, "standing"],
      [0, undefined, "request"],
    ],
    "an empty story keeps its whole transcript either way, each reading saying which it is",
  )
  data.routing.write({ ...data.routing.read()!, budget: { ceiling: 6000 } })
  assert.deepEqual(
    [lib.storyView(story).window!.budget.ceiling, lib.storyView(story).window!.budget.binds],
    [6000, "player"],
  )
  data.close()
})
