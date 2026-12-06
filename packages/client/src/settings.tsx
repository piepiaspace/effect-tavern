import type { PersonaId } from "@effect-tavern/runtime/src/ids.ts"
// The settings page (#33): the player's assets that hold across cards
// and stories, in sections: the model providers (模型服务, providers.tsx), which model runs each stage (默认模型),
// the hats (提示词模板 in the UI), the personas (玩家人设), the writing packs (packs.tsx) and the cards themselves with
// the card libraries they can be taken from (卡片, cards.tsx). An install-wide configuration layer with its own
// skeleton: on the desktop three cards fill the canvas under `.shell-top` (nav, list, detail; two for the routing),
// `.shell-top` showing Back at the left instead of the tab strip; a phone shows the list or the detail under a bar of
// four icons. Escape or Back returns to the page that opened it. The page holds only the nav, which section is open,
// which record each section has picked, and the phone's pane; every edit is one write the server answers with the list
// it changed (wire.ts), text committing on change (blur or Enter). The shared controls and shells are controls.tsx.
import {
  NARRATIVE_PARAM_DESCRIPTION,
  NARRATIVE_TOOL,
  NARRATIVE_TOOL_DESCRIPTION,
} from "@effect-tavern/provider/src/deliver.ts"
import { hatEntryActive, hatToolName, hatWraps, type Hat, type HatEntry } from "@effect-tavern/runtime/src/fragment.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from "@ui-sdk/solid/slider"
import { createToaster, Toast, ToastClose, ToastDescription, ToastRegion } from "@ui-sdk/solid/toast"
import { Dynamic, type JSX } from "@solidjs/web"
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
  useContext,
} from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import {
  ask,
  Avatar,
  blurField,
  dialogHandle,
  Menu,
  Modal,
  Name,
  newId,
  Segment,
  Switch,
  Tick,
  ToList,
  WrapMark,
  type Pane,
} from "./controls.tsx"
import {
  Back,
  Card as CardIcon,
  Caret,
  Close,
  Down,
  Expand,
  Export,
  Import,
  Jump,
  Package,
  Next,
  Plugs,
  Restore,
  Send,
  Model,
  Plus,
  Stack,
  Star,
  StarFill,
  Template,
  Trash,
  User,
} from "./icons.tsx"
import {
  conflictText,
  flipByStage,
  HAT_NONE,
  HAT_STAGE_KEYS,
  HAT_STAGES,
  hatMounts,
  hatOptions,
  hatTemplateConflicts,
  hatTemplateNotes,
  isHatStage,
  mainConflicts,
  mainNotes,
  noteText,
  modelOptions,
  pairKey,
  pairOf,
  parseHatFile,
  ROUTE_STAGES,
  serializeHat,
  stageConflicts,
  stageHatValue,
  stageNotes,
  staleHatOption,
  staleModelOption,
  toggleMainHat,
  toggleStageHat,
  toolNameOk,
  uniqueAssetName,
  validToolInput,
  withDefaultPair,
  withDeliver,
  withFoldThreshold,
  withMainHat,
  withStageHat,
  withStagePair,
  withTool,
  withWrap,
  type HatStage,
} from "./connections.ts"
import { Cards } from "./cards.tsx"
import { CheckpointControl, type CheckpointSession } from "./checkpoint-control.tsx"
import { leaveArea, leaveInput } from "./layer-tabs.tsx"
import { Packs } from "./packs.tsx"
import { DECISION, Providers } from "./providers.tsx"
import { close } from "./pages.ts"
import { forgetPreviewHat, openPromptTree } from "./prompt-tree-state.ts"
import { section, pane, setPane, pickedAtom, type Section } from "./settings-navigation.ts"
import {
  activeOf,
  cards,
  cardTitle,
  decision,
  hats,
  locals,
  personas,
  providers,
  registry,
  routing,
  tabs,
  type Pair,
} from "./store.ts"
import { personaDisplayName } from "./stories.ts"
import { type Key, t } from "./i18n.ts"
import { deleteHat, deletePersona, reloadAsset, putDecision, putHat, putPersona, putRouting, saveFile } from "./wire.ts"

