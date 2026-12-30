import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { ProductId } from "../src/ids.ts"
// Generic schema-driven MODEL=fake fallback (support/script.ts): readStage carries per-theater JSON schemas from
// structured `object()` calls, and defaultAnswer synthesizes a 1-row fallback strictly for uncanned enum-table
// schemas—with zero theater-name hardcoding.
import assert from "node:assert/strict"
import { fake, object, type FakeCall } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import type { Card } from "../src/card.ts"
import { makeSession, outcome } from "../src/session.ts"
import { starter as player } from "../support/rows.ts"
import { defaultAnswer, readStage, type StageDoc } from "../support/script.ts"
import { chat } from "./cards/index.ts"

// ───────── 1. Hand-built StageDoc & raw JSON Schema variants ─────────
test("Hand-built StageDoc & raw JSON Schema variants", () => {
  // Hand-built StageDoc without `schemas` stays valid and keeps missing theaters undefined.
  const legacyDoc: StageDoc = {
    phase: "record",
    input: "",
    subject: "scene",
    asked: ["notes", "custom_cg"],
    tools: [],
    targets: [],
  }
  assert.deepEqual(JSON.parse(defaultAnswer(legacyDoc, { notes: "kept" }).text), { notes: "kept" })

  // Direct JSON Schema literal forms: `{ const }`, `{ enum: ["solo"] }`, `{ anyOf: [{ const }, ...] }`, `minimum > 1`,
  // `maxItems: 0`, and non-enum shapes left as `undefined`.
  const schemaDoc: StageDoc = {
    ...legacyDoc,
    asked: [
      "const_tbl",
      "single_enum",
      "union_const",
      "zero_cap",
      "plain_tbl",
      "plain_text",
      "plain_list",
      "plain_rec",
    ],
    schemas: {
      const_tbl: {
        type: "array",
        items: {
          type: "object",
          properties: {
            afterParagraph: { type: "integer", minimum: 3 },
            weight: { type: "number", minimum: 2.5 },
            caption: { type: "string" },
            pinned: { type: "boolean" },
            id: { const: "solo_const" },
          },
        },
      },
      single_enum: {
        type: "array",
        maxItems: 1,
        items: {
          type: "object",
          properties: {
            id: { enum: ["solo_enum"] },
          },
        },
      },
      union_const: {
        type: "array",
        items: {
          type: "object",
          properties: {
            step: { type: "integer" },
            id: { anyOf: [{ const: "alpha" }, { const: "beta" }] },
          },
        },
      },
      zero_cap: {
        type: "array",
        maxItems: 0,
        items: {
          type: "object",
          properties: {
            id: { type: "string", enum: ["a", "b"] },
          },
        },
      },
      plain_tbl: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            line: { type: "integer" },
          },
        },
      },
      plain_text: { type: "string" },
      plain_list: { type: "array", items: { type: "string" } },
      plain_rec: { type: "object", properties: { k: { type: "string" } } },
    },
  }
  assert.deepEqual(JSON.parse(defaultAnswer(schemaDoc).text), {
    const_tbl: [{ afterParagraph: 3, weight: 2.5, caption: "", pinned: false, id: "solo_const" }],
    single_enum: [{ id: "solo_enum" }],
    union_const: [{ step: 1, id: "alpha" }],
    zero_cap: [],
  })

  // Explicit canned `[]` (and explicit custom rows) always win over fallback via Object.hasOwn.
  assert.deepEqual(
    JSON.parse(
      defaultAnswer(schemaDoc, {
        const_tbl: [],
        single_enum: [{ id: "override" }],
      }).text,
    ),
    {
      const_tbl: [],
      single_enum: [{ id: "override" }],
      union_const: [{ step: 1, id: "alpha" }],
      zero_cap: [],
    },
  )
})

