import { Button } from "@ui-sdk/solid/button"
import { createSignal } from "solid-js"
import { registry } from "./atom.ts"
import { ask } from "./controls.tsx"
import { t } from "./i18n.ts"
import { cards } from "./library.ts"
import { editCard } from "./pages.ts"
import { req } from "./route.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
import { fetchCards, undoReceipt } from "./wire.ts"

const report = (error: unknown) =>
  notify.error(
    t(
      error instanceof Error && "code" in error && error.code === "conflict"
        ? "chat.conflictWrite"
        : "common.actionFailed",
    ),
  )
export const Undo = (props: { id: string; onConflict?: () => void }) => {
  const [undone, setUndone] = createSignal<string>()
  return (
    <Button
      class="btn sm ghost self-start"
      pendingAnnouncement={t("common.loading")}
      disabled={undone() === props.id}
      onClick={() => {
        const id = props.id
        return undoReceipt(id)
          .then(() => {
            setUndone(id)
          })
          .catch((error: unknown) => {
            if (props.onConflict && error instanceof Error && "code" in error && error.code === "conflict")
              props.onConflict()
            else report(error)
          })
      }}
    >
      {undone() === props.id ? t("chat.undone") : t("chat.undo")}
    </Button>
  )
}

const openDraft = async (id: string) => {
  const tab = activeOf(registry.get(tabs))
  const current = () => tab.id === registry.get(tabs).active
  const { draft, stale } = await req("GET /drafts/:id", { params: { id } })
  if (!current()) return
  const show = async (card: string, receiptId?: string) => {
    await fetchCards()
    const row = registry.get(cards).find((c) => c.id === card)
    if (!row) return notify.error(t("common.loadFailed"))
    if (current()) await editCard(row.id, "card", receiptId ? { summary: draft.summary, id: receiptId } : undefined)
  }
  if (draft.openedCard) return show(draft.openedCard)
  if (stale) return notify.error(t("chat.conflictWrite"))
  const apply = async () => {
    const { card, receipt } = await req("POST /drafts/:id/open", { params: { id } })
    await show(card, receipt?.receipt.id)
  }
  if (!draft.base) return apply()
  ask(t("chat.applyDraft", { card: draft.base.card }), () => void apply().catch(report), "chat.openDraft", "primary")
}

export const OpenDraft = (props: { id: string }) => (
  <Button
    class="btn sm self-start"
    pendingAnnouncement={t("common.loading")}
    onClick={() => openDraft(props.id).catch(report)}
  >
    {t("chat.openDraft")}
  </Button>
)
