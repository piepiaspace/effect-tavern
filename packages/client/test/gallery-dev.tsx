// Solid's development runtime rejects primitives created in image refs. Exercise the actual card
// prop getters as well as the lightbox's dialog payload, both of which depend on reactive state.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { CardPage } from "../src/card.tsx"
import { t } from "../src/i18n.ts"
import { Lightbox } from "../src/lightbox.tsx"
import { fetchCardOf } from "../src/wire.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { until } from "./settle.ts"

runBrowserFixture(
  async () => {
    // the ferry bundle, its pictures served from the library's pool through /__media/
    const bundle = await fetch("/__fixture/ferry.zip").then((r) => r.arrayBuffer())
    const installed = await fetch("/api/cards", { method: "POST", body: bundle })
    if (!installed.ok) throw new Error(`ferry.zip did not install: HTTP ${installed.status} ${await installed.text()}`)
    const { card } = (await installed.json()) as { card: { id: string } }
    await fetchCardOf(card.id)
    const dispose = render(
      () => (
        <>
          <CardPage />
          <Lightbox />
        </>
      ),
      document.getElementById("root")!,
    )
    try {
      const agent = createAgent({ allow: () => true })
      const tab = await agent.act({ steps: [{ ref: t("common.view"), action: "setValue", args: [t("card.gallery")] }] })
      if (!tab.ok) throw new Error(tab.error?.message)
      if (!(await until(() => document.querySelector('.gallery-frame[data-state="ready"]'))))
        throw new Error("Gallery image did not load")
      const opened = await agent.act({ steps: [{ ref: "渡口薄雾", action: "press" }] })
      if (!opened.ok) throw new Error(opened.error?.message)
      if (!(await until(() => document.querySelector('.lightbox-img[data-state="ready"]'))))
        throw new Error("Lightbox did not load")
    } finally {
      dispose()
    }
  },
  { endpoint: "/__result" },
)
