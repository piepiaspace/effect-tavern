import { PreviewScene } from "@effect-tavern/runtime/src/preview-request.ts"
import { Button } from "@ui-sdk/solid/button"
import { Textarea } from "@ui-sdk/solid/textarea"
import { Schema } from "effect"
import { createSignal, Show, For } from "solid-js"
import { Next } from "./icons.tsx"
import { Tick, Modal, dialogHandle } from "./controls.tsx"
import { t } from "./i18n.ts"

const decode = Schema.decodeUnknownSync(PreviewScene, { onExcessProperty: "error" })

export const SceneTrial = (props: {
  scene?: PreviewScene
  state?: Schema.Json
  events: readonly string[]
  onChange: (scene: PreviewScene | undefined) => void
}) => {
  const dialog = dialogHandle()
  const [text, setText] = createSignal("")
  const [invalid, setInvalid] = createSignal(false)
  const open = () => {
    setText(JSON.stringify(props.scene ?? { state: props.state, events: props.events, history: [] }, null, 2))
    setInvalid(false)
    void dialog.open()
  }
  const apply = () => {
    let scene: PreviewScene
    try {
      scene = decode(JSON.parse(text()))
    } catch {
      setInvalid(true)
      return
    }
    props.onChange(scene)
    dialog.close()
  }
  return (
    <div class="pt-group flex flex-wrap gap-1">
      <Button class="btn sm ghost pt-scene" disabled={!props.scene && props.state === undefined} onClick={open}>
        {t(props.scene ? "promptTree.editScene" : "promptTree.scene")}
      </Button>
      <Show when={props.scene}>
        <Button class="btn sm ghost pt-opening" onClick={() => props.onChange(undefined)}>
          {t("promptTree.backToOpening")}
        </Button>
      </Show>
      <Modal title={t("promptTree.scene")} controller={dialog} full>
        <div class="modal-body flex flex-col gap-2">
          <Textarea
            aria-label={t("promptTree.sceneJson")}
            class="grow w-full"
            rows={16}
            spellcheck={false}
            value={text()}
            onValueChange={(v) => {
              setText(v)
              setInvalid(false)
            }}
          />
          <Show when={invalid()}>
            <p role="alert">{t("promptTree.sceneInvalid")}</p>
          </Show>
        </div>
        <div class="modal-foot">
          <Button class="btn sm ghost" onClick={() => dialog.close()}>
            {t("common.cancel")}
          </Button>
          <Button class="btn sm primary pt-apply-scene" onClick={apply}>
            {t("promptTree.sceneApply")}
          </Button>
        </div>
      </Modal>
    </div>
  )
}

export const TrialEvents = (props: {
  events: string[]
  options: readonly string[]
  update: (patch: { events: string[] }) => void
}) => {
  const toggleEvent = (ev: string) => {
    const cur = props.events
    props.update({ events: cur.includes(ev) ? cur.filter((x) => x !== ev) : [...cur, ev] })
  }

  const [eventDraft, setEventDraft] = createSignal("")
  const [eventsOpen, setEventsOpen] = createSignal(false)
  const addCustomEvent = () => {
    const ev = eventDraft().trim()
    if (!ev) return
    if (!props.events.includes(ev)) props.update({ events: [...props.events, ev] })
    setEventDraft("")
  }

  return (
    <details class="pt-fold" open={eventsOpen()} onToggle={(e) => setEventsOpen(e.currentTarget.open)}>
      <summary>
        <Next class="pt-chev" aria-hidden="true" />
        <span>{t("promptTree.events")}</span>
        <Show when={props.events.length > 0}>
          <span class="tag">{props.events.length}</span>
        </Show>
      </summary>
      <div class="pt-events flex flex-col pt-1 px-2 pb-2 gap-1">
        <For each={props.options} keyed={false}>
          {(ev) => (
            <Tick class="pt-check sm" on={props.events.includes(ev())} onFlip={() => toggleEvent(ev())}>
              <span>{ev()}</span>
            </Tick>
          )}
        </For>
        <For each={props.events.filter((ev) => !props.options.includes(ev))} keyed={false}>
          {(ev) => (
            <Tick class="pt-check sm" on onFlip={() => toggleEvent(ev())}>
              <span>{ev()}</span>
            </Tick>
          )}
        </For>
        <input
          type="text"
          class="pt-input hairline"
          aria-label={t("promptTree.events")}
          placeholder={t("promptTree.eventPlaceholder")}
          autocapitalize="none"
          autocorrect="off"
          spellcheck="false"
          enterkeyhint="done"
          value={eventDraft()}
          onInput={(e) => setEventDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.isComposing) {
              e.preventDefault()
              addCustomEvent()
            }
          }}
        />
      </div>
    </details>
  )
}
