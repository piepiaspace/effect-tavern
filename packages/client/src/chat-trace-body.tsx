// Expanded tool call body (#352): renders structured summaries (cards, settings, prompt previews, clamped docs,
// search hits, diffs, scripts) with raw data tucked behind an explicit toggle.
import type { ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { WireErrorInfo } from "@effect-tavern/runtime/src/trace.ts"
import type { JSX } from "@solidjs/web"
import { createEffect, createMemo, createSignal, For, lazy, Match, Show, Switch } from "solid-js"
import { AsyncView } from "./async-view.tsx"
import { Changes, changesOf } from "./chat-diff.tsx"
import { opVerb } from "./chat-activity.ts"
import { ActView, isAct, isStory, StoryView } from "./chat-trace-world.tsx"
import { formatBytes } from "./bytes.ts"
import { elapsed } from "./chat-view.ts"
import { blob } from "./chat-wire.ts"
import { Code } from "./code.tsx"
import { t } from "./i18n.ts"
import { Caret, Expand, Jump, Template } from "./icons.tsx"
import { cards } from "./library.ts"
import { openPromptTree } from "./prompt-tree-state.ts"
import { outline } from "./outline.ts"
import { Prose } from "./prose.tsx"
import { notify } from "./toast.ts"
import { Tip } from "./tooltip.tsx"

const RequestView = lazy(() => import("./request-view.tsx"), { export: "RequestView" })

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
  const [busy, setBusy] = createSignal(false)
  const load = async () => {
    const o = props.call.output
    if (o?.storage !== "blob" || busy()) return
    setBusy(true)
    try {
      setWhole(await blob(props.conv, o.hash))
    } catch {
      notify.error(t("common.loadFailed"))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={props.call.output?.storage === "blob" && props.call.output}>
      {(b) => (
        <>
          <Code class="io" chrome={false} text={whole() ?? `${b().head}\n⋯\n${b().tail}`} />
          <Show when={whole() === undefined}>
            <Tip
              class="icon sm"
              label={t("chat.showWhole", { lines: b().totalLines, size: formatBytes(b().byteLength) })}
              disabled={busy()}
              onClick={() => void load()}
            >
              <Expand />
            </Tip>
          </Show>
        </>
      )}
    </Show>
  )
}

const RawToggle = (props: { value: unknown }) => {
  const [open, setOpen] = createSignal(false)
  return (
    <Show when={!blank(props.value)}>
      <div class="raw-toggle">
        <Tip
          class="icon sm"
          label={t(open() ? "trace.hideRaw" : "trace.showRaw")}
          aria-pressed={open() ? "true" : "false"}
          onClick={() => setOpen((v) => !v)}
        >
          <Template />
        </Tip>
        <Show when={open()}>
          <Data value={props.value} />
        </Show>
      </div>
    </Show>
  )
}

const DocPreview = (props: { text: string }) => {
  const long = () => props.text.length > 500 || props.text.split("\n").length > 8
  const [expanded, setExpanded] = createSignal(false)
  return (
    <div class="doc-wrap">
      <div class={["doc", { clamped: long() && !expanded() }]} data-selectable>
        <Prose text={props.text} />
      </div>
      <Show when={long()}>
        <Tip
          class="icon sm doc-toggle"
          label={t(expanded() ? "trace.collapseDoc" : "trace.expandDoc")}
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => setExpanded((v) => !v)}
        >
          <Caret />
        </Tip>
      </Show>
    </div>
  )
}

/** The operations a script ran through its host, one row each: what it did, whether it failed, how long it took. */
const ScriptCalls = (props: { calls: readonly Rec[] }) => (
  <ol class="script-calls">
    <For each={props.calls}>
      {(call) => {
        const verb = opVerb(str(call["name"]))
        const failed = call["status"] === "error"
        return (
          <li data-status={failed ? "failed" : undefined}>
            <span class="name">{verb ? t(verb) : str(call["name"])}</span>
            <Show when={failed}>
              <span class="state">{t("chat.call.failed")}</span>
            </Show>
            <Show when={typeof call["ms"] === "number"}>
              <span class="took">{elapsed(call["ms"] as number)}</span>
            </Show>
          </li>
        )
      }}
    </For>
  </ol>
)

/** The request a preview assembled, drawn as every request is; of a card on the shelf, its Prompt Tree is a key away. */
const Preview = (props: { out: Rec; card: unknown }) => {
  const size = () => rec(props.out["size"])
  const narrator = () => rec(props.out["narrator"])
  const card = () => cards().find((c) => c.id === props.card)
  return (
    <>
      <div class="preview-meta">
        <span class="chip">{t("trace.messages", { n: (props.out["messages"] as unknown[]).length })}</span>
        <Show when={typeof size()["total"] === "number"}>
          <span class="chip">{t("trace.tokens", { n: size()["total"] as number })}</span>
        </Show>
        <Show when={str(narrator()["model"])}>{(m) => <span class="chip">{m()}</span>}</Show>
        <Show when={str(rec(narrator()["hat"])["name"])}>{(h) => <span class="chip">{h()}</span>}</Show>
        <Show when={card()}>
          {(c) => (
            <button
              type="button"
              class="btn sm ghost"
              onClick={() => openPromptTree({ owner: "card", cardId: c().id })}
            >
              {t("promptTree.preview")}
              <Jump aria-hidden="true" />
            </button>
          )}
        </Show>
      </div>
      <Findings items={rows(props.out["diagnostics"])} />
      <AsyncView>
        <RequestView
          messages={props.out["messages"] as readonly Message[]}
          wireError={props.out["wireError"] as WireErrorInfo | undefined}
          compact
        />
      </AsyncView>
    </>
  )
}

