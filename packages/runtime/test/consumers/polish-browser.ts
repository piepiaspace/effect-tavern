// An outside app's polish, bundled for a browser: plain Promise code over prose it wrote itself, its own lexicon, and a
// scripted model. Imports only the capability and the provider.
import { fake } from "@effect-tavern/provider/src/fake.ts"
import { polish } from "../../src/capabilities/polish.ts"

const consumer = {
  polish: (prose: string, rewrite: string) =>
    polish(
      { prose, lexicon: [{ id: "knuckle", pattern: "指节.{0,18}?白", tag: "cliche" }] },
      { model: fake(() => ({ text: JSON.stringify({ "hit-1": rewrite }) })) },
    ),
}
Object.assign(globalThis, { consumer })
export type Consumer = typeof consumer
