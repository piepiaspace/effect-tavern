import { Show } from "solid-js"
import { Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import type { Manuscript } from "./manuscript.ts"

export const DirectorFields = (props: {
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => (
  <>
    <Switch
      label={t("workshop.director")}
      on={props.manuscript.director}
      onFlip={() => props.write((m) => ({ ...m, director: !m.director }))}
    />
    <Show when={props.manuscript.director}>
      <label class="grid gap-1 mt-2 text-footnote text-ink-2">
        {t("workshop.playbook")}
        <textarea
          class="field"
          rows={4}
          aria-label={t("workshop.playbook")}
          value={props.manuscript.playbook}
          onInput={(e) => props.write((m) => ({ ...m, playbook: e.currentTarget.value }))}
        />
      </label>
      <label class="grid gap-1 mt-2 text-footnote text-ink-2">
        {t("workshop.deviationJudge")}
        <textarea
          class="field"
          rows={2}
          aria-label={t("workshop.deviationJudge")}
          value={props.manuscript.deviationJudge}
          onInput={(e) => props.write((m) => ({ ...m, deviationJudge: e.currentTarget.value }))}
        />
      </label>
    </Show>
  </>
)