// ───────── 2. Direct Effect Schema calls: object() (theater) ─────────
test("Direct Effect Schema calls: object() (theater)", async () => {
  let canned: Record<string, unknown> = {}
  const M = fake((o: FakeCall) => defaultAnswer(readStage(o), canned))

  const theaterSchema = Schema.Struct({
    custom_cg: Schema.Array(
      Schema.Struct({
        afterParagraph: Schema.Int,
        ratio: Schema.Number,
        caption: Schema.String,
        featured: Schema.Boolean,
        id: Schema.Literals(["rain_lantern", "misty_pier"]),
      }),
    ),
    custom_score: Schema.Array(Schema.Struct({ id: Schema.Literals(["night_rain"]) })).check(Schema.isMaxLength(1)),
    muted_table: Schema.Array(Schema.Struct({ id: Schema.Literals(["a", "b"]) })).check(Schema.isMaxLength(0)),
  })
  const objOut = await Effect.runPromise(
    object(M, theaterSchema, [{ role: "user", content: "<scene>\nProse.\n</scene>" }], { name: "record" }),
  )
  assert.deepEqual(objOut.value, {
    custom_cg: [{ afterParagraph: 1, ratio: 1, caption: "", featured: false, id: "rain_lantern" }],
    custom_score: [{ id: "night_rain" }],
    muted_table: [],
  })

  // Ensure a table of `Schema.Number` + `Schema.String` (no enum column) is NOT misclassified as an enum table
  // despite Effect encoding non-finite numbers (`Infinity`, `-Infinity`, `NaN`) in an `anyOf` branch.
  const nonEnumNumberTable = Schema.Struct({
    metrics: Schema.Array(Schema.Struct({ score: Schema.Number, label: Schema.String })),
  })
  await assert.rejects(
    Effect.runPromise(
      object(M, nonEnumNumberTable, [{ role: "user", content: "<scene>\nProse.\n</scene>" }], { name: "record" }),
    ),
  )

  // Explicit `canned: { custom_cg: [] }` preserves empty array on `object()` too
  canned = { custom_cg: [] }
  const emptyCannedOut = await Effect.runPromise(
    object(M, theaterSchema, [{ role: "user", content: "<scene>\nProse.\n</scene>" }], { name: "record" }),
  )
  assert.deepEqual(emptyCannedOut.value.custom_cg, [])
  assert.deepEqual(emptyCannedOut.value.custom_score, [{ id: "night_rain" }])
})

