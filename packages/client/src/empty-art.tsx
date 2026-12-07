// Miniature architectural card-silhouette illustrations and empty-shelf / import-slot presentation pieces.
import { FileInputDropzone, FileInputTrigger } from "@ui-sdk/solid/file-input"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { Clue, Import } from "./icons.tsx"

const ShelfEmptyArt = () => (
  <svg class="shelf-empty-art" viewBox="0 0 88 68" fill="none" aria-hidden="true">
    <line class="shelf-art-rule" x1="14" y1="59" x2="74" y2="59" />
    <g class="shelf-art-card is-left">
      <rect x="26" y="13" width="32" height="42" rx="5" />
    </g>
    <g class="shelf-art-card is-right">
      <rect x="30" y="13" width="32" height="42" rx="5" />
    </g>
    <g class="shelf-art-card is-front">
      <rect class="shelf-art-front-bg" x="28" y="10" width="32" height="44" rx="5" />
      <circle class="shelf-art-dot" cx="35.5" cy="18.5" r="2.2" />
      <line class="shelf-art-line" x1="34" y1="29" x2="54" y2="29" />
      <line class="shelf-art-line is-short" x1="34" y1="35" x2="48" y2="35" />
      <line class="shelf-art-line is-faint" x1="34" y1="41" x2="44" y2="41" />
    </g>
  </svg>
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
      <ShelfEmptyArt />
      <span class="shelf-empty-label">{t("side.noCards")}</span>
      <button type="button" class="shelf-empty-btn" onClick={() => props.onImport()}>
        <Import aria-hidden="true" />
        <span>{t("cards.importFile")}</span>
      </button>
    </div>
  </Show>
)

const ImportSlotArt = () => (
  <svg class="import-slot-art" viewBox="0 0 96 68" fill="none" aria-hidden="true">
    <path class="import-art-tray" d="M22 44v10a6 6 0 0 0 6 6h40a6 6 0 0 0 6-6V44" />
    <line class="import-art-slot" x1="34" y1="53" x2="62" y2="53" />
    <g class="import-art-card is-back">
      <rect x="33" y="9" width="30" height="36" rx="4.5" />
    </g>
    <g class="import-art-card is-front">
      <rect class="import-art-front-bg" x="33" y="7" width="30" height="36" rx="4.5" />
      <circle class="import-art-dot" cx="40" cy="14.5" r="2" />
      <line class="import-art-line" x1="39" y1="23" x2="57" y2="23" />
      <line class="import-art-line is-short" x1="39" y1="28.5" x2="52" y2="28.5" />
      <line class="import-art-line is-faint" x1="39" y1="34" x2="48" y2="34" />
    </g>
    <path class="import-art-arrow" d="M48 45v5.5m0 0-2.5-2.5m2.5 2.5 2.5-2.5" />
  </svg>
)

export const ImportDropStage = (props: { accept: readonly string[] }) => (
  <FileInputDropzone class="dropzone import-dropzone">
    <div class="import-dropzone-grid" aria-hidden="true" />
    <ImportSlotArt />
    <p class="import-drop-title">{t("cards.dropFile")}</p>
    <FileInputTrigger class="import-choose-btn">{t("cards.chooseFile")}</FileInputTrigger>
    <div class="import-formats" aria-label={props.accept.join(" ")}>
      <For each={props.accept} keyed={false}>
        {(ext) => <span class="import-format-chip">{ext()}</span>}
      </For>
    </div>
  </FileInputDropzone>
)
