import { CardId, NodeId, PackId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The reader under the Writing page and a shelf card's page (card-view.ts `storyCard`), in a real browser (test/ui.ts), over
// the whole App on a stand-in server with a story of 50 turns. From the Writing page a theater output, a composer
// output and a palette switch are flipped, each written and the card read again; then another card's page is opened
// over the story, which puts that card in `card`. Output writes may update action menus for the head and view-consumed
// products, while prose, theaters and record sheets stay untouched. Opening another card leaves the covered reader
// entirely unchanged. A write the reader does draw (the turn a demand failed on) is the counter's own check.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { OBSERVE } from "solid-js"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { App } from "../src/App.tsx"
import { pageCode, showCard } from "../src/pages.ts"
import { reading } from "../src/reading.ts"
import { card, storyCard } from "../src/card-view.ts"
import { cards, locals, packs, stories, type Pack } from "../src/library.ts"
import { demanded, log } from "../src/turn-state.ts"
import { page, tabs } from "../src/tab-state.ts"
import { registry } from "../src/atom.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { makeStoryRow, timelineNode } from "./fixtures.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { failures, check } = fixture
const agent = createAgent({ allow: () => true })

const FERRY = CardId.make("ferry")
const OTHER = CardId.make("other")
let asset: Card = {
  id: FERRY,
  title: "渡口",
  fiction: [],
  greetings: [],
  guard: [],
  lore: [],
  state: {
    schema: { type: "object", properties: { hp: { type: "integer", title: "体力", minimum: 0, maximum: 10 } } },
    initial: { hp: 5 },
  },
  theaters: [
    {
      id: ProductId.make("hints"),
      label: "下一句",
      surface: "composer",
      schema: { type: "array", items: { type: "string" } },
      text: "Offer next lines.",
    },
    { id: ProductId.make("aside"), label: "旁白", text: "A side scene." },
  ],
}
const otherAsset: Card = {
  id: OTHER,
  title: "另一张卡",
  fiction: [],
  greetings: [],
  guard: [],
  lore: [],
  theaters: [{ id: ProductId.make("notes"), text: "Other notes." }],
}
let pack: Pack = {
  id: PackId.make("starter"),
  name: "起手",
  entries: [
    { id: "slow", title: "Slow", text: "First.", tag: "perspective", activation: "always" },
    { id: "quick", title: "Quick", text: "Second.", tag: "perspective", enabled: false, activation: "always" },
  ],
}
const local: Local = { id: "local", card: FERRY, name: "渡口" }
const story: StoryRow = makeStoryRow({
  id: StoryId.make(10),
  card: FERRY,
  title: "第一夜",
  pack: pack.id,
  updated: 0,
  turns: 50,
})
const viewOf = (c: Card, withPack: boolean) => {
  const { meta, ...projection } = cardView(c, withPack ? { pack, local } : {})
  return {
    ...meta,
    ...projection,
    pack: withPack ? pack.id : null,
    local: withPack ? local : { id: "local", card: c.id, name: c.title },
    origin: { via: "file" as const },
    persona: null,
    personaChoice: "none" as const,
    follows: null,
  }
}
const shelf = () => [viewOf(asset, true), viewOf(otherAsset, false)]
const listing = () => ({ current: story.id, stories: [story] })
// fifty turns, each with a 小剧场 answer and a ledger to open; the last offers lines above the input box
const nodes = Array.from({ length: 50 }, (_, i) => ({
  ...timelineNode(i + 1, i === 0 ? null : i, `第 ${i + 1} 段，船行江上。\n\n雾里有灯。`),
  theater: { aside: `旁白 ${i + 1}`, ...(i === 49 && { hints: ["靠岸", "再往前"] }) },
  changeSummary: { patches: 0, deliveries: 0, theaters: 1 },
}))
const timeline = { nodes, head: NodeId.make(50) }

registry.set(stories, listing())
registry.set(cards, shelf())
registry.set(locals, { ferry: local })
registry.set(packs, [pack])
registry.set(card, viewOf(asset, true) as never)
registry.set(log, L.of(timeline) as never)
registry.set(tabs, {
  list: [{ chat: null, id: 1, story: story.id, card: FERRY, page: "writing", under: [] }],
  active: 1,
})

const requests: string[] = []
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
  requests.push(`${method} ${path}`)
  if (method === "PUT" && path === "/cards/ferry/toggle") {
    asset = { ...asset, theaters: asset.theaters!.map((p) => (p.id === body.id ? { ...p, on: body.enabled } : p)) }
    return Response.json({ ok: true, card: viewOf(asset, true) })
  }
  if (method === "PUT" && path === "/packs/starter/toggle") {
    const tag = pack.entries?.find((e) => e.id === body.id)?.tag
    pack = {
      ...pack,
      entries: pack.entries?.map((e) =>
        e.id === body.id
          ? { ...e, enabled: body.enabled }
          : body.enabled && e.tag === tag
            ? { ...e, enabled: false }
            : e,
      ),
    }
    return Response.json({ ok: true, pack })
  }
  if (path === "/card") return Response.json(viewOf(asset, true))
  if (path === "/cards/ferry") return Response.json(viewOf(asset, true))
  if (path === "/cards/other") return Response.json(viewOf(otherAsset, false))
  if (path === "/cards") return Response.json(shelf())
  if (path === "/packs") return Response.json([pack])
  if (path === "/locals") return Response.json({ ferry: local })
  if (path.startsWith("/stories")) return Response.json(listing())
  if (path === "/nodes") return Response.json(timeline)
  if (path === "/turn") return new Response(null, { status: 204 })
  if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})

