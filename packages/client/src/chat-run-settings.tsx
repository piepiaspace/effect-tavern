// A draft resolves its model locally. The drawer checks the active mode against the same protocol rules as the server.
import { capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import {
  chatSamplingDefaults,
  checkProtocolCompatibility,
  type ProtocolConflictItem,
} from "@effect-tavern/provider/src/protocol.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { effectiveChatSettings, type ChatSettings, type ChatMode as Mode } from "@effect-tavern/runtime/src/chat.ts"
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { hatProtocol } from "@effect-tavern/runtime/src/hat-messages.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { AUTHOR } from "./agents.ts"
import { effortHere, entryOf } from "./chat-connection.ts"
import { chatSettings } from "./chat-settings.ts"
import {
  hatOptions,
  modelOptions,
  pairKey,
  pairLabel,
  pairOf,
  staleHatOption,
  staleModelOption,
} from "./connections.ts"
import { DialogFoot, dialogHandle, Drawer, Menu, Modal, Segment, TextArea } from "./controls.tsx"
import { EFFORTS } from "./effort.ts"
import { Bot, Close, Edit, Write } from "./icons.tsx"
import { agents, hats, nameTable, packs, providers } from "./library.ts"
import { openSettings } from "./settings-navigation.ts"
import { notify } from "./toast.ts"
import { t } from "./i18n.ts"

const chatConflicts = (
  settings: ChatSettings,
  inherited: ChatInherited,
  ps: readonly Provider[],
  hatList: readonly Hat[],
  roles: readonly ResolvedAgent[],
): ProtocolConflictItem[] => {
  const s = effectiveChatSettings(settings)
  const e = entryOf(ps, s.model ?? inherited.model)
  if (!e) return []
  const format = e.model.format ?? e.provider.defaultFormat
  const effort = effortHere(s, roles, e.model)
  const caps = capabilities({ format, ...(e.model.capabilities && { capabilities: e.model.capabilities }) })
  return checkProtocolCompatibility(
    { format, tools: caps.tools, prefill: caps.prefill, ...(effort && { effort }) },
    hatProtocol(s.hat ? hatList.find((h) => h.id === s.hat) : undefined),
    s.mode === "agent" ? ["agent"] : [],
    {
      effort: s.effort,
      sampling: {
        ...(s.mode !== "agent" && chatSamplingDefaults(format, s.effort ?? effort, e.model.chatSampling)),
        ...s.sampling,
      },
    },
  )
}

const ModePicker = (props: { mode: Mode | undefined; locked: boolean; pick: (mode: Mode) => void }) => {
  const active = (): Mode => props.mode ?? "playground"
  return (
    <div class="chat-mode">
      <Segment<Mode>
        full
        label={t("chat.mode.label")}
        value={active()}
        options={[
          {
            value: "playground",
            label: t("chat.mode.playground"),
            icon: Write,
            tip: t("chat.mode.playground"),
            disabled: props.locked && active() !== "playground",
          },
          {
            value: "agent",
            label: t("chat.mode.agent"),
            icon: Bot,
            tip: t("chat.mode.agent"),
            disabled: props.locked && active() !== "agent",
          },
        ]}
        onPick={(mode) => {
          if (!props.locked) props.pick(mode)
        }}
      />
    </div>
  )
}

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
        <TextArea
          bare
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
        <DialogFoot
          held={saving()}
          onCancel={() => editor.close()}
          start={
            <button type="button" class="btn ghost" disabled={!text() || saving()} onClick={() => setText("")}>
              {t("chat.clearText")}
            </button>
          }
        >
          <button type="button" class="btn primary" disabled={saving()} onClick={commit}>
            {t("common.done")}
          </button>
        </DialogFoot>
      </Modal>
    </>
  )
}

