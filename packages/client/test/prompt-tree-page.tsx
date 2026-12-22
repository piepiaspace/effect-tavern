import { CardId, HatId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { previewNarrate } from "@effect-tavern/runtime/src/preview.ts"
import { windowBudget } from "@effect-tavern/runtime/src/budget.ts"
import { render } from "@solidjs/web"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { createSignal, flush } from "solid-js"
import { PromptTreePage } from "../src/prompt-tree.tsx"
import { t } from "../src/i18n.ts"
import { patchPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { SourceDetailCard } from "../src/request-view.tsx"
import { pickedAtom, section } from "../src/settings-navigation.ts"
import { cards, hats, stories } from "../src/library.ts"
import { log } from "../src/turn-state.ts"
import { page, tabs, type Tab } from "../src/tab-state.ts"
import { registry } from "../src/atom.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { timelineNode } from "./fixtures.ts"
import { quiet, tracked, until, defects } from "./settle.ts"
import "../src/app.css"

const post = globalThis.fetch
const failures: string[] = []
const card: Card = {
  id: CardId.make("__none__"), // a card can have the same ID as the old empty menu option
  fiction: [
    { id: "gate", text: "Gate opened", when: { path: "score", op: "gte", value: 4 } },
    { id: "crossing", label: "Crossing", text: "First step only", when: { path: "score", is: 1 } },
    { id: "shore", text: "Shoreline" },
  ],
  greetings: [
    { title: "Low tide", text: "The gate is shut." },
    { title: "High tide", text: "The gate floats.", patches: [{ op: "replace", path: "/score", value: 4 }] },
  ],
  guard: [],
  state: {
    schema: { type: "object", properties: { score: { type: "integer", minimum: 0, maximum: 10 } } },
    initial: { score: 0 },
  },
  lore: [
    { id: "vault", title: "Locked vault", layers: ["Locked vault"], unlock: { any: [] }, offer: { all: [] } },
    { id: "lamp", title: "Lamp", layers: ["Lamp oil"], access: { model: true, player: false } },
    // open to its first layer, and this turn's window delivers the second
    {
      id: "tides",
      title: "Tide table",
      layers: ["Ebb", "Flood"],
      unlock: [{ all: [] }, { path: "score", is: 9 }],
      offer: { all: [] },
      access: { model: true, player: false },
    },
    {
      id: "map",
      title: "Map",
      layers: ["A chart of the cove"],
      activation: "on_demand",
      access: { model: false, player: true },
    },
  ],
}
const author: Tab = { id: 1, page: "prompt-tree", story: null, card: card.id, chat: null, under: [] }
const player: Tab = { ...author, id: 2, story: StoryId.make(3) }
const hatEditor: Tab = { ...author, id: 4, under: ["settings"] }
const selectTab = (active: number) => registry.set(tabs, { active, list: [author, player, hatEditor] })
const toolHat: Hat = {
  id: HatId.make("h-tool"),
  name: "Tool Hat",
  deliver: "tool",
  toolChoice: "force",
  narrate: {
    head: [{ role: "system", text: "Use narrative tool" }],
    tail: [{ role: "assistant", text: "Prefill line" }],
  },
  review: { head: [{ role: "system", text: "Review lead" }] },
}
const structuredHat: Hat = {
  id: HatId.make("h-structured"),
  name: "Structured Hat",
  narrate: {
    lead: [{ role: "system", text: "Top lead line" }],
    head: [{ role: "tool", toolName: "read_file", toolInput: '{"path":"world.md"}', text: "World ready" }],
    turn: [{ role: "system", text: "Turn lead line" }],
  },
}
const hatsById = new Map([toolHat, structuredHat].map((h) => [h.id, h]))
const options = { card, rows: {}, connection: { prefill: false, reasoningBack: false } }
const storyPath = Array.from({ length: 6 }, (_, i) => ({
  id: NodeId.make(i + 1),
  parent: i ? NodeId.make(i) : null,
  input: { text: `Walk ${i + 1}` },
  read: [],
  deliveries: [],
  answers: {},
  proseStatus: "generated" as const,
  reply: [{ type: "text" as const, text: `Day ${i + 1}.` }],
  theaters: {},
}))
const storyFor = (nodeId?: number | null) =>
  previewNarrate({
    ...options,
    facet: "story",
    policy: { lookup: "agent" },
    storyId: StoryId.make(3),
    nodeId: nodeId == null ? null : NodeId.make(nodeId),
    branchHead: NodeId.make(6),
    // a recent transcript of four short turns: the two before them fall outside it
    budget: windowBudget({ install: { ceiling: 16 } }),
    storyPath: nodeId === null ? [] : nodeId === undefined ? storyPath : storyPath.slice(0, nodeId),
  })
const requests: { facet: string; hatId?: string; cardId?: string; input?: { text: string; invoke?: string[] } }[] = []
let hold: Promise<void> | undefined
let nodeAborts = 0
let holdNodes: Promise<void> | undefined
let lookupStatus: string | undefined
globalThis.fetch = tracked(async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url.endsWith("/stories/9/nodes")) {
    init?.signal?.addEventListener("abort", () => nodeAborts++, { once: true })
    await holdNodes
    return Response.json({ nodes: storyPath, head: 6 })
  }
  if (typeof init?.body !== "string") throw Error("Expected preview request")
  const req = JSON.parse(init.body)
  requests.push(req)
  await hold
  const hat = hatsById.get(req.hatId)
  const connection = {
    ...options.connection,
    ...(hat ? { tools: false } : {}),
    ...(hat?.deliver === "tool" ? { deliver: "tool" as const } : {}),
    // the server names the template it wore (library.ts)
    ...(hat && { hatId: hat.id, hatName: hat.name }),
  }
  const preview =
    req.facet === "story"
      ? storyFor(req.nodeId)
      : req.facet === "hat"
        ? previewNarrate({ facet: "hat", hat, connection })
        : previewNarrate({
            ...options,
            facet: "card",
            greetingIndex: req.greetingIndex,
            hat,
            connection,
            ...(req.input && { input: req.input }),
          })
  if (lookupStatus && preview.facet !== "hat") preview.upstream.lookup.status = lookupStatus as never
  return Response.json(preview)
})