// what re-runs under the reader, by the component it runs in: a re-run's owner chain, read through the dev build's
// owner labels (`<Name>` on each component's owner)
const WATCHED = ["<Section>", "<Prose>", "<Theater>", "<Demand>", "<RecordSheet>"] as const
type Owned = { _name?: unknown; _parent?: Owned | null }
const labels = (node: Owned) => {
  const out: string[] = []
  for (let o: Owned | null | undefined = node; o; o = o._parent) if (typeof o._name === "string") out.push(o._name)
  return out
}
const reruns = new Map<string, string[]>()
const counted = () => WATCHED.map((w) => `${w} ${reruns.get(w)?.length ?? 0}`).join(", ")
const total = () => WATCHED.reduce((n, w) => n + (reruns.get(w)?.length ?? 0), 0)
/** `row`: what taking the head turn's own options off the page re-runs in its section. */
const checkOnlyDemandMenusRerun = (why: string, row = 1) => {
  const sections = reruns.get("<Section>")?.length ?? 0
  const demands = reruns.get("<Demand>")?.length ?? 0
  check(sections <= row && demands > 0 && demands <= 4, `${why}: only the head Demand menu updates: ${counted()}`)
  for (const scope of ["<Prose>", "<Theater>", "<RecordSheet>"]) {
    check((reruns.get(scope)?.length ?? 0) === 0, `${why}: ${scope} stays untouched: ${counted()}`)
  }
}
const clearReruns = () => reruns.clear()

const output = (name: string) => {
  const row = [...document.querySelectorAll(".wprod-row")].find(
    (n) => n.querySelector(".wprod-title")?.textContent === name,
  )
  return row?.querySelector("[role=switch]")?.getAttribute("aria-label") ?? undefined
}
const act = async (ref: string | undefined, action: string, ...args: unknown[]) => {
  if (!ref) return void failures.push(`no control for ${action}`)
  const res = await agent.act({ steps: [{ ref, action, args }] })
  check(res.ok, `${ref} ${action}: ${res.error?.message}`)
  await quiet()
}
const storyProduct = (id: string) => storyCard.current?.layer.theaters.find((p) => p.id === id)

const run = async () => {
  await pageCode.ready() // the first page's code is here before the App mounts, as boot leaves it
  render(() => <App />, document.getElementById("root")!)
  // the story read in as a start reads it (boot): open, its nodes, its card, its turn
  await reading.activate(story.id)
  await until(
    () => document.querySelector(".wpage") && document.querySelectorAll(".panel main > section").length === 50,
  )
  await quiet()
  check(
    registry.get(page) === "writing",
    `the fixture starts on the Writing page: ${JSON.stringify(registry.get(page))}`,
  )
  check(document.querySelectorAll(".panel main > section").length === 50, "the reader under it holds 50 turns")
  check(document.querySelectorAll(".panel .product.theater").length === 50, "each turn draws its 小剧场")

  const stop = OBSERVE!.records.subscribe("rerun", (event, live) => {
    const path = labels(live)
    if (!path.includes("<Reader>")) return
    const hit = path.find((l): l is (typeof WATCHED)[number] => (WATCHED as readonly string[]).includes(l)) // the nearest
    if (hit) reruns.set(hit, [...(reruns.get(hit) ?? []), `${event.nodeName} in ${path.join(" ")}`])
  })
  try {
    // a composer output switched off
    const offered = () => [...document.querySelectorAll<HTMLElement>(".panel .option")].map((o) => o.innerText)
    check(offered().length === 2, `the head offers its lines: ${offered().join()}`)
    const cardReads = () => requests.filter((r) => r === "GET /card").length
    let reads = cardReads()
    await act(output("下一句"), "setChecked", false)
    await until(() => storyProduct("hints")?.on === false)
    check(storyProduct("hints")?.on === false && cardReads() > reads, "the composer switch is written and read back")
    check(!offered().length, `and its lines are offered no more: ${offered().join()}`)
    checkOnlyDemandMenusRerun("the composer switch", 5)
    clearReruns()

    // a palette switch: the other wording of the group
    reads = cardReads()
    const pill = [...document.querySelectorAll<HTMLElement>(".sw-rail button")].find((b) => b.textContent === "Quick")
    await act(pill?.getAttribute("aria-label") ?? undefined, "setPressed", true)
    await until(() => cardReads() > reads)
    await quiet()
    check(pack.entries?.find((e) => e.id === "quick")?.enabled === true, "the palette switch is written")
    check(cardReads() > reads, "and the card read back")
    check(total() === 0, `the palette switch leaves the reader untouched: ${counted()}`)

    // another shelf card's page over the story: `card` is that card, the reader keeps its own
    await showCard(OTHER)
    await until(() => registry.get(page) === "card" && registry.get(card)?.id === OTHER)
    await quiet()
    check(registry.get(card)?.id === OTHER, `the other card's page is open: ${registry.get(card)?.id}`)
    check(storyCard.current?.id === FERRY, `the covered reader keeps the story's card: ${storyCard.current?.id}`)
    check(total() === 0, `another card's page re-runs nothing in the reader: ${counted()}`)
    for (const [scope, runs] of reruns) failures.push(`${scope}: ${runs.slice(0, 5).join(" | ")}`)

    // the counter's own check: a failed demand is shown in its turn's row, so every Demand looks again
    registry.set(demanded, NodeId.make(1))
    await quiet()
    check((reruns.get("<Demand>")?.length ?? 0) > 0, `the counter sees a write the reader draws: ${counted()}`)
    registry.set(demanded, null)
    await quiet()
  } finally {
    stop()
  }
}

fixture.run(run, { snapshot: () => agent.snapshot() })
