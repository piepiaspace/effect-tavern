// Destructive confirmation guards & inline tag rename on blur (test/ui.ts): verifies that tag deletion,
// model group removal, non-empty narrator note dismissal, and Workshop storybook removal all require `ask`
// confirmation, while inline tag rename commits on blur and cancels on Escape.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { CardId, ModelId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import type { StorybookSpec } from "@effect-tavern/runtime/src/storybook.ts"
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import { NARRATOR } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { card } from "../src/card-view.ts"
import { Composer } from "../src/composer.tsx"
import { composition, emptyDraft, updateComposition } from "../src/composition.ts"
import { Confirm } from "../src/controls.tsx"
import { openTagManager, StoryDialogs } from "../src/dialogs.tsx"
import { t } from "../src/i18n.ts"
import { agents, locals, nameTable, providers, stories } from "../src/library.ts"
import { manuscriptOf, type Manuscript } from "../src/manuscript.ts"
import { Providers } from "../src/providers.tsx"
import { StorybookFields } from "../src/storybook-fields.tsx"
import { AppToasts } from "../src/toast.tsx"
import { log } from "../src/turn-state.ts"
import { makeCardView, makeStoryRow, rolesOn, running, timelineNode } from "./fixtures.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const CARD_A = CardId.make("card-a")
const CARD_B = CardId.make("card-b")
const PROVIDER_ID = ProviderId.make("harbor")

const SAMPLE_STORYBOOK: StorybookSpec = {
  knots: [
    { id: "start", kind: "start", title: "Pier", brief: "Board the ferry", diverts: [{ to: "end" }] },
    { id: "end", kind: "end", title: "Crossing", brief: "Reach the island" },
  ],
}

