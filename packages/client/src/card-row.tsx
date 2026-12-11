import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"

export const CardRow = (props: {
  title: string
  origin?: string
  version?: string
  warn?: string
  summary?: string
  actions: JSX.Element
}) => (
  <div class="setting-card card-row gap-2 py-3 px-4">
    <div class="flex items-center gap-2 min-w-0">
      <div class="flex items-baseline gap-2 min-w-0 flex-1 overflow-hidden">
        <span class="card-name font-semibold truncate">{props.title}</span>
        <Show when={props.origin}>{(o) => <span class="text-caption text-ink-3 truncate shrink-0">{o()}</span>}</Show>
        <Show when={props.version}>
          {(v) => <span class="text-caption text-ink-3 shrink-0 tabular-nums">{v()}</span>}
        </Show>
        <Show when={props.warn}>{(w) => <span class="text-caption text-warn shrink-0">{w()}</span>}</Show>
      </div>
      <div class="flex items-center gap-1 shrink-0">{props.actions}</div>
    </div>
    <p class="hint m-0 text-footnote text-ink-3 leading-[1.5] line-clamp-2 min-h-[2lh]">{props.summary ?? ""}</p>
  </div>
)
