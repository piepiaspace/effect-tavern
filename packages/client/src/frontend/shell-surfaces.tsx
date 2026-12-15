import { eligibleSurfaceViews, isViewInteractive, toStageHistory } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { FrontendRpcCall, FrontendStatus } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import { effectiveDock } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { read } from "../bridge.ts"
import { composition, draft, drafting, registry, stage, stories, working } from "../store.ts"
import {
  buildNodeSnapshot,
  createSettledNodes,
  FrontendSandbox,
  isCheckoutTransition,
  runReaderRpc,
  sameViews,
} from "./surfaces.tsx"

const DockSurface = (props: {
  readonly card: CardView | null | undefined
  readonly headNode: Node | undefined
  readonly storyId: string
  readonly turnNumber: number
  readonly status: FrontendStatus
  readonly draftProse: string | undefined
  readonly composer: { readonly text: string; readonly note: string }
  readonly slot: "side" | "top" | "bottom"
}) => {
  const views = createMemo(
    () => {
      if (!props.card?.views?.length || !props.headNode) return []
      return eligibleSurfaceViews(props.card.views, "dock", {
        theater: props.headNode.theater,
        applicableViews: props.headNode.applicableViews,
      }).filter((v) => effectiveDock(v) === props.slot)
    },
    { equals: sameViews },
  )

  return (
    <For each={[props.storyId]} keyed={(id) => id}>
      {() => {
        let prevHead: Node | undefined
        const reason = createMemo<"update" | "checkout">(() => {
          const next = props.headNode
          const r = isCheckoutTransition(prevHead, next) ? "checkout" : "update"
          prevHead = next
          return r
        })
        return (
          <Show when={views().length && props.card && props.headNode}>
            <aside class="frontend-dock" data-dock={props.slot}>
              <For each={views()} keyed={(v) => v.id}>
                {(view) => {
                  const snap = createMemo(() => {
                    const c = registry.get(composition)
                    return buildNodeSnapshot({
                      view: view(),
                      card: props.card!,
                      node: props.headNode!,
                      turnNumber: props.turnNumber,
                      latest: true,
                      interactive: isViewInteractive(view(), { head: true, busy: props.status.busy }),
                      status: props.status,
                      composer: { text: c.text, note: c.note },
                    })
                  })
                  const streaming = createMemo(() =>
                    props.draftProse !== undefined && props.headNode
                      ? { prose: props.draftProse, turnNumber: props.turnNumber + 1 }
                      : null,
                  )
                  const handleRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
                    runReaderRpc(call, { view: view(), card: props.card! }, signal)
                  return (
                    <FrontendSandbox
                      view={view()}
                      snapshot={snap()}
                      snapshotReason={reason()}
                      streamingProse={streaming()}
                      status={props.status}
                      composer={props.composer}
                      onRpc={handleRpc}
                    />
                  )
                }}
              </For>
            </aside>
          </Show>
        )
      }}
    </For>
  )
}

/** Reader-shell layout wrapper hosting `stage` full takeover and `dock` (`side`/`top`/`bottom`) surfaces. */
export const ReaderFrontendShell = (props: {
  readonly card: CardView | null | undefined
  readonly nodes: readonly Node[]
  readonly covered?: boolean
  readonly scrollContent: JSX.Element
  readonly footerContent: JSX.Element
}) => {
  const phase = read(stage)
  const busy = read(working)
  const open = read(drafting)
  const d = read(draft)
  const comp = read(composition)
  const lib = read(stories)
  const storyId = () => String(lib()?.current ?? "story")
  const status = createMemo<FrontendStatus>(() => ({ phase: phase() ?? "idle", busy: busy(), streaming: open() }), {
    equals: (a, b) => a.phase === b.phase && a.busy === b.busy && a.streaming === b.streaming,
  })
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  const settled = createSettledNodes(
    () => props.card,
    () => props.nodes,
    storyId,
  )
  const headNode = () => settled().at(-1)

  const stageViews = createMemo(
    () => {
      const head = headNode()
      if (!props.card?.views?.length || !head) return []
      return eligibleSurfaceViews(props.card.views, "stage", {
        theater: head.theater,
        applicableViews: head.applicableViews,
      })
    },
    { equals: sameViews },
  )
  const hasSideDock = createMemo(() => {
    const head = headNode()
    if (stageViews().length || !props.card?.views?.length || !head) return false
    return eligibleSurfaceViews(props.card.views, "dock", {
      theater: head.theater,
      applicableViews: head.applicableViews,
    }).some((v) => effectiveDock(v) === "side")
  })
  const history = createMemo(() => toStageHistory(settled()))

  return (
    <div
      class={{ panel: true, "has-side-dock": hasSideDock() }}
      data-covered={props.covered ? "true" : undefined}
      inert={props.covered}
    >
      <Show
        when={!stageViews().length}
        fallback={
          <For each={[storyId()]} keyed={(id) => id}>
            {() => {
              let prevHead: Node | undefined
              const reason = createMemo<"update" | "checkout">(() => {
                const next = headNode()
                const r = isCheckoutTransition(prevHead, next) ? "checkout" : "update"
                prevHead = next
                return r
              })
              return (
                <div class="frontend-stage" data-slot="stage-view">
                  <For each={stageViews()} keyed={(v) => v.id}>
                    {(view) => {
                      const snap = createMemo(() => {
                        const c = registry.get(composition)
                        return buildNodeSnapshot({
                          view: view(),
                          card: props.card!,
                          node: headNode()!,
                          turnNumber: settled().length,
                          latest: true,
                          interactive: isViewInteractive(view(), { head: true, busy: status().busy }),
                          status: status(),
                          composer: { text: c.text, note: c.note },
                          history: history(),
                        })
                      })
                      const streaming = createMemo(() =>
                        d()?.text !== undefined && headNode()
                          ? { prose: d()!.text, turnNumber: settled().length + 1 }
                          : null,
                      )
                      const handleRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
                        runReaderRpc(call, { view: view(), card: props.card! }, signal)
                      return (
                        <FrontendSandbox
                          view={view()}
                          snapshot={snap()}
                          snapshotReason={reason()}
                          streamingProse={streaming()}
                          status={status()}
                          composer={composer()}
                          onRpc={handleRpc}
                        />
                      )
                    }}
                  </For>
                </div>
              )
            }}
          </For>
        }
      >
        <div class="reader-body">
          <DockSurface
            card={props.card}
            headNode={headNode()}
            storyId={storyId()}
            turnNumber={settled().length}
            status={status()}
            draftProse={d()?.text}
            composer={composer()}
            slot="top"
          />
          {props.scrollContent}
          <DockSurface
            card={props.card}
            headNode={headNode()}
            storyId={storyId()}
            turnNumber={settled().length}
            status={status()}
            draftProse={d()?.text}
            composer={composer()}
            slot="bottom"
          />
          {props.footerContent}
        </div>
        <DockSurface
          card={props.card}
          headNode={headNode()}
          storyId={storyId()}
          turnNumber={settled().length}
          status={status()}
          draftProse={d()?.text}
          composer={composer()}
          slot="side"
        />
      </Show>
    </div>
  )
}
