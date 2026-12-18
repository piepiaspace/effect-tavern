// Level 3, an outside app's story: a card on its own model, run by commands over a store the app keeps, saved as JSON
// and opened again in a new session.
import { createStorySession, createStoryStore, type StoryEvent, type StoryStoreJson } from "@effect-tavern/sdk/story"
import type { LocalStory } from "@effect-tavern/sdk/story"

const collect = async (events: AsyncIterable<StoryEvent>) => {
  const out: StoryEvent[] = []
  for await (const e of events) out.push(e)
  return out
}

export const play = async (story: Omit<LocalStory, "store">, lines: readonly string[]) => {
  const store = createStoryStore()
  const session = await createStorySession({ ...story, store })
  const runs = [await collect(session.execute({ kind: "greet" }))]
  for (const text of lines) runs.push(await collect(session.execute({ kind: "advance", input: { text } })))
  const timeline = await session.timeline()
  await session.close()
  return { runs, timeline, saved: JSON.parse(JSON.stringify(store.toJSON())) as StoryStoreJson }
}

export const resume = async (story: Omit<LocalStory, "store">, saved: StoryStoreJson, line: string) => {
  const session = await createStorySession({ ...story, store: createStoryStore(saved) })
  const run = await collect(session.execute({ kind: "advance", input: { text: line } }))
  const timeline = await session.timeline()
  await session.close()
  return { run, timeline }
}
