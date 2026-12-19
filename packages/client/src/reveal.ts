// The native reader's prose drawn at reading speed (App.tsx `Draft`). The store has a run's prose the moment it arrives
// (story-events.ts); this is how far the reader has drawn it: `shownDraft` is the draft as the reader shows it, its text
// paced out in whole display units (Latin words, CJK graphemes with closing punctuation kept attached) at a smoothed rate
// targeting a ~0.4s cushion behind arrival, the tail drained within ~0.3s once the prose is complete. When the run's node
// lands before the reader has caught up, `shownDraft` stays as the draft until it has, and a little longer while the last
// units blur in (`.prose-in`), then gives the turn's place to the node. A covered reader, a hidden page or reduced
// motion draws at once. Nothing here holds back the story: views, keys and the node read the store.
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { draft, error, log, lost, settling, stage, type Draft } from "./turn-state.ts"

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

/** The draft as the reader draws it: the store's, its text as far as drawn; or, its node landed before the reader
 *  caught up, the draft it was until it has. */
export const shownDraft = Atom.make<Draft | null>(null)
/** The reader is still drawing a run's prose: it shows the run writing, whatever stage the story has moved on to. */
export const revealing = Atom.make(false)

/** The run being drawn: its draft, the text it is drawn toward, and how far. */
let run: {
  base: Draft
  target: string
  head: number
  /** Its node landed: the rest drains, and the draft goes once drawn. */
  landed: boolean
  rate: number
  credit: number
  at: number
  lastEmitAt: number | undefined
} | null = null
let frame: number | undefined
let covered = false

const hiddenPage = () => typeof document !== "undefined" && document.hidden
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
const atOnce = () => covered || hiddenPage() || reducedMotion() || !!registry.get(error) || registry.get(lost)

const publish = () => {
  const r = run
  const next = r ? { ...r.base, text: r.target.slice(0, r.head) } : null
  registry.set(shownDraft, next)
  registry.set(revealing, !!r && (r.landed || r.head < r.target.length))
}
const finish = () => {
  if (frame !== undefined) cancelAnimationFrame(frame)
  frame = undefined
  run = null
  publish()
}
const schedule = () => {
  frame ??= requestAnimationFrame(tick)
}

/** Where the store's draft stands now, drawn toward. */
const follow = (d: Draft | null) => {
  if (!d) {
    const r = run
    if (!r || r.landed) return
    // landed: the node under the draft's parent the story now stands on, its prose what the draft was drawing
    const l = registry.get(log)
    const node = l.head !== null ? l.nodes.get(l.head) : undefined
    if (!node || node.parent !== r.base.parent || node.proseStatus === "pending" || atOnce()) return finish()
    const shown = r.target.slice(0, r.head)
    r.landed = true
    r.target = node.prose
    if (!r.target.startsWith(shown)) r.head = r.target.length
    if (r.head >= r.target.length && r.lastEmitAt === undefined) return finish()
    publish()
    return schedule()
  }
  const same = run && !run.landed && run.base.parent === d.parent && run.base.input === d.input
  if (!same) run = { base: d, target: "", head: 0, landed: false, rate: 0, credit: 0, at: 0, lastEmitAt: undefined }
  const r = run!
  const shown = r.target.slice(0, r.head)
  r.base = d
  r.target = d.text
  // the text was written over (a narrate again from its start): drawn from where the two agree
  if (!d.text.startsWith(shown)) {
    let k = 0
    while (k < shown.length && shown[k] === d.text[k]) k++
    r.head = k
  }
  if (atOnce()) r.head = r.target.length
  publish()
  if (r.head < r.target.length) schedule()
}

const tick = () => {
  frame = undefined
  const r = run
  if (!r) return
  const now = performance.now()
  if (atOnce()) r.head = r.target.length
  const pending = r.target.length - r.head
  if (pending === 0) {
    r.at = 0
    r.credit = 0
    // landed and drawn: the last units blur in, then the node takes the turn's place
    if (r.landed) {
      if (atOnce() || r.lastEmitAt === undefined || now - r.lastEmitAt >= REVEAL_SETTLE_MS) return finish()
      schedule()
    }
    return publish()
  }
  const waking = r.at === 0
  const dtSec = waking ? FRAME_DT : Math.min(Math.max((now - r.at) / 1000, 0), MAX_DT)
  const draining = r.landed || settling(registry.get(stage))
  const target = draining
    ? Math.max(BASE_SPEED, pending / END_DRAIN)
    : Math.max(BASE_SPEED * MIN_SPEED_RATIO, pending / BUFFER_TARGET)
  if (r.rate === 0) r.rate = target
  else r.rate += (target - r.rate) * Math.min(1, dtSec * SMOOTH_K)
  r.credit += r.rate * dtSec
  if (waking && r.credit < 1) r.credit = 1
  const start = r.head
  while (r.head < r.target.length && r.credit >= 1) {
    const end = nextUnitEnd(r.target, r.head)
    r.credit -= end - r.head
    r.head = end
  }
  while (r.target.length - r.head > BACKLOG_CAP) {
    r.head = nextUnitEnd(r.target, r.head)
    r.credit = 0
  }
  r.at = now
  if (r.head > start) r.lastEmitAt = now
  publish()
  schedule()
}

/** The reader is covered by a full page (Timeline, Settings, …), or uncovered: covered, it draws at once. */
export const setReaderCovered = (on: boolean): void => {
  covered = on
  if (on) drawAtOnce()
}
/** Everything drawn now: a hidden page, a covered reader, a run that failed. */
export const drawAtOnce = (): void => {
  const r = run
  if (!r) return
  r.head = r.target.length
  if (r.landed) return finish()
  publish()
}

registry.subscribe(draft, follow)
registry.subscribe(error, (e) => e && drawAtOnce())
registry.subscribe(lost, (gone) => gone && drawAtOnce())
