import type { HatEntry } from "@effect-tavern/runtime/src/fragment.ts"
import { createSignal, For, Show } from "solid-js"
import { toolNameOk, validToolInput } from "./connections.ts"
import { switchEntryRole, withReasoning } from "./hat-entries.ts"
import { MessageFields } from "./hat-message-fields.tsx"
import { t } from "./i18n.ts"
import { Close, Down, Expand, Plus, Send } from "./icons.tsx"
import { leaveArea, leaveInput } from "./layer-tabs.tsx"

/** One message or tool-handshake capsule inside a template slot. */
const SlotCapsule = (props: {
  entry: HatEntry
  unfinished?: string
  stageTool: (raw?: string) => void
  index: number
  total: number
  conflict: boolean
  onOpenModal: () => void
  onStage: (f: (said: HatEntry[]) => HatEntry[]) => void
  onEdit: (f: (said: HatEntry[]) => HatEntry[]) => void
}) => {
  const [showReasoning, setShowReasoning] = createSignal(false)
  let reasonBox: HTMLTextAreaElement | undefined
  const reasoningOpen = () =>
    (props.entry.role === "assistant" || props.entry.role === "tool") &&
    (Boolean(props.entry.reasoning) || showReasoning())
  const toolName = () => (props.entry.role === "tool" ? props.entry.toolName : "")
  const toolInput = () => (props.entry.role === "tool" ? (props.unfinished ?? props.entry.toolInput ?? "{}") : "{}")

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
        toolInputOk={validToolInput(toolInput())}
        onReasonRef={(el) => (reasonBox = el)}
        onPickRole={(role) => {
          const idx = props.index
          if (role !== "assistant" && role !== "tool") setShowReasoning(false)
          if (role !== "tool") props.stageTool()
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
          if (!toolNameOk(nextName)) return // shown with why, staged as typed
          props.onEdit((l) => l.map((x, j) => (j === idx && x.role === "tool" ? { ...x, toolName: nextName } : x)))
        }}
        onToolInputInput={(nextInput) => {
          const idx = props.index
          if (!validToolInput(nextInput)) {
            props.stageTool(nextInput)
            return
          }
          props.stageTool()
          props.onStage((l) => l.map((x, j) => (j === idx && x.role === "tool" ? { ...x, toolInput: nextInput } : x)))
        }}
        onToolInputChange={(raw) => {
          const idx = props.index
          if (!validToolInput(raw)) return
          const nextInput = raw.trim() || "{}"
          props.stageTool()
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
export const SlotEditor = (props: {
  label: string
  said: readonly HatEntry[]
  toolDraft: (index: number) => string | undefined
  stageTool: (index: number, raw?: string) => void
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
          <span class="text-footnote text-ink-3 tabular-nums">{props.said.length}</span>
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
                unfinished={props.toolDraft(i)}
                stageTool={(raw) => props.stageTool(i, raw)}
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
