// The prose drawn: each block of src/markdown.ts as the reader's DOM. A block parses under a memo keyed by its
// text, so a landed turn never re-renders and the draft re-renders only the block being written, per frame; a
// block that stops being the last one, or a draft that stops streaming, keeps its DOM (its text is the same
// string). A link is a link only on http(s) or mailto; raw HTML and an image are text, as markdown.ts says.
import type { ListItem, Table, TableRow } from "mdast"
import { isGenerated } from "@effect-tavern/runtime/src/generated-media.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { bornIn, grow, PlainParagraph, type BirthBatch, type RevealState } from "./blur-in.tsx"
import { read } from "./bridge.ts"
import { Code } from "./code.tsx"
import { t } from "./i18n.ts"
import { Die } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import {
  blocks,
  isPlainProse,
  parse,
  parsePrepared,
  prepareLive,
  type PhrasingContent,
  type RootContent,
} from "./markdown.ts"
import { LiveNode, type LiveRenderers } from "./prose-live.tsx"
import { resolveNodeIllustrations, type ResolvedIllustration } from "./illustrations.ts"
import { dismiss } from "./story-events.ts"
import { storyCard } from "./card-view.ts"
import { agentName, MediaActs, mediaName } from "./turn-media.tsx"
import { working } from "./turn-state.ts"
import { turn } from "./turn.ts"

export { plain } from "./markdown.ts"

const SAFE = /^(https?:|mailto:)/i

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

/** Render a text leaf at the walk's offset, its freshly streamed characters blurring in (blur-in.tsx). */
const revealedText = (value: string, leaf: (s: string) => JSX.Element = marked): JSX.Element => {
  const w = activeWalk
  if (!w || !w.reveal.batches.length || value.length === 0) {
    if (w) w.offset += value.length
    return leaf(value)
  }
  const start = w.offset
  w.offset += value.length
  return bornIn(value, start, w.reveal, leaf)
}
/** Code is quoted as written: a `{{name}}` in it is the syntax being shown, not a hole left open. */
const verbatim = (s: string): JSX.Element => s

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
      return <code>{revealedText(n.value, verbatim)}</code>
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
const run = (ns: readonly RootContent[]): JSX.Element => (ns.length ? ns.map((c) => block(c)) : undefined)

/** Blocks in a row, their text counted from the reveal's start. */
const runAll = (ns: readonly RootContent[], reveal?: RevealState): JSX.Element => {
  if (!reveal) return run(ns)
  const prev = activeWalk
  activeWalk = { offset: 0, reveal }
  try {
    return run(ns)
  } finally {
    activeWalk = prev
  }
}

