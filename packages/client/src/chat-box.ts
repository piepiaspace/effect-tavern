// The free chat's box as its composer works it, wherever it stands (Home, a draft, a conversation, beside the workshop):
// what is typed and not sent, the way it goes, and what may wait for the turn in flight. A conversation's line is its
// own; a draft's, and Home's, is the tab's (tab-state.ts `draftKeyOf`), so a line begun on Home carries into the draft.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { filled, type PromptRef } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { dropDraft, lines, moveDraftSettings, queued, setDraftSettings, setLine, setQueued } from "./chat-lines.ts"
import { holdsDraft, onChat, sendFirst, talkHere } from "./chat-pages.ts"
import { held, line, outgoing, revision, run, running, sendLine } from "./chat-state.ts"
import { cards, cardTitle } from "./library.ts"
import { type ChatDraft, draftOf, emptyChatDraft, inputOf, isEmptyDraft } from "./prompt-draft.ts"
import { refKey } from "./prompt-refs.ts"
import { joinTexts } from "./text-attachments.ts"
import { activeOf, conversationOf, draftKeyOf, homeDrafts, setHomeDraft, type Tab, tabs } from "./tab-state.ts"
import { add, edit } from "./tabs.ts"
import { flushDesk } from "./workshop-desk.ts"

/** The conversation on the stage, and what its line is kept under while it has none. */
const placeOf = (t: Tab) => ({ chat: conversationOf(t), key: draftKeyOf(t) })
const place = () => placeOf(activeOf(registry.get(tabs)))

export const box = Atom.make(
  (get): ChatDraft => {
    const { chat, key } = placeOf(activeOf(get(tabs)))
    return (typeof chat === "number" ? get(lines)[chat] : get(homeDrafts)[key]) ?? emptyChatDraft
  },
  { equals: (a, b) => a.text === b.text && a.attachments === b.attachments && a.refs === b.refs },
)
export const editBox = (patch: Partial<ChatDraft>): void => {
  const { chat, key } = place()
  const next = { ...registry.get(box), ...patch }
  if (typeof chat === "number") setLine(chat, next)
  else setHomeDraft(key, next)
}

/** The conversation's waiting line. */
export const waiting = Atom.make((get) => {
  const chat = conversationOf(activeOf(get(tabs)))
  return typeof chat === "number" ? get(queued)[chat] : undefined
})
/** A line may wait: the conversation has its turn in flight, no line waits yet, and the box revises nothing. A draft's
 *  first line has no conversation to wait on until the server names it. */
export const canWait = Atom.make(
  (get) => typeof conversationOf(activeOf(get(tabs))) === "number" && get(running) && !get(waiting) && !get(revision),
)

/** A migrated turn may carry a note, which the box does not show: revising its line keeps it. */
const inputAsRevised = (turn: ChatTurn, draft: ChatDraft) => ({
  ...(turn.input.note !== undefined && { note: turn.input.note }),
  ...inputOf(draft),
})

