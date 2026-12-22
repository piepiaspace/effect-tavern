// What the prompts workbench (prompts-tab.tsx) draws an entry with: its row, the group it folds into, and the fields a
// card's entry has and a pack's has not (the group's name, the condition in the author's words).
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import type { JSX } from "@solidjs/web"
import { createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { Menu, type Option, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Bot, Caret, Edit } from "./icons.tsx"
import { leaveArea, leaveInput } from "./layer-tabs.tsx"
import { PROMPT_CLS as C } from "./pack-workbench.tsx"
import { awaitsGate, isMultiLayer, shelfOf, type PromptItem, type PromptShelf } from "./pack.ts"

const MODE_LABEL: Record<PromptShelf, () => string> = {
  always: () => t("prompts.modeAlways"),
  auto: () => t("prompts.modeAuto"),
  manual: () => t("prompts.modeManual"),
  conditional: () => t("prompts.modeConditional"),
}
export const modeLabel = (m: PromptShelf) => MODE_LABEL[m]()

export const charCountOf = (item: PromptItem) => {
  let total = isMultiLayer(item) ? item.layers!.reduce((sum, l) => sum + l.trim().length, 0) : item.body.trim().length
  for (const s of item.sections) total += s.body.trim().length
  return total
}

const firstLineOf = (text: string) =>
  text
    .split(/\r?\n/)
    .find((l) => l.trim())
    ?.trim() ?? ""

export const displayTitleOf = (item: PromptItem) => item.title.trim() || t("prompts.untitled")

/** The entries of a card waiting for a gate, named in the author's words to the assistant that can write one. */
export const handOverLine = (items: readonly PromptItem[], card: string, id: string): string =>
  t("prompts.handOverLine", {
    card,
    id,
    entries: items
      .filter(awaitsGate)
      .map((item) =>
        t("prompts.handOverEntry", {
          name: displayTitleOf(item),
          condition: item.condition?.trim() || t("prompts.unwritten"),
        }),
      )
      .join("\n"),
  })

/** What stands in for the mode switch once only an agent can redo the wiring. */
export const wiringOf = (item: PromptItem) =>
  [
    modeLabel("conditional"),
    ...(item.mode === "always" ? [] : [modeLabel(item.mode)]),
    t(item.gate === "wired" ? "prompts.wired" : "prompts.waiting"),
  ].join(" · ")

export interface RowHandlers {
  onEdit: (id: string) => void
  onFlip: (id: string) => void
}

export const PromptRow = (props: { item: PromptItem } & RowHandlers) => {
  const displayTitle = () => displayTitleOf(props.item)
  const chars = () => charCountOf(props.item)
  const secondaryCol = () =>
    props.item.position === "tail"
      ? t("prompts.positionTail")
      : props.item.sections.length > 0
        ? t("packs.sectionsCount", { n: props.item.sections.length })
        : ""
  const microSummary = () => {
    const cur = props.item
    if (cur.condition?.trim()) return cur.condition.trim()
    if (cur.mode !== "always" && cur.hint.trim()) return cur.hint.trim()
    return firstLineOf(cur.body)
  }

  return (
    <div class="prompt-item flex-none" data-disabled={props.item.enabled ? "false" : "true"}>
      <div class="prompt-row-wrap flex items-center gap-4">
        <button
          type="button"
          class="prompt-row flex flex-1 min-w-0 text-left"
          data-pack-item={props.item.from?.kind === "entry" ? props.item.from?.raw.id : undefined}
          onClick={() => props.onEdit(props.item.id)}
        >
          <span class="flex flex-col flex-1 min-w-0 gap-0.5">
            <span
              class={[
                "prompt-row-title truncate text-body leading-tight",
                displayTitle() === t("prompts.untitled") ? "text-ink-3 font-[450]" : "text-ink font-[550]",
              ]}
            >
              {displayTitle()}
            </span>
            <Show when={microSummary()}>
              {(sum) => <span class="truncate text-footnote text-ink-3 leading-body">{sum()}</span>}
            </Show>
          </span>

          <span class="prompt-row-cols flex-none items-center text-caption text-ink-3 tabular-nums">
            <span class="truncate text-ink-2 max-[44rem]:empty:hidden">{secondaryCol()}</span>
            <span class="whitespace-nowrap tabular-nums max-[44rem]:empty:hidden">
              {chars() > 0 ? t("common.chars", { n: chars() }) : ""}
            </span>
            <Show
              when={awaitsGate(props.item)}
              fallback={<span class="whitespace-nowrap text-ink-2">{modeLabel(shelfOf(props.item))}</span>}
            >
              <span class="prompt-waiting">{t("prompts.waiting")}</span>
            </Show>
          </span>
        </button>

        <div class="prompt-row-switch flex items-center flex-none">
          <Switch
            on={props.item.enabled}
            label={t("prompts.toggleItem", { name: displayTitle() })}
            onFlip={() => props.onFlip(props.item.id)}
          />
        </div>
      </div>
    </div>
  )
}

/** A group's name, edited where it is read: Enter or leaving takes it, Escape leaves it, and none takes the group off. */
const GroupName = (props: { name: string; onRename: (next: string) => void }) => {
  const [open, setOpen] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const finish = (next: string) => {
    setOpen(false)
    props.onRename(next)
  }
  return (
    <Popover
      open={open()}
      onOpenChange={(next, details) => {
        if (next) {
          setDraft(props.name)
          setOpen(true)
        } else if (details.reason === "escape-key") setOpen(false)
        else finish(draft().trim() || props.name)
      }}
    >
      <PopoverTrigger class="icon sm prompt-group-edit" aria-label={t("prompts.editGroup", { name: props.name })}>
        <Edit aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent class="prompt-group-pop" align="end" sideOffset={6} collisionPadding={12}>
        <PopoverTitle class="sr-only">{t("prompts.editGroup", { name: props.name })}</PopoverTitle>
        <input
          type="text"
          class="prompt-group-input"
          enterkeyhint="done"
          aria-label={t("prompts.groupName")}
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.isComposing) return
            e.preventDefault()
            finish(draft().trim() || props.name)
          }}
        />
        <button type="button" class="btn sm" onClick={() => finish("")}>
          {t("prompts.ungroup")}
        </button>
      </PopoverContent>
    </Popover>
  )
}

