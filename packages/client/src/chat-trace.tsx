// The agent's work as a trace (#352): one row a call, said as a sentence (chat-activity.ts) with its state in the row
// itself, opening onto what the call read or wrote in the shape a person reads it: a manual page as prose, a search as
// its hits, a validation as its findings, a settings change as a diff, a script as code. A tool this page has no
// drawing for shows its input and output as outlines. Beside it, the run's one live line: what the model is doing now,
// and to what.
import type { ChatLivePart, ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Button } from "@ui-sdk/solid/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Dynamic, type JSX } from "@solidjs/web"
import { createContext, createMemo, createSignal, For, Match, Show, Switch, useContext } from "solid-js"
import { read } from "./bridge.ts"
import {
  describe,
  EMPTY_INDEX,
  errorKey,
  type ChatIndex,
  type Line,
  type Names,
  type Now,
  type Phrase,
} from "./chat-activity.ts"
import { Changes, changesOf } from "./chat-diff.tsx"
import { bytes } from "./chat-view.ts"
import { blob } from "./chat-wire.ts"
import { Code } from "./code.tsx"
import { t } from "./i18n.ts"
import {
  Card,
  Caret,
  Clue,
  Cube,
  Edit,
  History,
  List,
  Model,
  Play,
  Probe,
  Read,
  Restore,
  Scales,
  Sliders,
  Tool,
  Tree,
  Trash,
  Write,
} from "./icons.tsx"
import { cards, cardTitle, hats, packs, personas, providers } from "./library.ts"
import { outline } from "./outline.ts"
import { Prose } from "./prose.tsx"
import { notify } from "./toast.ts"
import { Orb } from "./turn-status.tsx"

/** Conversation-scoped index of drafts and receipts on the active branch (provided by ChatPage). */
export const ChatHistory = createContext<() => ChatIndex>(() => EMPTY_INDEX)

/** The library's and conversation's names for the ids a call carries. Read inside JSX or a memo: it follows both. */
export const useNames = (): Names => {
  const shelf = read(cards)
  const history = useContext(ChatHistory)
  const tables = { provider: read(providers), persona: read(personas), hat: read(hats), pack: read(packs) }
  const settingName = (id: string): string | undefined => {
    for (const table of Object.values(tables)) {
      const hit = table().find((row) => row.id === id)?.name
      if (hit) return hit
    }
    return undefined
  }
  const cardName = (id: string): string | undefined => {
    const row = shelf().find((c) => c.id === id)
    return row ? cardTitle(row) : undefined
  }
  return (kind, id) => {
    if (kind === "routing") return undefined
    if (kind === "card") return cardName(id)
    if (kind === "setting") return settingName(id)
    if (kind === "draft") {
      const ref = history().drafts.get(id)
      if (!ref) return undefined
      return ref.title || (ref.card ? cardName(ref.card) : undefined)
    }
    if (kind === "receipt") {
      const target = history().receipts.get(id)
      if (!target) return undefined
      if (target.kind === "routing") return t("settings.routing")
      if (target.kind === "card") return cardName(target.id)
      return tables[target.kind]().find((row) => row.id === target.id)?.name || undefined
    }
    return tables[kind]().find((row) => row.id === id)?.name || undefined
  }
}

