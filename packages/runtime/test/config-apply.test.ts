// An absent binding has no `from`, and undo restores the value a change took away.
import { it } from "@effect/vitest"
import type { Provider } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import type { OpContext } from "../src/catalog/op.ts"
import { snapshotHash } from "../src/catalog/receipt.ts"
import { providerFace } from "../src/catalog/provider-face.ts"
import { applyWrite, undoReceipt, type PlannedChange } from "../src/catalog/writes.ts"
import { HatId, ModelId, ProviderId } from "../src/ids.ts"
import { settingsHost } from "../support/settings-host.ts"

const VENDOR = {
  id: ProviderId.make("vendor"),
  name: "Vendor",
  enabled: true,
  defaultFormat: "anthropic",
  endpoints: { anthropic: { url: "https://relay.example/v1" } },
  models: [{ id: ModelId.make("main") }, { id: ModelId.make("spare") }],
} satisfies Provider
const HAT = { id: HatId.make("relay-hat"), name: "Relay hat", deliver: "text" }
const DELTA = {
  works: { narrate: { model: { provider: VENDOR.id, model: VENDOR.models[0].id }, hat: HAT.id } },
} as const
const target = { kind: "agent", id: "builtin:narrator" } as const

it.effect("checks each from against the agent delta and restores the Hat taken off on undo", () =>
  Effect.gen(function* () {
    const host = settingsHost({ agents: { [target.id]: DELTA }, providers: [VENDOR], hats: [HAT] })
    const ctx: OpContext = { surface: "http", ports: { writes: host.ports } }
    const read = () => Effect.map(host.ports.targets.read(target), (s) => s!.value)
    const before = yield* read()
    const revision = snapshotHash(before)
    const write = (changes: readonly PlannedChange[]) =>
      applyWrite("config.apply", ctx, { target, revision, changes, summary: "Narrate on the spare" })

    const refused = yield* Effect.flip(
      write([
        { path: "/works/narrate/effort", from: null, to: "low" },
        { path: "/works/narrate/model/model", from: "spare", to: "spare" },
        { path: "/works/narrate/hat" },
      ]),
    )
    assert.equal(refused.code, "rejected")
    assert.equal(
      refused.message,
      'config.apply: /works/narrate/effort holds nothing: leave its from out; /works/narrate/model/model holds "main", not what its from says: give that as its from; /works/narrate/hat holds "relay-hat": give that as its from',
    )
    const unchanged = yield* read()
    assert.deepEqual(unchanged, DELTA)

    const done = yield* write([
      { path: "/works/narrate/effort", to: "low" },
      { path: "/works/narrate/model/model", from: "main", to: "spare" },
      { path: "/works/narrate/hat", from: HAT.id },
    ])
    const changed = yield* read()
    assert.deepEqual(changed, {
      works: { narrate: { model: { provider: "vendor", model: "spare" }, effort: "low" } },
    })
    yield* undoReceipt("receipts.undo", ctx, done.receipt.id)
    const restored = yield* read()
    assert.deepEqual(restored, DELTA)
  }),
)

it.effect("rejects missing model and hat references and keeps providers' models while an agent uses them", () =>
  Effect.gen(function* () {
    const host = settingsHost({ agents: { [target.id]: DELTA }, providers: [VENDOR], hats: [HAT] })
    const ctx: OpContext = { surface: "http", ports: { writes: host.ports } }
    const attempts: [PlannedChange, string][] = [
      [
        { path: "/works/narrate/model/provider", from: "vendor", to: "gone" },
        "builtin:narrator narrate: no provider gone",
      ],
      [
        { path: "/works/narrate/model/model", from: "main", to: "gone" },
        "builtin:narrator narrate: provider vendor lists no model gone",
      ],
      [{ path: "/works/narrate/hat", from: HAT.id, to: "gone" }, "builtin:narrator narrate: no hat gone"],
    ]
    yield* Effect.forEach(attempts, ([change, problem]) =>
      Effect.flip(
        applyWrite("config.apply", ctx, {
          target,
          revision: snapshotHash(DELTA),
          changes: [change],
          summary: "Change the narrator",
        }),
      ).pipe(Effect.map((refused) => assert.equal(refused.message, `config.apply: ${problem}`))),
    )
    const refused = yield* Effect.flip(
      applyWrite("config.apply", ctx, {
        target: { kind: "provider", id: VENDOR.id },
        revision: snapshotHash(providerFace(VENDOR)),
        changes: [{ path: "/models/main", from: VENDOR.models[0] }],
        summary: "Remove the main model",
      }),
    )
    assert.match(refused.message, /agent builtin:narrator runs narrate on main/)
    const receipts = yield* host.ports.receipts.list({})
    assert.deepEqual(receipts, [])
  }),
)

