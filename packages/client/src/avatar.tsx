// A name's letter in a circle: what leads a provider's row, in the settings and in a menu's rail.
import { Show } from "solid-js"
import { User } from "./icons.tsx"

export const Avatar = (props: { name: string }) => (
  <span class="avatar" aria-hidden="true">
    <Show when={props.name.trim()} fallback={<User />}>
      {(name) => <>{Array.from(name())[0].toUpperCase()}</>}
    </Show>
  </span>
)
