// The model a free chat runs on, picked in its composer's foot: one search field over the models of every connection that
// is on, the way back to the main model first. The settings' own menu (menu.tsx) sorts the same rows by provider.
import type { ChatModelPair } from "@effect-tavern/runtime/src/chat.ts"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@ui-sdk/solid/command"
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { ToolbarButton } from "@ui-sdk/solid/toolbar"
import { type ComponentProps, createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { modelOptions, pairKey, pairLabel, pairOf } from "./connections.ts"
import { Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Caret, Model } from "./icons.tsx"
import { nameTable, providers } from "./library.ts"

const FOLLOW = "follow"
export type PopoverHandle = NonNullable<ComponentProps<typeof Popover>["controller"]>

export const ModelPicker = (props: {
  /** The conversation's own pick, none while it follows the main model. */
  own: ChatModelPair | null | undefined
  /** The main model it follows then. */
  main: ChatModelPair | null | undefined
  /** A run is going on: a pick is for the turn after it. */
  busy: boolean
  controller: PopoverHandle
  pick: (model: ChatModelPair | null) => void
}) => {
  const ps = read(providers)
  const names = read(nameTable)
  const rows = createMemo(() => modelOptions(ps(), names().names))
  const nameOf = (pair: ChatModelPair | null | undefined) =>
    pairLabel(ps(), pair ?? undefined, names().names) ?? t("settings.unset")
  const current = () => props.own ?? props.main
  const lit = () => (props.own ? pairKey(props.own) : FOLLOW)
  return (
    <Popover controller={props.controller} presentation="auto">
      <ToolbarButton
        class="tool-face model-key"
        aria-label={t("composer.modelIs", { model: nameOf(current()) })}
        data-tip={props.busy ? t("composer.nextTurn") : undefined}
        render={(part) => <PopoverTrigger {...part} />}
      >
        <Show when={current()?.model} fallback={<Model aria-hidden="true" />}>
          {(id) => <Family id={id()} />}
        </Show>
        <span class="words">{nameOf(current())}</span>
        <Caret aria-hidden="true" class="caret" />
      </ToolbarButton>
      <PopoverContent
        class="snippets model-pop"
        aria-label={t("composer.pickModel")}
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={8}
      >
        <Command
          class="invocation-menu"
          filter="contains"
          defaultValue={lit()}
          onAction={(value) => {
            props.pick(value === FOLLOW ? null : (pairOf(value) ?? null))
            props.controller.close()
          }}
        >
          <CommandInput
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            enterkeyhint="search"
            aria-label={t("composer.searchModels")}
            placeholder={t("composer.searchModels")}
          />
          <CommandEmpty class="dim">{t("composer.noMatches")}</CommandEmpty>
          <CommandList class="list">
            <CommandItem class="item" value={FOLLOW} data-picked={props.own ? undefined : ""}>
              <span class="name">{t("chat.set.follow", { model: nameOf(props.main) })}</span>
            </CommandItem>
            <For each={rows()} keyed={(o) => o.value}>
              {(o) => (
                <CommandItem
                  class="item"
                  value={o().value}
                  label={o().label}
                  keywords={[o().provider?.name, pairOf(o().value)?.model].filter((w): w is string => !!w)}
                  data-picked={o().value === lit() ? "" : undefined}
                >
                  <span class="name with-glyph">
                    <Show when={o().glyph}>{(g) => <Family id={g()} />}</Show>
                    <span class="truncate">{o().label}</span>
                  </span>
                  <span class="hint">{o().provider?.name ?? o().detail}</span>
                </CommandItem>
              )}
            </For>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
