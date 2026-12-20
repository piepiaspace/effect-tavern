// Text with every hit of a search in a `<mark>` (the sidebar's lists, the chat space's).
import { For, Show } from "solid-js"
import { pieces } from "./stories.ts"

/** `text` with every `q` in a `<mark>`. */
export const Mark = (props: { text: string; q: string | readonly string[] }) => (
  <For each={pieces(props.text, props.q)} keyed={false}>
    {(p) => (
      <Show when={p().hit} fallback={p().text}>
        <mark>{p().text}</mark>
      </Show>
    )}
  </For>
)
