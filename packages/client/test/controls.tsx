import {
  CardId,
  ExternalMcpId,
  HatId,
  ModelId,
  NodeId,
  PackId,
  ProductId,
  ProviderId,
  RunId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import type { ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import { ItemTransferActions, PackImport } from "../src/pack-transfer.tsx"
// Shared controls and dialogs in a real browser, driven through @ui-sdk's agent bridge (test/ui.ts).
// Dedicated suites own full flows for Swipe (swipe.tsx), system back (back.tsx), CheckpointControl & PromptsTab
// (checkpoint-editors.tsx), Demand & media (media-ui.tsx), and ViewBlock normal fills (view-shell.tsx); this fixture
// guards the shared @ui-sdk primitives and the browser-only edge cases not covered there.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import {
  Menu as SdkMenu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "@ui-sdk/solid/menu"
import { createSignal, flush, untrack } from "solid-js"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import type { ModelEntry, Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { Composer } from "../src/composer.tsx"
import { CardPage } from "../src/card.tsx"
import { CheckpointControl } from "../src/checkpoint-control.tsx"
import { ModelDialog } from "../src/models.tsx"
import { DeliveryTool, DeliveryToolBadge } from "../src/delivery-tool.tsx"
import { Appearance } from "../src/appearance.tsx"
import { PROSE_LEADING, PROSE_SIZE } from "@effect-tavern/runtime/src/theme.ts"
import { appearance } from "../src/theme-engine.ts"
import { Sidebar } from "../src/side.tsx"
import { InstallKeys } from "../src/install-keys.tsx"
import type { Host, LoopbackState, UpdateState } from "../src/host.ts"
import { LoopbackPrefs } from "../src/loopback.tsx"
import { ChatChoiceCard } from "../src/chat-choice-card.tsx"
import type { Ask } from "../src/chat-state.ts"
import { CompanionKey } from "../src/workshop-companion.tsx"
import { externalMcp } from "../src/external-mcp.ts"
import { ExternalMcp } from "../src/external-mcp-settings.tsx"
import { ExternalMedia } from "../src/external-media.tsx"
import { CommandPalette } from "../src/command-palette.tsx"
import { UpdateDialog } from "../src/update-dialog.tsx"
import { AppToasts, notify } from "../src/toast.tsx"
import { Changes, changesOf } from "../src/chat-diff.tsx"
import { KeepTail } from "../src/keep-tail.tsx"
import { AppTooltip, Tip } from "../src/tooltip.tsx"
import { closeUpdateDialog, ensureUpdaterWired, openUpdateDialog } from "../src/updater.ts"
import { cards, locals, personas, providers, secrets, stories } from "../src/library.ts"
import { composition, updateComposition } from "../src/composition.ts"
import { WORLDKEEPER } from "../src/agents.ts"
import { pickedAtom, section as settingsSection, stepOut, taskAtom } from "../src/settings-navigation.ts"
import { tabs, page } from "../src/tab-state.ts"
import { log, stage, stageNames } from "../src/turn-state.ts"
import { card } from "../src/card-view.ts"
import { registry } from "../src/atom.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import {
  ask,
  Confirm,
  copyKey,
  Drawer,
  dialogHandle,
  Menu,
  Modal,
  Prompt,
  SearchField,
  SecretInput,
  Segment,
  Switch,
  Tick,
} from "../src/controls.tsx"
import { ChatComposer } from "../src/chat-composer.tsx"
import { installPress } from "../src/press.ts"
import { openExport, openPicker, StoryDialogs } from "../src/dialogs.tsx"
import { closeLightbox, Lightbox, MediaFrame, openLightbox } from "../src/lightbox.tsx"
import { Edge } from "../src/edge.tsx"
import { SIDE } from "../src/fold.ts"
import { closable, mountBack } from "../src/back.ts"
import { open as openPage } from "../src/pages.ts"
import { Swipe } from "../src/swipe.ts"
import { Settlement } from "../src/stage-failures.tsx"
import { TakeSwitch } from "../src/take-switch.tsx"
import { StageMenu } from "../src/turn-actions.tsx"
import { Sheet } from "../src/sheet.tsx"
import { t } from "../src/i18n.ts"
import { paletteLabel } from "../src/pack.ts"
import { PolishTab } from "../src/polish-tab.tsx"
import { ProductsTab } from "../src/products-tab.tsx"
import { StoragePrefs } from "../src/storage-prefs.tsx"
import { AttachmentsKey } from "../src/session-attachments.tsx"
import { InputsTab } from "../src/inputs-tab.tsx"
import { PromptsTab } from "../src/prompts-tab.tsx"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { makeCardView, makeChoices, makeStoryRow, timelineNode } from "./fixtures.ts"
import { DEFAULT_FROZEN_PLAN } from "@effect-tavern/runtime/src/plan.ts"
const plan = { ...DEFAULT_FROZEN_PLAN, polish: "off", record: "agent" } as const
import { createBrowserFixture } from "./fixture-runner.ts"
import type { InputCommand } from "./ui.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import { settingsRead } from "./settings-reads.ts"
import { Check, Plus } from "../src/icons.tsx"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture
const requests: string[] = []
const compatProvider: Provider = {
  id: ProviderId.make("compat-prov"),
  name: "Uncut Bridge",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://bridge.example/v1" } },
  models: [{ id: ModelId.make("uncut-model") }],
}
let savedModels: readonly ModelEntry[] = compatProvider.models
registry.set(providers, [compatProvider])
const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
let cpAnchors: { id: string; name: string; hash: string; createdAt: number; originEdited: boolean }[] = []
let cpStanding:
  | { status: "clean"; hash: string; updatedAt: number | null }
  | { status: "drifted"; workingHash: string; anchorHash: string; updatedAt: number | null } = {
  status: "clean",
  hash: HASH_A,
  updatedAt: null,
}
const cpCalls: string[] = []
let stopCalls = 0
let releaseStop: (() => void) | undefined
let refusePick = false
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (typeof init?.body === "string") requests.push(init.body)
  if (requests.at(-1)?.includes('"kind":"showPolished"')) setTake("original")
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url.endsWith("/stop")) {
    stopCalls++
    await new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    return Response.json({ stopped: "halted" })
  }
  if (url.endsWith("/stories")) return Response.json(registry.get(stories))
  if (init?.method === "PATCH" && url.endsWith("/stories/1"))
    return refusePick
      ? Response.json({ message: "refused" }, { status: 500 })
      : Response.json({ story: registry.get(stories)!.stories.find((s) => s.id === 1) })
  const settings = (init?.method ?? "GET") === "GET" ? settingsRead(url) : undefined
  if (settings) return settings
  if (url.includes("/anchors/hat/h-cp")) {
    const method = init?.method ?? "GET"
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { name?: string; rev?: string }
    cpCalls.push(`${method}:anchors${body.rev ? `@${body.rev[0]}` : ""}`)
    if (method === "POST") {
      const anchor = {
        id: `a${cpAnchors.length + 1}`,
        name: body.name!,
        hash: body.rev!,
        createdAt: 1,
        originEdited: false,
      }
      cpAnchors = [anchor, ...cpAnchors]
      return Response.json(anchor)
    }
    if (method === "DELETE") {
      cpAnchors = cpAnchors.filter((a) => !url.endsWith(`/${a.id}`))
      return Response.json({ ok: true })
    }
    return Response.json(cpAnchors)
  }
  if (url.includes("/checkpoints/hat/h-cp")) {
    if ((init?.method ?? "GET") === "GET") {
      cpCalls.push("GET")
      return Response.json({ standing: cpStanding, rev: "r1" })
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { action?: string }
    cpCalls.push(`POST:${body.action}`)
    if (body.action === "pin") {
      cpStanding = { status: "clean", hash: HASH_B, updatedAt: Date.now() }
      return Response.json({ standing: cpStanding, rev: "r2" })
    }
  }
  if (init?.method === "PUT" && url.includes("/providers/compat-prov")) {
    const next = {
      id: ProviderId.make("compat-prov"),
      ...JSON.parse(typeof init.body === "string" ? init.body : "{}"),
    } as Provider
    savedModels = next.models
    return Response.json([next])
  }
  if (url.includes("/external-mcp/")) {
    const seg = url.split("/external-mcp/")[1] ?? ""
    const id = ExternalMcpId.make(decodeURIComponent(seg.split("/")[0] ?? ""))
    const cur = registry.get(externalMcp).find((s) => s.id === id)
    if (init?.method === "PUT") {
      const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Omit<
        ExternalMcpServer,
        "id" | "listing" | "problem"
      >
      return Response.json({ ...(cur?.listing ? { listing: cur.listing } : {}), ...body, id })
    }
    if (init?.method === "POST" && url.endsWith("/refresh")) return Response.json(cur ?? { id })
    if (init?.method === "DELETE") return Response.json(registry.get(externalMcp).filter((s) => s.id !== id))
  }
  if (init?.method === "PUT" && url.endsWith("/cards/fixture/local")) {
    return Response.json({
      ...registry.get(locals).fixture,
      ...JSON.parse(typeof init.body === "string" ? init.body : "{}"),
    })
  }
  if (url.endsWith("/cards/fixture")) return Response.json(registry.get(card))
  if (url.endsWith("/appearance"))
    return Response.json(init?.method === "PUT" ? JSON.parse(init.body as string) : registry.get(appearance))
  if (url.includes("/export."))
    return new Response("# 雨夜\n", {
      headers: { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("雨夜.md")}` },
    })
  if (url.includes("/context?"))
    return Response.json({
      worldState: { fields: {}, world: {}, lore: {} },
      products: {},
      playerCatalog: [
        {
          resourceId: "pack:p/guide",
          title: "细腻描写",
          summary: "让动作与景物自然相连",
          source: "pack",
          category: "p",
          available: true,
        },
        {
          resourceId: "card:clue",
          title: "查看线索",
          summary: "已经解锁的卡片功能",
          source: "card",
          category: "card",
          available: true,
        },
      ],
    })
  return new Response("", { headers: { "content-type": "text/event-stream" } })
})
registry.set(
  card,
  makeCardView({
    id: CardId.make("fixture"),
    choices: makeChoices({ pack: PackId.make("p") }),
    layer: {
      snippets: [
        { id: "continue", name: "继续", text: "继续", from: "card" },
        { id: "aside", name: "场外", text: "写细一点。", note: true, from: "card" },
      ],
    },
  }),
)
registry.set(stories, {
  current: StoryId.make(1),
  stories: [
    makeStoryRow({
      id: StoryId.make(1),
      card: CardId.make("fixture"),
      choices: makeChoices({ pack: PackId.make("p") }),
      updated: 0,
      turns: 2,
    }),
  ],
})

let approve = false
const agent = createAgent({ allow: (step) => !step.confirm || approve })
const [format, setFormat] = createSignal<"openai" | "anthropic" | "gemini">("openai")
const [template, setTemplate] = createSignal<"h-wave" | "h-plain">("h-wave")
const [deliver, setDeliver] = createSignal<"text" | "tool">("text")
const [sectionPicked, setSectionPicked] = createSignal<"a" | "b">("a")
const [searchProbe, setSearchProbe] = createSignal("")
const [stream, setStream] = createSignal(false)
const [take, setTake] = createSignal<"original" | "polished">("polished")
const [tickOn, setTickOn] = createSignal(false)
let deleted = 0
let picked = "openai"
let delivered = "text"
let section = "a"
let flipped = false
let ticked = false
let heldPicked = false
const [wave, setWave] = createSignal<Hat>({
  id: HatId.make("h-wave"),
  name: "浪潮",
  deliver: "tool",
  toolChoice: "auto",
})
let waveSaved: Hat | undefined
const sheet = dialogHandle()
const prompt = dialogHandle()
const modal = dialogHandle()
let openModel: ((m: ModelEntry) => void) | undefined
const [drawerOpen, setDrawerOpen] = createSignal(false)
let left = 0
const [sideWidth, setSideWidth] = createSignal<number>(SIDE.default)
const [sideFolded, setSideFolded] = createSignal(false)
const side = { width: SIDE.default as number, folded: false, track: [] as (number | null)[] }
const hand = (type: string, x: number) =>
  document
    .querySelector('[aria-label="侧栏宽度"]')!
    .dispatchEvent(
      new PointerEvent(type, { clientX: x, clientY: 40, button: 0, pointerId: 1, bubbles: true, isPrimary: true }),
    )
let held = false
const escape = () =>
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  )
const inViewport = (el: Element | null) => {
  const box = el?.getBoundingClientRect()
  return !!box && box.width > 0 && box.top >= 0 && box.bottom <= innerHeight
}
const checkAllNamed = () => {
  for (const e of agent.snapshot().filter((e) => !e.offPage)) check(e.label, `${e.component} ${e.ref} has no name`)
}

render(
  () => (
    <div class="settings">
      <Menu
        label="接口格式"
        value={format()}
        options={[
          { value: "openai", label: "OpenAI" },
          { value: "anthropic", label: "Anthropic" },
          { value: "gemini", label: "Gemini" },
        ]}
        onPick={(v) => (setFormat(v), (picked = v))}
      />
      <Menu
        label="锁定格式"
        disabled
        value="openai"
        options={[
          { value: "openai", label: "OpenAI" },
          { value: "gemini", label: "Gemini" },
        ]}
        onPick={() => (heldPicked = true)}
      />
      <Segment
        label="正文交付"
        value={deliver()}
        options={[
          { value: "text", label: "纯文本" },
          { value: "tool", label: "工具调用" },
        ]}
        onPick={(v) => (setDeliver(v), (delivered = v))}
      />
      <Segment
        label="设置分区"
        value={sectionPicked()}
        options={[
          { value: "a", label: "模型", icon: Check },
          { value: "b", label: "写作包", icon: Plus },
        ]}
        onPick={(v) => (setSectionPicked(v), (section = v))}
      />
      <SearchField value={searchProbe()} onInput={setSearchProbe} placeholder="搜索…" label="共享搜索" />
      <DeliveryToolBadge hat={wave()} onSave={(h) => (setWave(h), (waveSaved = h))} />
      <DeliveryTool hat={wave()} onSave={(h) => (setWave(h), (waveSaved = h))} />
      <Menu
        label="叙事模板"
        value={template()}
        options={[
          { value: "h-wave", label: "浪潮", wrap: true },
          { value: "h-plain", label: "常规" },
        ]}
        onPick={setTemplate}
      />
      <Switch label="流式输出" on={stream()} onFlip={() => (setStream((v) => !v), (flipped = !flipped))} />
      <Tick on={tickOn()} onFlip={() => (setTickOn((v) => !v), (ticked = !ticked))}>
        模拟模型读取
      </Tick>
      <footer class="actions">
        <Settlement
          node={{
            ...timelineNode(1, null, "正文"),
            stages: {
              lookup: { status: "failed", code: "no-model" },
              polish: { status: "failed", error: "private SDK message sk-example123" },
              record: { status: "failed", code: "no-model" },
              theater: { status: "failed", code: "provider-no-key" },
            },
          }}
        />
        <Settlement
          node={{
            ...timelineNode(2, null, ""),
            proseStatus: "failed",
            told: ["骰子落在六。"],
            stages: { narrate: { status: "failed", code: "upstream" } },
          }}
        />
        <StageMenu node={{ ...timelineNode(1, null, "正文"), plan, take: "polished" }} n={1} />
        <TakeSwitch node={{ ...timelineNode(1, null, "正文"), take: take() }} n={1} />
        <TakeSwitch node={timelineNode(3, null, "聊天")} n={3} />
        <StageMenu node={{ ...timelineNode(3, null, "聊天"), plan }} n={3} />
        <StageMenu node={{ ...timelineNode(4, null, "开场", ""), take: "original" }} n={4} />
      </footer>
      {/* Mount Confirm far down the page so top-layer viewport positioning is verified. */}
      <div style={{ height: "200vh" }} />
      <Composer />
      <ChatComposer placeholder={t("chat.message")} />
      <Confirm />
      <AppToasts />
      <AppTooltip />
      <CommandPalette />
      <StoryDialogs />
      <Lightbox />
      <div style={{ display: "grid", width: "160px", gap: "8px" }}>
        <MediaFrame
          id="media-ready-probe"
          as="figure"
          url="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
          label="渡口薄雾"
          lightbox
        />
        <MediaFrame id="media-broken-probe" as="figure" url="data:image/png;base64,broken" label="断缆旧图" lightbox />
        <MediaFrame id="media-missing-probe" as="figure" url={undefined} label="未明江景" lightbox />
      </div>
      <span id="install-keys">
        <InstallKeys />
      </span>
      <button id="drawer-trigger" onClick={() => setDrawerOpen(true)}>
        设置抽屉
      </button>
      <Drawer open={drawerOpen()} label="服务设置" onClose={() => setDrawerOpen(false)}>
        <button id="drawer-confirm" onClick={() => ask("确认删除", () => {})}>
          删除
        </button>
      </Drawer>
      <div class="canvas" style={{ position: "fixed", inset: "0 auto auto 0", width: "100px", height: "80px" }}>
        <Edge
          class="resizer"
          aria-label="侧栏宽度"
          style={{ position: "absolute", inset: "0", display: sideFolded() ? "none" : "block" }}
          width={sideWidth()}
          folded={sideFolded()}
          onTrack={(w) => side.track.push(w)}
          onWidth={(w) => (setSideWidth(w), (side.width = w))}
          onFold={() => (setSideFolded(true), (side.folded = true))}
          onDock={(w) => (setSideFolded(false), setSideWidth(w), (side.folded = false), (side.width = w))}
        />
      </div>
      <Swipe
        enabled={false}
        aria-label="桌面横滑"
        style={{ position: "fixed", inset: "200px auto auto 100px", width: "300px" }}
      >
        <div id="swipe-off" style={{ height: "60px" }} />
      </Swipe>
      <Sheet
        controller={sheet}
        heading="全部故事"
        focus="input[type=search]"
        onOpenChange={(open, details) => !open && held && details.reason === "escape-key" && details.cancel()}
      >
        <input type="search" aria-label="搜索故事" />
      </Sheet>
      <Prompt controller={prompt} title="重命名故事">
        <div class="row">
          <button type="button" class="chip state" onClick={() => prompt.close()}>
            取消
          </button>
        </div>
      </Prompt>
      <Modal controller={modal} title="模型设置" onClose={() => left++}>
        <div class="modal-body">正文</div>
      </Modal>
      <ModelDialog id="compat-prov" opener={(fn) => (openModel = fn)} />
      <div id="native-pop" popover>
        <button type="button">版本一</button>
      </div>
      <div id="facet-pop" class="facet-pop" popover="manual" />
    </div>
  ),
  document.getElementById("root")!,
)

const run = async () => {
  checkAllNamed()
  const labels = agent
    .snapshot()
    .filter((e) => !e.offPage)
    .map((e) => e.label)
  for (const l of ["接口格式", "正文交付", "流式输出", "模拟模型读取", "侧栏宽度"])
    check(labels.includes(l), `${l} is missing from the snapshot: ${labels.join(" | ")}`)

  // Disabled Swipe (desktop canvas layout): invisible to agent and ignores touch strokes (enabled Swipe is in swipe.tsx).
  check(!labels.includes("桌面横滑"), "a swipe that is off is out of the agent's sight")
  let closes = 0
  const [pageSteps, setPageSteps] = createSignal(1)
  const offPage = closable({ steps: pageSteps, close: () => (closes++, setPageSteps(0)) })
  const swipeEl = document.getElementById("swipe-off")!
  const swipeY = swipeEl.getBoundingClientRect().top + 30
  const sendSwipe = (type: string, x: number) =>
    swipeEl.dispatchEvent(
      new PointerEvent(type, {
        clientX: x,
        clientY: swipeY,
        button: 0,
        pointerId: 3,
        pointerType: "touch",
        isPrimary: true,
        bubbles: true,
      }),
    )
  sendSwipe("pointerdown", 120)
  for (let x = 136; x <= 280; x += 16) sendSwipe("pointermove", x)
  sendSwipe("pointerup", 280)
  await quiet()
  check(closes === 0, `a stroke on a swipe that is off does nothing (${closes})`)
  offPage()

  // Core @ui-sdk controls: Menu, Segment, icon Segment, Switch, disabled Menu, Tick.
  const set = await agent.act({
    steps: [
      { ref: "接口格式", action: "setValue", args: ["Gemini"] },
      { ref: "正文交付", action: "setValue", args: ["工具调用"] },
      { ref: "设置分区", action: "setValue", args: ["写作包"] },
      { ref: "流式输出", action: "setChecked", args: [true] },
      { ref: "模拟模型读取", action: "setChecked", args: [true] },
    ],
  })
  check(
    set.ok && picked === "gemini" && delivered === "tool" && section === "b" && flipped && ticked,
    `core controls: ${set.error?.message}`,
  )
  const lockedEntry = agent.snapshot().find((e) => e.label === "锁定格式")
  const lockedTrigger = document.querySelector<HTMLButtonElement>('button[aria-label="锁定格式"]')
  check(
    lockedEntry?.disabled &&
      lockedEntry.actions.length === 0 &&
      lockedTrigger?.disabled &&
      lockedTrigger.textContent?.includes("OpenAI"),
    `a disabled menu stays disabled and names its pick: ${JSON.stringify(lockedEntry)}`,
  )
  const locked = await agent.act({ steps: [{ ref: "锁定格式", action: "setValue", args: ["Gemini"] }] })
  check(!locked.ok && !heldPicked, "a disabled menu takes no pick")

  // Menu wrap: true indicator follows the active option.
  const wrapSel = `[role="img"][aria-label="${t("settings.wrapMark")}"]`
  const templateTrigger = document.querySelector<HTMLButtonElement>('button[aria-label="叙事模板"]')
  check(
    !!templateTrigger?.querySelector(wrapSel) &&
      !document.querySelector('button[aria-label="接口格式"]')?.querySelector(wrapSel),
    "Menu renders wrap indicator only when active option has wrap: true",
  )
  const unWrap = await agent.act({ steps: [{ ref: "叙事模板", action: "setValue", args: ["常规"] }] })
  await quiet()
  check(
    unWrap.ok && !templateTrigger?.querySelector(wrapSel),
    `switching away from a wrap option removes the indicator: ${unWrap.error?.message}`,
  )

  // PackImport & ItemTransferActions: file import modal / error and copy-to-pack destination list.
  const transferHost = document.body.appendChild(document.createElement("div"))
  const sourcePack = { id: PackId.make("first"), name: "First", entries: [{ id: "one", text: "本文" }] }
  const packOptions = [sourcePack, { id: PackId.make("next"), name: "Next" }]
  const endTransfer = render(
    () => (
      <>
        <PackImport packs={packOptions} onImported={() => {}} />
        <ItemTransferActions pack={sourcePack} packs={packOptions} section="entries" itemId="one" />
      </>
    ),
    transferHost,
  )
  await quiet()
  check(
    agent.snapshot().some((e) => e.label === t("writing.import") && e.actions.includes("press")) &&
      agent.snapshot().some((e) => e.label === t("packs.exportItem") && e.actions.includes("press")),
    "PackImport and ItemTransferActions export are reachable",
  )
  const fileInput = transferHost.querySelector<HTMLInputElement>('input[type="file"]')!
  const feedFile = (name: string, content: string) => {
    const dt = new DataTransfer()
    dt.items.add(new File([content], name, { type: "application/json" }))
    fileInput.files = dt.files
    fileInput.dispatchEvent(new Event("change", { bubbles: true }))
  }
  feedFile("broken.pack.json", "{not-json")
  check(
    await until(() => transferHost.querySelector('[role="alert"]')?.textContent === t("packs.invalidFile")),
    "PackImport reports invalid JSON files",
  )
  feedFile("imported.pack.json", JSON.stringify({ name: "Imported", entries: [] }))
  check(
    await until(() => !!document.querySelector(`button[aria-label="${t("packs.confirmImport")}"]`)),
    "PackImport opens the destination modal for a valid pack file",
  )
  escape()
  await quiet()
  const copyPop = await agent.act({ steps: [{ ref: t("packs.copyToPack"), action: "press" }] })
  await quiet()
  const copyTargets = [...document.querySelectorAll(`[aria-label="${t("packs.destination")}"] [role="option"]`)].map(
    (el) => el.textContent?.trim(),
  )
  check(
    copyPop.ok && copyTargets.join(",") === "Next",
    `ItemTransferActions copy popover lists only other packs: ${copyTargets.join(",")}`,
  )
  escape()
  await quiet()
  const movePop = await agent.act({ steps: [{ ref: t("packs.moveToPack"), action: "press" }] })
  await quiet()
  const moveTargets = [...document.querySelectorAll(`[aria-label="${t("packs.destination")}"] [role="option"]`)].map(
    (el) => el.textContent?.trim(),
  )
  check(
    movePop.ok && moveTargets.join(",") === "Next",
    `ItemTransferActions move popover lists only other packs: ${moveTargets.join(",")}`,
  )
  endTransfer()
  transferHost.remove()
  await quiet()

  // DeliveryTool: toolChoice, wrap toggle, validation of tool name, save and restore default.
  const dtRes = await agent.act({
    steps: [
      { ref: "调用方式", action: "setValue", args: ["强制"] },
      { ref: "工具封装", action: "setChecked", args: [true] },
    ],
  })
  await quiet()
  check(
    dtRes.ok && waveSaved?.toolChoice === "force" && waveSaved.wrap === true,
    `delivery tool: ${dtRes.error?.message}`,
  )
  const badge = document.querySelector<HTMLButtonElement>(".hat-tool-badge")!
  check(badge.querySelector("code")?.textContent === "narrative", "the delivery tool badge shows its current name")
  badge.click()
  await quiet()
  const toolModal = document.querySelector<HTMLElement>(".modal[data-open]")!
  const nameBox = toolModal.querySelector<HTMLInputElement>("#hat-tool-name")!
  const descBox = toolModal.querySelector<HTMLTextAreaElement>("#hat-tool-description")!
  check(
    nameBox.value === "narrative" &&
      descBox.value === "Deliver the complete scene narration." &&
      ![...toolModal.querySelectorAll("button")].some((b) => b.textContent === t("packs.restoreDefault")),
    `the default tool reads as editable text: ${nameBox.value} / ${descBox.value}`,
  )
  nameBox.value = "1 bad"
  nameBox.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  const saveBtn = [...toolModal.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === t("common.save"),
  )!
  check(
    nameBox.getAttribute("aria-invalid") === "true" && !!toolModal.querySelector('[role="alert"]') && saveBtn.disabled,
    "a bad tool name is refused and disables save",
  )
  nameBox.value = "actual_content"
  nameBox.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  saveBtn.click()
  await quiet()
  check(
    waveSaved?.tool?.name === "actual_content" &&
      waveSaved.wrap === true &&
      badge.querySelector("code")?.textContent === "actual_content",
    `a good tool name is written with the wrap kept: ${JSON.stringify(waveSaved)}`,
  )
  badge.click()
  await quiet()
  const reopened = document.querySelector<HTMLElement>(".modal[data-open]")!
  ;[...reopened.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent === t("packs.restoreDefault"))!
    .click()
  await quiet()
  ;[...reopened.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === t("common.save"))!.click()
  await quiet()
  check(
    !waveSaved?.tool && waveSaved?.wrap === true && badge.querySelector("code")?.textContent === "narrative",
    `restoring the default drops the tool's own wording: ${JSON.stringify(waveSaved)}`,
  )

  // Persona picker: arrow navigation moves without picking; agent pick closes the sheet.
  const prevTabs = registry.get(tabs)
  registry.set(tabs, {
    active: 1,
    list: [{ chat: null, id: 1, story: StoryId.make(1), card: CardId.make("fixture"), page: "reader", under: [] }],
  })
  registry.set(personas, [{ id: "persona-a", name: "阿青", text: "" }] as never)
  openPicker()
  await quiet()
  const option = document.querySelector<HTMLElement>('[role="option"]')!
  option.focus()
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))
  await quiet()
  check(!!document.querySelector('[role="listbox"]'), "an arrow in the persona picker moves without picking")
  const pickPersona = await agent.act({ steps: [{ ref: "选择人设", action: "setValue", args: ["阿青"] }] })
  await quiet()
  check(pickPersona.ok && !document.querySelector('[role="listbox"]'), `persona picker: ${pickPersona.error?.message}`)
  // The picker has closed by the time a pick is refused: a notice says so.
  refusePick = true
  openPicker()
  await quiet()
  await agent.act({ steps: [{ ref: "选择人设", action: "setValue", args: ["阿青"] }] })
  check(
    await until(() => document.querySelector(".app-toast-desc")?.textContent === t("common.saveFailed")),
    "a refused persona pick is said",
  )
  refusePick = false
  document.querySelector<HTMLButtonElement>(".app-toast-close")?.click()
  await quiet()
  registry.set(tabs, prevTabs)

  // Settlement, StageMenu, head-interrupted settlement, and Composer send/stop availability.
  await quiet()
  const footerText = document.querySelector("footer.actions")!.textContent ?? ""
  const footerButtons = new Set(
    [...document.querySelectorAll<HTMLButtonElement>("footer.actions button")].map((b) => b.textContent),
  )
  check(
    footerText.includes(t("app.stageInternalFailure")) && !footerText.includes("sk-example123"),
    "a legacy raw stage error stays out of the reader",
  )
  check(
    footerButtons.has(t("app.chooseModel")) && footerButtons.has(t("app.goProviders")),
    "stage failures route to model and provider settings",
  )
  // The turn went on without its lookup: the strip leads to that task's settings, and has nothing to retry or skip.
  const lookup = t(stageNames.lookup)
  const strip = [...document.querySelectorAll("footer.actions .settlement")].find(
    (el) => el.querySelector("p")?.textContent === lookup,
  )
  check(strip, "a failed lookup is said")
  for (const key of ["readings.retryStage", "readings.skipStage"] as const)
    check(!strip!.querySelector(`[aria-label="${t(key, { stage: lookup })}"]`), `a failed lookup has no ${key}`)
  const [wasAt, tabsBefore] = [registry.get(settingsSection), registry.get(tabs)]
  strip!.querySelector<HTMLButtonElement>(".go")!.click()
  check(
    registry.get(settingsSection) === "agents" &&
      registry.get(pickedAtom).agents === WORLDKEEPER &&
      registry.get(taskAtom)[WORLDKEEPER] === "lookup",
    "it leads to the lookup's own settings",
  )
  stepOut()
  registry.set(settingsSection, wasAt)
  registry.set(tabs, tabsBefore)
  await quiet()
  for (const n of [3, 4])
    check(
      !document.querySelector(`[aria-label="${t("readings.stagesOf", { n })}"]`),
      "static openings and free chat have no empty stage menu",
    )
  check(document.querySelectorAll(".take").length === 1, "only a turn with two takes has the switch")
  const original = await agent.act({
    steps: [{ ref: t("readings.polishedOf", { n: 1 }), action: "setChecked", args: [false] }],
  })
  check(
    original.ok && requests.some((b) => b.includes('"kind":"showPolished"') && b.includes('"shown":false')),
    "the take switch asks for the narrator's prose",
  )
  await quiet()
  const priorLog = registry.get(log)
  const priorCard = registry.get(card)!
  const priorTabs = registry.get(tabs)
  const state = {
    schema: { type: "object", properties: { notes: { type: "string", title: "纪事" } } },
    initial: { notes: "" },
  }
  registry.set(card, { ...priorCard, state })
  registry.set(tabs, {
    active: 1,
    list: [{ chat: null, id: 1, story: StoryId.make(1), card: priorCard.id, page: "reader", under: [] }],
  })
  // a turn made of an action alone (no line) whose plan opened record, stopped before it ran
  const missing = { ...timelineNode(1, null, "正文", ""), plan }
  const settled = { ...timelineNode(3, 1, "正文"), plan, stages: { record: { status: "committed" as const } } }
  const opening = timelineNode(5, null, "开场", "")
  const settleButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>("footer.actions button")].find(
      (b) => b.textContent === t("readings.settleTurn"),
    )
  registry.set(log, Log.of({ nodes: [missing, settled], head: settled.id }))
  await quiet()
  check(!settleButton(), "neither a historical turn nor a settled head offers settlement")
  registry.set(log, Log.of({ nodes: [missing, settled], head: missing.id }))
  await quiet()
  check(settleButton()?.type === "button", "a head interrupted before its requested record offers settlement")
  const closed = { ...missing, plan: { ...plan, record: "off" as const } }
  registry.set(log, Log.of({ nodes: [closed], head: closed.id }))
  await quiet()
  check(!settleButton(), "a turn whose frozen plan closed record owes no settlement")
  registry.set(log, Log.of({ nodes: [opening], head: opening.id }))
  await quiet()
  check(!settleButton(), "a static opening, which no plan ran on, owes no record")
  registry.set(log, Log.of({ nodes: [missing, settled], head: missing.id }))
  await quiet()
  registry.set(card, priorCard)
  await quiet()
  check(!settleButton(), "disabling the requested record removes the head action")
  registry.set(tabs, priorTabs)

  const failed = {
    ...timelineNode(1, null, "正文"),
    stages: { record: { status: "failed" as const }, passage: { status: "failed" as const } },
  }
  registry.set(log, Log.of({ nodes: [failed], head: failed.id }))
  updateComposition({ text: "继续" })
  await quiet()
  const sendBtn = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.send")}"]`)
  check(sendBtn()?.disabled === false, "a failed stage leaves the composer open")
  const storyListing = registry.get(stories)
  if (storyListing?.current !== null && storyListing?.current !== undefined) {
    registry.set(stories, {
      ...storyListing,
      stories: storyListing.stories.map((row) =>
        row.id === storyListing.current ? { ...row, preparing: failed.id } : row,
      ),
    })
    await quiet()
    check(
      sendBtn()?.disabled === false && document.querySelector(`button[aria-label="${t("composer.stopPreparation")}"]`),
      "sleep-time direction can be stopped independently while Send remains available",
    )
    const stopButton = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("composer.stopPreparation")}"]`,
    )
    stopButton?.click()
    check(await until(() => stopButton?.disabled && releaseStop), "Stop acknowledges the pending request")
    stopButton?.click()
    check(stopCalls === 1 && !sendBtn()?.disabled, "a slow Stop cannot be sent twice or hold Send")
    releaseStop?.()
    await quiet()
    registry.set(stories, storyListing)
  }
  registry.set(stage, "narrate")
  flush()
  check(
    !!document.querySelector(`button[aria-label="${t("composer.stop")}"]`),
    "Stop is available while a stage is running",
  )
  registry.set(stage, null)
  registry.set(log, priorLog)
  updateComposition({ text: "" })
  await quiet()

  // Confirm: shows in viewport even below 200vh, requires approval, runs once and leaves the page.
  ask("删除密钥?", () => deleted++)
  await quiet()
  check(inViewport(document.querySelector('[role="alertdialog"], [role="dialog"]')), "the confirm shows in the window")
  const press = { steps: [{ ref: "删除密钥?", action: "press", args: ["删除"] }] }
  const refused = await agent.act(press)
  check(!refused.ok && deleted === 0, "a delete without a person is refused")
  approve = true
  const allowed = await agent.act(press)
  await quiet()
  check(allowed.ok && deleted === 1, `an approved delete runs once: ${allowed.error?.message} (${deleted})`)
  check(!document.querySelector(".confirm"), "an answered confirm leaves the page")

  // Composer slash menu (#snippets): keyboard open/search/attach, subpage/Backspace, note focus, and button tap.
  const line = document.querySelector<HTMLTextAreaElement>(".composer textarea:not(.note)")!
  const noteBox = document.querySelector<HTMLTextAreaElement>(".composer textarea.note")!
  const field = () => document.querySelector<HTMLInputElement>("#snippets input")
  const rows = () =>
    [...document.querySelectorAll<HTMLElement>('#snippets [data-slot="command-item"]')]
      .filter((r) => r.getClientRects().length > 0)
      .map((r) => r.querySelector(".name")?.textContent + (r.hasAttribute("data-highlighted") ? "*" : ""))
  const key = (el: Element, k: string) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }))
  const type = (text: string) => {
    field()!.value = text
    field()!.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  line.focus()
  await quiet()
  key(line, "/")
  await quiet()
  check(document.activeElement === field(), "the slash key opens the menu with the hand in its field")
  check(
    rows().join(" ") === "继续 场外 写作包 卡片 写一句场外 上传文本文件",
    `the first page, no row lit yet: ${rows().join(" ")}`,
  )
  key(field()!, "ArrowDown")
  await quiet()
  check(rows()[0] === "继续*", `an arrow lights the first row: ${rows().join(" ")}`)
  type("细腻")
  await quiet()
  check(rows().join(" ") === "细腻描写*", `a search from the first page reaches a filed entry: ${rows().join(" ")}`)
  key(field()!, "Enter")
  await quiet()
  check(
    registry.get(composition).invocations.some((i) => i.resourceId === "pack:p/guide"),
    "Enter attaches the entry to the turn",
  )
  check(!sendBtn()?.disabled, "a chip alone can send a turn")
  check(!document.querySelector("#snippets") && document.activeElement === line, "and the hand is back in the line")
  key(line, "/")
  await quiet()
  type("卡片")
  await quiet()
  key(field()!, "Enter")
  await quiet()
  check(rows().join(" ") === "查看线索", `Enter on a tools row opens its page, nothing lit: ${rows().join(" ")}`)
  key(field()!, "Backspace")
  await quiet()
  check(
    field()!.value === "卡片" && rows().some((r) => r.startsWith("卡片")),
    `Backspace on the empty field goes back to the first page and its search: ${rows().join(" ")}`,
  )
  type("场外")
  await quiet()
  key(field()!, "Enter")
  await quiet()
  check(
    registry.get(composition).note === "写细一点。" && document.activeElement === noteBox,
    "a note snippet writes into the note and focuses the note box",
  )
  const plus = document.querySelector<HTMLElement>(".composer .line-row > .icon")!
  const tap = (el: HTMLElement) => {
    const at = { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0 }
    el.dispatchEvent(new PointerEvent("pointerdown", at))
    el.dispatchEvent(new PointerEvent("pointerup", at))
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))
  }
  line.focus()
  tap(plus)
  await quiet()
  check(
    !!document.querySelector("#snippets") && document.activeElement === line,
    "a press opens the menu and leaves the hand in the line",
  )
  tap(plus)
  check(
    await until(() => !document.querySelector("#snippets"), 160),
    "a second press on the button closes the menu, quickly",
  )
  tap(plus)
  await quiet()
  ;[...document.querySelectorAll<HTMLElement>('#snippets [data-slot="command-item"]')][0].click()
  await quiet()
  check(
    registry.get(composition).text === "继续" && !document.querySelector("#snippets"),
    `a press on a snippet fills the line: ${registry.get(composition).text}`,
  )

  // Edge (sidebar resizer): agent clamp, ArrowLeft step, drag-release spring settle, Escape cancel, click fold, agent fold (math is in fold.test.ts).
  const widen = await agent.act({ steps: [{ ref: "侧栏宽度", action: "setWidth", args: [900] }] })
  await quiet()
  check(!widen.ok && side.width === SIDE.max, `an agent's width stays in the band: ${widen.error?.message}`)
  document
    .querySelector('[aria-label="侧栏宽度"]')!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))
  check(await until(() => side.width === SIDE.max - 16), `an arrow key steps the width (${side.width})`)
  const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r))
  side.track = []
  hand("pointerdown", side.width)
  for (const x of [340, 400, 460]) {
    await nextFrame()
    hand("pointermove", x)
  }
  await nextFrame()
  hand("pointerup", 460)
  check(await until(() => side.track.at(-1) === null), "drag release past ceiling springs back and settles")
  const peak = Math.max(...side.track.filter((w) => w !== null))
  const after = side.track.slice(side.track.lastIndexOf(peak) + 1)
  check(peak > SIDE.max && peak < SIDE.max + 24, `past the ceiling the track gives, under its limit (${peak})`)
  check(
    after.filter((w) => w !== null && w > SIDE.max && w < peak).length >= 2 && after.at(-1) === null,
    `the release springs back over frames, then lets go: ${after.map((w) => w?.toFixed(1) ?? "null").join(" ")}`,
  )
  check(side.width === SIDE.max && !side.folded, `it rests at the ceiling (${side.width})`)
  const beforeDrag = side.width
  side.track = []
  hand("pointerdown", beforeDrag)
  hand("pointermove", 150)
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  check(
    await until(() => side.track.at(-1) === null && side.width === beforeDrag),
    `Escape puts the track back (${side.track.join(" ")})`,
  )
  hand("pointerup", 150)
  hand("pointerdown", side.width)
  hand("pointerup", side.width)
  check(await until(() => side.folded), "a click on the edge folds")
  setSideFolded(false)
  side.folded = false
  await quiet()
  const folds = await agent.act({ steps: [{ ref: "侧栏宽度", action: "fold" }] })
  check(folds.ok && (await until(() => side.folded)), `an agent folds it: ${folds.error?.message}`)

  // Sheet, Prompt, Modal, and Drawer stacking / focus restoration.
  void sheet.open()
  await quiet()
  check(inViewport(document.querySelector(".sheet")), "the sheet shows in the window")
  check(document.activeElement?.getAttribute("aria-label") === "搜索故事", "the sheet's focus lands on its search")
  check(
    agent.snapshot().some((e) => e.label === "全部故事" && e.open),
    "the open sheet is named by its heading",
  )
  void prompt.open()
  await quiet()
  check(inViewport(document.querySelector(".confirm")), "the prompt shows over the sheet")
  const dismiss = await agent.act({ steps: [{ ref: "重命名故事", action: "setOpen", args: [false] }] })
  await quiet()
  check(
    dismiss.ok && !document.querySelector(".confirm") && inViewport(document.querySelector(".sheet")),
    "the prompt closes alone; the sheet stays",
  )
  held = true
  escape()
  await quiet()
  check(inViewport(document.querySelector(".sheet")), "a sheet that refuses Escape stays")
  held = false
  escape()
  await quiet()
  check(!document.querySelector(".sheet"), "Escape closes the sheet")

  void modal.open()
  await quiet()
  check(inViewport(document.querySelector(".modal")) && left === 0, "the modal shows")
  modal.close()
  await quiet()
  check(!document.querySelector(".modal") && left === 1, `the modal's onClose runs once (${left})`)

  const trigger = document.getElementById("drawer-trigger")!
  trigger.focus()
  trigger.click()
  await quiet()
  const inner = document.getElementById("drawer-confirm")!
  check(inner.closest('[aria-modal="true"]'), "the settings drawer is modal")
  inner.focus()
  inner.click()
  await quiet()
  check(document.querySelector(".confirm")?.contains(document.activeElement), "the confirmation holds focus")
  escape()
  await quiet()
  check(
    !document.querySelector(".confirm") && !!document.querySelector(".side-drawer") && document.activeElement === inner,
    "Escape dismisses the confirmation before the drawer and restores focus inside",
  )
  escape()
  await quiet()
  check(!document.querySelector(".side-drawer") && document.activeElement === trigger, "drawer restores its opener")

  // MediaFrame & Lightbox: ready/error/missing states, agent open/close with focus restoration, broken Lightbox fallback.
  check(
    await until(() => document.querySelector("#media-ready-probe")?.getAttribute("data-state") === "ready"),
    "MediaFrame settles to ready once its image decodes",
  )
  check(
    await until(() => document.querySelector("#media-broken-probe")?.getAttribute("data-state") === "error"),
    "MediaFrame settles to error on broken image",
  )
  check(
    !document.querySelector("#media-broken-probe img") &&
      !document.querySelector("#media-broken-probe button") &&
      document.querySelector("#media-broken-probe")?.textContent?.includes("断缆旧图"),
    "broken MediaFrame hides img/button and renders alt fallback",
  )
  check(
    document.querySelector("#media-missing-probe")?.getAttribute("data-state") === "error" &&
      document.querySelector("#media-missing-probe")?.textContent?.includes("未明江景"),
    "undefined-url MediaFrame renders alt fallback immediately",
  )
  const mediaHit = document.querySelector<HTMLButtonElement>("#media-ready-probe button")!
  mediaHit.focus()
  const openImage = await agent.act({ steps: [{ ref: "渡口薄雾", action: "press" }] })
  await quiet()
  check(
    openImage.ok &&
      inViewport(document.querySelector(".lightbox")) &&
      (await until(() => document.querySelector(".lightbox img")?.getAttribute("data-state") === "ready")),
    `opening Lightbox via agent settles ready: ${openImage.error?.message}`,
  )
  checkAllNamed()
  check(
    agent.snapshot().some((e) => e.label === "渡口薄雾" && e.open),
    "open Lightbox is named by its image label in the agent snapshot",
  )
  const closeLb = await agent.act({ steps: [{ ref: "渡口薄雾", action: "setOpen", args: [false] }] })
  await quiet()
  check(
    closeLb.ok && !document.querySelector(".lightbox") && document.activeElement === mediaHit,
    "closing Lightbox via agent restores focus to its trigger",
  )
  openLightbox({ src: "data:image/png;base64,broken", label: "损坏大图" })
  await quiet()
  check(
    await until(() => document.querySelector(".lightbox")?.textContent?.includes("损坏大图")),
    "broken image inside Lightbox renders alt fallback",
  )
  const pressLbClose = await agent.act({ steps: [{ ref: "损坏大图", action: "press", args: ["关闭"] }] })
  await quiet()
  check(pressLbClose.ok && !document.querySelector(".lightbox"), "Lightbox DialogClose dismisses dialog")
  openLightbox({ src: "data:image/png;base64,broken", label: "程序关闭" })
  await quiet()
  closeLightbox()
  await quiet()
  check(!document.querySelector(".lightbox"), "closeLightbox() dismisses Lightbox")

  // ModelDialog chat defaults and structured output via the agent bridge.
  openModel?.({ id: ModelId.make("uncut-model") })
  await quiet()
  for (const detail of document.querySelectorAll<HTMLDetailsElement>(".modal details")) detail.open = true
  await quiet()
  checkAllNamed()
  const pickStructured = await agent.act({
    steps: [
      { ref: t("chat.set.temperature"), action: "setValue", args: [0] },
      { ref: t("chat.set.topP"), action: "setValue", args: [0.85] },
      { ref: "结构化输出", action: "setValue", args: ["工具调用"] },
      { ref: "uncut-model", action: "setOpen", args: [false] },
    ],
  })
  await quiet()
  check(
    pickStructured.ok &&
      savedModels[0]?.capabilities?.structured === "tool" &&
      savedModels[0]?.chatSampling?.temperature === 0 &&
      savedModels[0]?.chatSampling?.topP === 0.85,
    `closing ModelDialog commits chat sampling and structured output: ${JSON.stringify(savedModels)}`,
  )

  // Theme key browser round-trip (theme.test.ts defers DOM/localStorage cycling here).
  const themeKey = () => document.querySelectorAll<HTMLButtonElement>("#install-keys button")[1]
  const themeAt = () =>
    JSON.stringify([
      themeKey().getAttribute("aria-label"),
      document.documentElement.dataset["theme"] ?? null,
      localStorage.getItem("theme"),
    ])
  const round = [themeAt()]
  for (let i = 0; i < 3; i++) {
    themeKey().click()
    await quiet()
    round.push(themeAt())
  }
  check(
    round.join(" ") ===
      '["主题：跟随系统",null,null] ["主题：浅色","light","light"] ["主题：深色","dark","dark"] ["主题：跟随系统",null,null]',
    `the theme key goes round its three picks: ${round.join(" ")}`,
  )

  // Host seam in UI: copyKey flashes only on success; openExport cancel / error / save dialog lifecycle.
  const copies: unknown[] = []
  const flashes: boolean[] = []
  const saves: string[] = []
  let outcome: boolean | Error = false
  let refuse = false
  ;(globalThis as { tavernHost?: unknown }).tavernHost = {
    copy: async (text: string, options: unknown) => {
      if (refuse) throw new Error("refused")
      copies.push([text, options])
    },
    save: async (file: Blob, name: string) => {
      saves.push(`${name}: ${await file.text()}`)
      if (outcome instanceof Error) throw outcome
      return outcome
    },
  }
  await copyKey(Promise.resolve("sk-fixture"), (on) => flashes.push(on))
  refuse = true
  await copyKey("sk-fixture", (on) => flashes.push(on))
  check(
    JSON.stringify(copies) === '[["sk-fixture",{"concealed":true}]]' && flashes.join() === "true",
    `copyKey conceals secret and flashes only on success: ${JSON.stringify(copies)} ${flashes.join()}`,
  )

  openExport({ id: StoryId.make(7), title: "雨夜" } as StoryRow)
  await quiet()
  const exportOpen = () => !!document.querySelector(".confirm")?.textContent?.includes("导出「雨夜」")
  const exportAs = async (words: string) => {
    ;[...document.querySelectorAll<HTMLAnchorElement>(".confirm a")].find((a) => a.innerText.trim() === words)!.click()
    await quiet()
  }
  check(exportOpen(), "the export dialog opens on its story")
  await exportAs("阅读稿 .md")
  check(
    saves.join() === "雨夜.md: # 雨夜\n" && exportOpen() && !document.querySelector(".confirm [role=alert]"),
    "backing out of the picker leaves the export dialog open with no alert",
  )
  outcome = new Error("The file could not be saved: disk full")
  await exportAs("阅读稿 .md")
  check(
    exportOpen() &&
      !document.querySelector(".confirm [role=alert]") &&
      document.querySelector<HTMLElement>(".app-toast")?.innerText.includes(t("common.actionFailed")),
    "a save that failed reports via the global toast while keeping the dialog open",
  )
  outcome = true
  await exportAs("完整树 .json")
  check(saves.length === 3 && !document.querySelector(".confirm"), "a saved export closes the dialog")
  delete (globalThis as { tavernHost?: unknown }).tavernHost

  // System back edge cases not in back.tsx: stale reload unwind, .facet-pop ignored, native popover=auto, forward unwind, page-level input blur, Lightbox.
  touch()
  history.pushState({ back: 1 }, "")
  history.pushState({ back: 2 }, "")
  const unmountBack = mountBack()
  check(
    await until(() => (history.state as { back?: number } | null)?.back === undefined),
    "mountBack unwinds stale reload history entries",
  )
  const facetPop = document.getElementById("facet-pop")!
  facetPop.showPopover()
  await quiet()
  check(history.state === null, "`.facet-pop` takes no history entry")
  facetPop.hidePopover()
  const nativePop = document.getElementById("native-pop")!
  nativePop.showPopover()
  check(
    await until(() => (history.state as { back?: number } | null)?.back === 1),
    "a native popover takes a back entry",
  )
  history.back()
  check(await until(() => !nativePop.matches(":popover-open")), "system back closes a native popover=auto")
  openPage("settings")
  check(
    await until(() => (history.state as { back?: number } | null)?.back === 1),
    "a page over home takes a back entry",
  )
  nativePop.showPopover()
  check(
    await until(() => (history.state as { back?: number } | null)?.back === 2),
    "a popover over a page takes a second back entry",
  )
  history.back()
  check(
    await until(() => !nativePop.matches(":popover-open") && (history.state as { back?: number } | null)?.back === 1),
    "back closes the popover while keeping the page open",
  )
  const forwardOverPage = new Promise<void>((r) => addEventListener("popstate", () => r(), { once: true }))
  history.forward()
  await forwardOverPage
  check(
    await until(() => registry.get(page) === "settings" && (history.state as { back?: number } | null)?.back === 1),
    `browser forward onto a popped entry unwinds without closing the open page (${JSON.stringify(registry.get(page))})`,
  )
  line.focus()
  history.back()
  check(
    await until(
      () =>
        registry.get(page) === "home" &&
        document.activeElement !== line &&
        (history.state as { back?: number } | null)?.back === undefined,
    ),
    `system back with a focused field blurs it and closes the page (${JSON.stringify(registry.get(page))})`,
  )
  const forwardAtHome = new Promise<void>((r) => addEventListener("popstate", () => r(), { once: true }))
  history.forward()
  await forwardAtHome
  check(
    await until(() => registry.get(page) === "home" && (history.state as { back?: number } | null)?.back === undefined),
    "browser forward from home unwinds the popped entry instead of stranding back=1",
  )
  openLightbox({
    src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    label: "夜航潮涨",
  })
  check(
    await until(() => !!document.querySelector(".lightbox") && (history.state as { back?: number } | null)?.back === 1),
    "opening Lightbox takes a system back entry",
  )
  history.back()
  check(
    await until(
      () => !document.querySelector(".lightbox") && (history.state as { back?: number } | null)?.back === undefined,
    ),
    "system back closes Lightbox cleanly",
  )
  unmountBack()

  // Sidebar & CardPage popovers: `#` facet search focus retention, tag popover focus, openings selection.
  const localRow = { id: "local", name: "测试卡", card: CardId.make("fixture"), tags: ["悬疑"] }
  const { meta, ...projection } = cardView(
    {
      id: CardId.make("fixture"),
      title: "测试卡",
      fiction: [],
      greetings: [
        {
          text: "第一幕开场",
          patches: Array.from({ length: 50 }, () => ({ op: "replace" as const, path: "/clue", value: 3 })),
        },
        { title: "第二幕 · 很长很长的标题".repeat(6), text: "雾从江面上来。".repeat(60) },
        { note: "从雨里写起。" },
      ],
      lore: [{ id: "note", layers: ["一段线索"], unlock: { all: [] }, offer: { any: [] } }],
      guard: [],
      state: {
        schema: {
          type: "object",
          properties: { clue: { type: "integer", title: "线索度", minimum: 0, maximum: 10 } },
        },
        initial: { clue: 0 },
      },
    },
    {},
  )
  registry.set(cards, [{ ...meta, origin: { via: "file" } }])
  registry.set(locals, { fixture: localRow })
  registry.set(stories, { current: null, stories: [] })
  registry.set(card, {
    ...meta,
    ...projection,
    local: localRow,
    origin: { via: "file" },
    choices: makeChoices(),
    own: { names: {}, theaters: [] },
  })
  flush()
  const host = Object.assign(document.createElement("div"), {
    style:
      "position:fixed;inset:40px auto auto 40px;width:320px;height:560px;z-index:50;display:flex;flex-direction:column",
  })
  document.body.append(host)
  const disposePops = render(
    () => (
      <>
        <div style={{ height: "280px", position: "relative" }}>
          <Sidebar />
        </div>
        <div class="stage-card" style={{ height: "280px" }}>
          <CardPage />
        </div>
      </>
    ),
    host,
  )
  await quiet()
  checkAllNamed()

  const shelfInput = host.querySelector<HTMLInputElement>('input[aria-label="搜索卡片…"]')!
  shelfInput.focus()
  shelfInput.value = "#"
  shelfInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  check(
    !!document.getElementById("facets-side") && document.activeElement === shelfInput,
    "`#` opens facet popover while keeping focus in search",
  )
  tap(document.querySelector<HTMLElement>("#facets-side button")!)
  await quiet()
  check(
    document.activeElement === shelfInput && !!document.getElementById("facets-side"),
    "clicking a facet keeps focus in search and keeps facet popover open",
  )
  escape()
  await quiet()
  check(
    !document.getElementById("facets-side") && document.activeElement === shelfInput,
    "Escape dismisses facet popover while keeping focus in search",
  )

  shelfInput.blur()
  registry.set(tabs, {
    active: 1,
    list: [{ chat: null, id: 1, story: null, card: CardId.make("fixture"), page: "card", under: ["home"] }],
  })
  flush()
  await quiet()
  const openTagRes = await agent.act({ steps: [{ ref: "添加标签", action: "setOpen", args: [true] }] })
  await quiet()
  check(openTagRes.ok && !!document.activeElement?.closest("#tags-side"), "opening tag popover focuses inside it")
  escape()
  await quiet()

  const openOpeningsRes = await agent.act({ steps: [{ ref: "选择开场白", action: "setOpen", args: [true] }] })
  await quiet()
  check(openOpeningsRes.ok && !!document.getElementById("openings"), "agent opens openings popover")
  const lines = [...document.querySelectorAll<HTMLButtonElement>("#openings button")]
  const heights = lines.map((b) => b.getBoundingClientRect().height)
  check(new Set(heights).size === 1, `every opening card is one height: ${heights.join()}`)
  check(
    !lines[0]?.textContent?.includes("线索度") && lines[2]?.textContent?.includes("现场生成从雨里写起。"),
    `a card names no state, and says when its prose is still to be written: ${lines.map((b) => b.textContent).join(" | ")}`,
  )
  lines[1]?.click()
  await quiet()
  check(!document.getElementById("openings"), "picking an opening closes #openings")
  disposePops()
  host.remove()

  // CheckpointControl: agent open, Revert->Cancel, and Pin without extra fetch (revert/conflict/reload are in checkpoint-editors.tsx).
  const cpHost = document.createElement("div")
  cpHost.style.cssText = "position:fixed;top:16px;right:16px;z-index:20"
  document.body.appendChild(cpHost)
  const [cpWatch, setCpWatch] = createSignal(0)
  const cpSession = {
    async flush() {
      return { state: "clean" as const }
    },
    async quiesce() {},
    disarm() {},
    async reload() {},
    rev: () => undefined,
  }
  const disposeCp = render(
    () => <CheckpointControl kind="hat" id="h-cp" watch={cpWatch()} session={cpSession} />,
    cpHost,
  )
  flush()
  await quiet()
  const cpPopBtn = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".checkpoint-pop button")].find(
      (b) => b.textContent.trim() === label,
    )
  const cpOpenClean = await agent.act({ steps: [{ ref: "快照", action: "setOpen", args: [true] }] })
  await quiet()
  check(
    cpOpenClean.ok &&
      !!document.querySelector(".checkpoint-pop")?.textContent?.includes("与初始基线一致") &&
      !cpPopBtn("回退…"),
    "CheckpointControl clean state shows baseline without revert action",
  )
  escape()
  await quiet()

  cpStanding = { status: "drifted", workingHash: HASH_B, anchorHash: HASH_A, updatedAt: null }
  setCpWatch((n) => n + 1)
  flush()
  await quiet()
  await agent.act({ steps: [{ ref: "快照", action: "setOpen", args: [true] }] })
  await quiet()
  cpPopBtn("回退…")?.click()
  await quiet()
  check(!!cpPopBtn("取消") && !!cpPopBtn("确认回退"), "CheckpointControl enters inline confirm state")
  cpPopBtn("取消")?.click()
  await quiet()
  check(!!cpPopBtn("更新快照") && !!cpPopBtn("回退…"), "CheckpointControl cancel returns to drifted actions")
  cpCalls.length = 0
  cpPopBtn("更新快照")?.click()
  await quiet()
  check(
    cpCalls.join(",") === "POST:pin" && cpHost.querySelector("[data-status]")?.getAttribute("data-status") === "clean",
    `Pin submits without extra fetch and returns to clean: ${cpCalls.join(",")}`,
  )

  // Its milestones: the closed key asks for the standing alone; the panel keeps, names and deletes them where it stands.
  cpCalls.length = 0
  setCpWatch((n) => n + 1)
  flush()
  await quiet()
  check(cpCalls.join() === "GET", `a change behind the closed panel reads no milestones: ${cpCalls.join()}`)
  await agent.act({ steps: [{ ref: "快照", action: "setOpen", args: [true] }] })
  await quiet()
  const cpPress = async (label: string) => {
    const key = [...document.querySelectorAll<HTMLButtonElement>(".checkpoint-pop button")].find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent.trim()) === label,
    )
    check(key && !key.disabled, `the panel has a key for ${label}`)
    key?.click()
    await quiet()
  }
  const cpKeep = async (name: string) => {
    const field = document.querySelector<HTMLInputElement>(".checkpoint-milestones input")!
    field.value = name
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet()
    await cpPress(t("checkpoint.saveMilestone"))
  }
  const cpRows = () =>
    [...document.querySelectorAll(".checkpoint-milestones li")].map((row) => row.textContent.trim().slice(0, 4))
  await cpKeep("第一幕完")
  await cpKeep("雨夜之前")
  const cpField = document.querySelector<HTMLInputElement>(".checkpoint-milestones input")
  check(
    cpRows().join() === "雨夜之前,第一幕完" && cpField?.value === "" && cpCalls.at(-1) === "POST:anchors@b",
    `a milestone is kept by the working hash, listed first, and the panel stays: ${cpRows().join()} ${cpCalls.join()}`,
  )
  const cpPanel = document.querySelector<HTMLElement>(".checkpoint-pop")!
  await cpPress(t("checkpoint.deleteMilestone", { name: "第一幕完" }))
  check(
    !document.querySelector(".checkpoint-milestones") &&
      cpPanel.textContent.includes(t("checkpoint.deletePrompt", { name: "第一幕完" })),
    "deleting one asks in the panel's one place, over nothing else to press",
  )
  await cpPress(t("checkpoint.confirmDelete"))
  check(cpRows().join() === "雨夜之前", `the deleted one leaves the list: ${cpRows().join()}`)
  disposeCp()
  cpHost.remove()

  // PromptsTab two-slot palette group limit (full PromptsTab CRUD/persistence is in checkpoint-editors.tsx).
  const promptHost = document.createElement("div")
  document.body.append(promptHost)
  const [voice, setVoice] = createSignal<import("../src/library.ts").Pack>({
    id: PackId.make("voice"),
    name: "声音",
    entries: [
      { id: "one", text: "A.", tag: "echo" },
      { id: "four", text: "D.", tag: "echo", enabled: false },
      { id: "five", text: "E." },
    ],
  })
  const closePrompts = render(
    () => (
      <PromptsTab
        source="pack"
        pack={voice()}
        reload={0}
        onSave={(edit) => {
          setVoice(edit)
          return Promise.resolve()
        }}
      />
    ),
    promptHost,
  )
  await quiet()
  promptHost.querySelector<HTMLButtonElement>(".prompt-palette-head")!.click()
  await quiet()
  promptHost.querySelector<HTMLButtonElement>(".prompt-palette-card-trigger")!.click()
  await quiet()
  const openEntry = async (index: number) => {
    document.querySelector<HTMLButtonElement>(`[role="dialog"] button[aria-label="${t("common.close")}"]`)?.click()
    await quiet()
    promptHost.querySelectorAll<HTMLButtonElement>(".prompt-row")[index].click()
    await quiet()
  }
  const group = t("prompts.standTag")
  const echo = paletteLabel("echo")
  const full = t("prompts.paletteFull", { name: echo })
  await openEntry(2)
  await agent.act({ steps: [{ ref: group, action: "setOpen", args: [true] }] })
  await quiet()
  const fullOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === full)
  check(fullOption?.getAttribute("aria-disabled") === "true", "a disabled prompt still takes a palette slot")
  fullOption?.click()
  await quiet()
  check(!untrack(voice).entries?.[2].tag, "a full two-slot group refuses a third assignment")
  await agent.act({ steps: [{ ref: group, action: "setOpen", args: [false] }] })
  await openEntry(0)
  const clear = await agent.act({ steps: [{ ref: group, action: "setValue", args: [t("prompts.noPaletteGroup")] }] })
  check(clear.ok && (await until(() => !untrack(voice).entries?.[0].tag)), "a member can leave its full group")
  await openEntry(2)
  const add = await agent.act({ steps: [{ ref: group, action: "setValue", args: [echo] }] })
  check(add.ok && (await until(() => untrack(voice).entries?.[2].tag === "echo")), "the free slot can be reused")
  closePrompts()
  promptHost.remove()

  // PolishTab: filters, tag <-> max sync, narration-only live test highlights, semantic judge modal, More menu.
  const polishHost = document.createElement("div")
  document.body.append(polishHost)
  const [polishPack, setPolishPack] = createSignal<import("../src/library.ts").Pack>({
    id: PackId.make("polish-fixture"),
    name: "润色测试包",
    lexicon: [
      { id: "lex-a", label: "指节发白", pattern: "指节.{0,12}?白", tag: "cliche" },
      { id: "lex-b", label: "比喻连词", pattern: "(仿佛|宛如)", tag: "density", max: 2 },
    ],
    polish: {
      echo: true,
      judges: [{ id: "j-1", label: "结尾钩子", scope: "tail", judge: "结尾是否存在反问？" }],
    },
  })
  const closePolish = render(
    () => (
      <PolishTab
        pack={polishPack()}
        onSave={(edit) => {
          setPolishPack(edit)
          return Promise.resolve()
        }}
      />
    ),
    polishHost,
  )
  await quiet()
  checkAllNamed()
  const editLex = await agent.act({
    steps: [
      { ref: t("polish.filterCapped"), action: "press" },
      { ref: "比喻连词", action: "press" },
      { ref: t("polish.tagLabel"), action: "setValue", args: [t("polish.tagFiller")] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    editLex.ok &&
      (await until(() => {
        const row = untrack(polishPack).lexicon?.find((e) => e.id === "lex-b")
        return row?.tag === "filler" && row.max === undefined
      })),
    "changing density tag to filler clears max",
  )
  const testLex = await agent.act({
    steps: [
      { ref: t("polish.filterBan"), action: "press" },
      { ref: "指节发白", action: "press" },
      { ref: t("polish.testMatch"), action: "setOpen", args: [true] },
      {
        ref: t("polish.testSample"),
        action: "setValue",
        args: ["他指节泛白。她说：「指节发白。」他活动指节。天色泛白。"],
      },
    ],
  })
  await quiet()
  const marks = [...document.querySelectorAll("mark")].map((el) => el.textContent)
  check(
    testLex.ok && marks.length === 1 && marks[0] === "指节泛白",
    `in-place test highlights only the matched narration token (got ${JSON.stringify(marks)})`,
  )
  const promoteLex = await agent.act({
    steps: [
      { ref: t("polish.tagLabel"), action: "setValue", args: [t("polish.tagDensity")] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    promoteLex.ok &&
      (await until(() => {
        const row = untrack(polishPack).lexicon?.find((e) => e.id === "lex-a")
        return row?.tag === "density" && row.max === 2
      })),
    "changing cliche tag to density sets default max",
  )
  const editJudge = await agent.act({
    steps: [
      { ref: t("polish.filterSemantic"), action: "press" },
      { ref: "结尾钩子", action: "press" },
      { ref: t("polish.judgeScope"), action: "setValue", args: [t("polish.scopeParagraph")] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    editJudge.ok && (await until(() => untrack(polishPack).polish?.judges?.[0].scope === "paragraph")),
    "semantic judge modal updates scope to paragraph",
  )
  const openMore = await agent.act({ steps: [{ ref: t("polish.more"), action: "setOpen", args: [true] }] })
  await quiet()
  check(
    openMore.ok &&
      [...document.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes(t("writing.import"))) &&
      [...document.querySelectorAll('[role="menuitemcheckbox"]')].some((m) =>
        m.textContent?.includes(t("polish.echo")),
      ),
    "PolishTab More menu opens with Echo toggle and Import item",
  )
  await agent.act({ steps: [{ ref: t("polish.more"), action: "setOpen", args: [false] }] })
  await quiet()
  closePolish()
  polishHost.remove()

  // ProductsTab & InputsTab: modal editing via Segment controls and save.
  const prodHost = document.createElement("div")
  document.body.append(prodHost)
  const [prodPack, setProdPack] = createSignal<import("../src/library.ts").Pack>({
    id: PackId.make("prod-fixture"),
    name: "产物测试包",
    theaters: [
      {
        id: ProductId.make("th-1"),
        label: "小剧场",
        text: "写一段小剧场",
        trigger: "demand",
      },
      {
        id: ProductId.make("composer-1"),
        label: "输入建议",
        text: "给出几个可选动作",
        surface: "composer",
        schema: { type: "array", items: { type: "string" } },
      },
    ],
    format: [{ id: "fmt-1", label: "「」", text: "「", after: "」" }],
    snippets: [{ id: "sn-1", name: "继续", text: "继续描写。" }],
  })
  const closeProd = render(
    () => (
      <ProductsTab
        source="pack"
        pack={prodPack()}
        packs={[prodPack()]}
        onSave={(edit) => {
          setProdPack(edit)
          return Promise.resolve()
        }}
      />
    ),
    prodHost,
  )
  await quiet()
  checkAllNamed()
  const manualFilter = await agent.act({ steps: [{ ref: t("packs.manual"), action: "press" }] })
  await quiet()
  check(
    manualFilter.ok &&
      !!prodHost.querySelector('[data-pack-item="th-1"]') &&
      !prodHost.querySelector('[data-pack-item="composer-1"]'),
    "the manual filter includes only products triggered manually",
  )
  const turnFilter = await agent.act({ steps: [{ ref: t("packs.everyTurn"), action: "press" }] })
  await quiet()
  check(
    turnFilter.ok &&
      !!prodHost.querySelector('[data-pack-item="composer-1"]') &&
      !prodHost.querySelector('[data-pack-item="th-1"]'),
    "the every-turn filter includes unjudged automatic products",
  )
  const editComposer = await agent.act({
    steps: [
      { ref: t("packs.editTheater", { name: "输入建议" }), action: "press" },
      { ref: t("packs.trigger"), action: "setValue", args: [t("packs.manual")] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    editComposer.ok &&
      (await until(() => {
        const composer = untrack(prodPack).theaters?.find((p) => p.id === "composer-1")
        return composer?.trigger === "demand" && composer.schema?.items !== undefined
      })),
    "composer trigger can change to manual while its custom schema is retained",
  )
  const switchKind = await agent.act({
    steps: [
      { ref: t("packs.editTheater", { name: "输入建议" }), action: "press" },
      { ref: t("packs.kind"), action: "setValue", args: [t("writing.kindTheater")] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    switchKind.ok &&
      (await until(() => {
        const product = untrack(prodPack).theaters?.find((p) => p.id === "composer-1")
        return (
          product !== undefined &&
          product.surface === undefined &&
          product.schema === undefined &&
          product.trigger === "demand"
        )
      })),
    "switching product kind resets its shape and keeps its trigger",
  )
  const editProd = await agent.act({
    steps: [
      { ref: t("packs.editTheater", { name: "小剧场" }), action: "press" },
      { ref: t("packs.trigger"), action: "setValue", args: [t("packs.onDemand")] },
      { ref: t("packs.judge"), action: "setValue", args: ["角色本轮是否有未说出口的心事？"] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    editProd.ok &&
      (await until(() => {
        const th = untrack(prodPack).theaters?.[0]
        return th?.trigger === "turn" && th.judge === "角色本轮是否有未说出口的心事？"
      })),
    "ProductsTab modal sets on-demand mode with a required judge criterion",
  )
  closeProd()
  prodHost.remove()

  const inpHost = document.createElement("div")
  document.body.append(inpHost)
  const closeInp = render(
    () => (
      <InputsTab
        pack={prodPack()}
        packs={[prodPack()]}
        onSave={(edit) => {
          setProdPack(edit)
          return Promise.resolve()
        }}
      />
    ),
    inpHost,
  )
  await quiet()
  checkAllNamed()
  const editSnip = await agent.act({
    steps: [
      { ref: "继续", action: "press" },
      { ref: t("writing.channelLabel"), action: "setValue", args: [t("composer.noteTag")] },
      { ref: t("common.save"), action: "press" },
    ],
  })
  await quiet()
  check(
    editSnip.ok && (await until(() => untrack(prodPack).snippets?.[0].note === true)),
    "InputsTab modal updates snippet channel via Segment and saves",
  )
  closeInp()

  // what the assistant asks of the player, and its key in the workshop (test/companion.tsx has their flow)
  const asking = <Q extends Ask["question"]>(question: Q) => ({
    ask: question.kind,
    runId: RunId.make("run"),
    question,
  })
  const offered = (id: string, label: string) => ({ id, label })
  const askHost = document.createElement("div")
  document.body.append(askHost)
  const closeAsks = render(
    () => (
      <>
        <CompanionKey card={{ kind: "card", id: "fixture", label: "这张卡" }} />
        <ChatChoiceCard
          ask={asking({
            kind: "choice",
            toolCallId: "ask",
            items: [
              {
                id: "pov",
                question: "用第几人称？",
                options: [offered("one", "第一人称"), offered("three", "第三人称")],
              },
              {
                id: "mood",
                question: "什么氛围？",
                multiSelect: true,
                options: [offered("rain", "雨夜"), offered("fog", "江雾")],
              },
            ],
          })}
        />
      </>
    ),
    askHost,
  )
  await quiet()
  checkAllNamed()
  const asks = await agent.act({
    steps: [
      { ref: "用第几人称？", action: "setValue", args: ["three"] },
      { ref: t("chat.choice.own"), action: "setValue", args: ["贴近她"] },
      { ref: t("chat.choice.next"), action: "press" },
    ],
  })
  await quiet()
  check(
    asks.ok && askHost.querySelector(".chat-choice .question")?.textContent === "什么氛围？",
    `a question is answered through the bridge: ${JSON.stringify(asks)}`,
  )
  const both = await agent.act({
    steps: ["雨夜", "江雾"].map((ref) => ({ ref, action: "setChecked", args: [true] })),
  })
  await quiet()
  check(
    both.ok && askHost.querySelectorAll('.chat-choice [aria-checked="true"]').length === 2,
    `several options stand checked: ${JSON.stringify(both)}`,
  )
  const summed = await agent.act({ steps: [{ ref: t("chat.choice.review"), action: "press" }] })
  await quiet()
  checkAllNamed()
  const row = t("chat.choice.change", { n: 1, question: "用第几人称？" })
  check(
    summed.ok &&
      [row, t("chat.choice.sendAll")].every((label) =>
        agent.snapshot().some((e) => e.label === label && e.actions.includes("press")),
      ),
    `the review answers the bridge: ${JSON.stringify(summed)}`,
  )
  const backTo = await agent.act({ steps: [{ ref: row, action: "press" }] })
  await quiet()
  check(
    backTo.ok && askHost.querySelector<HTMLInputElement>(".chat-choice .own")?.value === "贴近她",
    `and a row leads back to its question: ${JSON.stringify(backTo)}`,
  )
  check(
    agent.snapshot().some((e) => e.label === t("chat.mode.agent") && e.actions.includes("press")),
    "chat.mode.agent answers the bridge",
  )
  closeAsks()
  askHost.remove()
  inpHost.remove()

  // UpdateDialog: opens over a stand-in app host, keeps .modal-body padding, names every control, and tracks states.
  const prevHost = (globalThis as { tavernHost?: Host }).tavernHost
  let pushUpdateState: ((s: UpdateState) => void) | undefined
  let updateStateNow: UpdateState = {
    status: "available",
    platform: "android",
    currentVersion: "0.15.1",
    version: "0.16.0",
    notes: "### What's New\n- Unified in-app updater",
    supportsAutoDownload: false,
    autoCheck: true,
    autoDownload: false,
  }
  ;(globalThis as { tavernHost?: Host }).tavernHost = {
    save: async () => true,
    copy: async () => {},
    appearance: { get: async () => "system", set: async () => {} },
    locale: { get: async () => "system", set: async () => {}, resolved: () => undefined, onResolved: () => () => {} },
    updater: {
      state: async () => updateStateNow,
      onState: (l) => {
        pushUpdateState = l
        return () => {}
      },
      onOpen: () => () => {},
      check: async () => updateStateNow,
      download: async () => {
        updateStateNow = { ...updateStateNow, status: "downloading", downloaded: 50, total: 100 }
        pushUpdateState?.(updateStateNow)
      },
      install: async () => {
        updateStateNow = { ...updateStateNow, status: "downloaded", needsInstallPermission: true }
        pushUpdateState?.(updateStateNow)
      },
      setPrefs: async () => updateStateNow,
      openInstallPermissionSettings: async () => {},
    },
    active: { now: () => true, on: () => () => {} },
    recovered: false,
  }
  ensureUpdaterWired()
  const updHost = document.createElement("div")
  document.body.append(updHost)
  const closeUpd = render(() => <UpdateDialog />, updHost)
  openUpdateDialog()
  await quiet()
  checkAllNamed()
  const modalBody = updHost.querySelector<HTMLElement>(".modal-body")
  check(
    Boolean(modalBody && parseFloat(getComputedStyle(modalBody).paddingLeft) > 0),
    "UpdateDialog renders .modal-body with non-zero padding",
  )
  const startDl = await agent.act({ steps: [{ ref: t("updater.download"), action: "press" }] })
  await quiet()
  check(
    startDl.ok && Boolean(updHost.querySelector('[role="progressbar"]')),
    "UpdateDialog transitions to downloading progressbar",
  )
  updateStateNow = { ...updateStateNow, status: "downloaded", downloaded: 100, total: 100 }
  pushUpdateState?.(updateStateNow)
  await quiet()
  checkAllNamed()
  closeUpdateDialog()
  await quiet()
  closeUpd()
  updHost.remove()

  // LoopbackPrefs: the desktop's loopback over a stand-in app host. Off, it is a switch alone; on, its port and the
  // configuration a client pastes, the token hidden on screen and whole in the concealed copy, in each format; a
  // renewed token, a port taken, a port moved; and on a phone nothing at all.
  const lbCalls: unknown[][] = []
  const lbCopies: unknown[][] = []
  let lbNow: LoopbackState = { available: true, enabled: false, listening: false }
  const lbAnswer = (next: Partial<LoopbackState>, ...call: unknown[]) => {
    lbCalls.push(call)
    lbNow = { ...lbNow, ...next }
    return Promise.resolve(lbNow)
  }
  const on: Partial<LoopbackState> = { enabled: true, listening: true, port: 47321, url: "http://127.0.0.1:47321/mcp" }
  ;(globalThis as { tavernHost?: Host }).tavernHost = {
    save: async () => true,
    copy: async (text: string, options?: { concealed?: boolean }) => void lbCopies.push([text, options]),
    appearance: { get: async () => "system", set: async () => {} },
    locale: { get: async () => "system", set: async () => {}, resolved: () => undefined, onResolved: () => () => {} },
    updater: (globalThis as { tavernHost?: Host }).tavernHost!.updater,
    active: { now: () => true, on: () => () => {} },
    recovered: false,
    loopback: {
      state: async () => lbNow,
      setEnabled: (enabled) =>
        lbAnswer(enabled ? { ...on, token: "tok-first" } : { enabled, listening: false }, "on", enabled),
      setPort: (port) =>
        lbAnswer(
          port === 5000 ? { port, listening: false, problem: "port-busy" } : { port, problem: undefined },
          "port",
          port,
        ),
      renewToken: () => lbAnswer({ token: "tok-second" }, "renew"),
    },
  }
  const lbHost = document.body.appendChild(document.createElement("div"))
  const endLoopback = render(() => <LoopbackPrefs />, lbHost)
  await quiet()
  check(
    agent.snapshot().some((e) => e.label === t("loopback.title")) && !lbHost.querySelector(".loopback-config"),
    "the loopback is a switch alone while off",
  )
  const lbOn = await agent.act({ steps: [{ ref: t("loopback.title"), action: "setChecked", args: [true] }] })
  await quiet()
  checkAllNamed()
  const shownConfig = () => lbHost.querySelector(".loopback-config")?.textContent ?? ""
  check(
    lbOn.ok &&
      shownConfig().includes('"url": "http://127.0.0.1:47321/mcp"') &&
      shownConfig().includes("Bearer ••••") &&
      !shownConfig().includes("tok-first"),
    `on, the configuration shows with its token hidden: ${lbOn.error?.message} ${shownConfig()}`,
  )
  const lbActs: string[] = []
  const lbAct = async (ref: string, action: string, args?: unknown[]) => {
    const r = await agent.act({ steps: [{ ref, action, ...(args && { args }) }] })
    await quiet()
    if (!r.ok) lbActs.push(`${ref} ${action}: ${r.error?.message}`)
  }
  // its two buttons are plain ones (Tip), pressed as a pointer would
  const lbPress = async (label: string) => {
    const button = lbHost.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    if (!button) lbActs.push(`no button ${label}`)
    button?.click()
    await quiet()
  }
  const lbCopy = () => lbPress(t("loopback.copy"))
  await lbCopy()
  await lbAct(t("loopback.format"), "setValue", ["Codex"])
  await lbCopy()
  await lbAct(t("loopback.format"), "setValue", ["Claude Code"])
  await lbPress(t("loopback.renew"))
  await lbCopy()
  check(
    JSON.stringify(lbCopies) ===
      JSON.stringify([
        [
          '{\n  "mcpServers": {\n    "effect-tavern": {\n      "type": "http",\n      "url": "http://127.0.0.1:47321/mcp",\n      "headers": {\n        "Authorization": "Bearer tok-first"\n      }\n    }\n  }\n}',
          { concealed: true },
        ],
        [
          '[mcp_servers.effect-tavern]\nurl = "http://127.0.0.1:47321/mcp"\nhttp_headers = { "Authorization" = "Bearer tok-first" }',
          { concealed: true },
        ],
        [
          'claude mcp add --transport http effect-tavern http://127.0.0.1:47321/mcp --header "Authorization: Bearer tok-second"',
          { concealed: true },
        ],
      ]),
    `each format copies whole, the renewed token after a renewal, as a secret: ${lbActs.join("; ")} ${JSON.stringify(lbCopies)}`,
  )
  const portInput = lbHost.querySelector<HTMLInputElement>(".loopback-port input")!
  portInput.focus()
  portInput.value = ""
  portInput.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  check(portInput.value === "", "the port can be cleared before entering its replacement")
  portInput.blur()
  await quiet()
  const lbPort = await agent.act({ steps: [{ ref: t("loopback.port"), action: "setValue", args: [5000] }] })
  await quiet()
  check(
    lbPort.ok &&
      JSON.stringify(lbCalls.at(-1)) === '["port",5000]' &&
      lbHost.querySelector('[role="alert"]')?.textContent === t("loopback.portBusy", { port: "5000" }),
    `a port taken is said under the switch: ${lbPort.error?.message} ${JSON.stringify(lbCalls)}`,
  )
  await agent.act({ steps: [{ ref: t("loopback.title"), action: "setChecked", args: [false] }] })
  await quiet()
  check(
    !lbHost.querySelector(".loopback-config") && JSON.stringify(lbCalls.at(-1)) === '["on",false]',
    "turned off, the configuration goes",
  )
  endLoopback()
  lbNow = { available: false, enabled: false, listening: false }
  const closePhone = render(() => <LoopbackPrefs />, lbHost)
  await quiet()
  check(lbHost.childElementCount === 0, "a phone shows no loopback")
  closePhone()
  lbHost.remove()
  ;(globalThis as { tavernHost?: Host }).tavernHost = prevHost

  // Appearance: a paper and the reading typography are independent picks, each on the page at once; the default of both
  // leaves no sheet behind; the mode is the device's own pick.
  const appHost = document.createElement("div") // the settings page with this pane alone in it, so it has a height to fill
  appHost.className = "settings"
  appHost.dataset.pane = "detail"
  appHost.style.gridTemplateColumns = "minmax(0, 1fr)"
  document.body.append(appHost)
  const closeApp = render(() => <Appearance />, appHost)
  await quiet()
  checkAllNamed()
  const written = () => document.getElementById("tavern-user-theme")?.textContent ?? null
  const radio = (group: string, name: string) =>
    [...appHost.querySelectorAll<HTMLElement>(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)].find(
      (el) => el.textContent === name,
    )!
  const leaf = (n: number) => getComputedStyle(appHost.querySelectorAll(".appearance-card")[n])
  const chosen = async (group: string, name: string) => {
    radio(group, name).click()
    await quiet()
    return radio(group, name).getAttribute("aria-checked") === "true"
  }
  const [paper, font] = [t("appearance.paper"), t("appearance.fontProse")]
  const plain = [leaf(0).backgroundColor, leaf(1).backgroundColor]
  check((await chosen(font, t("appearance.fontSerif"))) && written()!.includes("--font-prose"), "a prose font applies")
  check(!written()!.includes("--surface-1"), "and leaves the paper alone")
  check(leaf(0).fontFamily.includes("Georgia"), `the specimen is set in it: ${leaf(0).fontFamily}`)
  check(
    (await chosen(paper, t("appearance.presetParchment"))) && written()!.includes("@layer user"),
    "a paper writes the user layer",
  )
  check(
    written()!.includes("--surface-1") && registry.get(appearance).fontProse === "serif",
    "and leaves the typography alone",
  )
  check(
    leaf(0).backgroundColor !== plain[0] && leaf(1).backgroundColor !== plain[1],
    "both sides of the specimen turn to the paper",
  )
  const size = appHost.querySelector<HTMLInputElement>(
    `input[type="range"][aria-label="${t("appearance.proseSize")}"]`,
  )!
  size.focus()
  key(size, "ArrowRight")
  await quiet()
  check(written()!.includes("--text-prose: 1.0625rem") && leaf(0).fontSize === "17px", `a step up: ${leaf(0).fontSize}`)
  key(size, "ArrowLeft")
  await chosen(font, t("appearance.fontSans"))
  // Day and night are two cards that take the height the controls leave, windows on the prose rather than boxes around
  // it: at every width the page is laid out for, nothing on it moves whatever the type is set to, and it ends as far from
  // the pane's foot as from its side. Wide, the papers stand under the day's card and the rows under the night's.
  const sized = async (width: number, height: number) => {
    const cmd: InputCommand = { kind: "size", width, height }
    await fixture.post("/__input", { method: "POST", body: JSON.stringify(cmd) })
    await quiet()
  }
  const boxes = () =>
    [".detail-scroll", ".appearance-stage", ".appearance-card", ".appearance-swatches", ".general-group"].flatMap(
      (of) => [...appHost.querySelectorAll(of)].map((el) => el.getBoundingClientRect()),
    )
  const frames = () =>
    boxes()
      .map(({ left, top, width, height }) => `${left},${top} ${width}x${height}`)
      .join(" | ")
  const [picks, viewport] = [registry.get(appearance), [window.innerWidth, window.innerHeight] as const]
  for (const [width, height] of [[1280, 800], viewport, [390, 844]] as const) {
    await sized(width, height)
    const still = frames()
    for (const fontProse of ["sans", "serif"] as const)
      for (const proseSize of [PROSE_SIZE.min, PROSE_SIZE.max])
        for (const proseLeading of [PROSE_LEADING.min, PROSE_LEADING.max]) {
          registry.set(appearance, { ...picks, fontProse, proseSize, proseLeading })
          await quiet()
          const type = `${width} wide, ${fontProse} ${proseSize}px/${proseLeading}`
          check(leaf(0).fontSize === `${proseSize}px`, `${type} sets the specimen: ${leaf(0).fontSize}`)
          check(frames() === still, `${type} moves nothing: ${still} -> ${frames()}`)
        }
    registry.set(appearance, picks)
    await quiet()
    const [pane, stage, day, night, papers, rows] = boxes()
    check(
      width < 576 ? night.top - day.bottom >= 12 : night.left - day.right >= 16 && night.top === day.top,
      `${width} wide, day and night are two cards apart: ${frames()}`,
    )
    check(
      width < 1024
        ? papers.top > night.bottom && rows.top > papers.bottom
        : papers.left === day.left &&
            rows.left === night.left &&
            rows.right === night.right &&
            papers.height === rows.height,
      `${width} wide, the controls stand under them: ${frames()}`,
    )
    const [under, beside] = [pane.bottom - stage.bottom, stage.left - pane.left]
    if (height > 600)
      check(Math.abs(under - beside) < 1, `${width} wide, ${under} is left under the page, ${beside} beside`)
  }
  await sized(...viewport)
  await chosen(paper, t("appearance.presetDefault"))
  check(written() === null, "the default paper and typography leave no sheet")
  const mode = t("appearance.mode")
  check(
    (await chosen(mode, t("appearance.modeDark"))) && document.documentElement.dataset.theme === "dark",
    "the mode pins the page's side",
  )
  check(
    (await chosen(mode, t("appearance.modeSystem"))) && document.documentElement.dataset.theme === undefined,
    "the system's mode releases it",
  )
  closeApp()
  appHost.remove()

  // CommandPalette: open via agent bridge, verify accessible names, fuzzy bilingual search, scope switch, and Escape close.
  const openCmd = await agent.act({ steps: [{ ref: t("command.open"), action: "press" }] })
  await quiet()
  check(openCmd.ok && Boolean(document.querySelector(".cmd-dialog[data-open]")), "CommandPalette opens via trigger")
  checkAllNamed()
  const cmdInput = document.querySelector<HTMLInputElement>(".cmd-input")
  check(Boolean(cmdInput), "CommandPalette mounts search input")
  if (cmdInput) {
    cmdInput.focus()
    cmdInput.value = "深色"
    cmdInput.dispatchEvent(new Event("input", { bubbles: true }))
    await quiet()
    check(
      Array.from(document.querySelectorAll(".cmd-item")).some((el) =>
        el.textContent?.includes(t("command.changeTheme")),
      ),
      "CommandPalette bilingual keyword search finds theme action",
    )
    cmdInput.value = ""
    cmdInput.dispatchEvent(new Event("input", { bubbles: true }))
    await quiet()
    key(cmdInput, "Escape")
    await quiet()
  }
  check(!document.querySelector(".cmd-dialog[data-open]"), "CommandPalette closes cleanly on Escape")

  // Cascading MenuSub on .popup-list: keyboard open/close, active trigger data-open, nested content data-nested, and action close.
  const subHost = document.createElement("div")
  document.body.append(subHost)
  let pickedSub = ""
  const closeSub = render(
    () => (
      <SdkMenu delay={180} onAction={(v) => (pickedSub = v)}>
        <MenuTrigger class="btn sm">Cascade Probe</MenuTrigger>
        <MenuContent class="popup-list" side="bottom" align="start" sideOffset={4}>
          <MenuGroup>
            <MenuGroupLabel>Root Actions</MenuGroupLabel>
            <MenuItem value="plain" class="item">
              Plain Row
            </MenuItem>
            <MenuSub>
              <MenuSubTrigger class="item">
                <span>Nested Folder</span>
                <span class="chevron" aria-hidden="true">
                  ›
                </span>
              </MenuSubTrigger>
              <MenuSubContent class="popup-list" sideOffset={-8}>
                <MenuGroup>
                  <MenuGroupLabel>Nested Folder</MenuGroupLabel>
                  <MenuItem value="deep-one" class="item">
                    Deep Action
                  </MenuItem>
                </MenuGroup>
              </MenuSubContent>
            </MenuSub>
          </MenuGroup>
        </MenuContent>
      </SdkMenu>
    ),
    subHost,
  )
  await quiet()
  checkAllNamed()
  const cascadeBtn = subHost.querySelector<HTMLButtonElement>("button")
  cascadeBtn?.click()
  await quiet()
  const rootMenu = document.querySelector<HTMLElement>('[data-slot="menu-content"]:not([data-nested])[data-open]')
  const subTrigger = rootMenu?.querySelector<HTMLElement>('[data-slot="menu-trigger"]')
  check(Boolean(rootMenu) && Boolean(subTrigger), "Cascade Menu opens root level with MenuSubTrigger")
  if (subTrigger) {
    subTrigger.focus()
    key(subTrigger, "ArrowRight")
    await quiet()
    const subContent = document.querySelector<HTMLElement>('[data-slot="menu-content"][data-nested][data-open]')
    check(
      subTrigger.hasAttribute("data-open") && Boolean(subContent) && Boolean(subContent?.getAttribute("data-side")),
      "MenuSub opens on ArrowRight with data-open on trigger and data-nested/data-side on submenu",
    )
    const deepItem = subContent?.querySelector<HTMLElement>('[data-slot="menu-item"]')
    if (deepItem) {
      key(deepItem, "ArrowLeft")
      await quiet()
      check(
        !subTrigger.hasAttribute("data-open") &&
          !document.querySelector('[data-slot="menu-content"][data-nested][data-open]'),
        "ArrowLeft closes submenu and clears trigger data-open",
      )
      key(subTrigger, "Enter")
      await quiet()
      const reopenedItem = document.querySelector<HTMLElement>(
        '[data-slot="menu-content"][data-nested][data-open] [data-slot="menu-item"]',
      )
      reopenedItem?.click()
      await quiet()
    }
  }
  check(
    pickedSub === "deep-one" && !document.querySelector('[data-slot="menu-content"][data-open]'),
    "Selecting nested MenuItem fires onAction and closes the entire menu tree",
  )
  closeSub()
  subHost.remove()

  // AppToasts: top-center region renders concentric icon + action button, passes accessible-name checks, and triggers action.
  let toastRetried = false
  notify.error(t("common.saveFailed"), {
    id: "probe-retry",
    action: {
      label: t("common.retry"),
      onAction: () => {
        toastRetried = true
      },
    },
  })
  await quiet()
  checkAllNamed()
  const toastEl = document.querySelector<HTMLElement>('.app-toast[data-type="error"]')
  const toastAction = toastEl?.querySelector<HTMLButtonElement>(".app-toast-action")
  const toastRect = toastEl?.getBoundingClientRect()
  check(
    Boolean(toastAction) &&
      Boolean(toastRect) &&
      toastRect!.left >= 0 &&
      Math.abs((toastRect!.left + toastRect!.right) / 2 - window.innerWidth / 2) < 8,
    "AppToasts renders centered at top with action button",
  )
  toastAction?.click()
  await quiet()
  check(toastRetried, "AppToasts action button invokes onAction")
  notify.dismiss("probe-retry")
  await quiet()

  // AppTooltip: shared global controller opens on keyboard focus with shortcut, avoids double aria-describedby,
  // tracks dynamic data-tip changes, resets position before measuring, and intercepts Escape cleanly.
  const tipHost = document.createElement("div")
  document.body.append(tipHost)
  const [dynLabel, setDynLabel] = createSignal("Tooltip Probe B")
  const [secretMasked, setSecretMasked] = createSignal(true)
  const closeTip = render(
    () => (
      <div class="flex gap-1">
        <Tip label="Tooltip Probe A" shortcut="mod+b" class="icon sm">
          A
        </Tip>
        <Tip label={dynLabel()} aria-label="Dynamic Trigger" class="icon sm">
          B
        </Tip>
        <button type="button" class="select" aria-label="Select Press Probe">
          <span class="select-face">Pick</span>
        </button>
        <SecretInput value="sk-probe-secret" masked={secretMasked()} aria-label="Secret Copy Probe" />
      </div>
    ),
    tipHost,
  )
  await quiet()
  checkAllNamed()
  const [tipA, tipB, selectProbe] = Array.from(tipHost.querySelectorAll<HTMLButtonElement>("button"))
  const secretEl = tipHost.querySelector<HTMLInputElement>("input")
  check(
    Boolean(tipA?.getAttribute("aria-keyshortcuts")),
    "Tip sets aria-keyshortcuts via @ui-sdk/solid/shortcuts when shortcut is provided",
  )
  // Pointer-initiated programmatic focus (e.g. tapping a drawer trigger that auto-focuses a Tip) must not open a tooltip.
  document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }))
  await quiet()
  tipA?.focus()
  await quiet()
  check(
    !document.querySelector(".app-tooltip[data-open]"),
    "AppTooltip stays closed on programmatic focus after a pointer tap",
  )
  tipA?.blur()
  key(document.body, "Tab")
  tipA?.focus()
  await quiet()
  const tipEl = document.querySelector<HTMLElement>(".app-tooltip[data-open]")
  check(
    Boolean(tipEl) &&
      Boolean(tipEl?.textContent?.includes("Tooltip Probe A")) &&
      Boolean(tipEl?.querySelector(".app-tooltip-key")),
    "AppTooltip opens on focus with label and formatted shortcut key",
  )
  check(
    !tipA?.hasAttribute("aria-describedby"),
    "AppTooltip omits aria-describedby when tooltip label matches trigger aria-label",
  )
  // Move to sibling trigger whose data-tip differs from its aria-label (supplemental info).
  if (tipEl) {
    tipEl.style.left = `${window.innerWidth - 10}px`
    tipEl.style.top = "9999px"
  }
  tipB?.focus()
  await quiet()
  const tipSwapped = document.querySelector<HTMLElement>(".app-tooltip[data-open]")
  check(
    Boolean(tipSwapped) &&
      Boolean(tipSwapped?.textContent?.includes("Tooltip Probe B")) &&
      !tipSwapped?.querySelector(".app-tooltip-key"),
    "AppTooltip swaps payload in place when moving to sibling trigger",
  )
  check(
    tipB?.getAttribute("aria-describedby") === "app-tooltip",
    "AppTooltip sets aria-describedby when tooltip label differs from trigger accessible name",
  )
  check(
    Boolean(tipSwapped) && Number.parseFloat(tipSwapped!.style.top) < 9000,
    "AppTooltip resets stale left/top before measuring and placing",
  )
  // Dynamic data-tip change while open updates tooltip immediately.
  setDynLabel("Tooltip Probe B Updated")
  await quiet()
  check(
    Boolean(document.querySelector(".app-tooltip[data-open]")?.textContent?.includes("Tooltip Probe B Updated")),
    "AppTooltip observes dynamic data-tip updates while open",
  )
  let escPrevented = false
  if (tipB) {
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    tipB.dispatchEvent(esc)
    escPrevented = esc.defaultPrevented
  }
  await quiet()
  check(
    escPrevented && !document.querySelector(".app-tooltip[data-open]") && document.activeElement === tipB,
    "AppTooltip calls preventDefault on Escape and closes while keeping focus on trigger",
  )
  // KeepTail keeps a dated id's telling end; truncated text without explicit data-tip does not open AppTooltip.
  const cutHost = document.createElement("div")
  document.body.append(cutHost)
  const DATED = "claude-sonnet-4-5-20250929"
  const LONG = "The tool description changes every turn, so narrate disables prefix cache writes"
  const closeCut = render(
    () => (
      <div style={{ width: "120px" }}>
        <button type="button" class="btn" style={{ width: "120px" }}>
          <span class="truncate" data-cut="name">
            {LONG}
          </span>
        </button>
        <div data-cut="model">
          <KeepTail text={DATED} />
        </div>
      </div>
    ),
    cutHost,
  )
  await quiet()
  const openTip = () => document.querySelector<HTMLElement>(".app-tooltip[data-open] .app-tooltip-label")
  const cutEl = (k: string) => cutHost.querySelector<HTMLElement>(`[data-cut="${k}"]`)!
  const [head, tail] = Array.from(cutEl("model").querySelectorAll<HTMLElement>(".keep-tail > span"))
  check(
    tail?.textContent === "-5-20250929" && tail.scrollWidth <= tail.clientWidth && head.scrollWidth > head.clientWidth,
    "KeepTail keeps a dated id's end and cuts its start",
  )
  cutEl("name").dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }))
  await quiet()
  check(!openTip(), "AppTooltip does not auto-open for truncated text without data-tip")
  key(document.body, "Tab")
  cutHost.querySelector("button")?.focus()
  await quiet()
  check(!openTip(), "AppTooltip does not auto-open on focus for truncated text without data-tip")
  cutHost.querySelector("button")?.blur()
  await quiet()
  closeCut()
  cutHost.remove()
  // Changes with 2+ entries refreshed with new object instances does not trigger UNSTABLE_LIST_IDENTITY.
  const [rawDiff, setRawDiff] = createSignal([
    { path: "/models/0/effort", from: "low", to: "high" },
    { path: "/name", from: "Old", to: "New" },
  ])
  const diffHost = document.createElement("div")
  document.body.append(diffHost)
  const closeDiff = render(() => <Changes changes={changesOf(rawDiff())} />, diffHost)
  await quiet()
  setRawDiff([
    { path: "/models/0/effort", from: "low", to: "high" },
    { path: "/name", from: "Old", to: "New" },
  ])
  await quiet()
  check(diffHost.querySelectorAll(".change").length === 2, "multi-change diff refreshes cleanly without list rebuild")
  closeDiff()
  diffHost.remove()
  // press.ts: keyboard activation on .select targets its .select-face child.
  const stopPress = installPress(document)
  const selectFace = selectProbe?.querySelector<HTMLElement>(".select-face")
  selectProbe?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
  check(Boolean(selectFace?.hasAttribute("data-pressed")), "press.ts keyboard Enter on .select presses .select-face")
  stopPress()
  // SecretInput: blocks copy/cut while masked, allows when unmasked.
  const copyBlocked = new ClipboardEvent("copy", { bubbles: true, cancelable: true })
  secretEl?.dispatchEvent(copyBlocked)
  const cutBlocked = new ClipboardEvent("cut", { bubbles: true, cancelable: true })
  secretEl?.dispatchEvent(cutBlocked)
  check(copyBlocked.defaultPrevented && cutBlocked.defaultPrevented, "SecretInput blocks copy and cut while masked")
  setSecretMasked(false)
  await quiet()
  const copyAllowed = new ClipboardEvent("copy", { bubbles: true, cancelable: true })
  secretEl?.dispatchEvent(copyAllowed)
  check(!copyAllowed.defaultPrevented, "SecretInput allows copy when unmasked")
  closeTip()
  tipHost.remove()

  // External MCP settings and generated media controls: unique accessible names and @ui-sdk agent actions.
  const prevSecrets = registry.get(secrets)
  const prevExternalMcp = registry.get(externalMcp)
  const mcpId = ExternalMcpId.make("studio")
  const mcpServer: ExternalMcpServer = {
    id: mcpId,
    name: "Studio",
    url: "https://studio.example/mcp",
    listing: {
      at: 1,
      protocol: "2025-06-18",
      tools: [
        { name: "paint", title: "Paint scene", inputSchema: {} },
        { name: "mute", inputSchema: {} },
      ],
    },
  }
  registry.set(secrets, [{ id: SecretId.make("sec-mcp"), name: "Studio Token", type: "auth_token", hint: "••••1234" }])
  registry.set(externalMcp, [mcpServer])
  const mcpHost = document.body.appendChild(document.createElement("div"))
  mcpHost.className = "settings"
  const [mcpPicked, setMcpPicked] = createSignal<string | undefined>(mcpId)
  const closeMcp = render(() => <ExternalMcp picked={mcpPicked()} onPick={setMcpPicked} onBack={() => {}} />, mcpHost)
  await quiet()
  checkAllNamed()
  const mcpTrust = await agent.act({
    steps: [
      { ref: "mute", action: "setChecked", args: [false] },
      { ref: t("externalMcp.key"), action: "setValue", args: ["Studio Token · ••••1234"] },
    ],
  })
  await quiet()
  checkAllNamed()
  const mcpUpdated = registry.get(externalMcp)[0]
  check(
    mcpTrust.ok &&
      mcpUpdated?.off?.includes("mute") &&
      mcpUpdated.secret === "sec-mcp" &&
      !mcpHost.querySelector('input[placeholder="Authorization"]'),
    `ExternalMcp controls update server declaration via @ui-sdk: ${mcpTrust.error?.message}`,
  )
  const mcpReqBtn = [...mcpHost.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === t("externalMcp.requestSettings"),
  )
  mcpReqBtn?.click()
  await quiet()
  check(
    Boolean(document.querySelector('input[placeholder="Authorization"]')),
    "ExternalMcp request settings drawer exposes custom header field",
  )
  escape()
  await quiet()
  const foldTools = await agent.act({ steps: [{ ref: t("externalMcp.toolList"), action: "setOpen", args: [false] }] })
  await quiet()
  check(
    foldTools.ok && !mcpHost.querySelector('[data-slot="collapsible-panel"]'),
    `ExternalMcp tools collapsible folds via trigger: ${foldTools.error?.message}`,
  )
  const addMcpBtn = [...mcpHost.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === t("externalMcp.add"),
  )
  addMcpBtn?.click()
  await quiet()
  checkAllNamed()
  check(Boolean(document.querySelector(".modal[data-open]")), "ExternalMcp AddServer modal opens")
  escape()
  await quiet()
  closeMcp()
  mcpHost.remove()

  const mountHost = document.body.appendChild(document.createElement("div"))
  const closeMedia = render(
    () => (
      <ExternalMedia
        tool="mcp__studio__paint"
        media={[
          { hash: HASH_A, ext: "png", mime: "image/png", kind: "image" },
          { hash: HASH_B, ext: "mp3", mime: "audio/mpeg", kind: "audio" },
        ]}
        output={[]}
      />
    ),
    mountHost,
  )
  await until(() => mountHost.textContent?.includes(t("externalMcp.unplayable")))
  await quiet()
  checkAllNamed()
  check(
    agent.snapshot().some((e) => e.label === `${t("externalMcp.play")} · Studio · Paint scene · 2`),
    "ExternalMedia exposes uniquely named audio play button",
  )
  closeMedia()
  mountHost.remove()
  registry.set(externalMcp, prevExternalMcp)
  registry.set(secrets, prevSecrets)

  const prefsHost = document.body.appendChild(document.createElement("div"))
  prefsHost.className = "settings"
  const closePrefs = render(() => <StoragePrefs />, prefsHost)
  await until(() => prefsHost.textContent?.includes(t("storage.clean")))
  await quiet()
  checkAllNamed()
  check(Boolean(prefsHost.querySelector("button")), "StoragePrefs shows reclaim controls")
  closePrefs()
  prefsHost.remove()

  const attachmentsHost = document.body.appendChild(document.createElement("div"))
  const attachment: TextAttachment = {
    hash: ObjectId.make("a".repeat(64)),
    name: "pasted-2.txt",
    mediaType: "text/plain",
  }
  const loadAttachment = () => Promise.resolve("quoted")
  const removeAttachment = () => Promise.resolve()
  const closeAttachments = render(
    () => (
      <AttachmentsKey
        sent={[{ node: NodeId.make(1), turn: 2, hash: attachment.hash!, item: attachment }]}
        busy={false}
        load={loadAttachment}
        remove={removeAttachment}
      />
    ),
    attachmentsHost,
  )
  await quiet()
  attachmentsHost.querySelector<HTMLButtonElement>(".attach-key")?.click()
  await quiet()
  checkAllNamed()
  check(Boolean(attachmentsHost.querySelector(".attach-pop")), "AttachmentsKey opens its attachment popover")
  closeAttachments()
  attachmentsHost.remove()
}
fixture.run(run, { snapshot: () => agent.snapshot() })
