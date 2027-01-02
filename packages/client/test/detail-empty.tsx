// The last record of a section deleted from its detail: what is left says so, adds one, and on a phone leads back to
// the list (the page's own bar is hidden over a detail). Then a provider search nothing answers.
import "../src/theme.ts"
import { ModelId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { registry } from "../src/atom.ts"
import { Confirm } from "../src/controls.tsx"
import { type Key, t } from "../src/i18n.ts"
import { boot } from "../src/pages.ts"
import { DECISION } from "../src/providers.tsx"
import { req } from "../src/route.ts"
import { Settings } from "../src/settings.tsx"
import { moveTo, openSettings, pane, section, type Section } from "../src/settings-navigation.ts"
import { wide } from "../src/viewport.ts"
import { strayCorners } from "./corners.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { missized, offAxis, overflown, overreach, pointerCursors, ragged } from "./reach.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const shown = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].find((el) => el.getClientRects().length > 0)

/** Each section with one record: how it is deleted, what stands in its place, and whether adding asks in a window. */
const SECTIONS: { at: Section; id: string; drop: Key; title: Key; none: Key; add: Key; asks?: true }[] = [
  {
    at: "providers",
    id: "solo",
    drop: "providers.deleteProvider",
    title: "providers.llmTab",
    none: "providers.none",
    add: "providers.addProvider",
    asks: true,
  },
  {
    at: "providers",
    id: DECISION,
    drop: "providers.deleteProvider",
    title: "decision.title",
    none: "decision.none",
    add: "providers.addProvider",
    asks: true,
  },
  {
    at: "packs",
    id: "solo",
    drop: "packs.deletePack",
    title: "settings.packs",
    none: "packs.noPacks",
    add: "packs.newPack",
  },
  {
    at: "personas",
    id: "solo",
    drop: "settings.deletePersona",
    title: "settings.personas",
    none: "settings.noPersonas",
    add: "settings.newPersona",
  },
  {
    at: "templates",
    id: "solo",
    drop: "settings.deleteHat",
    title: "settings.templates",
    none: "settings.noHats",
    add: "settings.newHatShort",
  },
  {
    at: "mcp",
    id: "solo",
    drop: "externalMcp.delete",
    title: "settings.mcp",
    none: "externalMcp.none",
    add: "externalMcp.add",
    asks: true,
  },
]

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked(post)
  for (const { id } of await req("GET /packs")) await req("DELETE /packs/:id", { params: { id } })
  for (const { id } of await req("GET /hats")) await req("DELETE /hats/:id", { params: { id } })
  for (const { id } of await req("GET /personas")) await req("DELETE /personas/:id", { params: { id } })
  const params = { id: "solo" }
  await req("PUT /providers/:id", {
    params,
    payload: {
      name: "Solo",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://api.example.com" } },
      models: [{ id: ModelId.make("gpt-4o-mini"), format: "openai-compatible" }],
    },
  })
  await req("PUT /decision/providers/:id", {
    params,
    payload: { name: "Solo", enabled: true, format: "openrouter", models: [ModelId.make("cloudflare/clef-flash")] },
  })
  await req("PUT /packs/:id", { params, payload: { name: "Solo" } })
  await req("PUT /personas/:id", { params, payload: { name: "Solo", text: "Bio." } })
  await req("PUT /hats/:id", {
    params,
    payload: { name: "Solo", narrate: { head: [{ role: "system", text: "Lead." }] } },
  })
  await req("PUT /external-mcp/:id", { params, payload: { name: "Solo", url: "http://127.0.0.1:1/mcp" } })
  await boot()
  openSettings("providers")
  render(
    () => (
      <>
        <Settings />
        <Confirm />
      </>
    ),
    document.getElementById("root")!,
  )
  await quiet()

  const click = async (selector: string) => {
    check(await until(() => shown(selector)), `no ${selector}`)
    shown(selector)!.click()
    await quiet()
  }
  const back = (label: Key) => `.detail-card .detail-header button[aria-label="${t(label)}"]`

  // a search nothing answers says so in the list, and only then
  const search = shown<HTMLInputElement>(`input[aria-label="${t("providers.searchProviders")}"]`)!
  const look = async (words: string) => {
    search.value = words
    search.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet()
    return shown(".master-list .none")?.textContent
  }
  check((await look("no such")) === t("providers.noProviderMatch"), "a provider search without a match says so")
  check(
    (await look("")) === undefined && !!shown(".master-list .p-row"),
    "and the list is back with the search cleared",
  )

  for (const { at, id, drop, title, none, add, asks } of SECTIONS) {
    const where = `${at} ${id}`
    openSettings(at, id)
    await quiet()
    await click(`.detail-header button[aria-label="${t(drop)}"]`)
    await click(".confirm .btn.primary.danger")
    check(await until(() => shown(".detail-card .empty")), `${where}: the last one deleted leaves an empty detail`)
    check(shown(".detail-card .empty > span")?.textContent === t(none), `${where}: it says there is none`)
    check(shown(".detail-card .empty .btn")?.textContent?.trim() === t(add), `${where}: its key names what it adds`)
    check(!shown(".master-list .none"), `${where}: and the list does not say it again`)
    for (const [fault, found] of Object.entries({
      "stray corner": strayCorners(),
      overreach: overreach(),
      ragged: ragged(),
      missized: missized(),
      "hand cursor": pointerCursors(),
      "off axis": offAxis(),
      overflown: overflown(),
    }))
      check(!found.length, `${where} ${fault}: ${found.join(", ")}`)

    if (wide()) check(!shown(".detail-card .detail-header"), `${where}: beside its list it needs no head`)
    else {
      check(shown(".detail-card .detail-header h2")?.textContent === t(title), `${where}: its head names the section`)
      await click(back("controls.backToList"))
      check(pane() === "list", `${where}: and leads back to the list`)
      openSettings(at, id === DECISION ? DECISION : "gone")
      await quiet()
    }
    await click(".detail-card .empty .btn")
    if (!asks) check(!shown(".detail-card .empty"), `${where}: its key adds one`)
    else {
      check(await until(() => shown(".modal[data-open]")), `${where}: its key opens the window that adds one`)
      await click(`.modal[data-open] button[aria-label="${t("common.close")}"]`)
      check(await until(() => !document.querySelector(".modal[data-open]")), `${where}: the window closes`)
    }
  }

  // come to from another section, the way back is to that section
  if (!wide()) {
    openSettings("agents")
    await quiet()
    moveTo("mcp", "gone")
    await quiet()
    await click(back("common.back"))
    check(registry.get(section) === "agents", "an empty detail followed from another section leads back there")
  }
})
