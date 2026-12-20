// Fenced code drawn: a reply's YAML card, its JSON, a script, a diff, and the tool trace's payloads, one look for all.
// The text is highlighted per change under a memo keyed by it (highlight.ts is synchronous and linear), and the tokens
// keep their nodes by position, so a block that is still streaming touches only its tail: what the reader has selected
// above stays selected, and the copy key under the pointer is the same key every frame. `live`: the text is still being
// written, so its newest characters blur in (blur-in.tsx), and when it stops the last blur plays out.
import { Button } from "@ui-sdk/solid/button"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { bornIn, grow, type BirthBatch, type RevealState } from "./blur-in.tsx"
import { highlight, type Token, type TokenKind } from "./highlight.ts"
import { copyText } from "./host.ts"
import { t } from "./i18n.ts"
import { Check, Copy } from "./icons.tsx"

type Piece = Token & { readonly at: number }

const CLASS: Record<TokenKind, string | undefined> = {
  plain: undefined,
  key: "t-key",
  string: "t-string",
  number: "t-number",
  keyword: "t-keyword",
  comment: "t-comment",
  punct: "t-punct",
  add: "t-add",
  del: "t-del",
  meta: "t-meta",
}

/** The new tokens, each placed at its offset, reusing the old piece where one is the same token at the same place: the
 *  list keeps those nodes as they are. */
const place = (prev: readonly Piece[] | undefined, next: readonly Token[]): readonly Piece[] => {
  const out: Piece[] = []
  let at = 0
  for (let i = 0; i < next.length; i++) {
    const tok = next[i]
    const old = prev?.[i]
    out.push(old && old.at === at && old.kind === tok.kind && old.text === tok.text ? old : { ...tok, at })
    at += tok.text.length
  }
  return out
}

const plainText = (s: string) => s

export const Code = (props: { text: string; lang?: string; class?: string; chrome?: boolean; live?: boolean }) => {
  // keyed by the text itself: a caller that hands over the same string again (a fresh node for the same fence) costs nothing
  const text = createMemo(() => props.text)
  const lang = createMemo(() => props.lang)
  const pieces = createMemo<readonly Piece[]>((prev) => place(prev, highlight(text(), lang())), {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  })
  let prevLen = 0
  let batches: readonly BirthBatch[] = []
  const reveal = createMemo<RevealState | undefined>((prev) => {
    const len = text().length
    if (!props.live) {
      if (len === prevLen) return prev // written out: what is still blurring plays out
      prevLen = len
      batches = []
      return undefined
    }
    const now = performance.now()
    batches = grow(batches, prevLen, len, now)
    prevLen = len
    return batches.length ? { batches, now } : undefined
  })
  // a piece wholly before the first live character reads only this, so the frame's re-render stays at the tail
  const liveFrom = createMemo(() => reveal()?.batches[0]?.start ?? Infinity)
  const shown = (p: Piece) => {
    if (p.at + p.text.length <= liveFrom()) return p.text
    const r = reveal()
    return r ? bornIn(p.text, p.at, r, plainText) : p.text
  }

  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onSettled(() => () => clearTimeout(timer))
  const copy = () =>
    void copyText(text()).then((ok) => {
      if (!ok) return
      setCopied(true)
      clearTimeout(timer)
      timer = setTimeout(() => setCopied(false), 1200)
    })

  return (
    <div class={["code", props.class]}>
      <Show when={props.chrome !== false}>
        <div class="code-head">
          <span class="code-lang">{lang()}</span>
          <Button
            class="icon"
            aria-label={lang() ? t("code.copyLang", { lang: lang() ?? "" }) : t("code.copy")}
            data-tip=""
            disabled={!text()}
            onClick={copy}
          >
            <Show when={copied()} fallback={<Copy />}>
              <Check />
            </Show>
          </Button>
        </div>
      </Show>
      <pre data-selectable>
        <code data-lang={lang()}>
          <For each={pieces()} keyed={false}>
            {(p) => <span class={CLASS[p().kind]}>{shown(p())}</span>}
          </For>
        </code>
      </pre>
    </div>
  )
}
