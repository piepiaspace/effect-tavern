// Shared miniature card-stack entry used by the empty shelf and the import card dropzone.
import { FileInputDropzone, FileInputTrigger } from "@ui-sdk/solid/file-input"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { Clue, Import } from "./icons.tsx"

const CardStackArt = () => (
  <span class="card-stack" aria-hidden="true">
    <span class="card-stack-card is-left">
      <span class="card-stack-frame">
        <span class="card-stack-glyph is-orb" />
      </span>
      <span class="card-stack-lines">
        <span class="card-stack-line" />
        <span class="card-stack-line is-short" />
      </span>
    </span>
    <span class="card-stack-card is-right">
      <span class="card-stack-head">
        <span class="card-stack-pill" />
        <span class="card-stack-spark" />
      </span>
      <span class="card-stack-lines">
        <span class="card-stack-line" />
        <span class="card-stack-line is-short" />
        <span class="card-stack-line is-faint" />
      </span>
    </span>
    <span class="card-stack-card is-front">
      <span class="card-stack-head">
        <span class="card-stack-dot" />
        <span class="card-stack-bar" />
      </span>
      <span class="card-stack-lines">
        <span class="card-stack-line" />
        <span class="card-stack-line is-short" />
        <span class="card-stack-line is-faint" />
      </span>
    </span>
  </span>
)

export const ShelfEmpty = (props: { hasCards: boolean; onImport: () => void }) => (
  <Show
    when={!props.hasCards}
    fallback={
      <div class="shelf-empty is-search">
        <span class="shelf-empty-badge" aria-hidden="true">
          <Clue />
        </span>
        <span class="shelf-empty-label">{t("side.noCardMatch")}</span>
      </div>
    }
  >
    <div class="shelf-empty">
      <button
        type="button"
        class="card-stack-entry is-shelf"
        aria-label={t("cards.importFile")}
        onClick={() => props.onImport()}
      >
        <CardStackArt />
        <span class="card-stack-action">
          <Import aria-hidden="true" />
          <span>{t("cards.importFile")}</span>
        </span>
        <span class="card-stack-hint">{t("side.noCards")}</span>
      </button>
    </div>
  </Show>
)

export const ImportDropStage = (props: { accept: readonly string[]; label?: string }) => (
  <FileInputDropzone class="dropzone import-dropzone">
    <div class="import-dropzone-grid" aria-hidden="true" />
    <FileInputTrigger class="card-stack-entry is-drop" aria-label={props.label ?? t("cards.chooseFile")}>
      <CardStackArt />
      <span class="card-stack-action">
        <Import aria-hidden="true" />
        <span>{props.label ?? t("cards.dropFile")}</span>
      </span>
      <span class="import-formats" aria-label={props.accept.join(" ")}>
        <For each={props.accept} keyed={false}>
          {(ext) => <span class="import-format-chip">{ext()}</span>}
        </For>
      </span>
    </FileInputTrigger>
  </FileInputDropzone>
)
