// Streaming block views: keep stable parent and committed prefix DOM nodes intact while only re-rendering
// trailing rows, list items, paragraphs, headings, blockquotes, or inline spans whose mdast reference changed.
import type { Blockquote, Heading, List, ListItem, Paragraph, PhrasingContent, Table, TableRow } from "mdast"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch, untrack } from "solid-js"
import type { RevealState } from "./blur-in.tsx"
import { Code } from "./code.tsx"
import type { RootContent } from "./markdown.ts"

export interface LiveRenderers {
  inlineLength: (node: PhrasingContent) => number
  blockLength: (nodes: readonly RootContent[]) => number
  rowLength: (row: TableRow) => number
  itemLength: (item: ListItem) => number
  renderInline: (node: PhrasingContent, at: number, reveal?: RevealState) => JSX.Element
  renderCells: (row: TableRow, align: Table["align"], th: boolean, at: number, reveal?: RevealState) => JSX.Element
  renderItem: (node: RootContent, at: number, reveal?: RevealState) => JSX.Element
}

const LiveTableRow = (props: {
  row: TableRow
  align: Table["align"]
  at: number
  last: boolean
  reveal?: RevealState
  renderCells: LiveRenderers["renderCells"]
}) => {
  const rowReveal = createMemo(() => (props.last ? props.reveal : undefined))
  return <tr>{props.renderCells(props.row, props.align, false, props.at, rowReveal())}</tr>
}

