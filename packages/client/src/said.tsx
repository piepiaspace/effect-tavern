// The player's block at the head of a turn, in a story and in a free chat alike: the texts that went with the line, the
// line and what it names, the note under it, and their row (revise puts it all back in the composer; copy).
import type { ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import type { InvocationToken } from "@effect-tavern/runtime/src/projection.ts"
import { filled, type TurnInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import { createSignal, For, onSettled, Show } from "solid-js"
import { copyText } from "./host.ts"
import { Check, Copy, Edit } from "./icons.tsx"
import { shrinkwrap } from "./shrinkwrap.ts"
import { KIND_NAMES, refKey } from "./prompt-refs.ts"
import { TextCards } from "./text-cards.tsx"
import { t } from "./i18n.ts"

/** The player's line, and the word to the narrator when one rides with it (a note-only turn is that word alone). */
export const Said = (props: {
  input: TurnInput
  invocations?: readonly InvocationToken[]
  /** The turn's input puts it in the composer; none while it cannot be revised (in flight, or not landed). */
  onRevise?: (field: "text" | "note") => void
  canCopy?: boolean
  revising?: "text" | "note"
  eager?: boolean
  loadAttachment?: (hash: ObjectId) => Promise<string>
}) => {
  // Selectable text bubble with hover/touch actions: revise (landed turns) and copy (landed or failed draft).
  const Bubble = (p: { field: "text" | "note"; text: string }) => (
    <div class={{ said: true, note: p.field === "note", revising: props.revising === p.field }} data-selectable>
      <Show when={p.field === field()}>
        <For each={props.invocations ?? []}>
          {(item) => <span class="chip invocation">{item.title || t("prompts.untitled")}</span>}
        </For>
        <For each={props.input.refs ?? []} keyed={refKey}>
          {(ref) => (
            <span class="chip invocation">
              <span class="kind">{t(KIND_NAMES[ref().kind])}</span>
              {ref().label}
            </span>
          )}
        </For>
      </Show>
      {p.text}
    </div>
  )
  // the field the row speaks of: the line, or the note when the turn is that word alone
  const field = () => (props.input.text || !props.input.note ? "text" : "note")
  const [copied, setCopied] = createSignal(false)
  const copy = () =>
    void copyText(props.input[field()] ?? "").then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    })
  // Right-aligned shrink-wrapped bubble + marginal note + actions; omitted for input-less openings (shrinkwrap.ts).
  let block: HTMLDivElement | undefined
  onSettled(() => (block ? shrinkwrap(block, props.eager) : undefined))
  return (
    <Show when={filled(props.input)}>
      <div class="spoke" ref={(el) => (block = el)}>
        <Show when={props.input.attachments?.length}>
          <TextCards of={props.input.attachments!} load={props.loadAttachment} />
        </Show>
        <Show
          when={props.input.text || (!props.input.note && (props.input.invoke?.length || props.input.refs?.length))}
        >
          <Bubble field="text" text={props.input.text} />
        </Show>
        <Show when={props.input.note}>
          <Bubble field="note" text={props.input.note!} />
        </Show>
        <div class="acts" role="toolbar" aria-label={t("app.lineActions")}>
          <button
            type="button"
            class="icon"
            aria-label={field() === "note" ? t("app.reviseNote") : t("app.reviseLine")}
            data-tip=""
            disabled={!props.onRevise}
            onClick={() => props.onRevise?.(field())}
          >
            <Edit />
          </button>
          <button
            type="button"
            class="icon"
            aria-label={t("common.copy")}
            data-tip=""
            disabled={!props.canCopy || !(props.input[field()] ?? "")}
            onClick={copy}
          >
            <Show when={copied()} fallback={<Copy />}>
              <Check />
            </Show>
          </button>
        </div>
      </div>
    </Show>
  )
}
