// Shared DetailEmpty across all six multi-pane Settings sections (LLM Providers, Decision Providers, Packs, Personas,
// Templates, External MCP), plus Providers search zero-match fallback, on mobile and desktop.
import "../src/theme.ts"
import { ModelId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { registry } from "../src/atom.ts"
import { Confirm } from "../src/controls.tsx"
import { externalMcp } from "../src/external-mcp.ts"
import { chooseLocale, t, type Key } from "../src/i18n.ts"
import { decision, hats, packs, personas, providers } from "../src/library.ts"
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

const visible = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((el) => el.getClientRects().length > 0)

const enter = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
  return input
}

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked(post)

  // Clear any built-in seeded records so each section starts with exactly one record to delete.
  for (const p of await req("GET /packs")) await req("DELETE /packs/:id", { params: { id: p.id } })
  for (const h of await req("GET /hats")) await req("DELETE /hats/:id", { params: { id: h.id } })
  for (const p of await req("GET /personas")) await req("DELETE /personas/:id", { params: { id: p.id } })

  // Seed one record in each of the six multi-pane sections so we can exercise deleting the last record.
  await req("PUT /providers/:id", {
    params: { id: "solo-llm" },
    payload: {
      name: "Solo LLM",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://api.example.com" } },
      models: [{ id: ModelId.make("gpt-4o-mini"), format: "openai-compatible" }],
    },
  })
  await req("PUT /decision/providers/:id", {
    params: { id: "solo-dec" },
    payload: {
      name: "Solo Decision",
      enabled: true,
      format: "openrouter",
      models: [ModelId.make("cloudflare/clef-flash")],
    },
  })
  await req("PUT /packs/:id", { params: { id: "solo-pack" }, payload: { name: "Solo Pack" } })
  await req("PUT /personas/:id", { params: { id: "solo-persona" }, payload: { name: "Solo Persona", text: "Bio." } })
  await req("PUT /hats/:id", {
    params: { id: "solo-hat" },
    payload: { name: "Solo Template", narrate: { head: [{ role: "system", text: "Lead." }] } },
  })
  await req("PUT /external-mcp/:id", {
    params: { id: "solo-mcp" },
    payload: { name: "Solo MCP", url: "http://127.0.0.1:1/mcp" },
  })

  await boot()
  chooseLocale("en")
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

  const click = async (selector: string, text?: string) => {
    const node = () =>
      visible<HTMLElement>(selector).find((el) => text === undefined || el.textContent?.trim() === text)
    check(await until(node), `Missing control ${selector} ${text ?? ""}`)
    node()!.click()
    await quiet()
  }

  const confirmDelete = async () => {
    const btn = () => document.querySelector<HTMLButtonElement>(".confirm .btn.primary.danger")
    check(await until(btn), "Delete confirmation dialog opened")
    btn()!.click()
    await quiet()
  }

  const measure = (where: string) => {
    for (const c of strayCorners(document)) check(false, `${where} stray corner: ${c}`)
    for (const k of overreach(document)) check(false, `${where} overreach: ${k}`)
    for (const r of ragged(document)) check(false, `${where} ragged: ${r}`)
    for (const f of missized(document)) check(false, `${where} missized: ${f}`)
    for (const p of pointerCursors(document)) check(false, `${where} hand cursor: ${p}`)
    for (const a of offAxis(document)) check(false, `${where} off-axis: ${a}`)
    for (const o of overflown(document)) check(false, `${where} overflown: ${o}`)
  }

  // 1. Verify Providers search zero-match fallback for both LLM and Decision tabs while records exist.
  const searchBox = () =>
    visible<HTMLInputElement>(`.master-card input[aria-label="${t("providers.searchProviders")}"]`)[0]
  if (!wide()) check(pane() === "list", "Mobile opens providers on list pane")
  enter(searchBox(), "no-such-provider-xyz")
  await quiet()
  check(
    visible<HTMLElement>(".master-list .none")[0]?.textContent?.trim() === t("providers.noMatch"),
    "LLM tab shows providers.noMatch on zero search matches",
  )
  await click("[data-slot=segmented-control-item]", t("providers.decisionTab"))
  enter(searchBox(), "no-such-provider-xyz")
  await quiet()
  check(
    visible<HTMLElement>(".master-list .none")[0]?.textContent?.trim() === t("providers.noMatch"),
    "Decision tab shows providers.noMatch on zero search matches",
  )
  await click("[data-slot=segmented-control-item]", t("providers.llmTab"))

  const checkEmptyDetail = async (opts: {
    name: string
    titleKey: Key
    messageKey: Key
    actionKey: Key
    expectModal?: boolean
    afterAction?: () => Promise<void>
  }) => {
    const emptyBox = () => visible<HTMLElement>(".detail-card .empty")[0]
    check(await until(emptyBox), `${opts.name}: empty container visible`)
    check(emptyBox().textContent?.includes(t(opts.messageKey)), `${opts.name}: shows localized empty message`)
    const actionBtn = () => visible<HTMLButtonElement>(".detail-card .empty .btn")[0]
    check(actionBtn()?.textContent?.trim() === t(opts.actionKey), `${opts.name}: shows localized action button`)

    if (!wide()) {
      const header = visible<HTMLElement>(".detail-card .detail-header")[0]
      check(!!header, `${opts.name}: mobile renders .detail-header`)
      check(
        header.querySelector("h2")?.textContent?.trim() === t(opts.titleKey),
        `${opts.name}: mobile heading localized`,
      )
      const backBtn = header.querySelector<HTMLButtonElement>(`button[aria-label="${t("controls.backToList")}"]`)
      check(!!backBtn && backBtn.getClientRects().length > 0, `${opts.name}: mobile ToList back button visible`)
    } else {
      check(!document.querySelector(".detail-card .detail-header"), `${opts.name}: desktop omits .detail-header`)
    }

    measure(`${opts.name} empty`)

    // Verify reactive language switching updates heading, message, and button label.
    chooseLocale("zh-CN")
    await quiet()
    check(emptyBox().textContent?.includes(t(opts.messageKey)), `${opts.name}: zh-CN empty message updates reactively`)
    check(actionBtn()?.textContent?.trim() === t(opts.actionKey), `${opts.name}: zh-CN action label updates reactively`)
    if (!wide()) {
      check(
        visible<HTMLElement>(".detail-card .detail-header h2")[0]?.textContent?.trim() === t(opts.titleKey),
        `${opts.name}: zh-CN mobile heading updates reactively`,
      )
    }
    chooseLocale("en")
    await quiet()

    // Test mobile back navigation returns to list, then return to detail to test inline action button.
    if (!wide()) {
      await click(`.detail-card .detail-header button[aria-label="${t("controls.backToList")}"]`)
      check(pane() === "list", `${opts.name}: ToList returns to list pane`)
      // Re-enter empty detail via deep link to verify the inline creation button on mobile.
      openSettings(registry.get(section), opts.name === "decision" ? DECISION : "missing-id")
      await quiet()
      check(pane() === "detail", `${opts.name}: deep link to missing record enters detail pane`)
    }

    // Click inline creation button.
    actionBtn().click()
    await quiet()
    if (opts.expectModal) {
      const modal = () => document.querySelector<HTMLElement>(".modal[data-open]")
      check(await until(modal), `${opts.name}: inline creation button opens add modal`)
      const closeBtn = modal()!.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.close")}"]`)
      closeBtn?.click()
      check(await until(() => !document.querySelector(".modal[data-open]")), `${opts.name}: add modal closed`)
      await quiet()
    } else if (opts.afterAction) {
      await opts.afterAction()
    }
  }

  // 2. LLM Providers: open detail, delete last provider, verify DetailEmpty + list empty fallback.
  openSettings("providers", "solo-llm")
  await quiet()
  await click(`.detail-header button[aria-label="${t("providers.deleteProvider")}"]`)
  await confirmDelete()
  check(await until(() => registry.get(providers).length === 0), "LLM provider deleted")
  await checkEmptyDetail({
    name: "llm",
    titleKey: "providers.llmTab",
    messageKey: "providers.none",
    actionKey: "providers.addProvider",
    expectModal: true,
  })
  if (wide()) {
    check(
      visible<HTMLElement>(".master-list .none")[0]?.textContent?.trim() === t("providers.none"),
      "LLM empty list shows providers.none",
    )
  }

  // 3. Decision Providers: open detail, delete last decision provider, verify DetailEmpty + list empty fallback.
  openSettings("providers", DECISION)
  await quiet()
  await click(`.detail-header button[aria-label="${t("providers.deleteProvider")}"]`)
  await confirmDelete()
  check(await until(() => registry.get(decision).providers.length === 0), "Decision provider deleted")
  await checkEmptyDetail({
    name: "decision",
    titleKey: "decision.title",
    messageKey: "decision.none",
    actionKey: "providers.addProvider",
    expectModal: true,
  })
  if (wide()) {
    check(
      visible<HTMLElement>(".master-list .none")[0]?.textContent?.trim() === t("decision.none"),
      "Decision empty list shows decision.none",
    )
  }

  // 4. Packs: delete last pack, verify DetailEmpty and inline create.
  openSettings("packs", "solo-pack")
  await quiet()
  await click(`.detail-header button[aria-label="${t("packs.deletePack")}"]`)
  await confirmDelete()
  check(await until(() => registry.get(packs).length === 0), "Last pack deleted")
  await checkEmptyDetail({
    name: "packs",
    titleKey: "settings.packs",
    messageKey: "packs.noPacks",
    actionKey: "packs.newPack",
    afterAction: async () => {
      check(await until(() => registry.get(packs).length === 1), "Packs inline button created a new pack")
    },
  })

  // 5. Personas: delete last persona, verify DetailEmpty and inline create.
  openSettings("personas", "solo-persona")
  await quiet()
  await click(`.detail-header button[aria-label="${t("settings.deletePersona")}"]`)
  await confirmDelete()
  check(await until(() => registry.get(personas).length === 0), "Last persona deleted")
  await checkEmptyDetail({
    name: "personas",
    titleKey: "settings.personas",
    messageKey: "settings.noPersonas",
    actionKey: "settings.newPersona",
    afterAction: async () => {
      check(await until(() => registry.get(personas).length === 1), "Personas inline button created a new persona")
    },
  })

  // 6. Templates: delete last template, verify DetailEmpty and inline create.
  openSettings("templates", "solo-hat")
  await quiet()
  await click(`.detail-header button[aria-label="${t("settings.deleteHat")}"]`)
  await confirmDelete()
  check(await until(() => registry.get(hats).length === 0), "Last template deleted")
  await checkEmptyDetail({
    name: "templates",
    titleKey: "settings.templates",
    messageKey: "settings.noHats",
    actionKey: "settings.newHatShort",
    afterAction: async () => {
      check(await until(() => registry.get(hats).length === 1), "Templates inline button created a new template")
    },
  })

  // 7. External MCP: delete last server, verify DetailEmpty and inline add modal.
  openSettings("mcp", "solo-mcp")
  await quiet()
  await click(`.detail-header button[aria-label="${t("externalMcp.delete")}"]`)
  await confirmDelete()
  check(await until(() => registry.get(externalMcp).length === 0), "Last external MCP server deleted")
  await checkEmptyDetail({
    name: "mcp",
    titleKey: "settings.mcp",
    messageKey: "externalMcp.none",
    actionKey: "externalMcp.add",
    expectModal: true,
  })

  // 8. Verify followed back-trail semantics on mobile: moveTo("mcp", "missing") uses common.back and returns to origin.
  if (!wide()) {
    const origin: Section = "agents"
    openSettings(origin)
    await quiet()
    moveTo("mcp", "missing-mcp")
    await quiet()
    const backBtn = visible<HTMLButtonElement>(
      `.detail-card .detail-header button[aria-label="${t("common.back")}"]`,
    )[0]
    check(!!backBtn, "Followed empty detail uses backLabel (common.back)")
    backBtn.click()
    await quiet()
    check(registry.get(section) === origin, "Clicking ToList on followed empty detail returns to previous trail entry")
  }
})
