// Workshop Memory (Dreaming) toggle, story Dreaming row, and lightweight external Storybook import slot (#343).
// Deliberately no visual graph editor or free-text textarea: authors craft .storybook.{yaml,json} externally and mount it here.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { compileState } from "@effect-tavern/runtime/src/state.ts"
import { checkCondAgainstState } from "@effect-tavern/runtime/src/state-check.ts"
import {
  checkStorybook,
  decodeStorybook,
  storybookConds,
  storybookSummary,
  type StorybookSpec,
} from "@effect-tavern/runtime/src/storybook.ts"
import { Button } from "@ui-sdk/solid/button"
import { Show } from "solid-js"
import { Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Export, Import, Moon, Trash } from "./icons.tsx"
import type { Manuscript } from "./manuscript.ts"
import { notify } from "./toast.ts"
import { saveFile, setStoryDreaming } from "./wire.ts"

const isAndroid = () => typeof navigator !== "undefined" && /\bAndroid\b/i.test(navigator.userAgent)

const parseStorybookFile = async (file: File): Promise<StorybookSpec | null> => {
  if (!/\.(?:ya?ml|json)$/i.test(file.name)) return null
  const text = await file.text()
  if (/\.json$/i.test(file.name)) return decodeStorybook(JSON.parse(text) as unknown)
  // Try JSON first (every JSON document is valid YAML); fall back to server YAML parser for .yaml/.yml.
  try {
    return decodeStorybook(JSON.parse(text) as unknown)
  } catch {
    const res = await fetch("/api/storybook/parse", { method: "POST", body: text })
    if (!res.ok) return null
    const data = (await res.json()) as { storybook?: unknown }
    return decodeStorybook(data.storybook)
  }
}

export const StoryDreamingRow = (props: { storyId: StoryId; on: boolean }) => (
  <div class="tile row">
    <span class="lbl">
      <Moon aria-hidden="true" />
      <span>{t("side.dreaming")}</span>
    </span>
    <Switch
      label={t("side.dreaming")}
      on={props.on}
      onFlip={() => void setStoryDreaming(props.storyId, !props.on).catch(() => notify.error(t("common.saveFailed")))}
    />
  </div>
)

export const MemoryAndStorybookFields = (props: {
  cardId: string
  card?: Card | null
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => {
  let fileInput: HTMLInputElement | undefined

  const onFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file) return
    try {
      const spec = await parseStorybookFile(file)
      if (!spec) {
        notify.error(t("workshop.storybookInvalid"))
        return
      }
      const graphErrors = checkStorybook(spec)
      if (graphErrors.length) {
        notify.error(t("workshop.storybookInvalidDetail", { detail: graphErrors[0].message }))
        return
      }
      const compiled = compileState(props.card?.state)
      const condErrors = storybookConds(spec)
        .flatMap(([path, cond]) => checkCondAgainstState(cond, compiled, path))
        .filter((d) => d.level === "error")
      if (condErrors.length) {
        notify.error(t("workshop.storybookInvalidDetail", { detail: condErrors[0].message }))
        return
      }
      props.write((m) => ({ ...m, storybook: spec }))
    } catch {
      notify.error(t("workshop.storybookInvalid"))
    }
  }

  const exportBook = () => {
    const book = props.manuscript.storybook
    if (!book) return
    const blob = new Blob([JSON.stringify(book, null, 2)], { type: "application/json" })
    void saveFile(blob, `${props.cardId}.storybook.json`).catch(() => notify.error(t("workshop.exportFailed")))
  }

  const summary = () => {
    const book = props.manuscript.storybook
    if (!book) return null
    const s = storybookSummary(book)
    return t("workshop.storybookSummary", { total: s.total, start: s.starts[0] ?? "", ends: s.ends })
  }

  return (
    <>
      <section aria-labelledby="workshop-dreaming" class="workshop-toggle-section">
        <div class="workshop-head flex items-center justify-between min-h-control-sm pl-0.5">
          <h2 id="workshop-dreaming">{t("workshop.dreaming")}</h2>
          <Switch
            label={t("workshop.dreaming")}
            on={props.manuscript.dreaming}
            onFlip={() => props.write((m) => ({ ...m, dreaming: !m.dreaming }))}
          />
        </div>
      </section>
      <section aria-labelledby="workshop-storybook" class="workshop-toggle-section">
        <div class="workshop-head flex items-center justify-between min-h-control-sm pl-0.5">
          <h2 id="workshop-storybook">{t("workshop.storybook")}</h2>
        </div>
        <input
          ref={(el) => (fileInput = el)}
          type="file"
          accept={isAndroid() ? undefined : ".yaml,.yml,.json"}
          class="hidden"
          tabindex={-1}
          aria-hidden="true"
          onChange={(e) => void onFile(e)}
        />
        <Show
          when={props.manuscript.storybook}
          fallback={
            <Button class="btn sm" onClick={() => fileInput?.click()}>
              <Import aria-hidden="true" />
              <span>{t("workshop.storybookImport")}</span>
            </Button>
          }
        >
          <div class="flex items-center justify-between gap-2 px-2.5 py-2 rounded-base bg-alpha-1 text-footnote">
            <span class="min-w-0 truncate text-ink-2">{summary()}</span>
            <span class="flex items-center flex-none gap-1">
              <Button
                class="icon sm"
                aria-label={t("workshop.storybookReplaceLabel")}
                onClick={() => fileInput?.click()}
              >
                <Import />
              </Button>
              <Button class="icon sm" aria-label={t("workshop.storybookExportLabel")} onClick={exportBook}>
                <Export />
              </Button>
              <Button
                class="icon sm"
                aria-label={t("workshop.storybookRemoveLabel")}
                onClick={() => props.write(({ storybook: _drop, ...rest }) => rest)}
              >
                <Trash />
              </Button>
            </span>
          </div>
        </Show>
      </section>
    </>
  )
}
