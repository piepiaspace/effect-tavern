// The agent's work as a trace (#352): one row a call, said as a sentence (chat-activity.ts) with its state in the row
// itself, opening onto what the call read or wrote in the shape a person reads it: a manual page as prose, a search as
// its hits, a validation as its findings, a settings change as a diff, a script as code. A tool this page has no
// drawing for shows its input and output as outlines. Beside it, the run's one live line: what the model is doing now,
// and to what.
import type { ChatLivePart, ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Dynamic, type JSX } from "@solidjs/web"
import { createContext, createMemo, createSignal, For, Match, Show, Switch, useContext } from "solid-js"
import { roleName, roleOf } from "./agents.ts"
import { read } from "./bridge.ts"
import {
  describe,
  digest,
  EMPTY_INDEX,
  errorKey,
  type ChatIndex,
  type Line,
  type Names,
  type Now,
  type Phrase,
} from "./chat-activity.ts"
import { Body } from "./chat-trace-body.tsx"
import { externalMcp, externalToolName, isExternalTool } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import {
  Card,
  Caret,
  Chat,
  Clue,
  Cube,
  Edit,
  History,
  List,
  Model,
  Play,
  Plugs,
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
import { agents, cards, cardTitle, hats, packs, personas, providers } from "./library.ts"
import { plain, Prose } from "./prose.tsx"
import { Orb } from "./turn-status.tsx"

export { Body }

/** Conversation-scoped index of drafts and receipts on the active branch (provided by ChatPage). */
export const ChatHistory = createContext<() => ChatIndex>(() => EMPTY_INDEX)

/** The library's and conversation's names for the ids a call carries. Read inside JSX or a memo: it follows both. */
export const useNames = (): Names => {
  const shelf = read(cards)
  const history = useContext(ChatHistory)
  const roles = read(agents)
  const tables = { provider: read(providers), persona: read(personas), hat: read(hats), pack: read(packs) }
  const agentName = (id: string): string | undefined => {
    const role = roleOf(roles(), id)
    return role && roleName(role)
  }
  const settingName = (id: string): string | undefined => {
    const role = agentName(id)
    if (role) return role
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
    if (kind === "agent") return agentName(id)
    if (kind === "external") return externalToolName(id) ?? externalMcp().find((s) => s.id === id)?.name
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
      if (target.kind === "routing") return t("settings.agents")
      if (target.kind === "agent") return agentName(target.id)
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
  cards_unroll: Card,
  attachments_list: List,
  attachments_read: Read,
  prompt_preview: Tree,
  world_act: Cube,
  world_holds: Cube,
  world_patch: Cube,
  world_story: Cube,
  ask_user: Chat,
  code_run: Play,
  read_output: Read,
  diagnostics_incident: Probe,
  diagnostics_messages: Probe,
}
export const ToolIcon = (props: { name: string }) => (
  <Dynamic component={ICONS[props.name] ?? (isExternalTool(props.name) ? Plugs : Tool)} aria-hidden="true" />
)

const phrase = (p: Phrase): string => t(p.key, p.params)
/** The first object/kind a line names as one concise chip, with every remaining item folded into `+N`. */
const chipsOf = (line: Line): { readonly label?: string; readonly more: number } => {
  if (line.object) return { label: line.object, more: 0 }
  const labels = [...(line.kinds ?? []).map((k) => t(k)), ...(line.items ?? [])]
  const extra = (line.kindsMore ?? 0) + (line.itemsMore ?? 0)
  return { label: labels[0], more: Math.max(0, labels.length - 1) + extra }
}
/** A single concise label for inline prose templates (e.g. `NowLine` afterObject). */
const firstChip = (line: Line): string | undefined => chipsOf(line).label
/** The same with its kind said first, for a standalone card title (a receipt, a question). */
export const named = (line: Line): string | undefined =>
  [...(line.kinds ?? []).map((k) => t(k)), ...(line.object ? [line.object] : (line.items ?? []))].join(" ") || undefined

const Chips = (props: { label?: string; more?: number }) => (
  <Show when={props.label}>
    {(label) => (
      <span class="chips">
        <span class="chip">{label()}</span>
        <Show when={(props.more ?? 0) > 0}>
          <span class="more">+{props.more}</span>
        </Show>
      </span>
    )}
  </Show>
)

const took = (ms: number | undefined): string | undefined => {
  if (ms === undefined || ms < 1000) return undefined
  const s = Math.round(ms / 1000)
  return s < 60 ? t("trace.seconds", { s }) : t("trace.minutes", { m: Math.floor(s / 60), s: s % 60 })
}
export { took }

// ───────── The live line ─────────

/** What the run is doing now, beside the orb. Only the verb shimmers; what it acts on stays still to be read. */
export const NowLine = (props: { now: Now; ms?: number }) => {
  const view = createMemo(
    (): { orb: Parameters<typeof Orb>[0]["state"]; verb: string; what?: string; more?: number; still?: boolean } => {
      const n = props.now
      switch (n.at) {
        case "asking":
          return { orb: "breathing", verb: t("trace.asking") }
        case "thinking":
          return { orb: "working", verb: t("app.phaseThinking") }
        case "writing":
          return { orb: "composing", verb: t(n.line.writing ?? n.line.verb), what: firstChip(n.line) }
        case "running":
          return {
            orb: n.line.orb,
            verb: t(n.line.verb),
            what: firstChip(n.line),
            more: n.more || undefined,
          }
        case "gated":
          return n.line.verb === "trace.askUser"
            ? { orb: "listening", verb: t("chain.choosing"), still: true }
            : { orb: "listening", verb: t("chain.confirmation"), what: t(n.line.verb), still: true }
        case "digesting": {
          const what = firstChip(n.line)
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
      <Show when={view().what}>{(what) => <span class="chip">{what()}</span>}</Show>
      <Show when={view().more}>{(more) => <span class="more">+{more()}</span>}</Show>
      {/* a clock is looked at, never read out: the line announces what it is doing, not each second of it */}
      <Show when={took(props.ms)}>
        {(time) => (
          <span class="took" aria-hidden="true">
            {time()}
          </span>
        )}
      </Show>
    </span>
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
  const waits = () => t(props.call.name === "ask_user" ? "chain.choosing" : "chain.confirmation")
  const outcome = (): string | undefined => {
    switch (props.call.status) {
      case "failed":
        return t(errorKey(props.call.error?.code))
      case "denied":
        return t("chat.call.denied")
      case "aborted":
        return t("chat.call.aborted")
      case "awaiting_input":
        return waits()
      default:
        if (props.held) return waits()
        if (live() && props.call.progress?.label) return props.call.progress.label
        return line().result && phrase(line().result!)
    }
  }
  const chips = createMemo(() => chipsOf(line()))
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
      <Chips label={chips().label} more={chips().more} />
      <Show when={outcome()}>{(text) => <span class="state">{text()}</span>}</Show>
      <Show when={took(props.call.ms)}>{(time) => <span class="took">{time()}</span>}</Show>
    </>
  )
}
export const amiss = (call: ChatLiveToolCall, names: Names) => (describe(call, names).amiss ? "" : undefined)

/** What a finished passage of work did (chat-activity.ts `digest`), in one line. */
export const Digest = (props: { calls: readonly ChatLiveToolCall[]; names: Names }) => {
  const said = createMemo(() => digest(props.calls, props.names), {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  })
  return (
    <>
      <span class="summary">
        {said().done.length
          ? said().done.map(phrase).join(t("chat.sum.sep"))
          : t("chain.tried", { n: props.calls.length })}
      </span>
      <Show when={said().more}>{(more) => <span class="count">+{more()}</span>}</Show>
    </>
  )
}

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

/** Consecutive calls of the same read/simulation tool folded into one compact row, expandable to each call. */
export const BatchRow = (props: {
  name: string
  calls: readonly ChatLiveToolCall[]
  conv: StoryId
  names: Names
  held: ReadonlySet<string>
  onExpand?: () => void
}) => {
  const [seen, setSeen] = createSignal(false)
  const summary = createMemo(() => {
    const lines = props.calls.map((c) => describe(c, props.names))
    const chips = lines.map(chipsOf)
    const labels = [...new Set(chips.flatMap((c) => (c.label ? [c.label] : [])))]
    const extraMore = chips.reduce((sum, c) => sum + c.more, 0)
    const more = Math.max(0, labels.length - 1) + extraMore
    const failed = props.calls.filter((c) => c.status === "failed").length
    const ms = props.calls.reduce((sum, c) => sum + (c.ms ?? 0), 0) || undefined
    return {
      verb: lines[0]?.verb ?? ("trace.tool" as const),
      label: labels[0],
      more,
      showCount: more !== props.calls.length - 1,
      failed,
      ms,
    }
  })
  return (
    <Collapsible
      class="chat-tool chat-batch"
      data-amiss={summary().failed ? "" : undefined}
      onOpenChange={(open) => {
        if (!open) return
        setSeen(true)
        props.onExpand?.()
      }}
    >
      <CollapsibleTrigger class="head">
        <span class="glyph">
          <ToolIcon name={props.name} />
          <Caret class="caret" aria-hidden="true" />
        </span>
        <span class="name">{t(summary().verb)}</span>
        <Chips label={summary().label} more={summary().more} />
        <Show when={summary().showCount}>
          <span class="count">{t("trace.batchCount", { n: props.calls.length })}</span>
        </Show>
        <Show when={summary().failed}>{(n) => <span class="state">{t("trace.failed", { n: n() })}</span>}</Show>
        <Show when={took(summary().ms)}>{(time) => <span class="took">{time()}</span>}</Show>
      </CollapsibleTrigger>
      <CollapsiblePanel class="kids">
        <Show when={seen()}>
          <For each={props.calls} keyed={(c) => c.toolCallId}>
            {(call) => (
              <ToolRow
                call={call()}
                conv={props.conv}
                names={props.names}
                held={props.held.has(call().toolCallId)}
                onExpand={props.onExpand}
              />
            )}
          </For>
        </Show>
      </CollapsiblePanel>
    </Collapsible>
  )
}

/** A passage of the model's reasoning: its first words on one line, the whole of it as rich prose when opened. */
export const ThinkRow = (props: { text: string; ms?: number; onExpand?: () => void }) => (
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
      <span class="what">{plain(props.text.trim().split("\n", 1)[0])}</span>
      <Show when={took(props.ms)}>{(time) => <span class="took">{time()}</span>}</Show>
    </CollapsibleTrigger>
    <CollapsiblePanel class="body">
      <div class="chat-think" data-selectable>
        <Prose text={props.text.trim()} />
      </div>
    </CollapsiblePanel>
  </Collapsible>
)