/** One block whose text starts at the `at`th character of the reveal's count. */
const runAt = (n: RootContent, at: number, reveal?: RevealState): JSX.Element => {
  if (!reveal) return block(n)
  const prev = activeWalk
  activeWalk = { offset: at, reveal }
  try {
    return block(n)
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
      // a fence inside a list or a quote is drawn again with its parent each frame: highlighted, never blurred
      if (activeWalk) activeWalk.offset += n.value.length
      return <Code text={n.value} lang={n.lang ?? undefined} />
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
        <div class="table-scroll">
          <table>
            {head && (
              <thead>
                <tr>{cells(head, true)}</tr>
              </thead>
            )}
            <tbody>{body}</tbody>
          </table>
        </div>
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

const emptyNodes: readonly RootContent[] = []

const LiveBlock = (props: { text: string; open?: boolean; last: boolean }) => {
  // Plain single-line prose bypasses mend/parse and updates a stable `<p>` in place; any Markdown syntax immediately
  // falls back to full `mend`/`parse`/`runAll` while keeping reveal continuity.
  const isPlain = createMemo(() => isPlainProse(props.text))
  const plainText = createMemo(() => (isPlain() ? props.text.replace(/^[ \t]+|[ \t]+$/g, "") : ""))
  // the same string in → the same nodes: a block that is no longer last, or no longer streaming, holds its DOM
  const live = createMemo(() => !!props.open && props.last)
  const text = createMemo(() => (isPlain() ? "" : live() ? prepareLive(props.text) : props.text))
  const nodes = createMemo(() => (isPlain() ? emptyNodes : parsePrepared(text(), live())))
  let prevKey: string | readonly RootContent[] | undefined
  let prevLen = 0
  let prevBatches: BirthBatch[] = []
  const reveal = createMemo<RevealState | undefined>((prev) => {
    const plain = isPlain()
    const key = plain ? plainText() : nodes()
    if (!props.open) {
      prevKey = undefined
      prevLen = 0
      prevBatches = []
      return undefined
    }
    if (!props.last) {
      if (prevKey === undefined) {
        prevKey = key
        prevLen = plain ? (key as string).length : blockLength(key as readonly RootContent[])
        prevBatches = []
        return undefined
      }
      if (key === prevKey) return prev
    }
    const len = plain ? (key as string).length : blockLength(key as readonly RootContent[])
    const now = performance.now()
    const active = grow(prevBatches, prevLen, len, now)
    prevKey = key
    prevLen = len
    prevBatches = active
    return active.length ? { batches: active, now } : undefined
  })
  // each node at its offset in the block's count; a fence keeps its Code while it streams (LiveNode)
  const offsets = createMemo(
    () => {
      let at = 0
      return nodes().map((n) => {
        const here = at
        at += blockLength([n])
        return here
      })
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  // Prose alone is one expression, one source for whatever draws the page: a long story is hundreds of these blocks.
  // A block holding a fence, table, or list draws node by node so streaming updates reuse stable Code/row/item DOM.
  const structured = createMemo(
    () => !isPlain() && nodes().some((n) => n.type === "code" || n.type === "table" || n.type === "list"),
  )
  return (
    <Show when={!isPlain()} fallback={<PlainParagraph text={plainText()} reveal={reveal()} />}>
      {structured() ? (
        <For each={nodes()} keyed={false}>
          {(n, i) => (
            <LiveNode node={n()} at={offsets()[i] ?? 0} reveal={reveal()} live={live()} renderers={liveRenderers} />
          )}
        </For>
      ) : nodes().length ? (
        runAll(nodes(), reveal())
      ) : (
        block({ type: "paragraph", children: [] })
      )}
    </Show>
  )
}

const tableRowLength = (row: TableRow): number => {
  let total = 0
  for (const cell of row.children) {
    for (const c of cell.children) total += inlineLength(c)
  }
  return total
}

const renderTableCells = (row: TableRow, align: Table["align"], th: boolean, at: number, reveal?: RevealState) => {
  if (!reveal) {
    return row.children.map((c, i) => {
      const kids = <>{c.children.map(inline)}</>
      const colAlign = align?.[i] ?? undefined
      return th ? (
        <th style={{ "text-align": colAlign }}>{kids}</th>
      ) : (
        <td style={{ "text-align": colAlign }}>{kids}</td>
      )
    })
  }
  const prev = activeWalk
  activeWalk = { offset: at, reveal }
  try {
    return row.children.map((c, i) => {
      const kids = <>{c.children.map(inline)}</>
      const colAlign = align?.[i] ?? undefined
      return th ? (
        <th style={{ "text-align": colAlign }}>{kids}</th>
      ) : (
        <td style={{ "text-align": colAlign }}>{kids}</td>
      )
    })
  } finally {
    activeWalk = prev
  }
}

const liveRenderers: LiveRenderers = {
  rowLength: tableRowLength,
  itemLength: (item: ListItem) => blockLength(item.children),
  renderCells: renderTableCells,
  renderItem: runAt,
}

/** The prose as blocks. `open`: the last block is still being written (its marks are mended for display and fresh
 *  units blur in). `node`, the `n`th turn of its line: whose pictures stand in it. */
export const Prose = (props: { text: string; open?: boolean; node?: Node; n?: number; lazyMedia?: boolean }) => {
  const busy = read(working)
  const bs = createMemo(() => blocks(props.text), {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  })
  const last = createMemo(() => bs().length - 1)
  const nodeId = createMemo(() => props.node?.id)
  // equal by its picks: a node read back (a reload, a reconnect, a sibling's record landing) carries a fresh but same
  // array, and resolving the same pictures again is the costly part ([WASTED_RECOMPUTE] on `byParagraph`)
  const illustrations = createMemo(() => props.node?.media?.illustrations, { equals: sameValue })
  // the card is read only past the guard: a turn without pictures of the card's subscribes to nothing in it, and one with some reads
  // the rows its picks name (`.find` stops at the hit), so another product's switch re-runs none of this
  const byParagraph = createMemo(
    () => {
      const id = nodeId()
      const ills = illustrations()
      if (id === undefined || !ills?.length) return undefined
      const made = ills.filter(isGenerated)
      const view = made.length < ills.length ? storyCard.current : undefined
      return resolveNodeIllustrations({ id, media: { illustrations: view ? ills : made } }, view, last() + 1)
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
                      label={ill().label || agentName(ill().catalog)}
                      lazy={props.lazyMedia}
                      lightbox
                      triggerLabel={
                        props.node && ill().made
                          ? [mediaName(props.n ?? 1, props.node.media, ill().id), ill().label]
                              .filter(Boolean)
                              .join(" · ")
                          : undefined
                      }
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
                      <Show when={props.node && ill().made}>
                        {(made) => (
                          <span class="acts">
                            <MediaActs node={props.node!} n={props.n ?? 1} agent={made().agent} item={made().itemId} />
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
