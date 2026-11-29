// Non-optimistic edits queue transformations, not documents computed before a preceding blur has saved.
import assert from "node:assert/strict"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { locals, packs, registry } from "../src/store.ts"
import { putLocalMetadata, putLocalAssembly, putPack } from "../src/wire.ts"

const initial: Local = {
  id: "local",
  name: "local",
  card: "wuxia",
  names: { ally: "old" },
  persona: null,
  tags: ["shelf"],
}
registry.set(locals, { wuxia: initial })
const requests: {
  body: Partial<Layer> & Pick<Local, "mounts" | "persona" | "tags">
  reply: (response: Response) => void
}[] = []
let notify: (() => void) | undefined
const requested = () =>
  new Promise<void>((resolve) => {
    notify = resolve
  })
globalThis.fetch = (async (url: unknown, init: RequestInit) => {
  if (String(url).endsWith("/locals")) return Response.json(registry.get(locals))
  assert.equal(typeof init.body, "string")
  const body = JSON.parse(init.body as string) as (typeof requests)[number]["body"]
  const response = new Promise<Response>((reply) => requests.push({ body, reply }))
  notify?.()
  return response
}) as typeof fetch

let sent = requested()
const names = putLocalAssembly("wuxia", (l) => ({ ...l, names: { ally: "new" } }))
const mounted = putLocalAssembly("wuxia", (l) => ({ ...l, mounts: ["starter"] }))
await sent
assert.equal(requests.length, 1)
assert.equal(registry.get(locals).wuxia, initial)
sent = requested()
requests[0].reply(Response.json({ ...initial, ...requests[0].body }))
await names
await sent
assert.equal(requests[1].body.names?.ally, "new")
assert.deepEqual(requests[1].body, { mounts: ["starter"], names: { ally: "new" } })
requests[1].reply(Response.json({ ...initial, ...requests[1].body }))
await mounted

// A rejected write stays rejected, but does not block the next edit or enter its unacknowledged fields.
const saved = registry.get(locals).wuxia
sent = requested()
const failed = assert.rejects(
  putLocalAssembly("wuxia", (l) => ({ ...l, switches: { pov: "third" } })),
  /offline/,
)
const following = putLocalMetadata("wuxia", (l) => ({ ...l, persona: "me" }))
await sent
sent = requested()
requests[2].reply(Response.json({ error: "offline" }, { status: 500 }))
await failed
await sent
assert.equal(registry.get(locals).wuxia, saved)
assert.equal(requests[3].body.switches, undefined)
assert.deepEqual(requests[3].body, { persona: "me", tags: ["shelf"] })
requests[3].reply(Response.json({ ...saved, ...requests[3].body }))
await following
assert.equal(registry.get(locals).wuxia?.persona, "me")

// putPack: the same chain over the `packs` atom (the body goes without its id; the list comes back)
const pack: Layer = {
  id: "p1",
  name: "P",
  entries: [
    { id: "voice", text: "old", activation: "always", access: { model: true, player: false }, residency: "window" },
  ],
}
registry.set(packs, [pack])
sent = requested()
const packText = putPack("p1", (p) => ({
  ...p,
  entries: (p.entries ?? []).map((e, i) => (i === 0 ? { ...e, text: "new" } : e)),
}))
const packAt = putPack("p1", (p) => ({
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
console.log("local ok")
