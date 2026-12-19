// The prose drawn: each block of src/markdown.ts as the reader's DOM. A block parses under a memo keyed by its
// text, so a landed turn never re-renders and the draft re-renders only the block being written, per frame; a
// block that stops being the last one, or a draft that stops streaming, keeps its DOM (its text is the same
// string). A link is a link only on http(s) or mailto; raw HTML and an image are text, as markdown.ts says.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Die } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { blocks, mend, parse, type PhrasingContent, type RootContent } from "./markdown.ts"
import { resolveNodeIllustrations, type ResolvedIllustration } from "./media.ts"
import { dismiss } from "./story-events.ts"
import { storyCard } from "./card-view.ts"
import { working } from "./turn-state.ts"
import { turn } from "./turn.ts"

export { plain } from "./markdown.ts"

const SAFE = /^(https?:|mailto:)/i
const BLUR_IN_MS = 340
const BATCH_BUCKET_MS = 50
const MAX_BLUR_JUMP = 64
const MAX_INITIAL_BLUR = 32

type BirthBatch = { start: number; end: number; born: number }
type RevealState = { batches: readonly BirthBatch[]; now: number }
type WalkState = { offset: number; reveal: RevealState }

let activeWalk: WalkState | undefined

/** Total visible text length across parsed Markdown nodes, independent of raw syntax markers (`**`, `*`, etc.). */
const inlineLength = (n: PhrasingContent): number => {
  switch (n.type) {
    case "text":
    case "inlineCode":
    case "html":
      return n.value.length
    case "image":
    case "imageReference":
      return (n.alt ?? "").length
    case "strong":
    case "emphasis":
    case "delete":
    case "link":
    case "linkReference": {
      let total = 0
      for (const c of n.children) total += inlineLength(c)
      return total
    }
    default:
      return 0
  }
}

const blockLength = (ns: readonly RootContent[]): number => {
  let total = 0
  for (const n of ns) {
    switch (n.type) {
      case "paragraph":
      case "heading":
        for (const c of n.children) total += inlineLength(c)
        break
      case "blockquote":
      case "list":
      case "listItem":
      case "footnoteDefinition":
        total += blockLength(n.children)
        break
      case "code":
      case "html":
        total += n.value.length
        break
      case "table":
        for (const row of n.children) {
          for (const cell of row.children) {
            for (const c of cell.children) total += inlineLength(c)
          }
        }
        break
      default:
        break
    }
  }
  return total
}

/** A text with any `{{hole}}` left in it marked: a hole the card's own text leaves open goes out and lands as written
 *  (#170, runtime names.ts), in an opening and in the new-story page's preview alike; the player sees it and may name it. */
const marked = (s: string): JSX.Element => {
  const parts = s.split(/(\{\{\s*[A-Za-z_]\w*\s*\}\})/)
  return parts.length === 1 ? s : parts.map((p, i) => (i % 2 ? <mark class="hole">{p}</mark> : p))
}

/** Render a text leaf, wrapping only characters born within `BLUR_IN_MS` in `.prose-in` spans keyed by birth time. */
const revealedText = (value: string): JSX.Element => {
  const w = activeWalk
  if (!w || !w.reveal.batches.length || value.length === 0) {
    if (w) w.offset += value.length
    return marked(value)
  }
  const start = w.offset
  const end = start + value.length
  w.offset = end
  const firstLive = w.reveal.batches[0].start
  if (end <= firstLive) return marked(value)

  const out: JSX.Element[] = []
  let pos = start
  if (pos < firstLive) {
    out.push(marked(value.slice(0, firstLive - start)))
    pos = firstLive
  }
  for (const b of w.reveal.batches) {
    if (b.end <= pos) continue
    if (b.start >= end) break
    if (b.start > pos) {
      out.push(marked(value.slice(pos - start, b.start - start)))
      pos = b.start
    }
    const segEnd = Math.min(end, b.end)
    const age = Math.max(0, Math.round(w.reveal.now - b.born))
    out.push(
      <span class="prose-in" style={{ "animation-delay": `-${age}ms` }}>
        {marked(value.slice(pos - start, segEnd - start))}
      </span>,
    )
    pos = segEnd
  }
  if (pos < end) out.push(marked(value.slice(pos - start)))
  return out
}

