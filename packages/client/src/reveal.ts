// The native reader's prose drawn at reading speed (App.tsx `Draft`). The store has a run's prose the moment it arrives
// (story-events.ts); this is how far the reader has drawn it. `shownDraft` is the draft as the reader shows it, read
// from the store and from `drawn`, the one thing time writes: each frame takes the text a step on in whole display
// units (Latin words, CJK graphemes with closing punctuation kept attached) at a smoothed rate targeting a ~0.4s cushion
// behind arrival, the tail drained within ~0.3s once the prose is complete. When the run's node lands before the reader
// has caught up, `shownDraft` stays as the draft until it has, and a little longer while the last units blur in
// (`.prose-in`), then gives the turn's place to the node. A run that failed or lost its stream, reduced motion, a
// covered reader (by its next frame) or a hidden page draws at once. Nothing here holds back the story: views, keys and
// the node read the store, and only frames and the page's own events write here.
import type * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { draft, draftText, error, log, lost, settling, stage, type Draft, type DraftMeta } from "./turn-state.ts"

// nominal/floor speed (chars/s), cushion & end-drain (s), EMA K, frame dt bounds (s), backlog cap, blur-in settle (ms)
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

/** What the reader has drawn of a run: its draft as last seen, the text drawn, whether it is done (its node landed
 *  and drawn, or gone), and the head as it stood when the run began (`over`), which is never what the run landed. */
interface Drawn {
  readonly base: DraftMeta | null
  readonly text: string
  readonly done: boolean
  readonly over?: Node | undefined
}
const drawn = Atom.make<Drawn>({ base: null, text: "", done: true })

const sameRun = (a: DraftMeta, b: DraftMeta) => a.parent === b.parent && a.input === b.input
const headOf = (l: L.Log<Node>) => (l.head !== null ? l.nodes.get(l.head) : undefined)
/** A run's drawing begun over the line as it stands. */
const begun = (d: DraftMeta, text = ""): Drawn => ({ base: d, text, done: false, over: headOf(registry.get(log)) })
/** The node a run wrote, once it stands on the line: a head the run did not begin over, under the run's parent, its
 *  prose settled. A run that wrote nothing (withdrawn, refused) leaves the head it began over, which is no landing. */
const landedNode = (l: L.Log<Node>, c: Drawn): Node | undefined => {
  const node = headOf(l)
  return node && node !== c.over && node.parent === c.base?.parent && node.proseStatus !== "pending" ? node : undefined
}
/** What of `drawn` still stands in `text`: the text written over from its start is drawn from where the two agree. */
const agreed = (shown: string, text: string): string => {
  if (text.startsWith(shown)) return shown
  let k = 0
  while (k < shown.length && shown[k] === text[k]) k++
  return shown.slice(0, k)
}
const reducedQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null
let isReducedMotion = reducedQuery?.matches ?? false
reducedQuery?.addEventListener?.("change", (e) => {
  isReducedMotion = e.matches
})
const reducedMotion = () => isReducedMotion

/** The same draft as last shown, when nothing of it moved (a delta the reader has not drawn yet): its readers sleep. */
let shown: Draft | null = null
const steady = (next: Draft | null): Draft | null => {
  if (!next || !shown) return (shown = next)
  return shown.parent === next.parent &&
    shown.input === next.input &&
    shown.text === next.text &&
    shown.thinking === next.thinking &&
    shown.fresh === next.fresh &&
    shown.composition === next.composition &&
    shown.invocations === next.invocations
    ? shown
    : (shown = next)
}

const drawnOf = (get: <B>(a: Atom.Atom<B>) => B): Draft | null => {
  const d = get(draft)
  const text = get(draftText)
  const c = get(drawn)
  const whole = !!get(error) || get(lost) || reducedMotion()
  if (d) {
    if (whole) return { ...d, text }
    return { ...d, text: c.base && !c.done && sameRun(c.base, d) ? agreed(c.text, text) : "" }
  }
  if (whole || !c.base || c.done) return null
  const node = landedNode(get(log), c)
  if (!node) return null
  return { ...c.base, text: node.prose.startsWith(c.text) ? c.text : node.prose }
}
/** The draft as the reader draws it: the store's, its text as far as drawn; or, its node landed before the reader
 *  caught up, the draft it was until it has. */
