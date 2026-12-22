// The line a preview is tried with: what the player would type, the note beside it and the entries they invoke, in one
// box as the composer holds them (composer.tsx). All three go with the request at an opening and at a story's node alike.
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@ui-sdk/solid/command"
import { createPopoverController, Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import type { ResourceEntryView } from "@effect-tavern/runtime/src/preview.ts"
import { For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { Close, Plus } from "./icons.tsx"
import { t } from "./i18n.ts"
import type { PromptTreeMemory } from "./prompt-tree-state.ts"

type Trial = Pick<PromptTreeMemory, "inputText" | "inputNote" | "inputInvoke">

const titleOf = (entry: { title: string }) => entry.title || t("prompts.untitled")

export const PromptTrial = (props: {
  trial: Trial
  /** What the player can invoke where the cut stands. */
  entries: readonly ResourceEntryView[]
  onType: (patch: Partial<Trial>) => void
  onInvoke: (invoke: Trial["inputInvoke"]) => void
}) => {
  const menu = createPopoverController()
  const picked = () => props.trial.inputInvoke
  const offered = () => props.entries.filter((e) => !picked().some((p) => p.resourceId === e.resourceId))
  const invoke = (id: string) => {
    const entry = offered().find((e) => e.resourceId === id)
    if (!entry) return
    props.onInvoke([...picked(), { resourceId: entry.resourceId, title: entry.title, source: entry.origin }])
    menu.close()
  }
  return (
    <div class="pt-group flex flex-col gap-2">
      <label class="font-semibold text-ink-2 select-none" for="pt-trial">
        {t("promptTree.trial")}
      </label>
      <div class="pt-trial">
        <textarea
          id="pt-trial"
          ref={autosize(() => props.trial.inputText)}
          rows="2"
          enterkeyhint="enter"
          value={props.trial.inputText}
          onInput={(e) => props.onType({ inputText: e.currentTarget.value })}
        />
        <div class="pt-trial-note">
          <label for="pt-trial-note">{t("composer.noteTag")}</label>
          <textarea
            id="pt-trial-note"
            ref={autosize(() => props.trial.inputNote)}
            rows="1"
            enterkeyhint="enter"
            value={props.trial.inputNote}
            onInput={(e) => props.onType({ inputNote: e.currentTarget.value })}
          />
        </div>
        <Show when={props.entries.length > 0 || picked().length > 0}>
          <div class="pt-trial-entries">
            <For each={picked()} keyed={(p) => p.resourceId}>
              {(p) => (
                <button
                  type="button"
                  class="chip"
                  aria-label={t("composer.removeInvocation", { title: titleOf(p()) })}
                  onClick={() => props.onInvoke(picked().filter((x) => x.resourceId !== p().resourceId))}
                >
                  <span>{titleOf(p())}</span>
                  <Close aria-hidden="true" />
                </button>
              )}
            </For>
            <Popover controller={menu}>
              <PopoverTrigger class="pt-invoke" disabled={offered().length === 0}>
                <Plus aria-hidden="true" />
                {t("promptTree.invoke")}
              </PopoverTrigger>
              <PopoverContent
                class="snippets pt-invoke-menu"
                aria-label={t("promptTree.invoke")}
                side="bottom"
                align="start"
                sideOffset={6}
                collisionPadding={12}
              >
                <Command class="invocation-menu" filter="contains" onAction={invoke}>
                  <CommandInput
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    enterkeyhint="search"
                    aria-label={t("writing.searchEntriesLabel")}
                    placeholder={t("writing.searchEntries")}
                  />
                  <CommandEmpty class="dim">{t("composer.noMatches")}</CommandEmpty>
                  <CommandList class="list">
                    <For each={offered()} keyed={(e) => e.resourceId}>
                      {(e) => (
                        <CommandItem
                          class="item asset"
                          value={e().resourceId}
                          label={titleOf(e())}
                          keywords={e().summary ? [e().summary!] : []}
                        >
                          <span class="name">{titleOf(e())}</span>
                          <Show when={e().summary !== e().title && e().summary}>
                            <span class="hint">{e().summary}</span>
                          </Show>
                        </CommandItem>
                      )}
                    </For>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>
        </Show>
      </div>
    </div>
  )
}