const SECTIONS: [Section, Key, (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element][] = [
  ["providers", "settings.providers", Plugs],
  ["routing", "settings.routing", Model],
  ["templates", "settings.templates", Template],
  ["personas", "settings.personas", User],
  ["packs", "settings.packs", Package],
  ["cards", "settings.cards", CardIcon],
]

export const Settings = () => {
  const at = read(section)
  const picked = read(pickedAtom)
  const paneOf = (s: Section): Pane => ({
    get picked() {
      return picked()[s]
    },
    onPick: (id) => (registry.update(pickedAtom, (p) => ({ ...p, [s]: id })), setPane("detail")),
    onBack: () => setPane("list"),
  })
  const switchTo = (s: Section) => (registry.set(section, s), setPane("list"))
  const title = () => t(SECTIONS.find(([s]) => s === at())![1])

  return (
    <div class="settings" data-section={at()} data-pane={at() === "routing" ? "detail" : pane()}>
      <nav class="nav-card" aria-label={t("common.settings")}>
        {/* Back on the desktop is in .shell-top above the canvas */}
        <div class="flex items-center gap-1 min-h-[var(--control)] pl-3">
          <h1 class="text-title font-[650]">{t("common.settings")}</h1>
        </div>
        <div class="flex flex-col gap-1">
          <For each={SECTIONS} keyed={(s) => s[0]}>
            {(s) => (
              <button
                type="button"
                class="nav-item"
                aria-current={at() === s()[0] ? "page" : undefined}
                onClick={() => switchTo(s()[0])}
              >
                <Dynamic component={s()[2]} aria-hidden="true" />
                <span>{t(s()[1])}</span>
              </button>
            )}
          </For>
        </div>
      </nav>
      <header class="phone-bar">
        <button type="button" class="icon" aria-label={t("settings.close")} onClick={close}>
          <Back />
        </button>
        <span class="flex-1 min-w-0 text-heading font-semibold truncate">{title()}</span>
        <Segment
          label={t("common.settings")}
          value={at()}
          options={SECTIONS.map(([value, key, icon]) => ({ value, label: t(key), icon }))}
          onPick={switchTo}
        />
      </header>
      <Show when={at() === "providers"}>
        <Providers {...paneOf("providers")} />
      </Show>
      <Show when={at() === "routing"}>
        <Routing onDecision={() => (paneOf("providers").onPick(DECISION), registry.set(section, "providers"))} />
      </Show>
      <Show when={at() === "templates"}>
        <Templates {...paneOf("templates")} />
      </Show>
      <Show when={at() === "personas"}>
        <Personas {...paneOf("personas")} />
      </Show>
      <Show when={at() === "packs"}>
        <Packs {...paneOf("packs")} />
      </Show>
      <Show when={at() === "cards"}>
        <Cards {...paneOf("cards")} />
      </Show>
    </div>
  )
}

// ───────── 默认模型 ─────────
/** Whether the turn uses the configured decision service (DecisionConfig.enabled). The arrow opens the Decision row on 模型服务;
 *  with no config saved the switch is off. A key is not required (a keyless service is legal), so it is not the test. */
const DecisionSettings = (props: { onDecision: () => void }) => {
  const dec = read(decision)
  return (
    <div class="row">
      {/* the word is the way to its model: one target, not a bare arrow */}
      <button
        type="button"
        class="btn sm"
        aria-label={t("settings.setUpDecision")}
        title={t("settings.setUpDecision")}
        onClick={() => props.onDecision()}
      >
        {t("decision.title")}
        <Jump aria-hidden="true" />
      </button>
      <Switch
        on={!!dec()?.enabled}
        disabled={!dec()}
        label={t("decision.title")}
        onFlip={() => {
          void putDecision((c) => c && { ...c, enabled: !c.enabled })
        }}
      />
    </div>
  )
}

type MenuProps = Parameters<typeof Menu<string>>[0]
const RoutingCard = (props: {
  title: string
  modelLabel: string
  modelValue: string | undefined
  modelPlaceholder: string
  modelOptions: MenuProps["options"]
  modelStale: MenuProps["stale"]
  onPickModel: (k: string) => void
  hat?: {
    active: boolean
    label: string
    value: string
    options: MenuProps["options"]
    stale: MenuProps["stale"]
    onPick: (v: string) => void
  }
  conflicts: readonly ReturnType<typeof mainConflicts>[number][]
}) => (
  <div class="setting-card">
    <div class="stage-head">
      <span>{props.title}</span>
    </div>
    <div class="stage-model">
      <Menu
        label={props.modelLabel}
        placeholder={props.modelPlaceholder}
        value={props.modelValue}
        options={props.modelOptions}
        stale={props.modelStale}
        onPick={props.onPickModel}
      />
    </div>
    <Show when={props.hat}>
      {(h) => (
        <div class="stage-hat" data-active={h().active ? "" : undefined}>
          <Template class="hat-icon" aria-hidden="true" />
          <Menu small label={h().label} value={h().value} options={h().options} stale={h().stale} onPick={h().onPick} />
        </div>
      )}
    </Show>
    <For each={props.conflicts}>{(c) => <div class="warn">{conflictText(c)}</div>}</For>
  </div>
)

const Routing = (props: { onDecision: () => void }) => {
  const list = read(providers)
  const route = read(routing)
  const hatList = read(hats)
  const pairs = createMemo(() => modelOptions(list()))
  const hatChoices = createMemo(() => hatOptions(hatList()))
  const stale = (pair: Pair | undefined) => staleModelOption(list(), pair)
  const staleHat = (id: string | null | undefined) => staleHatOption(hatList(), id)
  const noteToaster = createToaster({ duration: 3800 })
  onCleanup(() => noteToaster.dismiss())
  const effectiveNotes = (r: ReturnType<typeof route>, stage?: Parameters<typeof stageNotes>[3]) =>
    stage
      ? stageNotes(list(), hatList(), r, stage)
      : r.stages
        ? stageNotes(list(), hatList(), r, "narrate")
        : mainNotes(list(), hatList(), r)
  const applyRoute = (edit: Parameters<typeof putRouting>[0], stage?: Parameters<typeof stageNotes>[3]) => {
    const cur = route()
    const next = edit(cur)
    const before = effectiveNotes(cur, stage)
    const after = effectiveNotes(next, stage)
    void putRouting(edit)
    for (const n of after) {
      if (!before.includes(n)) noteToaster.info({ id: `hat-note-${n}`, description: noteText(n) })
    }
  }
  return (
    <section class="detail-card" aria-label={t("settings.routing")}>
      <header class="detail-header">
        <h2>{t("settings.routing")}</h2>
        <span class="spacer" />
        <DecisionSettings onDecision={props.onDecision} />
      </header>
      <div class="detail-scroll scroller">
        {/* the main model in the stage cards' own grid and grammar; Decision sits in the page header in both by-stage states */}
        <div class="cards-grid routing-grid">
          <RoutingCard
            title={t("settings.mainModel")}
            modelLabel={t("settings.mainModel")}
            modelValue={route().default && pairKey(route().default!)}
            modelPlaceholder={t("settings.unset")}
            modelOptions={pairs()}
            modelStale={stale(route().default)}
            onPickModel={(k) => applyRoute(withDefaultPair(pairOf(k)))}
            hat={{
              active: Boolean(route().hat),
              label: t("settings.mainHat"),
              value: route().hat ?? "",
              options: [{ value: "", label: t("settings.noHat") }, ...hatChoices()],
              stale: staleHat(route().hat),
              onPick: (v) => applyRoute(withMainHat(v || undefined)),
            }}
            conflicts={mainConflicts(list(), hatList(), route())}
          />
          <FoldThreshold value={route().foldThreshold} onChange={(v) => putRouting(withFoldThreshold(v))} />
        </div>
        <div class="flex flex-col gap-2">
          <div class="block-title">
            <h3>{t("settings.byStage")}</h3>
            <div class="right">
              <Switch on={!!route().stages} label={t("settings.byStage")} onFlip={() => applyRoute(flipByStage)} />
            </div>
          </div>
          <Show when={route().stages}>
            <div class="cards-grid routing-grid stages-grid">
              <For each={ROUTE_STAGES} keyed={(s) => s[0]}>
                {(s) => {
                  const stage = () => s()[0]
                  const label = () => t(s()[1])
                  return (
                    <RoutingCard
                      title={label()}
                      modelLabel={label()}
                      modelValue={route().stages?.[stage()] ? pairKey(route().stages![stage()]!) : ""}
                      modelPlaceholder={t("settings.followMain")}
                      modelOptions={[{ value: "", label: t("settings.followMain") }, ...pairs()]}
                      modelStale={stale(route().stages?.[stage()])}
                      onPickModel={(k) => applyRoute(withStagePair(stage(), k ? pairOf(k) : undefined), stage())}
                      hat={
                        isHatStage(stage())
                          ? {
                              active: route().stageHats?.[stage() as HatStage] !== undefined,
                              label: t("settings.stageHat", { stage: label() }),
                              value: stageHatValue(route(), stage() as HatStage),
                              options: [
                                { value: "", label: t("settings.followMainHat") },
                                { value: HAT_NONE, label: t("settings.noHat") },
                                ...hatChoices(),
                              ],
                              stale: staleHat(route().stageHats?.[stage() as HatStage]),
                              onPick: (v) => applyRoute(withStageHat(stage() as HatStage, v), stage()),
                            }
                          : undefined
                      }
                      conflicts={stageConflicts(list(), hatList(), route(), stage())}
                    />
                  )
                }}
              </For>
            </div>
          </Show>
        </div>
      </div>
      <ToastRegion toaster={noteToaster} class="routing-toasts" aria-label={t("settings.routingNotices")}>
        {() => (
          <Toast class="routing-toast pointer-events-auto flex items-start gap-3 max-w-[34rem] py-3 px-4 rounded-card bg-surface-3 text-ink shadow-pop text-footnote leading-[1.55]">
            <ToastDescription class="flex-1 min-w-0" />
            <ToastClose class="icon flex-none -mt-1 -mr-2" aria-label={t("common.dismiss")}>
              <Close aria-hidden="true" />
            </ToastClose>
          </Toast>
        )}
      </ToastRegion>
    </section>
  )
}

const FOLD_MIN = 25
const FOLD_MAX = 100
const FOLD_DEFAULT = 50
const FOLD_TICKS = [25, 50, 75, 100] as const
const FOLD_RULER = Array.from({ length: 16 }, (_, i) => FOLD_MIN + i * 5)

const clampFold = (n: number) => Math.max(FOLD_MIN, Math.min(FOLD_MAX, Math.round(n)))

/** Global context fold threshold: continuous 25–100% ruler slider paired with a precise % input (100% disables folding). */
const FoldThreshold = (props: { value: number | undefined; onChange: (v: number | undefined) => Promise<void> }) => {
  const [draft, setDraft] = createSignal<number | null>(null)
  let seq = 0
  const stored = () => clampFold((props.value ?? FOLD_DEFAULT / 100) * 100)
  const pct = () => draft() ?? stored()
  const pos = (n: number) => `${((n - FOLD_MIN) / (FOLD_MAX - FOLD_MIN)) * 100}%`
  const commit = (n: number) => {
    const next = clampFold(n)
    const id = ++seq
    setDraft(next)
    void props.onChange(next === FOLD_DEFAULT ? undefined : next / 100).finally(() => {
      if (seq === id) setDraft(null)
    })
  }
  return (
    <div class="setting-card threshold-card">
      <div class="flex items-center justify-between gap-2 min-h-[26px]">
        <span class="stage-head">{t("settings.foldThreshold")}</span>
        <div class="inline-flex items-center gap-2">
          <Show when={pct() !== FOLD_DEFAULT}>
            <button type="button" class="effort-reset" onClick={() => commit(FOLD_DEFAULT)}>
              {t("models.effortReset")}
            </button>
          </Show>
          <NumberInput
            class="threshold-num-root"
            aria-label={t("settings.foldThreshold")}
            min={FOLD_MIN}
            max={FOLD_MAX}
            step={1}
            value={pct()}
            onValueCommit={(v) => v !== null && commit(v)}
          >
            <NumberInputGroup class="threshold-num inline-flex items-center h-[26px] px-2 rounded-base bg-alpha-1 hairline focus-within:shadow-[inset_0_0_0_1.5px_var(--ring)]">
              <NumberInputControl
                class="mono w-[3ch] p-0 border-0 bg-transparent text-ink text-footnote tabular-nums text-right outline-none"
                aria-label={t("settings.foldThreshold")}
                enterkeyhint="done"
              />
              <span class="text-caption text-ink-3" aria-hidden="true">
                %
              </span>
            </NumberInputGroup>
          </NumberInput>
        </div>
      </div>
      <Slider
        class="effort-slider threshold-slider flex flex-col gap-1"
        min={FOLD_MIN}
        max={FOLD_MAX}
        step={1}
        largeStep={5}
        value={pct()}
        format={(n) => (n >= FOLD_MAX ? t("settings.foldOff") : `${n}%`)}
        onValueChange={(v) => {
          seq++
          const n = typeof v === "number" ? v : (v[0] ?? FOLD_DEFAULT)
          setDraft(clampFold(n))
        }}
        onValueCommit={(v) => {
          const n = typeof v === "number" ? v : (v[0] ?? FOLD_DEFAULT)
          commit(n)
        }}
      >
        <SliderControl class="effort-control flex items-center h-5 px-0 cursor-default touch-pan-y">
          <SliderTrack class="w-full h-1 rounded-pill bg-alpha-2">
            <SliderIndicator class="effort-fill rounded-pill bg-ink" />
            <SliderThumb class="effort-thumb size-4 rounded-pill bg-ink" aria-label={t("settings.foldThreshold")} />
          </SliderTrack>
        </SliderControl>
        <div class="relative h-1.5" aria-hidden="true">
          <For each={FOLD_RULER} keyed={false}>
            {(mark) => (
              <span
                class="threshold-mark"
                data-major={mark() % 25 === 0 ? "" : undefined}
                data-passed={mark() <= pct() ? "" : undefined}
                style={{ left: pos(mark()) }}
              />
            )}
          </For>
        </div>
        <div class="relative h-5">
          <For each={FOLD_TICKS} keyed={false}>
            {(mark) => (
              <button
                type="button"
                class="effort-tick absolute top-0 p-0 text-caption whitespace-nowrap"
                data-active={pct() === mark() ? "" : undefined}
                data-edge={mark() === FOLD_MIN ? "start" : mark() === FOLD_MAX ? "end" : undefined}
                style={{ left: pos(mark()) }}
                onClick={() => commit(mark())}
              >
                {mark() === FOLD_MAX ? t("settings.foldOff") : `${mark()}%`}
              </button>
            )}
          </For>
        </div>
      </Slider>
    </div>
  )
}

// ───────── 提示词模板 ─────────
type EntryRole = "system" | "user" | "assistant" | "tool"
type Slot = "lead" | "head" | "turn" | "tail" | "review"
interface MsgDraft {
  hatId: string
  slot: Slot
  index: number | null
  role: EntryRole
  text: string
  reasoning: string
  showReasoning: boolean
  toolName: string
  toolInput: string
  toolCallId?: string
}
const ROLES: { value: EntryRole; label: string }[] = [
  { value: "system", label: "System" },
  { value: "user", label: "User" },
  { value: "assistant", label: "Assistant" },
  { value: "tool", label: "Tool" },
]
const SLOT_KEYS: Record<Slot, Key> = {
  lead: "settings.slotLead",
  head: "settings.slotHead",
  turn: "settings.slotTurn",
  tail: "settings.slotTail",
  review: "settings.slotReview",
}
const SLOTS: Slot[] = ["lead", "head", "turn", "tail", "review"]
const slotOf = (h: Hat, s: Slot): readonly HatEntry[] => (s === "review" ? h.review?.head : h.narrate?.[s]) ?? []
const withSlot = (h: Hat, s: Slot, entries: HatEntry[]): Hat => {
  if (s === "review") {
    const { review: _, ...rest } = h
    return entries.length ? { ...rest, review: { head: entries } } : rest
  }
  const nextNarrate = { ...h.narrate, [s]: entries.length ? entries : undefined }
  const clean = {
    ...(nextNarrate.lead?.length && { lead: nextNarrate.lead }),
    ...(nextNarrate.head?.length && { head: nextNarrate.head }),
    ...(nextNarrate.turn?.length && { turn: nextNarrate.turn }),
    ...(nextNarrate.tail?.length && { tail: nextNarrate.tail }),
  }
  const { narrate: _, ...rest } = h
  return Object.keys(clean).length ? { ...rest, narrate: clean } : rest
}
const lastNonBlankTailIndex = (said: readonly HatEntry[]): number => {
  for (let i = said.length - 1; i >= 0; i--) {
    const cur = said[i]
    if (cur && hatEntryActive(cur)) return i
  }
  return -1
}
const canCommitModal = (d: MsgDraft): boolean => {
  if (d.role === "tool") return Boolean(d.toolName.trim()) && validToolInput(d.toolInput)
  if (d.role === "assistant") return Boolean(d.text.trim() || d.reasoning.trim())
  return Boolean(d.text.trim())
}
const draftToEntry = (d: MsgDraft): HatEntry => {
  if (d.role === "tool") {
    const toolInput = d.toolInput.trim() || "{}"
    return {
      role: "tool",
      toolName: d.toolName.trim(),
      toolInput,
      text: d.text,
      ...(d.toolCallId?.trim() && { toolCallId: d.toolCallId.trim() }),
      ...(d.reasoning.trim() && { reasoning: d.reasoning }),
    }
  }
  if (d.role === "assistant") {
    return {
      role: "assistant",
      text: d.text,
      ...(d.reasoning.trim() && { reasoning: d.reasoning }),
    }
  }
  return { role: d.role, text: d.text }
}
const switchEntryRole = (x: HatEntry, role: EntryRole): HatEntry => {
  if (x.role === role) return x
  if (role === "tool") {
    return {
      role: "tool",
      toolName: "",
      toolInput: "{}",
      text: x.text,
      ...(x.reasoning && { reasoning: x.reasoning }),
    }
  }
  if (role === "assistant") {
    return { role: "assistant", text: x.text, ...(x.reasoning && { reasoning: x.reasoning }) }
  }
  return { role, text: x.text }
}
const withReasoning = (x: HatEntry, reasoning: string, trimBlank = false): HatEntry => {
  const { reasoning: _, ...rest } = x
  const keep = trimBlank ? Boolean(reasoning.trim()) : Boolean(reasoning)
  return keep ? { ...rest, reasoning } : rest
}
const sameArray = <T,>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

const HatFields = createContext<{ invalid: Set<() => void>; resetSeq: () => number } | null>(null)
function reportHatInput(clear: () => void) {
  const fields = useContext(HatFields)
  if (fields)
    createEffect(fields.resetSeq, (seq, previous) => {
      if (previous !== undefined && seq !== previous) clear()
    })
  return (valid: boolean) => {
    if (fields && !valid) {
      fields.invalid.add(clear)
      return () => {
        fields.invalid.delete(clear)
      }
    }
  }
}

const Templates = (props: Pane) => {
  const list = read(hats)
  const providerList = read(providers)
  const route = read(routing)
  const savedHat = () => list().find((h) => h.id === props.picked) ?? list()[0]
  const [draft, setDraft] = createSignal<Hat | null>(null)
  const [failure, setFailure] = createSignal<{ id: string; message: string } | null>(null)
  const [importError, setImportError] = createSignal("")
  const [editingMsg, setEditingMsg] = createSignal<MsgDraft | null>(null)
  const msgDlg = dialogHandle()
  let modalSlot: Slot = "head"
  let modalReasonBox: HTMLTextAreaElement | undefined
  let fileInput!: HTMLInputElement
  const hat = () => (draft()?.id === savedHat()?.id ? (draft() ?? savedHat()) : savedHat())
  let mounted = true
  let queued: Hat | undefined
  let saving = Promise.resolve(true)
  // A blur immediately followed by Preview shares one write. A later edit waits its turn (wire.ts queues the writes, and
  // queues them at once: a preview read after this page is gone waits for the write this page left behind).
  const save = (next: Hat): Promise<boolean> => {
    if (queued === next) return saving
    queued = next
    saving = putHat(next)
      .then(
        () => {
          setDraft((current) => (current === next ? null : current))
          setFailure(null)
          return true
        },
        (error: unknown) => {
          setFailure({ id: next.id, message: error instanceof Error ? error.message : String(error) })
          return false
        },
      )
      .finally(() => {
        if (queued === next) queued = undefined
      })
    return saving
  }
  onSettled(() => () => {
    mounted = false
    const pending = untrack(draft)
    if (pending) void save(pending)
  })
  /** The template edited stays the one shown. With nothing picked the detail is `list()[0]`, and the list is by name: a
   *  rename (or the server's answer) re-sorts it, which would move the detail onto another template mid-edit. */
  const pin = (id: string) => {
    if (props.picked !== id) props.onPick(id)
  }
  /** A tap on touch WebKit neither blurs the focused field nor lets it fire change, and a pick removes it from the DOM:
   *  blur it (its change, if any, lands now through flush), then write what is still staged. One write either way. */
  const commitPending = () => {
    blurField()
    flush()
    const pending = draft()
    if (pending) void save(pending)
  }
  const pick = (id: string) => (commitPending(), props.onPick(id))
  const editSlot = (s: Slot, f: (said: HatEntry[]) => HatEntry[], commit = true) => {
    const h = hat()
    if (!h) return
    const next = withSlot(h, s, f([...slotOf(h, s)]))
    pin(h.id)
    setDraft(next)
    if (commit) void save(next)
  }
  const saveDelivery = (next: Hat) => {
    pin(next.id)
    setDraft(next)
    void save(next)
  }
  /** A typed tool field staged, as a slot's text is: written on change, or by `commitPending` before a tap elsewhere. */
  const stageDelivery = (next: Hat) => {
    pin(next.id)
    setDraft(next)
  }
  /** A rename onto another template's name keeps a numbered one (`uniqueAssetName`), which may be its own: no write then. */
  const rename = (raw: string): string => {
    const h = hat()
    if (!h) return raw
    const name = uniqueAssetName(list(), raw, h.id)
    if (name === h.name) return name
    const next = { ...h, name }
    pin(h.id)
    setDraft(next)
    void save(next)
    return name
  }
  const toggleMount = (id: string, stage?: HatStage) =>
    void putRouting((r) => (stage ? toggleStageHat(r, stage, id) : toggleMainHat(r, id)))
  const openModal = (s: Slot, index: number | null) => {
    const h = hat()
    if (!h) return
    modalSlot = s
    const cur = index === null ? undefined : slotOf(h, s)[index]
    if (index !== null && !cur) return
    const role: EntryRole = cur ? cur.role : s === "tail" ? "assistant" : slotOf(h, s).length ? "user" : "system"
    setEditingMsg({
      hatId: h.id,
      slot: s,
      index,
      role,
      text: cur?.text ?? "",
      reasoning: cur?.reasoning ?? "",
      showReasoning: Boolean(cur?.reasoning),
      toolName: cur?.role === "tool" ? cur.toolName : "",
      toolInput: cur?.role === "tool" ? (cur.toolInput ?? "{}") : "{}",
      toolCallId: cur?.role === "tool" ? cur.toolCallId : undefined,
    })
    void msgDlg.open()
  }
  const commitModal = () => {
    const d = editingMsg()
    if (!d || !canCommitModal(d)) return
    if (hat()?.id !== d.hatId) return msgDlg.close()
    const item = draftToEntry(d)
    editSlot(d.slot, (l) => (d.index === null ? [...l, item] : l.map((x, i) => (i === d.index ? item : x))))
    msgDlg.close()
  }
  const removeFromModal = () => {
    const d = editingMsg()
    if (!d || d.index === null) return
    if (hat()?.id !== d.hatId) return msgDlg.close()
    const idx = d.index
    editSlot(d.slot, (l) => l.filter((_, i) => i !== idx))
    msgDlg.close()
  }
  const previewHat = async () => {
    blurField()
    const origin = activeOf(registry.get(tabs))
    await Promise.resolve() // let the blur commit its edit before reading the draft
    const h = hat()
    if (!h || !mounted || activeOf(registry.get(tabs)) !== origin) return
    if (draft() === h && !(await save(h))) return
    if (!mounted || activeOf(registry.get(tabs)) !== origin || hat()?.id !== h.id) return
    const editing = draft()
    if (!editing || editing.id !== h.id || editing === h) openPromptTree({ owner: "hat", hatId: h.id })
  }
  const create = async () => {
    commitPending()
    const id = newId("hat")
    await putHat({ id, name: uniqueAssetName(list(), t("settings.newHat")) })
    setImportError("")
    props.onPick(id)
  }
  const onImportFile = async (f: File) => {
    const fallback = f.name.replace(/(\.hat)?\.json$/i, "").trim() || t("settings.newHat")
    const parsed = parseHatFile(await f.text(), fallback)
    if (!parsed) return setImportError(t("settings.invalidHatFile"))
    const id = newId("hat")
    try {
      await putHat({ id, ...parsed, name: uniqueAssetName(list(), parsed.name) })
      setImportError("")
      props.onPick(id)
    } catch (e) {
      setImportError(e instanceof Error ? e.message : t("settings.invalidHatFile"))
    }
  }
  const exportHat = () => {
    commitPending()
    const h = hat()
    if (!h) return
    void saveFile(new Blob([serializeHat(h)], { type: "application/json" }), `${h.name}.hat.json`).catch((e: unknown) =>
      setFailure({ id: h.id, message: e instanceof Error ? e.message : String(e) }),
    )
  }
  const [resetSeq, setResetSeq] = createSignal(0)
  const invalid = new Set<() => void>()
  const hatSession = (id: string): CheckpointSession => ({
    async flush() {
      commitPending()
      await saving
      return { state: failure()?.id === id || invalid.size ? "invalid" : "clean" }
    },
    async quiesce() {
      await saving
    },
    disarm() {
      setDraft(null)
      setFailure(null)
      setResetSeq((n) => n + 1)
      flush()
    },
    async reload() {
      await reloadAsset("hat", id)
      forgetPreviewHat(id)
    },
  })
  return (
    <HatFields value={{ invalid, resetSeq }}>
      <aside class="master-card" aria-label={t("settings.templates")}>
        <div class="master-list scroller top">
          <For each={list()} keyed={(h) => h.id}>
            {(h) => {
              const targets = () => {
                const m = hatMounts(route(), h().id)
                return [...(m.main ? [t("settings.mainModel")] : []), ...m.stages.map((s) => t(HAT_STAGE_KEYS[s]))]
              }
              return (
                <button
                  type="button"
                  class="p-row"
                  aria-selected={h().id === hat()?.id ? "true" : "false"}
                  onClick={() => pick(h().id)}
                >
                  <span class="p-name">{h().name}</span>
                  <Show when={hatWraps(h())}>
                    <WrapMark />
                  </Show>
                  <Show when={targets()[0]}>
                    {(first) => (
                      <span class="tag ok">
                        {first()}
                        {targets().length > 1 ? ` +${targets().length - 1}` : ""}
                      </span>
                    )}
                  </Show>
                  {/* the wrap mark already says tool delivery: no second tag for it, and the count keeps its room */}
                  <Show when={h().deliver === "tool" && !hatWraps(h())}>
                    <span class="tag">{t("settings.hatDeliverTool")}</span>
                  </Show>
                  <span class="tag mono">{SLOTS.reduce((n, s) => n + slotOf(h(), s).length, 0)}</span>
                </button>
              )
            }}
          </For>
        </div>
        <div class="master-foot pack-foot flex items-center gap-2">
          <button type="button" class="btn" onClick={() => void create()}>
            <Plus /> <span>{t("settings.newHatShort")}</span>
          </button>
          <button
            type="button"
            class="icon boxed"
            aria-label={t("common.import")}
            onClick={() => (commitPending(), fileInput.click())}
          >
            <Import />
          </button>
          <input
            type="file"
            accept=".json,application/json"
            hidden
            ref={(el) => (fileInput = el)}
            onChange={(e) => {
              const f = e.currentTarget.files?.[0]
              e.currentTarget.value = ""
              if (f) void onImportFile(f)
            }}
          />
          <Show when={importError()}>{(m) => <span class="tag warn">{m()}</span>}</Show>
        </div>
      </aside>
      <section class="detail-card" aria-label={t("settings.hatDetail")}>
        <Show when={hat()} fallback={<div class="empty">{t("settings.noHats")}</div>}>
          {(h) => {
            const mounts = () => hatMounts(route(), h().id)
            const mountTargets = createMemo(
              () => [
                ...(mounts().main ? [t("settings.mainModel")] : []),
                ...mounts().stages.map((s) => t(HAT_STAGE_KEYS[s])),
              ],
              { equals: sameArray },
            )
            const conflicts = createMemo(() => hatTemplateConflicts(providerList(), route(), h()), {
              equals: sameArray,
            })
            const notes = createMemo(() => hatTemplateNotes(providerList(), route(), h()), {
              equals: sameArray,
            })
            const tailConflictIdx = createMemo(() => {
              const cs = conflicts()
              if (!cs.includes("prefill") && !cs.includes("deliver_prefill")) return -1
              const tail = slotOf(h(), "tail")
              const idx = lastNonBlankTailIndex(tail)
              return idx >= 0 && tail[idx]?.role === "assistant" ? idx : -1
            })
            return (
              <>
                <header class="detail-header hat-detail-header flex-wrap">
                  <ToList onBack={props.onBack} />
                  <Name value={h().name} label={t("settings.hatName")} onCommit={rename} />
                  <span class="spacer" />
                  <Popover>
                    <PopoverTrigger
                      class={{ btn: true, sm: true, "hat-mount-btn": true, mounted: mountTargets().length > 0 }}
                    >
                      <Show when={mountTargets().length > 0}>
                        <span class="flex-none size-1.5 rounded-pill bg-ok" aria-hidden="true" />
                      </Show>
                      <span class="max-w-28 overflow-hidden text-ellipsis">
                        {mountTargets()[0] ?? t("settings.mountHat")}
                      </span>
                      <Show when={mountTargets().length > 1}>
                        <span class="mono">+{mountTargets().length - 1}</span>
                      </Show>
                      <Caret class="caret" aria-hidden="true" />
                    </PopoverTrigger>
                    <PopoverContent class="popup-list hat-mount-pop" sideOffset={4} align="end">
                      <PopoverTitle class="sr-only">{t("settings.mountHat")}</PopoverTitle>
                      <Tick class="item hat-mount-item" on={mounts().main} onFlip={() => toggleMount(h().id)}>
                        <span>{t("settings.mainHat")}</span>
                      </Tick>
                      <div class="h-px m-1 bg-line" role="separator" />
                      <div class="grid grid-cols-2 gap-0.5">
                        <For each={HAT_STAGES} keyed={(s) => s}>
                          {(s) => (
                            <Tick
                              class="item hat-mount-item"
                              on={mounts().stages.includes(s())}
                              onFlip={() => toggleMount(h().id, s())}
                            >
                              <span>{t(HAT_STAGE_KEYS[s()])}</span>
                            </Tick>
                          )}
                        </For>
                      </div>
                    </PopoverContent>
                  </Popover>
                  <CheckpointControl kind="hat" id={h().id} watch={savedHat()} session={hatSession(h().id)} />
                  <button type="button" class="icon sm" aria-label={t("common.export")} onClick={exportHat}>
                    <Export />
                  </button>
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("settings.deleteHat")}
                    onClick={() => {
                      const { id, name } = h()
                      ask(t("settings.confirmDeleteHat", { name }), async () => {
                        await saving
                        await deleteHat(id)
                        setDraft((current) => (current?.id === id ? null : current))
                        forgetPreviewHat(id)
                      })
                    }}
                  >
                    <Trash />
                  </button>
                </header>
                <div class="detail-scroll scroller hat-scroll gap-4">
                  <Show when={failure()?.id === h().id}>
                    <p class="warn" role="alert">
                      {failure()?.message}
                    </p>
                  </Show>
                  <For each={conflicts()}>{(c) => <div class="warn">{conflictText(c)}</div>}</For>
                  <For each={notes()}>{(n) => <div class="note">{noteText(n)}</div>}</For>
                  <div class="hat-deliver flex flex-col rounded-card bg-surface-2 hairline">
                    <div class="hat-deliver-bar flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3">
                      <h3 class="text-body font-semibold">{t("settings.hatDeliver")}</h3>
                      <Segment
                        label={t("settings.hatDeliver")}
                        value={h().deliver === "tool" ? "tool" : "text"}
                        options={[
                          { value: "text", label: t("settings.hatDeliverText") },
                          { value: "tool", label: t("settings.hatDeliverTool") },
                        ]}
                        onPick={(v) =>
                          saveDelivery(withDeliver(h(), v === "tool" ? (h().toolChoice ?? "auto") : "text"))
                        }
                      />
                    </div>
                    <Show when={h().deliver === "tool"}>
                      <DeliveryTool hat={h()} onStage={stageDelivery} onSave={saveDelivery} />
                    </Show>
                  </div>
                  <div class="hat-stack flex flex-col gap-3">
                    <SlotEditor
                      label={t("settings.slotLead")}
                      said={slotOf(h(), "lead")}
                      onOpenModal={(i) => openModal("lead", i)}
                      onStage={(f) => editSlot("lead", f, false)}
                      onEdit={(f) => editSlot("lead", f)}
                    />
                    {/* under the wrap, head and turn travel inside the tool's description: they sit in its frame, between
                        lead and tail, which stay the outer messages; the frame is always here so a flip moves no field */}
                    <div
                      class={{ "hat-inner": true, flex: true, "flex-col": true, "gap-3": true, wrapped: hatWraps(h()) }}
                      role={hatWraps(h()) ? "group" : undefined}
                      aria-label={hatWraps(h()) ? t("settings.hatWrapInside") : undefined}
                    >
                      <Show when={hatWraps(h())}>
                        <div class="flex items-center gap-2 text-ink-2 text-caption">
                          <WrapMark />
                          <span class="mono">{hatToolName(h())}</span>
                        </div>
                      </Show>
                      <SlotEditor
                        label={t("settings.slotHead")}
                        said={slotOf(h(), "head")}
                        onOpenModal={(i) => openModal("head", i)}
                        onStage={(f) => editSlot("head", f, false)}
                        onEdit={(f) => editSlot("head", f)}
                      />
                      <div class="hat-seam">
                        <button type="button" class="btn sm hat-seam-btn" onClick={() => void previewHat()}>
                          <Stack aria-hidden="true" />
                          <span>{t("promptTree.preview")}</span>
                          <Jump aria-hidden="true" />
                        </button>
                      </div>
                      <SlotEditor
                        label={t("settings.slotTurn")}
                        said={slotOf(h(), "turn")}
                        onOpenModal={(i) => openModal("turn", i)}
                        onStage={(f) => editSlot("turn", f, false)}
                        onEdit={(f) => editSlot("turn", f)}
                      />
                    </div>
                    <SlotEditor
                      label={t("settings.slotTail")}
                      said={slotOf(h(), "tail")}
                      muted={h().deliver === "tool" && slotOf(h(), "tail").length === 0}
                      conflictIndex={tailConflictIdx()}
                      onOpenModal={(i) => openModal("tail", i)}
                      onStage={(f) => editSlot("tail", f, false)}
                      onEdit={(f) => editSlot("tail", f)}
                    />
                    <SlotEditor
                      label={t("settings.slotReview")}
                      said={slotOf(h(), "review")}
                      onOpenModal={(i) => openModal("review", i)}
                      onStage={(f) => editSlot("review", f, false)}
                      onEdit={(f) => editSlot("review", f)}
                    />
                  </div>
                </div>
              </>
            )
          }}
        </Show>
        <Modal
          title={t(SLOT_KEYS[editingMsg()?.slot ?? modalSlot])}
          controller={msgDlg}
          onClose={() => setEditingMsg(null)}
        >
          <Show when={editingMsg()}>
            {(d) => {
              const reasoningShown = () =>
                (d().role === "assistant" || d().role === "tool") && (Boolean(d().reasoning) || d().showReasoning)
              const onModalKeyDown = (e: KeyboardEvent) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing && canCommitModal(d())) {
                  e.preventDefault()
                  commitModal()
                }
              }
              return (
                <>
                  <MessageFields
                    mode="modal"
                    role={d().role}
                    reasoning={d().reasoning}
                    reasoningOpen={reasoningShown()}
                    text={d().text}
                    toolName={d().toolName}
                    toolInput={d().toolInput}
                    toolInputOk={validToolInput(d().toolInput)}
                    autoFocus={!d().showReasoning}
                    onReasonRef={(el) => (modalReasonBox = el)}
                    onPickRole={(role) => setEditingMsg((prev) => (prev ? { ...prev, role } : prev))}
                    onToggleReasoning={() => {
                      const cur = editingMsg()
                      if (!cur) return
                      if (cur.reasoning.trim()) {
                        modalReasonBox?.focus()
                        return
                      }
                      const next = !cur.showReasoning
                      setEditingMsg((prev) => (prev ? { ...prev, reasoning: "", showReasoning: next } : prev))
                      if (next) requestAnimationFrame(() => modalReasonBox?.focus())
                    }}
                    onReasonFocus={() => setEditingMsg((prev) => (prev ? { ...prev, showReasoning: true } : prev))}
                    onReasonInput={(reasoning) =>
                      setEditingMsg((prev) => (prev ? { ...prev, showReasoning: true, reasoning } : prev))
                    }
                    onTextInput={(text) => setEditingMsg((prev) => (prev ? { ...prev, text } : prev))}
                    onToolNameInput={(toolName) => setEditingMsg((prev) => (prev ? { ...prev, toolName } : prev))}
                    onToolInputInput={(toolInput) => setEditingMsg((prev) => (prev ? { ...prev, toolInput } : prev))}
                    onKeyDown={onModalKeyDown}
                  />
                  <div class="modal-foot">
                    <Show when={d().index !== null}>
                      <button type="button" class="btn sm ghost danger" onClick={removeFromModal}>
                        {t("common.delete")}
                      </button>
                      <span class="spacer" />
                    </Show>
                    <button type="button" class="btn sm ghost" onClick={() => msgDlg.close()}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" class="btn sm primary" disabled={!canCommitModal(d())} onClick={commitModal}>
                      {t("common.done")}
                    </button>
                  </div>
                </>
              )
            }}
          </Show>
        </Modal>
      </section>
    </HatFields>
  )
}

