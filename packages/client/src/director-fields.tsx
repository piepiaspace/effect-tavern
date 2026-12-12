import { Show } from "solid-js"
import { dialogHandle, Modal, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Trash } from "./icons.tsx"
import { leaveInput } from "./layer-tabs.tsx"
import type { Manuscript } from "./manuscript.ts"

export const WorkshopRow = (props: {
  lead?: string
  index?: number
  text: string
  empty: string
  label?: string
  onOpen: () => void
  onRemove?: () => void
}) => {
  const lead = () => props.lead?.trim() ?? ""
  const body = () => props.text.trim()
  return (
    <li class={["workshop-block flex items-center pr-2", { "workshop-opening-row": props.index !== undefined }]}>
      <button type="button" class="workshop-open" aria-label={props.label} onClick={() => props.onOpen()}>
        <Show when={props.index !== undefined}>
          <span class="workshop-opening-idx tabular-nums">{String(props.index! + 1).padStart(2, "0")}</span>
        </Show>
        <span class="workshop-open-copy">
          <Show when={lead()}>{(name) => <span class="workshop-row-lead">{name()}</span>}</Show>
          <Show
            when={lead()}
            fallback={<span class={{ gist: true, "text-ink-3": !body() }}>{body() || props.empty}</span>}
          >
            <Show when={body()}>{(text) => <span class="workshop-row-sub">{text()}</span>}</Show>
          </Show>
        </span>
      </button>
      <Show when={props.onRemove}>
        <button
          type="button"
          class="icon sm"
          aria-label={
            props.index === undefined ? t("common.delete") : t("promptTree.removeOpening", { n: props.index + 1 })
          }
          onClick={() => props.onRemove?.()}
        >
          <Trash />
        </button>
      </Show>
    </li>
  )
}

export const PersonaFields = (props: {
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => {
  const personaEditor = dialogHandle()
  return (
    <section aria-labelledby="workshop-role" class="workshop-toggle-section">
      <div class="workshop-head flex items-center justify-between min-h-control-sm pl-0.5">
        <h2 id="workshop-role">{t("workshop.playerCharacter")}</h2>
        <Switch
          label={t("workshop.playerCharacter")}
          on={props.manuscript.hasPlayerCharacter}
          onFlip={() => props.write((m) => ({ ...m, hasPlayerCharacter: !m.hasPlayerCharacter }))}
        />
      </div>
      <Show when={props.manuscript.hasPlayerCharacter}>
        <ul>
          <WorkshopRow
            label={t("settings.personaText")}
            lead={props.manuscript.personaName}
            text={props.manuscript.personaText}
            empty={t("workshop.defaultPersona")}
            onOpen={() => void personaEditor.open()}
          />
        </ul>
      </Show>
      <Modal title={t("workshop.defaultPersona")} full controller={personaEditor}>
        <div class="flex flex-1 min-h-0 flex-col">
          <label class="grid gap-1 pt-2 px-4 min-[72rem]:px-5 pb-2 text-footnote text-ink-2">
            <span>{t("settings.personaName")}</span>
            <input
              class="field"
              enterkeyhint="done"
              value={props.manuscript.personaName}
              placeholder={t("workshop.personaNamePlaceholder")}
              aria-label={t("settings.personaName")}
              onInput={(e) => props.write((m) => ({ ...m, personaName: e.currentTarget.value }))}
              onKeyDown={leaveInput}
            />
          </label>
          <textarea
            class="well-full"
            aria-label={t("settings.personaText")}
            placeholder={t("workshop.personaPlaceholder")}
            value={props.manuscript.personaText}
            onInput={(e) => props.write((m) => ({ ...m, personaText: e.currentTarget.value }))}
          />
        </div>
      </Modal>
    </section>
  )
}

export const DirectorFields = (props: {
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => {
  const playbookEditor = dialogHandle()
  return (
    <section aria-labelledby="workshop-director" class="workshop-toggle-section">
      <div class="workshop-head flex items-center justify-between min-h-control-sm pl-0.5">
        <h2 id="workshop-director">{t("workshop.director")}</h2>
        <Switch
          label={t("workshop.director")}
          on={props.manuscript.director}
          onFlip={() => props.write((m) => ({ ...m, director: !m.director }))}
        />
      </div>
      <Show when={props.manuscript.director}>
        <ul>
          <WorkshopRow
            label={t("workshop.playbook")}
            text={props.manuscript.playbook}
            empty={t("workshop.playbook")}
            onOpen={() => void playbookEditor.open()}
          />
        </ul>
      </Show>
      <Modal title={t("workshop.playbook")} full controller={playbookEditor}>
        <textarea
          class="well-full"
          aria-label={t("workshop.playbook")}
          value={props.manuscript.playbook}
          onInput={(e) => props.write((m) => ({ ...m, playbook: e.currentTarget.value }))}
        />
      </Modal>
    </section>
  )
}
