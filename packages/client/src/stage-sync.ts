import type { Page } from "./tab-state.ts"
// When the active stage's card view and timeline are read again after an asset write (a pack, a card, a persona, a
// player's row, a story's pick): the one place that decides it, by what the page on top draws. A covered workbench
// (Tier 0) reads nothing and owes the card; the card page and the writing page (Tier 1) read the card once the writes
// on their way have all landed and owe the timeline when its key moved; the reader's own pages (Tier 2) read the card,
// then the nodes when the key moved or were owed. A page or tab moving onto Tier 1/2 makes up what is owed (`reveal`).
// Whether the timeline moved is the server's word (`CardView.timelineKey`, compared with `!==` and nothing else). Every
// read of the card or the nodes, whoever sends it, settles what it covers (`cardRead`, `nodesRead`), so a navigation's
// own read is never sent twice. The reads, the tier and the view are handed in (wire.ts builds the live one), so the
// logic runs without a browser (test/stage-sync.node.test.ts).

export type PageKind = Exclude<Page, object> | "inspect" | "calls"
export type StageTier = 0 | 1 | 2

/** Every page's tier: a page added to `Page` without one does not compile. */
export const PAGE_TIER: Record<PageKind, StageTier> = {
  home: 0,
  chat: 0, // a free chat draws no card (#352)
  calls: 0,
  settings: 0,
  workshop: 0,
  manuscript: 0,
  "prompt-tree": 0, // sends its own POST /preview once writesLanded()
  card: 1,
  writing: 1,
  reader: 2,
  timeline: 2,
  status: 2,
  inspect: 2,
}
export const kindOf = (p: Page): PageKind => (typeof p !== "object" ? p : "inspect" in p ? "inspect" : "calls")
export const tierOf = (p: Page): StageTier => PAGE_TIER[kindOf(p)]

/** What the timeline check reads of a card view. */
export type TimelineMark = { readonly id: string; readonly timelineKey: string }

export interface StageDeps {
  /** The tier of the active tab's page now. */
  tier: () => StageTier
  /** The card view held now, null when none. */
  view: () => TimelineMark | null
  /** The card of the active tab's story, null when the tab has no story (a card's page before Begin has no nodes). */
  storyCard: () => string | null
  /** The active tab's card read again; true when it landed on the tab it was for. */
  readCard: () => Promise<boolean>
  /** The active story's nodes read again; true when they landed on the story they were for. */
  readNodes: () => Promise<boolean>
}

export const createStageSync = (d: StageDeps) => {
  let clock = 0
  let staleCard = 0 // the clock of the last write the card view has not been read since (0: none)
  let basis: TimelineMark | null = null // the view held when the card went stale: what the next read is compared with
  let staleNodes = 0 // the same for the nodes
  let nodesSince = 0 // the clock at which the newest landed nodes read began
  let pending = 0 // writes reported and not yet landed
  let busy = false
  let waiting: (() => void)[] = []

  const markCard = () => {
    if (!staleCard) basis = d.view()
    staleCard = ++clock
    // a view of another card (browsed over the story) says nothing of the story's timeline: its nodes are owed
    const own = d.storyCard()
    if (own !== null && d.view()?.id !== own) staleNodes = Math.max(staleNodes, staleCard)
  }
  /** A card read beginning: the returned call, made once its view is in the atom, settles the writes before it. A
   *  key that moved, or a view that cannot be compared (none held, another card), leaves the nodes owed. */
  const cardRead = (): (() => void) => {
    const at = ++clock
    return () => {
      if (!staleCard || staleCard > at) return
      const next = d.view()
      const moved = next && (basis === null || basis.id !== next.id || basis.timelineKey !== next.timelineKey)
      if (moved && nodesSince < staleCard) staleNodes = Math.max(staleNodes, staleCard) // unless already read since
      staleCard = 0
      basis = null
    }
  }
  /** A nodes read beginning: the returned call, made once they are in the log, settles what was owed before it. */
  const nodesRead = (): (() => void) => {
    const at = ++clock
    return () => {
      nodesSince = Math.max(nodesSince, at)
      if (staleNodes && staleNodes < at) staleNodes = 0
    }
  }
  const settle = async (): Promise<void> => {
    if (d.tier() === 0) return
    if (staleCard) {
      const landed = cardRead()
      if (await d.readCard()) landed()
    }
    if (staleNodes && d.tier() === 2 && d.storyCard() !== null) {
      const landed = nodesRead()
      if (await d.readNodes()) landed()
    }
  }
  /** One settle at a time, none while a write is still out: the waiters of every write that landed meanwhile are
   *  answered by the one settle that begins after the last of them. */
  const kick = async (): Promise<void> => {
    if (busy || pending > 0 || !waiting.length) return
    busy = true
    const batch = waiting
    waiting = []
    try {
      await settle()
    } catch {
      // a failed read leaves what it would have settled owed: the next write or reveal reads again
    } finally {
      busy = false
      for (const done of batch) done()
      void kick()
    }
  }
  const run = (): Promise<void> =>
    new Promise<void>((resolve) => {
      waiting.push(resolve)
      void kick()
    })

  return {
    /** An asset write, reported as it is sent (before any await, so a later one counts as queued). Resolves with its
     *  value once the read that covers it has landed on the page it was sent from; on Tier 0 once it has landed and
     *  the card is owed. A failed write rejects and owes nothing. */
    wrote<T>(write: Promise<T>): Promise<T> {
      pending++
      return write.then(
        async (value) => {
          pending--
          markCard()
          if (d.tier() === 0) void kick()
          else await run()
          return value
        },
        (e: unknown) => {
          pending--
          void kick()
          throw e
        },
      )
    },
    /** The page on top now draws what it did not: read what is owed for it, nothing when nothing is. */
    reveal: run,
    cardRead,
    nodesRead,
  }
}
export type StageSync = ReturnType<typeof createStageSync>