/** Under tool delivery: the wrap (#220), then the delivery tool (#221) as the model receives it, a writable capsule
 *  like the messages below, folded under its name. Every field shows the wording in force as
 *  text to edit, the default included; text equal to that default, or none, is stored blank (the default follows).
 *  Fields stage as typed and write on change (or by the page's `commitPending` before a tap elsewhere: touch WebKit
 *  fires no change then); a name no vendor accepts is shown with why and never staged. */
export const DeliveryTool = (props: { hat: Hat; onStage: (next: Hat) => void; onSave: (next: Hat) => void }) => {
  type Field = keyof NonNullable<Hat["tool"]>
  // what is typed, held until written, so a field cleared mid-edit does not snap back to its default under the caret
  const [typed, setTyped] = createSignal<{ id: string; field: Field; raw: string } | null>(null)
  const fallback = (field: Field) =>
    field === "name"
      ? NARRATIVE_TOOL
      : field === "description"
        ? NARRATIVE_TOOL_DESCRIPTION
        : NARRATIVE_PARAM_DESCRIPTION
  const shown = (field: Field) => {
    const cur = typed()
    return cur && cur.id === props.hat.id && cur.field === field ? cur.raw : props.hat.tool?.[field] || fallback(field)
  }
  const stored = (field: Field, raw: string) => withTool(props.hat, field, raw.trim() === fallback(field) ? "" : raw)
  const nameOk = () => toolNameOk(shown("name"))
  createEffect(
    nameOk,
    reportHatInput(() => setTyped(null)),
  )
  const custom = () => Boolean(props.hat.tool)
  const wraps = () => hatWraps(props.hat)
  const textField = (field: "description" | "param") => (
    <label class="hat-tool-row">
      <span class="hat-field-label">
        {field === "description" ? t("settings.hatToolDescription") : t("settings.hatToolParam")}
      </span>
      <textarea
        ref={autosize(() => shown(field))}
        class="msg-text"
        rows="1"
        value={shown(field)}
        onKeyDown={leaveArea}
        onInput={(e) => {
          const raw = e.currentTarget.value
          setTyped({ id: props.hat.id, field, raw })
          props.onStage(stored(field, raw))
        }}
        onChange={(e) => {
          setTyped(null)
          props.onSave(stored(field, e.currentTarget.value))
        }}
      />
    </label>
  )
  return (
    <div class="flex flex-col">
      <div class="hat-tool-choice flex items-center justify-between gap-3 py-2 min-h-[44px] hairline-t">
        <h3 class="text-body font-semibold">{t("settings.hatToolChoice")}</h3>
        <Segment
          small
          label={t("settings.hatToolChoice")}
          value={props.hat.toolChoice ?? "auto"}
          options={[
            { value: "auto", label: t("settings.hatToolAuto") },
            { value: "force", label: t("settings.hatToolForce") },
          ]}
          onPick={(v) => props.onSave(withDeliver(props.hat, v))}
        />
      </div>
      <div class="hat-wrap flex items-center justify-between gap-3 py-3 hairline-t">
        <div class="flex flex-col gap-0.5 min-w-0">
          <div class="flex items-center gap-2">
            <h3 class="text-body font-semibold">{t("settings.hatWrap")}</h3>
            <Show when={wraps()}>
              <WrapMark />
            </Show>
          </div>
          <p class="m-0 text-ink-3 text-caption leading-tight">{t("settings.hatWrapExplain")}</p>
        </div>
        <Switch on={wraps()} label={t("settings.hatWrap")} onFlip={() => props.onSave(withWrap(props.hat, !wraps()))} />
      </div>
      <details class="hat-tool-def hairline-t">
        <summary class="hat-tool-summary flex items-center gap-2 min-h-10 py-2 cursor-pointer">
          <Next class="hat-tool-chev flex-none size-3.5 text-ink-3" aria-hidden="true" />
          <span class="text-footnote font-semibold text-ink-2">{t("settings.hatToolDef")}</span>
          <code class="tag mono hat-tool-pill">{hatToolName(props.hat) ?? NARRATIVE_TOOL}</code>
        </summary>
        <div class="hat-tool-body">
          <div class={{ "msg-capsule": true, "hat-tool-card": true, conflict: !nameOk() }}>
            <label class="hat-tool-row">
              <span class="hat-field-label">{t("settings.toolName")}</span>
              <input
                type="text"
                class="hat-tool-name mono"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="done"
                aria-invalid={nameOk() ? undefined : "true"}
                value={shown("name")}
                onKeyDown={leaveInput}
                onInput={(e) => {
                  const raw = e.currentTarget.value
                  setTyped({ id: props.hat.id, field: "name", raw })
                  if (toolNameOk(raw)) props.onStage(stored("name", raw))
                }}
                onChange={(e) => {
                  const raw = e.currentTarget.value
                  if (!toolNameOk(raw)) return
                  setTyped(null)
                  props.onSave(stored("name", raw))
                }}
              />
            </label>
            <Show when={custom()}>
              <button
                type="button"
                class="icon sm hat-tool-reset col-start-3 row-start-1 self-center me-2"
                aria-label={t("packs.restoreDefault")}
                onClick={() => {
                  setTyped(null)
                  const { tool: _, ...rest } = props.hat
                  props.onSave(rest)
                }}
              >
                <Restore />
              </button>
            </Show>
            <Show when={!nameOk()}>
              <span class="hat-tool-bad col-span-full px-3 text-warn text-caption" role="alert">
                {t("settings.hatToolNameBad")}
              </span>
            </Show>
            {textField("description")}
            {textField("param")}
          </div>
        </div>
      </details>
    </div>
  )
}

