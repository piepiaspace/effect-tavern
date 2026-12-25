// A draft resolves its model locally. The drawer checks the active mode against the same protocol rules as the server.
import { capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import {
  chatSamplingDefaults,
  checkProtocolCompatibility,
  type ProtocolConflictItem,
} from "@effect-tavern/provider/src/protocol.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import {
  effectiveChatSettings,
  type ChatModelPair,
  type ChatSettings,
  type ChatSettingsPatch,
  type ChatMode as Mode,
} from "@effect-tavern/runtime/src/chat.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { hatProtocol } from "@effect-tavern/runtime/src/hat-messages.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { change, held, running } from "./chat-state.ts"
import { draftSettings, setDraftSettings } from "./chat-lines.ts"
import {
  modelOptions,
  pairKey,
  pairLabel,
  pairOf,
  hatOptions,
  staleHatOption,
  staleModelOption,
} from "./connections.ts"
import { dialogHandle, Drawer, Menu, Modal, Switch, Segment } from "./controls.tsx"
import { EFFORTS } from "./effort.ts"
import { ChatMounts } from "./external-mcp-mounts.tsx"
import { Bot, Close, Edit, Write } from "./icons.tsx"
import { hats, nameTable, packs, providers, routing } from "./library.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
import { t } from "./i18n.ts"

const entryOf = (ps: readonly Provider[], pair: ChatModelPair | null | undefined) => {
  if (!pair) return undefined
  const provider = ps.find((p) => p.id === pair.provider)
  const model = provider?.models.find((m) => m.id === pair.model)
  return provider && model ? { provider, model } : undefined
}

/** The main model and its connection's own effort and output cap: what `{}` runs on (the server's ChatInherited). */
const inheritedHere = (route: Routing, ps: readonly Provider[]): ChatInherited => {
  const pair = route.default ?? null
  const m = entryOf(ps, pair)?.model
  return {
    model: pair,
    ...(m?.effort && { effort: m.effort }),
    ...(m?.maxOutputTokens !== undefined &&
      Number.isInteger(m.maxOutputTokens) &&
      m.maxOutputTokens > 0 && {
        maxOutputTokens: m.maxOutputTokens,
      }),
  }
}

const chatConflicts = (
  settings: ChatSettings,
  inherited: ChatInherited,
  ps: readonly Provider[],
  hatList: readonly Hat[],
): ProtocolConflictItem[] => {
  const s = effectiveChatSettings(settings)
  const e = entryOf(ps, s.model ?? inherited.model)
  if (!e) return []
  const format = e.model.format ?? e.provider.defaultFormat
  const caps = capabilities({ format, ...(e.model.capabilities && { capabilities: e.model.capabilities }) })
  return checkProtocolCompatibility(
    { format, tools: caps.tools, prefill: caps.prefill, ...(e.model.effort && { effort: e.model.effort }) },
    hatProtocol(s.hat ? hatList.find((h) => h.id === s.hat) : undefined),
    s.mode === "agent" ? ["agent"] : [],
    {
      effort: s.effort,
      sampling: {
        ...(s.mode !== "agent" && chatSamplingDefaults(format, s.effort ?? e.model.effort, e.model.chatSampling)),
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

const conversationSettings = () => {
  const [saving, setSaving] = createSignal(false)
  const strip = read(tabs)
  const h = read(held)
  const going = read(running)
  const drafts = read(draftSettings)
  const tab = () => activeOf(strip())
  const settings = (): ChatSettings => (tab().chat === "draft" ? (drafts()[tab().id] ?? {}) : (h()?.settings ?? {}))
  const save = async (p: ChatSettingsPatch) => {
    const on = h()
    if (tab().chat === "draft") {
      if (!going()) setDraftSettings(tab().id, p)
    } else if (on && tab().chat === on.id) {
      setSaving(true)
      try {
        await change(on.id, { settings: p })
      } finally {
        setSaving(false)
      }
    }
  }
  const patch = (p: ChatSettingsPatch) => void save(p).catch(() => notify.error(t("chat.changeFailed")))
  const draftBusy = () => tab().chat === "draft" && going()
  const locked = () => tab().chat !== "draft" || going()
  const pickMode = (mode: Mode) => {
    if (!locked()) setDraftSettings(tab().id, { mode })
  }
  return { settings, save, patch, saving, draftBusy, locked, pickMode }
}

const Body = (props: { retry: (() => void) | undefined }) => {
  const { settings, save, patch, saving, draftBusy, locked, pickMode } = conversationSettings()
  const h = read(held)
  const packList = read(packs)
  const ps = read(providers)
  const route = read(routing)
  const names = read(nameTable)
  const hatList = read(hats)
  const inherited = createMemo((): ChatInherited => h()?.inherited ?? inheritedHere(route(), ps()))
  const followLabel = () =>
    t("chat.set.follow", {
      model: pairLabel(ps(), inherited().model ?? undefined, names().names) ?? t("settings.unset"),
    })
  const effortLabel = () => {
    const level = entryOf(ps(), settings().model ?? inherited().model)?.model.effort
    const match = EFFORTS.find(([v]) => v === level)
    return match ? t("chat.effectiveEffort", { level: t(match[1]) }) : t("chat.inheritEffort")
  }
  const stalePack = () => {
    const id = settings().pack
    return id ? { value: id, label: id, reason: "removed" as const } : undefined
  }
  const pairs = createMemo(() => modelOptions(ps(), names().names))
  const conflicts = createMemo(() => chatConflicts(settings(), inherited(), ps(), hatList()).map((c) => c.code), {
    equals: (a, b) => a.length === b.length && a.every((code, i) => code === b[i]),
  })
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
        <Show
          when={settings().mode === "agent"}
          fallback={
            <>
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
          <TextSetting
            label={t("chat.set.agentPrompt")}
            value={settings().agentPrompt ?? ""}
            save={(v) => save({ agentPrompt: v || null })}
          />
          <div class="chat-setting">
            <span>{t("chat.set.autoApply")}</span>
            <Switch
              label={t("chat.set.autoApply")}
              on={!!settings().autoApply}
              onFlip={() => patch({ autoApply: !settings().autoApply })}
            />
          </div>
          <ChatMounts mounts={settings().externalMcp} onPick={(externalMcp) => patch({ externalMcp })} />
        </Show>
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
