import { EFFORTS } from "./effort.ts"
// A new conversation keeps its choices on the tab. Later changes apply to the next turn or retry.
import type {
  ChatScopePreset,
  ChatSettings,
  ChatSettingsPatch,
  ChatToolGroup,
} from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { createMemo, createSignal, For, Show } from "solid-js"
import { Radio, RadioGroup } from "@ui-sdk/solid/radio"
import { read } from "./bridge.ts"
import { entryOf, chatConflicts, inheritedHere, offeredGroups } from "./chat-settings-view.ts"
import { change, draftSettings, held, setDraftSettings } from "./chat-state.ts"
import { modelOptions, pairKey, pairLabel, pairOf, hatOptions } from "./connections.ts"
import { dialogHandle, Drawer, Menu, Modal, Switch } from "./controls.tsx"
import { Close, Edit, Eye, Write, Key } from "./icons.tsx"
import { hats, nameTable, providers, routing } from "./library.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
import { t } from "./i18n.ts"

const TextSetting = (props: {
  label: string
  value: string
  lines?: boolean
  save: (value: string) => Promise<void>
}) => {
  const editor = dialogHandle()
  const [text, setText] = createSignal("")
  const [saving, setSaving] = createSignal(false)
  const commit = async () => {
    if (saving()) return
    setSaving(true)
    try {
      if (text() !== props.value) await props.save(text())
      editor.close()
    } catch {
      notify.error(t("chat.changeFailed"))
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <button
        type="button"
        class="tile chat-edit-setting"
        aria-label={props.label}
        onClick={() => {
          setText(props.value)
          void editor.open()
        }}
      >
        <span>{props.label}</span>
        <span class="chat-preview">
          {props.lines ? props.value : props.value && t("common.chars", { n: props.value.length })}
        </span>
        <Edit aria-hidden="true" />
        <Show when={!props.lines && props.value}>
          <span class="chat-excerpt">{props.value}</span>
        </Show>
      </button>
      <Modal full={!props.lines} title={props.label} controller={editor}>
        <Show when={props.lines}>
          <span class="px-4 text-caption text-ink-3">{t("chat.set.perLine")}</span>
        </Show>
        <textarea
          class="well-full"
          rows={5}
          aria-label={props.label}
          value={text()}
          disabled={saving()}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing) {
              e.preventDefault()
              void commit()
            }
          }}
        />
        <div class="modal-foot">
          <button type="button" class="btn sm ghost" disabled={!text() || saving()} onClick={() => setText("")}>
            {t("chat.clearText")}
          </button>
          <span class="spacer" />
          <button type="button" class="btn sm ghost" onClick={() => editor.close()}>
            {t("common.cancel")}
          </button>
          <button type="button" class="btn sm primary" disabled={saving()} onClick={commit}>
            {t("common.done")}
          </button>
        </div>
      </Modal>
    </>
  )
}

