// The menus an Agent's line opens as it is written: `@` names an object of the tavern (prompt-refs.ts), `/` at the head of
// a line does something about the turn to come. A pick replaces the characters that opened it, as one step the browser's
// undo knows; what was named goes beside the line, tied to no place in it.
import type { EffortLevel } from "@effect-tavern/runtime/src/chat.ts"
import type { PromptRef } from "@effect-tavern/runtime/src/prompt-input.ts"
import {
  type TextEditorAdapter,
  TriggerMenu,
  TriggerMenuContent,
  type TriggerMenuDataItem,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
} from "@ui-sdk/solid/trigger-menu"
import { For, Show } from "solid-js"
import { EFFORTS } from "./effort.ts"
import { t } from "./i18n.ts"
import { CARD_GUIDE, findRefs, inLine, KIND_NAMES, refKey } from "./prompt-refs.ts"

export const PromptMenu = (props: {
  editor: TextEditorAdapter
  autoApply: boolean
  onRef: (ref: PromptRef) => void
  onModel: () => void
  onEffort: (level: EffortLevel) => void
  onAutoApply: (on: boolean) => void
}) => {
  /** What the open list names, by its rows' values. */
  let listed = new Map<string, PromptRef>()
  const guide = (): PromptRef => ({ kind: "doc", id: CARD_GUIDE, label: t("composer.cardGuide") })
  const refs = async (query: string, { signal }: { signal: AbortSignal }): Promise<TriggerMenuDataItem[]> => {
    const found = await findRefs(query)
    signal.throwIfAborted()
    listed = new Map(found.map((ref) => [refKey(ref), ref]))
    return found.map((ref) => ({ value: refKey(ref), label: ref.label }))
  }
  const commands = (): TriggerMenuDataItem[] => [
    { value: "/model", label: t("composer.switchModel"), keywords: ["model"] },
    ...EFFORTS.map(([level, key]) => ({
      value: `/effort/${level}`,
      label: t("composer.effortIs", { level: t(key) }),
      keywords: ["effort", level],
    })),
    {
      value: "/auto",
      label: t(props.autoApply ? "composer.autoApplyOff" : "composer.autoApplyOn"),
      keywords: ["auto"],
    },
    { value: "/guide", label: t("composer.useCardGuide"), keywords: ["card", "guide", "skill"] },
  ]
  const refOf = (value: string) => (value === "/guide" ? guide() : listed.get(value))
  const command = (value: string) => {
    if (value === "/model") props.onModel()
    else if (value === "/auto") props.onAutoApply(!props.autoApply)
    else if (value.startsWith("/effort/")) props.onEffort(value.slice("/effort/".length) as EffortLevel)
  }
  const kindOf = (value: string) => {
    const ref = listed.get(value)
    return ref && t(KIND_NAMES[ref.kind])
  }
  return (
    <TriggerMenu
      editor={props.editor}
      triggers={[
        {
          char: "@",
          boundary: "anywhere", // Chinese writes no space before a name
          spaces: 2,
          items: refs,
        },
        {
          char: "/",
          boundary: "line",
          items: commands(),
        },
      ]}
      onSelect={(value, { insert }) => {
        const ref = refOf(String(value))
        insert(ref ? inLine(ref) : "") // the words first: a write to the store while the field changes would undo them
        if (ref) props.onRef(ref)
        else command(String(value))
      }}
    >
      <TriggerMenuContent class="snippets prompt-pop-list" side="top" align="start" sideOffset={8} collisionPadding={8}>
        <TriggerMenuStatus class="sr-only" />
        <TriggerMenuEmpty class="dim">
          {(state) => (state.empty && !state.loading ? t("composer.noMatches") : null)}
        </TriggerMenuEmpty>
        <TriggerMenuList class="list">
          {(state) => (
            <For each={state.items as TriggerMenuDataItem[]} keyed={(i) => String(i.value)}>
              {(item) => (
                <TriggerMenuItem class="item" value={item().value} label={item().label}>
                  <span class="name">{item().label}</span>
                  <Show when={kindOf(String(item().value))}>{(kind) => <span class="hint">{kind()}</span>}</Show>
                </TriggerMenuItem>
              )}
            </For>
          )}
        </TriggerMenuList>
      </TriggerMenuContent>
    </TriggerMenu>
  )
}