const go = (): boolean => {
  const draft = registry.get(box)
  if (!filled(inputOf(draft))) return false
  const { chat } = place()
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
let saving = false
/** Sends the box; with a run going on, leaves it to wait. False when nothing went. Beside a card with something unsaved
 *  it goes once the card is saved, and stays in the box when that failed. */
export const sendBox = (): boolean => {
  if (saving || !filled(inputOf(registry.get(box)))) return false
  const saved = registry.get(running) ? undefined : flushDesk() // a line that waits: chat-state.ts `sendLine`
  if (!saved) return go()
  const from = place()
  saving = true
  void saved
    .then((ok) => {
      const at = place()
      if (ok && at.chat === from.chat && at.key === from.key) go()
    })
    .finally(() => (saving = false))
  return true
}

const slot = () => {
  const { chat } = place()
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

/** The card reference the workshop last followed for each persisted chat/draft box. */
const FOLLOWED = "workshop-followed-card"
const followed = new Map<string, string>()
const followedKey = () => {
  const { chat, key } = place()
  return typeof chat === "number" ? `chat:${chat}` : `draft:${key}`
}
const readFollowed = (key = followedKey()): string | undefined => {
  if (followed.has(key)) return followed.get(key)
  try {
    const all = JSON.parse(localStorage.getItem(FOLLOWED) ?? "{}") as Record<string, string>
    const id = all[key]
    if (id) followed.set(key, id)
    return id
  } catch {
    return undefined
  }
}
const writeFollowed = (id: string | undefined, key = followedKey()): void => {
  if (id) followed.set(key, id)
  else followed.delete(key)
  try {
    const all = JSON.parse(localStorage.getItem(FOLLOWED) ?? "{}") as Record<string, string>
    if (id) all[key] = id
    else delete all[key]
    localStorage.setItem(FOLLOWED, JSON.stringify(all))
  } catch {
    // persistence is best effort
  }
}
/** The cards the conversation spoke of last, the line on its way among them. */
const spokenOf = (): readonly PromptRef[] => {
  if (registry.get(held)?.id !== place().chat) return []
  const sent = [...registry.get(line).map((n) => n.input.refs), registry.get(outgoing)?.line.refs]
  return sent.map((refs) => (refs ?? []).filter((r) => r.kind === "card")).findLast((refs) => refs.length > 0) ?? []
}
const nameCard = (card: PromptRef): void => {
  const { refs } = registry.get(box)
  const previous = readFollowed()
  const own = refs.filter((r) => !(r.kind === "card" && r.id === previous))
  if ([...own, ...spokenOf()].some((r) => refKey(r) === refKey(card))) {
    if (own.length < refs.length) editBox({ refs: own })
    return
  }
  writeFollowed(card.id)
  editBox({ refs: [...own, card] })
}
/** Another card on the workshop's stage: a talk that has a card in it goes on about this one. */
export const followCard = (card: PromptRef): void => {
  if (readFollowed() || spokenOf().length) nameCard(card)
}
/** Agent beside the workshop: the conversation already there, else a draft of its own, with the card named in its box. */
export const talkBeside = (say: { readonly card?: PromptRef } = {}): void => {
  if (!talkHere()) draftBeside()
  if (say.card) nameCard(say.card)
}
/** The workshop's own draft beside it, with what was left in it; an untouched one is Agent's. */
const draftBeside = (): void => {
  edit({ beside: "draft" })
  const { key } = place()
  if (!holdsDraft(key)) setDraftSettings(key, { mode: "agent" })
}
/** A new conversation beside the workshop, about the card on its stage; one with nothing sent yet is new already. */
export const newBeside = (): void => {
  if (place().chat !== "draft") draftBeside()
  const id = activeOf(registry.get(tabs)).card
  const row = registry.get(cards).find((c) => c.id === id)
  if (row) nameCard({ kind: "card", id: row.id, label: cardTitle(row) ?? row.id })
}
/** Another conversation beside the workshop, the tab's address as it was. What was unsent in the one left stays there. */
export const showBeside = (id: StoryId): void => edit({ beside: id })

/** A draft's first line is on its way and has no conversation yet: until it has, the draft can go nowhere. */
export const opening = Atom.make((get) => conversationOf(activeOf(get(tabs))) === "draft" && get(running))
/** The conversation beside the workshop on the whole stage, in this tab. A draft takes what it holds along; where the
 *  tab's own box holds something else unsent, it goes to a tab of its own instead. */
export const expandBeside = (): Promise<void> => {
  const t = activeOf(registry.get(tabs))
  const { chat, key: from } = place()
  if (chat === null || registry.get(opening)) return Promise.resolve()
  if (chat !== "draft" || from === t.id) return onChat(chat, { beside: undefined })
  const line = registry.get(homeDrafts)[from]
  const card = readFollowed(`draft:${from}`)
  const carry = (to: number): void => {
    if (line) setHomeDraft(to, line)
    moveDraftSettings(from, to)
    writeFollowed(card, `draft:${to}`)
    writeFollowed(undefined, `draft:${from}`)
    dropDraft(from)
  }
  if (!holdsDraft(t.id)) {
    carry(t.id)
    return onChat("draft", { beside: undefined })
  }
  edit({ beside: undefined })
  const there = add("chat")
  carry(activeOf(registry.get(tabs)).id)
  return there
}

/** ↑ in an empty box: the line sent last on this branch, whole. */
export const recallLast = (): boolean => {
  const last = registry.get(line).at(-1)
  if (!last || typeof place().chat !== "number" || !isEmptyDraft(registry.get(box))) return false
  editBox(draftOf(last.input))
  return true
}
