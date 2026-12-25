// A card's state on the workshop's outputs tab: every field listed, its two texts edited, its structure handed over.
import type { StateSpec } from "@effect-tavern/runtime/src/state.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Textarea } from "@ui-sdk/solid/textarea"
import { For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { Modal } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import { PackSection, ROW_CLS, usePackEditor } from "./pack-workbench.tsx"
import { type StateField, type StateKind, takesPrompt, wordedState } from "./state-fields.ts"

const KIND_LABEL: Record<StateKind, Key> = {
  enum: "workshop.stateKindEnum",
  boolean: "workshop.stateKindBoolean",
  number: "workshop.stateKindNumber",
  string: "workshop.stateKindString",
  array: "workshop.stateKindArray",
  map: "workshop.stateKindMap",
  object: "workshop.stateKindObject",
  mixed: "workshop.stateKindMixed",
}
const COMPACT = 12

const boundsOf = ({ min, max }: StateField) =>
  min !== undefined && max !== undefined
    ? ` ${min}–${max}`
    : min !== undefined
      ? ` ≥ ${min}`
      : max !== undefined
        ? ` ≤ ${max}`
        : ""
const shapeOf = (field: StateField) => (field.kind ? t(KIND_LABEL[field.kind]) + boundsOf(field) : "")
const initialOf = ({ initial }: StateField) => {
  if (initial === undefined || initial === "" || String(initial).length > COMPACT) return ""
  const value = typeof initial === "boolean" ? t(initial ? "workshop.stateYes" : "workshop.stateNo") : String(initial)
  return t("workshop.stateInitial", { value })
}
const factsOf = (field: StateField) =>
  [shapeOf(field), initialOf(field), field.logic ? t("workshop.stateLogic") : ""].filter(Boolean)

/** Its name with its path after it, as the row shows them: two fields may share a name, never a path. */
const spokenName = ({ name, path }: StateField) => (name === path ? path : `${name} ${path}`)

export const stateHandOverLine = (card: string, id: string, field?: StateField) =>
  field
    ? t("workshop.stateHandOverField", { card, id, field: spokenName(field) })
    : t("workshop.stateHandOverLine", { card, id })

interface Draft {
  field: StateField
  label: string
  prompt: string
}

export const StateSection = (props: {
  fields: readonly StateField[]
  record: string
  onState: (edit: (state: StateSpec) => StateSpec) => void
  onHandOver: (field?: StateField) => void
}) => {
  const { editing, setEditing, open, onClose, dlg } = usePackEditor<Draft>(() => props.record)
  const write = ({ field, label, prompt }: Draft) => {
    props.onState((state) => wordedState(state, field, { label, prompt }))
    dlg.close()
  }

  return (
    <>
      <PackSection
        count={props.fields.length}
        head={t("workshop.stateSection")}
        action={
          <Button class="btn sm ghost ml-auto" onClick={() => props.onHandOver()}>
            {t("workshop.stateHandOver")}
          </Button>
        }
      >
        <For each={props.fields} keyed={(field) => field.id}>
          {(field) => (
            <Button
              class="polish-row"
              aria-label={t("workshop.editState", { name: spokenName(field()) })}
              data-pack-item={`state:${field().id}`}
              onClick={() => open({ field: field(), label: field().label ?? "", prompt: field().prompt ?? "" })}
            >
              <span class={ROW_CLS.primary}>
                {field().name}
                <Show when={field().name !== field().path}>
                  <span class="ms-2 text-caption font-normal text-ink-3">{field().path}</span>
                </Show>
              </span>
              <span class={ROW_CLS.note}>{field().prompt ?? ""}</span>
              <span class={ROW_CLS.meta}>
                <For each={factsOf(field())}>{(fact) => <span class={ROW_CLS.tag}>{fact}</span>}</For>
              </span>
            </Button>
          )}
        </For>
      </PackSection>

      <Modal
        title={editing() ? t("packs.editTheater", { name: editing()!.field.name }) : t("workshop.stateSection")}
        controller={dlg}
        onClose={onClose}
      >
        <Show when={editing()}>
          {(d) => (
            <form
              class="polish-modal-form contents"
              novalidate
              onSubmit={(e) => {
                e.preventDefault()
                write(d())
              }}
            >
              <div class="modal-body">
                <div class="mfield">
                  <span>{t("workshop.stateField")}</span>
                  <div class="flex min-w-0 flex-wrap gap-1">
                    <For
                      each={[
                        d().field.path,
                        ...factsOf(d().field),
                        ...(d().field.hidden ? [t("workshop.stateHidden")] : []),
                      ]}
                    >
                      {(fact) => <span class="tag">{fact}</span>}
                    </For>
                  </div>
                  <Show when={d().field.options?.length}>
                    <p class="m-0 text-footnote text-ink-3">{d().field.options!.join(" / ")}</p>
                  </Show>
                </div>
                <div class="mfield">
                  <label for="state-label">{t("workshop.stateLabel")}</label>
                  <Input
                    id="state-label"
                    class="field"
                    type="text"
                    enterkeyhint="done"
                    value={d().label}
                    onValueChange={(label) => setEditing({ ...d(), label })}
                  />
                </div>
                <Show when={takesPrompt(d().field)}>
                  <div class="mfield">
                    <label for="state-prompt">{t("workshop.statePrompt")}</label>
                    <div class="field-well polish-judge-well">
                      <Textarea
                        id="state-prompt"
                        rows={6}
                        value={d().prompt}
                        ref={(el) => autosize(() => d().prompt)(el)}
                        onValueChange={(prompt) => setEditing({ ...d(), prompt })}
                      />
                    </div>
                  </div>
                </Show>
              </div>
              <div class="modal-foot">
                <Button
                  class="btn sm ghost"
                  onClick={() => {
                    const draft = d()
                    write(draft)
                    props.onHandOver(draft.field)
                  }}
                >
                  {t("workshop.stateHandOver")}
                </Button>
                <span class="spacer" />
                <Button class="btn sm ghost" onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" class="btn sm primary">
                  {t("common.save")}
                </Button>
              </div>
            </form>
          )}
        </Show>
      </Modal>
    </>
  )
}
