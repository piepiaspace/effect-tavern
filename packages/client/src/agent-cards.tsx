// The small cards of a role's page (agent-settings.tsx), side by side in pairs: each opens a dialog and shows a little of
// what stands there. One the role has no use for keeps its place, so that every role's page is the same page.
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { Next } from "./icons.tsx"

/** `aside`: how much stands there, beside the way in; nothing where nothing does. */
export const DrillCard = (props: { label: string; aside?: JSX.Element; onOpen: () => void; children: JSX.Element }) => (
  <button type="button" class="agent-card" onClick={() => props.onOpen()}>
    <span class="agent-card-head">
      <span class="agent-name">{props.label}</span>
      <span class="agent-value">{props.aside}</span>
      <Next aria-hidden="true" />
    </span>
    {props.children}
  </button>
)
export const MutedCard = (props: { label: string }) => (
  <div class="agent-card" data-muted>
    <span class="agent-card-head">
      <span class="agent-name">{props.label}</span>
    </span>
    <Quiet>{t("agents.unavailable")}</Quiet>
  </div>
)
/** What a card says when it has nothing to show. */
export const Quiet = (props: { children: JSX.Element }) => <span class="agent-quiet">{props.children}</span>

/** What is on, by name: as many as the card has room for, whole, the count above saying how many there are. */
export const Held = (props: { list: readonly { readonly id: string; readonly name: string }[]; none: string }) => (
  <Show when={props.list.length} fallback={<Quiet>{props.none}</Quiet>}>
    <span class="agent-held">
      <For each={props.list} keyed={(x) => x.id}>
        {(x) => <span class="tag clip">{x().name}</span>}
      </For>
    </span>
  </Show>
)
