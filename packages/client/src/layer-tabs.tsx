// What the pack editor (packs.tsx) and the Writing page (writing.tsx) share: keyboard blur helpers and the product
// dialog's kind and trigger picks. Their own module, so the lazily loaded Writing page does not carry the rest of the
// pack editor.
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import { For } from "solid-js"
import { KIND_LABEL, PRODUCT_KINDS, type ProductKind } from "./pack.ts"
import { t } from "./i18n.ts"

export type Save = (edit: (p: Layer) => Layer) => Promise<void>

export const leaveArea = (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
  if (e.isComposing || e.key !== "Escape") return
  e.preventDefault()
  e.currentTarget.blur()
}
export const leaveInput = (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
  if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return
  e.preventDefault()
  e.currentTarget.blur()
}

// ───────── the product dialog's picks ─────────
/** What a new or self-declared product is for (pack.ts `ProductKind`). */
export const KindPick = (props: { value: ProductKind; onPick: (k: ProductKind) => void }) => (
  <div class="mfield">
    <span>{t("packs.kind")}</span>
    <div class="at-toggle" role="group" aria-label={t("packs.kind")}>
      <For each={PRODUCT_KINDS}>
        {(kind) => (
          <button
            type="button"
            aria-pressed={props.value === kind ? "true" : "false"}
            onClick={() => props.onPick(kind)}
          >
            {t(KIND_LABEL[kind])}
          </button>
        )}
      </For>
    </div>
  </div>
)
/** A 小剧场's trigger: every turn, or on demand. */
export const TriggerPick = (props: { value: "demand" | "turn"; onPick: (v: "demand" | "turn") => void }) => (
  <div class="mfield">
    <span>{t("packs.trigger")}</span>
    <div class="at-toggle" role="group" aria-label={t("packs.trigger")}>
      <button
        type="button"
        aria-pressed={props.value === "demand" ? "true" : "false"}
        onClick={() => props.onPick("demand")}
      >
        {t("packs.onDemand")}
      </button>
      <button
        type="button"
        aria-pressed={props.value === "turn" ? "true" : "false"}
        onClick={() => props.onPick("turn")}
      >
        {t("packs.everyTurn")}
      </button>
    </div>
  </div>
)
