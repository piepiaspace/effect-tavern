import { test } from "vite-plus/test"
import { CardId, PackId, PersonaId } from "@effect-tavern/runtime/src/ids.ts"
// Non-optimistic edits queue transformations, not documents computed before a preceding blur has saved.
import assert from "node:assert/strict"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { locals, packs } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import { putLocalMetadata, putPack, stage } from "../src/wire.ts"

const initial: Local = {
  id: "local",
  name: "local",
  card: CardId.make("wuxia"),
  names: { ally: "old" },
  persona: null,
  tags: ["shelf"],
}
registry.set(locals, { wuxia: initial })
const requests: {
  body: Partial<Layer> & Pick<Local, "persona" | "tags">
  reply: (response: Response) => void
}[] = []
let notify: (() => void) | undefined
const requested = () =>
  new Promise<void>((resolve) => {
    notify = resolve
  })
test("A rejected write stays rejected, but does not block the next edit or enter its unacknowledged fields", async () => {
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    if (String(url).endsWith("/locals")) return Response.json(registry.get(locals))
    assert.equal(typeof init.body, "string")
    const body = JSON.parse(init.body as string) as (typeof requests)[number]["body"]
    const response = new Promise<Response>((reply) => requests.push({ body, reply }))
    notify?.()
    return response
  }) as typeof fetch
  let sent = requested()
  const tagged = putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, tags: ["shelf", "pinned"] }))
  const mounted = putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, persona: PersonaId.make("nun") }))
  await sent
  assert.equal(requests.length, 1)
  assert.equal(registry.get(locals).wuxia, initial)
  sent = requested()
  requests[0].reply(Response.json({ ...initial, ...requests[0].body }))
  await tagged
  await sent
  assert.deepEqual(requests[0].body, { persona: null, tags: ["shelf", "pinned"] })
  assert.deepEqual(requests[1].body, { persona: "nun", tags: ["shelf", "pinned"] })
  requests[1].reply(Response.json({ ...initial, ...requests[0].body, ...requests[1].body }))
  await mounted
  // A rejected write stays rejected, but does not block the next edit or enter its unacknowledged fields.
  const saved = registry.get(locals).wuxia
  sent = requested()
  const failed = assert.rejects(
    putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, tags: [] })),
    /offline/,
  )
  const following = putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, persona: PersonaId.make("me") }))
  await sent
  sent = requested()
  requests[2].reply(Response.json({ message: "offline" }, { status: 500 }))
  await failed
  await sent
  assert.equal(registry.get(locals).wuxia, saved)
  assert.deepEqual(requests[3].body, { persona: "me", tags: ["shelf", "pinned"] })
  requests[3].reply(Response.json({ ...saved, ...requests[3].body }))
  await following
  assert.equal(registry.get(locals).wuxia?.persona, "me")
  // putPack: the same chain over the `packs` atom (the body goes without its id; the list comes back)
  const pack: Layer = {
    id: PackId.make("p1"),
    name: "P",
    entries: [
      { id: "voice", text: "old", activation: "always", access: { model: true, player: false }, residency: "window" },
    ],
  }
  registry.set(packs, [pack])
  sent = requested()
  const packText = putPack(PackId.make("p1"), (p) => ({
    ...p,
    entries: (p.entries ?? []).map((e, i) => (i === 0 ? { ...e, text: "new" } : e)),
  }))
  const packAt = putPack(PackId.make("p1"), (p) => ({
    ...p,
    entries: (p.entries ?? []).map((e, i) => (i === 0 ? { ...e, at: "tail" as const } : e)),
  }))
  await sent
  assert.equal(requests.length, 5)
  assert.equal(requests[4].body.id, undefined)
  sent = requested()
  requests[4].reply(Response.json([{ ...requests[4].body, id: "p1" }]))
  await packText
  await sent
  assert.equal(requests[5].body.entries![0].text, "new")
  assert.equal(requests[5].body.entries![0].at, "tail")
  requests[5].reply(Response.json([{ ...requests[5].body, id: "p1" }]))
  await packAt
  assert.equal(registry.get(packs)[0].entries![0].at, "tail")
})

test("A metadata write reports to the stage only when asked to", async () => {
  globalThis.fetch = (async (_url: unknown, init: RequestInit) =>
    Response.json({ ...registry.get(locals).wuxia, ...JSON.parse(init.body as string) })) as typeof fetch
  const reported: unknown[] = []
  const wrote = stage.wrote.bind(stage)
  stage.wrote = <T>(write: Promise<T>) => (reported.push(write), write)
  try {
    await putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, tags: ["read"] }))
    await putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, persona: PersonaId.make("me") }), { reports: false })
    assert.equal(reported.length, 0)
    await putLocalMetadata(CardId.make("wuxia"), (l) => ({ ...l, persona: PersonaId.make("you") }), { reports: true })
    assert.equal(reported.length, 1)
    assert.equal(registry.get(locals).wuxia?.persona, "you")
  } finally {
    stage.wrote = wrote
  }
})
