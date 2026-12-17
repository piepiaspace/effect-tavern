// A card scenario's act steps really run card.logic.act; a field an act writes without "x-authority": "logic" is named
// in the report as information (record and the player may be meant to write it too), once a field, in text and JSON.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Card } from "../src/card.ts"
import { playScenario, scenarioNoteText } from "../support/scenario.ts"
import { chat } from "./cards/index.ts"
import { runCard } from "./command.ts"

const dice: Card = {
  ...chat,
  state: {
    schema: {
      type: "object",
      properties: {
        gold: { type: "integer", minimum: 0 },
        rolls: { type: "array", items: { type: "integer" }, "x-authority": "logic" },
      },
      required: ["gold", "rolls"],
    },
    initial: { gold: 10, rolls: [] },
  },
  logic: `export function act(state, action) {
    return { state: { gold: state.gold - 1, rolls: [...state.rolls, action.payload] } }
  }`,
}
const scenario = {
  greeting: 0,
  steps: [
    { act: { type: "roll", payload: 4 }, expect: { state: { "/gold": 9 } } },
    { act: { type: "roll", payload: 6 }, expect: { state: { "/rolls": [4, 6] } } },
  ],
}

test("an act step that writes an unmarked field is named once, and the run still passes", async () => {
  const { results, notes } = await playScenario(dice, scenario)
  assert.equal(results.length, 2)
  assert.deepEqual(notes, [{ step: 1, act: "roll", field: "gold" }])
  assert.match(scenarioNoteText(notes[0]), /act roll writes gold, which has no "x-authority": "logic"/)
  assert.match(scenarioNoteText(notes[0]), /record and the player could no longer write it/)
  // a card whose acts write only marked fields hears nothing
  const marked = structuredClone(dice) as Card & { state: { schema: { properties: Record<string, object> } } }
  marked.state.schema.properties.gold = { type: "integer", minimum: 0, "x-authority": "logic" }
  assert.deepEqual((await playScenario(marked, scenario)).notes, [])
})

test("tavern card test prints the note in text and carries it in JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-notes-"))
  try {
    writeFileSync(join(dir, "dice.yaml"), Bun.YAML.stringify(dice))
    writeFileSync(join(dir, "dice.scenario.yaml"), Bun.YAML.stringify(scenario))
    const text = await runCard(["test", "dice.yaml", "dice.scenario.yaml"], dir)
    assert.equal(text.exitCode, 0, text.stderr)
    assert.equal(
      text.stdout.trim(),
      ["PASS 2 step(s), zero model tokens", `note: ${scenarioNoteText({ step: 1, act: "roll", field: "gold" })}`].join(
        "\n",
      ),
    )
    const json = await runCard(["test", "dice.yaml", "dice.scenario.yaml", "--json"], dir)
    assert.equal(json.exitCode, 0, json.stderr)
    assert.deepEqual(JSON.parse(json.stdout), { steps: 2, notes: [{ step: 1, act: "roll", field: "gold" }] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
