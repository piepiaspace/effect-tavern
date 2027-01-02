// Shared add-provider and add-model modal primitives for LLM & Decision providers.
import type { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { JSX } from "@solidjs/web"
import { createEffect, createSignal, onSettled, Show } from "solid-js"
import { DialogFoot, dialogHandle, Modal, newId, type Opener, SecretInput, TextInput } from "./controls.tsx"
import { t, type Words, words } from "./i18n.ts"
import { errorText } from "./response.ts"
import { addSecret, deleteSecret } from "./wire.ts"

export const ERR_CLS = "pl-0.5 font-mono text-caption text-danger wrap-anywhere overflow-hidden"
export const ErrLine = (p: { text?: string }) => (
  <Show when={p.text}>
    {(m) => (
      <div class={ERR_CLS} role="alert">
        {m()}
      </div>
    )}
  </Show>
)

const ProviderIdentityFields = (props: {
  name: string
  namePlaceholder: string
  onName: (name: string) => void
  keyValue: string
  onKey: (key: string) => void
}) => (
  <div class="grid grid-cols-2 gap-3">
    <label class="field-group">
      <span class="label">
        {t("providers.name")} <span class="text-danger">*</span>
      </span>
      <TextInput
        required
        placeholder={props.namePlaceholder}
        value={props.name}
        onInput={(e) => props.onName(e.currentTarget.value)}
      />
    </label>
    <label class="field-group">
      <span class="label">{t("providers.apiKey")}</span>
      <SecretInput
        class="field mono"
        placeholder={t("providers.enterKey")}
        value={props.keyValue}
        onInput={(e) => props.onKey(e.currentTarget.value)}
      />
    </label>
  </div>
)

export const AddProviderModal = (props: {
  title: string
  bodyClass?: string
  opener: Opener<undefined>
  onOpen: () => void
  draft?: unknown
  name: string
  namePlaceholder: string
  onName: (name: string) => void
  keyValue: string
  onKey: (key: string) => void
  onCreate: (id: ProviderId, secretId: SecretId | undefined) => Promise<void>
  onAfterCreate?: (id: ProviderId) => Promise<void>
  onAdded: (id: ProviderId) => void
  children: JSX.Element
}) => {
  const el = dialogHandle()
  const [submitting, setSubmitting] = createSignal(false)
  const [error, setError] = createSignal<Words | null>(null)
  createEffect(
    () => props.draft,
    (value, prev) => {
      if (prev !== undefined && value !== prev) setError(null)
    },
  )
  onSettled(() => {
    const reset = props.onOpen
    props.opener(() => (reset(), setError(null), void el.open()))
  })
  const submit = async (e: SubmitEvent) => {
    e.preventDefault()
    if (submitting()) return
    setSubmitting(true)
    setError(null)
    let createdSecretId: SecretId | undefined
    let providerSaved = false
    try {
      const id = newId("provider")
      const s = props.keyValue.trim()
        ? await addSecret({ name: props.name.trim(), type: "api_key", value: props.keyValue.trim() })
        : undefined
      createdSecretId = s?.id
      await props.onCreate(id, s?.id)
      providerSaved = true
      await props.onAfterCreate?.(id)
      el.close()
      props.onAdded(id)
    } catch (err) {
      if (createdSecretId && !providerSaved) await deleteSecret(createdSecretId).catch(() => undefined)
      setError(words(() => errorText(err)))
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal title={props.title} controller={el}>
      <form onSubmit={(e) => void submit(e)}>
        <div class={["modal-body", "scroller", props.bodyClass]}>
          <ProviderIdentityFields
            name={props.name}
            namePlaceholder={props.namePlaceholder}
            onName={props.onName}
            keyValue={props.keyValue}
            onKey={props.onKey}
          />
          {props.children}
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

export const AddModelModal = (props: {
  opener: Opener<undefined>
  label: string
  placeholder: string
  code?: boolean
  onAdd: (modelId: ModelId) => void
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
          const trimmed = value().trim()
          if (trimmed)
            // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
            props.onAdd(trimmed as ModelId)
          el.close()
        }}
      >
        <div class="modal-body scroller">
          <label class="field-group">
            <span class="label">
              {props.label} <span class="text-danger">*</span>
            </span>
            <TextInput
              autocomplete={props.code ? "off" : undefined}
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              class={props.code ? "mono" : undefined}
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
