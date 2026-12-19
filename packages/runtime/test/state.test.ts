import { committed, laid } from "../support/perform.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { prepareSandbox } from "../src/sandbox/index.ts"
import {
  applyPatch,
  compileJsonSchema,
  compileState,
  getAtPointer,
  mergeDraft,
  partialJsonSchema,
  recordOutputSchema,
  type StateSpec,
} from "../src/state.ts"
import {
  checkCardLogicEffect,
  checkCondAgainstState,
  checkPatchAgainstState,
  compileCardLogic,
} from "../src/state-check.ts"
import { expandState, holds } from "../src/cond.ts"
import { CardId, ProductId } from "../src/ids.ts"
import { catalogOfTheater, compileTheaterSchema, type Catalog, type Theater } from "../src/theater.ts"
import { Schema } from "effect"
import { fake } from "@effect-tavern/provider"
import type { Card } from "../src/card.ts"
import { validateCard } from "../src/author.ts"
import { makeSession, outcome } from "../src/session.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const require = createRequire(import.meta.url)
const wasmBytes = new Uint8Array(readFileSync(require.resolve("quickjs-wasi/quickjs.wasm")))

const rpgSpec: StateSpec = {
  schema: {
    type: "object",
    required: ["day", "weather", "boat", "secret", "trust"],
    properties: {
      day: {
        type: "integer",
        minimum: 1,
        maximum: 75,
        "x-label": "天数",
        "x-group": "时间",
        "x-prompt": "每过一整天 +1",
        "x-bands": [
          { id: "early", min: 1, label: "前期" },
          { id: "mid", min: 28, label: "中期" },
          { id: "late", min: 60, label: "终局" },
        ],
      },
      weather: {
        type: "string",
        enum: ["晴", "雨"],
        "x-label": "天气",
        "x-group": "江面",
        "x-start": true,
      },
      boat: {
        type: "object",
        "x-group": "江面",
        required: ["aboard", "moor"],
        properties: {
          aboard: { type: "boolean", "x-prompt": "渡客是否登船" },
          moor: { type: "string", enum: ["岸边", "江心", "对岸"] },
        },
      },
      secret: {
        type: "integer",
        minimum: 0,
        maximum: 100,
        "x-hidden": true,
      },
      trust: {
        type: "object",
        additionalProperties: {
          type: "integer",
          minimum: 0,
          maximum: 100,
        },
      },
      events: {
        type: "array",
        items: { type: "string" },
        "x-fold": "append",
      },
    },
  },
  initial: {
    day: 1,
    weather: "晴",
    boat: { aboard: false, moor: "岸边" },
    secret: 0,
    trust: { 李母: 20, 沈寄舟: 10 },
    events: [],
  },
}

