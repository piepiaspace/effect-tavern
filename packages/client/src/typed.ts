import { createSignal } from "solid-js"

type FieldEvent = { currentTarget: { value: string } }

/** A field over a saved text, written when it is left (its `change`). The library's answers replace whole records, and
 *  one can land mid-word: what is typed is held here, over the saved text, until the write that carries it has landed.
 *  A write that fails leaves the typed text in the field. A field bound to the saved text alone loses it to any answer. */
export function createTyped(field: {
  /** Whose text it is: what was typed over one record is never shown over, or written to, another. */
  record: () => string
  saved: () => string
  /** Resolves once `saved` answers with what was kept of the text. */
  write: (text: string) => Promise<unknown>
  failed?: () => void
}) {
  type Edit = { readonly record: string; readonly text: string; readonly sent: boolean }
  // `change` and `blur` can share one task (a scripted blur), where the signal still answers as before the first
  let edit: Edit | null = null
  const [typed, setTyped] = createSignal<Edit | null>(null)
  const put = (next: Edit | null) => {
    edit = next
    setTyped(next)
  }
  const send = async (text: string) => {
    const sent: Edit = { record: field.record(), text, sent: true }
    put(sent)
    try {
      await field.write(text)
      if (edit === sent) put(null)
    } catch {
      if (edit === sent) put({ ...sent, sent: false })
      field.failed?.()
    }
  }
  return {
    text: () => {
      const on = typed()
      return on && on.record === field.record() ? on.text : field.saved()
    },
    onInput: (e: FieldEvent) => put({ record: field.record(), text: e.currentTarget.value, sent: false }),
    onChange: (e: FieldEvent) => void send(e.currentTarget.value),
    /** Typed and typed back fires no `change`: the saved text shows again, or a text whose write failed goes once more. */
    onBlur: () => {
      if (!edit || edit.sent) return
      if (edit.record !== field.record() || edit.text === field.saved()) put(null)
      else void send(edit.text)
    },
  }
}
