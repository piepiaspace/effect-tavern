// The workspace's four tiles (side.tsx), two by two: who the player is, the writing in force, the prompt tree of the
// card's story, and the workshop with the card on its desk.
import type { JSX } from "@solidjs/web"
import type { CardRow } from "@effect-tavern/runtime/src/library.ts"
import { createMemo, latest } from "solid-js"
import { read } from "./bridge.ts"
import { card as cardAtom } from "./card-view.ts"
import { openPicker } from "./dialogs.tsx"
import { t } from "./i18n.ts"
import { Stack, User, Workshop, Write } from "./icons.tsx"
import { packs, personas, stories } from "./library.ts"
import { writingLine } from "./pack.ts"
import { editCard, open } from "./pages.ts"
import { openPromptTree } from "./prompt-tree-state.ts"
import { canPickPersona, personaLine } from "./stories.ts"
import { focusCard, page } from "./tab-state.ts"
import { pickPage } from "./workspace-pages.ts"

/** A tile: what it is over what it holds, current on the page it opens, which it leaves again (workspace-pages.ts). */
const Tool = (props: {
  icon: JSX.Element
  label: string
  value: string
  disabled: boolean
  current?: boolean
  onClick: () => void
}) => (
  <button
    type="button"
    class="tile row"
    disabled={props.disabled}
    aria-current={props.current ? "page" : undefined}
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
  const lib = read(stories)
  // the story the prompt tree previews from here: the open one when it is this card's, else the card's first
  const playStory = () => {
    const own = (lib()?.stories ?? []).filter((s) => s.card === at())
    return (own.find((s) => s.id === lib()?.current) ?? own[0])?.id
  }
  // who the player is here (the open story's persona, else the card's default), and the writing in force: a change
  // rewrites the cached prefix, no new story
  const view = read(cardAtom)
  const people = read(personas)
  const allPacks = read(packs)
  const writing = createMemo(() => writingLine(view()?.pack, allPacks()))
  const toPromptTree = () => {
    const cardId = at()
    if (cardId) openPromptTree({ owner: "play", cardId, storyId: playStory() })
  }
  const toWorkshop = () => {
    const id = at()
    if (id !== null) void props.leaveFor(() => pickPage("manuscript", () => editCard(id)))
  }
  return (
    <div class="workspace-tools">
      <Tool
        icon={<User aria-hidden="true" />}
        label={t("common.persona")}
        value={personaLine(people(), view(), at())}
        disabled={!canPickPersona(view(), at())}
        onClick={() => props.openSheet(openPicker)}
      />
      <Tool
        icon={<Write aria-hidden="true" />}
        label={t("side.writing")}
        value={writing()}
        disabled={at() === null}
        current={latest(pg) === "writing"}
        onClick={() => void props.leaveFor(() => pickPage("writing", () => open("writing")))}
      />
      <Tool
        icon={<Stack aria-hidden="true" />}
        label={t("side.promptTree")}
        value={t("side.promptTreeHint")}
        disabled={playStory() === undefined}
        current={latest(pg) === "prompt-tree"}
        onClick={() => void props.leaveFor(() => pickPage("prompt-tree", toPromptTree))}
      />
      <Tool
        icon={<Workshop aria-hidden="true" />}
        label={t("side.cardWorkshop")}
        value={t("side.cardWorkshopHint")}
        disabled={!props.card}
        current={latest(pg) === "manuscript"}
        onClick={toWorkshop}
      />
    </div>
  )
}