export const PromptGroup = (
  props: {
    name: string
    items: readonly PromptItem[]
    open: boolean
    onOpen: (open: boolean) => void
    onRename: (next: string) => void
  } & RowHandlers,
) => (
  <Collapsible class={[C.palCard, "prompt-group"]} open={props.open} onOpenChange={(open) => props.onOpen(open)}>
    <div class="prompt-group-head">
      <CollapsibleTrigger class="prompt-palette-card-trigger flex-1 min-w-0 flex items-center justify-between gap-3 min-h-[44px] py-2 ps-4 pe-3 rounded-none text-ink text-start cursor-pointer">
        <span class="inline-flex items-baseline min-w-0 gap-1.5">
          <span class="min-w-0 truncate text-body font-semibold text-ink">{props.name}</span>
          <span class="flex-none text-caption text-ink-3 tabular-nums">{props.items.length}</span>
        </span>
        <span class="inline-flex items-center flex-none gap-2 text-caption">
          <Show when={props.items.some(awaitsGate)}>
            <span class="prompt-waiting">{t("prompts.waiting")}</span>
          </Show>
          <Caret class={C.caret} aria-hidden="true" />
        </span>
      </CollapsibleTrigger>
      <GroupName name={props.name} onRename={(next) => props.onRename(next)} />
    </div>
    <CollapsiblePanel class="prompt-palette-card-panel">
      <For each={props.items} keyed={(x) => x.id}>
        {(item) => <PromptRow item={item()} onEdit={(id) => props.onEdit(id)} onFlip={(id) => props.onFlip(id)} />}
      </For>
    </CollapsiblePanel>
  </Collapsible>
)

/** What an entry carries beside its prose, one row each: the label in the first column, the words in the second. */
export const PromptFields = (props: { children: JSX.Element }) => <div class="prompt-fields">{props.children}</div>

export const TextField = (props: {
  label: string
  value: string
  onInput: (value: string) => void
  onLeave: () => void
}) => (
  <label class="prompt-field">
    <span class="prompt-field-label">{props.label}</span>
    <textarea
      class="prompt-field-text"
      rows="1"
      ref={autosize(() => props.value)}
      placeholder={t("prompts.unwritten")}
      aria-label={props.label}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value)}
      onBlur={() => props.onLeave()}
      onKeyDown={leaveArea}
    />
  </label>
)

export const PickField = <T extends string>(props: {
  label: string
  value: T
  options: readonly Option<T>[]
  empty: boolean
  onPick: (value: T) => void
  onClosed?: () => void
}) => (
  <div class="prompt-field" data-empty={props.empty ? "true" : undefined}>
    <span class="prompt-field-label" aria-hidden="true">
      {props.label}
    </span>
    <Menu
      label={props.label}
      value={props.value}
      options={props.options}
      onPick={(v) => props.onPick(v)}
      onOpenChangeComplete={(open) => !open && props.onClosed?.()}
    />
  </div>
)

/** The group an entry folds into: one the card has, none, or a new one named in the row itself. */
export const GroupField = (props: {
  value: string
  names: readonly string[]
  onInput: (value: string) => void
  onLeave: () => void
}) => {
  const [naming, setNaming] = createSignal(false)
  let wanted = false
  let before = ""
  const options = (): Option<string>[] => [
    { value: "none", label: t("prompts.noGroup") },
    ...props.names.map((name) => ({ value: `=${name}`, label: name })),
    { value: "new", label: t("prompts.newGroup") },
  ]
  return (
    <Show
      when={naming()}
      fallback={
        <PickField
          label={t("prompts.group")}
          value={props.value ? `=${props.value}` : "none"}
          options={options()}
          empty={!props.value}
          onPick={(v) => {
            if (v === "new") wanted = true
            else {
              props.onInput(v === "none" ? "" : v.slice(1))
              props.onLeave()
            }
          }}
          onClosed={() => {
            if (!wanted) return
            wanted = false
            before = props.value
            setNaming(true)
          }}
        />
      }
    >
      <label class="prompt-field">
        <span class="prompt-field-label">{t("prompts.group")}</span>
        <input
          type="text"
          class="prompt-field-text"
          enterkeyhint="done"
          placeholder={t("prompts.groupName")}
          aria-label={t("prompts.groupName")}
          ref={(el) => queueMicrotask(() => el.focus())}
          onInput={(e) => props.onInput(e.currentTarget.value)}
          onBlur={() => {
            props.onLeave()
            setNaming(false)
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation()
              props.onInput(before)
              e.currentTarget.blur()
            } else leaveInput(e)
          }}
        />
      </label>
    </Show>
  )
}

export const HandOver = (props: { count: number; onPress: () => void }) => (
  <button type="button" class="prompt-hand-over" onClick={() => props.onPress()}>
    <Bot aria-hidden="true" />
    <span class="min-w-0 truncate">{t("prompts.handOver")}</span>
    <span class="prompt-hand-over-count">{t("prompts.waitingCount", { n: props.count })}</span>
  </button>
)
