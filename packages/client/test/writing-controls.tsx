import { CardId, ModelId, PackId, ProductId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import type { createAgent } from "@ui-sdk/solid/agent"
import { createSignal, flush, Show } from "solid-js"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { PIPELINE_STAGES, type PipelineStage, standingLayers } from "@effect-tavern/runtime/src/plan.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import { APP_DEFAULT_RECENT_TOKENS, windowBudget } from "@effect-tavern/runtime/src/budget.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { NARRATOR, SWEEP, WORLDKEEPER } from "../src/agents.ts"
import { pickedAtom, section, taskAtom } from "../src/settings-navigation.ts"
import { activeOf, tabs } from "../src/tab-state.ts"
import { card } from "../src/card-view.ts"
import { agents, cards, locals, packs, stories, type Pack } from "../src/library.ts"
import { log, runPlan } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { CardPage } from "../src/card.tsx"
import { t } from "../src/i18n.ts"
import { close, takeWorkshopTarget } from "../src/pages.ts"
import { PolicyRows } from "../src/policy-fields.tsx"
import { getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { edit } from "../src/tabs.ts"
import { WritingPage } from "../src/writing.tsx"
import { outputLabel } from "../src/writing-outputs.tsx"
import { makeStoryRow, rolesOn, running } from "./fixtures.ts"
import { offGrid, overreach } from "./reach.ts"
import { quiet, tracked, withheld } from "./settle.ts"

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error(why)
}

/** Drive the real writing page through the public agent actions in both the shared-controls and phone fixtures. */
export async function verifyWritingControls(agent: ReturnType<typeof createAgent>, host: HTMLElement) {
  const outputProduct = (id: string, surface: "theater" | "composer" = "theater") => ({
    id: ProductId.make(id),
    surface,
    trigger: "demand" as const,
  })
  const expected = (key: Parameters<typeof t>[0]) => `${t(key)} · ${t("packs.manual")}`
  const media = {
    media: { illustrations: [{ theater: "illustration" }], bgm: { theater: "soundtrack" } },
  } satisfies Pick<CardView, "media" | "views">
  const consumed = {
    views: [{ id: "panel", consumes: ["view-data"] }],
  } as unknown as Pick<CardView, "media" | "views">
  check(
    outputLabel(outputProduct("illustration"), media) === expected("writing.kindIllustration"),
    "illustrations are labeled by their binding",
  )
  check(
    outputLabel(outputProduct("soundtrack"), media) === expected("writing.kindBgm"),
    "music is labeled by its binding",
  )
  check(
    outputLabel(outputProduct("view-data"), consumed) === expected("writing.kindView"),
    "view data is labeled by its consumer",
  )
  check(
    outputLabel(outputProduct("actions", "composer"), undefined) === expected("writing.kindComposer"),
    "composer products keep the action-options label",
  )
  check(
    outputLabel(outputProduct("aside"), undefined) === expected("writing.kindTheater"),
    "unbound products are theaters",
  )
  check(
    outputLabel({ id: ProductId.make("judged"), judge: "有心理波动？" }, undefined) ===
      `${t("writing.kindTheater")} · ${t("packs.onDemand")}`,
    "judged automatic products are labeled on-demand",
  )
  check(
    outputLabel({ id: ProductId.make("every") }, undefined) === `${t("writing.kindTheater")} · ${t("packs.everyTurn")}`,
    "unjudged automatic products are labeled every-turn",
  )

  const originalFetch = globalThis.fetch
  let asset: Card = {
    id: CardId.make("blank"),
    title: "渡口",
    pipeline: { lookup: false },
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
        ...(i === 1 && { trigger: "demand" as const }),
      })),
    ],
  }
  let library = [shared, { id: PackId.make("other"), name: "备选包" }]
  let saved: Local = { id: "local", card: CardId.make("blank"), name: "渡口", tags: ["原标签"] }
  let storyRow: StoryRow = makeStoryRow({
    id: StoryId.make(3),
    card: CardId.make("blank"),
    updated: 0,
    pack: shared.id, // as a new story takes the default
  })
  const view = (inStory: boolean) => {
    const id = inStory ? storyRow.pack : shared.id
    const pack = library.find((p) => p.id === id)
    const { meta, ...projection } = cardView(asset, { pack, local: saved })
    return {
      ...meta,
      ...projection,
      pack: pack?.id ?? null,
      local: saved,
      origin: { via: "file" as const },
      persona: null,
      personaChoice: "none" as const,
      follows: null,
      // the story's plan as the server resolves it, the story's policy over the card's default
      ...(inStory && {
        ...standingLayers({ card: asset.pipeline, story: storyRow.policy ?? undefined }),
        window: { budget: windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS }), cut: { tokens: 0, outside: 0 } },
      }),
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
  let policyWrite: Promise<void> | undefined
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
    if (init?.method === "POST" && path === "/stories") {
      storyRow = { ...storyRow, id: StoryId.make(4), pack: shared.id, policy: null }
      return Response.json(listing())
    }
    if (init?.method === "PUT" && /^\/stories\/\d+$/.test(path)) return Response.json(listing())
    if (init?.method === "PATCH" && /^\/stories\/\d+$/.test(path)) {
      if ("pack" in body) storyRow = { ...storyRow, pack: body.pack }
      if ("policy" in body && policyWrite) await withheld(policyWrite)
      if ("policy" in body) storyRow = { ...storyRow, policy: body.policy }
      if ("mediaAgents" in body) storyRow = { ...storyRow, mediaAgents: body.mediaAgents }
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
    if (path === "/cards/blank") return Response.json(view(false))
    if (path === "/nodes") return Response.json({ head: null, nodes: [] })
    if (path === "/turn") return new Response(null, { status: 204 })
    if (path === "/card") return Response.json(view(true))
    if (path === "/cards") return Response.json([view(false)])
    if (path === "/packs") return Response.json(library)
    if (path === "/agents") return Response.json(registry.get(agents))
    if (path === "/stories") return Response.json(listing())
    if (path === "/cards/blank/local") {
      if (init?.method === "PUT") saved = { ...saved, ...body }
      return Response.json(saved)
    }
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
  /** Who illustrates and voices a story: on the card's page its stories' default, in a story the card's choice until it
   *  has its own. Nothing of it makes the desktop page scroll. */
  const verifyMounts = async () => {
    const media = t("readings.media")
    const [illustrator, voice] = [t("agents.illustrator"), t("agents.voice")]
    const key = (what: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${media} · ${what}"]`)
    const still = (when: string) => {
      const column = host.querySelector<HTMLElement>(".wleft")!
      const pageEl = host.querySelector<HTMLElement>(".wpage")!
      check(
        pageEl.scrollWidth <= pageEl.clientWidth,
        `${when}: the page scrolls sideways: ${pageEl.scrollWidth} in ${pageEl.clientWidth}`,
      )
      if (innerWidth !== 1280) return
      check(
        column.scrollHeight <= column.clientHeight && pageEl.scrollHeight <= pageEl.clientHeight,
        `${when}: the desktop page has nothing to scroll: ${column.scrollHeight} in ${column.clientHeight}, ${pageEl.scrollHeight} in ${pageEl.clientHeight}`,
      )
    }
    const own = () => JSON.stringify(storyRow.mediaAgents)
    const stand = async (under: "card" | "reader") => {
      edit({ page: "writing", under: [under] })
      registry.set(card, view(under === "reader"))
      await quiet()
    }
    const had = registry.get(agents)
    registry.set(agents, rolesOn())
    await quiet()
    still("on the card's page")
    await act(`${media} · ${illustrator}`, "setPressed", true)
    check(
      JSON.stringify(saved.mediaAgents) === '["companion:illustrator"]' && saved.tags?.[0] === "原标签",
      `on the card's page it is the card's default, its tags kept: ${JSON.stringify(saved)}`,
    )
    check(own() === "null" && !key(t("policy.reset")), "and no story's own")
    await stand("reader")
    check(key(illustrator)?.ariaPressed === "true" && !key(t("policy.reset")), "a story begins with its card's")
    await act(`${media} · ${voice}`, "setPressed", true)
    check(own() === '["companion:illustrator","companion:voice"]', `one picked beside it is its own: ${own()}`)
    check(key(`${illustrator} · ${t("readings.noModel")}`), "one without a model says so, and is mounted all the same")
    still("with both mounted and neither set up")
    const unset = host.querySelector<HTMLButtonElement>(".unset-work")
    check(unset, "what has no model is counted once")
    unset.click()
    await quiet()
    const tasks = [...document.querySelectorAll<HTMLElement>(`ul[aria-label="${t("readings.noModel")}"] button`)]
    check(
      unset.textContent === t("agents.unsetTasks", { n: tasks.length }) &&
        [illustrator, voice].every((name) => tasks.some((el) => el.textContent?.includes(name))),
      `every task that would run is listed: ${unset.textContent}, ${tasks.map((el) => el.textContent).join()}`,
    )
    unset.click()
    await quiet()
    await act(`${media} · ${t("policy.reset")}`, "press")
    check(own() === "null" && !key(t("policy.reset")), `the card's choice is a key away: ${own()}`)
    await stand("card")
    await act(`${media} · ${illustrator}`, "setPressed", false)
    check(saved.mediaAgents?.length === 0, "and the card's is taken off on its page")
    registry.set(agents, had)
    await quiet()
    still("as the card has it")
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
    await verifyMounts()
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
      reads.slice(readStart).every((path) => path === "/card"),
      "only the empty story's card projection is refreshed",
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
    const rowOf = (name: string) =>
      [...host.querySelectorAll<HTMLElement>(".wprod-row")].find(
        (n) => n.querySelector(".wprod-title")?.textContent === name,
      )!
    const checked = (name: string) => rowOf(name).querySelector("[role=switch]")?.getAttribute("aria-checked")
    const count = () => host.querySelector(".woutputs-title span")?.textContent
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
    await act(t("promptTree.jumpEditor"), "press")
    check(activeOf(tabs()).page === "manuscript", "shelf-owned output opens its card's manuscript")
    const target = takeWorkshopTarget(CardId.make("blank"))
    check(target.tab === "products" && target.itemId === "notes", "the manuscript opens on that output")
    close()
    await quiet()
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
      last().path === "/stories/3" && storyRow.pack === null && saved.tags?.[0] === "原标签",
      "from the card's page the empty story Begin opens takes the pick",
    )
    await choose([shared.name, t("common.default")].join(" "))
    check(
      last().path === "/stories/3" && storyRow.pack === shared.id,
      "the default is picked for the empty story like any other pack",
    )
    await act(t("promptTree.preview"), "press")
    check(getPromptTreeMemory(activeOf(tabs()).id)?.storyId === 3, "the card page previews its empty story")
    edit({ page: "writing", under: ["reader"] })
    registry.set(card, view(true))
    await quiet()
    const segment = (stage: PipelineStage) => host.querySelector<HTMLButtonElement>(`[aria-label="${stageRow(stage)}"]`)
    const row = (stage: PipelineStage) => segment(stage)!.closest("li")!
    const restore = `${t("policy.title")} · ${t("policy.reset")}`
    const reset = () => host.querySelector(`[aria-label="${restore}"]`)
    const on = (stage: PipelineStage) => segment(stage)?.getAttribute("aria-checked") === "true"
    const policy = () => JSON.stringify(storyRow.policy)
    check(
      PIPELINE_STAGES.every((stage) => segment(stage)?.getAttribute("role") === "switch") &&
        !on("lookup") &&
        on("record") &&
        !reset(),
      "one switch a stage shows what is in force without redundant story overrides",
    )
    await act(stageRow("lookup"), "setChecked", true)
    check(policy() === '{"lookup":true}' && reset(), `the story turns on what the card turned off: ${policy()}`)
    const oldPlan = standingLayers({}).plan
    if ("stages" in oldPlan) registry.set(runPlan, oldPlan)
    const reply = Promise.withResolvers<void>()
    policyWrite = reply.promise
    try {
      await act(stageRow("record"), "setChecked", false)
      check(!on("record") && storyRow.policy?.record === undefined, "a pick shows at once, over the running plan")
    } finally {
      reply.resolve()
      policyWrite = undefined
      await quiet()
    }
    check(!on("record"), "a frozen turn cannot revert a saved pick")
    registry.set(runPlan, null)
    await act(stageRow("lookup"), "setChecked", false)
    check(policy() === '{"lookup":false,"record":false}', `a pick that matches the card is still one: ${policy()}`)
    check(!host.querySelector(".policy-stage button:not([role=switch])"), "a row holds its switch alone")
    await act(stageRow("polish"), "setChecked", false)
    await act(stageRow("polish"), "setChecked", true)
    check(policy() === '{"lookup":false,"record":false,"polish":true}', `polish can be asked for by name: ${policy()}`)
    edit({ page: "reader", under: [] })
    await quiet()
    edit({ page: "writing", under: ["reader"] })
    await quiet()
    check(row("polish").dataset.from === "story" && reset(), "opened again it is still declared")
    await act(stageRow("offstage"), "setChecked", false)
    check(
      row("offstage").dataset.from === "story" && row("dream").dataset.from === "unmet" && on("dream"),
      "a closed offstage keeps what dream is set to",
    )
    const refused = await agent.act({ steps: [{ ref: stageRow("dream"), action: "setChecked", args: [false] }] })
    check(
      segment("dream")!.disabled && !refused.ok && storyRow.policy?.dream === undefined,
      "holds its switch, and writes nothing for it",
    )
    await act(stageRow("offstage"), "setChecked", true)
    check(!segment("dream")!.disabled && on("dream"), "opened again it hands dream back as it was")
    await act(stageRow("dream"), "setChecked", false)
    await act(stageRow("offstage"), "setChecked", false)
    check(segment("dream")!.disabled && !on("dream"), "one turned off is held as well")
    await act(stageRow("offstage"), "setChecked", true)
    check(!on("dream") && storyRow.policy?.dream === false, "and comes back turned off")
    await act(stageRow("narrate"), "setChecked", false)
    check(!on("record"), "a stage without its ground still shows what it is set to")
    await act(stageRow("record"), "setChecked", true)
    check(on("record") && storyRow.policy?.record === true, "and can be set")
    await act(restore, "press")
    check(storyRow.policy === null && !reset() && !on("lookup"), "one press lets go of the story's whole policy")
    // what the outputs beside it leave the theaters stage to do by itself
    const idle = () => row("theater").querySelector(".policy-notice")?.textContent
    const dimmed = () => host.querySelectorAll(".policy-stage[data-quiet]").length
    check(idle() === undefined && dimmed() === 0, `an output of every turn leaves its row plain: ${idle()}`)
    await act(output(unnamed, "toggle"), "setChecked", false)
    check(on("theater") && idle() === t("policy.none") && dimmed() === 1, `with none on, the row says so: ${idle()}`)
    await act(output("记事 1", "toggle"), "setChecked", true)
    check(idle() === t("policy.manualOnly") && dimmed() === 1, `with one that waits for a hand, that: ${idle()}`)
    await act(stageRow("theater"), "setChecked", false)
    check(idle() === undefined && dimmed() === 0, "a stage turned off says nothing more")
    await act(restore, "press")
    // a stage that is on asks for a model while its own task has none, and its key leads to that task's settings
    const lacking = () =>
      PIPELINE_STAGES.filter((stage) => row(stage).querySelector('button.policy-notice[data-tone="warn"]')).join()
    check(lacking() === "", `with the roles unread nothing is said: ${lacking()}`)
    const pair = { provider: ProviderId.make("p"), model: ModelId.make("m") }
    registry.set(agents, rolesOn({ [NARRATOR]: running(pair, "narrate") }))
    await act(output(unnamed, "toggle"), "setChecked", true)
    const asked = PIPELINE_STAGES.filter((stage) => on(stage) && stage !== "narrate" && stage !== "record")
    check(asked.length > 2 && lacking() === asked.join(), `each that is on and has something to do asks: ${lacking()}`)
    check(!PIPELINE_STAGES.some((stage) => segment(stage)?.disabled), "and holds nothing back")
    registry.set(card, { ...view(true), state: { data: {}, initial: {} } } as unknown as CardView)
    await quiet()
    check(lacking().split(",").includes("record"), `a card with a state is settled, and asks: ${lacking()}`)
    for (const [stage, agent, work] of [
      ["record", WORLDKEEPER, "record"],
      ["polish", NARRATOR, "polish"],
      ["theater", WORLDKEEPER, "product"],
      ["offstage", SWEEP, "motifs"],
    ] as const) {
      await act(`${stageRow(stage)} · ${t("policy.pickModel")}`, "press")
      const at = [registry.get(section), registry.get(pickedAtom).agents, registry.get(taskAtom)[agent]]
      check(at.join() === ["agents", agent, work].join(), `the key of ${stage} leads to its task: ${at.join()}`)
      edit({ page: "writing", under: ["reader"] })
      await quiet()
    }
    registry.set(agents, [])
    registry.set(card, view(true))
    await quiet()
    const items = await openPicker()
    check(items.length === 3, "a story offers only the library packs and bare play")
    await act(t("writing.packChoices"), "setValue", "备选包")
    check(last().path === "/stories/3" && last().body.pack === "other", "story writes one explicit pack")
    await act(t("promptTree.preview"), "press")
    check(
      getPromptTreeMemory(activeOf(tabs()).id)?.storyId === 3,
      "reader preview uses the story, including a zero-node one",
    )
    edit({ story: StoryId.make(3), page: "writing", under: ["reader"] })
    registry.set(card, view(true))
    await quiet()
    await choose(t("writing.noPack"))
    check(last().path === "/stories/3" && storyRow.pack === null, "the story independently chooses bare play")
    check(
      !reads.some((path) => path.endsWith("/whole")) && !writes.some((w) => w.path.endsWith("/fork")),
      "the writing stand uses the projection and never forks",
    )
    edit({ page: "card", under: [] })
    await quiet()
    await act(t("card.begin"), "press")
    check(
      storyRow.pack === null && activeOf(tabs()).page === "reader",
      "Begin opens the empty story on the pack picked for it",
    )
    // A card with no stories yet can still pick a pack on Writing: it pre-attaches an empty story that Begin reuses.
    registry.set(stories, { current: null, stories: [] })
    registry.set(log, L.of())
    edit({ card: CardId.make("blank"), story: null, page: "writing", under: ["timeline", "card"] })
    registry.set(card, view(false))
    await quiet()
    await choose("备选包")
    check(
      activeOf(tabs()).page === "writing" &&
        activeOf(tabs()).story === StoryId.make(4) &&
        JSON.stringify(activeOf(tabs()).under) === '["card"]' &&
        storyRow.pack === "other" &&
        registry.get(card)?.pack === "other",
      "a pack picked with no story is kept on a new empty one, and the page shows it",
    )
    edit({ page: "card", under: [] })
    await quiet()
    await act(t("card.begin"), "press")
    check(
      activeOf(tabs()).page === "reader" &&
        activeOf(tabs()).story === StoryId.make(4) &&
        storyRow.pack === "other" &&
        writes.filter((w) => w.path === "/stories").length === 1,
      "Begin opens that story on the picked pack and makes no other",
    )
  } finally {
    dispose()
    globalThis.fetch = originalFetch
  }
  await verifyNotices(agent, host)
}