const ICONS: Record<string, (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element> = {
  docs_list: Read,
  docs_read: Read,
  docs_search: Clue,
  catalog_search: Clue,
  catalog_inspect: List,
  config_read: Sliders,
  config_propose: Edit,
  config_apply: Sliders,
  receipts_list: History,
  receipts_undo: Restore,
  cards_list: Card,
  cards_read: Card,
  cards_validate: Scales,
  cards_draft: Write,
  cards_discard: Trash,
  prompt_preview: Tree,
  world_act: Cube,
  world_holds: Cube,
  world_patch: Cube,
  world_story: Cube,
  code_run: Play,
  read_output: Read,
  diagnostics_incident: Probe,
  diagnostics_messages: Probe,
}
export const ToolIcon = (props: { name: string }) => (
  <Dynamic component={ICONS[props.name] ?? Tool} aria-hidden="true" />
)

const phrase = (p: Phrase): string => t(p.key, p.params)
/** What a line is about, as the row's quiet second half: the thing by name, else the kinds it names. */
const about = (line: Line): string | undefined =>
  line.object ??
  (line.kinds?.length
    ? line.kinds.map((k) => t(k)).join(" · ") + (line.kindsMore ? ` +${line.kindsMore}` : "")
    : undefined)
/** The same with its kind said first, for a title that stands alone (a receipt, a question). */
export const named = (line: Line): string | undefined =>
  [...(line.kinds ?? []).map((k) => t(k)), ...(line.object ? [line.object] : [])].join(" · ") || undefined

const took = (ms: number | undefined): string | undefined => {
  if (ms === undefined || ms < 1000) return undefined
  const s = Math.round(ms / 1000)
  return s < 60 ? t("trace.seconds", { s }) : t("trace.minutes", { m: Math.floor(s / 60), s: s % 60 })
}
export { took }

// ───────── The live line ─────────

/** What the run is doing now, beside the orb. Only the verb shimmers; what it acts on stays still to be read. */
export const NowLine = (props: { now: Now }) => {
  const view = createMemo(
    (): { orb: Parameters<typeof Orb>[0]["state"]; verb: string; what?: string; still?: boolean } => {
      const n = props.now
      switch (n.at) {
        case "asking":
          return { orb: "breathing", verb: t("trace.asking") }
        case "thinking":
          return { orb: "working", verb: t("app.phaseThinking") }
        case "writing":
          return { orb: "composing", verb: t(n.line.writing ?? n.line.verb), what: about(n.line) }
        case "running":
          return {
            orb: n.line.orb,
            verb: t(n.line.verb),
            what: [about(n.line), n.more ? `+${n.more}` : ""].filter(Boolean).join(" ") || undefined,
          }
        case "gated":
          return { orb: "listening", verb: t("chain.confirmation"), what: t(n.line.verb), still: true }
        case "digesting": {
          const what = about(n.line)
          return {
            orb: "working",
            verb: what ? t("trace.afterObject", { what }) : t("trace.afterVerb", { verb: t(n.line.verb) }),
          }
        }
      }
    },
  )
  return (
    <span class="turn-status chat-status" role="status">
      <Orb state={view().orb} />
      <Show when={view().verb} keyed>
        {(verb) => <span class={{ "turn-status-text": !view().still }}>{verb}</span>}
      </Show>
      <Show when={view().what}>{(what) => <span class="what">{what()}</span>}</Show>
    </span>
  )
}

// ───────── A call's body ─────────

type Rec = Readonly<Record<string, unknown>>
const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {})
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const rows = (v: unknown): readonly Rec[] => (Array.isArray(v) ? v.map(rec) : [])
const blank = (v: unknown) =>
  v === null || v === undefined || v === "" || (typeof v === "object" && !Object.keys(v).length)

const Data = (props: { value: unknown }) => (
  <Show when={!blank(props.value)}>
    <Code
      class="io"
      chrome={false}
      lang={typeof props.value === "string" ? undefined : "yaml"}
      text={outline(props.value)}
    />
  </Show>
)

/** A search's or a listing's rows: what each is called, where it is, and the words that matched. */
const Hits = (props: { items: readonly Rec[] }) => (
  <ul class="hits" data-selectable>
    <For each={props.items}>
      {(hit) => (
        <li>
          <strong>{str(hit["heading"]) || str(hit["title"]) || str(hit["name"]) || str(hit["id"])}</strong>
          <Show when={str(hit["heading"]) && str(hit["title"])}>
            <span class="where">{str(hit["title"])}</span>
          </Show>
          <Show when={str(hit["snippet"]) || str(hit["description"]) || str(hit["summary"])}>
            {(words) => <p>{words()}</p>}
          </Show>
        </li>
      )}
    </For>
  </ul>
)

/** Findings as the tools give them: a record each, or a bare sentence. */
const found = (v: unknown): readonly Rec[] =>
  Array.isArray(v) ? v.map((d) => (typeof d === "string" ? { message: d } : rec(d))) : []

