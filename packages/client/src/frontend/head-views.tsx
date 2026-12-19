// The reader's head views: a dock, the stream, a stage, an inline view of the latest turn. Each is one document mounted
// once per story and kept across streaming, record settlement, new turns, checkouts and every change of layout (the dock
// drawer, a wide/narrow crossing), fed what any head view is fed: its snapshot of where the story stands (the head, or
// on an empty story the card's starting state), the run in flight and its text, the history window, status, composer.
import {
  eligibleHeadViews,
  eligibleLatestViews,
  isViewInteractive,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  CommittedTurnView,
  FrontendRpcCall,
  FrontendStatus,
  InFlightDraftView,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import type { EmptyStory } from "@effect-tavern/runtime/src/api.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, For, Show, untrack } from "solid-js"
import { inRoot, registry } from "../atom.ts"
import { read } from "../bridge.ts"
import { storyCard } from "../card-view.ts"
import { composition } from "../composition.ts"
import { stories } from "../library.ts"
import { path } from "../reading-line.ts"
import { checkoutTarget, emptyStory, working } from "../turn-state.ts"
import {
  buildNodeSnapshot,
  createReaderDraft,
  createReaderDraftText,
  createReaderLine,
  createReaderStatus,
  createSettledNodes,
  runReaderRpc,
} from "./snapshot.ts"
import { FrontendSandbox, sameViews } from "./surfaces.tsx"

const isCheckoutTransition = (prev: Node | undefined, next: Node | undefined): boolean =>
  Boolean(prev && next && next.id !== prev.id && checkoutTarget() === next.id)

/** Where the reader's story stands as its head views read it, one for the reader. */
interface ReaderHead {
  readonly storyId: () => string
  /** The settled head (a pending node is its run's), none on an empty story. */
  readonly node: () => Node | undefined
  readonly line: () => readonly CommittedTurnView[]
  readonly status: () => FrontendStatus
  readonly draft: () => InFlightDraftView | null
  readonly draftText: () => string
  readonly composer: () => { readonly text: string; readonly note: string }
  /** `checkout` the moment the head moved to the node a checkout asked for, else `update`. */
  readonly reason: () => "update" | "checkout"
  readonly empty: () => EmptyStory
}

const createReaderHead = (nodes: () => readonly Node[]): ReaderHead => {
  const lib = read(stories)
  const comp = read(composition)
  const storyId = () => String(lib()?.current ?? "story")
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  const settled = createSettledNodes(nodes, storyId)
  const node = () => settled().at(-1)
  let story = ""
  let prev: Node | undefined
  const reason = createMemo<"update" | "checkout">(() => {
    const id = storyId()
    const next = node()
    const moved = id === story && isCheckoutTransition(prev, next)
    story = id
    prev = next
    return moved ? "checkout" : "update"
  })
  return {
    storyId,
    node,
    line: createReaderLine(settled),
    status: createReaderStatus(),
    draft: createReaderDraft(),
    draftText: createReaderDraftText(),
    composer,
    reason,
    empty: read(emptyStory),
  }
}

/** A dock, stream or stage surface's views where the story stands (runtime `eligibleHeadViews`). */
export const createHeadViews = (
  card: () => CardView | null | undefined,
  surface: "dock" | "stream" | "stage",
): (() => readonly ViewSpec[]) =>
  createMemo(
    () => {
      const c = card()
      const at = readerHead.node()
      return eligibleHeadViews(c?.views, surface, {
        head: at && { theater: at.theater, applicableViews: at.applicableViews },
        empty: readerHead.empty(),
      })
    },
    { equals: sameViews },
  )

/** The page's one reader's head, under the atoms' root as they are: the reader's frame, its stage's chrome and its tail
 *  slot read the same one. */
export const readerHead: ReaderHead = inRoot(() => createReaderHead(read(path)))
/** The stage views where the reader's story stands: what the shell mounts and what its keys lead to. */
export const readerStage = inRoot(() => createHeadViews(() => storyCard.current, "stage"))

/** One sandbox per view, all of them the head's: a new story mounts them afresh, nothing else does. */
export const HeadViews = (props: { readonly card: CardView; readonly views: readonly ViewSpec[] }) => {
  const busy = read(working)
  return (
    <For each={[readerHead.storyId()]} keyed={(id) => id}>
      {() => (
        <For each={props.views} keyed={(v) => v.id}>
          {(view) => {
            const snap = createMemo(() => {
              const c = registry.get(composition)
              return buildNodeSnapshot({
                view: view(),
                card: props.card,
                node: readerHead.node(),
                line: readerHead.line(),
                latest: true,
                interactive: isViewInteractive(view(), { head: true, busy: busy() }),
                status: untrack(readerHead.status),
                composer: { text: c.text, note: c.note },
              })
            })
            const onRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
              runReaderRpc(call, { view: view(), card: props.card }, signal)
            return (
              <FrontendSandbox
                view={view()}
                compiledScript={props.card.compiledViewScripts?.[view().id]}
                snapshot={snap()}
                snapshotReason={readerHead.reason()}
                draft={readerHead.draft()}
                draftText={readerHead.draftText()}
                status={readerHead.status()}
                composer={readerHead.composer()}
                onRpc={onRpc}
              />
            )
          }}
        </For>
      )}
    </For>
  )
}

const latestViews = (card: CardView | null | undefined, head: Node | undefined): readonly ViewSpec[] =>
  card?.views?.length && head
    ? eligibleLatestViews(card.views, { theater: head.theater, applicableViews: head.applicableViews })
    : []

export const hasLatestViews = (card: CardView | null | undefined, head: Node | undefined): boolean =>
  latestViews(card, head).length > 0

/** The stable tail slot of `inline` / `latest` views, after the reading flow's turns and its draft, so its frames are
 *  never reparented as turns land under them. */
export const LatestViewSlot = (props: { readonly card: CardView | null | undefined }) => {
  const views = createMemo(() => latestViews(props.card, readerHead.node()), { equals: sameViews })
  return (
    <Show when={views().length > 0 && props.card}>
      {(card) => (
        <div class="frontend-latest-slot" data-slot="latest-views">
          <HeadViews card={card()} views={views()} />
        </div>
      )}
    </Show>
  )
}
