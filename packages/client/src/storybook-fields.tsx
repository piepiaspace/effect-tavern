// Workshop Memory (Dreaming) toggle and lightweight external Storybook mount row + modal (#343).
// Deliberately no visual graph editor or free-text textarea: clicking the row opens a drop/file modal aligned with ImportCardDialog.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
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
import { FileInput } from "@ui-sdk/solid/file-input"
import { createSignal, Show } from "solid-js"
import { dialogHandle, Modal, Switch } from "./controls.tsx"
import { ImportDropStage } from "./empty-art.tsx"
import { t } from "./i18n.ts"
import { Export, Next, Trash } from "./icons.tsx"
import type { Manuscript } from "./manuscript.ts"
import { notify } from "./toast.ts"
import { coarse } from "./viewport.ts"
import { saveFile } from "./wire.ts"

const ACCEPT = [".yaml", ".yml", ".json"]
const isAndroid = () => typeof navigator !== "undefined" && /\bAndroid\b/i.test(navigator.userAgent)
const validBookFile = (f: File) => (/\.(?:ya?ml|json)$/i.test(f.name) ? null : "file-type")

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

export const MemoryAndStorybookFields = (props: {
  cardId: string
  card?: Card | null
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => {
  const modal = dialogHandle()
  const [refused, setRefused] = createSignal<string | null>(null)
  const [importing, setImporting] = createSignal(false)

  const importFile = async (file: File) => {
    setRefused(null)
    setImporting(true)
    try {
      const spec = await parseStorybookFile(file)
      if (!spec) {
        setRefused(t("workshop.storybookInvalid"))
        return
      }
      const graphErrors = checkStorybook(spec)
      if (graphErrors.length) {
        setRefused(t("workshop.storybookInvalidDetail", { detail: graphErrors[0].message }))
        return
      }
      const compiled = compileState(props.card?.state)
      const condErrors = storybookConds(spec)
        .flatMap(([path, cond]) => checkCondAgainstState(cond, compiled, path))
        .filter((d) => d.level === "error")
      if (condErrors.length) {
        setRefused(t("workshop.storybookInvalidDetail", { detail: condErrors[0].message }))
        return
      }
      props.write((m) => ({ ...m, storybook: spec }))
      modal.close()
    } catch {
      setRefused(t("workshop.storybookInvalid"))
    } finally {
      setImporting(false)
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
    if (!book) return ""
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
        <div class="workshop-head flex items-center justify-between gap-2 min-h-control-sm pl-0.5">
          <h2 id="workshop-storybook" class="flex-none">
            {t("workshop.storybook")}
          </h2>
          <Button
            class="btn sm ghost min-w-0 max-w-[65%] gap-1 pr-1.5 text-ink-2 font-normal"
            aria-label={t("workshop.storybook")}
            onClick={() => {
              setRefused(null)
              void modal.open()
            }}
          >
            <span class={{ truncate: true, "text-ink-3": !summary() }}>
              {summary() || t("workshop.storybookEmpty")}
            </span>
            <Next class="size-3.5 flex-none text-ink-3" aria-hidden="true" />
          </Button>
        </div>
      </section>
      <Modal
        title={t("workshop.storybook")}
        narrow
        class="import-modal"
        controller={modal}
        onClose={() => setRefused(null)}
      >
        <div class="modal-body import-card" data-importing={importing() ? "true" : undefined}>
          <Show when={props.manuscript.storybook}>
            <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-base bg-alpha-1 text-footnote">
              <span class="min-w-0 truncate text-ink-2">{summary()}</span>
              <span class="flex items-center flex-none gap-1">
                <Button class="icon sm" aria-label={t("workshop.storybookExportLabel")} onClick={exportBook}>
                  <Export />
                </Button>
                <Button
                  class="icon sm"
                  aria-label={t("workshop.storybookRemoveLabel")}
                  onClick={() => {
                    props.write(({ storybook: _drop, ...rest }) => rest)
                    modal.close()
                  }}
                >
                  <Trash />
                </Button>
              </span>
            </div>
          </Show>
          <FileInput
            accept={coarse() || isAndroid() ? undefined : ACCEPT}
            validate={validBookFile}
            maxSize={CARD_BYTES}
            disabled={importing()}
            onValueChange={(_files, details) => {
              const f = details.added[0]
              details.cancel()
              if (f) void importFile(f)
            }}
            onReject={() => setRefused(t("workshop.storybookInvalid"))}
          >
            <ImportDropStage accept={ACCEPT} label={t("workshop.storybookDrop")} />
          </FileInput>
          <Show when={refused()}>
            {(msg) => (
              <p class="py-2 px-3 m-0 rounded-base bg-warn-soft text-warn text-footnote" role="alert">
                {msg()}
              </p>
            )}
          </Show>
        </div>
      </Modal>
    </>
  )
}
