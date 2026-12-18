// Level 1, an outside page's polish: plain Promise code over prose it wrote itself, a writing pack of its own, and its
// own OpenAI-compatible model. Imports the SDK's `/polish` alone; bundled for a browser.
import { polish } from "@effect-tavern/sdk/polish"

const pack = {
  id: "plain",
  name: "Plain",
  lexicon: [{ id: "knuckle", pattern: "指节.{0,18}?白", tag: "cliche" as const }],
}

const consumer = {
  polish: (prose: string, recentProse: string[], url: string) =>
    polish({ prose, pack, recentProse, model: { url, key: "sk-page", model: "gpt-5" } }),
}
Object.assign(globalThis, { consumer })
export type Consumer = typeof consumer
