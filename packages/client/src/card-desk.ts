// One card on the workshop's desk (workshop.tsx): its manuscript as typed, and the saves that carry it to the shelf.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { threeWayMerge } from "@effect-tavern/runtime/src/catalog/merge.ts"
import { normalizedAsset, revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { cardOf, manuscriptOf, same, type Manuscript } from "./manuscript.ts"
import { cardDiagnostics } from "./response.ts"
import { saveCard, wholeCard } from "./wire.ts"
import type { UnsavedStanding } from "./workshop-diagnostics.tsx"

export const DELAY = 800
/** What the page has to say of its saves: nothing, unless one did not go through. */
export type Standing = { is: "clean" } | UnsavedStanding
export const standingOf = (e: unknown): Standing => {
  const code = e instanceof Error && "code" in e ? e.code : undefined
  if (code === "card-invalid") return { is: "refused", diagnostics: cardDiagnostics(e) }
  return code === "card-changed" ? { is: "changed", diagnostics: cardDiagnostics(e) } : { is: "failed" }
}

/** `incoming` over `current`, the shelf's; a conflict is told by its place and what the shelf holds there. */
const reconcile = (base: Card, current: Card, incoming: Card) => {
  const merged = threeWayMerge(
    normalizedAsset("card", base),
    normalizedAsset("card", current),
    normalizedAsset("card", incoming),
  )
  if (!merged.ok)
    throw Object.assign(new Error("card-changed"), {
      code: "card-changed",
      diagnostics: merged.conflicts.map(({ kind, path, ours }) => ({
        rule: kind,
        path,
        message: typeof ours === "string" ? ours : (JSON.stringify(ours) ?? ""),
      })),
    })
  return merged.value as unknown as Card
}

const revisionOf = (card: Card) => revisionHash(normalizedAsset("card", card))

/** One card on the desk. `read` is the card as this page read it, never moved: every save is that card with the
 *  manuscript written into it, so what the page does not show cannot drift however many saves there are. `shelf` is
 *  the card as the shelf holds it by this page's last save and `rev` its revision, which the next save is written
 *  from. A write waits `DELAY` for the next one; saves go one after another, each of the manuscript as it is by then.
 *  A save that would change nothing is not sent, so a page nothing was typed on never saves. `wrote` hears each write
 *  the shelf took, the one moment its checkpoint standing can move. */
export const desk = (read: Card, at: string, say: (s: Standing) => void, wrote: () => void) => {
  let [manuscript, shelf, rev] = [manuscriptOf(read), read, at]
  // Keep the local manuscript baseline separate from the last acknowledged server value.
  // Subsequent keystrokes must not undo changes incorporated while the previous PUT was in flight.
  let acknowledged = read
  // The revision of what the page shows: a save that merged in what it does not show leaves it behind `rev`.
  let shown = at
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<boolean> = Promise.resolve(true)
  let [failed, letGone, running] = [false, false, 0]
  /** Now, not after the delay; true when the shelf holds what the page shows. `last`: on the way out of the window. */
  const save = (last = false): Promise<boolean> => {
    clearTimeout(timer)
    timer = undefined
    if (letGone) return Promise.resolve(true)
    running++
    return (queue = queue
      .then(async () => {
        if (letGone) return true
        const next = cardOf(read, manuscript)
        if (same(next, shelf)) {
          if (failed) say({ is: "clean" }) // text put back as the shelf holds it takes the notice with it
          failed = false
          return true
        }
        try {
          let candidate = shelf === acknowledged ? next : reconcile(shelf, acknowledged, next)
          try {
            rev = await saveCard(candidate, rev, last)
          } catch (e) {
            if (standingOf(e).is !== "changed") throw e
            const fresh = await wholeCard(next.id)
            candidate = reconcile(acknowledged, fresh.card, candidate)
            rev = await saveCard(candidate, fresh.rev, last)
          }
          if (candidate === next || revisionOf(candidate) === revisionOf(next)) shown = rev
          acknowledged = candidate
          shelf = next
          if (failed) say({ is: "clean" })
          failed = false
          wrote()
        } catch (e) {
          failed = true
          say(standingOf(e))
        }
        return !failed
      })
      .finally(() => running--))
  }
  return {
    read,
    manuscript: () => manuscript,
    /** The revision the page shows, which the shelf has left where a save merged in another's changes. */
    rev: () => shown,
    write: (next: Manuscript) => {
      manuscript = next
      clearTimeout(timer)
      timer = setTimeout(() => void save(), DELAY)
    },
    save,
    async flush() {
      let edited: Manuscript
      do {
        edited = manuscript
        if (!(await save())) return false
      } while (edited !== manuscript)
      return true
    },
    settle: async () => {
      await queue
    },
    clean: () => timer === undefined && running === 0 && !failed && same(cardOf(read, manuscript), shelf),
    pause: () => (clearTimeout(timer), (timer = undefined)),
    /** The page's text given up: what is on the shelf stands, and a save still waiting writes nothing. */
    letGo: () => ((letGone = true), clearTimeout(timer), (timer = undefined)),
  }
}
export type Desk = ReturnType<typeof desk>
