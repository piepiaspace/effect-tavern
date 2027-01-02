// The add-provider and add-model dialogs, the same for LLM and Decision providers.
import type { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { JSX } from "@solidjs/web"
import { type Accessor, createSignal, onSettled } from "solid-js"
import { DialogFoot, dialogHandle, Modal, newId, type Opener, SecretInput, TextInput } from "./controls.tsx"
import { t, type Words, words } from "./i18n.ts"
import { withNewSecret } from "./provider-key.ts"
import { CodeInput, ErrLine } from "./provider-parts.tsx"
import { errorText } from "./response.ts"

/** A new provider: its name and key are asked for here, the rest of its draft by `children`. A refused save says why
 *  in the dialog, leaves the draft as it was, and leaves no key in the vault. */
export const AddProviderModal = <D extends { name: string; key: string }>(props: {
  title: string
  opener: Opener<undefined>
  /** The draft a dialog opens on. */
  blank: D
  namePlaceholder: (draft: D) => string
  /** Saves the provider. What it throws means nothing was saved. */
  onCreate: (id: ProviderId, draft: D, secret?: SecretId) => Promise<void>
  onAdded: (id: ProviderId) => void
  children: (draft: Accessor<D>, edit: (change: (d: D) => D) => void) => JSX.Element
}) => {
  const el = dialogHandle()
  const [draft, setDraft] = createSignal<D>(() => props.blank)
  const [submitting, setSubmitting] = createSignal(false)
  const [error, setError] = createSignal<Words | null>(null)
  const edit = (change: (d: D) => D) => {
    setError(null)
    setDraft((d) => change(d))
  }
  onSettled(() => {
    const blank = props.blank
    props.opener(() => (edit(() => blank), void el.open()))
  })
  const submit = async (e: SubmitEvent) => {
    e.preventDefault()
    if (submitting()) return
    setSubmitting(true)
    setError(null)
    const d = { ...draft(), name: draft().name.trim() }
    const id = newId("provider")
    const value = d.key.trim()
    try {
      const create = (secret?: SecretId) => props.onCreate(id, d, secret)
      await (value ? withNewSecret({ name: d.name, type: "api_key", value }, create) : create())
      el.close()
      props.onAdded(id)
    } catch (err) {
      setError(words(() => errorText(err)))
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal title={props.title} controller={el}>
      <form onSubmit={(e) => void submit(e)}>
        <div class="modal-body scroller gap-3">
          <div class="grid grid-cols-2 gap-3">
            <label class="field-group">
              <span class="label">
                {t("providers.name")} <span class="text-danger">*</span>
              </span>
              <TextInput
                required
                placeholder={props.namePlaceholder(draft())}
                value={draft().name}
                onInput={(e) => edit((d) => ({ ...d, name: e.currentTarget.value }))}
              />
            </label>
            <label class="field-group">
              <span class="label">{t("providers.apiKey")}</span>
              <SecretInput
                class="field mono"
                placeholder={t("providers.enterKey")}
                value={draft().key}
                onInput={(e) => edit((d) => ({ ...d, key: e.currentTarget.value }))}
              />
            </label>
          </div>
          {props.children(draft, edit)}
          <ErrLine text={error()?.text()} />
        </div>
        <DialogFoot onCancel={() => el.close()}>
          <button type="submit" class="btn primary" disabled={submitting()}>
            {t("common.add")}
          </button>
        </DialogFoot>
      </form>
    </Modal>
  )
}

/** A model added by its id. */
export const AddModelModal = (props: {
  opener: Opener<undefined>
  label: string
  placeholder: string
  onAdd: (id: ModelId) => void
}) => {
  const el = dialogHandle()
  const [value, setValue] = createSignal("")
  onSettled(() => {
    props.opener(() => (setValue(""), void el.open()))
  })
  return (
    <Modal title={t("models.addModel")} narrow controller={el}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const id = value().trim()
          // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
          if (id) props.onAdd(id as ModelId)
          el.close()
        }}
      >
        <div class="modal-body scroller">
          <label class="field-group">
            <span class="label">
              {props.label} <span class="text-danger">*</span>
            </span>
            <CodeInput
              required
              placeholder={props.placeholder}
              value={value()}
              onInput={(e) => setValue(e.currentTarget.value)}
            />
          </label>
        </div>
        <DialogFoot onCancel={() => el.close()}>
          <button type="submit" class="btn primary">
            {t("common.add")}
          </button>
        </DialogFoot>
      </form>
    </Modal>
  )
}
