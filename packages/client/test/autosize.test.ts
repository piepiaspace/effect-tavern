// Structural regression test for autosize.ts:
// 1. Caches scrollHost lookup once connected instead of calling getComputedStyle on every keystroke.
// 2. Deduplicates the `input` listener and reactive `createEffect(value)` so each keystroke fits ONCE instead of twice.
// 3. Still refits on external value changes (e.g. send clearing the textarea).
import assert from "node:assert/strict"
import { createRoot, createSignal, flush } from "solid-js"
import { test } from "vite-plus/test"
import { autosize } from "../src/autosize.ts"

test("autosize fits once per keystroke, caches scroll host, and refits on external reset", () => {
  const origCSS = globalThis.CSS
  const origGetComputedStyle = globalThis.getComputedStyle
  let computedStyleCalls = 0
  let heightWrites = 0

  globalThis.CSS = { supports: () => false } as unknown as typeof CSS
  globalThis.getComputedStyle = (el: Element) => {
    computedStyleCalls++
    return { overflowY: (el as unknown as { _overflowY?: string })._overflowY ?? "visible" } as CSSStyleDeclaration
  }

  const listeners = new Map<string, (() => void)[]>()
  const scroller = { parentElement: null, isConnected: true, scrollTop: 24, _overflowY: "auto" }
  const styleState = { _height: "" }
  const style = {
    get height() {
      return styleState._height
    },
    set height(v: string) {
      if (v === "auto") heightWrites++
      styleState._height = v
    },
  }
  const textarea = {
    value: "",
    isConnected: true,
    parentElement: scroller,
    scrollHeight: 40,
    offsetHeight: 44,
    clientHeight: 40,
    style,
    addEventListener(type: string, fn: () => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
  } as unknown as HTMLTextAreaElement

  const dispose = createRoot((stop) => {
    const [text, setText] = createSignal("")
    const attach = autosize(() => text())
    attach(textarea)
    flush()
    return { stop, setText }
  })

  try {
    // Initial mount fit runs once and resolves scrollHost once.
    assert.equal(heightWrites, 1, "initial mount fits once")
    assert.equal(computedStyleCalls, 1, "scrollHost computed once on initial fit")
    assert.equal(styleState._height, "44px")
    assert.equal(scroller.scrollTop, 24)

    // Simulate user typing a keystroke: browser updates value + fires `input`, then Solid onInput updates signal.
    textarea.value = "hello"
    ;(textarea as unknown as { scrollHeight: number }).scrollHeight = 60
    for (const fn of listeners.get("input") ?? []) fn()
    dispose.setText("hello")
    flush()
    assert.equal(heightWrites, 2, "keystroke must fit ONCE, not twice (input + effect deduplicated)")
    assert.equal(computedStyleCalls, 1, "scrollHost must remain cached across keystrokes")
    assert.equal(styleState._height, "64px")

    // Another keystroke.
    textarea.value = "hello\nworld"
    ;(textarea as unknown as { scrollHeight: number }).scrollHeight = 80
    for (const fn of listeners.get("input") ?? []) fn()
    dispose.setText("hello\nworld")
    flush()
    assert.equal(heightWrites, 3, "second keystroke fits once")
    assert.equal(computedStyleCalls, 1, "scrollHost still cached")
    assert.equal(styleState._height, "84px")

    // External value reset (e.g., composer cleared on submit, no `input` event).
    textarea.value = ""
    ;(textarea as unknown as { scrollHeight: number }).scrollHeight = 40
    dispose.setText("")
    flush()
    assert.equal(heightWrites, 4, "external reset must refit the textarea")
    assert.equal(styleState._height, "44px")
  } finally {
    dispose.stop()
    globalThis.CSS = origCSS
    globalThis.getComputedStyle = origGetComputedStyle
  }
})