it.effect("takes only settings the role has, and leaves external grants and required packs alone", () =>
  Effect.gen(function* () {
    const id = "builtin:author"
    const host = settingsHost({ providers: [VENDOR], hats: [HAT] })
    const ctx: OpContext = { surface: "http", ports: { writes: host.ports } }
    const apply = (path: string, to: PlannedChange["to"]) =>
      applyWrite("config.apply", ctx, {
        target: { kind: "agent", id },
        revision: snapshotHash({}),
        changes: [{ path, to }],
        summary: "Change Author",
      })
    const refused: [string, PlannedChange["to"], RegExp][] = [
      ["/packs", { absent: true }, /no capability pack absent on builtin:author/],
      ["/packs", { workshop: false }, /always keeps its pack workshop/],
      ["/packs", { external: false }, /always keeps its pack external/],
      ["/knowledge", { missing: "off" }, /no knowledge page missing on builtin:author/],
      ["/externalMcp", [{ serverId: "lab", tools: ["draw"] }], /only the player may change externalMcp/],
    ]
    yield* Effect.forEach(refused, ([path, to, problem]) =>
      Effect.map(Effect.flip(apply(path, to)), ({ message }) => assert.match(message, problem)),
    )
    yield* apply("/knowledge", { "handbook/storage": "off" })
    assert.deepEqual(host.stored({ kind: "agent", id }), { knowledge: { "handbook/storage": "off" } })
  }),
)

it.effect(
  "omits provider endpoints from the writable face while allowing model list edits and keeping endpoints intact",
  () =>
    Effect.gen(function* () {
      const host = settingsHost({ providers: [VENDOR] })
      const ctx: OpContext = { surface: "chat", ports: { writes: host.ports } }
      const read = () => Effect.map(host.ports.targets.read({ kind: "provider", id: VENDOR.id }), (s) => s!.value)
      const write = (changes: readonly PlannedChange[]) =>
        Effect.flatMap(read(), (current) =>
          applyWrite("config.apply", ctx, {
            target: { kind: "provider", id: VENDOR.id },
            revision: snapshotHash(current),
            changes,
            summary: "Update provider",
          }),
        )

      const face = (yield* read()) as Record<string, unknown>
      assert.equal("endpoints" in face, false)

      // Any attempt to write endpoints (or secret/headers/proxy) is rejected structurally by ProviderFace.
      const refused = yield* Effect.flip(
        write([{ path: "/endpoints", to: { anthropic: { url: "https://relay.example/api/v1" } } }]),
      )
      assert.equal(refused.code, "rejected")
      assert.deepEqual((host.stored({ kind: "provider", id: VENDOR.id }) as Provider).endpoints, VENDOR.endpoints)

      // Non-connection provider fields (models, defaultFormat, name) remain writable and preserve stored endpoints.
      yield* write([{ path: "/models/-", to: { id: "third" } }])
      const stored = host.stored({ kind: "provider", id: VENDOR.id }) as Provider
      assert.deepEqual(stored.endpoints, VENDOR.endpoints)
      assert.deepEqual(
        stored.models.map((m) => m.id),
        ["main", "spare", "third"],
      )
    }),
)