// ───────── 3. Full makeSession + dev.ts shared defaultAnswer pattern (auto theater, demand, maxItems: 0) ─────────
test("Full makeSession + dev.ts shared defaultAnswer pattern (auto theater, demand, maxItems: 0)", async () => {
  const card: Card = {
    ...chat,
    fiction: [],
    state: {
      schema: {
        type: "object",
        properties: { weather: { type: "string", enum: ["clear", "rain"], "x-start": true } },
        required: ["weather"],
      },
      initial: { weather: "clear" },
    },
    catalogs: [
      {
        id: "scenes_cat",
        baseUrl: "https://media.tavern.example/ferry/scenes",
        items: [
          { id: "rain_lantern", when: { path: "weather", is: "rain" }, variants: ["rain-1.webp"] },
          { id: "misty_pier", variants: ["pier-1.webp"] },
        ],
      },
      {
        id: "bgm_cat",
        baseUrl: "https://media.tavern.example/ferry/bgm",
        items: [
          { id: "clear_water", when: { path: "weather", is: "clear" }, variants: ["clear-1.mp3"] },
          { id: "night_rain", when: { path: "weather", is: "rain" }, variants: ["rain-1.mp3"] },
        ],
      },
    ],
    theaters: [
      {
        id: ProductId.make("custom_cg"),
        text: "Scene illustrations",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            properties: {
              afterParagraph: { type: "integer" },
              id: { type: "string", "x-catalog": "scenes_cat" },
            },
            required: ["afterParagraph", "id"],
          },
        },
      },
      {
        id: ProductId.make("custom_score"),
        text: "Scene BGM",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 1,
          items: {
            type: "object",
            properties: { id: { type: "string", "x-catalog": "bgm_cat" } },
            required: ["id"],
          },
        },
      },
      {
        id: ProductId.make("custom_demand_cg"),
        trigger: "demand",
        text: "On-demand illustration",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            properties: {
              afterParagraph: { type: "integer" },
              id: { type: "string", "x-catalog": "scenes_cat" },
            },
            required: ["afterParagraph", "id"],
          },
        },
      },
      {
        id: ProductId.make("custom_zero_cap"),
        text: "Zero-cap enum table",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 0,
          items: {
            type: "object",
            properties: { id: { type: "string", "x-catalog": "bgm_cat" } },
            required: ["id"],
          },
        },
      },
    ],
  }

  // Exact `packages/server/src/dev.ts` record pattern: `canned` supplies only `options`,
  // nothing about the card's custom theater IDs (`custom_cg`, `custom_score`, `custom_demand_cg`).
  let extraCanned: Record<string, unknown> = {}
  const devStyleModel = fake((o) => {
    const doc = readStage(o)
    if (doc.phase === "narrate") return { text: "第一段江雾。\n\n第二段橹声。" }
    if (doc.phase === "record") {
      return defaultAnswer(doc, {
        options: ["登船", "留岸", "借伞", "问路"],
        ...extraCanned,
      })
    }
    return defaultAnswer(doc)
  })

  const S = makeSession({ card, rows: () => player, model: () => devStyleModel })

  // Sunny branch (`weather = "clear"`): `scenes_cat` resolves to single survivor `["misty_pier"]` and `bgm_cat` to `["clear_water"]`.
  const sunnyRoot = laid(S, { text: "晴岸待渡。" }).node!
  const tSunny = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: sunnyRoot.id, input: { text: "上船" } })),
  )
  assert.equal(tSunny.stages?.record?.status, "committed")
  assert.deepEqual(tSunny.theaters.custom_cg, [{ afterParagraph: 1, id: "misty_pier" }])
  assert.deepEqual(tSunny.theaters.custom_score, [{ id: "clear_water" }])
  assert.deepEqual(tSunny.theaters.custom_zero_cap, [])
  assert.deepEqual(tSunny.theaters.options, ["登船", "留岸", "借伞", "问路"])
  assert.equal(tSunny.theaters.custom_demand_cg, undefined)

  // Demanding `custom_demand_cg` on the sunny node goes through `theater` (`object`) and picks `misty_pier`.
  const demandedSunny = await Effect.runPromise(
    outcome(
      S.perform({ kind: "runStage", node: tSunny.id, stage: "theater", product: ProductId.make("custom_demand_cg") }),
    ),
  )
  assert.deepEqual(demandedSunny.theaters.custom_demand_cg, [{ afterParagraph: 1, id: "misty_pier" }])

  // Rain branch (`weather = "rain"`): `scenes_cat` resolves to `["rain_lantern", "misty_pier"]` (picks first: `rain_lantern`)
  // and `bgm_cat` resolves to single survivor `["night_rain"]`.
  const rainRoot = laid(S, {
    text: "江雨欲来。",
    patches: [{ op: "replace", path: "/weather", value: "rain" }],
  }).node!
  const tRain = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: rainRoot.id, input: { text: "听雨" } })),
  )
  assert.equal(tRain.stages?.record?.status, "committed")
  assert.deepEqual(tRain.theaters.custom_cg, [{ afterParagraph: 1, id: "rain_lantern" }])
  assert.deepEqual(tRain.theaters.custom_score, [{ id: "night_rain" }])

  const demandedRain = await Effect.runPromise(
    outcome(
      S.perform({ kind: "runStage", node: tRain.id, stage: "theater", product: ProductId.make("custom_demand_cg") }),
    ),
  )
  assert.deepEqual(demandedRain.theaters.custom_demand_cg, [{ afterParagraph: 1, id: "rain_lantern" }])

  // Scenario override with explicit empty arrays `[]` is preserved across both auto and demand theaters.
  extraCanned = { custom_cg: [], custom_score: [], custom_demand_cg: [] }
  const tQuiet = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: rainRoot.id, input: { text: "静坐" } })),
  )
  assert.deepEqual(tQuiet.theaters.custom_cg, [])
  assert.deepEqual(tQuiet.theaters.custom_score, [])
  const demandedQuiet = await Effect.runPromise(
    outcome(
      S.perform({ kind: "runStage", node: tQuiet.id, stage: "theater", product: ProductId.make("custom_demand_cg") }),
    ),
  )
  assert.deepEqual(demandedQuiet.theaters.custom_demand_cg, [])
})
