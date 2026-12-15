// Workshop Memory (Dreaming) toggle, story Dreaming row, and lightweight external Storybook import slot (#343).
// Deliberately no visual graph editor or free-text textarea: authors craft .storybook.json externally and mount it here.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { checkStorybook, decodeStorybook, storybookSummary } from "@effect-tavern/runtime/src/storybook.ts"
import { Show } from "solid-js"
import { Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Export, Import, Moon, Trash } from "./icons.tsx"
import type { Manuscript } from "./manuscript.ts"
import { notify } from "./toast.ts"
import { setStoryDreaming } from "./wire.ts"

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
      const parsed: unknown = JSON.parse(await file.text())
      const spec = decodeStorybook(parsed)
      const errors = checkStorybook(spec)
      if (errors.length) {
        notify.error(t("workshop.storybookInvalid"))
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
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${props.cardId}.storybook.json`
    a.click()
    URL.revokeObjectURL(url)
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
          accept=".json,application/json"
          class="hidden"
          tabindex={-1}
          aria-hidden="true"
          onChange={(e) => void onFile(e)}
        />
        <Show
          when={props.manuscript.storybook}
          fallback={
            <button type="button" class="btn sm" onClick={() => fileInput?.click()}>
              <Import aria-hidden="true" />
              <span>{t("workshop.storybookImport")}</span>
            </button>
          }
        >
          <div class="flex items-center justify-between gap-2 px-2.5 py-2 rounded-base bg-alpha-1 text-footnote">
            <span class="min-w-0 truncate text-ink-2">{summary()}</span>
            <span class="flex items-center flex-none gap-1">
              <button
                type="button"
                class="icon sm"
                aria-label={t("workshop.storybookReplace")}
                onClick={() => fileInput?.click()}
              >
                <Import />
              </button>
              <button type="button" class="icon sm" aria-label={t("workshop.storybookExport")} onClick={exportBook}>
                <Export />
              </button>
              <button
                type="button"
                class="icon sm"
                aria-label={t("workshop.storybookRemove")}
                onClick={() => props.write(({ storybook: _drop, ...rest }) => rest)}
              >
                <Trash />
              </button>
            </span>
          </div>
        </Show>
      </section>
    </>
  )
}
