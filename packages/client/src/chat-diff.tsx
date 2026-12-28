// What a write changes, drawn (#352): each changed path with the value it had and the value it gets. Two short values
// sit on one line, the old struck through; anything longer is a line diff with the unchanged runs left out. An approval
// shows the changes it asks for, a receipt the ones it made, a draft the ones it would make: one drawing for the three.
import type { PlannedWrite } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { createMemo, For, Show } from "solid-js"
import { hunks, lineDiff, tally } from "./diff.ts"
import { outline } from "./outline.ts"

export interface Change {
  readonly path: string
  readonly from?: unknown
  readonly to?: unknown
}

const SHORT = 48
const text = (v: unknown): string | undefined => (v === undefined ? undefined : outline(v))
const short = (s: string | undefined) => s === undefined || (s.length <= SHORT && !s.includes("\n"))
/** A JSON pointer as a trail of names (`/models/0/effort`); the root is said by its target, so it has none. */
const trail = (path: string) => path.split("/").filter(Boolean)

const One = (props: { change: Change }) => {
  const from = createMemo(() => text(props.change.from))
  const to = createMemo(() => text(props.change.to))
  const lines = createMemo(() => (short(from()) && short(to()) ? undefined : lineDiff(from() ?? "", to() ?? "")))
  return (
    <div class="change">
      <Show when={trail(props.change.path).length}>
        <span class="path">
          <For each={trail(props.change.path)}>{(name) => <span>{name}</span>}</For>
        </span>
      </Show>
      <Show
        when={lines()}
        fallback={
          <span class="values">
            <Show when={from() !== undefined}>
              <del>{from() || "\u00a0"}</del>
            </Show>
            <Show when={from() !== undefined && to() !== undefined}>
              <span class="arrow" aria-hidden="true">
                →
              </span>
            </Show>
            <Show when={to() !== undefined}>
              <ins>{to() || "\u00a0"}</ins>
            </Show>
          </span>
        }
      >
        {(all) => (
          <>
            <span class="tally">
              <ins>+{tally(all()).add}</ins>
              <del>−{tally(all()).del}</del>
            </span>
            <pre class="lines" data-selectable>
              <For each={hunks(all())}>
                {(line) => (
                  <Show when={line} fallback={<span class="gap">⋯{"\n"}</span>}>
                    {(l) => <span class={l().kind}>{l().text + "\n"}</span>}
                  </Show>
                )}
              </For>
            </pre>
          </>
        )}
      </Show>
    </div>
  )
}

export const Changes = (props: { changes: readonly Change[] }) => (
  <div class="changes" data-selectable>
    <For each={props.changes}>{(change) => <One change={change} />}</For>
  </div>
)

/** The changes a tool's payload carries, whichever of the catalog's two spellings it uses (`from`/`to` in a plan and a
 *  receipt, `before`/`after` in a proposal's report). */
export const changesOf = (v: unknown): readonly Change[] =>
  Array.isArray(v)
    ? v.flatMap((c: unknown) => {
        if (c === null || typeof c !== "object" || typeof (c as { path?: unknown }).path !== "string") return []
        const r = c as Record<string, unknown>
        const from = "from" in r ? r["from"] : r["before"]
        const to = "to" in r ? r["to"] : "after" in r ? r["after"] : r["value"]
        return [{ path: r["path"] as string, ...(from !== undefined && { from }), ...(to !== undefined && { to }) }]
      })
    : []

/** A planned write: what it is for, and each value it changes. */
export const Write = (props: { plan: PlannedWrite }) => (
  <div class="plan">
    <p data-selectable>{props.plan.summary}</p>
    <Changes changes={changesOf(props.plan.changes)} />
  </div>
)