async function run() {
  const bridge = installDiagnosticsBridge()
  bridge.begin()
  try {
    selectTab(1)
    registry.set(stories, { current: StoryId.make(3), stories: [] })
    registry.set(hats, [toolHat, structuredHat])
    registry.set(cards, [{ id: card.id, title: "Island", origin: { via: "file" } }])
    patchPromptTreeMemory(1, { owner: "card", cardId: card.id, mode: "opening" })
    patchPromptTreeMemory(2, { owner: "play", cardId: card.id, storyId: StoryId.make(3), mode: "story" })
    flush()
    const root = document.getElementById("root")!
    const dispose = render(() => <PromptTreePage />, root)
    if (!(await until(() => root.querySelector(".pt-res-list")))) throw Error("Missing the card's request")
    const modeSwitch = () => root.querySelector(`[role="radiogroup"][aria-label="${t("promptTree.mode")}"]`)
    const outline = root.querySelector<HTMLElement>(".pane.pipeline")!
    // its messages, excerpts and errors are read and copied as the Inspector's are (on a touch screen, test/touch.tsx)
    if (!outline.hasAttribute("data-selectable")) throw Error("The outline pane should be marked data-selectable")
    const controls = root.querySelector<HTMLElement>(".pane.node")!
    const paneSwitch = root.querySelector<HTMLElement>(".pt-header-end > .panes:last-child")!
    if (window.matchMedia("(min-width: 64rem)").matches) {
      if (getComputedStyle(paneSwitch).display !== "none" || !outline.offsetWidth || !controls.offsetWidth)
        throw Error("Wide prompt tree should show both panes")
    } else {
      if (!outline.offsetWidth || controls.offsetWidth) throw Error("Narrow prompt tree should start on the outline")
      paneSwitch.querySelectorAll("button")[1].click()
      flush()
      if (outline.offsetWidth || !controls.offsetWidth) throw Error("Narrow prompt tree should switch to controls")
      paneSwitch.querySelector("button")!.click()
      flush()
    }
    if (!root.textContent?.includes("Locked vault")) throw Error("Missing author resource")
    const narrow = !window.matchMedia("(min-width: 64rem)").matches
    const showPane = (at: 0 | 1) => {
      if (narrow) paneSwitch.querySelectorAll("button")[at].click()
      flush()
    }
    const trial = () => controls.querySelector<HTMLTextAreaElement>("#pt-trial")!
    const type = (box: HTMLTextAreaElement, value: string) => {
      box.value = value
      box.dispatchEvent(new Event("input", { bubbles: true }))
      flush()
    }
    // the preview is read, not driven: nothing here sets a state field, an event or a model's read
    if (root.querySelector(".stepper, .switch, .checkbox, input[type=text]")) throw Error("The preview still simulates")

    const typed = trial()
    typed.focus()
    const delay = Promise.withResolvers<void>()
    hold = delay.promise
    const treeTop = () => root.querySelector(".rv-list")!.getBoundingClientRect().top
    const before = treeTop()
    const sentBefore = requests.length
    type(typed, "Row")
    if (root.querySelector(".pt-main [role=status]")) throw Error("Fast edits immediately showed a loading status")
    if (!(await until(() => root.querySelector(".pt-main [role=status]")))) throw Error("Missing pending update")
    if (treeTop() !== before) throw Error("Pending update moved the request tree")
    for (const text of ["Row o", "Row on"]) {
      type(typed, text)
      await Promise.resolve()
    }
    if (requests.length !== sentBefore + 1) throw Error("Typing under a request in flight sent another")
    delay.resolve()
    if (!(await until(() => requests.length === sentBefore + 2)) || requests.at(-1)?.input?.text !== "Row on")
      throw Error(`Typing did not coalesce to its last words: ${JSON.stringify(requests.at(-1))}`)
    await quiet()
    if (narrow ? trial() !== typed : document.activeElement !== typed)
      throw Error("Replacing the outline lost the trial line's focus")
    type(typed, "")
    await quiet()

    const span = (snippet: string) =>
      [...root.querySelectorAll<HTMLButtonElement>(".rv-span-row")].find((row) => row.textContent?.includes(snippet))
    const shore = span("Shoreline")!
    const crossing = () =>
      [...root.querySelectorAll<HTMLButtonElement>(".pt-omitted-row")].find((row) =>
        row.textContent?.includes("Crossing"),
      )
    const omitted = crossing()!
    omitted.click()
    shore.click()
    flush()
    // another opening moves the state: what it lets in and leaves out moves nothing that was open
    const pick = async (menu: string, option: string) => {
      controls.querySelector<HTMLButtonElement>(`button[aria-label="${menu}"]`)!.click()
      const row = () =>
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(option))
      if (!(await until(row))) throw Error(`Missing ${option} in ${menu}`)
      row()!.click()
      await quiet()
    }
    showPane(1)
    await pick(t("card.opening"), "High tide")
    if (!span("Gate opened")) throw Error("The opening's state did not reach the outline")
    if (shore !== span("Shoreline") || shore.getAttribute("aria-expanded") !== "true")
      throw Error("Conditional insertion displaced the selected span")
    if (omitted !== crossing() || omitted.getAttribute("aria-expanded") !== "true")
      throw Error("Conditional removal displaced the selected omitted item")
    await pick(t("card.opening"), t("card.noOpening"))
    if (span("Gate opened") || root.textContent?.includes("The gate is shut.")) throw Error("No opening kept one")
    await pick(t("card.opening"), "Low tide")

    // what the player invokes goes with the line, and the entry's account says where it went
    const account = (title: string) =>
      [...root.querySelectorAll(".pt-res")]
        .find((row) => row.querySelector(".name")?.textContent === title)
        ?.querySelector(".status")?.textContent
    if (account("Locked vault") !== t("promptTree.resLocked") || account("Map") !== t("promptTree.resNone"))
      throw Error(`Entries are not accounted for: ${account("Locked vault")}, ${account("Map")}`)
    const tides = [...root.querySelectorAll(".pt-res")].find((row) => row.textContent?.includes("Tide table"))
    if (tides?.querySelector(".layers")?.textContent !== t("promptTree.layerRatio", { unlocked: 2, total: 2 }))
      throw Error(`The account misses the layer this turn delivers: ${tides?.textContent}`)
    controls.querySelector<HTMLButtonElement>(".pt-invoke")!.click()
    const entry = () => document.querySelectorAll<HTMLElement>(".pt-invoke-menu .item")
    if (!(await until(() => entry().length))) throw Error("The player's entries did not open")
    if (entry().length !== 1 || !entry()[0].textContent?.includes("Map"))
      throw Error("Only an unlocked entry the player can invoke is offered")
    entry()[0].click()
    await quiet()
    if (requests.at(-1)?.input?.invoke?.join() !== "card:map" || account("Map") !== t("promptTree.resThisTurn"))
      throw Error(`The invoked entry did not reach the request: ${JSON.stringify(requests.at(-1))}`)
    controls.querySelector<HTMLButtonElement>(".pt-trial .chip")!.click()
    await quiet()
    if (controls.querySelector(".pt-trial .chip") || account("Map") !== t("promptTree.resNone"))
      throw Error("Taking the entry back left it in the request")

    // a card nothing could look up says nothing of lookup
    const upstream = () =>
      [...root.querySelectorAll(".pt-meta-item")].some((e) => e.textContent === t("promptTree.upstreamSkipped"))
    if (!upstream()) throw Error("Missing the lookup note on a card lookup can read")
    lookupStatus = "not_applicable"
    type(typed, "Look")
    if (!(await until(() => !upstream()))) throw Error("A card nothing could look up still shows a lookup note")
    await quiet()
    lookupStatus = undefined
    type(typed, "")
    await quiet()
    showPane(0)

    const switchDelay = Promise.withResolvers<void>()
    hold = switchDelay.promise
    selectTab(2)
    flush()
    if (!(await until(() => root.querySelector(".pt-main [role=status]")))) throw Error("Missing story request")
    if (root.textContent?.includes("Locked vault")) throw Error("Author resource remained while switching to play")
    switchDelay.resolve()
    await quiet()
    if (!root.querySelector(".pt-res-list") && !root.querySelector(".pt-empty")) throw Error("Missing play outline")
    if (root.textContent?.includes("Locked vault")) throw Error("Locked resource exposed in play with no hidden fields")
    const outside = [...root.querySelectorAll<HTMLButtonElement>(".pt-omitted-row")].find((row) =>
      row.textContent?.includes(t("promptTree.reasonOutsideWindow")),
    )
    if (!outside) throw Error("Missing out-of-window history")
    outside.click()
    flush()
    if (!root.querySelector(".pt-omitted-detail")?.textContent?.includes(t("promptTree.turnsOutsideWindow", { n: 2 })))
      throw Error("Missing folded history detail")
    if (root.querySelector(".pt-omitted-detail .rv-jump")?.textContent !== t("promptTree.jumpTimeline"))
      throw Error("Folded history should open the timeline")
    // the story's window, in its header beside the turn count: the recent transcript under the player's ceiling of 16
    const shownPreview = storyFor()
    if (shownPreview.facet !== "story") throw Error("a story preview")
    const planModes = root.querySelector(".pt-group dl")?.textContent
    if (!planModes?.includes([t("policy.lookup"), t("policy.story"), t("policy.agent")].join("")))
      throw Error("Story preview must attribute each mode to the source of the selected branch plan")
    const shownWindow = shownPreview.story.window
    const cutSuffix = t("budget.cutAfter", { n: shownWindow.cut.cutAfter! })
    const windowTag = [...root.querySelectorAll<HTMLElement>(".tag")].find((el) => el.textContent?.endsWith(cutSuffix))
    if (!windowTag || shownWindow.cut.outside !== 2)
      throw Error(`The story's header should show its window: ${windowTag?.textContent}`)

    // Cold-switching to another branch node in the same story keeps the outline and header mounted without flashing blank.
    const headMsg = root.querySelector(".rv-msg")!
    const connBtn = root.querySelector(".pt-conn")!
    const branchDelay = Promise.withResolvers<void>()
    hold = branchDelay.promise
    showPane(1)
    controls.querySelector<HTMLButtonElement>(".pt-node-row")!.click()
    flush()
    if (root.querySelector(".rv-msg") !== headMsg || root.querySelector(".pt-conn") !== connBtn)
      throw Error("Cold branch switch unmounted the outline or connection pill")
    branchDelay.resolve()
    await quiet()
    showPane(0)
    if (root.querySelector(".rv-msg") !== headMsg || root.querySelector(".pt-conn") !== connBtn)
      throw Error("Cold branch switch remounted unchanged head message or connection pill")

    // The open story moves underneath (#219): a turn committed in the background or a record settled asks the cut again,
    // on the node it stands on, or at the head it follows
    const storyAsks = () => requests.filter((r) => r.facet === "story") as { nodeId?: number | null }[]
    const timeline = [1, 2, 3, 4].map((id) => timelineNode(id, id === 1 ? null : id - 1, `Day ${id}.`))
    let asked = storyAsks().length
    registry.set(log, L.of({ nodes: timeline.slice(0, 3), head: NodeId.make(3) }))
    flush()
    if (!(await until(() => storyAsks().length === asked + 1)) || storyAsks().at(-1)?.nodeId !== null)
      throw Error(`A committed turn did not re-ask the node the cut stands on: ${JSON.stringify(storyAsks().at(-1))}`)
    await quiet()
    patchPromptTreeMemory(2, { nodeId: undefined })
    selectTab(1)
    flush()
    selectTab(2)
    flush()
    await quiet()
    asked = storyAsks().length
    registry.set(log, L.of({ nodes: timeline, head: NodeId.make(4) }))
    flush()
    if (!(await until(() => storyAsks().length === asked + 1)) || storyAsks().at(-1)?.nodeId !== undefined)
      throw Error(`A new head was not asked for: ${JSON.stringify(storyAsks().at(-1))}`)
    await quiet()
    // a record settling on a node the cut stands on
    showPane(1)
    const nodeRow = [...controls.querySelectorAll<HTMLButtonElement>(".pt-node-row")].find((r) =>
      r.textContent?.includes("#2"),
    )!
    nodeRow.click()
    flush()
    await quiet()
    // the note goes with the input at a story's node too, where the page shows it
    if (!controls.querySelector("#pt-trial-note")) throw Error("Story mode offers no note")
    showPane(0)
    asked = storyAsks().length
    registry.set(
      log,
      L.of({ nodes: timeline.map((n) => (n.id === 2 ? { ...n, prose: "Day 2, settled." } : n)), head: NodeId.make(4) }),
    )
    flush()
    if (!(await until(() => storyAsks().length === asked + 1)) || storyAsks().at(-1)?.nodeId !== 2)
      throw Error(`A settlement did not re-ask the node the cut stands on: ${JSON.stringify(storyAsks().at(-1))}`)
    await quiet()
    patchPromptTreeMemory(2, { nodeId: undefined })

    // Typing or selecting spans while fetching an inactive story's nodes must not abort the in-flight node fetch.
    const nodesGate = Promise.withResolvers<void>()
    holdNodes = nodesGate.promise
    patchPromptTreeMemory(2, { storyId: StoryId.make(9), mode: "story" })
    selectTab(1)
    flush()
    selectTab(2)
    flush()
    await Promise.resolve()
    const storyInput = root.querySelector<HTMLTextAreaElement>("#pt-trial")!
    storyInput.value = "Still typing"
    storyInput.dispatchEvent(new Event("input", { bubbles: true }))
    flush()
    root.querySelector<HTMLButtonElement>(".rv-span-row")?.click()
    flush()
    if (nodeAborts !== 0) throw Error(`Typing or span selection aborted fetchStoryNodes (${nodeAborts})`)
    nodesGate.resolve()
    holdNodes = undefined
    await quiet()

    // Tool-delivery Hat surfaces the `narrative` delivery badge, the localized `deliver_needs_tools` diagnostic and the prefill conflict.
    patchPromptTreeMemory(1, { hatId: toolHat.id })
    selectTab(1)
    flush()
    await quiet()
    if (root.querySelector(".pt-absent")?.textContent !== t("settings.slotReview"))
      throw Error("A Hat with review.head must mark that slot absent from the narrate preview")
    if (
      root.querySelector(".pt-deliver-chip")?.textContent !==
      `${t("promptTree.deliverTool")} · ${t("settings.hatToolForce")}`
    )
      throw Error("Missing narrative tool delivery badge in Prompt Tree")
    if (!root.querySelector(".pt-diags")?.textContent?.includes(t("promptTree.diagDeliverNeedsTools")))
      throw Error("Missing localized deliver_needs_tools diagnostic in Prompt Tree")
    if (!root.querySelector(".rv-wire-err")?.textContent?.includes(t("promptTree.diagDeliverNoPrefill")))
      throw Error("Missing localized prefill conflict in the request view")
    if (root.querySelector(".pt-diags")?.textContent?.includes(t("promptTree.diagDeliverNoPrefill")))
      throw Error("A prefill conflict is said once, by the request view")

    // Structured Hat handshake (`role: "tool"`), slots (`lead`, `turn`), and jump back to Settings → 提示词模板
    selectTab(2)
    flush()
    patchPromptTreeMemory(1, { hatId: structuredHat.id })
    selectTab(1)
    flush()
    await quiet()
    if (![...root.querySelectorAll(".tag")].some((el) => el.textContent?.trim() === "tool"))
      throw Error("Missing role=tool pill in RequestView")
    if (root.querySelector(".pt-absent")) throw Error("A Hat without review.head marks no absent slot")
    if (!root.textContent?.includes(t("promptTree.toolCallParts", { n: 1 })))
      throw Error("Missing tool-call part badge in RequestView")
    if (!root.textContent?.includes(t("promptTree.toolResultParts", { n: 1 })))
      throw Error("Missing tool-result part badge in RequestView")
    if (!root.textContent?.includes('read_file({"path":"world.md"})'))
      throw Error("Missing formatted tool-call snippet in RequestView")
    if (!root.querySelector(".pt-diags")?.textContent?.includes(t("promptTree.diagHatNeedsTools")))
      throw Error("Missing localized hat_needs_tools diagnostic in Prompt Tree")
    const leadSpan = [...root.querySelectorAll<HTMLButtonElement>(".rv-span-row")].find((row) =>
      row.textContent?.includes("Top lead line"),
    )
    if (!leadSpan) throw Error("Missing hat-lead span in RequestView")
    leadSpan.click()
    flush()
    root.querySelector<HTMLButtonElement>(".rv-jump")?.click()
    flush()
    if (
      registry.get(page) !== "settings" ||
      registry.get(section) !== "templates" ||
      registry.get(pickedAtom).templates !== "h-structured"
    )
      throw Error("Jumping from Hat slot source did not open Settings → 提示词模板 on h-structured")
    selectTab(1)
    patchPromptTreeMemory(1, { hatId: undefined, selectedKey: null })
    flush()
    await quiet()

    // The Hat editor's preview is the template alone (#277): no card is sent though the tab has one, and the page
    // names the template and offers no card's controls
    patchPromptTreeMemory(4, { owner: "hat", cardId: null, hatId: structuredHat.id })
    selectTab(4)
    flush()
    await quiet()
    const sent = () => requests.at(-1)
    if (sent()?.facet !== "hat" || sent()?.hatId !== structuredHat.id || sent()?.cardId !== undefined)
      throw Error(`The Hat editor's preview sent a card: ${JSON.stringify(sent())}`)
    if (!root.querySelector(".pt-title-wrap")?.textContent?.includes(structuredHat.name))
      throw Error("The Hat editor's preview does not name its template")
    if (root.querySelector(".pt-title-wrap")?.textContent?.includes("Island"))
      throw Error("The Hat editor's preview names a card it was not given")
    if (modeSwitch() || root.querySelector(".pt-title-wrap .tag"))
      throw Error("The template alone showed a card's controls")
    if (root.textContent?.includes(t("promptTree.resourcesTitle")) || root.textContent?.includes("Locked vault"))
      throw Error("The template alone showed a card's resources")
    if (!root.querySelector("#pt-trial")) throw Error("The template alone lost its player input")
    if (!root.querySelector(".pane.node")?.textContent?.includes(t("promptTree.sampleCardSelect")))
      throw Error("The Hat editor's preview offers no sample card")
    // a sample the author applies is the card facet on the same template, and the page is the card's
    root.querySelector<HTMLButtonElement>(`button[aria-label="${t("promptTree.sampleCardSelect")}"]`)!.click()
    const sample = () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.trim() === "Island")
    if (!(await until(sample))) throw Error("Sample card missing from menu")
    sample()!.click()
    await quiet()
    if (sent()?.facet !== "card" || sent()?.hatId !== structuredHat.id || sent()?.cardId !== card.id)
      throw Error(`A sample card was not sent with its template: ${JSON.stringify(sent())}`)
    if (!modeSwitch() || !root.querySelector(`button[aria-label="${t("card.opening")}"]`))
      throw Error("A sample card lacks the card's opening controls or story switch")
    if (!root.querySelector(".pt-title-wrap")?.textContent?.includes(t("promptTree.sampleCard")))
      throw Error("A sample card is not marked as one")
    patchPromptTreeMemory(4, { cardId: null })
    selectTab(1)
    flush()

    // A page restored from disk has its tab address but no per-tab preview memory.
    registry.set(tabs, { active: 3, list: [{ ...author, id: 3, under: ["writing"] }] })
    flush()
    await quiet()
    if (modeSwitch() || root.textContent?.includes("Locked vault"))
      throw Error("Restored storyless Writing preview showed author controls or resources")
    if (sent()?.facet !== "card" || sent()?.cardId !== card.id)
      throw Error(`Restored storyless Writing preview is not the card's default opening: ${JSON.stringify(sent())}`)
    if (!root.querySelector("#pt-trial")) throw Error("Restored Writing preview lost its input")
    // restored over Settings it is the template picked there, with no card
    registry.set(tabs, { active: 5, list: [{ ...author, id: 5, under: ["settings"] }] })
    flush()
    await quiet()
    if (sent()?.facet !== "hat" || sent()?.hatId !== structuredHat.id)
      throw Error(`Restored Hat preview is not the picked template alone: ${JSON.stringify(sent())}`)
    if (modeSwitch()) throw Error("Restored Hat preview showed a card's controls")
    dispose()

    const [raw, setRaw] = createSignal<string | undefined>("{{char}}")
    const disposeSource = render(
      () => <SourceDetailCard source={{ kind: "card", rawText: raw() }} excerpt="Aki" />,
      root,
    )
    root.querySelector<HTMLButtonElement>(".rv-detail-head button")!.click()
    flush()
    if (root.querySelector("pre")?.textContent !== "{{char}}") throw Error("Missing raw template")
    setRaw(undefined)
    flush()
    if (root.querySelector("pre")?.textContent !== "Aki") throw Error("Missing excerpt after raw text deduplication")
    disposeSource()
  } catch (e) {
    failures.push(String(e))
  }
  for (const d of defects(bridge.end().diagnostics)) failures.push(`${d.code} ${d.message}`)
  await post("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: [] }) })
}
void run()
