// The workspace's four tiles (side.tsx), two by two: who the player is and the writing pack in force, each a way to
// where it is chosen (dialogs.tsx, play-sheet.tsx), the prompt tree of what is played, and the workshop with the card on
// its desk.
import type { JSX } from "@solidjs/web"
import type { CardRow } from "@effect-tavern/runtime/src/library.ts"
import { latest } from "solid-js"
import { read } from "./bridge.ts"
import { card as cardAtom } from "./card-view.ts"
import { openPicker } from "./dialogs.tsx"
import { t } from "./i18n.ts"
import { Stack, Swatch, User, Workshop } from "./icons.tsx"
import { personas } from "./library.ts"
import { packLine } from "./pack.ts"
import { editCard } from "./pages.ts"
import { play as playAtom } from "./play-choices.ts"
import { openPlaySheet } from "./play-sheet.tsx"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { personaLine } from "./stories.ts"
import { focusCard, page } from "./tab-state.ts"
import { pickPage } from "./workspace-pages.ts"

/** A tile: what it is over what it holds, current on the page it opens, which it leaves again (workspace-pages.ts). */
const Tool = (props: {
  icon: JSX.Element
  label: string
  value: string
  disabled: boolean
  current?: boolean
  /** It opens a sheet over the page, not a page. */
  popup?: boolean
  onClick: () => void
}) => (
  <button
    type="button"
    class="tile row"
    disabled={props.disabled}
    aria-current={props.current ? "page" : undefined}
    aria-haspopup={props.popup ? "dialog" : undefined}
    onClick={() => props.onClick()}
  >
    <span class="lbl">
      {props.icon}
      <span>{props.label}</span>
    </span>
    <span class="val">{props.value}</span>
  </button>
)

export const WorkspaceTools = (props: {
  /** The workspace's card, once the shelf has it. */
  card: CardRow | undefined
  /** Goes to a page, the sidebar leaving the eye. */
  leaveFor: (go: () => unknown) => Promise<void>
  /** Opens a sheet over the page, the sidebar leaving the eye. */
  openSheet: (go: () => void) => void
}) => {
  const at = read(focusCard)
  const pg = read(page)
  const play = read(playAtom)
  const view = read(cardAtom)
  const people = read(personas)
  const toPage = (kind: "prompt-tree" | "manuscript", go: (id: NonNullable<ReturnType<typeof at>>) => unknown) => {
    const id = at()
    if (id !== null) void props.leaveFor(() => pickPage(kind, () => go(id)))
  }
  return (
    <div class="workspace-tools">
      <Tool
        icon={<User aria-hidden="true" />}
        label={t("common.persona")}
        value={personaLine(people(), play()?.choices.persona, view()?.cardPersonaLabel)}
        disabled={!play()}
        popup
        onClick={() => props.openSheet(openPicker)}
      />
      <Tool
        icon={<Swatch aria-hidden="true" />}
        label={t("side.writing")}
        value={packLine(play()?.pack)}
        disabled={!play()}
        popup
        onClick={() => props.openSheet(openPlaySheet)}
      />
      <Tool
        icon={<Stack aria-hidden="true" />}
        label={t("side.promptTree")}
        value={t("side.promptTreeHint")}
        disabled={at() === null}
        current={latest(pg) === "prompt-tree"}
        onClick={() => toPage("prompt-tree", (cardId) => previewFromPlay({ cardId }))}
      />
      <Tool
        icon={<Workshop aria-hidden="true" />}
        label={t("side.cardWorkshop")}
        value={t("side.cardWorkshopHint")}
        disabled={!props.card}
        current={latest(pg) === "manuscript"}
        onClick={() => toPage("manuscript", editCard)}
      />
    </div>
  )
}
