import { nameOk } from "@effect-tavern/runtime/src/names.ts"
import { createSignal, For, Show } from "solid-js"
import { ask, DialogFoot, dialogHandle, Field, Modal, TextInput } from "./controls.tsx"
import { t, type Words, words } from "./i18n.ts"
import { Plus } from "./icons.tsx"
import { validNameKey } from "./manuscript.ts"

const MAX_WORKSHOP_ALIASES = 3

type AliasTarget = {
  initialKey: string | null
  initialValue: string
  inNames: boolean
  lockKey: boolean
}

export const WorkshopAliases = (props: {
  keys: readonly string[]
  names: Readonly<Record<string, string>>
  onCommit: (oldKey: string | null, nextKey: string, value: string) => void
  onRemove: (key: string) => void
}) => {
  const editor = dialogHandle()
  const overflowModal = dialogHandle()
  const [target, setTarget] = createSignal<AliasTarget | null>(null)
  const [keyDraft, setKeyDraft] = createSignal("")
  const [valDraft, setValDraft] = createSignal("")
  const [formError, setFormError] = createSignal<Words | null>(null)

  const openAdd = () => {
    setTarget({ initialKey: null, initialValue: "", inNames: false, lockKey: false })
    setKeyDraft("")
    setValDraft("")
    setFormError(null)
    void editor.open()
  }

  const openEdit = (nameKey: string) => {
    const inNames = Object.hasOwn(props.names, nameKey)
    const val = props.names[nameKey] ?? ""
    setTarget({ initialKey: nameKey, initialValue: val, inNames, lockKey: !inNames })
    setKeyDraft(nameKey)
    setValDraft(val)
    setFormError(null)
    overflowModal.close()
    void editor.open()
  }

  const submit = (e: SubmitEvent) => {
    e.preventDefault()
    const current = target()
    if (!current) return
    const key = keyDraft().trim()
    const val = valDraft().trim()
    if (!validNameKey(key)) {
      setFormError(words(() => t("workshop.aliasKeyInvalid")))
      return
    }
    if (key !== current.initialKey && props.keys.includes(key)) {
      setFormError(words(() => t("workshop.aliasKeyDuplicate")))
      return
    }
    if (!val) {
      setFormError(words(() => t("workshop.aliasValueRequired")))
      return
    }
    if (!nameOk(val)) {
      setFormError(words(() => t("workshop.aliasValueInvalid")))
      return
    }
    setFormError(null)
    props.onCommit(current.initialKey, key, val)
    editor.close()
  }

  const remove = () => {
    const current = target()
    if (!current?.initialKey) return
    const key = current.initialKey
    const onRemove = props.onRemove
    ask(t("workshop.confirmDeleteAlias", { key }), () => {
      onRemove(key)
      editor.close()
    })
  }

  const visible = () => props.keys.slice(0, MAX_WORKSHOP_ALIASES)
  const overflow = () => props.keys.slice(MAX_WORKSHOP_ALIASES)
  const canAdd = () => props.keys.length < MAX_WORKSHOP_ALIASES
  const modalTitle = () => {
    const cur = target()
    return cur?.initialKey ? t("workshop.editAlias", { key: cur.initialKey }) : t("workshop.addAlias")
  }

  return (
    <section aria-labelledby="workshop-names" class="workshop-aliases">
      <div class="workshop-head flex items-center justify-between min-h-control-sm pl-0.5">
        <h2 id="workshop-names">{t("packs.names")}</h2>
        <Show when={overflow().length > 0}>
          <button
            type="button"
            class="btn xs ghost text-ink-3"
            aria-label={t("workshop.moreAliases", { n: overflow().length })}
            onClick={() => void overflowModal.open()}
          >
            +{overflow().length}
          </button>
        </Show>
      </div>
      <div class="workshop-alias-grid">
        <For each={visible()} keyed={(k) => k}>
          {(k) => {
            const val = () => (props.names[k()] ?? "").trim()
            const unfilled = () => !val()
            return (
              <button
                type="button"
                class="workshop-alias-tile"
                data-unfilled={unfilled() ? "true" : undefined}
                aria-label={t("workshop.editAlias", { key: k() })}
                onClick={() => openEdit(k())}
              >
                <span class="workshop-alias-key">{`{{${k()}}}`}</span>
                <span class={{ "workshop-alias-val": true, "text-ink-3": unfilled() }}>
                  {val() || t("workshop.aliasUnset")}
                </span>
              </button>
            )
          }}
        </For>
        <Show when={canAdd()}>
          <button
            type="button"
            class="workshop-alias-add"
            data-empty={visible().length === 0 ? "true" : undefined}
            aria-label={t("workshop.addAlias")}
            onClick={openAdd}
          >
            <Plus aria-hidden="true" />
            <Show when={visible().length === 0}>
              <span>{t("workshop.addAlias")}</span>
            </Show>
          </button>
        </Show>
      </div>
      <Modal
        title={modalTitle()}
        narrow
        controller={editor}
        onClose={() => {
          setTarget(null)
          setFormError(null)
        }}
      >
        <Show when={target()}>
          {(cur) => (
            <form class="contents" onSubmit={submit}>
              <div class="modal-body">
                <Show
                  when={!cur().lockKey}
                  fallback={
                    <Field label={t("workshop.aliasKey")}>
                      <code class="text-body wrap-anywhere">{`{{${keyDraft()}}}`}</code>
                    </Field>
                  }
                >
                  <Field label={t("workshop.aliasKey")} for="workshop-alias-key">
                    <TextInput
                      id="workshop-alias-key"
                      enterkeyhint="next"
                      value={keyDraft()}
                      placeholder={t("workshop.aliasKeyPlaceholder")}
                      aria-label={t("workshop.aliasKey")}
                      onInput={(e) => {
                        setKeyDraft(e.currentTarget.value)
                        setFormError(null)
                      }}
                    />
                  </Field>
                </Show>
                <Field label={t("workshop.aliasValue")} for="workshop-alias-value">
                  <TextInput
                    id="workshop-alias-value"
                    enterkeyhint="done"
                    value={valDraft()}
                    placeholder={t("packs.defaultValue")}
                    aria-label={t("workshop.aliasValue")}
                    onInput={(e) => {
                      setValDraft(e.currentTarget.value)
                      setFormError(null)
                    }}
                  />
                </Field>
                <Show when={formError()}>
                  {(err) => (
                    <p class="warn" role="alert">
                      {err().text()}
                    </p>
                  )}
                </Show>
              </div>
              <DialogFoot
                onCancel={() => editor.close()}
                start={
                  <Show when={cur().inNames}>
                    <button type="button" class="btn ghost danger" onClick={remove}>
                      {t("common.delete")}
                    </button>
                  </Show>
                }
              >
                <button type="submit" class="btn primary">
                  {t("common.done")}
                </button>
              </DialogFoot>
            </form>
          )}
        </Show>
      </Modal>
      <Modal title={t("packs.names")} narrow controller={overflowModal}>
        <div class="modal-body gap-2">
          <For each={overflow()} keyed={(k) => k}>
            {(k) => {
              const val = () => (props.names[k()] ?? "").trim()
              const unfilled = () => !val()
              return (
                <button
                  type="button"
                  class="workshop-alias-tile flex-none"
                  data-unfilled={unfilled() ? "true" : undefined}
                  aria-label={t("workshop.editAlias", { key: k() })}
                  onClick={() => openEdit(k())}
                >
                  <span class="workshop-alias-key">{`{{${k()}}}`}</span>
                  <span class={{ "workshop-alias-val": true, "text-ink-3": unfilled() }}>
                    {val() || t("workshop.aliasUnset")}
                  </span>
                </button>
              )
            }}
          </For>
        </div>
      </Modal>
    </section>
  )
}
