// The milestones in the checkpoint's panel (checkpoint-control.tsx): the working asset kept under a name, and those kept
// before, each put back or deleted once the panel has its yes. Putting one back is open even where the words are the
// same: the media it was kept with may not be.
import type { NamedAnchor } from "@effect-tavern/runtime/src/storage.ts"
import { For, Show } from "solid-js"
import { formatTime } from "./clock.ts"
import { TextInput } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Restore, Trash } from "./icons.tsx"
import type { MilestoneName } from "./milestone-names.ts"
import { Tip } from "./tooltip.tsx"

export const Milestones = (props: {
  anchors: readonly NamedAnchor[]
  /** What tells each from the others (milestone-names.ts). */
  names: ReadonlyMap<string, MilestoneName>
  name: string
  onName: (name: string) => void
  busy: boolean
  /** What is in the editor is on the server: it can be kept. */
  savable: boolean
  /** What a restore would write over is what the editor shows. */
  restorable: boolean
  onSave: () => void
  onRestore: (anchor: NamedAnchor) => void
  onDelete: (anchor: NamedAnchor) => void
}) => {
  const called = (anchor: NamedAnchor) => props.names.get(anchor.id)?.called ?? anchor.name
  return (
    <section class="checkpoint-milestones mt-2 flex min-h-0 flex-col gap-2" aria-label={t("checkpoint.milestones")}>
      <form
        class="row flex flex-none items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (props.busy || !props.savable) return
          props.onSave()
        }}
      >
        <TextInput
          class="min-w-0 flex-1"
          enterkeyhint="done"
          autocomplete="off"
          disabled={!props.savable}
          placeholder={t("checkpoint.milestoneName")}
          aria-label={t("checkpoint.milestoneName")}
          value={props.name}
          onInput={(e) => props.onName(e.currentTarget.value)}
        />
        <button
          type="submit"
          class="btn"
          disabled={props.busy || !props.savable}
          aria-label={t("checkpoint.saveMilestone")}
        >
          {t("common.save")}
        </button>
      </form>
      <Show when={props.anchors.length}>
        <ul class="scroller m-0 flex max-h-48 min-h-control list-none flex-col p-0 [scrollbar-gutter:auto]">
          <For each={props.anchors} keyed={(a) => a.id}>
            {(anchor) => (
              <li class="flex h-control flex-none items-center gap-2 text-footnote">
                <span class="min-w-0 flex-1 truncate text-ink" title={anchor().name}>
                  {anchor().name}
                </span>
                <Show when={props.names.get(anchor().id)?.nth}>
                  {(nth) => <span class="flex-none text-caption tabular-nums text-ink-3">#{nth()}</span>}
                </Show>
                {/* one kept without a name is called by its time already */}
                <Show when={formatTime(anchor().createdAt) !== anchor().name}>
                  <time class="flex-none text-caption tabular-nums text-ink-3">{formatTime(anchor().createdAt)}</time>
                </Show>
                <span class="flex flex-none">
                  <Tip
                    class="icon sm"
                    label={t("checkpoint.restoreMilestone", { name: called(anchor()) })}
                    disabled={props.busy || !props.restorable}
                    onClick={() => props.onRestore(anchor())}
                  >
                    <Restore aria-hidden="true" />
                  </Tip>
                  <Tip
                    class="icon sm"
                    label={t("checkpoint.deleteMilestone", { name: called(anchor()) })}
                    disabled={props.busy}
                    onClick={() => props.onDelete(anchor())}
                  >
                    <Trash aria-hidden="true" />
                  </Tip>
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}
