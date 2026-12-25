// The foot of the free chat's composer: what can be put in (a text file), who answers (the mode, until the first line
// fixes it), on which model, and, only once they are set, how hard it thinks and whether an Agent asks before it writes.
import type { ChatMode, ChatSettings, ChatSettingsPatch, EffortLevel } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import {
  Menu,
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
import { ToolbarButton } from "@ui-sdk/solid/toolbar"
import { For, Show } from "solid-js"
import { Segment } from "./controls.tsx"
import { EFFORTS } from "./effort.ts"
import { t } from "./i18n.ts"
import { Attach, Bot, Check, Close, Next, Plus, Write } from "./icons.tsx"
import { keepFocus } from "./ime.ts"
import { ModelPicker, type PopoverHandle } from "./model-picker.tsx"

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
  models: PopoverHandle
}) => {
  const agent = () => props.settings.mode === "agent"
  const effortName = () => {
    const known = EFFORTS.find(([level]) => level === props.settings.effort)
    return known && t(known[1])
  }
  return (
    <>
      <Menu presentation="auto">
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
      </Menu>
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
      <ModelPicker
        own={props.settings.model}
        main={props.inherited.model}
        busy={props.busy}
        controller={props.models}
        pick={(model) => props.patch({ model })}
      />
      <Show when={effortName()}>
        {(name) => (
          <Menu presentation="auto">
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
          </Menu>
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