/** Shared message / reasoning / tool-handshake fields for both inline SlotCapsule and Modal editor. */
const MessageFields = (props: {
  mode: "inline" | "modal"
  role: HatEntry["role"]
  reasoning: string
  reasoningOpen: boolean
  text: string
  toolName: string
  toolInput: string
  toolInputOk: boolean
  autoFocus?: boolean
  barExtra?: JSX.Element
  onReasonRef?: (el: HTMLTextAreaElement) => void
  onPickRole: (role: HatEntry["role"]) => void
  onToggleReasoning: () => void
  onReasonFocus: () => void
  onReasonInput: (v: string) => void
  onReasonChange?: (v: string) => void
  onTextInput: (v: string) => void
  onTextChange?: (v: string) => void
  onToolNameInput: (v: string) => void
  onToolNameChange?: (v: string) => void
  onToolInputInput: (v: string) => void
  onToolInputChange?: (v: string) => void
  onKeyDown?: (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => void
  onInputKeyDown?: (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => void
}) => {
  const inline = () => props.mode === "inline"
  const labelCls = () => (inline() ? "msg-sublabel" : "hat-field-label")

  return (
    <>
      <div
        class={
          inline()
            ? "msg-bar flex items-center flex-wrap gap-1 pt-2 pr-2 pb-1 pl-3"
            : "flex items-center justify-between flex-wrap gap-2 pt-3 px-4 pb-2"
        }
      >
        <Segment
          small={inline()}
          label={t("settings.role")}
          value={props.role}
          options={ROLES}
          onPick={props.onPickRole}
        />
        <Show when={props.role === "assistant" || props.role === "tool"}>
          <button
            type="button"
            class={["btn", "ghost", inline() ? "xs" : "sm", inline() ? "msg-reason-btn" : "hat-reason-btn"]}
            aria-pressed={props.reasoningOpen ? "true" : "false"}
            onClick={() => props.onToggleReasoning()}
          >
            {t("settings.reasoning")}
          </button>
        </Show>
        {props.barExtra}
      </div>
      <Show when={props.reasoningOpen}>
        <div class={inline() ? "flex flex-col hairline-t" : "hat-modal-sub flex flex-col gap-1 py-2 px-4 bg-alpha-1"}>
          <span class={inline() ? "msg-sublabel pt-2 px-3" : "hat-field-label"}>{t("settings.reasoning")}</span>
          <textarea
            ref={(el) => {
              props.onReasonRef?.(el)
              if (inline()) autosize(() => props.reasoning)(el)
            }}
            class={inline() ? "msg-text min-h-[2.6rem]" : "hat-modal-subtext"}
            rows={inline() ? "2" : "3"}
            aria-label={t("settings.reasoning")}
            value={props.reasoning}
            onFocus={() => props.onReasonFocus()}
            onKeyDown={(e) => props.onKeyDown?.(e)}
            onInput={(e) => props.onReasonInput(e.currentTarget.value)}
            onChange={(e) => props.onReasonChange?.(e.currentTarget.value)}
          />
        </div>
      </Show>
      <Show
        when={props.role === "tool"}
        fallback={
          <textarea
            ref={(el) => {
              if (inline()) autosize(() => props.text)(el)
              else if (props.autoFocus) requestAnimationFrame(() => el.focus())
            }}
            class={inline() ? "msg-text" : "well-full hat-modal-text min-h-40"}
            rows={inline() ? "2" : "7"}
            aria-label={t("settings.messageLabel")}
            value={props.text}
            onKeyDown={(e) => props.onKeyDown?.(e)}
            onInput={(e) => props.onTextInput(e.currentTarget.value)}
            onChange={(e) => props.onTextChange?.(e.currentTarget.value)}
          />
        }
      >
        <div class={{ "flex flex-col": true, "flex-1 min-h-0": !inline() }}>
          <div class={inline() ? "msg-tool-row" : "hat-tool-grid"}>
            <label class="flex flex-col gap-1 min-w-0">
              <span class={labelCls()}>{t("settings.toolName")}</span>
              <input
                type="text"
                class="hat-tool-input mono"
                placeholder="read_file"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                aria-label={t("settings.toolName")}
                value={props.toolName}
                ref={(el) => {
                  if (!inline()) requestAnimationFrame(() => el.focus())
                }}
                onKeyDown={(e) => (props.onInputKeyDown ? props.onInputKeyDown(e) : props.onKeyDown?.(e as never))}
                onInput={(e) => props.onToolNameInput(e.currentTarget.value)}
                onChange={(e) => props.onToolNameChange?.(e.currentTarget.value)}
              />
            </label>
            <label class={inline() ? "flex flex-col gap-1 min-w-0 flex-1" : "flex flex-col gap-1 min-w-0"}>
              <span class={labelCls()}>
                {t("settings.toolInput")}
                <Show when={!props.toolInputOk}>
                  <span class="hat-json-warn text-warn font-medium text-caption">{t("settings.invalidToolJson")}</span>
                </Show>
              </span>
              <textarea
                ref={autosize(() => props.toolInput)}
                class={{ "hat-tool-input": true, mono: true, invalid: !props.toolInputOk }}
                rows="1"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                aria-label={t("settings.toolInput")}
                value={props.toolInput}
                onKeyDown={(e) => props.onKeyDown?.(e)}
                onInput={(e) => props.onToolInputInput(e.currentTarget.value)}
                onChange={(e) => props.onToolInputChange?.(e.currentTarget.value)}
              />
            </label>
          </div>
          <label class={inline() ? "flex flex-col hairline-t" : "flex flex-col gap-1 min-w-0 flex-1 min-h-0 pt-2"}>
            <span class={inline() ? "msg-sublabel pt-2 px-3" : "hat-field-label px-4"}>{t("settings.toolResult")}</span>
            <textarea
              ref={(el) => {
                if (inline()) autosize(() => props.text)(el)
              }}
              class={inline() ? "msg-text min-h-[2.6rem]" : "well-full hat-modal-text min-h-28 pt-2"}
              rows={inline() ? "2" : "5"}
              aria-label={t("settings.toolResult")}
              value={props.text}
              onKeyDown={(e) => props.onKeyDown?.(e)}
              onInput={(e) => props.onTextInput(e.currentTarget.value)}
              onChange={(e) => props.onTextChange?.(e.currentTarget.value)}
            />
          </label>
        </div>
      </Show>
    </>
  )
}

/** One message or tool-handshake capsule inside a template slot. */
const SlotCapsule = (props: {
  entry: HatEntry
  index: number
  total: number
  conflict: boolean
  onOpenModal: () => void
  onStage: (f: (said: HatEntry[]) => HatEntry[]) => void
  onEdit: (f: (said: HatEntry[]) => HatEntry[]) => void
}) => {
  const [showReasoning, setShowReasoning] = createSignal(false)
  const [badToolInput, setBadToolInput] = createSignal<{ entry: HatEntry; raw: string } | null>(null)
  let reasonBox: HTMLTextAreaElement | undefined
  const reasoningOpen = () =>
    (props.entry.role === "assistant" || props.entry.role === "tool") &&
    (Boolean(props.entry.reasoning) || showReasoning())
  const toolName = () => (props.entry.role === "tool" ? props.entry.toolName : "")
  const savedToolInput = () => (props.entry.role === "tool" ? (props.entry.toolInput ?? "{}") : "{}")
  const toolInput = () => {
    const bad = badToolInput()
    return bad && bad.entry === props.entry ? bad.raw : savedToolInput()
  }
  const toolInputOk = () => validToolInput(toolInput())
  createEffect(
    toolInputOk,
    reportHatInput(() => setBadToolInput(null)),
  )

  const swapWith = (delta: -1 | 1) => {
    const idx = props.index
    props.onEdit((l) => {
      const next = [...l]
      const a = next[idx]
      const b = next[idx + delta]
      if (a && b) {
        next[idx] = b
        next[idx + delta] = a
      }
      return next
    })
  }

  return (
    <div class={{ "msg-capsule": true, conflict: props.conflict }}>
      <MessageFields
        mode="inline"
        role={props.entry.role}
        reasoning={props.entry.reasoning ?? ""}
        reasoningOpen={reasoningOpen()}
        text={props.entry.text}
        toolName={toolName()}
        toolInput={toolInput()}
        toolInputOk={toolInputOk()}
        onReasonRef={(el) => (reasonBox = el)}
        onPickRole={(role) => {
          const idx = props.index
          if (role !== "assistant" && role !== "tool") setShowReasoning(false)
          if (role !== "tool") setBadToolInput(null)
          props.onEdit((l) => l.map((x, j) => (j === idx ? switchEntryRole(x, role) : x)))
        }}
        onToggleReasoning={() => {
          if (props.entry.reasoning?.trim()) {
            reasonBox?.focus()
            return
          }
          if (props.entry.reasoning) {
            const idx = props.index
            setShowReasoning(false)
            props.onEdit((l) => l.map((x, j) => (j === idx ? withReasoning(x, "", true) : x)))
            return
          }
          const next = !showReasoning()
          setShowReasoning(next)
          if (next) requestAnimationFrame(() => reasonBox?.focus())
        }}
        onReasonFocus={() => setShowReasoning(true)}
        onReasonInput={(reasoning) => {
          const idx = props.index
          setShowReasoning(true)
          props.onStage((l) => l.map((x, j) => (j === idx ? withReasoning(x, reasoning) : x)))
        }}
        onReasonChange={(reasoning) => {
          const idx = props.index
          if (!reasoning.trim()) setShowReasoning(false)
          props.onEdit((l) => l.map((x, j) => (j === idx ? withReasoning(x, reasoning, true) : x)))
        }}
        onTextInput={(text) => {
          const idx = props.index
          props.onStage((l) => l.map((x, j) => (j === idx ? { ...x, text } : x)))
        }}
        onTextChange={(text) => {
          const idx = props.index
          props.onEdit((l) => l.map((x, j) => (j === idx ? { ...x, text } : x)))
        }}
        onToolNameInput={(nextName) => {
          const idx = props.index
          props.onStage((l) => l.map((x, j) => (j === idx && x.role === "tool" ? { ...x, toolName: nextName } : x)))
        }}
        onToolNameChange={(raw) => {
          const idx = props.index
          const nextName = raw.trim()
          props.onEdit((l) => l.map((x, j) => (j === idx && x.role === "tool" ? { ...x, toolName: nextName } : x)))
        }}
        onToolInputInput={(nextInput) => {
          const idx = props.index
          if (!validToolInput(nextInput)) {
            setBadToolInput({ entry: props.entry, raw: nextInput })
            return
          }
          setBadToolInput(null)
          props.onStage((l) => l.map((x, j) => (j === idx && x.role === "tool" ? { ...x, toolInput: nextInput } : x)))
        }}
        onToolInputChange={(raw) => {
          const idx = props.index
          if (!validToolInput(raw)) return
          const nextInput = raw.trim() || "{}"
          setBadToolInput(null)
          props.onEdit((l) => l.map((x, j) => (j === idx && x.role === "tool" ? { ...x, toolInput: nextInput } : x)))
        }}
        onKeyDown={leaveArea}
        onInputKeyDown={leaveInput}
        barExtra={
          <>
            <span class="spacer" />
            <Show when={props.total > 1}>
              <button
                type="button"
                class="icon sm"
                disabled={props.index === 0}
                aria-label={t("settings.moveUp")}
                onClick={() => swapWith(-1)}
              >
                <Send aria-hidden="true" />
              </button>
              <button
                type="button"
                class="icon sm"
                disabled={props.index === props.total - 1}
                aria-label={t("settings.moveDown")}
                onClick={() => swapWith(1)}
              >
                <Down aria-hidden="true" />
              </button>
            </Show>
            <button type="button" class="icon sm" aria-label={t("common.expand")} onClick={() => props.onOpenModal()}>
              <Expand aria-hidden="true" />
            </button>
            <button
              type="button"
              class="icon sm"
              aria-label={t("settings.removeMessage")}
              onClick={() => {
                const idx = props.index
                props.onEdit((l) => l.filter((_, j) => j !== idx))
              }}
            >
              <Close aria-hidden="true" />
            </button>
          </>
        }
      />
    </div>
  )
}

/** One slot of a template: compact empty bar when unconfigured; unified inline capsules when populated, with `+ 添加`
 *  and `<Expand />` opening the focused message modal. */
const SlotEditor = (props: {
  label: string
  said: readonly HatEntry[]
  muted?: boolean
  conflictIndex?: number
  onOpenModal: (index: number | null) => void
  onStage: (f: (said: HatEntry[]) => HatEntry[]) => void
  onEdit: (f: (said: HatEntry[]) => HatEntry[]) => void
}) => (
  <section class="hat-slot" aria-label={props.label}>
    <Show
      when={props.said.length > 0}
      fallback={
        <div class={{ "hat-slot-empty": true, muted: !!props.muted }}>
          <h3 class="text-body font-semibold">{props.label}</h3>
          <button
            type="button"
            class="btn sm ghost"
            aria-label={t("settings.addMessage")}
            onClick={() => props.onOpenModal(null)}
          >
            <Plus aria-hidden="true" /> <span>{t("common.add")}</span>
          </button>
        </div>
      }
    >
      <div class="flex flex-col gap-2">
        <div class="block-title">
          <h3>{props.label}</h3>
          <span class="tag mono">{props.said.length}</span>
          <div class="right">
            <button
              type="button"
              class="btn sm"
              aria-label={t("settings.addMessage")}
              onClick={() => props.onOpenModal(null)}
            >
              <Plus aria-hidden="true" /> <span>{t("common.add")}</span>
            </button>
          </div>
        </div>
        <div class="flex flex-col gap-2">
          <For each={props.said} keyed={false}>
            {(m, i) => (
              <SlotCapsule
                entry={m()}
                index={i}
                total={props.said.length}
                conflict={props.conflictIndex === i}
                onOpenModal={() => props.onOpenModal(i)}
                onStage={(f) => props.onStage(f)}
                onEdit={(f) => props.onEdit(f)}
              />
            )}
          </For>
        </div>
      </div>
    </Show>
  </section>
)

// ───────── 玩家人设 ─────────
const Personas = (props: Pane) => {
  const people = read(personas)
  const allLocals = read(locals)
  const known = read(cards)
  const persona = () => people().find((p) => p.id === props.picked) ?? people()[0]
  /** Local.persona read backwards: each persona's cards by title (the id when the card is not listed). */
  const picks = createMemo(() => {
    const by = new Map<string, string[]>()
    for (const [c, l] of Object.entries(allLocals()))
      if (l.persona)
        by.set(l.persona, [...(by.get(l.persona) ?? []), cardTitle(known().find((x) => x.id === c) ?? c, known())])
    return by
  })
  const onCards = (id: string) => picks().get(id) ?? []
  let nameInput: HTMLInputElement | undefined
  let nameEdit = 0
  const [nameFailure, setNameFailure] = createSignal<string | null>(null)
  const rename = async (id: PersonaId, name: string) => {
    const edit = ++nameEdit
    setNameFailure(null)
    try {
      await putPersona(id, (p) => ({ ...p, name }))
    } catch {
      const current = persona()
      if (edit === nameEdit && current?.id === id && nameInput?.value === name) {
        nameInput.value = current.name
        setNameFailure(id)
      }
    }
  }
  const create = async () => {
    const id = newId("persona")
    await putPersona(id, (p) => p)
    props.onPick(id)
    requestAnimationFrame(() => {
      if (persona()?.id === id) nameInput?.focus()
    })
  }
  return (
    <>
      <aside class="master-card" aria-label={t("settings.personas")}>
        <div class="master-list scroller top">
          <For each={people()} keyed={(x) => x.id}>
            {(x) => (
              <button
                type="button"
                class="p-row"
                aria-selected={x().id === persona()?.id ? "true" : "false"}
                onClick={() => props.onPick(x().id)}
              >
                <Avatar name={x().name} />
                <span class="p-name">{personaDisplayName(x())}</span>
                <For each={onCards(x().id)}>{(t) => <span class="tag clip">{t}</span>}</For>
                <Show when={x().default}>
                  <StarFill class="p-mark" aria-label={t("settings.defaultPersona")} />
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot row">
          <button type="button" class="btn" onClick={() => void create()}>
            <Plus /> <span>{t("settings.newPersona")}</span>
          </button>
        </div>
      </aside>
      <section class="detail-card" aria-label={t("settings.personaDetail")}>
        <Show when={persona()} fallback={<div class="empty">{t("settings.noPersonas")}</div>}>
          {(x) => (
            <>
              <header class="detail-header">
                <ToList onBack={props.onBack} />
                <Name
                  value={x().name}
                  label={t("settings.personaName")}
                  allowEmpty
                  inputRef={(el) => (nameInput = el)}
                  placeholder={t("settings.personaNamePlaceholder")}
                  onCommit={(name) => void rename(x().id, name)}
                />
                <Show when={nameFailure() === x().id}>
                  <span class="warn" role="alert">
                    {t("settings.personaNameFailed")}
                  </span>
                </Show>
                <For each={onCards(x().id)}>{(t) => <span class="tag clip">{t}</span>}</For>
                <span class="spacer" />
                <CheckpointControl kind="persona" id={x().id} watch={x()} />
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("settings.defaultPersona")}
                  aria-pressed={x().default ? "true" : "false"}
                  onClick={() => void putPersona(x().id, (p) => ({ ...p, default: !p.default }))}
                >
                  <Show when={x().default} fallback={<Star aria-hidden="true" />}>
                    <StarFill aria-hidden="true" />
                  </Show>
                </button>
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("settings.deletePersona")}
                  onClick={() =>
                    ask(
                      t("settings.confirmDeletePersona", { name: personaDisplayName(x()) }),
                      () => void deletePersona(x().id),
                    )
                  }
                >
                  <Trash />
                </button>
              </header>
              <div class="detail-scroll scroller">
                <div class="flex flex-col gap-2 flex-1">
                  <div class="block-title">
                    <h3>{t("settings.personaText")}</h3>
                    <div class="right">
                      <span class="tag mono">{t("common.chars", { n: x().text.length })}</span>
                    </div>
                  </div>
                  <textarea
                    class="field persona-text flex-1 min-h-64 p-4 rounded-card leading-prose"
                    placeholder={t("settings.personaPlaceholder")}
                    aria-label={t("settings.personaText")}
                    value={x().text}
                    onChange={(e) => {
                      const text = e.currentTarget.value
                      void putPersona(x().id, (p) => ({ ...p, text }))
                    }}
                  />
                </div>
              </div>
            </>
          )}
        </Show>
      </section>
    </>
  )
}
