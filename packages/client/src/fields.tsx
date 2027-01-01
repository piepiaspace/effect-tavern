// Where words are written (controls.tsx hands these out): a line and a text in a field, under its label in a form; a
// name edited in its heading, a secret, a search in its box or folded into its glyph, and prose in the open. Their three
// surfaces are in controls.css.
import type { JSX } from "@solidjs/web"
import { createSignal, omit, Show, untrack } from "solid-js"
import { Input, InputClear, InputGroup } from "@ui-sdk/solid/input"
import { autosize } from "./autosize.ts"
import { t } from "./i18n.ts"
import { Close, Clue } from "./icons.tsx"
import { createTyped } from "./typed.ts"

/** One line in a field. `bare`, the field is the box around it (an `.input-box`, a `.name-chip`) or the page itself, and
 *  the input draws no face of its own. */
export const TextInput = (props: JSX.InputHTMLAttributes<HTMLInputElement> & { bare?: boolean }) => {
  const rest = omit(props, "class", "type", "bare")
  return <input type={props.type ?? "text"} class={[{ field: !props.bare }, props.class]} {...rest} />
}
/** A text in a field: as tall as its words, from its `rows` up. `fit` holds it to them where the browser cannot
 *  (autosize.ts); `bare` as in `TextInput`. */
export const TextArea = (
  props: Omit<JSX.TextareaHTMLAttributes<HTMLTextAreaElement>, "value"> & {
    value: string
    fit?: boolean
    bare?: boolean
  },
) => {
  const rest = omit(props, "class", "fit", "bare", "ref")
  return (
    <textarea
      class={[{ field: !props.bare }, props.class]}
      ref={[untrack(() => props.fit) ? autosize(() => props.value) : undefined, untrack(() => props.ref)]}
      {...rest}
    />
  )
}
/** A form's control under its label. `for` names the field a press on the label goes to; a control that names itself (a
 *  Segment, a Menu) has none. `error` is what is wrong with this one; the form's own is a `.warn` at its end. */
export const Field = (props: {
  label: string
  for?: string
  error?: string
  class?: string
  children: JSX.Element
}) => (
  <div class={["mfield", props.class]}>
    <Show when={props.for} fallback={<span class="mfield-label">{props.label}</span>}>
      <label class="mfield-label" for={props.for}>
        {props.label}
      </label>
    </Show>
    {props.children}
    <Show when={props.error}>
      <span class="mfield-error" role="alert">
        {props.error}
      </span>
    </Show>
  </div>
)

/** A record's name edited in place in the detail header; an empty edit is written only for optional names. The box shows
 *  what is typed, then the name kept once `onCommit` has settled: the record's own after an empty edit, and
 *  the numbered one of a template renamed onto another's name. */
export const Name = (props: {
  record: string
  value: string
  label: string
  allowEmpty?: boolean
  placeholder?: string
  inputRef?: (el: HTMLInputElement) => void
  inert?: boolean
  onCommit: (v: string) => Promise<unknown>
  onFailed?: () => void
}) => {
  const name = createTyped({
    record: () => props.record,
    saved: () => props.value,
    failed: () => props.onFailed?.(),
    write: async (text) => {
      const typed = text.trim()
      if (typed || props.allowEmpty) await props.onCommit(typed)
    },
  })
  return (
    <div class="input-box name" inert={props.inert}>
      <input
        type="text"
        enterkeyhint="done"
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return
          e.preventDefault()
          e.currentTarget.blur()
        }}
        ref={props.inputRef}
        value={name.text()}
        placeholder={props.placeholder}
        aria-label={props.label}
        onInput={name.onInput}
        onChange={name.onChange}
        onBlur={name.onBlur}
      />
    </div>
  )
}
const SUPPORTS_TEXT_SECURITY = typeof CSS !== "undefined" && CSS.supports("-webkit-text-security", "disc")

/** Non-login secret input (API keys, tokens): CSS-masked while non-empty so password autofill stays quiet; falls back
 *  to type="password" where -webkit-text-security is unsupported (Firefox) and blocks copy/cut while masked. */