/** Streaming table: keeps stable header and body `<tr>` nodes intact while only re-rendering rows whose AST changed. */
const LiveTable = (props: {
  table: Table
  at: number
  reveal?: RevealState
  rowLength: LiveRenderers["rowLength"]
  renderCells: LiveRenderers["renderCells"]
}) => {
  const head = createMemo(() => props.table.children[0])
  const align = createMemo(() => props.table.align)
  const rows = createMemo(() => props.table.children.slice(1))
  const headReveal = createMemo(() => (rows().length === 0 ? props.reveal : undefined))
  const rowOffsets = createMemo(
    () => {
      const h = head()
      let at = props.at + (h ? props.rowLength(h) : 0)
      return rows().map((r) => {
        const here = at
        at += props.rowLength(r)
        return here
      })
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  return (
    <div class="table-scroll">
      <table>
        <Show when={head()}>
          {(h) => (
            <thead>
              <tr>{props.renderCells(h(), align(), true, props.at, headReveal())}</tr>
            </thead>
          )}
        </Show>
        <Show when={rows().length > 0}>
          <tbody>
            <For each={rows()} keyed={false}>
              {(r, i) => (
                <LiveTableRow
                  row={r()}
                  align={align()}
                  at={rowOffsets()[i] ?? props.at}
                  last={i === rows().length - 1}
                  reveal={props.reveal}
                  renderCells={props.renderCells}
                />
              )}
            </For>
          </tbody>
        </Show>
      </table>
    </div>
  )
}

const LiveListItem = (props: {
  item: ListItem
  at: number
  last: boolean
  reveal?: RevealState
  renderItem: LiveRenderers["renderItem"]
}) => {
  const itemReveal = createMemo(() => (props.last ? props.reveal : undefined))
  return <>{props.renderItem(props.item, props.at, itemReveal())}</>
}

/** Streaming list: keeps stable `<li>` nodes intact while only re-rendering items whose AST changed. */
const LiveList = (props: {
  list: List
  at: number
  reveal?: RevealState
  itemLength: LiveRenderers["itemLength"]
  renderItem: LiveRenderers["renderItem"]
}) => {
  const items = createMemo(() => props.list.children)
  const itemOffsets = createMemo(
    () => {
      let at = props.at
      return items().map((item) => {
        const here = at
        at += props.itemLength(item)
        return here
      })
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  return (
    <Show
      when={props.list.ordered}
      fallback={
        <ul>
          <For each={items()} keyed={false}>
            {(item, i) => (
              <LiveListItem
                item={item()}
                at={itemOffsets()[i] ?? props.at}
                last={i === items().length - 1}
                reveal={props.reveal}
                renderItem={props.renderItem}
              />
            )}
          </For>
        </ul>
      }
    >
      <ol start={props.list.start ?? undefined}>
        <For each={items()} keyed={false}>
          {(item, i) => (
            <LiveListItem
              item={item()}
              at={itemOffsets()[i] ?? props.at}
              last={i === items().length - 1}
              reveal={props.reveal}
              renderItem={props.renderItem}
            />
          )}
        </For>
      </ol>
    </Show>
  )
}

const samePhrasing = (a: PhrasingContent, b: PhrasingContent): boolean => {
  if (a === b) return true
  if (a.type !== b.type) return false
  switch (a.type) {
    case "text":
    case "inlineCode":
    case "html":
      return a.value === (b as typeof a).value
    case "break":
      return true
    case "strong":
    case "emphasis":
    case "delete": {
      const bc = (b as typeof a).children
      return a.children.length === bc.length && a.children.every((c, i) => samePhrasing(c, bc[i]))
    }
    case "link": {
      const bl = b as typeof a
      return (
        a.url === bl.url &&
        a.title === bl.title &&
        a.children.length === bl.children.length &&
        a.children.every((c, i) => samePhrasing(c, bl.children[i]))
      )
    }
    case "image":
      return a.url === (b as typeof a).url && a.alt === (b as typeof a).alt
    default:
      return false
  }
}

/** One inline phrasing node: committed prefix nodes keep their exact mdast reference and offset, so their DOM
 *  and active `.prose-in` animations stay untouched across streaming frames; only the growing tail re-renders. */
const LiveInline = (props: {
  node: PhrasingContent
  at: number
  reveal?: RevealState
  renderInline: LiveRenderers["renderInline"]
}) => {
  const node = createMemo(() => props.node, { equals: samePhrasing })
  const at = createMemo(() => props.at)
  return (
    <>
      {props.renderInline(
        node(),
        at(),
        untrack(() => props.reveal),
      )}
    </>
  )
}

const LiveInlineChildren = (props: {
  children: readonly PhrasingContent[]
  at: number
  reveal?: RevealState
  inlineLength: LiveRenderers["inlineLength"]
  renderInline: LiveRenderers["renderInline"]
}) => {
  const offsets = createMemo(
    () => {
      let at = props.at
      return props.children.map((c) => {
        const here = at
        at += props.inlineLength(c)
        return here
      })
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  return (
    <For each={props.children} keyed={false}>
      {(c, i) => (
        <LiveInline node={c()} at={offsets()[i] ?? props.at} reveal={props.reveal} renderInline={props.renderInline} />
      )}
    </For>
  )
}

/** Streaming paragraph: keeps a stable `<p>` and committed prefix inline DOM nodes intact across frames. */
const LiveParagraph = (props: {
  paragraph: Paragraph
  at: number
  reveal?: RevealState
  inlineLength: LiveRenderers["inlineLength"]
  renderInline: LiveRenderers["renderInline"]
}) => (
  <p>
    <LiveInlineChildren
      children={props.paragraph.children}
      at={props.at}
      reveal={props.reveal}
      inlineLength={props.inlineLength}
      renderInline={props.renderInline}
    />
  </p>
)

/** Streaming heading: keeps a stable `<h1>`–`<h6>` and committed prefix inline DOM nodes intact across frames. */
const LiveHeading = (props: {
  heading: Heading
  at: number
  reveal?: RevealState
  inlineLength: LiveRenderers["inlineLength"]
  renderInline: LiveRenderers["renderInline"]
}) => {
  const depth = createMemo(() => props.heading.depth)
  const kids = () => (
    <LiveInlineChildren
      children={props.heading.children}
      at={props.at}
      reveal={props.reveal}
      inlineLength={props.inlineLength}
      renderInline={props.renderInline}
    />
  )
  return (
    <Switch fallback={<h6>{kids()}</h6>}>
      <Match when={depth() === 1}>
        <h1>{kids()}</h1>
      </Match>
      <Match when={depth() === 2}>
        <h2>{kids()}</h2>
      </Match>
      <Match when={depth() === 3}>
        <h3>{kids()}</h3>
      </Match>
      <Match when={depth() === 4}>
        <h4>{kids()}</h4>
      </Match>
      <Match when={depth() === 5}>
        <h5>{kids()}</h5>
      </Match>
    </Switch>
  )
}

/** Streaming blockquote: keeps a stable `<blockquote>` and reuses committed child paragraphs and inline prefixes. */
const LiveBlockquote = (props: {
  blockquote: Blockquote
  at: number
  reveal?: RevealState
  live: boolean
  renderers: LiveRenderers
}) => {
  const children = createMemo(() => props.blockquote.children)
  const childOffsets = createMemo(
    () => {
      let at = props.at
      return children().map((c) => {
        const here = at
        at += props.renderers.blockLength([c])
        return here
      })
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  return (
    <blockquote>
      <For each={children()} keyed={false}>
        {(c, i) => (
          <LiveNode
            node={c()}
            at={childOffsets()[i] ?? props.at}
            reveal={props.reveal}
            live={props.live}
            renderers={props.renderers}
          />
        )}
      </For>
    </blockquote>
  )
}

/** A node of the block being drawn: keeps stable parent and committed prefix DOM while streaming. */
export const LiveNode = (props: {
  node: RootContent
  at: number
  reveal?: RevealState
  live: boolean
  renderers: LiveRenderers
}) => {
  const at = createMemo(() => props.at)
  const fence = createMemo(() => (props.node.type === "code" ? props.node : undefined), {
    equals: (a, b) => a === b || (!!a && !!b && a.value === b.value && a.lang === b.lang),
  })
  const table = createMemo(() => (props.node.type === "table" ? props.node : undefined))
  const list = createMemo(() => (props.node.type === "list" ? props.node : undefined))
  const paragraph = createMemo(() => (props.node.type === "paragraph" ? props.node : undefined))
  const heading = createMemo(() => (props.node.type === "heading" ? props.node : undefined))
  const blockquote = createMemo(() => (props.node.type === "blockquote" ? props.node : undefined))
  return (
    <Switch fallback={<>{props.renderers.renderItem(props.node, at(), props.reveal)}</>}>
      <Match when={fence()}>{(c) => <Code text={c().value} lang={c().lang ?? undefined} live={props.live} />}</Match>
      <Match when={table()}>
        {(tb) => (
          <LiveTable
            table={tb()}
            at={at()}
            reveal={props.reveal}
            rowLength={props.renderers.rowLength}
            renderCells={props.renderers.renderCells}
          />
        )}
      </Match>
      <Match when={list()}>
        {(l) => (
          <LiveList
            list={l()}
            at={at()}
            reveal={props.reveal}
            itemLength={props.renderers.itemLength}
            renderItem={props.renderers.renderItem}
          />
        )}
      </Match>
      <Match when={paragraph()}>
        {(p) => (
          <LiveParagraph
            paragraph={p()}
            at={at()}
            reveal={props.reveal}
            inlineLength={props.renderers.inlineLength}
            renderInline={props.renderers.renderInline}
          />
        )}
      </Match>
      <Match when={heading()}>
        {(h) => (
          <LiveHeading
            heading={h()}
            at={at()}
            reveal={props.reveal}
            inlineLength={props.renderers.inlineLength}
            renderInline={props.renderers.renderInline}
          />
        )}
      </Match>
      <Match when={blockquote()}>
        {(q) => (
          <LiveBlockquote
            blockquote={q()}
            at={at()}
            reveal={props.reveal}
            live={props.live}
            renderers={props.renderers}
          />
        )}
      </Match>
    </Switch>
  )
}
