// The workshop's keys on the card as a whole: its file, and its end.
import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Desk } from "./card-desk.ts"
import { askRemoveCard } from "./cards.tsx"
import { release } from "./held-assets.ts"
import { host } from "./host.ts"
import { t } from "./i18n.ts"
import { Export, Trash } from "./icons.tsx"
import { notify } from "./toast.ts"
import { Tip } from "./tooltip.tsx"
import { cardFile, saveUrl } from "./wire.ts"

/** The card's file, once the shelf holds what the page shows. */
export const ExportKey = (props: { id: CardId; desk?: Desk | null }) => (
  <a
    class="icon sm"
    href={cardFile(props.id)}
    download
    aria-label={t("cards.exportCard")}
    data-tip={t("cards.exportCard")}
    onClick={(e) => {
      const d = props.desk
      if (!host() && (!d || d.clean())) return
      e.preventDefault()
      const href = e.currentTarget.href
      void (async () => {
        if (d && !(await d.flush())) return
        await saveUrl(href)
      })().catch(() => notify.error(t("workshop.exportFailed")))
    }}
  >
    <Export />
  </a>
)

export const RemoveKey = (props: { id: CardId; title: string; desk?: Desk | null }) => (
  <Tip
    label={t("cards.removeCard")}
    class="icon sm"
    onClick={() => {
      const { id, desk } = props
      askRemoveCard(
        { id, title: props.title.trim() || id },
        {
          before: () => desk?.pause(),
          onRemoved: () => (desk?.letGo(), release("card", id)),
          onFail: () => notify.error(t("workshop.removeFailed")),
        },
      )
    }}
  >
    <Trash />
  </Tip>
)