const Findings = (props: { items: readonly Rec[] }) => (
  <ul class="findings" data-selectable>
    <For each={props.items}>
      {(d) => (
        <li data-level={str(d["level"]) || "error"}>
          <Show when={str(d["path"])}>{(path) => <code>{path()}</code>}</Show>
          <span>{str(d["message"]) || outline(d)}</span>
          <Show when={str(d["hint"])}>{(hint) => <p>{hint()}</p>}</Show>
        </li>
      )}
    </For>
  </ul>
)

const Whole = (props: { call: ChatLiveToolCall; conv: StoryId }) => {
  const [whole, setWhole] = createSignal<string>()
  const load = async () => {
    const o = props.call.output
    if (o?.storage !== "blob") return
    try {
      setWhole(await blob(props.conv, o.hash))
    } catch {
      notify.error(t("common.loadFailed"))
    }
  }
  return (
    <Show when={props.call.output?.storage === "blob" && props.call.output}>
      {(b) => (
        <>
          <Code class="io" chrome={false} text={whole() ?? `${b().head}\n⋯\n${b().tail}`} />
          <Show when={whole() === undefined}>
            <Button class="btn sm ghost" pendingAnnouncement={t("common.loading")} onClick={load}>
              {t("chat.showWhole", { lines: b().totalLines, size: bytes(b().byteLength) })}
            </Button>
          </Show>
        </>
      )}
    </Show>
  )
}

export const Body = (props: { call: ChatLiveToolCall; conv: StoryId }) => {
  const input = () => rec(props.call.input)
  const out = () => (props.call.output?.storage === "inline" ? props.call.output.value : undefined)
  const o = () => rec(out())
  const listed = () => rows(o()["hits"] ?? o()["pages"] ?? o()["results"] ?? o()["cards"])
  /** The input and the output as outlines: every call no drawing below claims, and what a drawing leaves unsaid. */
  const plain = (
    <>
      <Data value={props.call.input} />
      <Data value={out()} />
    </>
  )
  return (
    <>
      <Show when={props.call.error}>
        {(e) => (
          <p class="error" data-selectable>
            {e().message}
          </p>
        )}
      </Show>
      <Switch fallback={plain}>
        <Match when={props.call.output?.storage === "blob"}>
          <Data value={props.call.input} />
        </Match>
        <Match when={props.call.name === "docs_read" && str(o()["text"])}>
          {(text) => (
            <div class="doc" data-selectable>
              <Prose text={text()} />
            </div>
          )}
        </Match>
        <Match when={listed().length > 0}>
          <Hits items={listed()} />
        </Match>
        <Match when={props.call.name === "code_run" && str(input()["script"])}>
          {(script) => (
            <>
              <Code class="io" chrome={false} lang="js" text={script()} />
              <Data value={"value" in o() ? o()["value"] : out()} />
              <Data value={o()["console"]} />
            </>
          )}
        </Match>
        <Match when={props.call.name === "config_propose" || props.call.name === "config_apply"}>
          <Show when={str(input()["summary"])}>{(summary) => <p data-selectable>{summary()}</p>}</Show>
          <Changes changes={changesOf(input()["changes"] ?? o()["changes"] ?? input()["set"])} />
          <Findings items={found(o()["problems"])} />
        </Match>
        <Match when={props.call.name === "cards_validate" || props.call.name === "cards_draft"}>
          <Findings items={rows(o()["diagnostics"])} />
          <Show when={input()["edit"]} fallback={<Data value={input()["card"]} />}>
            {(edit) => <Changes changes={changesOf(o()["changes"] ?? rec(edit())["set"])} />}
          </Show>
        </Match>
      </Switch>
      <Whole call={props.call} conv={props.conv} />
    </>
  )
}

// ───────── A row ─────────

/** A line is a few words and keys: two that read the same are the same. */
const sameLine = (a: Line, b: Line) => JSON.stringify(a) === JSON.stringify(b)

/** A call on one line: its icon, what it did to what, what came back, how long it took. Its state is the line's own
 *  look (CSS reads the row's `data-status`): a running call's verb shimmers, a failed one says why in place of its
 *  result, a denied or aborted one is struck through. */