export const shownDraft = Atom.make((get): Draft | null => steady(drawnOf(get)))
/** The reader is still drawing a run's prose: it shows the run writing, whatever stage the story has moved on to. */
export const revealing = Atom.make((get) => {
  const s = get(shownDraft)
  if (!s) return false
  const d = get(draft)
  return !d || s.text.length < get(draftText).length
})

/** The pace of the run being drawn, the frames' own. */
let pace = { rate: 0, credit: 0, at: 0, lastEmitAt: undefined as number | undefined }
let frame: number | undefined
let covered = false

const schedule = () => {
  frame ??= requestAnimationFrame(tick)
}

const tick = () => {
  frame = undefined
  const d = registry.get(draft)
  let c = registry.get(drawn)
  const now = performance.now()
  if (d && (!c.base || c.done || !sameRun(c.base, d))) {
    c = begun(d)
    pace = { rate: 0, credit: 0, at: 0, lastEmitAt: undefined }
  }
  const base = d ?? c.base
  const node = !d && base && !c.done ? landedNode(registry.get(log), c) : undefined
  if (!base || (!d && !node)) {
    if (!c.done) registry.set(drawn, { ...c, done: true })
    return
  }
  const target = d ? registry.get(draftText) : node!.prose
  let text = d || node!.prose.startsWith(c.text) ? agreed(c.text, target) : target
  if (covered) text = target
  let head = text.length
  const pending = target.length - head
  if (pending === 0) {
    pace.at = 0
    pace.credit = 0
    // landed and drawn: the last units blur in, then the node takes the turn's place
    const done = !d && (covered || pace.lastEmitAt === undefined || now - pace.lastEmitAt >= REVEAL_SETTLE_MS)
    if (!d && !done) schedule()
    if (c.base !== base || c.text !== text || c.done !== done) registry.set(drawn, { ...c, base, text, done })
    return
  }
  const waking = pace.at === 0
  const dtSec = waking ? FRAME_DT : Math.min(Math.max((now - pace.at) / 1000, 0), MAX_DT)
  const draining = !d || settling(registry.get(stage))
  const rateTarget = draining
    ? Math.max(BASE_SPEED, pending / END_DRAIN)
    : Math.max(BASE_SPEED * MIN_SPEED_RATIO, pending / BUFFER_TARGET)
  if (pace.rate === 0) pace.rate = rateTarget
  else pace.rate += (rateTarget - pace.rate) * Math.min(1, dtSec * SMOOTH_K)
  pace.credit += pace.rate * dtSec
  if (waking && pace.credit < 1) pace.credit = 1
  const start = head
  while (head < target.length && pace.credit >= 1) {
    const end = nextUnitEnd(target, head)
    pace.credit -= end - head
    head = end
  }
  while (target.length - head > BACKLOG_CAP) {
    head = nextUnitEnd(target, head)
    pace.credit = 0
  }
  pace.at = now
  if (head > start) pace.lastEmitAt = now
  registry.set(drawn, { ...c, base, text: target.slice(0, head), done: false })
  schedule()
}

/** The reader is covered by a full page (Timeline, Settings, …), or uncovered: covered, its next frame draws all. */
export const setReaderCovered = (on: boolean): void => {
  covered = on
  if (on) schedule()
}
/** Everything drawn now (the page went hidden, where frames stop): a landed run's node takes its place at once. */
export const drawAtOnce = (): void => {
  const c = registry.get(drawn)
  const d = registry.get(draft)
  const text = registry.get(draftText)
  if (d) return registry.set(drawn, c.base && !c.done && sameRun(c.base, d) ? { ...c, text } : begun(d, text))
  if (!c.done) registry.set(drawn, { ...c, done: true })
}

// a frame is asked for, nothing written: what the store says reaches `shownDraft` by itself
registry.subscribe(draft, schedule)
registry.subscribe(draftText, schedule)
