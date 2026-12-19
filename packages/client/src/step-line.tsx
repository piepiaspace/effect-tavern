import { For, Show } from "solid-js"

/** A step that wrote no prose as one quiet line: what its creator told of it, else its events, else the player's line. */
export const StepLine = (props: { told: readonly string[]; events: readonly string[]; said: string }) => (
  <p class="step-line">
    <Show
      when={props.told.length || !props.events.length}
      fallback={<For each={props.events}>{(e) => <span class="tag">{e}</span>}</For>}
    >
      {props.told.join(" ") || props.said}
    </Show>
  </p>
)
