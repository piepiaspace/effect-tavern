import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { narrativeDecoder } from "../src/call.ts"
import { pieces, placeIn, prose, runs, share, sizes } from "./arbitraries.ts"

const escaped = (s: string) =>
  `"${Array.from({ length: s.length }, (_, i) => `\\u${s.charCodeAt(i).toString(16).padStart(4, "0")}`).join("")}"`
const utf8 = (s: string) => new TextDecoder().decode(new TextEncoder().encode(s))

const payloads = {
  text: prose,
  unicode: Schema.Boolean, // every unit of the text as \uXXXX
  before: Arbitrary.array(Arbitrary.all([prose, Arbitrary.schema(Schema.Json)]), { maxLength: 3 }),
  sizes,
  end: share,
}
const payload = ({
  text,
  unicode,
  before,
}: {
  text: string
  unicode: boolean
  before: readonly (readonly [string, unknown])[]
}) =>
  `{${[
    ...before
      .filter(([key]) => key !== "text")
      .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`),
    `"text":${unicode ? escaped(text) : JSON.stringify(text)}`,
  ].join(",")}}`

it.prop(
  "narrativeDecoder gives the text back however its JSON is cut",
  payloads,
  (p) => {
    const decode = narrativeDecoder()
    const out = pieces(payload(p), p.sizes).map(decode)
    assert.equal(out.join(""), p.text)
    if (utf8(p.text) === p.text) for (const piece of out) assert.equal(utf8(piece), piece) // a pair is never split
  },
  runs,
)

it.prop(
  "narrativeDecoder gives a prefix of the text wherever its JSON stops",
  payloads,
  (p) => {
    const whole = payload(p)
    const decode = narrativeDecoder()
    const out = pieces(whole.slice(0, placeIn(whole.length, p.end)), p.sizes)
      .map(decode)
      .join("")
    assert.equal(out, p.text.slice(0, out.length))
    if (utf8(p.text) === p.text) assert.equal(utf8(out), out)
  },
  runs,
)
