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
    // Already-nullable `note` is not double-wrapped
    const noteProp = (innerState.properties as Record<string, Record<string, unknown>>).note
    assert.isTrue(Array.isArray(noteProp.anyOf) && noteProp.anyOf.length === 2)
  })

  it("strips synthetic nulls on optional non-nullable keys while preserving explicit nulls on nullable keys", () => {
    const raw = Schema.toStandardJSONSchemaV1(RecordLike)["~standard"].jsonSchema.input({
      target: "draft-07",
    })
    const stripped = stripSyntheticNulls(
      {
        state: { 好感度: 18, note: null, church: { place: null } },
        events: null,
      },
      raw,
    )
    assert.deepEqual(stripped, {
      state: { 好感度: 18, note: null, church: {} },
    })
    assert.deepEqual(Schema.decodeUnknownSync(RecordLike)(stripped), {
      state: { 好感度: 18, note: null, church: {} },
    })
  })
})
