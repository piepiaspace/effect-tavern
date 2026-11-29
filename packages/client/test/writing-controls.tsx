import { render } from "@solidjs/web"
import type { createAgent } from "@ui-sdk/solid/agent"
import { flush, Show } from "solid-js"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import {
  activeOf,
  card,
  cards,
  locals,
  log,
  packs,
  registry,
  stories,
  tabs,
  type StoryRow,
  type Pack,
} from "../src/store.ts"
import { CardPage } from "../src/card.tsx"
import { t } from "../src/i18n.ts"
import { getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { edit } from "../src/tabs.ts"
import { WritingPage } from "../src/writing.tsx"
import { quiet, tracked } from "./settle.ts"

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error(why)
}

/** Drive the real writing page through the public agent actions in both the shared-controls and phone fixtures. */
export async function verifyWritingControls(agent: ReturnType<typeof createAgent>, host: HTMLElement) {
  const originalFetch = globalThis.fetch
  let asset: Card = {
    id: "blank",
    title: "渡口",
    fiction: [],
    greetings: [],
    guard: [],
    lore: [],
    rules: { fields: [], actions: [] },
    products: [{ id: "notes", role: "chronicle", shape: { kind: "text" }, text: "Record events.", on: false }],
  }
  const shared: Pack = {
    id: "starter",
    name: "渡口",
    default: true,
    entries: [
      { id: "one", text: "First.", activation: "always" },
      { id: "two", text: "Second.", activation: "always" },
    ],
  }
  let library = [shared]
  let saved: Local = { id: "local", card: "blank", name: "渡口", tags: ["原标签"] }
  let storyRow: StoryRow = {
    id: 3,
    card: "blank",
    title: null,
    starred: false,
    pack: null,
    persona: null,
    updated: 0,
    turns: 0,
    last: null,
    busy: null,
  }
  let free = false
  const view = (inStory: boolean) => {
    const id = inStory ? storyRow.pack : free || saved.pack === undefined ? shared.id : saved.pack
    const pack = library.find((p) => p.id === id)
    const { meta, ...projection } = cardView(asset, { pack, local: saved })
    return {
      ...meta,
      ...projection,
      pack: pack?.id ?? null,
      local: saved,
      origin: { via: free ? ("builtin" as const) : ("file" as const) },
      persona: null,
      personaChoice: "none" as const,
      follows: null,
    }
  }
  const listing = () => ({ current: 3, stories: [storyRow] })
  registry.set(stories, listing())
  registry.set(log, L.of())
  registry.set(card, view(false))
  registry.set(cards, [view(false)])
  registry.set(packs, library)
  registry.set(locals, { blank: saved })
  edit({ card: "blank", story: 3, page: "writing", under: ["card"] })

  const writes: { path: string; body: Record<string, unknown> }[] = []
  let failFork = false
  globalThis.fetch = tracked(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : input, location.href).pathname.replace(/^.*?\/api/, "")
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    if (init?.method && init.method !== "GET") writes.push({ path, body })
    if (init?.method === "PUT" && path === "/cards/blank/local/pack") {
      saved = { ...saved, pack: body.pack }
      if (body.reuseStory === 3) storyRow = { ...storyRow, pack: body.pack === undefined ? shared.id : body.pack }
      return Response.json(saved)
    }
    if (init?.method === "PUT" && path === "/stories/3") {
      if (body.useCardPack) storyRow = { ...storyRow, pack: view(false).pack }
      else if (body.followPack || "pack" in body)
        storyRow = { ...storyRow, pack: body.followPack ? shared.id : body.pack }
      return Response.json(listing())
    }
    if (path === "/cards/blank/toggle") {
      asset = { ...asset, products: asset.products!.map((p) => ({ ...p, on: body.enabled })) }
      return Response.json({ ok: true })
    }
    if (path === "/packs/starter/toggle") {
      library = library.map((p) => ({
        ...p,
        entries: p.entries?.map((e) => (e.id === body.id ? { ...e, enabled: body.enabled } : e)),
      }))
      return Response.json({ ok: true })
    }
    if (path === "/packs/starter/fork") {
      if (failFork) return Response.json({ error: "injected fixture failure" }, { status: 409 })
      const copy = { ...shared, id: "copy", name: "独立副本", default: false }
      library = [shared, copy]
      if (body.card) saved = { ...saved, pack: copy.id }
      if (body.story === 3 || body.reuseStory === 3) storyRow = { ...storyRow, pack: copy.id }
      return Response.json(copy)
    }
    if (path.endsWith("/whole")) return Response.json({ card: asset, rev: "1" })
    if (path === "/cards/blank") return Response.json(view(false))
    if (path === "/nodes") return Response.json({ head: null, nodes: [] })
    if (path === "/turn") return new Response(null, { status: 204 })
    if (path === "/card") return Response.json(view(true))
    if (path === "/cards") return Response.json([view(false)])
    if (path === "/packs") return Response.json(library)
    if (path === "/stories") return Response.json(listing())
    if (path === "/cards/blank/local") return Response.json(saved)
    return Response.json([])
  })
  const dispose = render(
    () => (
      <Show when={activeOf(tabs()).page === "card"} fallback={<WritingPage />}>
        <CardPage />
      </Show>
    ),
    host,
  )
  const act = async (ref: string, action: string, ...args: unknown[]) => {
    const res = await agent.act({ steps: [{ ref, action, args }] })
    check(res.ok, `${ref} ${action}: ${res.error?.message}`)
    await quiet()
  }
  const choose = async (label: string) => {
    await act(t("writing.pickPack"), "press")
    await act(t("writing.packChoices"), "setValue", label)
  }
  const last = () => writes.at(-1)!
  try {
    flush()
    await quiet()
    check(host.scrollWidth <= innerWidth, "writing page fits the viewport")
    const labels = agent
      .snapshot()
      .filter((e) => !e.offPage)
      .map((e) => e.label ?? "")
    const readLabels = labels.filter((label) => label.startsWith(t("writing.readAsset", { name: "" })))
    const toggles = labels.filter((label) => label.startsWith(t("writing.toggleAsset", { name: "" })))
    check(
      readLabels.length === 3 && toggles.length === 3 && new Set([...readLabels, ...toggles]).size === 6,
      "every unnamed pack and shelf asset has distinct read and toggle controls",
    )
    const shelfName = t("writing.fromCard", { name: asset.title! })
    const packName = t("writing.fromPack", { name: shared.name })
    await act(
      readLabels.find((l) => l.includes(shelfName))!,
      "press",
    )
    check(
      document.querySelector(".writing-body")?.textContent === "Record events." && !writes.length,
      "reads the card body without writing",
    )
    await act(t("prompts.untitled"), "setOpen", false)
    await act(
      toggles.find((l) => l.includes(shelfName))!,
      "setChecked",
      true,
    )
    check(
      last().path === "/cards/blank/toggle" && last().body.id === "notes" && asset.products![0].on,
      "shelf switch writes to its card",
    )
    await act(toggles.filter((l) => l.includes(packName))[1], "setChecked", false)
    check(
      last().path === "/packs/starter/toggle" && last().body.id === "two",
      "same-source unnamed switch resolves to its ID",
    )
    failFork = true
    await act(t("writing.forkCard"), "press")
    check(host.querySelector("[role=alert]")?.textContent === t("writing.forkFailed"), "fork rejection is localized")
    failFork = false
    await act(t("writing.forkCard"), "press")
    check(
      last().body.card === "blank" &&
        last().body.reuseStory === 3 &&
        last().body.fallbackName === t("packs.newPack") &&
        saved.pack === "copy" &&
        storyRow.pack === "copy",
      "card fork updates the reusable empty story",
    )
    await choose(t("writing.noPack"))
    check(
      saved.pack === null && storyRow.pack === null && saved.tags?.[0] === "原标签",
      "bare card preference reaches its empty story",
    )
    await choose(t("writing.followPack"))
    check(
      !("pack" in last().body) && last().body.reuseStory === 3 && storyRow.pack === shared.id,
      "card follow resolves on the server for the empty story",
    )
    await act(t("promptTree.preview"), "press")
    check(getPromptTreeMemory(activeOf(tabs()).id)?.storyId === undefined, "card preview resolves the card preference")
    edit({ page: "writing", under: ["reader"] })
    registry.set(card, view(true))
    await quiet()
    await choose(t("writing.useDefault"))
    check(
      last().path === "/stories/3" && last().body.followPack === true && !("pack" in last().body),
      "story default requests server resolution",
    )
    await act(t("writing.forkStory"), "press")
    check(
      last().body.story === 3 && saved.pack === undefined && storyRow.pack === "copy",
      "story fork affects only its story",
    )
    await act(t("promptTree.preview"), "press")
    check(
      getPromptTreeMemory(activeOf(tabs()).id)?.storyId === 3,
      "reader preview uses the story, including a zero-node one",
    )
    free = true
    edit({ page: "writing", story: null, under: ["home"] })
    registry.set(card, view(false))
    await quiet()
    check(
      !host.querySelector(`[aria-label="${t("writing.pickPack")}"]`) &&
        !host.textContent.includes(t("writing.forkCard")),
      "no unused preference or fork on the builtin card before creation",
    )
    edit({ story: 3, page: "writing", under: ["reader"] })
    registry.set(card, view(true))
    await quiet()
    await choose(t("writing.noPack"))
    check(last().path === "/stories/3" && storyRow.pack === null, "free chat story independently chooses bare play")
    free = false
    registry.set(card, view(false))
    edit({ page: "card", under: [] })
    await quiet()
    check(
      storyRow.pack === null && registry.get(card)?.pack === shared.id,
      "card preview differs from the old empty story",
    )
    await act(t("card.begin"), "press")
    check(
      writes.some((w) => w.path === "/stories/3" && w.body.useCardPack === true) &&
        storyRow.pack === shared.id &&
        activeOf(tabs()).page === "reader",
      "Begin refreshes a reused empty story from the card preference, even without an opening",
    )
  } finally {
    dispose()
    globalThis.fetch = originalFetch
  }
}
