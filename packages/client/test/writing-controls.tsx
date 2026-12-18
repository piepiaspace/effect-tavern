import { CardId, PackId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import type { createAgent } from "@ui-sdk/solid/agent"
import { flush, Show } from "solid-js"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { PIPELINE_STAGES, type PipelineStage, standingPlan } from "@effect-tavern/runtime/src/plan.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import { windowBudget } from "@effect-tavern/runtime/src/budget.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { activeOf, tabs } from "../src/tab-state.ts"
import { card } from "../src/card-view.ts"
import { cards, locals, packs, stories, type Pack } from "../src/library.ts"
import { log } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { CardPage } from "../src/card.tsx"
import { t } from "../src/i18n.ts"
import { getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { edit } from "../src/tabs.ts"
import { WritingPage } from "../src/writing.tsx"
import { makeStoryRow } from "./fixtures.ts"
import { quiet, tracked, until, withheld } from "./settle.ts"

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error(why)
}

/** Drive the real writing page through the public agent actions in both the shared-controls and phone fixtures. */
export async function verifyWritingControls(agent: ReturnType<typeof createAgent>, host: HTMLElement) {
  const originalFetch = globalThis.fetch
  let asset: Card = {
    id: CardId.make("blank"),
    title: "渡口",
    fiction: [{ id: "secret-scene", text: "Hidden card fiction." }],
    greetings: [],
    guard: [],
    lore: [{ id: "secret", text: "Hidden lore reveal." }],
    theaters: [{ id: ProductId.make("notes"), text: "Record events.", on: false }],
  }
  const shared: Pack = {
    id: PackId.make("starter"),
    name: "渡口",
    default: true,
    entries: [
      { id: "length", title: "Short", text: "Brief.", tag: "length", activation: "always" },
      { id: "one", title: "Slow", text: "First {{place}}.", tag: "perspective", activation: "always" },
      { id: "invisible", title: "幕后", text: "Untagged instruction.", activation: "always" },
      { id: "agency", title: "Ask", text: "Ask first.", tag: "agency", activation: "always" },
      { id: "tempo", title: "Listen", text: "Use sound.", tag: "echo", activation: "always" },
      { id: "two", title: "Quick", text: "Second.", tag: "perspective", enabled: false, activation: "always" },
    ],
    names: { place: "渡口" },
    lexicon: [{ id: "ban", pattern: "Hidden ban." }],
    theaters: [
      { id: ProductId.make("notes"), text: "Shadowed notes." },
      ...Array.from({ length: 9 }, (_, i) => ({
        id: ProductId.make("item-" + i),
        label: "记事 " + i,
        text: "Theater body " + i,
        on: i === 0,
      })),
    ],
  }
  let library = [shared, { id: PackId.make("other"), name: "备选包" }]
  let saved: Local = { id: "local", card: CardId.make("blank"), name: "渡口", tags: ["原标签"] }
  let storyRow: StoryRow = makeStoryRow({
    id: StoryId.make(3),
    card: CardId.make("blank"),
    updated: 0,
  })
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
      // the story's plan as the server resolves it, the story's policy over the card's default
      ...(inStory && { plan: standingPlan({ story: storyRow.policy ?? undefined }) }),
    }
  }
  const listing = () => ({ current: storyRow.id, stories: [storyRow] })
  registry.set(stories, listing())
  registry.set(log, L.of())
  registry.set(card, view(false))
  registry.set(cards, [view(false)])
  registry.set(packs, library)
  registry.set(locals, { blank: saved })
  edit({ card: CardId.make("blank"), story: StoryId.make(3), page: "writing", under: ["card"] })

  const writes: { path: string; body: Record<string, unknown> }[] = []
  const reads: string[] = []
  let nextEntryWrite: Promise<boolean> | undefined
  let nextProductWrite: Promise<boolean> | undefined
  const productWrites: Promise<boolean>[] = [] // replies for the next product writes, in order
  const held = async (kind: unknown) => {
    if (kind !== "entries" && productWrites.length) return withheld(productWrites.shift()!)
    const reply = kind === "entries" ? nextEntryWrite : nextProductWrite
    if (!reply) return true
    if (kind === "entries") nextEntryWrite = undefined
    else nextProductWrite = undefined
    return withheld(reply)
  }
  globalThis.fetch = tracked(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : input, location.href).pathname.replace(/^.*?\/api/, "")
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    if (init?.method && init.method !== "GET") writes.push({ path, body })
    else reads.push(path)
    if (init?.method === "PUT" && path === "/cards/blank/local/names") {
      saved = { ...saved, names: body.names }
      return Response.json(saved)
    }
    if (init?.method === "PUT" && path === "/cards/blank/local/pack") {
      saved = { ...saved, pack: body.pack }
      if (body.reuseStory === 3) storyRow = { ...storyRow, pack: body.pack === undefined ? shared.id : body.pack }
      return Response.json(saved)
    }
    if (init?.method === "PUT" && path === "/stories/3") {
      if (body.useCardPack) storyRow = { ...storyRow, pack: view(false).pack }
      return Response.json(listing())
    }
    if (init?.method === "PATCH" && path === "/stories/3") {
      if ("pack" in body) storyRow = { ...storyRow, pack: body.pack }
      if ("policy" in body) storyRow = { ...storyRow, policy: body.policy }
      if ("budget" in body) storyRow = { ...storyRow, budget: body.budget }
      return Response.json({ story: storyRow })
    }
    if (path === "/cards/blank/toggle") {
      if (!(await held(body.kind))) return new Response(null, { status: 503 })
      asset = { ...asset, theaters: asset.theaters!.map((p) => (p.id === body.id ? { ...p, on: body.enabled } : p)) }
      return Response.json({ ok: true, card: view(false) })
    }
    if (path === "/packs/starter/toggle") {
      if (!(await held(body.kind))) return new Response(null, { status: 503 })
      library = library.map((p) => {
        if (p.id !== shared.id) return p
        if (body.kind === "entries") {
          const target = p.entries?.find((e) => e.id === body.id)
          const tag = body.enabled ? target?.tag : undefined
          return {
            ...p,
            entries: p.entries?.map((e) =>
              e.id === body.id ? { ...e, enabled: body.enabled } : tag && e.tag === tag ? { ...e, enabled: false } : e,
            ),
          }
        }
        return {
          ...p,
          theaters: p.theaters?.map((theater) => (theater.id === body.id ? { ...theater, on: body.enabled } : theater)),
        }
      })
      return Response.json({ ok: true, pack: library.find((p) => p.id === "starter") })
    }
    if (path === "/budget")
      return Response.json({ budget: windowBudget({}, { story: storyRow.budget }), cut: { tokens: 0 } })
    if (path === "/cards/blank") return Response.json(view(false))
    if (path === "/nodes") return Response.json({ head: null, nodes: [] })
    if (path === "/turn") return new Response(null, { status: 204 })
    if (path === "/card") return Response.json(view(true))
    if (path === "/cards") return Response.json([view(false)])
    if (path === "/packs") return Response.json(library)
    if (path === "/stories") return Response.json(listing())
    if (path === "/cards/blank/local") return Response.json(saved)
    if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
    return Response.json([])
  })
  host.style.cssText = "display:flex; flex-direction:column; height:100dvh; width:100%"
  const dispose = render(
    () => (
      <>
        <header class="shell-top" />
        <div class="canvas">
          <aside class="side" />
          <div class="stage">
            <section class="stage-card">
              <Show when={activeOf(tabs()).page === "card"} fallback={<WritingPage />}>
                <CardPage />
              </Show>
            </section>
          </div>
        </div>
      </>
    ),
    host,
  )
  const act = async (ref: string, action: string, ...args: unknown[]) => {
    const res = await agent.act({ steps: [{ ref, action, args }] })
    check(res.ok, `${ref} ${action}: ${res.error?.message}`)
    await quiet()
  }
  const openPicker = async () => {
    await act(t("writing.pickPack"), "press")
    return [...document.querySelectorAll('.writing-pick[role="option"]')].map((n) => n.textContent)
  }
  const choose = async (label: string) => {
    await openPicker()
    await act(t("writing.packChoices"), "setValue", label)
  }
  const last = () => writes.at(-1)!
  const groups = () => Array.from(host.querySelectorAll(".sw-card"))
  const groupTexts = () =>
    groups().map((group) => [...group.querySelectorAll(".sw-sentence")].map((n) => n.textContent).join("/"))
  const flip = async (name: string) => {
    const pill = Array.from(host.querySelectorAll<HTMLButtonElement>(".sw-rail button")).find(
      (b) => b.textContent === name,
    )
    check(pill, "palette entry " + name)
    await act(pill.getAttribute("aria-label")!, "setPressed", pill.getAttribute("aria-pressed") !== "true")
  }
  const output = (name: string, role: "read" | "toggle") => {
    const row = [...host.querySelectorAll(".wprod-row")].find(
      (n) => n.querySelector(".wprod-title")?.textContent === name,
    )
    const label = row?.querySelector(role === "read" ? ".edit-product" : "[role=switch]")?.getAttribute("aria-label")
    check(label, role + " control for " + name)
    return label
  }
  try {
    flush()
    await quiet()
    const page = host.querySelector<HTMLElement>(".wpage")!
    const stage = host.querySelector<HTMLElement>(".stage-card")!
    check(
      Math.abs(page.getBoundingClientRect().width - stage.clientWidth) < 1 && page.scrollWidth <= page.clientWidth,
      `writing page fits the stage (${page.clientWidth}/${page.scrollWidth}/${stage.clientWidth})`,
    )
    const left = host.querySelector(".wleft")!.getBoundingClientRect()
    const right = host.querySelector(".woutputs")!.getBoundingClientRect()
    if (innerWidth === 1280) {
      check(
        getComputedStyle(page).overflowY === "hidden" &&
          left.right <= right.left &&
          right.bottom <= stage.getBoundingClientRect().bottom + 1,
        "desktop columns and last output page fit the fixed stage",
      )
    } else if (innerWidth === 390) {
      check(
        getComputedStyle(page).overflowY === "auto" && right.top >= left.bottom,
        "phone stacks outputs below the scrollable palette",
      )
    }
    check(
      groups()
        .map((g) => g.querySelector(".sw-title")?.textContent)
        .join("/") === "叙事视角/开头衔接/代写边界/单轮篇幅",
      "palette groups have a fixed order independent of the file",
    )
    check(
      groups()[0].querySelector(".sw-rail")?.textContent === "SlowQuick",
      "interleaved entries keep their order within a tag",
    )
    check(
      groupTexts().join("|") === "First 渡口.|Use sound.|Ask first.|Brief.",
      "only enabled wording is shown with name expansion",
    )
    for (const forbidden of [
      "Hidden card fiction.",
      "Hidden lore reveal.",
      "Hidden ban.",
      "Untagged instruction.",
      "Shadowed notes.",
    ])
      check(!page.textContent.includes(forbidden), "hidden writing content leaked: " + forbidden)
    const quick = groups()[0].querySelector<HTMLButtonElement>(".sw-rail button:last-child")!
    const quickLabel = quick.getAttribute("aria-label")!
    const slowLabel = groups()[0].querySelector(".sw-rail button")!.getAttribute("aria-label")!
    const positions = () =>
      groups()
        .map((g) => g.getBoundingClientRect().top)
        .join("/")
    const before = positions()
    const held = Promise.withResolvers<boolean>()
    nextEntryWrite = held.promise
    const readStart = reads.length
    const outputChanges: MutationRecord[] = []
    const observer = new MutationObserver((changes) => outputChanges.push(...changes))
    observer.observe(host.querySelector(".woutputs")!, { attributes: true, childList: true, subtree: true })
    try {
      const rapid = await agent.act({
        steps: [
          { ref: quickLabel, action: "setPressed", args: [true] },
          { ref: slowLabel, action: "setPressed", args: [true] },
          { ref: quickLabel, action: "setPressed", args: [true] },
        ],
      })
      flush()
      check(rapid.ok && groupTexts()[0] === "Second.", "rapid exclusive switches update the preview before a reply")
      check(!host.querySelector(".sw-rail button:disabled"), "other palette controls stay available")
      check(before === positions(), "changing the preview keeps every group in place")
    } finally {
      held.resolve(true)
      await quiet()
      observer.disconnect()
    }
    check(outputChanges.length === 0, "a palette edit leaves the output DOM untouched")
    check(
      reads.slice(readStart).every((path) => path === "/cards/blank"),
      "only the card projection is refreshed",
    )
    check(
      writes
        .slice(-3)
        .map((w) => [w.body.id, w.body.enabled].join(":"))
        .join("/") === "two:true/one:true/two:true",
      "all three exclusive switches persist in order",
    )
    const failed = Promise.withResolvers<boolean>()
    nextEntryWrite = failed.promise
    try {
      const result = await agent.act({ steps: [{ ref: quickLabel, action: "setPressed", args: [false] }] })
      check(result.ok && groupTexts()[0] === "", "the pending clear has immediate feedback")
    } finally {
      failed.resolve(false)
      await quiet()
    }
    check(
      groupTexts()[0] === "Second." && host.querySelector('[role="alert"]'),
      "a failed edit restores the confirmed switch and preview",
    )
    await flip("Quick")
    check(groupTexts().join("|") === "|Use sound.|Ask first.|Brief.", "clicking the active tab clears the group")
    await flip("Slow")
    const previewBtn = groups()[0].querySelector<HTMLButtonElement>(".sw-preview-btn")!
    check(previewBtn, "active palette entry exposes a preview button")
    await act(previewBtn.getAttribute("aria-label")!, "press")
    check(
      document.querySelector(".writing-body")?.textContent === "First 渡口." &&
        document.querySelector("[role=dialog]")?.textContent.includes(t("promptTree.jumpEditor")),
      "clicking the palette preview opens the full wording and editor link",
    )
    await act("Slow", "setOpen", false)
    const stageRow = (stage: PipelineStage) => `${t("policy.title")} · ${t(`policy.${stage}`)}`
    check(!host.querySelector("#writing-policy"), "the story's stage policy is hidden outside a story")
    check(!host.querySelector("#writing-budget"), "the story's context budget is hidden outside a story")
    const rowOf = (name: string) =>
      [...host.querySelectorAll<HTMLElement>(".wprod-row")].find(
        (n) => n.querySelector(".wprod-title")?.textContent === name,
      )!
    const checked = (name: string) => rowOf(name).querySelector("[role=switch]")?.getAttribute("aria-checked")
    const count = () => host.querySelector(".woutputs-title .tag")?.textContent
    const locked = () =>
      [...host.querySelectorAll(":disabled")].filter((n) => !n.closest(".wprod-pager")).map((n) => n.outerHTML)
    // Every geometry read of a palette pill: the rails re-measure only for a new active entry or entry order.
    const offsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft")!
    let railReads = 0
    Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.closest(".sw-rail")) railReads++
        return offsetLeft.get!.call(this)
      },
    })
    const leftChanges: MutationRecord[] = []
    const leftObserver = new MutationObserver((changes) => leftChanges.push(...changes))
    try {
      leftObserver.observe(host.querySelector(".wleft")!, {
        attributes: true,
        childList: true,
        subtree: true,
        characterData: true,
      })
      const countBefore = count()
      const outputHeld = Promise.withResolvers<boolean>()
      nextProductWrite = outputHeld.promise
      try {
        const flipped = await agent.act({
          steps: [{ ref: output("记事 1", "toggle"), action: "setChecked", args: [true] }],
        })
        flush()
        check(
          flipped.ok &&
            checked("记事 1") === "true" &&
            rowOf("记事 1").dataset.off === undefined &&
            countBefore === "1 / 10" &&
            count() === "2 / 10",
          `an output switch, its row and the count flip before the reply (${checked("记事 1")}, ${count()})`,
        )
        check(locked().length === 0, "nothing on the page is disabled while an output write is out: " + locked())
      } finally {
        outputHeld.resolve(true)
        await quiet()
      }
      check(checked("记事 1") === "true" && count() === "2 / 10", "the confirmed output stays on")
      check(leftChanges.length === 0, `an output toggle leaves the left column untouched (${leftChanges.length})`)
      leftObserver.disconnect()
      registry.update(packs, (list) =>
        list.map((p) => (p.id === shared.id ? { ...p, lexicon: [{ id: "ban", pattern: "Other ban." }] } : p)),
      )
      registry.set(card, view(false))
      await quiet()
      check(railReads === 0, `outputs and banned words never re-measure the palette rails (${railReads} reads)`)
      await flip("Quick")
      check(railReads > 0, "a new active entry re-measures its rail")
      await flip("Slow")
    } finally {
      leftObserver.disconnect()
      Object.defineProperty(HTMLElement.prototype, "offsetLeft", offsetLeft)
    }
    const outputFails = Promise.withResolvers<boolean>()
    nextProductWrite = outputFails.promise
    try {
      const flipped = await agent.act({
        steps: [{ ref: output("记事 1", "toggle"), action: "setChecked", args: [false] }],
      })
      flush()
      check(flipped.ok && checked("记事 1") === "false" && count() === "1 / 10", "the pending clear shows at once")
    } finally {
      outputFails.resolve(false)
      await quiet()
    }
    check(
      checked("记事 1") === "true" &&
        checked("记事 0") === "true" &&
        count() === "2 / 10" &&
        host.querySelector('[role="alert"]')?.textContent === t("writing.saveFailed"),
      "a failed output write rolls back that switch alone and shows the alert",
    )
    await act(output("记事 1", "toggle"), "setChecked", false)
    check(checked("记事 1") === "false" && !host.querySelector('[role="alert"]'), "the next toggle clears the alert")
    // Three rapid clicks on one switch: the writes go out one after another, the card is read once after the last
    // has landed, and the switch shows the last ask throughout.
    {
      const replies = [0, 1, 2].map(() => Promise.withResolvers<boolean>())
      productWrites.push(...replies.map((r) => r.promise))
      const cardReads = () => reads.filter((path) => path === "/card" || path === "/cards/blank").length
      const readsBefore = cardReads()
      const shownStates: (string | null)[] = []
      const sw = rowOf("记事 2").querySelector("[role=switch]")!
      const watch = new MutationObserver(() => shownStates.push(sw.getAttribute("aria-checked")))
      watch.observe(sw, { attributes: true, attributeFilter: ["aria-checked"] })
      try {
        const label = output("记事 2", "toggle")
        const rapid = await agent.act({
          steps: [
            { ref: label, action: "setChecked", args: [true] },
            { ref: label, action: "setChecked", args: [false] },
            { ref: label, action: "setChecked", args: [true] },
          ],
        })
        flush()
        check(rapid.ok && checked("记事 2") === "true", "three rapid clicks show the last ask at once")
        for (const [i, reply] of replies.entries()) {
          check(cardReads() === readsBefore, `no card read while a later write is queued (${i})`)
          reply.resolve(true)
          await quiet()
          check(checked("记事 2") === "true", `the switch holds the last ask after write ${i + 1}`)
        }
      } finally {
        for (const reply of replies) reply.resolve(true)
        await quiet()
        watch.disconnect()
      }
      check(cardReads() === readsBefore + 1, `one card read after the last write (${cardReads() - readsBefore})`)
      check(shownStates.join("/") === "true/false/true", `the switch never flicks back (${shownStates.join("/")})`)
      await act(output("记事 2", "toggle"), "setChecked", false)
    }
    const firstPage = host.querySelector(".wprod-page-num")?.textContent
    check(firstPage?.startsWith("1 / "), "additional outputs have a pager")
    await act(t("packs.tabProducts"), "next")
    check(host.querySelector(".wprod-page-num")?.textContent.startsWith("2 / "), "next moves one page")
    await act(t("packs.tabProducts"), "previous")
    check(host.querySelector(".wprod-page-num")?.textContent === firstPage, "previous restores first page")
    const unnamed = t("prompts.untitled")
    await act(output(unnamed, "read"), "press")
    check(
      document.querySelector(".writing-body")?.textContent === "Record events.",
      "shelf-owned output reads the winning card body",
    )
    check(
      !document.querySelector("[role=dialog]")?.textContent.includes(t("promptTree.jumpEditor")),
      "shelf-owned output keeps editor link hidden",
    )
    await act(unnamed, "setOpen", false)
    await act(output(unnamed, "toggle"), "setChecked", true)
    check(
      last().path === "/cards/blank/toggle" && last().body.id === "notes" && asset.theaters![0].on,
      "shelf switch writes to its card",
    )
    await act(t("prompts.filterLabel"), "setValue", t("writing.filterActive"))
    check(
      host.querySelectorAll(".wprod-row").length === 2 && !host.querySelector(".wprod-pager"),
      "active filter counts only the two enabled outputs",
    )
    await act(output("记事 0", "read"), "press")
    check(
      document.querySelector(".writing-body")?.textContent === "Theater body 0" &&
        document.querySelector("[role=dialog]")?.textContent.includes(t("promptTree.jumpEditor")),
      "pack-owned output shows its text and editor link",
    )
    await act("记事 0", "setOpen", false)
    await act(output("记事 0", "toggle"), "setChecked", false)
    check(
      last().path === "/packs/starter/toggle" &&
        last().body.id === "item-0" &&
        host.querySelectorAll(".wprod-row").length === 1,
      "pack toggle refreshes active filter",
    )
    await act(t("prompts.filterLabel"), "setValue", t("prompts.filterAll"))
    await choose(t("writing.noPack"))
    check(
      saved.pack === null && storyRow.pack === null && saved.tags?.[0] === "原标签",
      "bare card preference reaches its empty story",
    )
    await choose([t("writing.followPack"), shared.name].join(" "))
    check(
      !("pack" in last().body) && last().body.reuseStory === 3 && storyRow.pack === shared.id,
      "card follow resolves on the server for the empty story",
    )
    await act(t("promptTree.preview"), "press")
    check(getPromptTreeMemory(activeOf(tabs()).id)?.storyId === undefined, "card preview resolves the card preference")
    edit({ page: "writing", under: ["reader"] })
    registry.set(card, view(true))
    await quiet()
    const segment = (stage: PipelineStage) => host.querySelector<HTMLElement>(`[aria-label="${stageRow(stage)}"]`)
    const row = (stage: PipelineStage) => segment(stage)!.closest("li")!
    check(
      PIPELINE_STAGES.every((stage) => row(stage).dataset.from === "default" && row(stage).dataset.runs === "true") &&
        segment("dream")!.textContent.includes(`${t("policy.default")} · ${t("policy.on")}`) &&
        storyRow.policy === null,
      "a story's stage policy shows every stage following, each with what decides it and whether it runs",
    )
    await act(stageRow("record"), "setValue", t("policy.on"))
    check(JSON.stringify(storyRow.policy) === '{"record":true}', "forcing record writes the story's policy whole")
    await act(stageRow("offstage"), "setValue", t("policy.off"))
    check(
      row("offstage").dataset.from === "story" &&
        row("dream").dataset.from === "unmet" &&
        row("dream").dataset.runs === "false" &&
        segment("dream")!.textContent.includes(`${t("policy.unmet")} · ${t("policy.off")}`),
      "a closed offstage leaves dream nothing to work on: the row says so as its plan resolves it",
    )
    await act(stageRow("dream"), "setValue", t("policy.on"))
    check(
      JSON.stringify(storyRow.policy) === '{"record":true,"offstage":false,"dream":true}' &&
        row("dream").dataset.from === "unmet",
      "dream stays the player's to pick: forced on with offstage closed, it still reads unmet",
    )
    for (const stage of ["offstage", "record", "dream"] as const)
      await act(stageRow(stage), "setValue", t("policy.card"))
    check(storyRow.policy === null, "a policy handed back to the card stage by stage is none")
    const budgetLine = () => host.querySelector("#writing-budget")?.parentElement?.textContent ?? ""
    await act(t("budget.story"), "setValue", t("budget.model"))
    await until(() => budgetLine().includes(t("budget.byModel")))
    check(
      JSON.stringify(storyRow.budget) === '{"ceiling":null}' && budgetLine().includes(t("budget.byModel")),
      `a story leaves its window to the model: ${budgetLine()}`,
    )
    await act(t("budget.story"), "setValue", t("budget.install"))
    check(storyRow.budget === null, "a story handed back takes the install's ceiling")
    const items = await openPicker()
    check(
      items.length === 3 && !items.some((label) => label?.includes(t("writing.followPack"))),
      "a story offers only the library packs and bare play",
    )
    await act(t("writing.packChoices"), "setValue", "备选包")
    check(
      last().path === "/stories/3" && last().body.pack === "other" && saved.pack === undefined,
      "story writes one explicit pack without changing the card preference",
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
      !host.querySelector(`[aria-label="${t("writing.pickPack")}"]`),
      "no unused preference or fork on the builtin card before creation",
    )
    edit({ story: StoryId.make(3), page: "writing", under: ["reader"] })
    registry.set(card, view(true))
    await quiet()
    await choose(t("writing.noPack"))
    check(last().path === "/stories/3" && storyRow.pack === null, "free chat story independently chooses bare play")
    check(
      !reads.some((path) => path.endsWith("/whole")) && !writes.some((w) => w.path.endsWith("/fork")),
      "the writing stand uses the projection and never forks",
    )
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
