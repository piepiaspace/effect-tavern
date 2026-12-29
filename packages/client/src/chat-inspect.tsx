// A free chat turn's model requests (#352), on the Inspector's two-pane workbench shell: left, each step of the tool
// loop plus the turn's tool surface and omitted items; right, the selected step's request (with unchanged prefix
// folded), structured return content, and raw JSON. Both panes keep a stable scrollbar gutter so expanding never
// shifts width.
import { chatStats, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { Tree, TreeItem, TreeItemLabel } from "@ui-sdk/solid/tree"
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { read } from "./bridge.ts"
import { held } from "./chat-state.ts"
import { calls } from "./chat-wire.ts"
import { AsyncView } from "./async-view.tsx"
import { WindowTag } from "./budget-fields.tsx"
import { Digest, useNames } from "./chat-trace.tsx"
import { elapsed } from "./chat-view.ts"
import { splitStepPrefix } from "./chat-calls-diff.ts"
import { callsIn, OmittedDetail, StepDetail, ToolsDetail } from "./chat-inspect-detail.tsx"
import { Segment } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Back, Change, EyeOff, Model, Next, Prev, Tool, Warning } from "./icons.tsx"
import { Icon } from "./inspect-part.tsx"
import { close, open } from "./pages.ts"
import { omittedRows } from "./prompt-tree-state.ts"

const fmt = (n: number) => n.toLocaleString("en-US")
const ENDED: ReadonlySet<string | undefined> = new Set([undefined, "stop", "tool-calls"])

const Metrics = (props: { usage: Usage; ms: number }) => (
  <>
    <span>{elapsed(props.ms)}</span>
    <span>
      {t("inspector.in")} {fmt(props.usage.input)}
    </span>
    <span>
      {t("inspector.out")} {fmt(props.usage.output)}
    </span>
    <Show when={props.usage.reasoning !== undefined}>
      <span>
        {t("inspector.reasoning")} {fmt(props.usage.reasoning!)}
      </span>
    </Show>
    <Show when={props.usage.cacheRead > 0}>
      <span>
        {t("inspector.cacheRead")} {fmt(props.usage.cacheRead)}
      </span>
    </Show>
    <Show when={props.usage.cacheWrite > 0}>
      <span>
        {t("inspector.cacheWrite")} {fmt(props.usage.cacheWrite)}
      </span>
    </Show>
  </>
)

