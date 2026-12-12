import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { requireAllProperties, stripSyntheticNulls } from "../src/compat-schema.ts"

describe("compat-schema (openai-compatible strict optional normalization)", () => {
  const RecordLike = Schema.Struct({
    state: Schema.optionalKey(
      Schema.Struct({
        好感度: Schema.optionalKey(Schema.Int),
        note: Schema.optionalKey(Schema.NullOr(Schema.String)),
        church: Schema.optionalKey(
          Schema.Struct({
            place: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    ),
    events: Schema.optionalKey(Schema.Array(Schema.String)),
  })

  it("marks every object property required and wraps optional non-nullable fields as nullable", () => {
    const raw = Schema.toStandardJSONSchemaV1(RecordLike)["~standard"].jsonSchema.input({
      target: "draft-07",
    })
    const strict = requireAllProperties(raw)
    assert.deepEqual(strict.required, ["state", "events"])
    const stateProp = (strict.properties as Record<string, Record<string, unknown>>).state
    assert.isTrue(Array.isArray(stateProp.anyOf))
    const innerState = (stateProp.anyOf as Record<string, unknown>[])[0]
    assert.deepEqual(innerState.required, ["好感度", "note", "church"])
    // Optional + already-nullable `note` is wrapped as `{ value: T | null } | null` so omitted (`null`) and
    // explicit `{ value: null }` stay distinguishable on the wire.
    const noteProp = (innerState.properties as Record<string, Record<string, unknown>>).note
    assert.isTrue(Array.isArray(noteProp.anyOf) && noteProp.anyOf.length === 2)
    const noteEnvelope = (noteProp.anyOf as Record<string, unknown>[])[0]
    assert.equal(noteEnvelope.type, "object")
    assert.deepEqual(noteEnvelope.required, ["value"])
  })

  it("distinguishes omitted optional+nullable fields (wire null) from explicit null ({ value: null })", () => {
    const raw = Schema.toStandardJSONSchemaV1(RecordLike)["~standard"].jsonSchema.input({
      target: "draft-07",
    })
    // Omitted: wire `note: null` drops the key so mergeDraft does not wipe existing state
    const omitted = stripSyntheticNulls(
      {
        state: { 好感度: 18, note: null, church: { place: null } },
        events: null,
      },
      raw,
    )
    assert.deepEqual(omitted, {
      state: { 好感度: 18, church: {} },
    })
    assert.deepEqual(Schema.decodeUnknownSync(RecordLike)(omitted), {
      state: { 好感度: 18, church: {} },
    })

    // Explicit null: wire `note: { value: null }` preserves `note: null`
    const cleared = stripSyntheticNulls(
      {
        state: { 好感度: null, note: { value: null }, church: null },
        events: null,
      },
      raw,
    )
    assert.deepEqual(cleared, {
      state: { note: null },
    })
    assert.deepEqual(Schema.decodeUnknownSync(RecordLike)(cleared), {
      state: { note: null },
    })

    // Explicit value: wire `note: { value: "updated" }` unwraps to `"updated"`
    const updated = stripSyntheticNulls(
      {
        state: { 好感度: null, note: { value: "updated" }, church: null },
        events: null,
      },
      raw,
    )
    assert.deepEqual(updated, {
      state: { note: "updated" },
    })
  })

  it("selects the matching object branch in multi-branch anyOf unions", () => {
    const Multi = Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("a"),
        optA: Schema.optionalKey(Schema.String),
      }),
      Schema.Struct({
        kind: Schema.Literal("b"),
        optB: Schema.optionalKey(Schema.Int),
        keepNull: Schema.NullOr(Schema.String),
      }),
    ])
    const raw = Schema.toStandardJSONSchemaV1(Multi)["~standard"].jsonSchema.input({ target: "draft-07" })
    const decoded = stripSyntheticNulls({ kind: "b", optB: null, keepNull: null }, raw)
    assert.deepEqual(decoded, { kind: "b", keepNull: null })
    assert.deepEqual(Schema.decodeUnknownSync(Multi)(decoded), { kind: "b", keepNull: null })
  })

  it("decodes optional nullable fields through an allOf object reference", () => {
    const composedSchema = {
      $defs: {
        Entry: {
          type: "object",
          properties: {
            omitted: { type: "string" },
            explicit: { allOf: [{ type: ["string", "null"] }, { minLength: 1 }] },
          },
          required: [],
        },
      },
      allOf: [{ $ref: "#/$defs/Entry" }],
    }
    assert.deepEqual(stripSyntheticNulls({ omitted: null, explicit: { value: null } }, composedSchema), {
      explicit: null,
    })
  })
})
