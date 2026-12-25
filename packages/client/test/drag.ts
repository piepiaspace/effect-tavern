// Files carried over a fixture's page from outside it and let go there, by the browser itself (test/ui.ts `drag`): what is
// under the point, what type each file has and whether the drop is let through are all its own.
import { base64 } from "./png.ts"

export type Carried = Readonly<Record<string, string | Uint8Array>>
type Point = { readonly x: number; readonly y: number }

const encoder = new TextEncoder()
const frame = () => new Promise((r) => requestAnimationFrame(r))
export const middleOf = (el: Element): Point => {
  const { left, top, width, height } = el.getBoundingClientRect()
  return { x: left + width / 2, y: top + height / 2 }
}

export const carrying = (post: typeof globalThis.fetch) => {
  const send = async (type: "dragEnter" | "dragOver" | "drop", at: Point, carried: Carried) => {
    const files = Object.fromEntries(
      Object.entries(carried).map(([name, it]) => [name, base64(typeof it === "string" ? encoder.encode(it) : it)]),
    )
    await post("/__input", { method: "POST", body: JSON.stringify({ kind: "drag", type, ...at, files }) })
    await frame()
  }
  const over = async (at: Point, files: Carried) => {
    await send("dragEnter", at, files)
    await send("dragOver", at, files)
  }
  return {
    /** Held there, to be let go by `drop`: DevTools' own cancel tells the page nothing. */
    over,
    drop: async (at: Point, files: Carried) => {
      await over(at, files)
      await send("drop", at, files)
    },
  }
}