runBrowserFixture(async ({ check, post }) => {
  const localWrites: { card: string; tags: readonly string[] }[] = []
  const providerWrites: Provider[] = []

  globalThis.fetch = tracked(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.includes("__")) return post(input, init)
    const pathname = new URL(url, location.href).pathname
    if (init?.method === "PUT" && pathname.endsWith("/local") && typeof init.body === "string") {
      const cardId = pathname.split("/").at(-2)!
      const prev = registry.get(locals)[cardId]
      const body = JSON.parse(init.body) as { tags?: readonly string[] }
      const next = { id: prev?.id ?? cardId, name: prev?.name ?? cardId, card: CardId.make(cardId), ...body }
      localWrites.push({ card: cardId, tags: next.tags ?? [] })
      registry.set(locals, { ...registry.get(locals), [cardId]: next })
      return Response.json(next)
    }
    if (init?.method === "PUT" && pathname.includes("/providers/") && typeof init.body === "string") {
      const pid = pathname.split("/").at(-1)!
      const body: Provider = { ...JSON.parse(init.body), id: ProviderId.make(pid) }
      providerWrites.push(body)
      const list = registry.get(providers).map((p) => (p.id === body.id ? body : p))
      registry.set(providers, list)
      return Response.json(list)
    }
    if (pathname.endsWith("/models/names")) return Response.json({ version: "", names: {} })
    if (pathname.endsWith("/providers")) return Response.json(registry.get(providers))
    if (pathname.endsWith("/decision")) return Response.json({ providers: [] })
    if (pathname.endsWith("/agents")) return Response.json(registry.get(agents))
    if (pathname.endsWith("/stories")) return Response.json(registry.get(stories))
    return Response.json([])
  })

  registry.set(locals, {
    [CARD_A]: { id: "local-a", name: "Card A", card: CARD_A, tags: ["fantasy", "mystery"] },
    [CARD_B]: { id: "local-b", name: "Card B", card: CARD_B, tags: ["fantasy"] },
  })
  registry.set(nameTable, { version: "", names: {} })
  registry.set(providers, [
    {
      id: PROVIDER_ID,
      name: "Harbor",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://harbor.example/v1" } },
      models: [ModelId.make("openai/gpt-4o"), ModelId.make("openai/gpt-4o-mini")].map((id) => ({ id })),
    },
  ])
  registry.set(
    agents,
    rolesOn({ [NARRATOR]: running({ provider: PROVIDER_ID, model: ModelId.make("openai/gpt-4o") }, "narrate") }),
  )
  registry.set(card, makeCardView({ id: CARD_A }))
  registry.set(stories, {
    current: StoryId.make(1),
    stories: [makeStoryRow({ id: StoryId.make(1), card: CARD_A, updated: 0, turns: 1 })],
  })
  registry.set(log, Log.of({ nodes: [timelineNode(0, null, "Harbor dusk.")], head: timelineNode(0, null, "").id }))
  registry.set(composition, emptyDraft())

  const [picked, setPicked] = createSignal<string | undefined>(PROVIDER_ID)
  let currentManuscript: Manuscript = manuscriptOf({
    id: CARD_A,
    title: "Harbor",
    fiction: [],
    greetings: [],
    lore: [],
    guard: [],
    storybook: SAMPLE_STORYBOOK,
  })
  const [manuscript, setManuscript] = createSignal<Manuscript>(currentManuscript)
  const writeManuscript = (edit: (m: Manuscript) => Manuscript) => {
    currentManuscript = edit(currentManuscript)
    setManuscript(currentManuscript)
  }

  render(
    () => (
      <div>
        <StoryDialogs />
        <Providers picked={picked()} onPick={setPicked} onBack={() => {}} />
        <Composer />
        <StorybookFields cardId={CARD_A} manuscript={manuscript()} write={writeManuscript} />
        <Confirm />
        <AppToasts />
      </div>
    ),
    document.getElementById("root")!,
  )
  await quiet()

  const confirmBtn = () => document.querySelector<HTMLButtonElement>("[data-agent-confirm]")
  const cancelBtn = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".confirm button")].find(
      (b) => !b.hasAttribute("data-agent-confirm") && b.textContent?.trim() === t("common.cancel"),
    )

  // 1. Tag delete confirmation
  openTagManager()
  check(await until(() => !!document.querySelector(".tagman-chips")), "tag manager opens")
  const dropFantasy = () => document.querySelector<HTMLButtonElement>(`[aria-label="fantasy · ${t("common.delete")}"]`)
  dropFantasy()!.click()
  const expectedTagPrompt = t("tags.confirmDelete", { tag: "fantasy", n: 2 })
  check(
    await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedTagPrompt),
    `tag delete opens ask with tag name and count: ${confirmBtn()?.getAttribute("data-agent-confirm")}`,
  )
  cancelBtn()!.click()
  await until(() => !confirmBtn())
  await quiet()
  check(localWrites.length === 0, "canceling tag delete leaves all card tags unchanged")
  check(!!dropFantasy(), "canceled tag chip remains in tag manager")

  dropFantasy()!.click()
  await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedTagPrompt)
  confirmBtn()!.click()
  await until(() => !confirmBtn() && !dropFantasy())
  await quiet()
  check(
    localWrites.length === 2 &&
      !registry.get(locals)[CARD_A]?.tags?.includes("fantasy") &&
      !registry.get(locals)[CARD_B]?.tags?.includes("fantasy"),
    "confirming tag delete removes tag across all matching cards",
  )

  // 2. Inline tag rename: Escape cancels, blur commits
  const mysteryBtn = () => document.querySelector<HTMLButtonElement>(`[aria-label="mystery · ${t("tags.rename")}"]`)
  const tagInput = () =>
    document.querySelector<HTMLInputElement>(`.tagman-chips input[aria-label="${t("tags.rename")}"]`)

  mysteryBtn()!.click()
  check(await until(() => !!tagInput()), "clicking tag word opens inline rename input")
  tagInput()!.value = "discarded"
  tagInput()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  await until(() => !tagInput())
  await quiet()
  check(
    localWrites.length === 2 && registry.get(locals)[CARD_A]?.tags?.includes("mystery"),
    "pressing Escape discards inline tag rename without saving",
  )

  mysteryBtn()!.click()
  await until(() => !!tagInput())
  tagInput()!.value = "  noir  "
  tagInput()!.blur()
  await until(() => !tagInput() && !!document.querySelector(`[aria-label="noir · ${t("tags.rename")}"]`))
  await quiet()
  check(
    localWrites.length === 3 && registry.get(locals)[CARD_A]?.tags?.includes("noir"),
    "blurring inline tag rename commits trimmed new tag name",
  )

  // Close tag manager sheet before testing other controls
  document.querySelector<HTMLButtonElement>(`.sheet [aria-label="${t("common.close")}"]`)?.click()
  await until(() => !document.querySelector(".tagman-chips"))
  await quiet()

  // 3. Provider model group delete confirmation
  const removeGroupBtn = () => document.querySelector<HTMLButtonElement>(`[aria-label="${t("providers.removeGroup")}"]`)
  check(await until(() => !!removeGroupBtn()), "model group remove button is rendered")
  removeGroupBtn()!.click()
  const expectedGroupPrompt = t("providers.confirmRemoveGroup", { n: 2 })
  check(
    await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedGroupPrompt),
    `model group trash opens ask with count: ${confirmBtn()?.getAttribute("data-agent-confirm")}`,
  )
  cancelBtn()!.click()
  await until(() => !confirmBtn())
  await quiet()
  check(
    providerWrites.length === 0 && registry.get(providers)[0]?.models.length === 2,
    "canceling model group removal leaves provider models intact",
  )

  removeGroupBtn()!.click()
  await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedGroupPrompt)
  confirmBtn()!.click()
  await until(() => !confirmBtn() && registry.get(providers)[0]?.models.length === 0)
  await quiet()
  check(providerWrites.length === 1, "confirming model group removal deletes the group")

  // 4. Narrator note close confirmation (empty closes immediately, non-empty asks)
  const closeNoteBtn = () =>
    document.querySelector<HTMLButtonElement>(`.composer [aria-label="${t("composer.closeNote")}"]`)
  updateComposition({ noteOpen: true, note: "   " })
  await quiet()
  closeNoteBtn()!.click()
  await quiet()
  check(!confirmBtn() && !registry.get(composition).noteOpen, "empty/whitespace narrator note closes immediately")

  updateComposition({ noteOpen: true, note: "Keep the pacing slow." })
  await quiet()
  closeNoteBtn()!.click()
  const expectedNotePrompt = t("composer.confirmCloseNote")
  check(
    await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedNotePrompt),
    "non-empty narrator note close opens ask confirmation",
  )
  cancelBtn()!.click()
  await until(() => !confirmBtn())
  await quiet()
  check(
    registry.get(composition).noteOpen && registry.get(composition).note === "Keep the pacing slow.",
    "canceling narrator note close preserves note text",
  )

  closeNoteBtn()!.click()
  await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedNotePrompt)
  confirmBtn()!.click()
  await until(() => !confirmBtn() && !registry.get(composition).noteOpen)
  await quiet()
  check(registry.get(composition).note === "", "confirming narrator note close clears and closes note")

  // 5. Workshop storybook removal confirmation
  document.querySelector<HTMLButtonElement>(`[aria-label="${t("workshop.storybookManage")}"]`)!.click()
  const removeStorybookBtn = () =>
    document.querySelector<HTMLButtonElement>(`[aria-label="${t("workshop.storybookRemoveLabel")}"]`)
  check(await until(() => !!removeStorybookBtn()), "storybook modal opens with remove button")
  removeStorybookBtn()!.click()
  const expectedStorybookPrompt = t("workshop.confirmRemoveStorybook")
  check(
    await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedStorybookPrompt),
    "storybook remove opens ask confirmation",
  )
  cancelBtn()!.click()
  await until(() => !confirmBtn())
  await quiet()
  check(
    !!currentManuscript.storybook && !!removeStorybookBtn(),
    "canceling storybook remove keeps modal open and storybook attached",
  )

  removeStorybookBtn()!.click()
  await until(() => confirmBtn()?.getAttribute("data-agent-confirm") === expectedStorybookPrompt)
  confirmBtn()!.click()
  await until(() => !confirmBtn() && !removeStorybookBtn())
  await quiet()
  check(!currentManuscript.storybook, "confirming storybook remove detaches storybook and closes modal")
})
