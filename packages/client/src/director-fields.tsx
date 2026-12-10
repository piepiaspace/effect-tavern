import { Show } from "solid-js"
import { dialogHandle, Modal, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import type { Manuscript } from "./manuscript.ts"

export const DirectorFields = (props: {
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => {
  const playbookEditor = dialogHandle()
  return (
    <>
      <Switch
        label={t("workshop.director")}
        on={props.manuscript.director}
        onFlip={() => props.write((m) => ({ ...m, director: !m.director }))}
      />
      <Show when={props.manuscript.director}>
        <span class="block mt-3 text-footnote text-ink-2" aria-hidden="true">
          {t("workshop.playbook")}
        </span>
        <ul class="mt-1">
          <li class="workshop-block flex items-center pr-2">
            <button
              type="button"
              class="workshop-open"
              aria-label={t("workshop.playbook")}
              onClick={() => void playbookEditor.open()}
            >
              <span class={{ gist: true, "text-ink-3": !props.manuscript.playbook.trim() }}>
                {props.manuscript.playbook.trim() || t("workshop.playbookPlaceholder")}
              </span>
            </button>
          </li>
        </ul>
      </Show>
      <Modal title={t("workshop.playbook")} full controller={playbookEditor}>
        <textarea
          class="well-full"
          aria-label={t("workshop.playbook")}
          placeholder={t("workshop.playbookPlaceholder")}
          value={props.manuscript.playbook}
          onInput={(e) => props.write((m) => ({ ...m, playbook: e.currentTarget.value }))}
        />
      </Modal>
    </>
  )
}
