// What a remaster relies on in an unrolled card (src/unroll.ts): each block names the place its text stands in the card as
// written, whatever order ST would assemble it in, and says its size.
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import assert from "node:assert/strict"
import { getAtPointer } from "../src/state-meta.ts"
import { examples, unroll } from "../src/unroll.ts"

const of = <const A extends readonly (string | number | boolean)[]>(...values: A) =>
  Arbitrary.schema(Schema.Literals(values))
const words = Arbitrary.array(of("雨", "🙂", "{{char}}", "{{user}}", "a\r\n\r\nb", " ", "~/"), { maxLength: 5 }).pipe(
  Arbitrary.map((parts) => parts.join("")),
)
const entry = Arbitrary.all({
  content: words,
  order: of(0, 1, 2, 50, 100),
  enabled: of(true, false),
  constant: of(true, false),
  position: of(-1, 0, 1, 2, 3, 4, 5, 6, 7, 9),
})
const list = <A>(item: Arbitrary.Arbitrary<A>) => Arbitrary.array(item, { maxLength: 6 })

it.prop(
  "every block's sourcePath is where its text stands in the card, and no text is left out or told twice",
  {
    entries: list(entry),
    greetings: list(words),
    group: list(words),
    fields: Arbitrary.array(words, { minLength: 8 }),
  },
  ({ entries, greetings, group, fields }) => {
    const [description, personality, scenario, first_mes, system_prompt, post_history_instructions, notes, outer] =
      fields
    const card = {
      spec: "chara_card_v3",
      creatorcomment: outer,
      data: {
        name: "旅人",
        description,
        personality,
        scenario,
        first_mes,
        system_prompt,
        post_history_instructions,
        creator_notes: notes,
        alternate_greetings: greetings,
        group_only_greetings: group,
        character_book: {
          entries: entries.map(({ order, position, ...e }, i) => ({
            ...e,
            id: i,
            insertion_order: order,
            // V2's own word for the place, or ST's number for it
            ...(position < 0 ? { position: "after_char" } : { extensions: { position } }),
          })),
        },
      },
    }
    const { blocks, disabled } = unroll(card)
    for (const b of [...blocks, ...disabled]) {
      // an entry's place is the whole entry, its keys beside its text
      const at = b.kind === "entry" ? `${b.sourcePath}/content` : b.sourcePath
      assert.equal(getAtPointer(card, at), b.text, b.sourcePath)
      assert.deepEqual([b.chars, b.bytes], [b.text.length, new TextEncoder().encode(b.text).length])
    }
    const said = (at: string, texts: readonly string[]) =>
      texts.flatMap((text, i) => (text.trim() ? [`${at}/${i}`] : []))
    const expected = [
      ...Object.entries({ description, personality, scenario, first_mes, system_prompt, post_history_instructions })
        .filter(([, text]) => text.trim())
        .map(([key]) => `/data/${key}`),
      ...said("/data/alternate_greetings", greetings),
      ...said("/data/group_only_greetings", group),
      ...(notes.trim() ? ["/data/creator_notes"] : outer.trim() ? ["/creatorcomment"] : []),
      ...entries.map((_, i) => `/data/character_book/entries/${i}`),
    ]
    assert.deepEqual([...blocks, ...disabled].map((b) => b.sourcePath).sort(), expected.sort())
    assert.deepEqual(
      new Set(disabled.map((b) => b.sourcePath)),
      new Set(entries.flatMap((e, i) => (e.enabled ? [] : [`/data/character_book/entries/${i}`]))),
    )
  },
)

it("parses macro speaker prefixes without expanding them", () => {
  assert.deepEqual(examples("<START>\n{{user}}: 你好\n{{char}}: 嗨", "User", "猫"), [
    [
      { role: "example_user", text: "你好" },
      { role: "example_assistant", text: "嗨" },
    ],
  ])
})
