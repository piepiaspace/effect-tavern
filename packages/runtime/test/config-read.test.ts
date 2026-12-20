// config.read answers a diagnosis in one call: the routing whole, and every other setting by kind, id, name and
// revision, read whole only when named (chat 74 paged 21 KB of model lists and a pack to learn where narrate runs). A
// write that names one place twice, or a place inside another, is refused naming them: chat 74's two
// /stages/narrate/model entries were told only of the second.
import { it } from "@effect/vitest"
import type { Provider } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { configProposeOp, configReadOp } from "../src/catalog/config.ts"
import type { OpContext } from "../src/catalog/op.ts"
import { ROUTING_ID, snapshotHash } from "../src/catalog/receipt.ts"
import { applyWrite } from "../src/catalog/writes.ts"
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
const PACK = { id: "pack-1", name: "基础写作包", entries: [] }
const ROUTING = { default: { provider: "vendor", model: "main" }, stageHats: { narrate: "relay-hat" } }
const routing = { kind: "routing", id: ROUTING_ID } as const
const provider = { kind: "provider", id: "vendor" } as const

const setup = () => {
  const host = settingsHost({ routing: ROUTING, providers: [VENDOR], hats: [HAT], packs: [PACK] })
  const ctx: OpContext = { surface: "chat", ports: { writes: host.ports } }
  return ctx
}

it.effect("with no ids: the routing whole and an index of the rest; named: those whole", () =>
  Effect.gen(function* () {
    const ctx = setup()
    const index = yield* configReadOp.run({}, ctx)
    assert.deepEqual(index.targets, [
      { kind: "routing", id: ROUTING_ID, revision: snapshotHash(ROUTING), value: ROUTING },
      { kind: "provider", id: "vendor", name: "Vendor", revision: index.targets[1].revision },
      { kind: "hat", id: "relay-hat", name: "Relay hat", revision: snapshotHash(HAT) },
      { kind: "pack", id: "pack-1", name: "基础写作包", revision: snapshotHash(PACK) },
    ])
    const named = yield* configReadOp.run({ ids: ["vendor", "relay-hat"] }, ctx)
    assert.deepEqual(
      named.targets.map((t) => [t.kind, t.id, t.revision === index.targets.find((i) => i.id === t.id)!.revision]),
      [
        ["provider", "vendor", true],
        ["hat", "relay-hat", true],
      ],
    )
    const [provider] = named.targets as readonly { value?: { models?: unknown }; facts?: unknown }[]
    assert.deepEqual(provider.value?.models, [{ id: "main" }, { id: "spare" }])
    assert.ok(provider.facts)
    const missing = yield* Effect.flip(configReadOp.run({ ids: ["routing", "vendr"] }, ctx))
    assert.equal(missing.code, "rejected")
    assert.equal(missing.message, "config.read: no setting vendr: config.read with no ids lists them all")
  }),
)

it.effect("proposal and hand-written application resolve id, index and append aliases alike", () =>
  Effect.gen(function* () {
    const ctx = setup()
    const revision = (yield* configReadOp.run({ ids: ["vendor"] }, ctx)).targets[0].revision
    const write = { target: provider, revision, summary: "Update the model list" }
    yield* Effect.forEach(
      [
        ["/models/main/effort", "/models/0/effort", /named twice/],
        ["/models/0", "/models/main/effort", /lies inside/],
        ["/models/-", "/models/2", /named twice/],
        ["/models/-", "/models/extra/effort", /lies inside/],
      ] as const,
      ([a, b, reason]) =>
        Effect.gen(function* () {
          const set = [
            { path: a, value: { id: "extra" } },
            { path: b, value: "low" },
          ]
          const proposal = yield* Effect.flip(configProposeOp.run({ ...write, set }, ctx))
          const application = yield* Effect.flip(
            applyWrite("config.apply", ctx, {
              ...write,
              changes: set.map(({ path, value }) => ({ path, to: value })),
            }),
          )
          assert.match(proposal.message, reason)
          assert.match(application.message, reason)
        }),
    )
    const added = yield* configProposeOp.run(
      {
        ...write,
        set: [
          { path: "/models/-", value: { id: "third" } },
          { path: "/models/-", value: { id: "fourth" } },
        ],
      },
      ctx,
    )
    assert.ok(added.proposal, added.problems.join())
    yield* applyWrite("config.apply", ctx, added.proposal)
    const next = yield* configProposeOp.run(
      {
        target: provider,
        summary: write.summary,
        set: [
          { path: "/models/spare" },
          { path: "/models/2/id", value: "replacement" },
          { path: "/models/third/effort", value: "low" },
          { path: "/models/3" },
          { path: "/models/-", value: { id: "last" } },
        ],
      },
      ctx,
    )
    assert.ok(next.proposal, next.problems.join())
    assert.equal(next.proposal.changes[1].from, "third")
    yield* applyWrite("config.apply", ctx, next.proposal)
    const final = yield* configReadOp.run({ ids: ["vendor"] }, ctx)
    assert.ok("value" in final.targets[0])
    assert.deepEqual((final.targets[0].value as { models: unknown }).models, [
      { id: "main" },
      { id: "replacement", effort: "low" },
      { id: "last" },
    ])
  }),
)

it.effect("a write that names a place twice, or a place inside another, is refused naming them", () =>
  Effect.gen(function* () {
    const ctx = setup()
    const propose = (set: readonly { path: string; value?: unknown }[]) =>
      Effect.flip(configProposeOp.run({ target: routing, set: set as never, summary: "Narrate on the spare" }, ctx))
    const twice = yield* propose([
      { path: "/stages/narrate/model", value: "spare" },
      { path: "/stages/narrate/provider", value: "vendor" },
      { path: "/stages/narrate/model", value: "none-such" },
    ])
    assert.equal(twice.code, "rejected")
    assert.equal(twice.message, "config.propose: /stages/narrate/model is named twice: name each place once")
    const inside = yield* propose([
      { path: "/stages/narrate/model", value: "spare" },
      { path: "/stages/narrate", value: { provider: "vendor", model: "main" } },
    ])
    assert.equal(
      inside.message,
      "config.propose: /stages/narrate/model lies inside /stages/narrate, which this write also sets: set one of them",
    )
    // a sibling whose name begins the same is another place: worked out as a change, not refused
    const sibling = yield* configProposeOp.run(
      {
        target: routing,
        set: [
          { path: "/stageHats/narrate", value: null },
          { path: "/stageHats/narrateX", value: null },
        ],
        summary: "Hats off",
      },
      ctx,
    )
    assert.ok(!sibling.problems.some((p) => p.includes("twice") || p.includes("inside")))
    const applied = yield* Effect.flip(
      applyWrite("config.apply", ctx, {
        target: routing,
        revision: snapshotHash(ROUTING),
        changes: [
          { path: "/default/model", from: "main", to: "spare" },
          { path: "/default/model", from: "main", to: "main" },
        ],
        summary: "Default on the spare",
      }),
    )
    assert.equal(applied.message, "config.apply: /default/model is named twice: name each place once")
  }),
)
