import { onSettled } from "solid-js"
import type { Hit } from "./stories.ts"

// Titles match immediately. Only the latest query may add snippets from the server.
export const turnSearch = (failed?: () => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  const cancel = () => {
    clearTimeout(timer)
    generation++
  }
  onSettled(() => cancel)
  const run = (
    text: string,
    find: (q: string) => Promise<readonly Hit[]>,
    accept: (hits: ReadonlyMap<number, Hit>) => void,
  ) => {
    cancel()
    const query = text.trim()
    if (!query) return
    const current = generation
    timer = setTimeout(() => {
      void find(query).then(
        (rows) => {
          if (generation === current) accept(new Map(rows.map((row) => [row.id, row])))
        },
        () => {
          if (generation === current) failed?.()
        },
      )
    }, 200)
  }
  return { run, cancel }
}
