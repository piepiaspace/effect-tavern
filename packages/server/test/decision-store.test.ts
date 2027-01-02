// The decision settings as the library keeps them: over any run of writes, refusals and reopenings, the active model is
// one its provider lists, no provider names a key the vault does not hold, and the file answers what the page was told.
// And the one row of v52 becomes a provider with nothing lost.
import { it } from "@effect/vitest"
import { decisionUrl, DecisionProvider, type DecisionSettings } from "@effect-tavern/provider/src/decision.ts"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { Arbitrary, Effect, Schema } from "effect"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
import { InvalidRequest } from "../src/errors.ts"
import { library } from "../src/library.ts"
import { upgrade } from "../src/sqlite-schema.ts"

const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))
const providerId = (i: number) => ProviderId.make(`p${i}`)
const modelId = (i: number) => ModelId.make(`m${i}`)
const secretId = (i: number) => SecretId.make(`k${i}`)

// one struct, every kind equally likely: what an operation does not read it ignores
const Op = Schema.Struct({
  kind: Schema.Literals(["put", "put", "del", "activate", "activate", "clear", "addKey", "delKey", "reopen"]),
  provider: upTo(2),
  model: upTo(3),
  key: upTo(2),
  models: Schema.Array(upTo(3)).check(Schema.isMaxLength(3)),
  keyed: Schema.Boolean,
  enabled: Schema.Boolean,
})

const byId = ({ providers, active }: DecisionSettings) => ({
  providers: new Map(providers.map((p) => [p.id, p])),
  active,
})

it.effect.prop(
  "the active model is always one its provider lists, every key named is in the vault, and a reopened file agrees",
  { ops: Arbitrary.array(Arbitrary.schema(Op), { minLength: 10, maxLength: 50 }) },
  ({ ops }) =>
    Effect.sync(() => {
      const dir = mkdtempSync(join(tmpdir(), "tavern-decision-"))
      const file = join(dir, "t.db")
      let data = open(file)
      let lib = library({ data })
      // what the settings should hold
      const keys = new Set<SecretId>()
      const providers = new Map<ProviderId, DecisionProvider>()
      let active: DecisionSettings["active"] = null
      try {
        for (const op of ops) {
          const id = providerId(op.provider)
          const before = data.configVersion()
          let wrote = true
          switch (op.kind) {
            case "put": {
              const p: DecisionProvider = {
                id,
                name: `Provider ${op.provider}`,
                enabled: op.enabled,
                format: "systemone",
                models: op.models.map(modelId),
              }
              const secret = secretId(op.key)
              lib.decision.put(op.keyed ? { ...p, secret } : p)
              providers.set(id, op.keyed && keys.has(secret) ? { ...p, secret } : p)
              if (active?.provider === id && !p.models.includes(active.model)) active = null
              break
            }
            case "del":
              lib.decision.del(id)
              providers.delete(id)
              if (active?.provider === id) active = null
              break
            case "activate": {
              const target = { provider: id, model: modelId(op.model) }
              const p = providers.get(id)
              if (p?.enabled && p.models.includes(target.model)) {
                lib.decision.setActive(target)
                active = target
              } else {
                assert.throws(() => lib.decision.setActive(target), InvalidRequest)
                wrote = false
              }
              break
            }
            case "clear":
              lib.decision.setActive(null)
              active = null
              break
            case "addKey":
              data.secrets.put({ id: secretId(op.key), name: "K", type: "api_key", value: `value-${op.key}` })
              keys.add(secretId(op.key))
              break
            case "delKey": {
              const gone = secretId(op.key)
              lib.secrets.del(gone)
              keys.delete(gone)
              for (const [at, { secret, ...rest }] of providers) if (secret === gone) providers.set(at, rest)
              break
            }
            case "reopen":
              data.close()
              data = open(file)
              lib = library({ data })
              wrote = false
              break
          }
          if (op.kind !== "reopen")
            assert.equal(
              data.configVersion() > before,
              wrote,
              `${op.kind} ${wrote ? "advances" : "leaves"} the version`,
            )
          assert.deepEqual(byId(lib.decision.read()), { providers, active }, op.kind)
        }
      } finally {
        data.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }),
  { arbitrary: { runs: 60 } },
)

const around = Arbitrary.schema(Schema.Literals(["", " ", "\t", "\n ", "\u00a0", "\u3000"]))
const optional = <A>(value: Schema.Codec<A>) => Arbitrary.schema(Schema.Union([Schema.Undefined, value]))
const NAMES = {
  google: ["google", "Google Gemini Decisions"],
  openai: ["openai", "OpenAI Decisions"],
  typesafe: ["systemone", "System One (Clef / Jev)"],
} as const

it.prop(
  "v53 makes the one decision row a provider with its connection whole, active when it named a model",
  {
    driver: Arbitrary.schema(Schema.Literals(["google", "openai", "typesafe"])),
    enabled: Arbitrary.schema(Schema.Boolean),
    before: around,
    model: Arbitrary.schema(Schema.Literals(["", "jev-latest", "gpt-6-luna", "带 空格", "@cf/a'b\"c"])),
    after: around,
    url: optional(Schema.Literals(["", "https://relay.example/v1/", " https://a.example "])),
    // live: the vault holds it; gone: it was deleted while this row still named it
    secret: optional(Schema.Literals(["live", "gone"])),
    proxy: optional(Schema.Union([Schema.Literal(false), Schema.Literals(["system", "http://127.0.0.1:7890"])])),
    headers: optional(Schema.Record(Schema.String, Schema.String)),
  },
  ({ driver, enabled, before, model, after, ...connection }) => {
    const db = new Database(":memory:")
    try {
      upgrade(db, 0)
      db.exec(`drop table decision_provider; drop table decision_active;
        create table decision (id integer primary key check (id = 1), json text not null);
        insert into secret values ('live', 'K', '{}');
        pragma user_version = 52;`)
      const named = before + model + after
      const legacy = JSON.stringify({ enabled, driver, model: named, ...connection })
      db.query("insert into decision values (1, ?)").run(legacy)
      upgrade(db, 52)

      const [format, name] = NAMES[driver]
      const models = named.trim() ? [named.trim()] : []
      const { secret, ...kept } = connection
      const [row] = db.query("select id, name, json from decision_provider").values()
      const moved = { ...JSON.parse(String(row[2])), id: row[0], name: row[1] }
      assert.deepEqual(
        moved,
        JSON.parse(
          JSON.stringify({
            ...kept,
            ...(secret === "live" && { secret }),
            enabled,
            format,
            models,
            id: "decision-default",
            name,
          }),
        ),
      )
      assert.ok(Schema.is(DecisionProvider)(moved))
      assert.ok(decisionUrl(moved))
      assert.deepEqual(
        db.query("select provider, model from decision_active").values(),
        models.map((m) => ["decision-default", m]),
      )
      assert.deepEqual(db.query("select name from sqlite_master where name = 'decision'").values(), [])
    } finally {
      db.close()
    }
  },
)
