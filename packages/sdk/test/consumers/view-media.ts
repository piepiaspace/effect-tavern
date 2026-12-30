// Level 3, an outside app's page: a story drawn by a card's view beside it, each turn with the pictures and sound its
// companions made, at the addresses the app serves them from.
import {
  buildFrontendDocument,
  lightboxItem,
  mountFrontendHost,
  projectFrontendSnapshot,
  readerLine,
  type FrontendFrame,
  type FrontendSnapshot,
  type LightboxItem,
  type TurnMedia,
  type ViewSpecInput,
} from "@effect-tavern/sdk/frontend"
import type { StorySession, TimelineNode } from "@effect-tavern/sdk/story"

export interface PageHandlers {
  readonly open: (picture: LightboxItem) => void
  readonly fill: (text: string) => void
}

/** The page of one view of a story: its document, and `mount`, which answers how to redraw it once the story moved. */
export const pageOf = async (
  session: StorySession,
  view: ViewSpecInput & { readonly history: "all" },
  address: NonNullable<TurnMedia["address"]>,
) => {
  const media: TurnMedia = { address }
  const read = async (): Promise<FrontendSnapshot> => {
    const { nodes, head, revision } = await session.timeline()
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const path: TimelineNode[] = []
    for (let n = byId.get(head!); n; n = byId.get(n.parent!)) path.unshift(n)
    const { line } = readerLine(path, undefined, media)
    return projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      revision,
      state: path.at(-1)?.state ?? null,
      turn: line.at(-1) ?? null,
      history: line,
    })
  }
  let shown = await read()
  return {
    document: buildFrontendDocument({ view, snapshot: shown }),
    mount: (frame: FrontendFrame, { open, fill }: PageHandlers) => {
      const host = mountFrontendHost(frame, {
        viewId: view.id,
        history: view.history,
        initialSnapshot: shown,
        onFill: ({ text = "" }) => fill(text),
        onLightbox: (catalog, item) => {
          const picture = lightboxItem(shown, catalog, item)
          if (picture) open(picture)
        },
      })
      return {
        redraw: async () => host.pushSnapshot("update", (shown = await read())),
        close: host.close,
      }
    },
  }
}
