// The model lists of settings 模型服务: a provider's models folded by their owner, each row under its display name.
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Next } from "./icons.tsx"
import { KeepTail } from "./keep-tail.tsx"
import { nameTable } from "./library.ts"
import { ModelCapBadges } from "./model-badges.tsx"
import { groupedModels, sharedNames } from "./model-name.ts"

/** What a model's row shows of it: its family, the resolved display name, with an inline path/bare detail only where two
 *  rows in the same group share a display name (`twin`), and what it is known to do. */
export const ModelFace = (props: { id: string; twin: boolean }) => {
  const model = createMemo(() => identify(read(nameTable)().names, props.id))
  const detail = () => (props.twin ? model().path || model().bare : undefined)
  return (
    <>
      <Family id={props.id} />
      <span class="m-name">
        <KeepTail text={model().displayName} />
        <Show when={detail()}>{(d) => <span class="detail">{d()}</span>}</Show>
      </span>
      <ModelCapBadges id={props.id} compact />
    </>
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
  <For each={groupedModels(props.ids, read(nameTable)().names)} keyed={(g) => g[0]} fallback={props.fallback}>
    {(g) => {
      const shared = createMemo(() => sharedNames(g()[1], read(nameTable)().names))
      return (
        <details class="group" open={props.open}>
          <summary>
            <Next class="chev" />
            <span>{g()[0] || t("common.default")}</span>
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
