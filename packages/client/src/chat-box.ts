// The free chat's box as its composer works it, wherever it stands (Home, a draft, a conversation): what the active tab
// has typed and not sent, the way it goes, and what may wait for the turn in flight. A conversation's line is its own; a
// draft's, and Home's, is the tab's, so a line begun on Home carries into the draft.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { filled } from "@effect-tavern/runtime/src/prompt-input.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { lines, queued, setLine, setQueued } from "./chat-lines.ts"
import { sendFirst } from "./chat-pages.ts"
import { held, line, revision, run, running, sendLine } from "./chat-state.ts"
import { type ChatDraft, draftOf, emptyChatDraft, inputOf, isEmptyDraft } from "./prompt-draft.ts"
import { joinTexts } from "./text-attachments.ts"
import { activeOf, homeDrafts, setHomeDraft, tabs } from "./tab-state.ts"

export const box = Atom.make(
  (get): ChatDraft => {
    const { id, chat } = activeOf(get(tabs))
    return (typeof chat === "number" ? get(lines)[chat] : get(homeDrafts)[id]) ?? emptyChatDraft
  },
  { equals: (a, b) => a.text === b.text && a.attachments === b.attachments && a.refs === b.refs },
)
export const editBox = (patch: Partial<ChatDraft>): void => {
  const { id, chat } = activeOf(registry.get(tabs))
  const next = { ...registry.get(box), ...patch }
  if (typeof chat === "number") setLine(chat, next)
  else setHomeDraft(id, next)
}

/** The active conversation's waiting line. */
export const waiting = Atom.make((get) => {
  const { chat } = activeOf(get(tabs))
  return typeof chat === "number" ? get(queued)[chat] : undefined
})
/** A line may wait: the conversation has its turn in flight, no line waits yet, and the box revises nothing. A draft's
 *  first line has no conversation to wait on until the server names it. */
export const canWait = Atom.make(
  (get) => typeof activeOf(get(tabs)).chat === "number" && get(running) && !get(waiting) && !get(revision),
)

/** A migrated turn may carry a note, which the box does not show: revising its line keeps it. */
const inputAsRevised = (turn: ChatTurn, draft: ChatDraft) => ({
  ...(turn.input.note !== undefined && { note: turn.input.note }),
  ...inputOf(draft),
})

/** Sends the box; with a run going on, leaves it to wait. False when nothing went. */
export const sendBox = (): boolean => {
  const draft = registry.get(box)
  if (!filled(inputOf(draft))) return false
  const { chat } = activeOf(registry.get(tabs))
  if (typeof chat !== "number") {
    if (chat === "draft" && registry.get(running)) return false
    void sendFirst(inputOf(draft))
    return true
  }
  const h = registry.get(held)
  if (h?.id !== chat) return false
  if (registry.get(running)) {
    if (!registry.get(canWait)) return false
    setQueued(chat, { line: draft, parked: false })
    setLine(chat, emptyChatDraft)
    return true
  }
  const revised = registry.get(revision)
  const turn = revised && h.log.nodes.get(revised.node)
  void run(
    turn
      ? { kind: "edit", node: turn.id, input: inputAsRevised(turn, draft) }
      : { kind: "send", input: inputOf(draft) },
  )
  return true
}

const slot = () => {
  const { chat } = activeOf(registry.get(tabs))
  const next = registry.get(waiting)
  return typeof chat === "number" && next ? { chat, next } : undefined
}
/** The waiting line sent now, or let go once the run is over. */
export const releaseNext = (): void => {
  const s = slot()
  if (!s) return
  if (registry.get(running)) return setQueued(s.chat, { ...s.next, parked: false })
  setQueued(s.chat, null)
  void sendLine(s.next.line)
}
export const dropNext = (): void => {
  const s = slot()
  if (s) setQueued(s.chat, null)
}
/** The waiting line back in the box, before what has been typed since. */
export const takeNextBack = (): void => {
  const s = slot()
  if (!s) return
  const now = registry.get(box)
  const was = s.next.line
  setQueued(s.chat, null)
  editBox({
    text: [was.text, now.text].filter(Boolean).join("\n\n"),
    attachments: joinTexts(was.attachments, now.attachments),
    refs: [...was.refs, ...now.refs.filter((r) => !was.refs.some((b) => b.kind === r.kind && b.id === r.id))],
  })
}

/** ↑ in an empty box: the line sent last on this branch, whole. */
export const recallLast = (): boolean => {
  const last = registry.get(line).at(-1)
  if (!last || typeof activeOf(registry.get(tabs)).chat !== "number" || !isEmptyDraft(registry.get(box))) return false
  editBox(draftOf(last.input))
  return true
}
