// Streaming table and list views: keep stable `<tr>` and `<li>` DOM nodes intact while only re-rendering rows/items
// whose mdast reference changed as new streaming text arrives.
import type { List, ListItem, Table, TableRow } from "mdast"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import type { RevealState } from "./blur-in.tsx"
import { Code } from "./code.tsx"
import type { RootContent } from "./markdown.ts"

export interface LiveRenderers {
  rowLength: (row: TableRow) => number
  itemLength: (item: ListItem) => number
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

/** A node of the block being drawn: a fence keeps its Code, and tables/lists reuse stable row/item DOM while streaming. */
export const LiveNode = (props: {
  node: RootContent
  at: number
  reveal?: RevealState
  live: boolean
  renderers: LiveRenderers
}) => {
  const fence = createMemo(() => (props.node.type === "code" ? props.node : undefined), {
    equals: (a, b) => a === b || (!!a && !!b && a.value === b.value && a.lang === b.lang),
  })
  const table = createMemo(() => (props.node.type === "table" ? props.node : undefined))
  const list = createMemo(() => (props.node.type === "list" ? props.node : undefined))
  return (
    <Show
      when={fence()}
      fallback={
        <Show
          when={table()}
          fallback={
            <Show when={list()} fallback={<>{props.renderers.renderItem(props.node, props.at, props.reveal)}</>}>
              {(l) => (
                <LiveList
                  list={l()}
                  at={props.at}
                  reveal={props.reveal}
                  itemLength={props.renderers.itemLength}
                  renderItem={props.renderers.renderItem}
                />
              )}
            </Show>
          }
        >
          {(tb) => (
            <LiveTable
              table={tb()}
              at={props.at}
              reveal={props.reveal}
              rowLength={props.renderers.rowLength}
              renderCells={props.renderers.renderCells}
            />
          )}
        </Show>
      }
    >
      {(c) => <Code text={c().value} lang={c().lang ?? undefined} live={props.live} />}
    </Show>
  )
}
