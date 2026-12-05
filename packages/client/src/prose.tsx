// The prose drawn: each block of src/markdown.ts as the reader's DOM. A block parses under a memo keyed by its
// text, so a landed turn never re-renders and the draft re-renders only the block being written, per frame; a
// block that stops being the last one, or a draft that stops streaming, keeps its DOM (its text is the same
// string). `tail` is what rides after the last glyph (the draft's cursor): a reactive slot inside the last
// block's last text holder (the paragraph, the heading, the quote's last paragraph, the list's last item, the
// fence, the table's last cell), so moving on to a new block only moves the cursor and never rebuilds a <p>.
// A link is a link only on http(s) or mailto; raw HTML and an image are text, as markdown.ts says.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Die } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { blocks } from "./markdown-blocks.ts"
import { mend, parse, type PhrasingContent, type RootContent } from "./markdown.ts"
import { resolveNodeIllustrations, type ResolvedIllustration } from "./media.ts"
import { dismiss, storyCard, working } from "./store.ts"
import { turn } from "./turn.ts"

export { plain } from "./markdown.ts"

const SAFE = /^(https?:|mailto:)/i
/** The slot after the last glyph: read inside JSX, so it is reactive where it lands. */
type Tail = () => JSX.Element

/** A text with any `{{hole}}` left in it marked: a hole the card's own text leaves open goes out and lands as written
 *  (#170, runtime names.ts), in an opening and in the new-story page's preview alike; the player sees it and may name it. */
const marked = (s: string): JSX.Element => {
  const parts = s.split(/(\{\{\s*[A-Za-z_]\w*\s*\}\})/)
  return parts.length === 1 ? s : parts.map((p, i) => (i % 2 ? <mark class="hole">{p}</mark> : p))
}

const inline = (n: PhrasingContent): JSX.Element => {
  switch (n.type) {
    case "text":
      return marked(n.value)
    case "strong":
      return <strong>{n.children.map(inline)}</strong>
    case "emphasis":
      return <em>{n.children.map(inline)}</em>
    case "delete":
      return <del>{n.children.map(inline)}</del>
    case "inlineCode":
      return <code>{n.value}</code>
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
      return n.alt ?? ""
    case "html":
      return n.value
    case "footnoteReference":
      return <sup>[{n.label ?? n.identifier}]</sup>
    default:
      return ""
  }
}

/** Blocks in a row, the tail in the last one. */
const run = (ns: readonly RootContent[], tail?: Tail): JSX.Element =>
  ns.length ? ns.map((c, k) => block(c, k === ns.length - 1 ? tail : undefined)) : tail?.()

const block = (n: RootContent, tail?: Tail): JSX.Element => {
  switch (n.type) {
    case "paragraph":
      return (
        <p>
          {n.children.map(inline)}
          {tail?.()}
        </p>
      )
    case "heading": {
      const kids = (
        <>
          {n.children.map(inline)}
          {tail?.()}
        </>
      )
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
      return [<hr />, tail?.()] // nothing to ride on: the cursor waits under the rule
    case "blockquote":
      return <blockquote>{run(n.children, tail)}</blockquote>
    case "list":
      return n.ordered ? (
        <ol start={n.start ?? undefined}>{run(n.children, tail)}</ol>
      ) : (
        <ul>{run(n.children, tail)}</ul>
      )
    case "listItem":
      return (
        <li>
          {n.checked === true ? "☑ " : n.checked === false ? "☐ " : ""}
          {run(n.children, tail)}
        </li>
      )
    case "code":
      return (
        <pre>
          <code data-lang={n.lang ?? undefined}>
            {n.value}
            {tail?.()}
          </code>
        </pre>
      )
    case "table": {
      const [head, ...rows] = n.children
      const cells = (r: (typeof n.children)[number], th: boolean, last: boolean) =>
        r.children.map((c, i) => {
          const kids = (
            <>
              {c.children.map(inline)}
              {last && i === r.children.length - 1 && tail?.()}
            </>
          )
          const align = n.align?.[i] ?? undefined
          return th ? <th style={{ "text-align": align }}>{kids}</th> : <td style={{ "text-align": align }}>{kids}</td>
        })
      const body = rows.map((r, k) => <tr>{cells(r, false, k === rows.length - 1)}</tr>) // the tree is static: parsed once per text
      return (
        <table>
          {head && (
            <thead>
              <tr>{cells(head, true, !rows.length)}</tr>
            </thead>
          )}
          <tbody>{body}</tbody>
        </table>
      )
    }
    case "html":
      return (
        <p>
          {n.value}
          {tail?.()}
        </p>
      )
    case "footnoteDefinition":
      return (
        <div class="footnote">
          [{n.label ?? n.identifier}] {run(n.children, tail)}
        </div>
      )
    default:
      return tail?.()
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
  a.theaterProductId === b.theaterProductId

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

const LiveBlock = (props: { text: string; open?: boolean; last: boolean; tail?: JSX.Element }) => {
  // the same string in → the same nodes: a block that is no longer last, or no longer streaming, holds its DOM
  const text = createMemo(() => (props.open && props.last ? mend(props.text) : props.text))
  const nodes = createMemo(() => parse(text()))
  const tail: Tail = () => (props.last ? props.tail : undefined)
  return <>{nodes().length ? run(nodes(), tail) : block({ type: "paragraph", children: [] }, tail)}</>
}

/** The prose as blocks. `open`: the last block is still being written (its marks are mended for display); `tail`
 *  rides after the last glyph, and an empty text with a tail is one empty paragraph holding it. */
export const Prose = (props: {
  text: string
  open?: boolean
  tail?: JSX.Element
  node?: Node
  lazyMedia?: boolean
}) => {
  const busy = read(working)
  const bs = createMemo(
    () => {
      const bs = blocks(props.text)
      return bs.length || !("tail" in props) ? bs : [""]
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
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
            x.productId === y.productId &&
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
  const hasTail = "tail" in props
  // `.md` scopes reader.css's block styles; display: contents, so the blocks stay the host's own flex children.
  // Selectable on a touch screen too, where the chrome around it is not (reader.css)
  return (
    <div class="md" data-selectable>
      <For each={bs()} keyed={false}>
        {(b, i) => (
          <>
            {hasTail ? (
              <LiveBlock text={b()} open={props.open} last={i === last()} tail={props.tail} />
            ) : (
              <StaticBlock text={b()} />
            )}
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
                      <Show when={ill().theaterProductId}>
                        {(productId) => (
                          <span class="acts">
                            <button
                              type="button"
                              class="icon"
                              aria-label={t("readings.again")}
                              disabled={busy()}
                              onClick={() => {
                                if (!props.node) return
                                dismiss()
                                turn.demand(props.node.id, productId())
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