export const RowFace = (props: { call: ChatLiveToolCall; names: Names; held?: boolean; caret?: boolean }) => {
  const line = createMemo(() => describe(props.call, props.names), { equals: sameLine })
  const live = () =>
    !props.held && (props.call.status === "input" || props.call.status === "called" || props.call.status === "running")
  const outcome = (): string | undefined => {
    switch (props.call.status) {
      case "failed":
        return t(errorKey(props.call.error?.code))
      case "denied":
        return t("chat.call.denied")
      case "aborted":
        return t("chat.call.aborted")
      default:
        return props.held ? t("chain.confirmation") : line().result && phrase(line().result!)
    }
  }
  return (
    <>
      <span class="glyph">
        <ToolIcon name={props.call.name} />
        <Show when={props.caret}>
          <Caret class="caret" aria-hidden="true" />
        </Show>
      </span>
      <span class={["name", { "live-text": live() }]}>
        {t(props.call.status === "input" ? (line().writing ?? line().verb) : line().verb)}
      </span>
      <Show when={about(line())}>{(what) => <span class="what">{what()}</span>}</Show>
      <Show when={outcome()}>{(text) => <span class="state">{text()}</span>}</Show>
      <Show when={took(props.call.ms)}>{(time) => <span class="took">{time()}</span>}</Show>
    </>
  )
}
export const amiss = (call: ChatLiveToolCall, names: Names) => (describe(call, names).amiss ? "" : undefined)

/** The newest of a passage of work while it runs: a few lines, the latest at the bottom, nothing to press. */
export const Ticker = (props: {
  parts: readonly Exclude<ChatLivePart, { type: "text" }>[]
  names: Names
  held: ReadonlySet<string>
}) => (
  <div class="ticker" inert>
    <For each={props.parts.slice(-TICKER)} keyed={false}>
      {(part) => (
        <Switch>
          <Match when={part().type === "tool-call" && (part() as { call: ChatLiveToolCall }).call}>
            {(call) => (
              <div class="chat-tool" data-status={call().status} data-amiss={amiss(call(), props.names)}>
                <div class="head">
                  <RowFace call={call()} names={props.names} held={props.held.has(call().toolCallId)} />
                </div>
              </div>
            )}
          </Match>
          <Match when={part().type === "reasoning" && (part() as { text: string }).text}>
            {(text) => (
              <div class="chat-tool chat-thought">
                <div class="head">
                  <span class="glyph">
                    <Model aria-hidden="true" />
                  </span>
                  <span class="what">{text().trim().split("\n").at(-1)}</span>
                </div>
              </div>
            )}
          </Match>
        </Switch>
      )}
    </For>
  </div>
)
const TICKER = 4

/** One call: its line, and under it what the call read or wrote. */
export const ToolRow = (props: {
  call: ChatLiveToolCall
  conv: StoryId
  names: Names
  /** The call waits on the player's answer: it is not running, so nothing about it moves. */
  held?: boolean
  onExpand?: () => void
}) => {
  const [seen, setSeen] = createSignal(false)
  return (
    <Collapsible
      class="chat-tool"
      data-status={props.call.status}
      data-amiss={amiss(props.call, props.names)}
      onOpenChange={(open) => {
        if (!open) return
        setSeen(true)
        props.onExpand?.()
      }}
    >
      <CollapsibleTrigger class="head">
        <RowFace call={props.call} names={props.names} held={props.held} caret />
      </CollapsibleTrigger>
      <CollapsiblePanel class="body">
        <Show when={seen()}>
          <Body call={props.call} conv={props.conv} />
        </Show>
      </CollapsiblePanel>
    </Collapsible>
  )
}

/** A passage of the model's reasoning: its first words on one line, the whole of it when opened. */
export const ThinkRow = (props: { text: string; onExpand?: () => void }) => (
  <Collapsible
    class="chat-tool chat-thought"
    onOpenChange={(open) => {
      if (open) props.onExpand?.()
    }}
  >
    <CollapsibleTrigger class="head">
      <span class="glyph">
        <Model aria-hidden="true" />
        <Caret class="caret" aria-hidden="true" />
      </span>
      <span class="what">{props.text.trim().split("\n", 1)[0]}</span>
    </CollapsibleTrigger>
    <CollapsiblePanel class="body">
      <div class="chat-think" data-selectable>
        {props.text.trim()}
      </div>
    </CollapsiblePanel>
  </Collapsible>
)
