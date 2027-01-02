// The settings page's 玩家人设 section: the personas a player writes as, each with the name and text sent for them.
import type { PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import { createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { CheckpointControl, CheckpointLockout } from "./checkpoint-control.tsx"
import { heldAsset } from "./held-assets.ts"
import { ask, Avatar, blurField, DetailEmpty, Manuscript, Name, newId, ToList, type Pane } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Plus, Star, StarFill, Trash } from "./icons.tsx"
import { personas } from "./library.ts"
import { pendingTable } from "./pending.ts"
import { personaDisplayName } from "./stories.ts"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"
import { deletePersona, putPersona } from "./wire.ts"

const saveFail = () => notify.error(t("common.saveFailed"))
const deleteFail = () => notify.error(t("common.deleteFailed"))

export const Personas = (props: Pane) => {
  const people = read(personas)
  const persona = () => people().find((p) => p.id === props.picked) ?? people()[0]
  let nameInput: HTMLInputElement | undefined
  let nameEdit = 0
  const [nameFailure, setNameFailure] = createSignal<string | null>(null)
  const rename = async (id: PersonaId, name: string) => {
    const edit = ++nameEdit
    setNameFailure(null)
    try {
      await putPersona(id, (p) => ({ ...p, name }))
    } catch (error) {
      if (edit === nameEdit) setNameFailure(id)
      throw error
    }
  }
  const [textFailure, setTextFailure] = createSignal<string | null>(null)
  const [reloads, setReloads] = createSignal(0)
  /** Every field shows the shelf's words again, and no failed save of one stands. */
  const reloaded = () => {
    setNameFailure(null)
    setTextFailure(null)
    setReloads((n) => n + 1)
  }
  const profile = createTyped({
    record: () => `${persona()?.id}:${reloads()}`,
    saved: () => persona()?.text ?? "",
    write: async (text) => {
      const p = persona()
      if (!p) return
      setTextFailure(null)
      try {
        await putPersona(p.id, (cur) => ({ ...cur, text }))
      } catch (error) {
        setTextFailure(p.id)
        throw error
      }
    },
    failed: saveFail,
  })
  const [creating, setCreating] = createSignal(false)
  const pendingDefault = pendingTable<string | null>()
  const isDefault = (p: { id: PersonaId; default?: boolean }) =>
    pendingDefault.shown("default", people().find((x) => x.default)?.id ?? null) === p.id
  const toggleDefault = (p: { id: PersonaId; default?: boolean }) => {
    const next = !isDefault(p)
    void pendingDefault
      .ask("default", next ? p.id : null, () => putPersona(p.id, (cur) => ({ ...cur, default: next })))
      .then((ok) => !ok && saveFail())
  }
  const create = async () => {
    if (creating()) return
    blurField()
    setCreating(true)
    try {
      const id = newId("persona")
      await putPersona(id, (p) => p)
      props.onPick(id)
      requestAnimationFrame(() => {
        if (persona()?.id === id) nameInput?.focus()
      })
    } catch {
      saveFail()
    } finally {
      setCreating(false)
    }
  }
  return (
    <>
      <aside class="master-card" aria-label={t("settings.personas")}>
        <div class="master-list scroller top">
          <For each={people()} keyed={(x) => x.id}>
            {(x) => (
              <button
                type="button"
                class="p-row"
                aria-selected={x().id === persona()?.id ? "true" : "false"}
                onClick={() => (blurField(), props.onPick(x().id))}
              >
                <Avatar name={x().name} />
                <span class="p-name">{personaDisplayName(x())}</span>
                <Show when={isDefault(x())}>
                  <StarFill class="p-mark" aria-label={t("settings.defaultPersona")} />
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot row">
          <button type="button" class="btn" disabled={creating()} onClick={() => void create()}>
            <Plus /> <span>{t("settings.newPersona")}</span>
          </button>
        </div>
      </aside>
      <section class="detail-card" aria-label={t("settings.personaDetail")}>
        <Show
          when={persona()}
          fallback={
            <DetailEmpty
              title={t("settings.personas")}
              message={t("settings.noPersonas")}
              action={t("settings.newPersona")}
              disabled={creating()}
              backLabel={props.backLabel}
              onBack={props.onBack}
              onAction={() => void create()}
            />
          }
        >
          {(x) => (
            <>
              <header class="detail-header">
                <ToList onBack={props.onBack} />
                <Name
                  record={`${x().id}:${reloads()}`}
                  value={x().name}
                  label={t("settings.personaName")}
                  inert={heldAsset("persona", x().id) !== undefined}
                  allowEmpty
                  inputRef={(el) => (nameInput = el)}
                  placeholder={t("settings.personaNamePlaceholder")}
                  onCommit={(name) => rename(x().id, name)}
                />
                <Show when={nameFailure() === x().id}>
                  <span class="warn" role="alert">
                    {t("settings.personaNameFailed")}
                  </span>
                </Show>
                <span class="spacer" />
                <span class="flex-none text-footnote text-ink-3 tabular-nums">
                  {t("common.chars", { n: profile.text().length })}
                </span>
                <CheckpointControl
                  kind="persona"
                  id={x().id}
                  watch={x()}
                  unsaved={() => nameFailure() === x().id || textFailure() === x().id}
                  onReload={reloaded}
                />
                <Tip
                  class="icon sm"
                  label={t("settings.defaultPersona")}
                  aria-pressed={isDefault(x()) ? "true" : "false"}
                  onClick={() => toggleDefault(x())}
                >
                  <Show when={isDefault(x())} fallback={<Star aria-hidden="true" />}>
                    <StarFill aria-hidden="true" />
                  </Show>
                </Tip>
                <Tip
                  class="icon sm"
                  label={t("settings.deletePersona")}
                  onClick={() =>
                    ask(
                      t("settings.confirmDeletePersona", { name: personaDisplayName(x()) }),
                      () => void deletePersona(x().id).catch(deleteFail),
                    )
                  }
                >
                  <Trash />
                </Tip>
              </header>
              <CheckpointLockout kind="persona" id={x().id} class="mx-4 mt-2" />
              <div class="detail-scroll scroller" inert={heldAsset("persona", x().id) !== undefined}>
                <Manuscript
                  class="persona-text flex-1 min-h-64"
                  placeholder={t("settings.personaPlaceholder")}
                  aria-label={t("settings.personaText")}
                  value={profile.text()}
                  onInput={profile.onInput}
                  onChange={profile.onChange}
                  onBlur={profile.onBlur}
                />
              </div>
            </>
          )}
        </Show>
      </section>
    </>
  )
}