const parseStored = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw // a script's own text
  }
}

const StoredPending = (props: { error: Error | undefined }) => {
  const message = () => {
    if (props.error) throw props.error
    return t("common.loading")
  }
  return <p class="dim">{message()}</p>
}

/** A result kept apart, read whole and as the value it was. */
const Stored = (props: { conv: StoryId; hash: ObjectId; children: (value: () => unknown) => JSX.Element }) => {
  const [state, setState] = createSignal<{ loaded: true; value: unknown } | { loaded: false; error?: Error }>({
    loaded: false,
  })
  const conv = createMemo(() => props.conv)
  const hash = createMemo(() => props.hash)
  // effect + signal, not an async memo: an on-demand blob read never holds outer reactive writes and aborts on unmount
  createEffect(
    () => ({ conv: conv(), hash: hash() }),
    (at) => {
      setState({ loaded: false })
      const ctl = new AbortController()
      void blob(at.conv, at.hash, ctl.signal).then(
        (raw) => {
          if (!ctl.signal.aborted) setState({ loaded: true, value: parseStored(raw) })
        },
        (cause: unknown) => {
          if (!ctl.signal.aborted)
            setState({ loaded: false, error: cause instanceof Error ? cause : new Error(String(cause)) })
        },
      )
      return () => ctl.abort()
    },
  )
  return (
    <Show
      when={state().loaded ? (state() as { loaded: true; value: unknown }) : undefined}
      fallback={
        <StoredPending error={state().loaded ? undefined : (state() as { loaded: false; error?: Error }).error} />
      }
    >
      {(ready) => props.children(() => ready().value)}
    </Show>
  )
}
/** The calls whose results are drawn: one kept apart is read whole as its row opens. Any other shows its two ends. */
const DRAWN = new Set([
  "docs_read",
  "docs_search",
  "cards_read",
  "cards_list",
  "config_read",
  "prompt_preview",
  "world_act",
  "world_story",
  "code_run",
])

export const Body = (props: { call: ChatLiveToolCall; conv: StoryId }) => {
  const apart = () =>
    props.call.output?.storage === "blob" && DRAWN.has(props.call.name) ? props.call.output : undefined
  return (
    <Show
      when={apart()}
      fallback={
        <Drawing
          call={props.call}
          conv={props.conv}
          out={props.call.output?.storage === "inline" ? props.call.output.value : undefined}
        />
      }
    >
      {(b) => (
        <AsyncView>
          <Stored conv={props.conv} hash={b().hash}>
            {(value) => <Drawing call={props.call} conv={props.conv} out={value()} read />}
          </Stored>
        </AsyncView>
      )}
    </Show>
  )
}

/** `read`: `out` is the whole of a result kept apart. */
const Drawing = (props: { call: ChatLiveToolCall; conv: StoryId; out: unknown; read?: boolean }) => {
  const input = () => rec(props.call.input)
  const out = () => props.out
  const o = () => rec(out())
  const listed = () => rows(o()["hits"] ?? o()["pages"] ?? o()["results"] ?? o()["cards"])
  const cardOut = () => rec(o()["card"])
  const targetsOut = () => rows(o()["targets"])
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
        <Match when={props.call.output?.storage === "blob" && !props.read}>
          <Data value={props.call.input} />
        </Match>
        <Match when={props.call.name === "docs_read" && str(o()["text"])}>
          {(text) => <DocPreview text={text()} />}
        </Match>
        <Match when={props.call.name === "cards_read" && !blank(cardOut())}>
          <div class="summary-card" data-selectable>
            <strong>{str(cardOut()["title"]) || str(rec(o()["draft"])["title"]) || str(cardOut()["id"])}</strong>
            <Show when={str(cardOut()["summary"]) || str(cardOut()["description"])}>{(s) => <p>{s()}</p>}</Show>
          </div>
          <RawToggle value={out()} />
        </Match>
        <Match when={props.call.name === "config_read" && targetsOut().length > 0}>
          <ul class="hits" data-selectable>
            <For each={targetsOut()}>
              {(row) => (
                <li>
                  <strong>
                    {str(row["name"]) || (row["kind"] === "routing" ? t("settings.routing") : str(row["id"]))}
                  </strong>
                </li>
              )}
            </For>
          </ul>
          <RawToggle value={out()} />
        </Match>
        <Match when={props.call.name === "prompt_preview" && Array.isArray(o()["messages"])}>
          <Preview out={o()} card={input()["card"]} />
          <RawToggle value={out()} />
        </Match>
        <Match when={props.call.name === "world_act" && isAct(props.out) && props.out}>
          {(act) => (
            <>
              <ActView input={input()} output={act()} />
              <RawToggle value={act()} />
            </>
          )}
        </Match>
        <Match when={props.call.name === "world_story" && isStory(props.out) && props.out}>
          {(story) => (
            <>
              <StoryView output={story()} />
              <RawToggle value={story()} />
            </>
          )}
        </Match>
        <Match when={listed().length > 0}>
          <Hits items={listed()} />
        </Match>
        <Match when={props.call.name === "code_run" && str(input()["script"])}>
          {(script) => (
            <>
              <ScriptCalls calls={rows(o()["calls"])} />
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
      <Show when={!props.read}>
        <Whole call={props.call} conv={props.conv} />
      </Show>
    </>
  )
}
