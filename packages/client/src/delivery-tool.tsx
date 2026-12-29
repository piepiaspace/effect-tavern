import {
  NARRATIVE_PARAM_DESCRIPTION,
  NARRATIVE_TOOL,
  NARRATIVE_TOOL_DESCRIPTION,
} from "@effect-tavern/provider/src/deliver.ts"
import { hatToolName, hatWraps, type Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { createSignal, Show } from "solid-js"
import { toolNameOk, withDeliver, withTool, withWrap } from "./connections.ts"
import { DialogFoot, dialogHandle, Modal, Segment, Switch, TextArea, TextInput, WrapMark } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Edit } from "./icons.tsx"

const DEFAULT_TOOL = {
  name: NARRATIVE_TOOL,
  description: NARRATIVE_TOOL_DESCRIPTION,
  param: NARRATIVE_PARAM_DESCRIPTION,
} as const
const TOOL_FIELDS = ["name", "description", "param"] as const

export const DeliveryToolBadge = (props: { hat: Hat; onSave: (next: Hat) => void }) => {
  const modal = dialogHandle()
  const [draft, setDraft] = createSignal<{ name: string; description: string; param: string } | null>(null)
  const patch = (k: keyof typeof DEFAULT_TOOL, v: string) => setDraft((p) => (p ? { ...p, [k]: v } : p))
  const openEditor = () => {
    const tool = props.hat.tool
    setDraft({
      name: tool?.name || NARRATIVE_TOOL,
      description: tool?.description || NARRATIVE_TOOL_DESCRIPTION,
      param: tool?.param || NARRATIVE_PARAM_DESCRIPTION,
    })
    void modal.open()
  }
  const nameOk = () => !draft() || toolNameOk(draft()!.name)
  const hasCustom = () => {
    const d = draft()
    return !d ? Boolean(props.hat.tool) : TOOL_FIELDS.some((k) => d[k].trim() && d[k].trim() !== DEFAULT_TOOL[k])
  }
  const save = () => {
    const d = draft()
    if (!d || !toolNameOk(d.name)) return
    props.onSave(TOOL_FIELDS.reduce((h, k) => withTool(h, k, d[k].trim() === DEFAULT_TOOL[k] ? "" : d[k]), props.hat))
    modal.close()
  }
  const area = (field: "description" | "param", label: string, value: string) => (
    <div class="mfield">
      <label for={`hat-tool-${field}`}>{label}</label>
      <TextArea
        id={`hat-tool-${field}`}
        class="min-h-18 resize-y"
        rows="2"
        value={value}
        onInput={(e) => patch(field, e.currentTarget.value)}
      />
    </div>
  )
  const label = () => hatToolName(props.hat) ?? NARRATIVE_TOOL
  return (
    <>
      <button
        type="button"
        class="hat-tool-badge"
        aria-label={`${t("settings.hatToolDef")}: ${label()}`}
        onClick={openEditor}
      >
        <code>{label()}</code>
        <Edit aria-hidden="true" />
      </button>
      <Modal title={t("settings.hatToolDef")} controller={modal} onClose={() => setDraft(null)}>
        <Show when={draft()}>
          {(d) => (
            <>
              <div class="modal-body scroller gap-3 py-2">
                <div class="mfield">
                  <label for="hat-tool-name">{t("settings.toolName")}</label>
                  <TextInput
                    id="hat-tool-name"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    enterkeyhint="next"
                    aria-invalid={nameOk() ? undefined : "true"}
                    value={d().name}
                    onInput={(e) => patch("name", e.currentTarget.value)}
                  />
                  <Show when={!nameOk()}>
                    <span class="text-warn text-caption" role="alert">
                      {t("settings.hatToolNameBad")}
                    </span>
                  </Show>
                </div>
                {area("description", t("settings.hatToolDescription"), d().description)}
                {area("param", t("settings.hatToolParam"), d().param)}
              </div>
              <DialogFoot
                onCancel={() => modal.close()}
                start={
                  <Show when={hasCustom()}>
                    <button type="button" class="btn ghost" onClick={() => setDraft({ ...DEFAULT_TOOL })}>
                      {t("packs.restoreDefault")}
                    </button>
                  </Show>
                }
              >
                <button type="button" class="btn primary" disabled={!nameOk()} onClick={save}>
                  {t("common.save")}
                </button>
              </DialogFoot>
            </>
          )}
        </Show>
      </Modal>
    </>
  )
}

/** Under tool delivery: the wrap (#220), then the delivery tool (#221) as the model receives it, a writable capsule
 *  like the messages below, folded under its name. Every field shows the wording in force as
 *  text to edit, the default included; text equal to that default, or none, is stored blank (the default follows).
 *  Fields stage as typed and write on change (or by the page's `commitPending` before a tap elsewhere: touch WebKit
 *  fires no change then); a name no vendor accepts is shown with why and never staged. */
export const DeliveryTool = (props: { hat: Hat; onSave: (next: Hat) => void }) => {
  const wraps = () => hatWraps(props.hat)
  return (
    <div class="flex flex-col">
      <div class="hat-tool-choice flex items-center justify-between gap-3 py-2 min-h-12">
        <h3 class="text-body font-semibold">{t("settings.hatToolChoice")}</h3>
        <Segment
          small
          label={t("settings.hatToolChoice")}
          value={props.hat.toolChoice ?? "auto"}
          options={[
            { value: "auto", label: t("settings.hatToolAuto") },
            { value: "force", label: t("settings.hatToolForce") },
          ]}
          onPick={(v) => props.onSave(withDeliver(props.hat, v))}
        />
      </div>
      <div class="hat-wrap flex items-center justify-between gap-3 py-3">
        <div class="flex flex-col gap-0.5 min-w-0">
          <div class="flex items-center gap-2">
            <h3 class="text-body font-semibold">{t("settings.hatWrap")}</h3>
            <Show when={wraps()}>
              <WrapMark />
            </Show>
          </div>
          <p class="m-0 text-ink-3 text-caption leading-tight">{t("settings.hatWrapExplain")}</p>
        </div>
        <Switch on={wraps()} label={t("settings.hatWrap")} onFlip={() => props.onSave(withWrap(props.hat, !wraps()))} />
      </div>
    </div>
  )
}
