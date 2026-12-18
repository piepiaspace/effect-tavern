// The wire's events applied to the open story (`apply`), in the order the reader sees them: a turn's prose paced out
// at reading speed, and what follows it (a stage, the node landing, an error) held until the prose before it has
// played; with the turn's end put away (`settle`, `clear`, `dismiss`).
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { Revision } from "@effect-tavern/runtime/src/revision.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { registry } from "./atom.ts"
import { revising, withdraw } from "./composition.ts"
import { stories } from "./library.ts"
import { latest } from "./reading-line.ts"
import {
  revision as storyRevision,
  demanded,
  draft,
  error,
  type Id,
  log,
  lost,
  openStreams,
  runNode,
  runPlan,
  settling,
  stage,
  type Wire,
} from "./turn-state.ts"

// Playout: steady-rate backlog-paced buffer as one module-level queue.
// Deltas arrive in bursts (token groups, SSE coalescing); they append to a buffer and release in whole display units
// (Latin words, CJK graphemes with closing punctuation kept attached) at a smoothed rate targeting a ~0.4s cushion
// behind arrival. When the stream ends (or a post-prose event is waiting), the tail drains smoothly within ~0.3s.
// Idling resets the frame clock so waking after a pause never dumps a multi-frame burst.
// Playout pacing: nominal/floor speed (chars/s), cushion & end-drain (s), EMA K, frame dt bounds (s), backlog cap, blur-in settle (ms)
const segmenter = new Intl.Segmenter()
const [BASE_SPEED, MIN_SPEED_RATIO, BUFFER_TARGET, END_DRAIN] = [95, 0.4, 0.4, 0.3]
const [SMOOTH_K, FRAME_DT, MAX_DT, BACKLOG_CAP, REVEAL_SETTLE_MS] = [5, 1 / 60, 0.05, 400, 340]
const CLOSING_PUNCT = /^[.,!?;:)\]}"'，。！？；：、）】》」』”’…—~]+/
const LATIN_WORD = /^[A-Za-z0-9'_]+/
const WHITESPACE = /^[ \t]+|^\n+/

const nextUnitEnd = (buf: string, start: number): number => {
  const rest = buf.slice(start, start + 32)
  const ws = WHITESPACE.exec(rest)
  if (ws) return start + Math.min(ws[0].length, 4)
  const word = LATIN_WORD.exec(rest)
  let end = word
    ? start + Math.min(word[0].length, 24)
    : start + (segmenter.segment(rest)[Symbol.iterator]().next().value?.segment.length ?? 1)
  if (end < buf.length) {
    const punct = CLOSING_PUNCT.exec(buf.slice(end, end + 8))
    if (punct) end += Math.min(punct[0].length, 4)
  }
  return end
}

const play = {
  buf: "",
  head: 0,
  rate: 0,
  credit: 0,
  at: 0,
  lastEmitAt: undefined as number | undefined,
  frame: undefined as number | undefined,
  ended: true,
}
const queued = () => play.buf.length - play.head
const resetPlay = (ended = true) => {
  if (play.frame !== undefined) cancelAnimationFrame(play.frame)
  Object.assign(play, { buf: "", head: 0, rate: 0, credit: 0, at: 0, lastEmitAt: undefined, frame: undefined, ended })
}
/** Discard prose left from a stream that can no longer be resumed. */
export const discardQueuedProse = (): void => {
  held = []
  resetPlay()
}
let readerCovered = false
const hiddenPage = () => typeof document !== "undefined" && document.hidden
const suspended = () => hiddenPage() || readerCovered
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
const revealWaiting = (now = performance.now()): boolean =>
  play.lastEmitAt !== undefined && !suspended() && !reducedMotion() && now - play.lastEmitAt < REVEAL_SETTLE_MS
const needsRevealSettle = (e: Wire): boolean =>
  (e.kind === "stage" && settling(e.phase)) || (e.kind === "change" && e.node !== undefined)
/** Suspend 60fps playout while the reader is covered by a full-stage page (Timeline, Settings, etc.). */
export const setReaderCovered = (covered: boolean): void => {
  readerCovered = covered
  if (covered) flushHiddenProse()
}
const appendProse = (text: string) =>
  registry.update(draft, (d) => (d ? { ...d, text: d.text + text, thinking: undefined } : d))

const enqueue = (chunk: string) => {
  if (!registry.get(draft) || chunk.length === 0) return
  if (suspended()) {
    appendProse(chunk)
    return
  }
  play.buf += chunk
  play.frame ??= requestAnimationFrame(tick)
}
const tick = () => {
  play.frame = undefined
  drain()
  const pending = queued()
  if (pending === 0) {
    play.at = 0
    play.credit = 0
    if (held.length > 0) play.frame ??= requestAnimationFrame(tick)
    return
  }
  const now = performance.now()
  const waking = play.at === 0
  const dtSec = waking ? FRAME_DT : Math.min(Math.max((now - play.at) / 1000, 0), MAX_DT)
  const draining = play.ended || held.length > 0
  const target = draining
    ? Math.max(BASE_SPEED, pending / END_DRAIN)
    : Math.max(BASE_SPEED * MIN_SPEED_RATIO, pending / BUFFER_TARGET)
  if (play.rate === 0) play.rate = target
  else play.rate += (target - play.rate) * Math.min(1, dtSec * SMOOTH_K)

  play.credit += play.rate * dtSec
  if (waking && play.credit < 1) play.credit = 1

  const startHead = play.head
  while (play.head < play.buf.length && play.credit >= 1) {
    const end = nextUnitEnd(play.buf, play.head)
    play.credit -= end - play.head
    play.head = end
  }
  while (play.buf.length - play.head > BACKLOG_CAP) {
    play.head = nextUnitEnd(play.buf, play.head)
    play.credit = 0
  }

  play.at = now
  if (play.head > startHead) {
    const text = play.buf.slice(startHead, play.head)
    if (play.head >= play.buf.length) {
      play.buf = ""
      play.head = 0
    } else if (play.head >= 2048 && play.head * 2 >= play.buf.length) {
      play.buf = play.buf.slice(play.head)
      play.head = 0
    }
    play.lastEmitAt = now
    appendProse(text)
  }
  if (queued() > 0 || held.length > 0) play.frame ??= requestAnimationFrame(tick)
}

// An event that arrives while prose is still queued waits behind it, so the stage, the node and an
// error never overtake the prose on screen (a fast model ends narrate with a cushion still to play). Deltas flow while
// nothing waits; behind a waiting event they wait too, in order. Terminal settling/landing events also wait out the
// reveal settle window after the last emitted chunk so trailing `.prose-in` spans finish before switching to StaticBlock.
let held: Wire[] = []
let written: Id | null = null // the node the run in flight wrote pending, its draft streaming over it
const flows = (e: Wire) => e.kind === "delta"
export const apply = (e: Wire): void => {
  // An attach is a full snapshot of server state. Anything queued before the disconnect is stale, including
  // streamEnd and events held behind unplayed prose, so the snapshot must start a new playout immediately.
  if (e.kind === "attach") {
    held = []
    applyNow(e)
    return
  }
  if (suspended()) flushHiddenProse()
  if (held.length || (queued() > 0 && !flows(e)) || (needsRevealSettle(e) && revealWaiting())) {
    held.push(e)
    if (queued() === 0) play.frame ??= requestAnimationFrame(tick)
  } else {
    applyNow(e)
  }
}
const drain = () => {
  const now = performance.now()
  while (held.length && (queued() === 0 || flows(held[0])) && !(needsRevealSettle(held[0]) && revealWaiting(now)))
    applyNow(held.shift()!)
}
/** Flushes all queued prose and held terminal wire events immediately so callers see the committed log. */
export const flushPlayout = (): void => {
  if (queued() === 0 && !held.length && play.frame === undefined) return
  if (queued() > 0) appendProse(play.head === 0 ? play.buf : play.buf.slice(play.head))
  resetPlay(play.ended)
  drain()
}
/** Hidden or covered readers flush queued prose in one step without running the 60fps playout loop. */
export const flushHiddenProse = () => {
  if (!suspended()) return
  flushPlayout()
}
export const updateTimeline = (e: L.Change<Node> & { updated?: readonly Node[]; revision?: Revision }) => {
  if (e.revision !== undefined) registry.set(storyRevision, e.revision)
  registry.update(log, (l) => {
    const next = L.apply(l, e)
    const previous = l.head !== null && l.head !== next.head ? next.nodes.get(l.head) : undefined
    if (!e.updated?.length && !previous?.latestContext) return next
    const nodes = new Map(next.nodes)
    if (previous?.latestContext) {
      const { latestContext: _, ...historical } = previous
      nodes.set(previous.id, historical)
    }
    for (const n of e.updated ?? []) nodes.set(n.id, n)
    return { ...next, nodes }
  })
}

/** The open story's row in the listing as its stream says (a stage, or the turn over): the server writes `busy` too,
 *  but the client reads it again only at a stream's end or the sidebar's poll, and a tab's dot must not wait. A story
 *  left mid-turn keeps its row as it was until the next listing. */
export const running = (phase: Phase | null): void =>
  registry.update(stories, (l) =>
    l?.current == null
      ? l
      : { ...l, stories: l.stories.map((s) => (s.id === l.current && s.busy !== phase ? { ...s, busy: phase } : s)) },
  )
const applyNow = (e: Wire): void => {
  switch (e.kind) {
    case "streamEnd":
      // the stage goes first: a read below flushes, and a demand released while its stage still showed would read as
      // a turn in flight and unmount the head's `latest` views
      registry.set(stage, null)
      registry.set(runNode, null)
      if (!registry.get(error)) {
        registry.set(demanded, null)
        // the run ended with a draft nothing landed (withdrawn before its node was written): the line back in its box
        if (registry.get(draft)) {
          withdraw()
          clearDraft()
        }
      }
      running(null)
      return
    case "plan": // the plan the turn froze: what the story runs until the run is over (turn-state.ts `storyPlan`)
      registry.set(runPlan, e.plan)
      return
    case "attach":
      // the turn as it stands: its prose so far drawn at once, the live deltas playing on from there (the switch here
      // reset the playout, so the loop is told the prose is still coming). `fresh` is the server's: an act's line that
      // fails from here goes back in the box, a swipe's or an edit's is already on its node. Re-attached after a lost
      // stream (turn.ts), the playout of the stream before starts over here too.
      resetPlay()
      registry.set(draft, e.draft)
      registry.set(stage, e.phase)
      registry.set(runNode, e.node ?? null)
      written = e.node !== undefined && registry.get(log).nodes.get(e.node)?.proseStatus === "pending" ? e.node : null
      running(e.phase)
      if (e.phase === "narrate") play.ended = false
      return
    case "stage": {
      registry.set(stage, e.phase)
      running(e.phase)
      // A narrate names where its prose streams: the run's own draft (an act's line, its invocations) over the node it
      // wrote pending; a passage, its draft landed, starts a new draft under its parent. A narrate without a target
      // (session.ts prefill resume) and appends to the prose already written.
      if (e.phase === "narrate") {
        const target = e.draft
        if (target) {
          resetPlay()
          const open = registry.get(draft)
          const fresh = { parent: target.parent, input: target.input, text: "" }
          registry.set(draft, open ? { ...open, text: "", thinking: undefined } : fresh)
        }
        play.ended = false
      }
      if (settling(e.phase)) play.ended = true // the prose is complete: the queue plays out
      return
    }
    case "delta":
      if (e.part.type === "reasoning-delta") {
        const d = registry.get(draft)
        if (d && !d.thinking && !d.text) registry.update(draft, (cur) => (cur ? { ...cur, thinking: true } : cur))
      }
      if (e.part.type === "text-delta") enqueue(e.part.text)
      return
    case "change": {
      const id = e.node?.id
      const amended = id !== undefined && id !== written && registry.get(log).nodes.has(id) // its pending node lands new
      updateTimeline(e)
      written = e.node?.proseStatus === "pending" ? e.node.id : id === written ? null : written
      if (id !== undefined && registry.get(openStreams)) registry.set(runNode, id)
      // written before its first call: the draft streams on over it until it lands (App.tsx draws it in its place)
      if (id !== undefined && id === written) return
      if (id !== undefined || !registry.get(draft)) {
        // Later record amendments can already be queued behind this node.
        landDraft(!amended)
        if (!registry.get(openStreams)) {
          registry.set(stage, null)
          running(null)
        }
      }
      return
    }
    case "error": {
      resetPlay()
      const phase =
        e.phase ??
        registry.get(stage) ??
        (registry.get(latest)?.node.stages?.record?.status === "failed" ? "record" : undefined)
      const { kind: _, phase: __, ...failure } = e
      registry.set(error, {
        ...failure,
        ...(phase && { phase }),
        ...(registry.get(runNode) !== null && { node: registry.get(runNode)! }),
      })
      registry.set(stage, null)
      registry.set(runNode, null)
      running(null)
      withdraw()
      return
    }
  }
}

const clearDraft = (): void => {
  resetPlay()
  registry.set(draft, null)
  registry.set(lost, false)
}
const landDraft = (revision: boolean): void => {
  clearDraft()
  if (revision) registry.set(revising, null)
  registry.set(error, null)
}
const clearTurn = (): void => {
  held = []
  written = null
  registry.set(runPlan, null)
  registry.set(stage, null)
  registry.set(runNode, null)
  registry.set(demanded, null)
}
/** A withdrawn draft leaves its revision in the composer. */
export const clear = (): void => {
  clearTurn()
  clearDraft()
}
/** The story was left or the server confirmed that its turn ended. */
export const settle = (revision = true): void => {
  clearTurn()
  landDraft(revision)
}
/** The ghost of a failed turn put away. */
export const dismiss = (): void => {
  registry.set(demanded, null)
  registry.set(draft, null)
  registry.set(error, null)
}
