// Newly streamed characters blur in: a run of characters born in one frame (or within a bucket of frames) is a batch,
// and the text drawn wraps only the characters of a batch younger than the blur in a `.prose-in` span, its animation
// set back by the batch's age so a re-render mid-blur carries on rather than starting over. The reader's prose
// (prose.tsx) and a streaming code block (code.tsx) count their own characters and share the batches' rules.
import { type JSX } from "@solidjs/web"
import { createEffect } from "solid-js"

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

/** Populate an element's children directly with plain text + `.prose-in` spans for active batches (imperative DOM). */
export const fillBlurred = (el: HTMLElement, value: string, start: number, reveal: RevealState): void => {
  const end = start + value.length
  const firstLive = reveal.batches[0]?.start ?? end
  if (end <= firstLive) {
    el.textContent = value
    return
  }
  const frag = document.createDocumentFragment()
  let pos = start
  if (pos < firstLive) {
    frag.append(document.createTextNode(value.slice(0, firstLive - start)))
    pos = firstLive
  }
  for (const b of reveal.batches) {
    if (b.end <= pos) continue
    if (b.start >= end) break
    if (b.start > pos) {
      frag.append(document.createTextNode(value.slice(pos - start, b.start - start)))
      pos = b.start
    }
    const segEnd = Math.min(end, b.end)
    const age = Math.max(0, Math.round(reveal.now - b.born))
    const span = document.createElement("span")
    span.className = "prose-in"
    span.style.animationDelay = `-${age}ms`
    span.textContent = value.slice(pos - start, segEnd - start)
    frag.append(span)
    pos = segEnd
  }
  if (pos < end) frag.append(document.createTextNode(value.slice(pos - start)))
  el.replaceChildren(frag)
}

/** Stable `<p>` for plain-text streaming: keeps the committed prefix in a single `Text` node updated via `appendData`
 *  (preserving user text selection) and keys active `.prose-in` tail spans by batch birth time so animations never restart. */
export const PlainParagraph = (props: { text: string; reveal?: RevealState }) => {
  let p!: HTMLParagraphElement
  let prefix: Text | undefined
  const spanByBorn = new Map<number, HTMLSpanElement>()
  createEffect(
    () => ({ text: props.text, reveal: props.reveal }),
    ({ text, reveal }) => {
      if (!p) return
      const batches = reveal?.batches
      const firstLive = batches?.length ? Math.min(text.length, batches[0].start) : text.length
      const head = text.slice(0, firstLive)
      if (!prefix) {
        prefix = document.createTextNode(head)
        p.prepend(prefix)
      } else if (prefix.data !== head) {
        if (head.startsWith(prefix.data)) prefix.appendData(head.slice(prefix.data.length))
        else prefix.data = head
      }
      if (!batches?.length || !reveal || firstLive >= text.length) {
        while (prefix.nextSibling) prefix.nextSibling.remove()
        spanByBorn.clear()
        return
      }
      const wanted: globalThis.Node[] = []
      const liveBorns = new Set<number>()
      let pos = firstLive
      for (const b of batches) {
        if (b.end <= pos) continue
        if (b.start >= text.length) break
        if (b.start > pos) {
          wanted.push(document.createTextNode(text.slice(pos, b.start)))
          pos = b.start
        }
        const segEnd = Math.min(text.length, b.end)
        const slice = text.slice(pos, segEnd)
        let span = spanByBorn.get(b.born)
        if (!span) {
          span = document.createElement("span")
          span.className = "prose-in"
          span.style.animationDelay = `-${Math.max(0, Math.round(reveal.now - b.born))}ms`
          span.textContent = slice
          spanByBorn.set(b.born, span)
        } else {
          const textNode = span.firstChild
          if (textNode && textNode.nodeType === 3) {
            const cur = (textNode as Text).data
            if (cur !== slice) {
              if (slice.startsWith(cur)) (textNode as Text).appendData(slice.slice(cur.length))
              else (textNode as Text).data = slice
            }
          } else {
            span.textContent = slice
          }
        }
        liveBorns.add(b.born)
        wanted.push(span)
        pos = segEnd
      }
      if (pos < text.length) {
        wanted.push(document.createTextNode(text.slice(pos)))
      }
      for (const born of spanByBorn.keys()) {
        if (!liveBorns.has(born)) spanByBorn.delete(born)
      }
      // Remove expired tail nodes first so continuing `.prose-in` spans stay in place without restarting CSS animations.
      const wantedSet = new Set(wanted)
      let cursor = prefix.nextSibling
      while (cursor) {
        const next = cursor.nextSibling
        if (!wantedSet.has(cursor)) cursor.remove()
        cursor = next
      }
      cursor = prefix.nextSibling
      for (const node of wanted) {
        if (cursor === node) {
          cursor = cursor.nextSibling
        } else if (cursor) {
          p.insertBefore(node, cursor)
        } else {
          p.appendChild(node)
        }
      }
    },
  )
  return <p ref={(el) => (p = el)} />
}
