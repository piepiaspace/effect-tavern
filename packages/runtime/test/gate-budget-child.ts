// One card through the gate, alone in its process: test/gate-budget.test.ts runs this and measures it.
import assert from "node:assert/strict"

export const CHARS = 4_000_000
export const PATHS = ["hp", "foe", "bond", "mood", "gold", "day", "fame", "luck", "rank", "heat"] // the card's three, and seven
export const TOLD = `${PATHS.map((p) => `${p}超过一半`).join("，")}，状态栏。`
// A block is whole sentences, a whole number of which make up the card's prose.
export const BLOCKS = {
  narration: "山川异域，风月同天。", // ten characters
  dialogue: "他说：「山川『异域』，😀风月同天。」。雨。她道：「明月几时有，把酒问青天😀\n", // forty code units
}
export type Card = keyof typeof BLOCKS

if (import.meta.main) {
  const { validateCard } = await import("../src/author.ts")
  const { full } = await import("./cards/index.ts")
  const baseProps = (full.state!.schema as { properties: Record<string, unknown> }).properties
  assert.deepEqual(Object.keys(baseProps).slice(0, 3), PATHS.slice(0, 3))
  const properties = {
    ...baseProps,
    ...Object.fromEntries(PATHS.slice(3).map((path) => [path, { type: "integer" }])),
  }
  const initial = {
    ...(full.state!.initial as Record<string, unknown>),
    ...Object.fromEntries(PATHS.slice(3).map((path) => [path, 0])),
  }
  const block = BLOCKS[process.argv[2] as Card]
  // the told sentence, padded to whole blocks by a run of terminators (a sentence of its own), sits 100 blocks from the
  // end, so the gate quotes it alone
  const told = TOLD.padStart(Math.ceil(TOLD.length / block.length) * block.length, "。")
  const text = block.repeat(CHARS / block.length - 100) + told + block.repeat(100 - told.length / block.length)
  const { diagnostics } = validateCard({
    ...full,
    state: { schema: { ...full.state!.schema, properties }, initial },
    fiction: [{ id: "tome", text }],
  })
  const said = diagnostics.map((d) => `${d.level} ${d.rule} ${d.path}${d.level === "error" ? `: ${d.message}` : ""}`)
  console.log(JSON.stringify({ chars: text.length, said }))
}