const Body = (props: { retry: (() => void) | undefined }) => {
  const { settings, inherited, save, patch, saving, draftBusy, locked, pickMode } = chatSettings()
  const packList = read(packs)
  const ps = read(providers)
  const names = read(nameTable)
  const hatList = read(hats)
  const roles = read(agents)
  const agent = () => settings().mode === "agent"
  /** Agent may run on the author's own model for its chat; Playground has only the one picked here. */
  const authors = () => {
    const model = pairLabel(ps(), inherited().model ?? undefined, names().names) ?? t("settings.unset")
    return agent() ? [{ value: "", label: t("chat.authorModel", { model }) }] : []
  }
  const effortLabel = () => {
    const level = effortHere(settings(), roles(), entryOf(ps(), settings().model ?? inherited().model)?.model)
    const match = EFFORTS.find(([v]) => v === level)
    return match ? t("chat.effectiveEffort", { level: t(match[1]) }) : t("chat.inheritEffort")
  }
  const stalePack = () => {
    const id = settings().pack
    return id ? { value: id, label: id, reason: "removed" as const } : undefined
  }
  const pairs = createMemo(() => modelOptions(ps(), names().names))
  const conflicts = createMemo(
    () => chatConflicts(settings(), inherited(), ps(), hatList(), roles()).map((c) => c.code),
    {
      equals: (a, b) => a.length === b.length && a.every((code, i) => code === b[i]),
    },
  )
  const [windowDraft, setWindowDraft] = createSignal<{
    readonly value: number | null
    readonly from: number | null
  } | null>(null)
  const windowCeiling = () => settings().window?.ceiling ?? null
  const windowShown = () => {
    const draft = windowDraft()
    return draft ? draft.value : windowCeiling()
  }
  const changeWindow = (value: number | null) =>
    setWindowDraft((now) => {
      const from = now ? now.from : windowCeiling()
      return value === from ? null : { value, from }
    })
  const commitWindow = (ceiling: number | null) => {
    setWindowDraft(null)
    if (ceiling === windowCeiling()) return
    patch({ window: ceiling === null ? null : { ceiling } })
  }
  return (
    <>
      <div inert={saving() || draftBusy()} class="drawer-body scroller chat-settings-body">
        <ModePicker mode={settings().mode} locked={locked()} pick={pickMode} />
        <Show when={conflicts().length}>
          <ul class="chat-conflicts" role="alert">
            <For each={conflicts()}>{(c) => <li>{t(`chat.conflict.${c}`)}</li>}</For>
          </ul>
        </Show>
        <div class="chat-setting">
          <span>{t("chat.set.model")}</span>
          <Menu
            small
            label={t("chat.set.model")}
            stale={staleModelOption(ps(), settings().model ?? undefined, names().names)}
            placeholder={t("settings.unset")}
            value={settings().model ? pairKey(settings().model!) : agent() ? "" : undefined}
            options={[...authors(), ...pairs()]}
            onPick={(v) => patch({ model: v ? pairOf(v) : null })}
          />
        </div>
        <div class="chat-setting">
          <span>{t("chat.set.window")}</span>
          <NumberInput
            class="budget-box"
            min={1}
            step={1}
            smallStep={1}
            format={{ useGrouping: false, maximumFractionDigits: 0 }}
            value={windowShown()}
            onValueChange={changeWindow}
            onValueCommit={commitWindow}
          >
            <NumberInputGroup class="input-box">
              <NumberInputControl
                aria-label={t("chat.set.window")}
                placeholder={t("budget.unlimited")}
                enterkeyhint="done"
                class="tabular-nums"
              />
            </NumberInputGroup>
          </NumberInput>
        </div>
        <Show
          when={agent()}
          fallback={
            <>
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
                  stale={staleHatOption(hatList(), settings().hat)}
                  options={[{ value: "", label: t("chat.set.none") }, ...hatOptions(hatList())]}
                  onPick={(v) => patch({ hat: v || null })}
                />
              </div>
              <div class="chat-setting">
                <span>{t("chat.set.pack")}</span>
                <Menu
                  small
                  label={t("chat.set.pack")}
                  value={settings().pack ?? ""}
                  stale={stalePack()}
                  options={[
                    { value: "", label: t("chat.set.none") },
                    ...packList().map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  onPick={(v) => patch({ pack: v || null })}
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
                save={(v) =>
                  save({ sampling: { ...settings().sampling, stopSequences: v.split("\n").filter(Boolean) } })
                }
              />
            </>
          }
        >
          <button type="button" class="tile chat-edit-setting" onClick={() => openSettings("agents", AUTHOR, "chat")}>
            <span>{t("agents.author")}</span>
          </button>
        </Show>
      </div>
      <Show when={props.retry}>
        <div class="drawer-foot">
          <button
            type="button"
            class="btn primary"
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
