// The foot of the free chat's composer: what can be put in (a text file), who answers (the mode, until the first line
// fixes it), on which model, and, only once they are set, how hard it thinks and whether an Agent asks before it writes.
import type {
  ChatMode,
  ChatModelPair,
  ChatSettings,
  ChatSettingsPatch,
  EffortLevel,
} from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import {
  Menu as ActionMenu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "@ui-sdk/solid/menu"
import { SelectTrigger } from "@ui-sdk/solid/select"
import { ToolbarButton } from "@ui-sdk/solid/toolbar"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { modelOptions, pairKey, pairLabel, pairOf } from "./connections.ts"
import { Segment } from "./controls.tsx"
import { EFFORTS } from "./effort.ts"
import { countText, fetchExternalMcp, shownServers, withChatMount } from "./external-mcp.ts"
import { Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Attach, Bot, Caret, Check, Close, Model, Next, Plugs, Plus, Warning, Write } from "./icons.tsx"
import { KeepTail } from "./keep-tail.tsx"
import { keepFocus } from "./ime.ts"
import { nameTable, providers } from "./library.ts"
import { Menu, type MenuController, type Option } from "./menu.tsx"

const FOLLOW = "follow"

const Ticked = () => (
  <MenuItemIndicator keepMounted class="tick" aria-hidden="true">
    <Check />
  </MenuItemIndicator>
)
/** The connection's own effort, and the five there are. */
const EffortRows = (props: { value: EffortLevel | undefined; pick: (level: EffortLevel | null) => void }) => (
  <MenuRadioGroup
    aria-label={t("chat.set.effort")}
    value={props.value ?? "inherit"}
    onValueChange={(v) => props.pick(v === "inherit" ? null : v)}
  >
    <MenuRadioItem class="item" value="inherit" closeOnSelect>
      {t("chat.inheritEffort")}
      <Ticked />
    </MenuRadioItem>
    <For each={EFFORTS}>
      {([level, key]) => (
        <MenuRadioItem class="item" value={level} closeOnSelect>
          {t(key)}
          <Ticked />
        </MenuRadioItem>
      )}
    </For>
  </MenuRadioGroup>
)

export const ChatTools = (props: {
  settings: ChatSettings
  inherited: ChatInherited
  patch: (p: ChatSettingsPatch) => void
  /** The conversation is open: its mode stands. */
  locked: boolean
  pickMode: (mode: ChatMode) => void
  busy: boolean
  upload: () => void
  models: MenuController<string>
}) => {
  const ps = read(providers)
  const names = read(nameTable)
  const servers = read(shownServers)
  const agent = () => props.settings.mode === "agent"
  const nameOf = (pair: ChatModelPair | null | undefined) =>
    pairLabel(ps(), pair ?? undefined, names().names) ?? t("settings.unset")
  const activeModel = () => props.settings.model ?? props.inherited.model
  const modelRows = createMemo<Option<string>[]>(() => [
    { value: FOLLOW, label: t("chat.set.follow", { model: nameOf(props.inherited.model) }) },
    ...modelOptions(ps(), names().names),
  ])
  const effortName = () => {
    const known = EFFORTS.find(([level]) => level === props.settings.effort)
    return known && t(known[1])
  }
  return (
    <>
      <ActionMenu
        presentation="auto"
        onOpenChange={(open) => {
          if (open && agent()) void fetchExternalMcp().catch(() => {})
        }}
      >
        <ToolbarButton
          class="icon"
          aria-label={t("composer.more")}
          data-tip=""
          render={(part) => <MenuTrigger {...part} />}
        >
          <Plus />
        </ToolbarButton>
        <MenuContent class="popup-list" side="top" align="start" sideOffset={8}>
          <MenuItem class="item" value="upload" onSelect={() => props.upload()}>
            <span class="name">
              <Attach aria-hidden="true" />
              {t("composer.upload")}
            </span>
          </MenuItem>
          <MenuSub>
            <MenuSubTrigger class="item">
              {t("chat.set.effort")}
              <Next class="chevron" aria-hidden="true" />
            </MenuSubTrigger>
            <MenuSubContent class="popup-list">
              <EffortRows value={props.settings.effort} pick={(effort) => props.patch({ effort })} />
            </MenuSubContent>
          </MenuSub>
          <Show when={agent() && servers().length}>
            <MenuSub>
              <MenuSubTrigger class="item">
                <span class="name">
                  <Plugs aria-hidden="true" />
                  {t("settings.mcp")}
                </span>
                <Next class="chevron" aria-hidden="true" />
              </MenuSubTrigger>
              <MenuSubContent class="popup-list">
                <For each={servers()} keyed={(s) => s.id}>
                  {(s) => (
                    <MenuCheckboxItem
                      class="item"
                      value={s().id}
                      checked={!!props.settings.externalMcp?.includes(s().id)}
                      onCheckedChange={() =>
                        props.patch({
                          externalMcp: withChatMount(props.settings.externalMcp, s().id, servers()),
                        })
                      }
                    >
                      <span class="name">
                        {s().name}
                        <Show when={countText(s())}>{(n) => <span class="hint tabular-nums">{n()}</span>}</Show>
                        <Show when={s().problem}>
                          {(p) => (
                            <Warning
                              class="size-[14px] shrink-0 text-warn"
                              aria-label={t(`externalMcp.problem.${p().code}`)}
                            />
                          )}
                        </Show>
                      </span>
                      <Ticked />
                    </MenuCheckboxItem>
                  )}
                </For>
              </MenuSubContent>
            </MenuSub>
          </Show>
          <Show when={agent()}>
            <MenuCheckboxItem
              class="item"
              value="autoApply"
              checked={!!props.settings.autoApply}
              onCheckedChange={(on) => props.patch({ autoApply: on })}
            >
              {t("chat.set.autoApply")}
              <Ticked />
            </MenuCheckboxItem>
          </Show>
        </MenuContent>
      </ActionMenu>
      <Show when={!props.locked}>
        <Segment<ChatMode>
          small
          label={t("chat.mode.label")}
          value={props.settings.mode ?? "playground"}
          options={[
            { value: "playground", label: t("chat.mode.playground"), icon: Write, tip: t("chat.mode.playground") },
            { value: "agent", label: t("chat.mode.agent"), icon: Bot, tip: t("chat.mode.agent") },
          ]}
          onPick={(mode) => props.pickMode(mode)}
        />
      </Show>
      <Menu
        controller={props.models}
        value={props.settings.model ? pairKey(props.settings.model) : FOLLOW}
        options={modelRows()}
        home={props.inherited.model?.provider}
        trigger={() => (
          <ToolbarButton
            class="tool-face model-key"
            aria-label={t("composer.modelIs", { model: nameOf(activeModel()) })}
            data-tip={props.busy ? t("composer.nextTurn") : undefined}
            render={(part) => <SelectTrigger {...part} />}
          >
            <Show when={activeModel()?.model} fallback={<Model aria-hidden="true" />}>
              {(id) => <Family id={id()} />}
            </Show>
            <span class="words">
              <KeepTail text={nameOf(activeModel())} />
            </span>
            <Caret class="caret" aria-hidden="true" />
          </ToolbarButton>
        )}
        onPick={(v) => props.patch({ model: v === FOLLOW ? null : pairOf(v) })}
      />
      <Show when={effortName()}>
        {(name) => (
          <ActionMenu
            presentation="auto"
            onOpenChange={(open) => {
              if (open && agent()) void fetchExternalMcp().catch(() => {})
            }}
          >
            <ToolbarButton
              class="tool-face set"
              aria-label={t("composer.effortIs", { level: name() })}
              data-tip={t("chat.set.effort")}
              render={(part) => <MenuTrigger {...part} />}
            >
              {name()}
            </ToolbarButton>
            <MenuContent class="popup-list" side="top" align="start" sideOffset={8}>
              <EffortRows value={props.settings.effort} pick={(effort) => props.patch({ effort })} />
            </MenuContent>
          </ActionMenu>
        )}
      </Show>
      <Show when={agent() && props.settings.autoApply}>
        <ToolbarButton
          class="tool-face set"
          aria-label={t("composer.autoApplyOff")}
          data-tip={t("composer.autoApplyOff")}
          onPointerDown={keepFocus}
          onClick={() => props.patch({ autoApply: false })}
        >
          {t("chat.set.autoApply")}
          <Close aria-hidden="true" />
        </ToolbarButton>
      </Show>
    </>
  )
}
