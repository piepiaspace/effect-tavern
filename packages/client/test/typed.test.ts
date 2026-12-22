import { test } from "vite-plus/test"
// A field's typed text (src/typed.ts) over a saved record whose writes the test answers by hand.
import assert from "node:assert/strict"
import { createRoot, createSignal, flush } from "solid-js"
import { createTyped } from "../src/typed.ts"

const settle = () => new Promise<void>((r) => setTimeout(r, 0))
const at = (value: string) => ({ currentTarget: { value } })
const setup = () =>
  createRoot(() => {
    const [record, setRecord] = createSignal("a")
    const [saved, setSaved] = createSignal("old")
    const writes: { text: string; land: (kept?: string) => Promise<void>; refuse: () => Promise<void> }[] = []
    let failures = 0
    const field = createTyped({
      record,
      saved,
      write: (text) =>
        new Promise<void>((resolve, reject) =>
          writes.push({
            text,
            land: (kept = text) => (setSaved(kept), resolve(), settle()),
            refuse: () => (reject(new Error("refused")), settle()),
          }),
        ),
      failed: () => failures++,
    })
    const type = (text: string) => (field.onInput(at(text)), flush())
    const leave = (text: string) => (field.onChange(at(text)), field.onBlur(), flush())
    return { field, type, leave, writes, setRecord, setSaved, failures: () => failures }
  })

test("an answer to another write leaves what is being typed", async () => {
  const f = setup()
  f.type("one")
  f.leave("one")
  f.type("one two")
  await f.writes[0].land()
  assert.equal(f.field.text(), "one two")
  f.leave("one two")
  await f.writes[1].land("One two")
  assert.equal(f.field.text(), "One two", "landed, the field shows what was kept")
  assert.equal(f.writes.length, 2, "change and blur in one task write once")
})

test("a failed write keeps the text, and leaving the field again retries it", async () => {
  const f = setup()
  f.type("new")
  f.leave("new")
  await f.writes[0].refuse()
  assert.deepEqual([f.field.text(), f.failures()], ["new", 1])
  f.field.onBlur() // refocus and leave without typing: no input or change event
  assert.equal(f.writes[1].text, "new")
  await f.writes[1].land()
  assert.equal(f.field.text(), "new")
})

test("typed back to the saved text, nothing is held or written", () => {
  const f = setup()
  f.type("older")
  f.type("old")
  f.field.onBlur()
  f.setSaved("elsewhere")
  flush()
  assert.deepEqual([f.field.text(), f.writes.length], ["elsewhere", 0])
})

test("text typed over one record is neither shown over nor written to another", () => {
  const f = setup()
  f.type("mine")
  f.setRecord("b")
  flush()
  assert.equal(f.field.text(), "old")
  f.field.onBlur()
  assert.equal(f.writes.length, 0)
})
