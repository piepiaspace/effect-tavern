// Workshop Memory (Dreaming) toggle and lightweight external Storybook mount row + modal (#343).
// Deliberately no visual graph editor or free-text textarea: clicking the row opens a drop/file modal aligned with ImportCardDialog.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { lint, type Diagnostic } from "@effect-tavern/runtime/src/lint.ts"
import { decodeStorybook, storybookSummary, type StorybookSpec } from "@effect-tavern/runtime/src/storybook.ts"
import { Button } from "@ui-sdk/solid/button"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { dialogHandle, Modal, Switch } from "./controls.tsx"
import { locale, t } from "./i18n.ts"
import { Export, Next, Trash } from "./icons.tsx"
import { cardOf, type Manuscript } from "./manuscript.ts"
import { StructuredFileDrop } from "./structured-file-drop.tsx"
import { notify } from "./toast.ts"
import { parseStorybook, saveFile } from "./wire.ts"

type RefusalNote = { text: string; lines?: string }

const parseStorybookFile = async (file: File): Promise<StorybookSpec | null> => {
  if (!/\.(?:ya?ml|json)$/i.test(file.name)) return null
  const text = await file.text()
  if (/\.json$/i.test(file.name)) return decodeStorybook(JSON.parse(text) as unknown)
  // Try JSON first (every JSON document is valid YAML); fall back to server YAML parser for .yaml/.yml.
  try {
    return decodeStorybook(JSON.parse(text) as unknown)
  } catch {
    return decodeStorybook(await parseStorybook(text))
  }
}

const storybookErrors = (candidate: Card): Diagnostic[] =>
  lint(candidate).filter(
    (d) => d.level === "error" && (d.rule.startsWith("storybook") || d.path.startsWith("storybook")),
  )

const formatDiagnostics = (errors: readonly Diagnostic[]): string =>
  errors.map((d) => `${d.path}: ${d.message}`).join("\n")

export const MemoryAndStorybookFields = (props: {
  cardId: string
  card?: Card | null
  manuscript: Manuscript
  write: (edit: (m: Manuscript) => Manuscript) => void
}) => {
  const modal = dialogHandle()
  const [refused, setRefused] = createSignal<RefusalNote | null>(null)
  const [importing, setImporting] = createSignal(false)
  let busy = false
  let seq = 0

  const cancelPending = () => {
    seq++
    busy = false
    setImporting(false)
    setRefused(null)
  }

  createEffect(
    () => props.cardId,
    (_id, prev) => {
      if (prev === undefined) return
      cancelPending()
      modal.close()
    },
  )

  const baseCard = (): Card =>
    props.card ?? { id: CardId.make(props.cardId), fiction: [], greetings: [], lore: [], guard: [] }

  const attachedLines = createMemo(() => {
    if (!props.manuscript.storybook) return ""
    return formatDiagnostics(storybookErrors(cardOf(baseCard(), props.manuscript)))
  })

  const shownRefusal = (): RefusalNote | null =>
    refused() ?? (attachedLines() ? { text: t("workshop.storybookInvalid"), lines: attachedLines() } : null)

  const importFile = async (file: File) => {
    if (busy) return
    const run = ++seq
    busy = true
    setRefused(null)
    setImporting(true)
    try {
      const spec = await parseStorybookFile(file)
      if (run !== seq) return
      if (!spec) {
        setRefused({ text: t("workshop.storybookInvalid") })
        return
      }
      const errors = storybookErrors(cardOf(baseCard(), { ...props.manuscript, storybook: spec }))
      if (errors.length) {
        setRefused({ text: t("workshop.storybookInvalid"), lines: formatDiagnostics(errors) })
        return
      }
      props.write((m) => ({ ...m, storybook: spec }))
      modal.close()
    } catch {
      if (run === seq) setRefused({ text: t("workshop.storybookInvalid") })
    } finally {
      if (run === seq) {
        busy = false
        setImporting(false)
      }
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
    return t("workshop.storybookSummary", {
      total: s.total,
      start: s.starts.join(locale() === "zh-CN" ? "、" : ", "),
      ends: s.ends,
    })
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
            aria-label={t("workshop.storybookManage")}
            onClick={() => {
              setRefused(null)
              void modal.open()
            }}
          >
            <span class={{ truncate: true, "text-ink-3": !summary(), "text-warn": Boolean(attachedLines()) }}>
              {summary() || t("workshop.storybookEmpty")}
            </span>
            <Next class="size-3.5 flex-none text-ink-3" aria-hidden="true" />
          </Button>
        </div>
      </section>
      <Modal title={t("workshop.storybook")} narrow class="import-modal" controller={modal} onClose={cancelPending}>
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
          <StructuredFileDrop
            disabled={importing()}
            label={t("workshop.storybookDrop")}
            invalidMessage={t("workshop.storybookInvalid")}
            onFile={(f) => void importFile(f)}
            onReject={(text) => setRefused({ text })}
          />
          <Show when={shownRefusal()}>
            {(note) => (
              <div class="py-2 px-3 rounded-base bg-warn-soft text-warn text-footnote" role="alert">
                <span>{note().text}</span>
                <Show when={note().lines}>
                  {(lines) => (
                    <pre class="mono mt-2 mb-0 whitespace-pre-wrap wrap-anywhere text-caption">{lines()}</pre>
                  )}
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Modal>
    </>
  )
}
