// Fenced code drawn: a reply's YAML card, its JSON, a script, a diff, and the tool trace's payloads, one look for all.
// The text is highlighted per change under a memo keyed by it (highlight.ts is synchronous and linear). `live`: the text
// is still being written, so its tokens keep their nodes by position and a frame touches only the tail: what the reader
// has selected above stays selected, the copy key under the pointer is the same key every frame, and the newest
// characters blur in (blur-in.tsx), the last blur playing out when it stops. A text that was never live is drawn in one
// go, plain nodes nothing watches: a card's source is thousands of tokens, and a computation apiece took ten times what
// drawing them does.
import { Button } from "@ui-sdk/solid/button"
import { createEffect, createMemo, createSignal, onSettled, Show } from "solid-js"
import { fillBlurred, grow, type BirthBatch, type RevealState } from "./blur-in.tsx"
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

const LARGE_STREAM_CHARS = 2048
const LARGE_HIGHLIGHT_MS = 80

/** Written tokens as nodes; what has no colour is bare text. */
const drawn = (tokens: readonly Token[]): Node[] =>
  tokens.map(({ kind, text }) => {
    const name = CLASS[kind]
    return name === undefined
      ? document.createTextNode(text)
      : Object.assign(document.createElement("span"), { className: name, textContent: text })
  })

export const Code = (props: { text: string; lang?: string; class?: string; chrome?: boolean; live?: boolean }) => {
  // keyed by the text itself: a caller that hands over the same string again (a fresh node for the same fence) costs nothing
  const text = createMemo(() => props.text)
  const lang = createMemo(() => props.lang)
  // a block written out keeps the nodes it was written on
  const streamed = createMemo<boolean>((prev) => prev === true || props.live === true)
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
        <Show when={streamed()} fallback={<code data-lang={lang()}>{drawn(highlight(text(), lang()))}</code>}>
          <Streamed text={text()} lang={lang()} live={props.live === true} />
        </Show>
      </pre>
    </div>
  )
}

interface RenderedPiece {
  piece: Piece
  el: HTMLSpanElement
  plain: boolean
}

const Streamed = (props: { text: string; lang: string | undefined; live: boolean }) => {
  let codeEl!: HTMLElement
  let prevPieces: readonly Piece[] | undefined
  let prevLen = 0
  let batches: readonly BirthBatch[] = []
  let prevReveal: RevealState | undefined
  let lastHighlightAt = -Infinity
  let lastTokens: readonly Token[] = []
  let lastHighlightedText = ""
  let lastLang: string | undefined
  let throttleTimer: ReturnType<typeof setTimeout> | undefined
  const [tick, setTick] = createSignal(0)
  const rendered: RenderedPiece[] = []

  onSettled(() => () => clearTimeout(throttleTimer))

  createEffect(
    () => ({ text: props.text, lang: props.lang, live: props.live, tick: tick() }),
    ({ text, lang, live }) => {
      if (!codeEl) return
      const now = performance.now()
      const len = text.length
      let reveal: RevealState | undefined
      if (!live) {
        if (len === prevLen) {
          reveal = prevReveal
        } else {
          prevLen = len
          batches = []
          reveal = undefined
        }
      } else {
        batches = grow(batches, prevLen, len, now)
        prevLen = len
        reveal = batches.length ? { batches, now } : undefined
      }
      prevReveal = reveal

      // Highlight immediately for small/finished blocks or after throttle window; for large streaming blocks,
      // append the freshly arrived tail as plain text until the next highlight slice so 60Hz frames stay light.
      const canDefer =
        live &&
        len > LARGE_STREAM_CHARS &&
        lang === lastLang &&
        lastHighlightedText.length > 0 &&
        len >= lastHighlightedText.length &&
        text.startsWith(lastHighlightedText) &&
        now - lastHighlightAt < LARGE_HIGHLIGHT_MS
      let tokens: readonly Token[]
      if (canDefer) {
        tokens =
          len > lastHighlightedText.length
            ? [...lastTokens, { kind: "plain" as const, text: text.slice(lastHighlightedText.length) }]
            : lastTokens
        if (throttleTimer === undefined) {
          throttleTimer = setTimeout(
            () => {
              throttleTimer = undefined
              setTick((n) => n + 1)
            },
            Math.max(0, LARGE_HIGHLIGHT_MS - (now - lastHighlightAt)),
          )
        }
      } else {
        clearTimeout(throttleTimer)
        throttleTimer = undefined
        tokens = highlight(text, lang)
        lastTokens = tokens
        lastHighlightedText = text
        lastLang = lang
        lastHighlightAt = now
      }

      const pieces = place(prevPieces, tokens)
      prevPieces = pieces
      const firstLive = reveal?.batches[0]?.start ?? Infinity

      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i]
        const needsBlur = !!reveal && p.at + p.text.length > firstLive
        const old = rendered[i]
        if (old && old.piece === p && old.plain && !needsBlur) continue
        const cls = CLASS[p.kind] ?? ""
        if (old && old.piece.kind === p.kind) {
          if (needsBlur) {
            fillBlurred(old.el, p.text, p.at, reveal!)
            old.plain = false
          } else {
            old.el.textContent = p.text
            old.plain = true
          }
          old.piece = p
        } else {
          const el = document.createElement("span")
          if (cls) el.className = cls
          if (needsBlur) fillBlurred(el, p.text, p.at, reveal!)
          else el.textContent = p.text
          if (old) old.el.replaceWith(el)
          else codeEl.appendChild(el)
          rendered[i] = { piece: p, el, plain: !needsBlur }
        }
      }
      while (rendered.length > pieces.length) {
        rendered.pop()!.el.remove()
      }
    },
  )

  return <code data-lang={props.lang} ref={(el) => (codeEl = el)} />
}
