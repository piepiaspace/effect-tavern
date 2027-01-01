// Selected node detail pane for the Timeline page (timeline.tsx).
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, For, Show } from "solid-js"
import { ask } from "./controls.tsx"
import { Chat, Checkout, Probe, Stack, Trash } from "./icons.tsx"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { plain, Prose } from "./prose.tsx"
import { SiblingKind } from "./turn-actions.tsx"
import { apart, heading, lineOf, versions } from "./record.ts"
import type { Id } from "./turn-state.ts"
import { prose } from "./reading-line.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

const Chips = (p: { of: Node["invocations"] }) => (
  <For each={p.of} keyed={(i) => i.resourceId}>
    {(item) => <span class="chip invocation">{item().title || t("prompts.untitled")}</span>}
  </For>
)

export const TimelineNodePane = (props: {
  all: L.Log<Node>
  sel: Node | undefined
  target: Id | null
  busy: boolean
  headingSpec: Parameters<typeof heading>[0]
  onLine: ReadonlySet<Id>
  isHead: (id: Id) => boolean
  onSelect: (id: Id) => void
  onCheckout: (id: Id) => void
  onOpenInReader: (id: Id) => void
  onInspect: (id: Id) => void
  onDrop: (id: Id) => Promise<void>
}) => {
  const depth = (id: Id) => L.chain(props.all, id).length
  const dropAsk = (id: Id) =>
    L.below(props.all, id)
      ? t("timeline.dropConfirm", { id, n: L.below(props.all, id) })
      : t("timeline.dropOne", { id })
  const vs = createMemo(() => (props.sel ? versions(props.all, props.sel) : { list: [], index: -1, varied: false }))
  const told = createMemo(() => apart(vs().list.map((s) => plain(prose(s)))))

  return (
    <section class="pane node" aria-label={t("common.node")} data-selectable>
      <Show when={props.sel} fallback={<p class="dim">{t("timeline.noneSelected")}</p>}>
        {(n) => (
          <>
            <div class="flex flex-col gap-2 pb-3">
              <div class="flex items-center justify-between gap-2">
                <h2 class="m-0 inline-flex items-center gap-2 text-heading font-semibold text-ink">
                  {t("common.turnN", { n: depth(n().id) })} <span class="v">#{n().id}</span>
                  <Show when={props.isHead(n().id)}>
                    <span class="tag solid">{t("timeline.currentBadge")}</span>
                  </Show>
                  <Show when={!props.isHead(n().id) && props.onLine.has(n().id)}>
                    <span class="tag ok">{t("timeline.onLine")}</span>
                  </Show>
                  <Show when={n().proseStatus === "stopped" || n().proseStatus === "truncated"}>
                    <span class="tag bad">
                      {t(n().proseStatus === "stopped" ? "common.stopped" : "common.truncated")}
                    </span>
                  </Show>
                </h2>
                <span class="acts inline-flex items-center gap-1">
                  <Show
                    when={props.all.head !== props.target}
                    fallback={
                      <span class="px-1 text-caption text-ink-3">
                        {t("timeline.atNode", { id: props.target ?? "" })}
                      </span>
                    }
                  >
                    <button
                      type="button"
                      class="inline-flex h-7 items-center gap-1 rounded-pill bg-ink px-3 text-caption font-semibold text-surface-1 [&_svg]:size-[13px]"
                      disabled={props.busy}
                      onClick={() => props.onCheckout(n().id)}
                    >
                      <Checkout aria-hidden="true" />
                      {t("timeline.checkoutNode", { id: props.target ?? "" })}
                    </button>
                  </Show>
                  <Tip
                    label={t("timeline.openInReader")}
                    class="icon size-7 text-ink-2 [&_svg]:size-[15px]"
                    disabled={props.busy && !props.onLine.has(n().id)}
                    onClick={() => props.onOpenInReader(n().id)}
                  >
                    <Chat />
                  </Tip>
                  <Tip
                    label={t("side.inspector")}
                    class="icon size-7 text-ink-2 [&_svg]:size-[15px]"
                    onClick={() => props.onInspect(n().id)}
                  >
                    <Probe />
                  </Tip>
                  <Tip
                    label={t("promptTree.afterNode")}
                    class="icon size-7 text-ink-2 [&_svg]:size-[15px]"
                    onClick={() => previewFromPlay({ nodeId: n().id })}
                  >
                    <Stack aria-hidden="true" />
                  </Tip>
                  <Tip
                    label={t("timeline.dropSubtree")}
                    class="icon size-7 text-ink-2 [&_svg]:size-[15px] hover:enabled:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] hover:enabled:text-danger active:enabled:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] active:enabled:text-danger"
                    disabled={props.busy}
                    onClick={() => {
                      const id = n().id
                      const drop = props.onDrop
                      ask(dropAsk(id), () => void drop(id))
                    }}
                  >
                    <Trash />
                  </Tip>
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-1 text-caption text-ink-3 [&>span+span]:before:content-['·_']">
                <Show when={n().parent !== null}>
                  <span>
                    {t("timeline.parent")} <b class="font-semibold text-ink-2">#{n().parent}</b>
                  </span>
                </Show>
                <Show when={n().sibling || vs().list.length > 1}>
                  <span class="inline-flex items-center gap-half">
                    <SiblingKind of={n().sibling} />
                    <Show when={vs().list.length > 1}>
                      {vs().index + 1}/{vs().list.length}
                    </Show>
                  </span>
                </Show>
                <Show when={heading(props.headingSpec, n(), props.all)}>{(h) => <span>{h()}</span>}</Show>
                <span>
                  {t("timeline.belowN", { n: L.below(props.all, n().id) })}
                  <Show when={props.target !== n().id}> {t("timeline.leafN", { id: props.target ?? "" })}</Show>
                </span>
              </div>
            </div>
            {/* the turn's versions, over what is read: picking one changes everything under it. A row is told from
                the others by its reply, from the sentence where they part; by its line too where the lines differ */}
            <Show when={vs().list.length > 1}>
              <div class="flex max-h-64 flex-none flex-col gap-half overflow-y-auto overscroll-contain">
                <For each={vs().list} keyed={(s) => s.id}>
                  {(s, i) => (
                    <button
                      type="button"
                      class="flex flex-none items-center gap-2 rounded-base px-2 py-1 text-left [font:inherit] [&_svg]:size-[11px] [&>svg]:flex-none text-ink-2 not-aria-[current=true]:hover:bg-alpha-1 hover:text-ink active:bg-alpha-2 active:text-ink aria-[current=true]:bg-alpha-2 aria-[current=true]:text-ink"
                      aria-current={s().id === n().id ? "true" : undefined}
                      onClick={() => props.onSelect(s().id)}
                    >
                      <span class="v">#{s().id}</span>
                      <SiblingKind of={s().sibling} fallback={<span class="w-[11px] flex-none" />} />
                      <span class="min-w-0 flex-1 truncate text-body">
                        <Show when={vs().varied}>
                          <b class="mr-2 font-semibold">{lineOf(s())}</b>
                        </Show>
                        {told()[i()]}
                      </span>
                      <Show when={s().proseStatus === "stopped" || s().proseStatus === "truncated"}>
                        <span class="tag bad">
                          {t(s().proseStatus === "stopped" ? "common.stopped" : "common.truncated")}
                        </span>
                      </Show>
                      <Show when={props.isHead(s().id)}>
                        <span class="tag solid">{t("timeline.currentBadge")}</span>
                      </Show>
                      <Show when={L.below(props.all, s().id)}>{(k) => <span class="text-ink-3">+{k()}</span>}</Show>
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <Show
              when={n().input.text || n().input.note || n().invocations.length > 0}
              fallback={<span class="dim">{t(prose(n()) ? "timeline.openingOnly" : "timeline.wordless")}</span>}
            >
              <div class="spoke">
                <Show when={n().input.text || (!n().input.note && n().invocations.length > 0)}>
                  <div class="said">
                    <Chips of={n().invocations} />
                    {n().input.text && <span class="text">{n().input.text}</span>}
                  </div>
                </Show>
                <Show when={n().input.note}>
                  <div class="said note">
                    {!n().input.text && <Chips of={n().invocations} />}
                    <span class="text">{n().input.note}</span>
                  </div>
                </Show>
              </div>
            </Show>
            <Show when={prose(n())}>
              {(text) => (
                <div class="flex flex-col gap-[var(--gap-item)] font-prose text-prose leading-prose text-ink">
                  <Prose text={text()} />
                </div>
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