export const SecretInput = (
  props: Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "value" | "type"> & { value: string; masked?: boolean },
) => {
  const rest = omit(props, "class", "masked", "onCopy", "onCut")
  const isMasked = () => props.masked !== false && Boolean(props.value)
  const clip = (key: "onCopy" | "onCut", e: ClipboardEvent & { currentTarget: HTMLInputElement; target: Element }) => {
    if (props.masked !== false) e.preventDefault()
    const fn = props[key]
    if (typeof fn === "function") fn(e)
    else fn?.[0](fn[1], e)
  }
  return (
    <input
      type={!SUPPORTS_TEXT_SECURITY && isMasked() ? "password" : "text"}
      autocomplete="off"
      autocapitalize="none"
      autocorrect="off"
      spellcheck="false"
      data-1p-ignore=""
      data-lpignore="true"
      data-bwignore="true"
      data-form-type="other"
      class={[{ "secret-mask": SUPPORTS_TEXT_SECURITY && isMasked() }, props.class]}
      onCopy={(e) => clip("onCopy", e)}
      onCut={(e) => clip("onCut", e)}
      {...rest}
    />
  )
}
/** Shared search box on @ui-sdk/solid/input with IME-safe Escape-to-clear-and-blur and focus-preserving InputClear.
 *  `layered` in a sheet or a popover: Escape clears first, and the next one is the layer's. `onKeyDown` hears a key first,
 *  and one it prevents goes no further. */
export const SearchField = (props: {
  value: string
  onInput: (v: string) => void
  placeholder: string
  label: string
  class?: string
  code?: boolean
  clearable?: boolean
  layered?: boolean
  inputRef?: (el: HTMLInputElement) => void
  onFocus?: (e: FocusEvent & { currentTarget: HTMLInputElement }) => void
  onKeyDown?: (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => void
}) => (
  <InputGroup class={props.class ?? "input-box"}>
    <Clue aria-hidden="true" />
    <Input
      type="search"
      enterkeyhint="search"
      autocomplete="off"
      autocapitalize={props.code ? "none" : undefined}
      autocorrect={props.code ? "off" : undefined}
      spellcheck={props.code ? false : undefined}
      placeholder={props.placeholder}
      aria-label={props.label}
      ref={props.inputRef}
      value={props.value}
      onValueChange={(v) => props.onInput(v)}
      onFocus={(e) => props.onFocus?.(e)}
      onKeyDown={(e) => {
        if (e.isComposing || e.keyCode === 229) return
        props.onKeyDown?.(e)
        if (e.defaultPrevented) return
        if (e.key === "Escape") {
          if (props.layered && !props.value) return
          e.preventDefault()
          e.stopPropagation()
          props.onInput("")
          if (!props.layered) e.currentTarget.blur()
        }
      }}
    />
    <Show when={props.clearable !== false}>
      <InputClear class="icon sm" aria-label={`${props.label} · ${t("common.clearSearch")}`}>
        <Close aria-hidden="true" />
      </InputClear>
    </Show>
  </InputGroup>
)

/** A search folded into its glyph in a head row: it opens as it takes the focus and folds once it is left empty. Escape
 *  clears it and folds it, and the page stays; `layered` in a popover, Escape clears first and the next one is the
 *  popover's. */
export const InlineSearch = (props: {
  value: string
  onInput: (v: string) => void
  placeholder: string
  label: string
  code?: boolean
  layered?: boolean
  class?: string
}) => {
  const [focused, setFocused] = createSignal(false)
  return (
    <InputGroup class={["inline-search", props.class]} data-open={focused() || props.value ? "true" : "false"}>
      <Clue aria-hidden="true" />
      <Input
        type="search"
        enterkeyhint="search"
        autocomplete="off"
        autocapitalize={props.code ? "none" : undefined}
        autocorrect={props.code ? "off" : undefined}
        spellcheck={props.code ? false : undefined}
        placeholder={props.placeholder}
        aria-label={props.label}
        value={props.value}
        onValueChange={(v) => props.onInput(v)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return
          if (props.layered && !props.value) return
          e.preventDefault()
          e.stopPropagation()
          props.onInput("")
          if (!props.layered) e.currentTarget.blur()
        }}
      />
      <InputClear class="icon sm" aria-label={`${props.label} · ${t("common.clearSearch")}`}>
        <Close aria-hidden="true" />
      </InputClear>
    </InputGroup>
  )
}

/** Prose written in the open: no box, the reading's own type and measure. It scrolls in the room it is given; `fit`, it
 *  is as tall as its words and the page scrolls. */
export const Manuscript = (
  props: Omit<JSX.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "ref"> & { value: string; fit?: boolean },
) => {
  const rest = omit(props, "class", "fit")
  return (
    <textarea
      class={["manuscript", { fit: !!props.fit }, props.class]}
      ref={untrack(() => props.fit) ? autosize(() => props.value) : undefined}
      {...rest}
    />
  )
}