const Body = (props: { retry: (() => void) | undefined }) => {
  const [saving, setSaving] = createSignal(false)
  const strip = read(tabs)
  const h = read(held)
  const drafts = read(draftSettings)
  const ps = read(providers)
  const route = read(routing)
  const names = read(nameTable)
  const hatList = read(hats)
  const tab = () => activeOf(strip())
  const settings = (): ChatSettings => (tab().chat === "draft" ? (drafts()[tab().id] ?? {}) : (h()?.settings ?? {}))
  const inherited = createMemo((): ChatInherited => h()?.inherited ?? inheritedHere(route(), ps()))
  const save = async (p: ChatSettingsPatch) => {
    const on = h()
    if (tab().chat === "draft") setDraftSettings(tab().id, p)
    else if (on && tab().chat === on.id) {
      setSaving(true)
      try {
        await change(on.id, { settings: p })
      } finally {
        setSaving(false)
      }
    }
  }
  const patch = (p: ChatSettingsPatch) => void save(p).catch(() => notify.error(t("chat.changeFailed")))
  const followLabel = () =>
    t("chat.set.follow", {
      model: pairLabel(ps(), inherited().model ?? undefined, names().names) ?? t("settings.unset"),
    })
  const effortLabel = () => {
    const level = entryOf(ps(), settings().model ?? inherited().model)?.model.effort
    const match = EFFORTS.find(([v]) => v === level)
    return match ? t("chat.effectiveEffort", { level: t(match[1]) }) : t("chat.inheritEffort")
  }
  const pairs = createMemo(() => modelOptions(ps(), names().names))
  const granted = createMemo(() => h()?.grant !== undefined)
  const groups = createMemo(() => offeredGroups(granted()))
  const conflicts = createMemo(() => chatConflicts(settings(), inherited(), ps(), hatList(), granted()))
  const scope = () => settings().scope ?? "readonly"
  const tools = () => settings().enabledToolGroups ?? []
  const flipGroup = (g: ChatToolGroup) =>
    patch({ enabledToolGroups: tools().includes(g) ? tools().filter((x) => x !== g) : [...tools(), g] })
  return (
    <>
      <div inert={saving()} class="drawer-body scroller chat-settings-body">
        <Show when={conflicts().length}>
          <ul class="chat-conflicts" role="alert">
            <For each={conflicts()}>{(c) => <li>{t(`chat.conflict.${c.code}`)}</li>}</For>
          </ul>
        </Show>
        <div class="chat-setting">
          <span>{t("chat.set.model")}</span>
          <Menu
            small
            label={t("chat.set.model")}
            value={settings().model ? pairKey(settings().model!) : ""}
            options={[{ value: "", label: followLabel() }, ...pairs()]}
            onPick={(v) => patch({ model: v ? pairOf(v) : null })}
          />
        </div>
        <div class="chat-setting">
          <span>{t("chat.set.effort")}</span>
          <Menu
            small
            label={t("chat.set.effort")}
            value={settings().effort ?? ""}
            options={[
              { value: "", label: effortLabel() },
              ...EFFORTS.map(([value, key]) => ({ value, label: t(key) })),
            ]}
            onPick={(v) => patch({ effort: v || null })}
          />
        </div>
        <div class="chat-setting">
          <span>{t("chat.set.hat")}</span>
          <Menu
            small
            label={t("chat.set.hat")}
            value={settings().hat ?? ""}
            options={[{ value: "", label: t("chat.set.noHat") }, ...hatOptions(hatList())]}
            onPick={(v) => patch({ hat: v || null })}
          />
        </div>
        <TextSetting
          label={t("chat.set.system")}
          value={settings().systemPrompt ?? ""}
          save={(v) => save({ systemPrompt: v || null })}
        />
        <TextSetting
          label={t("chat.set.stop")}
          lines
          value={settings().sampling?.stopSequences?.join("\n") ?? ""}
          save={(v) => save({ sampling: { ...settings().sampling, stopSequences: v.split("\n").filter(Boolean) } })}
        />
        <h4>{t("chat.toolAccess")}</h4>
        <RadioGroup<ChatScopePreset>
          class="chat-access"
          aria-label={t("chat.set.scope")}
          value={scope()}
          loop={false}
          onValueChange={(v) => patch({ scope: v === "readonly" ? null : v })}
        >
          <Radio value="readonly">
            <span>
              <Eye aria-hidden="true" />
            </span>
            {t("chat.scope.readonly")}
          </Radio>
          <Radio value="workspace">
            <span>
              <Write aria-hidden="true" />
            </span>
            {t("chat.createAccess")}
          </Radio>
          <Radio value="admin">
            <span>
              <Key aria-hidden="true" />
            </span>
            {t("chat.scope.admin")}
          </Radio>
        </RadioGroup>
        <p class="chat-access-note" aria-live="polite">
          {t(`chat.access.${scope()}`)}
        </p>
        <h4>{t("chat.set.tools")}</h4>
        <div class="chat-groups">
          <For each={groups()}>
            {(g) => (
              <div class="chat-setting">
                <span>{t(`chat.group.${g}`)}</span>
                <Switch label={t(`chat.group.${g}`)} on={tools().includes(g)} onFlip={() => flipGroup(g)} />
              </div>
            )}
          </For>
        </div>
      </div>
      <Show when={props.retry}>
        <div class="drawer-foot">
          <button
            type="button"
            class="btn sm primary"
            disabled={saving() || !!conflicts().length}
            onClick={() => props.retry?.()}
          >
            {t("chat.retryCompare")}
          </button>
        </div>
      </Show>
    </>
  )
}

export const ChatRunSettings = (props: { open: boolean; retry: (() => void) | undefined; onClose: () => void }) => (
  <Drawer open={props.open} label={t("chat.runSettings")} onClose={props.onClose}>
    <div class="drawer-head">
      <h3>{t("chat.runSettings")}</h3>
      <span class="spacer" />
      <button type="button" class="icon sm" aria-label={t("common.close")} onClick={() => props.onClose()}>
        <Close />
      </button>
    </div>
    <Body retry={props.retry} />
  </Drawer>
)
