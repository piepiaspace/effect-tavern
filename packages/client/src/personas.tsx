// The settings page's 玩家人设 section: the personas a player writes as, each with the name and text sent for them.
import type { PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { CheckpointControl } from "./checkpoint-control.tsx"
import { ask, Avatar, blurField, Name, newId, ToList, type Pane } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Plus, Star, StarFill, Trash } from "./icons.tsx"
import { cards, cardTitle, locals, personas } from "./library.ts"
import { pendingTable } from "./pending.ts"
import { personaDisplayName } from "./stories.ts"
import { notify } from "./toast.tsx"
import { createTyped } from "./typed.ts"
import { deletePersona, putPersona } from "./wire.ts"

const saveFail = () => notify.error(t("common.saveFailed"))
const deleteFail = () => notify.error(t("common.deleteFailed"))

export const Personas = (props: Pane) => {
  const people = read(personas)
  const allLocals = read(locals)
  const known = read(cards)
  const persona = () => people().find((p) => p.id === props.picked) ?? people()[0]
  /** Local.persona read backwards: each persona's cards by title (the id when the card is not listed). */
  const picks = createMemo(() => {
    const by = new Map<string, string[]>()
    for (const [c, l] of Object.entries(allLocals()))
      if (l.persona) by.set(l.persona, [...(by.get(l.persona) ?? []), cardTitle(known().find((x) => x.id === c) ?? c)])
    return by
  })
  const onCards = (id: string) => picks().get(id) ?? []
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
  const [reloads, setReloads] = createSignal(0)
  const profile = createTyped({
    record: () => `${persona()?.id}:${reloads()}`,
    saved: () => persona()?.text ?? "",
    write: async (text) => {
      const p = persona()
      if (p) await putPersona(p.id, (cur) => ({ ...cur, text }))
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
                <For each={onCards(x().id)}>{(t) => <span class="tag clip">{t}</span>}</For>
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
        <Show when={persona()} fallback={<div class="empty">{t("settings.noPersonas")}</div>}>
          {(x) => (
            <>
              <header class="detail-header">
                <ToList onBack={props.onBack} />
                <Name
                  record={`${x().id}:${reloads()}`}
                  value={x().name}
                  label={t("settings.personaName")}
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
                <For each={onCards(x().id)}>{(t) => <span class="tag clip">{t}</span>}</For>
                <span class="spacer" />
                <CheckpointControl kind="persona" id={x().id} watch={x()} onReload={() => setReloads((n) => n + 1)} />
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("settings.defaultPersona")}
                  aria-pressed={isDefault(x()) ? "true" : "false"}
                  onClick={() => toggleDefault(x())}
                >
                  <Show when={isDefault(x())} fallback={<Star aria-hidden="true" />}>
                    <StarFill aria-hidden="true" />
                  </Show>
                </button>
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("settings.deletePersona")}
                  onClick={() =>
                    ask(
                      t("settings.confirmDeletePersona", { name: personaDisplayName(x()) }),
                      () => void deletePersona(x().id).catch(deleteFail),
                    )
                  }
                >
                  <Trash />
                </button>
              </header>
              <div class="detail-scroll scroller">
                <div class="flex flex-col gap-2 flex-1">
                  <div class="block-title">
                    <h3>{t("settings.personaText")}</h3>
                    <div class="right">
                      <span class="tag tabular-nums">{t("common.chars", { n: profile.text().length })}</span>
                    </div>
                  </div>
                  <textarea
                    class="field persona-text flex-1 min-h-64 p-4 rounded-card leading-prose"
                    placeholder={t("settings.personaPlaceholder")}
                    aria-label={t("settings.personaText")}
                    value={profile.text()}
                    onInput={profile.onInput}
                    onChange={profile.onChange}
                    onBlur={profile.onBlur}
                  />
                </div>
              </div>
            </>
          )}
        </Show>
      </section>
    </>
  )
}
