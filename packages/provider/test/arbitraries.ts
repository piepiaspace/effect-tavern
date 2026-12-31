// Generators the property tests share.
import { Arbitrary, Schema } from "effect"

/** How many values each property is checked on; a failure prints its shrunk value and a replay token. */
export const runs = { arbitrary: { runs: 500 } }

/** What a generator makes. */
export type Made<T> = T extends Arbitrary.Arbitrary<infer A> ? A : never

/** Whole numbers from 0 to `maximum`. */
export const upTo = (maximum: number) => Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })))

/** Text dense in what breaks a decoder (escapes, controls, JSON's own marks, wide characters, lone surrogates), and any
 *  other text between. */
export const prose = Arbitrary.array(
  Arbitrary.schema(
    Schema.Union([
      Schema.Literals([
        "a",
        "text",
        "竹",
        "é",
        "😀",
        "\ud83d",
        "\ude80",
        "\n",
        "\r",
        "\0",
        "\u2028",
        '"',
        "\\",
        "/",
        "u",
        "{",
        "}",
        ":",
        "\t",
        "\b",
        "\f",
      ]),
      Schema.String.check(Schema.isMaxLength(8)),
    ]),
  ),
  { maxLength: 30 },
).pipe(Arbitrary.map((units) => units.join("")))

/** A place in something of any length, as a share of it: shrinking what comes before moves it only in proportion. */
const SHARES = 10_000
export const share = upTo(SHARES)
export const placeIn = (length: number, at: number) => Math.floor((length * at) / SHARES)

/** How a stream is cut: these sizes over and over, so `[1]` is one unit at a time and `[0, 3]` has empty pieces. */
export const sizes = Arbitrary.array(upTo(40), { minLength: 1, maxLength: 8 })
export const pieces = <T extends string | Uint8Array>(whole: T, each: readonly number[]): T[] => {
  if (each.every((size) => size === 0)) return [whole]
  const out: T[] = []
  for (let i = 0, from = 0; from < whole.length; i++) {
    const size = each[i % each.length]
    out.push(whole.slice(from, from + size) as T)
    from += size
  }
  return out
}
