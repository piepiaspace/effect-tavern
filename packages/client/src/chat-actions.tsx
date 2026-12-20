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
import { fetchCards } from "./wire.ts"

const report = (error: unknown) =>
  notify.error(
    t(
      error instanceof Error && "code" in error && error.code === "conflict"
        ? "chat.conflictWrite"
        : "common.actionFailed",
    ),
  )
const undo = async (id: string, done: () => void) => {
  await req("POST /receipts/:id/undo", { params: { id } })
  done()
}

export const Undo = (props: { id: string }) => {
  const [undone, setUndone] = createSignal<string>()
  return (
    <Button
      class="btn sm ghost self-start"
      pendingAnnouncement={t("common.loading")}
      disabled={undone() === props.id}
      onClick={() => {
        const id = props.id
        return undo(id, () => setUndone(id)).catch(report)
      }}
    >
      {undone() === props.id ? t("chat.undone") : t("chat.undo")}
    </Button>
  )
}

const openDraft = async (id: string) => {
  const tab = activeOf(registry.get(tabs))
  const current = () => tab === activeOf(registry.get(tabs))
  const { draft, stale } = await req("GET /drafts/:id", { params: { id } })
  if (!current()) return
  const show = async (card: string) => {
    await fetchCards()
    const row = registry.get(cards).find((c) => c.id === card)
    if (!row) return notify.error(t("common.loadFailed"))
    if (current()) await editCard(row.id)
  }
  if (draft.openedCard) return show(draft.openedCard)
  if (stale) return notify.error(t("chat.conflictWrite"))
  const apply = async () => {
    const { card, receipt } = await req("POST /drafts/:id/open", { params: { id } })
    if (receipt)
      notify.success(draft.summary, {
        action: {
          label: t("chat.undo"),
          onAction: () => undo(receipt.receipt.id, () => notify.success(t("chat.undone"))).catch(report),
        },
      })
    await show(card)
  }
  if (!draft.base) return apply()
  ask(t("chat.applyDraft", { card: draft.base.card }), () => void apply().catch(report), "chat.openDraft")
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