const inline = (n: PhrasingContent): JSX.Element => {
  switch (n.type) {
    case "text":
      return revealedText(n.value)
    case "strong":
      return <strong>{n.children.map(inline)}</strong>
    case "emphasis":
      return <em>{n.children.map(inline)}</em>
    case "delete":
      return <del>{n.children.map(inline)}</del>
    case "inlineCode":
      return <code>{revealedText(n.value)}</code>
    case "break":
      return <br />
    case "link":
      return SAFE.test(n.url) ? (
        <a href={n.url} target="_blank" rel="noopener noreferrer">
          {n.children.map(inline)}
        </a>
      ) : (
        n.children.map(inline)
      )
    case "linkReference":
      return n.children.map(inline)
    case "image":
    case "imageReference":
      return revealedText(n.alt ?? "")
    case "html":
      return revealedText(n.value)
    case "footnoteReference":
      return <sup>[{n.label ?? n.identifier}]</sup>
    default:
      return ""
  }
}

/** Blocks in a row. */
const run = (ns: readonly RootContent[], reveal?: RevealState): JSX.Element => {
  if (!reveal) return ns.length ? ns.map((c) => block(c)) : undefined
  const prev = activeWalk
  activeWalk = { offset: 0, reveal }
  try {
    return ns.length ? ns.map((c) => block(c)) : undefined
  } finally {
    activeWalk = prev
  }
}

const block = (n: RootContent): JSX.Element => {
  switch (n.type) {
    case "paragraph":
      return <p>{n.children.map(inline)}</p>
    case "heading": {
      const kids = <>{n.children.map(inline)}</>
      switch (n.depth) {
        case 1:
          return <h1>{kids}</h1>
        case 2:
          return <h2>{kids}</h2>
        case 3:
          return <h3>{kids}</h3>
        case 4:
          return <h4>{kids}</h4>
        case 5:
          return <h5>{kids}</h5>
        default:
          return <h6>{kids}</h6>
      }
    }
    case "thematicBreak":
      return <hr />
    case "blockquote":
      return <blockquote>{run(n.children)}</blockquote>
    case "list":
      return n.ordered ? <ol start={n.start ?? undefined}>{run(n.children)}</ol> : <ul>{run(n.children)}</ul>
    case "listItem":
      return (
        <li>
          {n.checked === true ? "☑ " : n.checked === false ? "☐ " : ""}
          {run(n.children)}
        </li>
      )
    case "code":
      return (
        <pre>
          <code data-lang={n.lang ?? undefined}>{revealedText(n.value)}</code>
        </pre>
      )
    case "table": {
      const [head, ...rows] = n.children
      const cells = (r: (typeof n.children)[number], th: boolean) =>
        r.children.map((c, i) => {
          const kids = <>{c.children.map(inline)}</>
          const align = n.align?.[i] ?? undefined
          return th ? <th style={{ "text-align": align }}>{kids}</th> : <td style={{ "text-align": align }}>{kids}</td>
        })
      const body = rows.map((r) => <tr>{cells(r, false)}</tr>) // the tree is static: parsed once per text
      return (
        <table>
          {head && (
            <thead>
              <tr>{cells(head, true)}</tr>
            </thead>
          )}
          <tbody>{body}</tbody>
        </table>
      )
    }
    case "html":
      return <p>{revealedText(n.value)}</p>
    case "footnoteDefinition":
      return (
        <div class="footnote">
          [{n.label ?? n.identifier}] {run(n.children)}
        </div>
      )
    default:
      return undefined
  }
}

const sameIllustration = (a: ResolvedIllustration, b: ResolvedIllustration): boolean =>
  a.catalog === b.catalog &&
  a.id === b.id &&
  a.afterParagraph === b.afterParagraph &&
  a.occurrence === b.occurrence &&
  a.label === b.label &&
  a.url === b.url &&
  a.aspect === b.aspect &&
  a.focus?.[0] === b.focus?.[0] &&
  a.focus?.[1] === b.focus?.[1] &&
  a.theaterId === b.theaterId

const sameIllustrationBuckets = (
  a: ReadonlyMap<number, readonly ResolvedIllustration[]> | undefined,
  b: ReadonlyMap<number, readonly ResolvedIllustration[]> | undefined,
): boolean => {
  if (a === b) return true
  if (!a || !b || a.size !== b.size) return false
  for (const [para, listA] of a) {
    const listB = b.get(para)
    if (!listB || listA.length !== listB.length || !listA.every((item, idx) => sameIllustration(item, listB[idx]))) {
      return false
    }
  }
  return true
}

const StaticBlock = (props: { text: string }) => {
  const ns = () => parse(props.text)
  return <>{ns().length ? run(ns()) : block({ type: "paragraph", children: [] })}</>
}

