// The model lists of settings 模型服务: a provider's models folded by their owner, each row under its display name.
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { grouped } from "./controls.tsx"
import { Next } from "./icons.tsx"
import { KeepTail } from "./keep-tail.tsx"
import { nameTable } from "./library.ts"
import { sharedNames } from "./model-name.ts"

/** A model row's single-line text: the resolved display name, with an inline path/bare detail only where two rows in
 *  the same group share a display name (`twin`). */
export const ModelName = (props: { id: string; twin: boolean }) => {
  const model = createMemo(() => identify(read(nameTable)().names, props.id))
  const detail = () => (props.twin ? model().path || model().bare : undefined)
  return (
    <span class="m-name">
      <KeepTail text={model().displayName} />
      <Show when={detail()}>{(d) => <span class="detail">{d()}</span>}</Show>
    </span>
  )
}

/** Shared grouped model accordion used by both ProviderDetail and SyncDrawer. */
export const ModelGroups = <T extends string>(props: {
  ids: readonly T[]
  open: boolean
  fallback: JSX.Element
  badge?: (ids: readonly T[]) => JSX.Element
  actions: (ids: readonly T[]) => JSX.Element
  row: (id: () => T, twin: () => boolean) => JSX.Element
}) => (
  <For each={grouped(props.ids)} keyed={(g) => g[0]} fallback={props.fallback}>
    {(g) => {
      const shared = createMemo(() => sharedNames(g()[1], read(nameTable)().names))
      return (
        <details class="group" open={props.open}>
          <summary>
            <Next class="chev" />
            <span>{g()[0]}</span>
            {props.badge?.(g()[1])}
            <span class="acts">{props.actions(g()[1])}</span>
          </summary>
          <For each={g()[1]} keyed={(id) => id}>
            {(id) => <>{props.row(id, () => shared().has(identify(read(nameTable)().names, id()).displayName))}</>}
          </For>
        </details>
      )
    }}
  </For>
)