/** The flow with a key on every stage, as narrow as a 1280px window has it (the workshop's desk): each keeps to its row,
 *  no name is cut, and a press goes where the key leads, never to the switch. */
async function verifyNotices(agent: ReturnType<typeof createAgent>, host: HTMLElement) {
  const [noted, setNoted] = createSignal(false)
  const pressed: string[] = []
  const notice = (stage: PipelineStage) => ({
    label: "选模型",
    tone: "warn" as const,
    onAction: () => void pressed.push(stage),
  })
  const notices = Object.fromEntries(PIPELINE_STAGES.map((stage) => [stage, notice(stage)]))
  const dispose = render(
    () => (
      <div style={{ width: "min(526px, 100%)" }}>
        <PolicyRows
          label={t("policy.title")}
          scope="card"
          policy={{ polish: false }}
          notices={noted() ? notices : undefined}
          onPick={() => pressed.push("pick")}
        />
      </div>
    ),
    host,
  )
  try {
    await quiet()
    const boxes = () =>
      JSON.stringify([...host.querySelectorAll(".policy-stage, .switch")].map((el) => el.getBoundingClientRect()))
    const stood = boxes()
    check(!host.querySelector(".policy-notice"), "with nothing to say a row is its name and its switch")
    setNoted(true)
    await quiet()
    const keys = host.querySelectorAll("button.policy-notice").length
    check(keys === PIPELINE_STAGES.length - 1, `a key on every stage that is on, none on the one off: ${keys}`)
    check(boxes() === stood, "no row or switch moves for them")
    for (const label of host.querySelectorAll(".policy-stage-label"))
      check(label.scrollWidth <= label.clientWidth, `${label.textContent} is cut at ${label.clientWidth}px`)
    const stray = [...offGrid(host), ...overreach(host)]
    check(stray.length === 0, `the keys stand off the flow's grid: ${stray.join("; ")}`)
    const ref = `${t("policy.title")} · ${t("policy.dream")} · 选模型`
    const res = await agent.act({ steps: [{ ref, action: "press", args: [] }] })
    check(res.ok && pressed.join() === "dream", `a key leads where it says: ${pressed.join()} ${res.error?.message}`)
  } finally {
    dispose()
  }
}
