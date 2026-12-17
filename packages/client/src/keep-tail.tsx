// A name on one line that gives way in its middle (controls.css .keep-tail): the end that tells it from its neighbours
// (a dated model id's, a version's) stays, the start takes the ellipsis. The tip (tooltip.tsx) reads it whole.
import { Show } from "solid-js"

/** Where a long name's telling end starts: up to 12 characters from a separator (`-5-20250929`, `-v2-final`); nothing
 *  for a short name or one without such an end. */
export const tailOf = (s: string): string => (s.length > 16 ? (/[-_:.][^\s]{3,11}$/u.exec(s)?.[0] ?? "") : "")

export const KeepTail = (props: { text: string }) => {
  const tail = () => tailOf(props.text)
  return (
    <span class="keep-tail">
      <span>{props.text.slice(0, props.text.length - tail().length)}</span>
      <span>{tail()}</span>
    </span>
  )
}

/** A menu option in words, whole: what a screen reader hears. */
export const optionWords = (o: { label: string; detail?: string }): string =>
  o.detail ? `${o.label} · ${o.detail}` : o.label
/** A menu option's name, and beside it what parts it from a row of the same name. */
export const OptionName = (props: { class: string; text: string; detail?: string }) => (
  <>
    <span class={props.class}>
      <KeepTail text={props.text} />
    </span>
    <Show when={props.detail}>{(d) => <span class="detail">{d()}</span>}</Show>
  </>
)
