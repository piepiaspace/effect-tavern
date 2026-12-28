// An absent binding has no `from`, and undo restores the value a change took away.
import { it } from "@effect/vitest"
import type { Provider } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import type { OpContext } from "../src/catalog/op.ts"
import { snapshotHash } from "../src/catalog/receipt.ts"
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
const DELTA = { model: { provider: VENDOR.id, model: VENDOR.models[0].id }, hat: HAT.id } as const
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
        { path: "/effort", from: null, to: "low" },
        { path: "/model/model", from: "spare", to: "spare" },
        { path: "/hat" },
      ]),
    )
    assert.equal(refused.code, "rejected")
    assert.equal(
      refused.message,
      'config.apply: /effort holds nothing: leave its from out; /model/model holds "main", not what its from says: give that as its from; /hat holds "relay-hat": give that as its from',
    )
    const unchanged = yield* read()
    assert.deepEqual(unchanged, DELTA)

    const done = yield* write([
      { path: "/effort", to: "low" },
      { path: "/model/model", from: "main", to: "spare" },
      { path: "/hat", from: DELTA.hat },
    ])
    const changed = yield* read()
    assert.deepEqual(changed, { model: { provider: "vendor", model: "spare" }, effort: "low" })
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
      [{ path: "/model/provider", from: "vendor", to: "gone" }, "no provider gone"],
      [{ path: "/model/model", from: "main", to: "gone" }, "provider vendor lists no model gone"],
      [{ path: "/hat", from: DELTA.hat, to: "gone" }, "no hat gone"],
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
        revision: snapshotHash(VENDOR),
        changes: [{ path: "/models/main", from: VENDOR.models[0] }],
        summary: "Remove the main model",
      }),
    )
    assert.match(refused.message, /agent builtin:narrator runs on main/)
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

it.effect("allows same-host provider URL fixes and additions while refusing changes to another host", () =>
  Effect.gen(function* () {
    const empty: Provider = { ...VENDOR, id: ProviderId.make("empty"), endpoints: {} }
    const multi: Provider = {
      ...VENDOR,
      id: ProviderId.make("multi"),
      endpoints: {
        anthropic: { url: "https://relay.example/v1" },
        gemini: { url: "https://google-proxy.example/v1beta" },
      },
    }
    const host = settingsHost({ providers: [VENDOR, empty, multi] })
    const ctx: OpContext = { surface: "chat", ports: { writes: host.ports } }
    const providerTarget = { kind: "provider", id: VENDOR.id } as const
    const read = (id: string) => Effect.map(host.ports.targets.read({ kind: "provider", id }), (s) => s!.value)
    const write = (id: string, changes: readonly PlannedChange[]) =>
      Effect.flatMap(read(id), (current) =>
        applyWrite("config.apply", ctx, {
          target: { kind: "provider", id },
          revision: snapshotHash(current),
          changes,
          summary: "Adjust endpoint",
        }),
      )

    // Same host: path fix, exactPrefix toggle, and adding another format on the same host all pass.
    yield* write(VENDOR.id, [
      {
        path: "/endpoints/anthropic",
        from: VENDOR.endpoints.anthropic,
        to: { url: "https://relay.example/api/v1", exactPrefix: true },
      },
      { path: "/endpoints/gemini", to: { url: "https://relay.example/v1beta" } },
    ])
    const updated = (yield* read(VENDOR.id)) as Provider
    assert.deepEqual(updated.endpoints, {
      anthropic: { url: "https://relay.example/api/v1", exactPrefix: true },
      gemini: { url: "https://relay.example/v1beta" },
    })

    // Different host, different port, scheme downgrade, or new host on a provider with no endpoints: all refused.
    const refused: [string, PlannedChange, RegExp][] = [
      [
        VENDOR.id,
        {
          path: "/endpoints/anthropic",
          from: updated.endpoints.anthropic,
          to: { url: "https://other.example/api/v1" },
        },
        /another host \(https:\/\/other\.example\)/,
      ],
      [
        VENDOR.id,
        {
          path: "/endpoints/anthropic",
          from: updated.endpoints.anthropic,
          to: { url: "https://relay.example:8443/api/v1" },
        },
        /another host \(https:\/\/relay\.example:8443\)/,
      ],
      [
        VENDOR.id,
        {
          path: "/endpoints/anthropic",
          from: updated.endpoints.anthropic,
          to: { url: "http://relay.example/api/v1" },
        },
        /another host \(http:\/\/relay\.example\)/,
      ],
      [
        VENDOR.id,
        { path: "/endpoints/openai-compatible", to: { url: "https://other.example/v1" } },
        /another host \(https:\/\/other\.example\)/,
      ],
      [
        empty.id,
        { path: "/endpoints/anthropic", to: { url: "https://relay.example/v1" } },
        /another host \(https:\/\/relay\.example\)/,
      ],
    ]
    yield* Effect.forEach(refused, ([id, change, pattern]) =>
      Effect.map(Effect.flip(write(id, [change])), ({ message }) => assert.match(message, pattern)),
    )

    // Removing an endpoint is safe and allowed — and undoing it restores the original endpoint even when it was the
    // sole endpoint or pointed at a different host than the remaining endpoints.
    const removedGemini = yield* write(VENDOR.id, [{ path: "/endpoints/gemini", from: updated.endpoints.gemini }])
    assert.deepEqual(((yield* read(providerTarget.id)) as Provider).endpoints.gemini, undefined)

    // Sole endpoint removed, then undone: restores the host even though the provider currently has zero endpoints.
    const removedSole = yield* write(VENDOR.id, [{ path: "/endpoints/anthropic", from: updated.endpoints.anthropic }])
    assert.deepEqual(((yield* read(VENDOR.id)) as Provider).endpoints, {})
    yield* undoReceipt("config.undo", ctx, removedSole.receipt.id)
    assert.deepEqual(((yield* read(VENDOR.id)) as Provider).endpoints, { anthropic: updated.endpoints.anthropic })
    yield* undoReceipt("config.undo", ctx, removedGemini.receipt.id)
    assert.deepEqual(((yield* read(VENDOR.id)) as Provider).endpoints, updated.endpoints)

    // Multi-host provider: removing an endpoint on a second host and undoing it restores that host.
    const removedOther = yield* write(multi.id, [{ path: "/endpoints/gemini", from: multi.endpoints.gemini }])
    assert.deepEqual(((yield* read(multi.id)) as Provider).endpoints, {
      anthropic: multi.endpoints.anthropic,
    })
    yield* undoReceipt("config.undo", ctx, removedOther.receipt.id)
    assert.deepEqual(((yield* read(multi.id)) as Provider).endpoints, multi.endpoints)
  }),
)
