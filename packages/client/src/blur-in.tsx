// Newly streamed characters blur in: a run of characters born in one frame (or within a bucket of frames) is a batch,
// and the text drawn wraps only the characters of a batch younger than the blur in a `.prose-in` span, its animation
// set back by the batch's age so a re-render mid-blur carries on rather than starting over. The reader's prose
// (prose.tsx) and a streaming code block (code.tsx) count their own characters and share the batches' rules.
import { type JSX } from "@solidjs/web"

const BLUR_IN_MS = 340
const BATCH_BUCKET_MS = 50
const MAX_BLUR_JUMP = 64 // a larger jump (a reconnect, a paste of the rest) lands sharp
const MAX_INITIAL_BLUR = 32 // a text already long when first seen (a reload mid-stream) lands sharp

export type BirthBatch = { readonly start: number; readonly end: number; readonly born: number }
export type RevealState = { readonly batches: readonly BirthBatch[]; readonly now: number }

/** The batches still blurring once a text of `prevLen` characters has grown (or shrunk) to `len` at `now`. */
export const grow = (batches: readonly BirthBatch[], prevLen: number, len: number, now: number): BirthBatch[] => {
  const active = batches.filter((b) => now - b.born < BLUR_IN_MS)
  if (len > prevLen) {
    const delta = len - prevLen
    const snapshot = prevLen === 0 && delta > MAX_INITIAL_BLUR
    if (!snapshot && delta <= MAX_BLUR_JUMP) {
      const latest = active[active.length - 1]
      if (latest && now - latest.born < BATCH_BUCKET_MS && latest.end === prevLen) {
        active[active.length - 1] = { start: latest.start, end: len, born: latest.born }
      } else {
        active.push({ start: prevLen, end: len, born: now })
      }
    }
  } else if (len < prevLen) {
    active.length = 0
  }
  return active
}

/** `value`, whose first character is the text's `start`th, with the characters of a live batch in blurring spans;
 *  `text` draws a run outside them (and inside, under the span). */
export const bornIn = (
  value: string,
  start: number,
  reveal: RevealState,
  text: (s: string) => JSX.Element,
): JSX.Element => {
  const end = start + value.length
  const firstLive = reveal.batches[0]?.start ?? end
  if (end <= firstLive) return text(value)
  const out: JSX.Element[] = []
  let pos = start
  if (pos < firstLive) {
    out.push(text(value.slice(0, firstLive - start)))
    pos = firstLive
  }
  for (const b of reveal.batches) {
    if (b.end <= pos) continue
    if (b.start >= end) break
    if (b.start > pos) {
      out.push(text(value.slice(pos - start, b.start - start)))
      pos = b.start
    }
    const segEnd = Math.min(end, b.end)
    const age = Math.max(0, Math.round(reveal.now - b.born))
    out.push(
      <span class="prose-in" style={{ "animation-delay": `-${age}ms` }}>
        {text(value.slice(pos - start, segEnd - start))}
      </span>,
    )
    pos = segEnd
  }
  if (pos < end) out.push(text(value.slice(pos - start)))
  return out
}