const CallsBody = (props: {
  node: NodeId
  turn: ChatTurn | undefined
  records: readonly ChatCall[] | undefined
  error: Error | undefined
  onOpen: () => void
}) => {
  const names = useNames()
  const list = () => {
    if (props.error) throw props.error
    return props.records ?? []
  }
  const activeTools = () => props.turn?.run?.activeTools ?? []
  const omitted = createMemo(() => omittedRows(list()[0]?.omitted ?? []))
  const [picked, setPicked] = createSignal<{ node: NodeId; id: string }>()
  const validIds = createMemo(
    () => [
      ...list().map((_, i) => `step:${i}`),
      ...(activeTools().length ? ["tools"] : []),
      ...(omitted().length ? ["omitted"] : []),
    ],
    { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
  )
  const currentId = createMemo(() => {
    const p = picked()
    const ids = validIds()
    if (p && p.node === props.node && ids.includes(p.id)) return p.id
    return ids[0] ?? null
  })
  const selectedStepIndex = createMemo(() => {
    const id = currentId()
    if (!id?.startsWith("step:")) return undefined
    const n = Number(id.slice(5))
    return Number.isInteger(n) && n >= 0 && n < list().length ? n : undefined
  })
  const choose = (id: string) => setPicked({ node: props.node, id })
  const firstMeta = () => (activeTools().length ? "tools" : omitted().length ? "omitted" : undefined)

  return (
    <div class="cols" aria-busy={!props.records && !props.error ? "true" : "false"}>
      <section class="pane pipeline scroller" aria-label={t("inspector.pipeline")}>
        <Show when={validIds().length > 0}>
          <Tree
            class="chain"
            aria-label={t("inspector.pipeline")}
            activation="automatic"
            value={currentId()}
            onValueChange={(id) => id && choose(id)}
            onAction={() => props.onOpen()}
          >
            <For each={list()}>
              {(c, i) => {
                const tools = createMemo(() => callsIn(c.out, props.turn))
                const split = createMemo(() => splitStepPrefix(i() > 0 ? list()[i() - 1]?.msgs : undefined, c.msgs))
                const bad = () => !!c.fault || split().diverged
                return (
                  <TreeItem value={`step:${i()}`}>
                    <TreeItemLabel
                      class={{
                        "ln chat-call flex items-center gap-2 px-2 rounded-base cursor-default select-none": true,
                        bad: bad(),
                      }}
                    >
                      <Icon of={bad() ? Warning : tools().length ? Change : Model} />
                      <span class="nm truncate inline-flex items-center gap-1">
                        {t("chat.step", { n: c.step + 1 })}
                      </span>
                      <span class="sum flex-1 min-w-0 items-center gap-1 overflow-hidden text-ink-3 whitespace-nowrap">
                        <Show when={split().diverged}>
                          <span class="tag warn">{t("chat.prefixChanged")}</span>
                        </Show>
                        <Show when={!ENDED.has(c.finishReason)}>
                          <span class="tag warn">{c.finishReason}</span>
                        </Show>
                        <Show when={c.fault}>
                          <span class="tag bad">{t("chat.call.failed")}</span>
                        </Show>
                        <Show when={tools().length}>
                          <Digest calls={tools()} names={names} />
                        </Show>
                      </span>
                      <span class="cost shrink-0 inline-flex items-center gap-2 text-ink-3 text-caption">
                        <span>{elapsed(c.ms)}</span>
                        <span>↓{fmt(c.usage.output)}</span>
                      </span>
                    </TreeItemLabel>
                  </TreeItem>
                )
              }}
            </For>
            <Show when={activeTools().length > 0}>
              <TreeItem value="tools" class={firstMeta() === "tools" ? "mt-2" : undefined}>
                <TreeItemLabel class="ln flex items-center gap-2 px-2 rounded-base cursor-default select-none">
                  <Tool aria-hidden="true" />
                  <span class="nm truncate inline-flex items-center gap-1">{t("chat.set.tools")}</span>
                  <span class="sum flex-1 min-w-0 items-center gap-1 overflow-hidden text-ink-3 whitespace-nowrap">
                    {activeTools().length}
                  </span>
                </TreeItemLabel>
              </TreeItem>
            </Show>
            <Show when={omitted().length > 0}>
              <TreeItem value="omitted" class={firstMeta() === "omitted" ? "mt-2" : undefined}>
                <TreeItemLabel class="ln flex items-center gap-2 px-2 rounded-base cursor-default select-none">
                  <EyeOff aria-hidden="true" />
                  <span class="nm truncate inline-flex items-center gap-1">{t("promptTree.omittedTitle")}</span>
                  <span class="sum flex-1 min-w-0 items-center gap-1 overflow-hidden text-ink-3 whitespace-nowrap">
                    {omitted().length}
                  </span>
                </TreeItemLabel>
              </TreeItem>
            </Show>
          </Tree>
        </Show>
        <Show when={props.records && !list().length}>
          <p class="dim m-0 px-2">{t("chat.noCalls")}</p>
        </Show>
      </section>
      <section class="pane node" aria-label={t("inspector.detail")} data-selectable>
        <Show when={currentId() && `${props.node}/${currentId()}`} keyed>
          <Switch>
            <Match when={selectedStepIndex() !== undefined}>
              {() => {
                const idx = () => selectedStepIndex()!
                return (
                  <StepDetail call={list()[idx()]} prev={idx() > 0 ? list()[idx() - 1] : undefined} turn={props.turn} />
                )
              }}
            </Match>
            <Match when={currentId() === "tools"}>
              <ToolsDetail tools={activeTools()} />
            </Match>
            <Match when={currentId() === "omitted"}>
              <OmittedDetail items={omitted()} />
            </Match>
          </Switch>
        </Show>
      </section>
    </div>
  )
}

export const ChatCalls = (props: { node: NodeId }) => {
  const h = read(held)
  const conv = () => h()?.id
  const turn = () => h()?.log.nodes.get(props.node)
  const [pane, setPane] = createSignal<"pipeline" | "node">("pipeline")
  const [fetched, setFetched] = createSignal<{
    key: string
    records?: readonly ChatCall[]
    error?: Error
  }>()
  const reqKey = () => {
    const id = conv()
    return id === undefined ? undefined : `${id}:${props.node}`
  }

  createEffect(
    () => [conv(), props.node] as const,
    ([id, node]) => {
      if (id === undefined) return
      const key = `${id}:${node}`
      const controller = new AbortController()
      void calls(id, node, controller.signal).then(
        (list) => setFetched({ key, records: list }),
        (cause: Error) => {
          if (!controller.signal.aborted) setFetched({ key, error: cause })
        },
      )
      return () => controller.abort()
    },
  )
  const records = () => {
    const f = fetched()
    return f && f.key === reqKey() ? f.records : undefined
  }
  const error = () => {
    const f = fetched()
    return f && f.key === reqKey() ? f.error : undefined
  }

  const versions = () => {
    const c = h()
    const n = turn()
    return c && n ? L.children(c.log, n.parent) : []
  }
  const index = () => versions().findIndex((v) => v.id === props.node)
  const step = (d: number) => {
    const to = versions()[index() + d]
    if (to) open({ calls: to.id })
  }
  const total = createMemo(() => {
    const list = records() ?? []
    return turn()?.stats ?? (list.length ? chatStats(list) : undefined)
  })
  const firstWindow = () => records()?.[0]?.window

  return (
    <div class="inspect trace chat-calls" data-pane={pane()}>
      <header class="top">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <h1>{t("chat.calls")}</h1>
        <Show when={versions().length > 1}>
          <span class="siblings nodenav inline-flex items-center gap-0.5 p-1 rounded-base bg-alpha-1 whitespace-nowrap">
            <button
              type="button"
              class="icon"
              aria-label={t("app.prevVersion")}
              disabled={index() <= 0}
              onClick={() => step(-1)}
            >
              <Prev />
            </button>
            <span class="count px-2 text-ink-2">
              {index() + 1}/{versions().length}
            </span>
            <button
              type="button"
              class="icon"
              aria-label={t("app.nextVersion")}
              disabled={index() >= versions().length - 1}
              onClick={() => step(1)}
            >
              <Next />
            </button>
          </span>
        </Show>
        <span class="spacer" />
        <Show when={total()}>
          {(stats) => (
            <span class="sums">
              <strong>{t("chat.steps", { n: stats().steps })}</strong>
              <Metrics ms={stats().ms} usage={stats().usage} />
              <Show when={firstWindow()}>{(w) => <WindowTag view={w()} />}</Show>
            </span>
          )}
        </Show>
        <span class="panes">
          <Segment
            small
            label={t("common.view")}
            value={pane()}
            options={[
              { value: "pipeline", label: t("inspector.pipeline") },
              { value: "node", label: t("inspector.detail") },
            ]}
            onPick={setPane}
          />
        </span>
      </header>
      <AsyncView>
        <CallsBody node={props.node} turn={turn()} records={records()} error={error()} onOpen={() => setPane("node")} />
      </AsyncView>
    </div>
  )
}
