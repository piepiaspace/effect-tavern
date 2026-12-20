// A free chat's Run settings (#352): what the next turn runs with, beside the conversation on a wide stage and in a
// drawer on a narrow one. Each setting is explicit: one left alone is not sent, and says what it falls to (the main
// model and its connection's effort and output cap, ChatInherited; a sampling knob to the model's own default), with a
// key back to that. The model, its effort and output cap, the sampling, the system instructions, an optional ceiling
// on the recent transcript, a hat (none unless picked), the tool groups and the scope they run under. A conflict the
// request would meet (provider protocol.ts) shows before anything is sent. A draft keeps its settings until its first
// line opens the conversation on them; a conversation's are written at once, on the revision last read.
import type {
  ChatSampling,
  ChatSettings,
  ChatSettingsPatch,
  ChatToolGroup,
  EffortLevel,
} from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import type { JSX } from "@solidjs/web"
import { createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { chatConflicts, inheritedHere, offeredGroups } from "./chat-settings-view.ts"
import { change, draftSettings, held, setDraftSettings } from "./chat-state.ts"
import { modelOptions, pairKey, pairLabel, pairOf, hatOptions } from "./connections.ts"
import { Drawer, Menu, Segment, Tick } from "./controls.tsx"
import { Close, Restore } from "./icons.tsx"
import { hats, nameTable, providers, routing } from "./library.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
import { t } from "./i18n.ts"

const EFFORTS: readonly EffortLevel[] = ["off", "low", "medium", "high", "max"]

/** A number a setting holds or not: typed freely, kept on change; empty is unsent. */
const NumberField = (props: {
  label: string
  value: number | undefined
  /** What leaving it alone gives, said beside it. */
  falls: string
  step?: number
  min?: number
  max?: number
  onSet: (v: number | undefined) => void
}) => {
  const [typed, setTyped] = createSignal<number | null | undefined>(undefined)
  const shown = () => {
    const current = typed()
    return current === undefined ? (props.value ?? null) : current
  }
  const commit = (value: number | null) => {
    setTyped(undefined)
    if ((value ?? undefined) !== props.value) props.onSet(value ?? undefined)
  }
  return (
    <div class="chat-setting">
      <div class="lbl">
        <span>{props.label}</span>
        <Show when={props.value !== undefined} fallback={<span class="falls">{props.falls}</span>}>
          <button
            type="button"
            class="icon sm"
            aria-label={`${props.label} · ${t("chat.set.reset")}`}
            onClick={() => props.onSet(undefined)}
          >
            <Restore aria-hidden="true" />
          </button>
        </Show>
      </div>
      <NumberInput
        value={shown()}
        step={props.step ?? 1}
        min={props.min}
        max={props.max}
        format={{ useGrouping: false, maximumFractionDigits: (props.step ?? 1) < 1 ? 10 : 0 }}
        onValueChange={(v, { reason }) => (reason === "imperative" ? commit(v) : setTyped(v))}
        onValueCommit={commit}
      >
        <NumberInputGroup class="input-box sm">
          <NumberInputControl aria-label={props.label} enterkeyhint="done" class="tabular-nums" />
        </NumberInputGroup>
      </NumberInput>
    </div>
  )
}

const Row = (props: { label: string; falls?: string; children: JSX.Element }) => (
  <div class="chat-setting">
    <span class="lbl">
      <span>{props.label}</span>
      <Show when={props.falls}>{(f) => <span class="falls">{f()}</span>}</Show>
    </span>
    {props.children}
  </div>
)

const Body = (props: { onClose?: () => void }) => {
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
  const patch = (p: ChatSettingsPatch) => {
    const on = h()
    if (tab().chat === "draft") setDraftSettings(tab().id, p)
    else if (on && tab().chat === on.id)
      void change(on.id, { settings: p }).catch(() => notify.error(t("chat.changeFailed")))
  }
  const sampling = (k: keyof ChatSampling, v: ChatSampling[keyof ChatSampling]) =>
    patch({ sampling: { ...settings().sampling, [k]: v } })
  const followLabel = () =>
    t("chat.set.follow", {
      model: pairLabel(ps(), inherited().model ?? undefined, names().names) ?? t("settings.unset"),
    })
  const pairs = createMemo(() => modelOptions(ps(), names().names))
  const groups = createMemo(() => offeredGroups(h()?.grant !== undefined))
  const conflicts = createMemo(() => chatConflicts(settings(), inherited(), ps(), hatList(), h()?.grant !== undefined))
  const [system, setSystem] = createSignal<string | null>(null)
  const [stops, setStops] = createSignal<string | null>(null)
  const stopText = () => stops() ?? settings().sampling?.stopSequences?.join("\n") ?? ""
  const systemText = () => system() ?? settings().systemPrompt ?? ""
  const tools = () => settings().enabledToolGroups ?? []
  const flipGroup = (g: ChatToolGroup) =>
    patch({ enabledToolGroups: tools().includes(g) ? tools().filter((x) => x !== g) : [...tools(), g] })
  return (
    <div class="chat-settings-body">
      <header class="chat-settings-head">
        <h2>{t("chat.runSettings")}</h2>
        <Show when={props.onClose}>
          <button type="button" class="icon sm" aria-label={t("common.close")} onClick={() => props.onClose?.()}>
            <Close />
          </button>
        </Show>
      </header>
      <Show when={conflicts().length}>
        <ul class="chat-conflicts" role="alert">
          <For each={conflicts()}>{(c) => <li>{t(`chat.conflict.${c.code}`)}</li>}</For>
        </ul>
      </Show>
      <Row label={t("chat.set.model")}>
        <Menu
          small
          label={t("chat.set.model")}
          value={settings().model ? pairKey(settings().model!) : ""}
          options={[{ value: "", label: followLabel() }, ...pairs()]}
          onPick={(v) => patch({ model: v ? pairOf(v) : null })}
        />
      </Row>
      <Row label={t("chat.set.effort")}>
        <Menu
          small
          label={t("chat.set.effort")}
          value={settings().effort ?? ""}
          options={[
            { value: "", label: t("chat.set.inherits", { value: inherited().effort ?? t("chat.notSent") }) },
            ...EFFORTS.map((e) => ({ value: e, label: e })),
          ]}
          onPick={(v) => patch({ effort: v ? v : null })}
        />
      </Row>
      <NumberField
        label={t("chat.set.maxOutput")}
        value={settings().sampling?.maxOutputTokens}
        falls={t("chat.set.inherits", { value: inherited().maxOutputTokens ?? t("chat.notSent") })}
        min={1}
        onSet={(v) => sampling("maxOutputTokens", v === undefined ? undefined : Math.max(1, Math.round(v)))}
      />
      <NumberField
        label={t("chat.set.temperature")}
        value={settings().sampling?.temperature}
        falls={t("chat.set.unsent")}
        step={0.05}
        min={0}
        max={2}
        onSet={(v) => sampling("temperature", v === undefined ? undefined : Math.min(2, Math.max(0, v)))}
      />
      <NumberField
        label={t("chat.set.topP")}
        value={settings().sampling?.topP}
        falls={t("chat.set.unsent")}
        step={0.05}
        min={0}
        max={1}
        onSet={(v) => sampling("topP", v === undefined ? undefined : Math.min(1, Math.max(0, v)))}
      />
      <Row label={t("chat.set.stop")} falls={t("chat.set.perLine")}>
        <textarea
          class="chat-system"
          ref={autosize(stopText)}
          aria-label={t("chat.set.stop")}
          value={stopText()}
          onInput={(e) => setStops(e.currentTarget.value)}
          onChange={(e) => {
            const list = e.currentTarget.value.split("\n").filter(Boolean)
            setStops(null)
            sampling("stopSequences", list.length ? list : undefined)
          }}
        />
      </Row>
      <Row label={t("chat.set.system")}>
        <textarea
          class="chat-system"
          ref={autosize(systemText)}
          aria-label={t("chat.set.system")}
          value={systemText()}
          onInput={(e) => setSystem(e.currentTarget.value)}
          onChange={(e) => {
            setSystem(null)
            patch({ systemPrompt: e.currentTarget.value || null })
          }}
        />
      </Row>
      <NumberField
        label={t("chat.set.window")}
        value={settings().window?.ceiling ?? undefined}
        falls={t("chat.set.whole")}
        step={1024}
        min={1}
        onSet={(v) => patch({ window: v === undefined ? null : { ceiling: Math.max(1, Math.round(v)) } })}
      />
      <Row label={t("chat.set.hat")}>
        <Menu
          small
          label={t("chat.set.hat")}
          value={settings().hat ?? ""}
          options={[{ value: "", label: t("chat.set.noHat") }, ...hatOptions(hatList())]}
          onPick={(v) => patch({ hat: v || null })}
        />
      </Row>
      <Row label={t("chat.set.tools")}>
        <div class="chat-groups">
          <For each={groups()}>
            {(g) => (
              <Tick on={tools().includes(g)} onFlip={() => flipGroup(g)} class="tick">
                <span>{t(`chat.group.${g}`)}</span>
              </Tick>
            )}
          </For>
        </div>
      </Row>
      <Show when={tools().length}>
        <Row label={t("chat.set.scope")}>
          <Segment
            small
            full
            label={t("chat.set.scope")}
            value={settings().scope ?? "readonly"}
            options={[
              { value: "readonly", label: t("chat.scope.readonly") },
              { value: "workspace", label: t("chat.scope.workspace") },
              { value: "admin", label: t("chat.scope.admin") },
            ]}
            onPick={(v) => patch({ scope: v === "readonly" ? null : v })}
          />
        </Row>
      </Show>
    </div>
  )
}

/** The panel: in the page's side on a wide stage, a drawer on a narrow one. */
export const ChatRunSettings = (props: { open: boolean; wide: boolean; onClose: () => void }) => (
  <Show
    when={props.wide}
    fallback={
      <Drawer open={props.open} label={t("chat.runSettings")} onClose={props.onClose}>
        <Body onClose={props.onClose} />
      </Drawer>
    }
  >
    <Show when={props.open}>
      <aside class="chat-settings" aria-label={t("chat.runSettings")}>
        <Body onClose={props.onClose} />
      </aside>
    </Show>
  </Show>
)
