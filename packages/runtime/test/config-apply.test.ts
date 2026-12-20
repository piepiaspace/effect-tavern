// config.apply's from, as the receipt and its undo need it: a from left out says nothing is there, null is a value a
// setting holds (a stage's hat set to none), and a from that is not what its place holds is refused with what it holds,
// so the caller corrects it in one step.
import { it } from "@effect/vitest"
import type { Provider } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import type { OpContext } from "../src/catalog/op.ts"
import { ROUTING_ID, snapshotHash, type TargetRef } from "../src/catalog/receipt.ts"
import { applyWrite, undoReceipt } from "../src/catalog/writes.ts"
import { settingsHost } from "../support/settings-host.ts"

const VENDOR = {
  id: "vendor",
  name: "Vendor",
  enabled: true,
  defaultFormat: "anthropic",
  endpoints: { anthropic: { url: "https://relay.example/v1" } },
  models: [{ id: "main" }, { id: "spare" }],
} as unknown as Provider
const HAT = { id: "relay-hat", name: "Relay hat", deliver: "text" }
const ROUTING = { default: { provider: "vendor", model: "main" }, hat: "relay-hat", stageHats: { polish: null } }
const target: TargetRef = { kind: "routing", id: ROUTING_ID }

it.effect("a from names what its place holds: absent is left out, null is a value, a wrong one is told", () =>
  Effect.gen(function* () {
    const host = settingsHost({ routing: ROUTING, providers: [VENDOR], hats: [HAT] })
    const ctx: OpContext = { surface: "http", ports: { writes: host.ports } }
    const read = () => Effect.map(host.ports.targets.read(target), (s) => s!.value)
    const before = yield* read()
    const revision = snapshotHash(before)
    const write = (changes: readonly { path: string; from?: unknown; to?: unknown }[]) =>
      applyWrite("config.apply", ctx, { target, revision, changes: changes as never, summary: "Polish on the spare" })

    const refused = yield* Effect.flip(
      write([
        { path: "/stages/polish", from: null, to: { provider: "vendor", model: "spare" } },
        { path: "/default/model", from: "spare", to: "spare" },
        { path: "/stageHats/polish", to: "relay-hat" },
      ]),
    )
    assert.equal(refused.code, "rejected")
    assert.equal(
      refused.message,
      'config.apply: /stages/polish holds nothing: leave its from out; /default/model holds "main", not what its from says: give that as its from; /stageHats/polish holds null: give that as its from',
    )
    const now1 = yield* read()
    assert.deepEqual(now1, ROUTING)

    const done = yield* write([
      { path: "/stages/polish", to: { provider: "vendor", model: "spare" } },
      { path: "/stageHats/polish", from: null },
    ])
    const now2 = yield* read()
    assert.deepEqual(now2, {
      default: { provider: "vendor", model: "main" },
      hat: "relay-hat",
      stages: { polish: { provider: "vendor", model: "spare" } },
      stageHats: {},
    })
    // the undo puts back exactly what was there: no stage of its own, and the stage's hat set to none
    yield* undoReceipt("receipts.undo", ctx, done.receipt.id)
    const now3 = yield* read()
    assert.deepEqual(now3, ROUTING)
  }),
)