describe("state (Effect JsonSchema + SchemaRepresentation + JsonPatch + Arbitrary)", () => {
  it("compiles Draft 2020-12 schema, preserves x-* annotations, resolves pointers, and strips x-hidden", () => {
    const compiled = compileState(rpgSpec)
    assert.equal(compiled.isEmpty, false)
    assert.equal(compiled.isComplex, true)
    assert.deepEqual(compiled.initial, rpgSpec.initial)

    // Pointer resolution (canonical & dot-path sugar)
    const dayNode = compiled.resolvePointer("/day")
    assert.isDefined(dayNode)
    assert.equal(dayNode?.kind, "integer")
    assert.equal(dayNode?.min, 1)
    assert.equal(dayNode?.max, 75)
    assert.equal(dayNode?.annotations.label, "天数")
    assert.equal(dayNode?.annotations.group, "时间")
    assert.equal(dayNode?.annotations.prompt, "每过一整天 +1")

    const aboardNode = compiled.resolvePointer("/boat/aboard")
    assert.equal(aboardNode?.kind, "boolean")
    assert.equal(compiled.resolvePointer("boat.aboard")?.pointer, "/boat/aboard")
    assert.isTrue(compiled.resolvePointer("/secret")?.annotations.hidden)

    // Dynamic dictionary (additionalProperties)
    const dynamicTrust = compiled.resolvePointer("/trust/李母")
    assert.equal(dynamicTrust?.kind, "integer")
    assert.equal(dynamicTrust?.min, 0)
    assert.equal(dynamicTrust?.max, 100)

    // Unknown path returns undefined
    assert.isUndefined(compiled.resolvePointer("/boat/nonexistent"))

    // Bands
    assert.equal(compiled.bandOf("/day", 1)?.id, "early")
    assert.equal(compiled.bandOf("/day", 28)?.id, "mid")
    assert.equal(compiled.bandOf("/day", 70)?.id, "late")

    // Visible state strips x-hidden (including inside arrays and nullable unions)
    const vis = compiled.visibleState(compiled.initial) as Record<string, unknown>
    assert.isFalse("secret" in vis)
    assert.equal(vis.day, 1)

    const nestedHidden = compileState({
      schema: {
        type: "object",
        properties: {
          cast: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                plot: { type: "string", "x-hidden": true },
              },
              required: ["name", "plot"],
            },
          },
          target: {
            anyOf: [
              {
                type: "object",
                properties: {
                  title: { type: "string" },
                  spoiler: { type: "string", "x-hidden": true },
                },
                required: ["title", "spoiler"],
              },
              { type: "null" },
            ],
          },
        },
        required: ["cast", "target"],
      },
      initial: {
        cast: [{ name: "林渡", plot: "暗线" }],
        target: { title: "旧楼", spoiler: "真相" },
      },
    })
    assert.deepEqual(nestedHidden.visibleState(nestedHidden.initial), {
      cast: [{ name: "林渡" }],
      target: { title: "旧楼" },
    })

    const hiddenParent = compileState({
      schema: {
        type: "object",
        properties: {
          private: {
            type: "object",
            "x-hidden": true,
            properties: { note: { type: "string" } },
          },
        },
      },
      initial: { private: { note: "secret" } },
    })
    assert.isTrue(hiddenParent.resolvePointer("/private/note")?.annotations.hidden)

    const unionHidden = compileState({
      schema: {
        anyOf: [
          {
            type: "object",
            properties: { kind: { const: "public" }, value: { type: "string" } },
            required: ["kind", "value"],
          },
          {
            type: "object",
            properties: {
              kind: { const: "private" },
              value: { type: "string", "x-hidden": true },
            },
            required: ["kind", "value"],
          },
        ],
      },
      initial: { kind: "private", value: "secret" },
    })
    assert.deepEqual(unionHidden.visibleState(unionHidden.initial), { kind: "private" })

    // TypeScript signature includes @x-prompt and nested structure
    assert.include(compiled.tsSignature, "type State =")
    assert.include(compiled.tsSignature, "@x-prompt 每过一整天 +1")
    assert.include(compiled.tsSignature, "aboard: boolean;")
    assert.include(compiled.tsSignature, "[key: string]: number;")
  })

  it("includes fold and catalog annotations in the Code Mode state contract", () => {
    const compiled = compileState({
      schema: {
        type: "object",
        properties: {
          log: {
            type: "array",
            items: { type: "string" },
            "x-fold": "append",
          },
          face: { type: "string", "x-catalog": "faces" },
        },
      },
      initial: { log: ["start"], face: "ri" },
    })

    assert.include(compiled.tsSignature, "log?: string[]; // @x-fold append")
    assert.include(compiled.tsSignature, "face?: string; // @x-catalog faces")
  })

  it("bakes deterministic RFC 6902 JsonPatch, rejects excess properties, and supports player setAtPointer", () => {
    const compiled = compileState(rpgSpec)
    const base = compiled.initial
    const draft = mergeDraft(
      base,
      {
        day: 29,
        boat: { aboard: true },
        trust: { 李母: 55 },
        events: ["M604_旧楼窗台"],
      },
      compiled,
    )
    const patch = compiled.bakePatch(base, draft)
    assert.isTrue(patch.length > 0)
    const applied = applyPatch(base, patch)
    assert.equal(getAtPointer(applied, "/day"), 29)
    assert.equal(getAtPointer(applied, "/boat/aboard"), true)
    assert.equal(getAtPointer(applied, "/boat/moor"), "岸边")
    assert.equal(getAtPointer(applied, "/trust/李母"), 55)
    assert.equal(getAtPointer(applied, "/trust/沈寄舟"), 10)
    assert.deepEqual(getAtPointer(applied, "/events"), ["M604_旧楼窗台"])

    // x-fold: "append" appends new items onto existing array instead of overwriting
    const nextDraft = mergeDraft(applied, { events: ["M605_夜渡"] }, compiled)
    assert.deepEqual(getAtPointer(nextDraft, "/events"), ["M604_旧楼窗台", "M605_夜渡"])
    const appendPatch = compiled.bakePatch(applied, nextDraft)
    assert.deepEqual(appendPatch, [{ op: "add", path: "/events/1", value: "M605_夜渡" }])

    // resolvePointer memoizes ResolvedNode by normalized pointer
    assert.strictEqual(compiled.resolvePointer("/day"), compiled.resolvePointer("day"))

    // Excess property rejected
    assert.throws(() => compiled.validate({ ...(base as Record<string, unknown>), rogue: 123 }))

    // Player setAtPointer validates leaf type and produces minimal RFC 6902 patch
    const adjust = compiled.setAtPointer(applied, "/weather", "雨")
    assert.deepEqual(adjust, [{ op: "replace", path: "/weather", value: "雨" }])
    assert.equal(getAtPointer(applyPatch(applied, adjust), "/weather"), "雨")
    assert.throws(() => compiled.setAtPointer(applied, "/weather", "台风"))
    assert.throws(() => compiled.setAtPointer(applied, "/day", 999))
  })

  it("validates nullable leaf values when setting state pointers", () => {
    const compiled = compileState({
      schema: {
        type: "object",
        properties: { note: { type: ["string", "null"] } },
        required: ["note"],
      },
      initial: { note: "kept" },
    })
    assert.deepEqual(compiled.setAtPointer(compiled.initial, "/note", null), [
      { op: "replace", path: "/note", value: null },
    ])
  })

  it("closes composed declared objects while retaining open dictionaries", () => {
    const codec = compileJsonSchema({
      $defs: { Base: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
      allOf: [{ $ref: "#/$defs/Base" }],
    }) as Schema.Codec<unknown>
    assert.deepEqual(Schema.decodeUnknownSync(codec)({ name: "Mira" }), { name: "Mira" })
    assert.deepEqual(Schema.decodeUnknownSync(codec)({ name: "Mira", extra: true }), { name: "Mira" })
    assert.throws(() => Schema.decodeUnknownSync(codec)({ extra: true }))

    const dictionary = compileJsonSchema({ type: "object" }) as Schema.Codec<unknown>
    assert.deepEqual(Schema.decodeUnknownSync(dictionary)({ extra: true }), { extra: true })
  })

  it("keeps array item requirements while allowing sparse object drafts", () => {
    const partial = partialJsonSchema({
      $defs: { Entry: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      type: "object",
      properties: {
        entry: { $ref: "#/$defs/Entry" },
        entries: { type: "array", items: { $ref: "#/$defs/Entry" } },
      },
    })
    const decode = Schema.decodeUnknownSync(compileJsonSchema(partial) as Schema.Codec<unknown>)
    assert.deepEqual(decode({ entry: {}, entries: [{ id: "full" }] }), { entry: {}, entries: [{ id: "full" }] })
    assert.throws(() => decode({ entries: [{}] }))
  })

  it.effect("runs Tier 2 card.logic in QuickJS WASM and verifies properties via Effect Arbitrary", () =>
    Effect.gen(function* () {
      const sandbox = yield* Effect.promise(() => prepareSandbox(wasmBytes))
      const compiled = compileState(rpgSpec)

      // Valid, deterministic, idempotent logic
      const goodLogic = compileCardLogic(
        `
        export function normalize(next: any, _prev: any) {
          const out = structuredClone(next);
          if (out.day < 1) out.day = 1;
          if (out.day > 75) out.day = 75;
          for (const k of Object.keys(out.trust)) {
            out.trust[k] = Math.max(0, Math.min(100, Math.round(out.trust[k])));
          }
          return out;
        }
        export function derive(state: any) {
          return {
            phase: state.day >= 60 ? "endgame" : state.day >= 28 ? "midgame" : "early",
            canFinish: state.day >= 60 && state.boat.aboard,
          };
        }
      `,
        sandbox.preparePure,
      )

      const goodReport = yield* checkCardLogicEffect(compiled, goodLogic, { count: 8, seed: 7 })
      assert.equal(goodReport.samples, 9)
      assert.deepEqual(goodReport.issues, [])

      // Verify derive output directly
      const derived = goodLogic.derive(compiled.initial)
      assert.deepEqual(derived, { phase: "early", canFinish: false })

      // Bad logic: breaks schema bounds -> caught by Arbitrary property check!
      const badLogic = compileCardLogic(
        `
        export function normalize(next: any) {
          return { ...next, day: 999 };
        }
      `,
        sandbox.preparePure,
      )
      const badReport = yield* checkCardLogicEffect(compiled, badLogic, { count: 4, seed: 7 })
      assert.isTrue(badReport.issues.length > 0)
      assert.equal(badReport.issues[0]?.kind, "schema")
    }),
  )

  it("evaluates Cond with JSON Pointers, expands state holes, and compiles Theater & recordOutputSchema with live catalogs", () => {
    const compiled = compileState(rpgSpec)
    const ctx = {
      state: compiled.initial,
      derived: { phase: "early" },
      lore: { baishadu: { floor: 2 } },
      meta: { "/day": { band: "early" } },
    }
    assert.isTrue(holds({ path: "/day", op: "gte", value: 1 }, ctx))
    assert.isTrue(holds({ path: "/boat/aboard", is: false }, ctx))
    assert.isTrue(holds({ path: "boat.moor", is: "岸边" }, ctx))
    assert.isTrue(holds({ path: "/derived/phase", is: "early" }, ctx))
    assert.isTrue(holds({ path: "/lore/baishadu/floor", op: "gte", value: 2 }, ctx))
    assert.isTrue(holds({ path: "/day", band: "early" }, ctx))
    assert.isTrue(holds({ path: "/state/day", band: "early" }, ctx))
    assert.equal(expandState("Day {{/day}} ({{/boat/moor}} / {{derived.phase}})", ctx), "Day 1 (岸边 / early)")

    // Single-step record output schema accepts sparse partial state + events
    const recSchema = recordOutputSchema(compiled) as Schema.Codec<unknown>
    const decoded = Schema.decodeUnknownSync(recSchema)({
      state: { day: 2, boat: { aboard: true } },
      events: ["boarded"],
    })
    assert.deepEqual(decoded, { state: { day: 2, boat: { aboard: true } }, events: ["boarded"] })

    // Theater with x-catalog dynamically filters open items
    const catalogs: Catalog[] = [
      {
        id: "crossings",
        kind: "image",
        items: [{ id: "calm_pier" }, { id: "storm_crossing", when: { path: "/weather", is: "雨" } }],
      },
    ]
    const cg: Theater = {
      id: ProductId.make("ferry_cg"),
      text: "Pick illustration",
      schema: {
        type: "array",
        maxItems: 2,
        items: {
          type: "object",
          required: ["afterParagraph", "id"],
          properties: {
            afterParagraph: { type: "integer", minimum: 1 },
            id: { type: "string", "x-catalog": "crossings" },
          },
        },
      },
    }
    assert.equal(catalogOfTheater(cg), "crossings")
    const sunnyCodec = compileTheaterSchema(cg, catalogs, ctx) as Schema.Codec<unknown>
    assert.isDefined(sunnyCodec)
    assert.deepEqual(Schema.decodeUnknownSync(sunnyCodec)([{ afterParagraph: 1, id: "calm_pier" }]), [
      { afterParagraph: 1, id: "calm_pier" },
    ])
    // storm_crossing is closed when weather is 晴
    assert.throws(() => Schema.decodeUnknownSync(sunnyCodec)([{ afterParagraph: 1, id: "storm_crossing" }]))

    // When all catalog items are closed, compileTheaterSchema returns undefined (skipping the model call)
    const closedCatalogs: Catalog[] = [
      { id: "crossings", kind: "image", items: [{ id: "storm_crossing", when: { path: "/weather", is: "雨" } }] },
    ]
    assert.isUndefined(compileTheaterSchema(cg, closedCatalogs, ctx))

    // partialJsonSchema preserves required inside array items
    const itemSpec: StateSpec = {
      schema: {
        type: "object",
        required: ["log"],
        properties: {
          log: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "text"],
              properties: { id: { type: "string" }, text: { type: "string" } },
            },
          },
        },
      },
      initial: { log: [] },
    }
    const itemRec = recordOutputSchema(compileState(itemSpec)) as Schema.Codec<unknown>
    assert.deepEqual(Schema.decodeUnknownSync(itemRec)({ state: { log: [{ id: "1", text: "ok" }] } }), {
      state: { log: [{ id: "1", text: "ok" }] },
    })
    assert.throws(() => Schema.decodeUnknownSync(itemRec)({ state: { log: [{ id: "1" }] } }))

    // Escaped ~1 / ~0 tokens survive Cond lookup
    assert.isTrue(holds({ path: "/derived/a~1b", is: 7 }, { derived: { "a/b": 7 } }))
  })

  it("statically catches bad JSON Pointers, type mismatches, unknown bands, and invalid greeting patches", () => {
    const compiled = compileState(rpgSpec)

    // Valid Conds pass cleanly
    assert.deepEqual(
      checkCondAgainstState(
        {
          all: [
            { path: "/day", op: "gte", value: 28 },
            { path: "/day", band: "mid" },
            { path: "/weather", is: "雨" },
            { path: "/boat/aboard", is: true },
            { path: "/derived/phase", is: "midgame" },
          ],
        },
        compiled,
        "fiction.mid.when",
        { derivedKeys: new Set(["phase", "canFinish"]) },
      ),
      [],
    )

    // Unknown pointer
    const unknownPath = checkCondAgainstState({ path: "/boat/ghost", is: true }, compiled, "fiction.bad.when")
    assert.equal(unknownPath[0]?.rule, "state-path")

    // Numeric op on non-number
    const badOp = checkCondAgainstState({ path: "/weather", op: "gte", value: 2 }, compiled, "fiction.bad.when")
    assert.equal(badOp[0]?.rule, "state-type")

    // Invalid enum value
    const badEnum = checkCondAgainstState({ path: "/weather", is: "雪" }, compiled, "fiction.bad.when")
    assert.equal(badEnum[0]?.rule, "state-type")

    // Unknown band
    const badBand = checkCondAgainstState({ path: "/day", band: "epilogue" }, compiled, "fiction.bad.when")
    assert.equal(badBand[0]?.rule, "state-band")

    // Valid vs invalid greeting patches
    assert.deepEqual(
      checkPatchAgainstState([{ op: "replace", path: "/weather", value: "雨" }], compiled, "greetings[1].patches"),
      [],
    )
    const badPatch = checkPatchAgainstState(
      [{ op: "replace", path: "/day", value: 999 }],
      compiled,
      "greetings[1].patches",
    )
    assert.equal(badPatch[0]?.rule, "state-type")

    // Empty-state card rejects invalid state.* conditions in ViewSpec.when, and STATE_HOLE catches unknown pointers
    const emptyWithBadView = validateCard({
      id: "empty-view",
      fiction: [{ id: "s", text: "Ghost {{state.ghost}}." }],
      greetings: [],
      lore: [],
      guard: [],
      views: [{ id: "hud", when: { path: "nonexistent", is: true }, html: "<span></span>" }],
    })
    assert.isTrue(
      emptyWithBadView.diagnostics.some(
        (d) => d.rule === "state-path" && d.path === "views.hud.when" && d.message.includes("nonexistent"),
      ),
    )
    assert.isTrue(emptyWithBadView.diagnostics.some((d) => d.rule === "state-path" && d.message.includes("ghost")))
  })

  it("runs a multi-turn RPG session with card.logic normalize + derive to its over ending", async () => {
    const rpgCard: Card = {
      id: CardId.make("rpg-contract"),
      title: "渡江期限",
      fiction: [{ id: "base", text: "渡口风急。" }],
      greetings: [{ text: "第一日清晨。" }],
      lore: [],
      guard: [],
      state: {
        ...rpgSpec,
        schema: {
          ...rpgSpec.schema,
          properties: {
            ...(rpgSpec.schema.properties as Record<string, unknown>),
            day: {
              ...(rpgSpec.schema.properties as Record<string, Record<string, unknown>>).day,
              "x-prompt": "记录 {{user}} 的日程。\n每轮推进日期。",
            },
          },
        },
      },
      logic: [
        "export function normalize(next, prev) {",
        "  if (next.day <= prev.day && prev.day < 75) next.day = prev.day + 1;",
        "  return next;",
        "}",
        "export function derive(state) {",
        "  return { phase: state.day >= 60 ? 'endgame' : 'midgame', canFinish: state.day >= 75 };",
        "}",
      ].join("\n"),
      over: { path: "derived.canFinish", is: true },
    }

    // validateCard runs card.logic via bunPreparePure and validates derived keys
    const checked = validateCard(rpgCard, { preparePure: bunPreparePure })
    assert.deepEqual(
      checked.diagnostics.filter((d) => d.level === "error"),
      [],
    )

    let recordSchemaSeen = ""
    let turnIndex = 0
    const drafts = [
      { state: { day: 1, boat: { aboard: true } }, events: ["登船"] }, // day <= prev.day -> normalize bumps to 2
      { state: { day: 75, boat: { moor: "对岸" } }, events: ["抵岸"] }, // triggers derived.canFinish -> over
    ]
    const session = makeSession({
      card: rpgCard,
      rows: () => ({ persona: { name: "林渡", text: "" } }),
      preparePure: bunPreparePure,
      model: () =>
        fake((o) => {
          const doc = readStage(o)
          if (doc.phase === "record") {
            recordSchemaSeen = o.prompt.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
            return defaultAnswer(doc, drafts[turnIndex++])
          }
          return defaultAnswer(doc)
        }),
    })

    const g = laid(session, rpgCard.greetings[0])
    const t1 = await Effect.runPromise(
      outcome(session.perform({ kind: "advance", parent: g.head, input: { text: "上船" } })),
    )
    // x-prompt expanded {{user}} and flattened the newline inside the single-line TS comment
    assert.isTrue(recordSchemaSeen.includes("@x-prompt 记录 林渡 的日程。 每轮推进日期。"))
    assert.equal(getAtPointer(session.context(t1.id).state, "/day"), 2)
    assert.equal((session.context(t1.id).derived as Record<string, unknown>).phase, "midgame")
    assert.deepEqual([t1.proseStatus, t1.over], ["generated", undefined])

    // setField refuses removing a required property
    assert.throws(
      () => committed(session.perform({ kind: "setField", node: t1.id, patches: [{ op: "remove", path: "/day" }] })),
      /required/,
    )

    const t2 = await Effect.runPromise(
      outcome(session.perform({ kind: "advance", parent: t1.id, input: { text: "到对岸" } })),
    )
    assert.equal(getAtPointer(session.context(t2.id).state, "/day"), 75)
    assert.equal((session.context(t2.id).derived as Record<string, unknown>).canFinish, true)
    assert.equal(t2.over, "rule")
    const afterOver = await Effect.runPromiseExit(
      outcome(session.perform({ kind: "advance", parent: t2.id, input: { text: "继续" } })),
    )
    assert.equal(afterOver._tag, "Failure")
  })

  it("isComplex classifies shallow scalar groupings as simple and unions/deep nesting/arrays/dynamic dicts as complex", () => {
    // ferry-like shallow static scalar grouping stays simple (calls.obj)
    const ferryLike = compileState({
      schema: {
        type: "object",
        properties: {
          tide: { type: "integer", minimum: 0, maximum: 2 },
          weather: { type: "string", enum: ["晴", "雨"] },
          boat: {
            type: "object",
            properties: { aboard: { type: "boolean" }, moor: { type: "string" } },
            required: ["aboard", "moor"],
            additionalProperties: false,
          },
        },
        required: ["tide", "weather", "boat"],
        additionalProperties: false,
      },
      initial: { tide: 0, weather: "晴", boat: { aboard: false, moor: "北岸" } },
    })
    assert.equal(ferryLike.isComplex, false)

    // 2+ levels of nested objects below root -> complex
    const deepNested = compileState({
      schema: {
        type: "object",
        properties: {
          a: {
            type: "object",
            properties: {
              b: {
                type: "object",
                properties: { c: { type: "integer" } },
                required: ["c"],
                additionalProperties: false,
              },
            },
            required: ["b"],
            additionalProperties: false,
          },
        },
        required: ["a"],
        additionalProperties: false,
      },
      initial: { a: { b: { c: 1 } } },
    })
    assert.equal(deepNested.isComplex, true)

    // Top-level anyOf (structural union of objects) -> complex
    const topUnion = compileState({
      schema: {
        anyOf: [
          { type: "object", properties: { mode: { const: "a" }, x: { type: "integer" } }, required: ["mode", "x"] },
          { type: "object", properties: { mode: { const: "b" }, y: { type: "string" } }, required: ["mode", "y"] },
        ],
      },
      initial: { mode: "a", x: 1 },
    })
    assert.equal(topUnion.isComplex, true)
  })
})