const LiveBlock = (props: { text: string; open?: boolean; last: boolean }) => {
  // the same string in → the same nodes: a block that is no longer last, or no longer streaming, holds its DOM
  const text = createMemo(() => (props.open && props.last ? mend(props.text) : props.text))
  const nodes = createMemo(() => parse(text()))
  let prevNodes: readonly RootContent[] | undefined
  let prevLen = 0
  let prevBatches: BirthBatch[] = []
  const reveal = createMemo<RevealState | undefined>((prev) => {
    const ns = nodes()
    if (!props.open) {
      prevNodes = undefined
      prevLen = 0
      prevBatches = []
      return undefined
    }
    if (!props.last) {
      if (prevNodes === undefined) {
        prevNodes = ns
        prevLen = blockLength(ns)
        prevBatches = []
        return undefined
      }
      if (ns === prevNodes) return prev
    }
    const len = blockLength(ns)
    const now = performance.now()
    const active = prevBatches.filter((b) => now - b.born < BLUR_IN_MS)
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
    prevNodes = ns
    prevLen = len
    prevBatches = active
    return active.length ? { batches: active, now } : undefined
  })
  return <>{nodes().length ? run(nodes(), reveal()) : block({ type: "paragraph", children: [] })}</>
}

/** The prose as blocks. `open`: the last block is still being written (its marks are mended for display and fresh
 *  units blur in). */
export const Prose = (props: { text: string; open?: boolean; node?: Node; lazyMedia?: boolean }) => {
  const busy = read(working)
  const bs = createMemo(() => blocks(props.text), {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  })
  const last = createMemo(() => bs().length - 1)
  const nodeId = createMemo(() => props.node?.id)
  // equal by its picks: a node read back (a reload, a reconnect, a sibling's record landing) carries a fresh but same
  // array, and resolving the same pictures again is the costly part ([WASTED_RECOMPUTE] on `byParagraph`)
  const illustrations = createMemo(() => props.node?.media?.illustrations, {
    equals: (a, b) =>
      a === b ||
      (!!a &&
        !!b &&
        a.length === b.length &&
        a.every((x, i) => {
          const y = b[i]
          return (
            x.theaterId === y.theaterId &&
            x.catalog === y.catalog &&
            x.id === y.id &&
            x.afterParagraph === y.afterParagraph
          )
        })),
  })
  // the card is read only past the guard: a turn without pictures subscribes to nothing in it, and one with some reads
  // the rows its picks name (`.find` stops at the hit), so another product's switch re-runs none of this
  const byParagraph = createMemo(
    () => {
      const id = nodeId()
      const ills = illustrations()
      if (id === undefined || !ills?.length) return undefined
      const view = storyCard.current
      if (!view) return undefined
      return resolveNodeIllustrations({ id, media: { illustrations: ills } }, view, last() + 1)
    },
    { equals: sameIllustrationBuckets },
  )
  const isLive = "open" in props
  // `.md` scopes reader.css's block styles; display: contents, so the blocks stay the host's own flex children.
  // Selectable on a touch screen too, where the chrome around it is not (reader.css)
  return (
    <div class="md" data-selectable>
      <For each={bs()} keyed={false}>
        {(b, i) => (
          <>
            {isLive ? <LiveBlock text={b()} open={props.open} last={i === last()} /> : <StaticBlock text={b()} />}
            <Show when={byParagraph()?.get(i + 1)}>
              {(ills) => (
                <For each={ills()} keyed={(ill) => `${ill.catalog}\0${ill.id}\0${ill.occurrence}`}>
                  {(ill) => (
                    <MediaFrame
                      as="figure"
                      class="illust"
                      fit="natural"
                      focus={ill().focus}
                      aspect={ill().aspect}
                      src={ill().url}
                      label={ill().label}
                      lazy={props.lazyMedia}
                      lightbox
                    >
                      <Show when={ill().theaterId}>
                        {(theaterId) => (
                          <span class="acts">
                            <button
                              type="button"
                              class="icon"
                              aria-label={t("readings.again")}
                              disabled={busy()}
                              onClick={() => {
                                if (!props.node) return
                                dismiss()
                                turn.demand(props.node.id, theaterId())
                              }}
                            >
                              <Die />
                            </button>
                          </span>
                        )}
                      </Show>
                    </MediaFrame>
                  )}
                </For>
              )}
            </Show>
          </>
        )}
      </For>
    </div>
  )
}
